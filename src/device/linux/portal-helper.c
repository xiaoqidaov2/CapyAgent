#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <fcntl.h>
#include <gio/gio.h>
#include <gio/gunixfdlist.h>
#include <gio/gunixinputstream.h>
#include <glib-unix.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <unistd.h>

#define DESKTOP "org.freedesktop.portal.Desktop"
#define PORTAL_PATH "/org/freedesktop/portal/desktop"
#define SCREENSHOT "org.freedesktop.portal.Screenshot"
#define SCREENCAST "org.freedesktop.portal.ScreenCast"
#define REMOTE "org.freedesktop.portal.RemoteDesktop"
#define REQUEST "org.freedesktop.portal.Request"
#define SESSION "org.freedesktop.portal.Session"
#define DBUS "org.freedesktop.DBus"
#define BUS_PATH "/org/freedesktop/DBus"
#define CALL_MS 2500
#define PNG_LIMIT (16u * 1024u * 1024u)
#define MAX_SIDE 8192u
#define MAX_PIXELS (40u * 1000u * 1000u)
#define MONITOR 1u
#define POINTER 2u

// Stable exit protocol. Never print service errors/URIs or anything from the user environment.
typedef enum {
    OK = 0,
    NO_BUS = 10,
    NO_PORTAL,
    DENIED,
    TIMEOUT,
    CANCELLED,
    REVOKED,
    INVALID_RESPONSE,
    UNAVAILABLE,
    INVALID_IMAGE,
    MAPPING_UNAVAILABLE,
    MEDIA_UNAVAILABLE,
    DISPATCH_UNKNOWN,
} Status;

typedef struct {
    GDBusConnection *bus;
    gchar *owner;
    gchar *sender;
    GCancellable *stop;
    Status status;
} Portal;

static void stop(Portal *p, Status why) {
    if (p->status == OK) p->status = why;
    g_cancellable_cancel(p->stop);
}

static gboolean deadline(gpointer data) {
    stop(data, TIMEOUT);
    return G_SOURCE_CONTINUE;
}

static gboolean interrupted(gpointer data) {
    stop(data, CANCELLED);
    return G_SOURCE_CONTINUE;
}

static void owner_changed(GDBusConnection *bus G_GNUC_UNUSED, const gchar *sender G_GNUC_UNUSED,
                          const gchar *path G_GNUC_UNUSED, const gchar *iface G_GNUC_UNUSED,
                          const gchar *name G_GNUC_UNUSED, GVariant *args, gpointer data) {
    Portal *p = data;
    if (!g_variant_is_of_type(args, G_VARIANT_TYPE("(sss)"))) return;
    const gchar *service, *previous, *current;
    g_variant_get(args, "(&s&s&s)", &service, &previous, &current);
    if (p->owner && g_str_equal(service, DESKTOP) && g_str_equal(previous, p->owner) &&
        !g_str_equal(current, p->owner)) stop(p, REVOKED);
}

static void bus_closed(GDBusConnection *bus G_GNUC_UNUSED, gboolean peer G_GNUC_UNUSED,
                       GError *error G_GNUC_UNUSED, gpointer data) {
    stop(data, REVOKED);
}

typedef struct {
    GVariant *reply;
    GUnixFDList *fds;
    GError *error;
    gboolean done;
} Call;

static void replied(GObject *bus, GAsyncResult *result, gpointer data) {
    Call *call = data;
    call->reply = g_dbus_connection_call_with_unix_fd_list_finish(
        G_DBUS_CONNECTION(bus), &call->fds, result, &call->error);
    call->done = TRUE;
}

static GVariant *rpc(Portal *p, const gchar *service, const gchar *path, const gchar *iface,
                     const gchar *method, GVariant *args, const gchar *type,
                     GUnixFDList **fds, GError **error) {
    Call call = {0};
    g_dbus_connection_call_with_unix_fd_list(p->bus, service, path, iface, method, args,
        G_VARIANT_TYPE(type), G_DBUS_CALL_FLAGS_NO_AUTO_START, CALL_MS, NULL, p->stop, replied, &call);
    while (!call.done) g_main_context_iteration(NULL, TRUE);
    if (fds) *fds = call.fds;
    else g_clear_object(&call.fds);
    if (error) *error = call.error;
    else g_clear_error(&call.error);
    return call.reply;
}

static gchar *portal_owner(Portal *p) {
    g_autoptr(GError) error = NULL;
    g_autoptr(GVariant) owner = rpc(p, DBUS, BUS_PATH, DBUS, "GetNameOwner",
        g_variant_new("(s)", DESKTOP), "(s)", NULL, &error);
    if (!owner && g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_NAME_HAS_NO_OWNER)) {
        g_autoptr(GVariant) activated = rpc(p, DBUS, BUS_PATH, DBUS, "StartServiceByName",
            g_variant_new("(su)", DESKTOP, 0u), "(u)", NULL, NULL);
        if (activated)
            owner = rpc(p, DBUS, BUS_PATH, DBUS, "GetNameOwner",
                g_variant_new("(s)", DESKTOP), "(s)", NULL, NULL);
    }
    gchar *name = NULL;
    if (owner) g_variant_get(owner, "(s)", &name);
    return name;
}

static guint32 property(Portal *p, const gchar *iface, const gchar *name) {
    g_autoptr(GVariant) reply = rpc(p, p->owner, PORTAL_PATH, DBUS ".Properties", "Get",
        g_variant_new("(ss)", iface, name), "(v)", NULL, NULL);
    g_autoptr(GVariant) value = NULL;
    if (reply) g_variant_get(reply, "(v)", &value);
    return value && g_variant_is_of_type(value, G_VARIANT_TYPE_UINT32) ? g_variant_get_uint32(value) : 0;
}

static gchar *token(void) {
    g_autofree gchar *uuid = g_uuid_string_random();
    return g_strconcat("capyagent_", g_strdelimit(uuid, "-", '_'), NULL);
}

static void close_object(Portal *p, const gchar *path, const gchar *iface) {
    // Not cancellable: this is the bounded cleanup of a possibly-cancelled operation.
    g_autoptr(GVariant) reply = g_dbus_connection_call_sync(p->bus, p->owner, path, iface,
        "Close", NULL, G_VARIANT_TYPE_UNIT, G_DBUS_CALL_FLAGS_NO_AUTO_START, 200, NULL, NULL);
}

static void response(GDBusConnection *bus G_GNUC_UNUSED, const gchar *sender G_GNUC_UNUSED,
                     const gchar *path G_GNUC_UNUSED, const gchar *iface G_GNUC_UNUSED,
                     const gchar *name G_GNUC_UNUSED, GVariant *args, gpointer data) {
    GVariant **result = data;
    if (!*result) *result = g_variant_ref(args);
}

static GVariant *request(Portal *p, const gchar *iface, const gchar *method, const gchar *session,
                         gboolean parent_window, GVariantBuilder *options) {
    g_autofree gchar *key = token();
    g_autofree gchar *prefix = g_strconcat(PORTAL_PATH "/request/", p->sender, "/", NULL);
    g_autofree gchar *expected = g_strconcat(prefix, key, NULL);
    g_variant_builder_add(options, "{sv}", "handle_token", g_variant_new_string(key));
    GVariant *dict = g_variant_builder_end(options);
    GVariant *args = session ? (parent_window ? g_variant_new("(os@a{sv})", session, "", dict)
                                             : g_variant_new("(o@a{sv})", session, dict))
                             : (parent_window ? g_variant_new("(s@a{sv})", "", dict)
                                              : g_variant_new("(@a{sv})", dict));
    g_autoptr(GVariant) signal = NULL;
    // Signals are directed to our unique name. Subscribe before making the call,
    // and pin both the service owner and the request path for the entire operation.
    guint sub = g_dbus_connection_signal_subscribe(p->bus, p->owner, REQUEST, "Response", expected,
        NULL, G_DBUS_SIGNAL_FLAGS_NONE, response, &signal, NULL);
    g_autoptr(GError) error = NULL;
    g_autoptr(GVariant) reply = rpc(p, p->owner, PORTAL_PATH, iface, method, args, "(o)", NULL, &error);
    const gchar *path = NULL;
    if (reply) g_variant_get(reply, "(&o)", &path);
    if (p->status == OK && !reply) {
        p->status = g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_ACCESS_DENIED)
            ? DENIED : g_error_matches(error, G_IO_ERROR, G_IO_ERROR_TIMED_OUT) ? TIMEOUT : UNAVAILABLE;
    }
    if (p->status == OK && !g_str_equal(path, expected)) p->status = INVALID_RESPONSE;
    while (p->status == OK && !signal) g_main_context_iteration(NULL, TRUE);
    g_dbus_connection_signal_unsubscribe(p->bus, sub);
    if (p->status != OK) {
        close_object(p, expected, REQUEST);
        if (path && !g_str_equal(path, expected) && g_str_has_prefix(path, prefix))
            close_object(p, path, REQUEST);
        return NULL;
    }
    if (!g_variant_is_of_type(signal, G_VARIANT_TYPE("(ua{sv})"))) {
        close_object(p, expected, REQUEST);
        p->status = INVALID_RESPONSE;
        return NULL;
    }
    guint32 code;
    GVariant *result;
    g_variant_get(signal, "(u@a{sv})", &code, &result);
    if (code == 0) return result;
    g_variant_unref(result);
    p->status = code == 1 ? DENIED : code == 2 ? UNAVAILABLE : INVALID_RESPONSE;
    return NULL;
}

static void session_closed(GDBusConnection *bus G_GNUC_UNUSED, const gchar *sender G_GNUC_UNUSED,
                           const gchar *path G_GNUC_UNUSED, const gchar *iface G_GNUC_UNUSED,
                           const gchar *name G_GNUC_UNUSED, GVariant *args G_GNUC_UNUSED, gpointer data) {
    stop(data, REVOKED);
}

static gboolean screen_sources(Portal *p, const gchar *session) {
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "types", g_variant_new_uint32(MONITOR));
    g_variant_builder_add(&options, "{sv}", "multiple", g_variant_new_boolean(FALSE));
    g_autoptr(GVariant) selected = request(p, SCREENCAST, "SelectSources", session, FALSE, &options);
    return selected != NULL;
}

static gboolean remote_devices(Portal *p, const gchar *session) {
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "types", g_variant_new_uint32(POINTER));
    // Do not request a restore token or persistent permissions.
    g_autoptr(GVariant) selected = request(p, REMOTE, "SelectDevices", session, FALSE, &options);
    return selected != NULL;
}

typedef struct {
    gboolean done;
    gssize count;
} Read;

static void stream_read(GObject *stream, GAsyncResult *result, gpointer data) {
    Read *read = data;
    read->count = g_input_stream_read_finish(G_INPUT_STREAM(stream), result, NULL);
    read->done = TRUE;
}

static GByteArray *read_image(Portal *p, GInputStream *stream, Status bad) {
    g_autoptr(GByteArray) bytes = g_byte_array_new();
    guint8 block[32768];
    while (p->status == OK) {
        Read r = {0};
        g_input_stream_read_async(stream, block, sizeof block, G_PRIORITY_DEFAULT, p->stop, stream_read, &r);
        while (!r.done) g_main_context_iteration(NULL, TRUE);
        if (p->status != OK) break;
        if (r.count == 0) return g_steal_pointer(&bytes);
        if (r.count < 0 || (gsize)r.count > PNG_LIMIT - bytes->len) {
            p->status = bad;
            break;
        }
        g_byte_array_append(bytes, block, (guint)r.count);
    }
    return NULL;
}

static guint32 be32(const guint8 *p) {
    return ((guint32)p[0] << 24) | ((guint32)p[1] << 16) | ((guint32)p[2] << 8) | (guint32)p[3];
}

static gboolean png_size(GByteArray *bytes, guint32 *width, guint32 *height) {
    static const guint8 header[] = {137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 'I', 'H', 'D', 'R'};
    if (bytes->len < 45 || memcmp(bytes->data, header, sizeof header) != 0) return FALSE;
    *width = be32(bytes->data + 16);
    *height = be32(bytes->data + 20);
    if (!*width || !*height || *width > MAX_SIDE || *height > MAX_SIDE ||
        *width * *height > MAX_PIXELS) return FALSE;
    gboolean idat = FALSE;
    for (gsize i = 33; i + 12 <= bytes->len;) {
        guint32 size = be32(bytes->data + i);
        if (size > bytes->len - i - 12) return FALSE;
        const guint8 *type = bytes->data + i + 4;
        if (memcmp(type, "IEND", 4) == 0) return idat && size == 0 && i + 12 == bytes->len;
        if (memcmp(type, "IDAT", 4) == 0 && size) idat = TRUE;
        i += 12 + size;
    }
    return FALSE;
}

static void screenshot(Portal *p) {
    if (property(p, SCREENSHOT, "version") < 2) {
        if (p->status == OK) p->status = UNAVAILABLE;
        return;
    }
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "interactive", g_variant_new_boolean(TRUE));
    g_autoptr(GVariant) result = request(p, SCREENSHOT, "Screenshot", NULL, TRUE, &options);
    if (!result) return;
    const gchar *uri = NULL;
    if (!g_variant_lookup(result, "uri", "&s", &uri)) {
        p->status = INVALID_RESPONSE;
        return;
    }
    g_autofree gchar *host = NULL;
    g_autofree gchar *path = g_filename_from_uri(uri, &host, NULL);
    if (!path || (host && *host)) {
        p->status = INVALID_IMAGE;
        return;
    }
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);
    struct stat stat;
    if (fd < 0 || fstat(fd, &stat) < 0 || !S_ISREG(stat.st_mode) ||
        stat.st_size <= 0 || stat.st_size > PNG_LIMIT) {
        if (fd >= 0) close(fd);
        p->status = INVALID_IMAGE;
        return;
    }
    g_autoptr(GInputStream) stream = g_unix_input_stream_new(fd, TRUE);
    g_autoptr(GByteArray) bytes = read_image(p, stream, INVALID_IMAGE);
    if (!bytes) return;
    guint32 width, height;
    if (!png_size(bytes, &width, &height)) p->status = INVALID_IMAGE;
    else if (fwrite(bytes->data, 1, bytes->len, stdout) != bytes->len || fflush(stdout) != 0)
        p->status = UNAVAILABLE;
}

typedef struct {
    gboolean done;
    gboolean success;
} Wait;

static void subprocess_exited(GObject *proc, GAsyncResult *result, gpointer data) {
    Wait *wait = data;
    wait->success = g_subprocess_wait_check_finish(G_SUBPROCESS(proc), result, NULL);
    wait->done = TRUE;
}

static void terminate_subprocess(GSubprocess *proc) {
    g_subprocess_force_exit(proc);
    (void)g_subprocess_wait(proc, NULL, NULL);
}

static gboolean subprocess_ok(Portal *p, GSubprocess *proc) {
    Wait wait = {0};
    g_subprocess_wait_check_async(proc, p->stop, subprocess_exited, &wait);
    while (!wait.done) g_main_context_iteration(NULL, TRUE);
    if (g_cancellable_is_cancelled(p->stop)) terminate_subprocess(proc);
    return p->status == OK && wait.success;
}

static void die_with_parent(gpointer parent) {
    int sig = GPOINTER_TO_INT(parent);
    pid_t pid = getppid();
    if (prctl(PR_SET_PDEATHSIG, sig) == 0 && getppid() != pid) _exit(CANCELLED);
}

static gchar *available_gstreamer(Portal *p) {
    g_autofree gchar *gst = g_find_program_in_path("gst-launch-1.0");
    g_autofree gchar *inspect = g_find_program_in_path("gst-inspect-1.0");
    if (!gst || !inspect) return NULL;
    const gchar *plugins[] = {"pipewiresrc", "videoconvert", "pngenc", "fdsink"};
    g_autoptr(GSubprocessLauncher) launcher = g_subprocess_launcher_new(
        G_SUBPROCESS_FLAGS_STDOUT_SILENCE | G_SUBPROCESS_FLAGS_STDERR_SILENCE);
    g_subprocess_launcher_set_child_setup(launcher, die_with_parent, GINT_TO_POINTER(SIGKILL), NULL);
    for (guint i = 0; i < G_N_ELEMENTS(plugins); i++) {
        g_autoptr(GSubprocess) proc = g_subprocess_launcher_spawn(launcher, NULL, inspect, "--exists", plugins[i], NULL);
        if (!proc || !subprocess_ok(p, proc)) return NULL;
    }
    return g_steal_pointer(&gst);
}

static int remote_fd(Portal *p, const gchar *session) {
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_autoptr(GUnixFDList) fds = NULL;
    g_autoptr(GVariant) reply = rpc(p, p->owner, PORTAL_PATH, SCREENCAST, "OpenPipeWireRemote",
        g_variant_new("(oa{sv})", session, &options), "(h)", &fds, NULL);
    if (!reply || !fds || p->status != OK) return -1;
    gint index;
    g_variant_get(reply, "(h)", &index);
    if (index < 0 || index >= g_unix_fd_list_get_length(fds)) return -1;
    int fd = g_unix_fd_list_get(fds, index, NULL);
    struct stat stat;
    if (fd < 0 || fstat(fd, &stat) < 0 || !S_ISSOCK(stat.st_mode)) {
        if (fd >= 0) close(fd);
        return -1;
    }
    return fd;
}

static GByteArray *pipewire_frame(Portal *p, const gchar *gst, int fd, guint64 serial) {
    g_autoptr(GSubprocessLauncher) launcher = g_subprocess_launcher_new(
        G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_SILENCE);
    g_subprocess_launcher_set_child_setup(launcher, die_with_parent, GINT_TO_POINTER(SIGKILL), NULL);
    g_subprocess_launcher_take_fd(launcher, fd, 3);
    g_autofree gchar *target = g_strdup_printf("target-object=%" G_GUINT64_FORMAT, serial);
    g_autoptr(GSubprocess) proc = g_subprocess_launcher_spawn(launcher, NULL, gst, "-q",
        "pipewiresrc", "fd=3", target, "num-buffers=1", "!", "videoconvert", "!",
        "video/x-raw,format=RGB,width=[1,8192],height=[1,8192]", "!",
        "pngenc", "snapshot=true", "!", "fdsink", "fd=1", "sync=false", NULL);
    // Release the launcher's local copy of the restricted descriptor immediately.
    g_clear_object(&launcher);
    if (!proc) return NULL;
    g_autoptr(GByteArray) image = read_image(p, g_subprocess_get_stdout_pipe(proc), INVALID_IMAGE);
    if (!image) {
        terminate_subprocess(proc);
        return NULL;
    }
    return subprocess_ok(p, proc) ? g_steal_pointer(&image) : NULL;
}

static void dispatch_motion(Portal *p, const gchar *session, guint32 node, guint32 x, guint32 y) {
    while (p->status == OK && g_main_context_iteration(NULL, FALSE)) {}
    if (p->status != OK) return;
    // After this marker, an interrupted caller must not assume that nothing moved.
    if (fputs("dispatch\n", stdout) == EOF || fflush(stdout) != 0) {
        p->status = UNAVAILABLE;
        return;
    }
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_autoptr(GVariant) reply = rpc(p, p->owner, PORTAL_PATH, REMOTE, "NotifyPointerMotionAbsolute",
        g_variant_new("(oa{sv}udd)", session, &options, node, (gdouble)x, (gdouble)y), "()", NULL, NULL);
    if (!reply || p->status != OK) p->status = DISPATCH_UNKNOWN;
}

static void bound_motion(Portal *p, const gchar *session, const gchar *gst, GVariant *granted,
                         guint32 x, guint32 y) {
    guint32 devices = 0;
    if (!g_variant_lookup(granted, "devices", "u", &devices) || !(devices & POINTER)) {
        p->status = DENIED;
        return;
    }
    g_autoptr(GVariant) streams = g_variant_lookup_value(granted, "streams", G_VARIANT_TYPE("a(ua{sv})"));
    g_autoptr(GVariant) info = NULL;
    guint32 node = 0, source = 0;
    guint64 serial = 0;
    gint32 width = 0, height = 0;
    if (streams && g_variant_n_children(streams) == 1)
        g_variant_get_child(streams, 0, "(u@a{sv})", &node, &info);
    if (!info || !node || !g_variant_lookup(info, "source_type", "u", &source) || source != MONITOR ||
        !g_variant_lookup(info, "pipewire-serial", "t", &serial) || !serial ||
        !g_variant_lookup(info, "size", "(ii)", &width, &height) || width <= 0 || height <= 0 ||
        x >= (guint32)width || y >= (guint32)height || (guint32)width > MAX_SIDE || (guint32)height > MAX_SIDE) {
        p->status = MAPPING_UNAVAILABLE;
        return;
    }
    guint frame_deadline = g_timeout_add(5000, deadline, p);
    int fd = remote_fd(p, session);
    g_autoptr(GByteArray) frame = fd < 0 ? NULL : pipewire_frame(p, gst, fd, serial);
    g_source_remove(frame_deadline);
    if (p->status != OK) return;
    guint32 pixel_width, pixel_height;
    if (!frame || !png_size(frame, &pixel_width, &pixel_height)) p->status = MEDIA_UNAVAILABLE;
    else if (pixel_width != (guint32)width || pixel_height != (guint32)height) p->status = MAPPING_UNAVAILABLE;
    else dispatch_motion(p, session, node, x, y);
}

static void move_pointer(Portal *p, guint32 x, guint32 y) {
    guint32 screencast = property(p, SCREENCAST, "version");
    if (p->status != OK) return;
    if (screencast < 6 || !(property(p, SCREENCAST, "AvailableSourceTypes") & MONITOR)) {
        if (p->status == OK) p->status = MAPPING_UNAVAILABLE;
        return;
    }
    if (!property(p, REMOTE, "version") || !(property(p, REMOTE, "AvailableDeviceTypes") & POINTER)) {
        if (p->status == OK) p->status = UNAVAILABLE;
        return;
    }
    g_autofree gchar *gst = available_gstreamer(p);
    if (!gst) {
        if (p->status == OK) p->status = MEDIA_UNAVAILABLE;
        return;
    }
    g_autofree gchar *key = token();
    g_autofree gchar *session = g_strconcat(PORTAL_PATH "/session/", p->sender, "/", key, NULL);
    guint sub = g_dbus_connection_signal_subscribe(p->bus, p->owner, SESSION, "Closed", session, NULL,
        G_DBUS_SIGNAL_FLAGS_NONE, session_closed, p, NULL);
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "session_handle_token", g_variant_new_string(key));
    g_autoptr(GVariant) created = request(p, REMOTE, "CreateSession", NULL, FALSE, &options);
    if (created) {
        const gchar *returned = NULL;
        if (!g_variant_lookup(created, "session_handle", "&s", &returned) || !g_str_equal(returned, session))
            p->status = INVALID_RESPONSE;
        else if (remote_devices(p, session) && screen_sources(p, session)) {
            g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
            g_autoptr(GVariant) granted = request(p, REMOTE, "Start", session, TRUE, &options);
            if (granted) bound_motion(p, session, gst, granted, x, y);
        }
    }
    g_dbus_connection_signal_unsubscribe(p->bus, sub);
    close_object(p, session, SESSION);
}

static void probe(Portal *p) {
    guint32 shot = property(p, SCREENSHOT, "version");
    guint32 cast = property(p, SCREENCAST, "version");
    guint32 sources = cast ? property(p, SCREENCAST, "AvailableSourceTypes") : 0;
    guint32 remote = property(p, REMOTE, "version");
    guint32 devices = remote ? property(p, REMOTE, "AvailableDeviceTypes") : 0;
    g_autofree gchar *gst = cast >= 6 && (sources & MONITOR) && (devices & POINTER)
        ? available_gstreamer(p) : NULL;
    if (p->status == OK) printf("%u %u %u %u %u %u\n", shot, cast, sources, remote, devices, gst ? 1u : 0u);
}

int main(int argc, char **argv) {
    if (argc < 3) return UNAVAILABLE;
    const gchar *mode = argv[1];
    gboolean move = g_str_equal(mode, "move");
    if (argc != (move ? 5 : 3)) return UNAVAILABLE;
    guint64 ms = 0, x = 0, y = 0;
    if (!g_ascii_string_to_unsigned(argv[2], 10, 1, 120000, &ms, NULL)) return UNAVAILABLE;
    if (move && (!g_ascii_string_to_unsigned(argv[3], 10, 0, MAX_SIDE - 1, &x, NULL) ||
                 !g_ascii_string_to_unsigned(argv[4], 10, 0, MAX_SIDE - 1, &y, NULL)))
        return MAPPING_UNAVAILABLE;
    g_autoptr(GCancellable) cancel = g_cancellable_new();
    Portal p = {.stop = cancel};
    guint term = g_unix_signal_add(SIGTERM, interrupted, &p);
    guint intr = g_unix_signal_add(SIGINT, interrupted, &p);
    die_with_parent(GINT_TO_POINTER(SIGTERM));
    guint timer = g_timeout_add((guint)ms, deadline, &p);
    g_autoptr(GDBusConnection) bus = g_bus_get_sync(G_BUS_TYPE_SESSION, cancel, NULL);
    if (!bus) return NO_BUS;
    p.bus = bus;
    g_dbus_connection_set_exit_on_close(bus, FALSE);
    gulong closed = g_signal_connect(bus, "closed", G_CALLBACK(bus_closed), &p);
    guint sub = g_dbus_connection_signal_subscribe(bus, DBUS, DBUS, "NameOwnerChanged", BUS_PATH,
        DESKTOP, G_DBUS_SIGNAL_FLAGS_NONE, owner_changed, &p, NULL);
    p.owner = portal_owner(&p);
    if (p.status == OK && (!p.owner || !g_dbus_is_unique_name(p.owner))) p.status = NO_PORTAL;
    if (p.status == OK) {
        p.sender = g_strdup(g_dbus_connection_get_unique_name(bus) + 1);
        g_strdelimit(p.sender, ".", '_');
        if (move) move_pointer(&p, (guint32)x, (guint32)y);
        else if (g_str_equal(mode, "screenshot")) screenshot(&p);
        else if (g_str_equal(mode, "probe")) probe(&p);
        else p.status = UNAVAILABLE;
    }
    g_dbus_connection_signal_unsubscribe(bus, sub);
    g_signal_handler_disconnect(bus, closed);
    g_source_remove(timer);
    g_source_remove(intr);
    g_source_remove(term);
    g_free(p.owner);
    g_free(p.sender);
    return p.status;
}

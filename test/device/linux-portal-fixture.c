#include <gio/gio.h>
#include <gio/gunixfdlist.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define BASE "/org/freedesktop/portal/desktop"
#define SHOT "org.freedesktop.portal.Screenshot"
#define CAST "org.freedesktop.portal.ScreenCast"
#define REMOTE "org.freedesktop.portal.RemoteDesktop"
#define REQUEST "org.freedesktop.portal.Request"
#define SESSION "org.freedesktop.portal.Session"
#define IN(t) "<arg type='" t "' direction='in'/>"
#define OUT(t) "<arg type='" t "' direction='out'/>"
#define METHOD(name, args) "<method name='" name "'>" args "</method>"
#define PROP(name) "<property name='" name "' type='u' access='read'/>"
#define INTERFACE(name, members) "<interface name='" name "'>" members "</interface>"

static const gchar xml[] = "<node>"
    INTERFACE(SHOT, METHOD("Screenshot", IN("s") IN("a{sv}") OUT("o")) PROP("version"))
    INTERFACE(CAST, METHOD("SelectSources", IN("o") IN("a{sv}") OUT("o"))
        METHOD("OpenPipeWireRemote", IN("o") IN("a{sv}") OUT("h")) PROP("version") PROP("AvailableSourceTypes"))
    INTERFACE(REMOTE, METHOD("CreateSession", IN("a{sv}") OUT("o"))
        METHOD("SelectDevices", IN("o") IN("a{sv}") OUT("o"))
        METHOD("Start", IN("o") IN("s") IN("a{sv}") OUT("o"))
        METHOD("NotifyPointerMotionAbsolute", IN("o") IN("a{sv}") IN("u") IN("d") IN("d"))
        PROP("version") PROP("AvailableDeviceTypes"))
    INTERFACE(REQUEST, METHOD("Close", "") "<signal name='Response'><arg type='u'/><arg type='a{sv}'/></signal>")
    INTERFACE(SESSION, METHOD("Close", "") "<signal name='Closed'><arg type='a{sv}'/></signal>")
    "</node>";

typedef struct {
    const gchar *scenario;
    const gchar *image;
    GDBusNodeInfo *info;
    gchar *owner;
    gchar *session;
    guint phase;
} Fixture;

static void handle(GDBusConnection *, const gchar *, const gchar *, const gchar *, const gchar *,
                   GVariant *, GDBusMethodInvocation *, gpointer);

static GVariant *get_property(GDBusConnection *bus G_GNUC_UNUSED, const gchar *sender G_GNUC_UNUSED,
                              const gchar *path G_GNUC_UNUSED, const gchar *iface,
                              const gchar *name, GError **error G_GNUC_UNUSED, gpointer data) {
    Fixture *f = data;
    if (g_str_equal(name, "version"))
        return g_variant_new_uint32(g_str_equal(iface, CAST) && !g_str_equal(f->scenario, "old") ? 6u : 2u);
    return g_variant_new_uint32(g_str_equal(name, "AvailableSourceTypes") ? 1u : 3u);
}

static const GDBusInterfaceVTable vtable = {.method_call = handle, .get_property = get_property};

static void expose(GDBusConnection *bus, Fixture *f, const gchar *path, const gchar *iface) {
    GDBusInterfaceInfo *info = g_dbus_node_info_lookup_interface(f->info, iface);
    g_assert_cmpuint(g_dbus_connection_register_object(bus, path, info, &vtable, f, NULL, NULL), >, 0);
}

static gchar *object_path(const gchar *sender, const gchar *kind, const gchar *token) {
    g_autofree gchar *name = g_strdup(sender + 1);
    return g_build_path("/", BASE, kind, g_strdelimit(name, ".", '_'), token, NULL);
}

static void event(const gchar *line) {
    puts(line);
    fflush(stdout);
}

static void handle(GDBusConnection *bus, const gchar *sender, const gchar *path, const gchar *iface,
                   const gchar *method, GVariant *params, GDBusMethodInvocation *call, gpointer data) {
    Fixture *f = data;
    if (!f->owner) f->owner = g_strdup(sender);
    g_assert_cmpstr(sender, ==, f->owner);
    if (g_str_equal(method, "Close")) {
        if (g_str_equal(iface, SESSION)) {
            g_assert_cmpstr(path, ==, f->session);
            event("session-closed");
        } else {
            g_assert_cmpstr(iface, ==, REQUEST);
            event("request-closed");
        }
        g_dbus_method_invocation_return_value(call, NULL);
        return;
    }
    g_autoptr(GVariant) options = NULL;
    const gchar *session = NULL;
    if (g_str_equal(method, "NotifyPointerMotionAbsolute")) {
        guint32 node;
        gdouble x, y;
        g_variant_get(params, "(&o@a{sv}udd)", &session, &options, &node, &x, &y);
        g_assert_cmpstr(session, ==, f->session);
        g_assert_cmpuint(f->phase++, ==, 5);
        printf("move:%u:%.0f:%.0f\n", node, x, y);
        fflush(stdout);
        if (!g_str_equal(f->scenario, "pending-move")) g_dbus_method_invocation_return_value(call, NULL);
        return;
    }
    if (g_str_equal(method, "OpenPipeWireRemote")) {
        g_variant_get(params, "(&o@a{sv})", &session, &options);
        g_assert_cmpstr(session, ==, f->session);
        g_assert_cmpuint(f->phase++, ==, 4);
        if (g_str_equal(f->scenario, "revoke")) {
            GVariantBuilder details;
            g_variant_builder_init(&details, G_VARIANT_TYPE_VARDICT);
            g_assert_true(g_dbus_connection_emit_signal(bus, sender, f->session, SESSION, "Closed",
                g_variant_new("(a{sv})", &details), NULL));
        }
        int sockets[2];
        g_assert_cmpint(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets), ==, 0);
        const gchar bytes[] = "restricted-remote";
        g_assert_cmpint(write(sockets[0], bytes, sizeof bytes - 1), ==, (ssize_t)(sizeof bytes - 1));
        close(sockets[0]);
        g_autoptr(GUnixFDList) fds = g_unix_fd_list_new();
        gint fd = g_unix_fd_list_append(fds, sockets[1], NULL);
        close(sockets[1]);
        g_assert_cmpint(fd, >=, 0);
        g_dbus_method_invocation_return_value_with_unix_fd_list(call, g_variant_new("(h)", fd), fds);
        return;
    }
    if (g_str_equal(method, "Screenshot"))
        g_variant_get(params, "(s@a{sv})", NULL, &options);
    else if (g_str_equal(method, "CreateSession"))
        g_variant_get(params, "(@a{sv})", &options);
    else if (g_str_equal(method, "Start"))
        g_variant_get(params, "(&os@a{sv})", &session, NULL, &options);
    else
        g_variant_get(params, "(&o@a{sv})", &session, &options);
    if (session) g_assert_cmpstr(session, ==, f->session);
    const gchar *token = NULL;
    g_assert_true(g_variant_lookup(options, "handle_token", "&s", &token));
    g_autofree gchar *request = object_path(sender, "request", token);
    expose(bus, f, request, REQUEST);
    GVariantBuilder result;
    g_variant_builder_init(&result, G_VARIANT_TYPE_VARDICT);
    guint32 status = 0;
    if (g_str_equal(method, "Screenshot")) {
        gboolean interactive = FALSE;
        g_assert_true(g_variant_lookup(options, "interactive", "b", &interactive));
        g_assert_true(interactive);
        event("screenshot");
        if (g_str_equal(f->scenario, "pending")) {
            g_variant_builder_clear(&result);
            g_dbus_method_invocation_return_value(call, g_variant_new("(o)", request));
            return;
        }
        if (g_str_equal(f->scenario, "deny")) status = 1;
        else {
            g_autofree gchar *uri = g_str_equal(f->scenario, "remote-uri")
                ? g_strdup("https://127.0.0.1/never-fetched.png") : g_filename_to_uri(f->image, NULL, NULL);
            g_assert_nonnull(uri);
            g_variant_builder_add(&result, "{sv}", "uri", g_variant_new_string(uri));
        }
    } else if (g_str_equal(method, "CreateSession")) {
        g_assert_cmpuint(f->phase++, ==, 0);
        g_assert_true(g_variant_lookup(options, "session_handle_token", "&s", &token));
        f->session = object_path(sender, "session", token);
        expose(bus, f, f->session, SESSION);
        g_variant_builder_add(&result, "{sv}", "session_handle", g_variant_new_string(f->session));
    } else if (g_str_equal(method, "SelectDevices")) {
        g_assert_cmpuint(f->phase++, ==, 1);
        guint32 devices;
        g_assert_true(g_variant_lookup(options, "types", "u", &devices));
        g_assert_cmpuint(devices, ==, 2);
        g_assert_false(g_variant_lookup(options, "restore_token", "&s", &token));
        g_assert_false(g_variant_lookup(options, "persist_mode", "u", &devices));
    } else if (g_str_equal(method, "SelectSources")) {
        g_assert_cmpuint(f->phase++, ==, 2);
        guint32 sources;
        gboolean multiple;
        g_assert_true(g_variant_lookup(options, "types", "u", &sources));
        g_assert_true(g_variant_lookup(options, "multiple", "b", &multiple));
        g_assert_cmpuint(sources, ==, 1);
        g_assert_false(multiple);
    } else {
        g_assert_cmpstr(method, ==, "Start");
        g_assert_cmpuint(f->phase++, ==, 3);
        guint32 devices = g_str_equal(f->scenario, "no-pointer") ? 0u : 2u;
        gint width = g_str_equal(f->scenario, "wrong-size") ? 4 : 2;
        GVariantBuilder streams, info;
        g_variant_builder_init(&streams, G_VARIANT_TYPE("a(ua{sv})"));
        g_variant_builder_init(&info, G_VARIANT_TYPE_VARDICT);
        g_variant_builder_add(&info, "{sv}", "source_type", g_variant_new_uint32(1));
        g_variant_builder_add(&info, "{sv}", "size", g_variant_new("(ii)", width, 3));
        g_variant_builder_add(&info, "{sv}", "pipewire-serial", g_variant_new_uint64(453));
        g_variant_builder_add(&streams, "(ua{sv})", 52u, &info);
        g_variant_builder_add(&result, "{sv}", "devices", g_variant_new_uint32(devices));
        g_variant_builder_add(&result, "{sv}", "streams", g_variant_builder_end(&streams));
    }
    // Emit before replying: a separate gdbus process or a late subscriber loses this signal.
    g_assert_true(g_dbus_connection_emit_signal(bus, sender, request, REQUEST, "Response",
        g_variant_new("(ua{sv})", status, &result), NULL));
    g_dbus_method_invocation_return_value(call, g_variant_new("(o)", request));
}

int main(int argc, char **argv) {
    g_assert_cmpint(argc, ==, 3);
    g_autoptr(GDBusNodeInfo) info = g_dbus_node_info_new_for_xml(xml, NULL);
    g_assert_nonnull(info);
    g_autoptr(GDBusConnection) bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
    g_assert_nonnull(bus);
    g_autoptr(GVariant) reply = g_dbus_connection_call_sync(bus, "org.freedesktop.DBus", "/org/freedesktop/DBus",
        "org.freedesktop.DBus", "RequestName", g_variant_new("(su)", "org.freedesktop.portal.Desktop", 4u),
        G_VARIANT_TYPE("(u)"), G_DBUS_CALL_FLAGS_NONE, 2000, NULL, NULL);
    g_assert_nonnull(reply);
    Fixture f = {.scenario = argv[1], .image = argv[2], .info = info};
    if (!g_str_equal(f.scenario, "no-backends")) {
        expose(bus, &f, BASE, SHOT);
        expose(bus, &f, BASE, REMOTE);
        expose(bus, &f, BASE, CAST);
    }
    event("ready");
    g_autoptr(GMainLoop) loop = g_main_loop_new(NULL, FALSE);
    g_main_loop_run(loop);
    g_free(f.session);
    g_free(f.owner);
    return 0;
}

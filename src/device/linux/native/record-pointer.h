#include <X11/extensions/XI2.h>
#include <dlfcn.h>
#include <poll.h>

/* Stable libXi ABI subset, loaded optionally (the recorder is not a hard dependency). */
typedef struct { int mask_len; unsigned char *mask; } xi_buttons;
typedef struct { int mask_len; unsigned char *mask; double *values; } xi_values;
typedef struct { int base, latched, locked, effective; } xi_modifiers;
typedef struct { int deviceid, mask_len; unsigned char *mask; } xi_event_mask;
typedef struct {
    int deviceid;
    char *name;
    int use, attachment;
    Bool enabled;
    int num_classes;
    void **classes;
} xi_device;
typedef struct {
    int type;
    unsigned long serial;
    Bool send_event;
    Display *display;
    int extension, evtype;
    Time time;
    int deviceid, sourceid, detail;
    Window root, event, child;
    double root_x, root_y, event_x, event_y;
    int flags;
    xi_buttons buttons;
    xi_values values;
    xi_modifiers mods, group;
} xi_event;

static int xi_opcode;
static int (*xi_query_version)(Display *, int *, int *);
static int (*xi_select_events)(Display *, Window, xi_event_mask *, int);
static xi_device *(*xi_query_device)(Display *, int, int *);
static void (*xi_free_devices)(xi_device *);
static int (*xi_get_property)(Display *, int, Atom, long, long, Bool, Atom, Atom *, int *,
                              unsigned long *, unsigned long *, unsigned char **);

static int xi_available(void) {
    int event, error;
    if (!XQueryExtension(display, "XInputExtension", &xi_opcode, &event, &error)) return 0;
    void *xi = dlopen("libXi.so.6", RTLD_NOW | RTLD_LOCAL);
    if (!xi) return 0;
    xi_query_version = dlsym(xi, "XIQueryVersion");
    xi_select_events = dlsym(xi, "XISelectEvents");
    xi_query_device = dlsym(xi, "XIQueryDevice");
    xi_free_devices = dlsym(xi, "XIFreeDeviceInfo");
    xi_get_property = dlsym(xi, "XIGetProperty");
    int major = 2, minor = 0;
    return xi_query_version && xi_select_events && xi_query_device && xi_free_devices && xi_get_property &&
        xi_query_version(display, &major, &minor) == Success && major >= 2;
}

static bool physical_pointer(const xi_device *d, Atom device_node) {
    if (!device_node || !d->enabled || d->use != XISlavePointer || !d->name ||
        strcasestr(d->name, "xtest")) return false;
    Atom kind = None;
    int format = 0;
    unsigned long n = 0, remaining = 0;
    unsigned char *node = NULL;
    const int status = xi_get_property(display, d->deviceid, device_node, 0, 16, False, XA_STRING,
                                       &kind, &format, &n, &remaining, &node);
    const char prefix[] = "/dev/input/event";
    if (node && n && node[n - 1] == '\0') n--;
    bool match = status == Success && kind == XA_STRING && format == 8 && node &&
        remaining == 0 && n > sizeof(prefix) - 1 && !memcmp(node, prefix, sizeof(prefix) - 1);
    for (unsigned long j = sizeof(prefix) - 1; match && j < n; j++)
        if (node[j] < '0' || node[j] > '9') match = false;
    if (node) XFree(node);
    return match;
}

static bool record_available(void) {
    if (!xi_available()) return false;
    const Atom node = XInternAtom(display, "Device Node", True);
    if (!node) return false;
    int count = 0;
    xi_device *devices = xi_query_device(display, XIAllDevices, &count);
    if (!devices) return false;
    bool available = false;
    for (int i = 0; i < count && !available; i++) available = physical_pointer(&devices[i], node);
    xi_free_devices(devices);
    return available && !error_seen;
}

/* Align the server's event timestamp to local capture time before accepting input. */
static bool timestamp_anchor(Time *server, uint64_t *wall) {
    XSetWindowAttributes attr = {.event_mask = PropertyChangeMask};
    Window clock = XCreateWindow(display, root, 0, 0, 1, 1, 0, 0, InputOnly,
                                 CopyFromParent, CWEventMask, &attr);
    const uint64_t before = millis(CLOCK_REALTIME);
    const unsigned char byte = 0;
    XChangeProperty(display, clock, XA_WM_NAME, XA_STRING, 8, PropModeReplace, &byte, 1);
    XEvent event;
    XWindowEvent(display, clock, PropertyChangeMask, &event);
    const uint64_t after = millis(CLOCK_REALTIME);
    XDestroyWindow(display, clock);
    if (after < before || after - before > 30 || error_seen) return false;
    *server = event.xproperty.time;
    *wall = before + (after - before) / 2;
    return true;
}

static int record(Window w, const struct subject *s, uint64_t deadline) {
    if (!xi_available()) return fail("xi");
    const char *why = check(w, s, true);
    if (why) return fail(why);
    int count = 0;
    xi_device *devices = xi_query_device(display, XIAllDevices, &count);
    if (!devices) return fail("xi");
    const Atom device_node = XInternAtom(display, "Device Node", True);
    unsigned char bits[XIMaskLen(XI_Motion)] = {0};
    XISetMask(bits, XI_ButtonPress);
    XISetMask(bits, XI_ButtonRelease);
    XISetMask(bits, XI_Motion);
    int selected = 0;
    for (int i = 0; i < count; i++) {
        if (!physical_pointer(&devices[i], device_node)) continue;
        /* Master-device selection takes precedence over core events and can
         * steal the application's click. Observe only the physical source;
         * Xorg independently delivers the corresponding master event. */
        xi_event_mask mask = { devices[i].deviceid, sizeof(bits), bits };
        if (xi_select_events(display, w, &mask, 1) != Success) {
            xi_free_devices(devices); return fail("record_unavailable");
        }
        selected++;
    }
    if (!selected) { xi_free_devices(devices); return fail("record_no_pointer"); }
    XSelectInput(display, w, StructureNotifyMask | FocusChangeMask);
    XSync(display, False);
    if (error_seen) { xi_free_devices(devices); return fail("record_unavailable"); }
    Time server_time;
    uint64_t wall_time;
    if (!timestamp_anchor(&server_time, &wall_time)) {
        xi_free_devices(devices); return fail("record_unavailable");
    }
    puts("ready");
    fflush(stdout);
    struct pollfd fds[] = {{ ConnectionNumber(display), POLLIN, 0 }, { STDIN_FILENO, POLLIN, 0 }};
    unsigned int events = 0;
    int gesture_source = 0;
    while (!stopped && !why) {
        const bool final = millis(CLOCK_REALTIME) >= deadline;
        if (!final && !XPending(display)) {
            if (poll(fds, 2, 60) < 0 && errno != EINTR) { why = "transport"; break; }
            if ((fds[1].revents & (POLLIN | POLLHUP)) && millis(CLOCK_REALTIME) < deadline) {
                why = "cancelled"; break;
            }
        }
        why = check(w, s, true); /* A server round trip also flushes pending pointer events. */
        if (why) break;
        for (unsigned int drained = 0; !stopped && XPending(display); drained++) {
            if (drained >= 8192) { why = "record_limit"; break; }
            XEvent x;
            XNextEvent(display, &x);
            if (x.type == DestroyNotify || x.type == UnmapNotify || x.type == ConfigureNotify ||
                (x.type == FocusOut && x.xfocus.mode == NotifyNormal &&
                 x.xfocus.detail != NotifyInferior)) { why = "record_changed"; break; }
            if (x.type != GenericEvent || x.xcookie.extension != xi_opcode ||
                !XGetEventData(display, &x.xcookie)) continue;
            if (x.xcookie.evtype == XI_ButtonPress || x.xcookie.evtype == XI_ButtonRelease ||
                x.xcookie.evtype == XI_Motion) {
                const xi_event *event = x.xcookie.data;
                const int32_t elapsed = event ? (int32_t)((uint32_t)event->time - (uint32_t)server_time) : -1;
                const uint64_t stamp = wall_time + (elapsed > 0 ? (uint32_t)elapsed : 0);
                if (event && elapsed >= 0 && stamp < deadline && !event->send_event &&
                    event->event == w && event->deviceid == event->sourceid) {
                    const double x = event->event_x, y = event->event_y;
                    const bool wheel = event->evtype != XI_Motion && event->detail >= 4 && event->detail <= 7;
                    /* XI 2.0 represents hardware-wheel detents as legacy
                     * button edges, potentially marked emulated. Ignore
                     * smooth/emulated motion; never treat emulated clicks as real. */
                    const bool emulated = (event->flags & XIPointerEmulated) != 0;
                    if (++events > 8192) why = "record_limit";
                    else if (!(emulated && event->evtype == XI_Motion && !gesture_source)) {
                        if ((!emulated || wheel) && (!gesture_source || event->sourceid == gesture_source) &&
                            !(event->mods.base | event->mods.latched) &&
                            x >= 0 && x < s->width && y >= 0 && y < s->height &&
                            owns_point(w, s, (int)x, (int)y)) {
                            const char *kind = event->evtype == XI_ButtonPress ? "press" :
                                event->evtype == XI_ButtonRelease ? "release" : "motion";
                            if (event->evtype == XI_ButtonPress) gesture_source = event->sourceid;
                            if (event->evtype == XI_ButtonRelease) gesture_source = 0;
                            printf("%s %" PRIu64 " %.12f %.12f %d\n", kind, stamp,
                                   ((int)x + 0.5) / s->width, ((int)y + 0.5) / s->height, event->detail);
                        } else {
                            printf("reset %" PRIu64 "\n", stamp);
                        }
                        fflush(stdout);
                    }
                }
            }
            XFreeEventData(display, &x.xcookie);
            if (why) break;
        }
        if (final) break;
    }
    xi_free_devices(devices);
    if (why || stopped) return fail(why ? why : "cancelled");
    puts("complete");
    return 0;
}

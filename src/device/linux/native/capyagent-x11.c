/* Local X11 helper. All numbers in the IPC are bounded; no shell or X11 hooks. */
#define _GNU_SOURCE
#include <X11/Xatom.h>
#include <X11/Xlibint.h>
#include <X11/Xutil.h>
#include <X11/XKBlib.h>
#include <X11/extensions/XResproto.h>
#include <X11/extensions/randrproto.h>
#include <X11/extensions/xtestproto.h>
#include <X11/keysym.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <png.h>
#include <signal.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define MAX_WINDOWS 2048
#define MAX_PIXELS (4096u * 2160u)
#define MAX_PNG (40u * 1024u * 1024u)

static Display *display;
static Window root;
static int error_seen, xres, xtest;
static bool input_command, injection_begun;
static int screen_width, screen_height, screen_dpi;
static int randr_opcode, randr_event;
static uint64_t screen_layout;
static Atom pid_property, title_property, utf8;
static uint64_t boot_time_ms;
static volatile sig_atomic_t stopped;

static int xerror(Display *unused, XErrorEvent *event) {
    (void)unused;
    error_seen = event->error_code;
    return 0;
}
static void stop(int sig) { (void)sig; stopped = 1; }
static int fail(const char *reason) {
    if (input_command && !injection_begun) puts("not_sent");
    fprintf(stderr, "%s\n", reason);
    return 1;
}
static uint64_t millis(clockid_t clock) {
    struct timespec ts;
    clock_gettime(clock, &ts);
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)ts.tv_nsec / 1000000;
}
static uint64_t number(const char *text) {
    char *end;
    errno = 0;
    unsigned long long value = strtoull(text, &end, 0);
    if (errno || !*text || *end || *text == '-') exit(fail("argument"));
    return value;
}
static int integer(const char *text) {
    char *end;
    errno = 0;
    long value = strtol(text, &end, 10);
    if (errno || !*text || *end || value < INT_MIN || value > INT_MAX) exit(fail("argument"));
    return (int)value;
}

static unsigned char *property(Window window, Atom key, Atom type, int format, long limit,
                               unsigned long *count) {
    Atom actual;
    int size;
    unsigned long bytes_after;
    unsigned char *data = NULL;
    if (XGetWindowProperty(display, window, key, 0, limit, False, type, &actual, &size,
                           count, &bytes_after, &data) != Success || actual != type ||
        size != format || bytes_after) {
        if (data) XFree(data);
        return NULL;
    }
    return data;
}

/* The owning client PID is supplied by the X server, not by a window property. */
static unsigned long owner_pid(Window window) {
    Display *dpy = display;
    LockDisplay(dpy);
    xXResQueryClientIdsReq *req = _XGetRequest(dpy, xres,
        sz_xXResQueryClientIdsReq + sz_xXResClientIdSpec);
    req->XResReqType = X_XResQueryClientIds;
    req->numSpecs = 1;
    xXResClientIdSpec *spec = (void *)(req + 1);
    spec->client = window;
    spec->mask = X_XResLocalClientPIDMask;
    xXResQueryClientIdsReply reply;
    unsigned long pid = 0;
    if (_XReply(dpy, (xReply *)&reply, 0, False)) {
        if (reply.numIds == 1 && reply.length == 4) {
            CARD32 words[4];
            _XRead(dpy, (char *)words, sizeof(words));
            if (words[1] == X_XResLocalClientPIDMask && (words[2] == 1 || words[2] == 4))
                pid = words[3];
        } else if (reply.length) {
            _XEatDataWords(dpy, reply.length);
        }
    }
    UnlockDisplay(dpy);
    SyncHandle();
    return pid;
}

/* Keep a per-screen generation for local dispatch, not a claim about app scaling.
 * MM comes from X11 setup; RandR changes on this connection invalidate it. */
static Bool randr_change(Display *unused, XEvent *event, XPointer arg) {
    (void)unused; (void)arg;
    return event->type == randr_event + RRScreenChangeNotify || event->type == randr_event + RRNotify;
}

static Bool randr_wire_event(Display *dpy, XEvent *event, xEvent *wire) {
    /* We only use event presence; no libXrandr or display-setting changes. */
    *event = (XEvent){0};
    event->type = wire->u.u.type & 0x7f;
    event->xany.display = dpy;
    return True;
}

static bool screen_unchanged(void) {
    XEvent event;
    return !randr_opcode || !XCheckIfEvent(display, &event, randr_change, NULL);
}

static bool init_screen(void) {
    Display *dpy = display;
    const int screen = DefaultScreen(display);
    const int mm = DisplayWidthMM(display, screen), vertical_mm = DisplayHeightMM(display, screen);
    screen_width = DisplayWidth(display, screen);
    screen_height = DisplayHeight(display, screen);
    screen_dpi = mm > 0 ? (int)(screen_width * 25.4 / mm + 0.5) : 0;
    if (!screen_dpi) return false;
    screen_layout = (uint64_t)(unsigned int)mm << 32 | (unsigned int)vertical_mm;
    int error;
    if (!XQueryExtension(display, RANDR_NAME, &randr_opcode, &randr_event, &error)) return true;
    XESetWireToEvent(dpy, randr_event + RRScreenChangeNotify, randr_wire_event);
    XESetWireToEvent(dpy, randr_event + RRNotify, randr_wire_event);
    LockDisplay(dpy);
    xRRQueryVersionReq *version = _XGetRequest(dpy, randr_opcode, sz_xRRQueryVersionReq);
    version->randrReqType = X_RRQueryVersion;
    version->majorVersion = 1;
    version->minorVersion = 6;
    xRRQueryVersionReply negotiated;
    const bool supported = _XReply(dpy, (xReply *)&negotiated, 0, True) && negotiated.majorVersion == 1;
    if (!supported) { UnlockDisplay(dpy); return false; }
    const unsigned int minor = negotiated.minorVersion;
    xRRSelectInputReq *select = _XGetRequest(dpy, randr_opcode, sz_xRRSelectInputReq);
    select->randrReqType = X_RRSelectInput;
    select->window = root;
    select->enable = RRScreenChangeNotifyMask;
    select->pad2 = 0;
    if (minor >= 2) select->enable |= RRCrtcChangeNotifyMask | RROutputChangeNotifyMask | RROutputPropertyNotifyMask;
    if (minor >= 4) select->enable |= RRProviderChangeNotifyMask | RRProviderPropertyNotifyMask | RRResourceChangeNotifyMask;
    uint64_t timestamp = 0, config = 0;
    bool ok;
    if (minor >= 2) {
        xRRGetScreenResourcesReq *req = _XGetRequest(dpy, randr_opcode, sz_xRRGetScreenResourcesReq);
        req->randrReqType = minor >= 3 ? X_RRGetScreenResourcesCurrent : X_RRGetScreenResources;
        req->window = root;
        xRRGetScreenResourcesReply reply;
        ok = _XReply(dpy, (xReply *)&reply, 0, True);
        if (ok) { timestamp = reply.timestamp; config = reply.configTimestamp; }
    } else {
        xRRGetScreenInfoReq *req = _XGetRequest(dpy, randr_opcode, sz_xRRGetScreenInfoReq);
        req->randrReqType = X_RRGetScreenInfo;
        req->window = root;
        xRRGetScreenInfoReply reply;
        ok = _XReply(dpy, (xReply *)&reply, 0, True);
        if (ok) { timestamp = reply.timestamp; config = reply.configTimestamp; }
    }
    UnlockDisplay(dpy);
    SyncHandle();
    screen_layout = (screen_layout ^ timestamp) * UINT64_C(1099511628211) ^ config;
    return ok && !error_seen && screen_unchanged();
}

struct subject {
    unsigned long pid;
    uint64_t start, dev, ino;
    char exe[PATH_MAX];
    int x, y, width, height;
    int screen_width, screen_height, screen_dpi;
    uint64_t screen_layout;
};

static bool linux_process(struct subject *s) {
    if (s->pid < 2 || s->pid > INT_MAX) return false;
    char path[64], line[8192];
    struct stat info;
    snprintf(path, sizeof(path), "/proc/%lu", s->pid);
    if (stat(path, &info) != 0 || info.st_uid != geteuid()) return false;
    snprintf(path, sizeof(path), "/proc/%lu/stat", s->pid);
    FILE *stat_file = fopen(path, "re");
    if (!stat_file) return false;
    size_t len = fread(line, 1, sizeof(line) - 1, stat_file);
    fclose(stat_file);
    line[len] = 0;
    char *cursor = strrchr(line, ')');
    if (!cursor || cursor[1] != ' ') return false;
    cursor += 2;
    for (int field = 3; field < 22; field++) {
        cursor = strchr(cursor, ' ');
        if (!cursor) return false;
        cursor++;
    }
    char *end;
    s->start = strtoull(cursor, &end, 10);
    if (!s->start || *end != ' ') return false;
    snprintf(path, sizeof(path), "/proc/%lu/exe", s->pid);
    ssize_t size = readlink(path, s->exe, sizeof(s->exe) - 1);
    if (size < 1 || (size_t)size == sizeof(s->exe) - 1 || stat(path, &info) != 0) return false;
    s->exe[size] = 0;
    s->dev = info.st_dev;
    s->ino = info.st_ino;
    return s->exe[0] == '/' && !strstr(s->exe, " (deleted)");
}

static bool subject(Window window, struct subject *s) {
    Window child;
    XWindowAttributes attr;
    unsigned long count;
    error_seen = 0;
    if (!XGetWindowAttributes(display, window, &attr) || attr.root != root ||
        attr.map_state != IsViewable || attr.class != InputOutput || !attr.width || !attr.height ||
        !XTranslateCoordinates(display, window, root, 0, 0, &s->x, &s->y, &child)) return false;
    s->width = attr.width;
    s->height = attr.height;
    unsigned char *p = property(window, pid_property, XA_CARDINAL, 32, 1, &count);
    unsigned long announced = p && count == 1 ? *(unsigned long *)p : 0;
    if (p) XFree(p);
    if (!announced || (s->pid = owner_pid(window)) != announced || error_seen) return false;
    return linux_process(s);
}

static void hex(const char *value, size_t limit) {
    if (!value) return;
    for (; *value && limit; value++, limit--) printf("%02x", (unsigned char)*value);
}
static bool print_window(Window window) {
    struct subject s;
    if (!subject(window, &s)) return false;
    XClassHint hint = {0};
    XGetClassHint(display, window, &hint);
    unsigned long count;
    unsigned char *title = property(window, title_property, utf8, 8, 256, &count);
    char *legacy = NULL;
    if (!title) XFetchName(display, window, &legacy);
    printf("0x%lx\t%lu\t%" PRIu64 "\t%" PRIu64 "\t%" PRIu64 "\t%d\t%d\t%d\t%d\t%d\t%d\t%d\t%" PRIu64 "\t%" PRIu64 "\t",
           window, s.pid, s.start, s.dev, s.ino, s.x, s.y, s.width, s.height,
           screen_width, screen_height, screen_dpi, screen_layout,
           boot_time_ms + s.start * 1000 / (uint64_t)sysconf(_SC_CLK_TCK));
    hex(s.exe, PATH_MAX);
    putchar('\t');
    hex(hint.res_class, 256);
    putchar('\t');
    hex(title ? (char *)title : legacy, 1024);
    putchar('\n');
    if (title) XFree(title);
    if (legacy) XFree(legacy);
    if (hint.res_class) XFree(hint.res_class);
    if (hint.res_name) XFree(hint.res_name);
    return true;
}

static void list_tree(Window window, int depth, unsigned int *budget) {
    if (!depth || !*budget) return;
    Window r, parent, *children;
    unsigned int count;
    if (!XQueryTree(display, window, &r, &parent, &children, &count)) return;
    for (unsigned int i = 0; i < count && *budget; i++) {
        (*budget)--;
        if (!print_window(children[i])) list_tree(children[i], depth - 1, budget);
    }
    if (children) XFree(children);
}

/* Never infer that a child with focus belongs to the top-level target. */
static bool focused_on(Window target, unsigned long pid) {
    Window w;
    int revert;
    XGetInputFocus(display, &w, &revert);
    for (int depth = 0; depth < 16 && w != PointerRoot && w != None && w != root; depth++) {
        if (owner_pid(w) != pid) return false;
        if (w == target) return true;
        Window r, parent, *children;
        unsigned int count;
        if (!XQueryTree(display, w, &r, &parent, &children, &count)) return false;
        if (children) XFree(children);
        w = parent;
    }
    return false;
}

static Window focused(void) {
    Window w;
    int revert;
    XGetInputFocus(display, &w, &revert);
    if (w == PointerRoot || w == None || w == root) return None;
    for (int depth = 0; depth < 16 && w != root; depth++) {
        struct subject s;
        if (subject(w, &s)) return w;
        Window r, parent, *children;
        unsigned int count;
        if (!XQueryTree(display, w, &r, &parent, &children, &count)) return None;
        if (children) XFree(children);
        w = parent;
    }
    return None;
}

#include "capture-input.h"
#include "record-pointer.h"

int main(int argc, char **argv) {
    if (argc < 2) return fail("argument");
    if (!strcmp(argv[1], "decode")) return decode();
    input_command = !strcmp(argv[1], "input");
    const char *name = getenv("DISPLAY");
    if (!name || name[0] != ':' || name[1] < '0' || name[1] > '9' ||
        strspn(name + 1, "0123456789.") != strlen(name + 1)) return fail("display");
    struct sigaction signals = {.sa_handler = stop};
    sigemptyset(&signals.sa_mask);
    sigaction(SIGTERM, &signals, NULL);
    sigaction(SIGINT, &signals, NULL);
    const pid_t parent = getppid();
    if (parent <= 1 || prctl(PR_SET_PDEATHSIG, SIGTERM) != 0 || getppid() != parent)
        return fail("cancelled");
    XSetErrorHandler(xerror);
    if (!(display = XOpenDisplay(name))) return fail("display");
    int event, error;
    if (!XQueryExtension(display, "X-Resource", &xres, &event, &error)) return fail("xres");
    XQueryExtension(display, "XTEST", &xtest, &event, &error);
    root = DefaultRootWindow(display);
    if (!init_screen()) return fail("geometry");
    FILE *proc_stat = fopen("/proc/stat", "re");
    if (!proc_stat) return fail("identity");
    char line[256];
    while (fgets(line, sizeof(line), proc_stat)) {
        if (sscanf(line, "btime %" SCNu64, &boot_time_ms) == 1) break;
    }
    fclose(proc_stat);
    if (!boot_time_ms || sysconf(_SC_CLK_TCK) < 1) return fail("identity");
    boot_time_ms *= 1000;
    pid_property = XInternAtom(display, "_NET_WM_PID", False);
    title_property = XInternAtom(display, "_NET_WM_NAME", False);
    utf8 = XInternAtom(display, "UTF8_STRING", False);
    const char *cmd = argv[1];
    if (!strcmp(cmd, "probe")) { printf("%d\t%d\n", xtest != 0, record_available()); return 0; }
    if (!strcmp(cmd, "list")) {
        unsigned long count;
        unsigned char *p = property(root, XInternAtom(display, "_NET_CLIENT_LIST", False),
                                    XA_WINDOW, 32, MAX_WINDOWS, &count);
        if (p) {
            for (unsigned long i = 0; i < count && !stopped; i++) print_window(((Window *)p)[i]);
            XFree(p);
        } else {
            unsigned int budget = MAX_WINDOWS;
            list_tree(root, 4, &budget);
        }
        return 0;
    }
    if (!strcmp(cmd, "foreground")) {
        const Window w = focused();
        if (w) printf("0x%lx\n", w);
        return 0;
    }
    if (argc < 3) return fail("argument");
    const Window w = number(argv[2]);
    if (!strcmp(cmd, "describe")) return print_window(w) ? 0 : fail("window");
    if (argc < 15) return fail("argument");
    const struct subject expected = {
        .pid = number(argv[3]), .start = number(argv[4]), .dev = number(argv[5]),
        .ino = number(argv[6]), .x = integer(argv[7]), .y = integer(argv[8]),
        .width = integer(argv[9]), .height = integer(argv[10]),
        .screen_width = integer(argv[11]), .screen_height = integer(argv[12]),
        .screen_dpi = integer(argv[13]), .screen_layout = number(argv[14]),
    };
    if (!strcmp(cmd, "state") && argc == 15) return window_state(w, &expected);
    if (!strcmp(cmd, "capture") && argc == 20) {
        const int focus = integer(argv[19]);
        if (focus != 0 && focus != 1) return fail("argument");
        return capture(w, &expected, integer(argv[15]), integer(argv[16]),
                       integer(argv[17]), integer(argv[18]), focus != 0);
    }
    if (input_command && argc >= 21) {
        return input(w, &expected, number(argv[15]), number(argv[16]), argv[17], argc - 18, argv + 18);
    }
    if (!strcmp(cmd, "record") && argc == 16) return record(w, &expected, number(argv[15]));
    return fail("argument");
}

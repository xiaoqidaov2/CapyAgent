#define _POSIX_C_SOURCE 200809L
#include <X11/Xlibint.h>
#include <X11/Xatom.h>
#include <X11/extensions/randrproto.h>
#include <X11/keysym.h>
#include <poll.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static void pid_of(Display *d, Window w, unsigned long pid) {
    Atom property = XInternAtom(d, "_NET_WM_PID", False);
    XChangeProperty(d, w, property, XA_CARDINAL, 32, PropModeReplace,
                    (unsigned char *)&pid, 1);
}

static bool error_seen;
static int xerror(Display *unused, XErrorEvent *event) {
    (void)unused; (void)event;
    error_seen = true;
    return 0;
}

static bool change_dpi(Display *dpy, Window root) {
    int opcode, event, error;
    if (!XQueryExtension(dpy, RANDR_NAME, &opcode, &event, &error)) return false;
    LockDisplay(dpy);
    const int screen = DefaultScreen(dpy);
    xRRSetScreenSizeReq *change = _XGetRequest(dpy, opcode, sz_xRRSetScreenSizeReq);
    change->randrReqType = X_RRSetScreenSize;
    change->window = root;
    change->width = DisplayWidth(dpy, screen);
    change->height = DisplayHeight(dpy, screen);
    change->widthInMillimeters = 2 * DisplayWidthMM(dpy, screen);
    change->heightInMillimeters = 2 * DisplayHeightMM(dpy, screen);
    UnlockDisplay(dpy);
    SyncHandle();
    error_seen = false;
    XSync(dpy, False);
    return !error_seen;
}

int main(int argc, char **argv) {
    Display *d = XOpenDisplay(NULL);
    if (!d) return 1;
    XSetErrorHandler(xerror);
    Window root = DefaultRootWindow(d);
    Window target = XCreateSimpleWindow(d, root, 20, 20, 96, 72, 0, 0, 0xff0000);
    const bool launched = argc == 3 && !strcmp(argv[1], "--launch-test") && !strcmp(argv[2], "literal ; value");
    if (argc != 1 && !launched) return 4;
    Window other = launched ? None : XCreateSimpleWindow(d, root, 180, 20, 96, 72, 0, 0, 0x010203);
    XStoreName(d, target, "Capy Fixture");
    /* The other window is deliberately missing both title and WM_CLASS. */
    pid_of(d, target, getpid());
    if (other) pid_of(d, other, getpid());
    XSelectInput(d, target, ButtonPressMask | ButtonReleaseMask | KeyPressMask | KeyReleaseMask);
    XMapWindow(d, target);
    if (other) XMapWindow(d, other);
    if (!launched) XSetInputFocus(d, target, RevertToPointerRoot, CurrentTime);
    XSync(d, False);
    if (launched) {
        FILE *marker = fopen(".launch-fixture", "wx");
        if (!marker) return 5;
        fprintf(marker, "%ld\n", (long)getpid());
        fclose(marker);
        for (;;) {
            XEvent event;
            XNextEvent(d, &event);
        }
    }
    printf("0x%lx\n", target);
    fflush(stdout);
    struct pollfd fds[] = {{ ConnectionNumber(d), POLLIN, 0 }, { STDIN_FILENO, POLLIN, 0 }};
    int drag_x = 0;
    char key_edges[65];
    size_t edges = 0;
    bool alive = true;
    unsigned long color = 0xff0000;
    for (;;) {
        while (XPending(d)) {
            XEvent event;
            XNextEvent(d, &event);
            unsigned long next = color;
            if (event.type == ButtonPress && event.xbutton.button == 1) next = 0x00ff00;
            if (event.type == KeyPress || event.type == KeyRelease) {
                const KeySym symbol = XLookupKeysym(&event.xkey, 0);
                if (event.type == KeyPress && symbol == XK_k) next = 0x0000ff;
                if ((symbol == XK_Tab || symbol == XK_b) && edges + 2 < sizeof(key_edges)) {
                    key_edges[edges++] = event.type == KeyPress ? '+' : '-';
                    key_edges[edges++] = symbol == XK_Tab ? 'T' : 'b';
                }
            }
            if (event.type == ButtonPress && event.xbutton.button == 3) drag_x = event.xbutton.x;
            if (event.type == ButtonRelease && event.xbutton.button == 3 && event.xbutton.x - drag_x > 40) next = 0xffff00;
            if (event.type == ButtonPress && event.xbutton.button == 6) next = 0xffffff;
            if (next != color && alive) {
                color = next;
                XSetWindowBackground(d, target, color);
                XClearWindow(d, target);
                XFlush(d);
            }
        }
        if (poll(fds, 2, -1) <= 0) break;
        if (fds[0].revents & POLLIN) continue;
        if (fds[1].revents & (POLLIN | POLLHUP)) {
            char command[64];
            if (!fgets(command, sizeof(command), stdin)) break;
            if (!strcmp(command, "focus-other\n")) XSetInputFocus(d, other, RevertToPointerRoot, CurrentTime);
            if (!strcmp(command, "focus-target\n")) XSetInputFocus(d, target, RevertToPointerRoot, CurrentTime);
            if (!strcmp(command, "hide-other\n")) XUnmapWindow(d, other);
            if (!strcmp(command, "show-other\n")) XMapWindow(d, other);
            if (!strcmp(command, "occlude\n")) XMoveResizeWindow(d, other, 50, 50, 60, 50);
            if (!strcmp(command, "unocclude\n")) XMoveResizeWindow(d, other, 180, 20, 96, 72);
            if (!strcmp(command, "grab-pointer\n")) {
                if (XGrabPointer(d, other, False, ButtonPressMask | ButtonReleaseMask,
                        GrabModeAsync, GrabModeAsync, None, None, CurrentTime) != GrabSuccess) return 3;
            }
            if (!strcmp(command, "ungrab-pointer\n")) XUngrabPointer(d, CurrentTime);
            if (!strcmp(command, "key-order\n")) {
                key_edges[edges] = '\0';
                puts(key_edges);
                fflush(stdout);
                edges = 0;
                continue;
            }
            if (!strcmp(command, "key-state\n")) {
                char keys[32];
                const KeyCode key = XKeysymToKeycode(d, XK_k);
                XQueryKeymap(d, keys);
                fputs(((unsigned char)keys[key / 8] >> (key % 8)) & 1 ? "down\n" : "up\n", stdout);
                fflush(stdout);
                continue;
            }
            if (!strcmp(command, "template-pattern\n")) {
                GC paint = XCreateGC(d, target, 0, NULL);
                XSetForeground(d, paint, 0x102030);
                XDrawPoint(d, target, paint, 3, 3);
                XDrawPoint(d, target, paint, 20, 3);
                XSetForeground(d, paint, 0x304050);
                XDrawPoint(d, target, paint, 4, 3);
                XFreeGC(d, paint);
            }
            if (!strcmp(command, "resize\n")) XResizeWindow(d, target, 100, 76);
            if (!strcmp(command, "change-dpi\n")) {
                puts(change_dpi(d, root) ? "dpi-changed" : "dpi-unavailable");
                fflush(stdout);
                continue;
            }
            if (!strcmp(command, "spoof-pid\n")) pid_of(d, target, getppid());
            if (!strcmp(command, "restore-pid\n")) pid_of(d, target, getpid());
            if (!strcmp(command, "destroy\n")) { XDestroyWindow(d, target); alive = false; }
            XSync(d, False);
            fputs(command, stdout);
            fflush(stdout);
        }
    }
    XCloseDisplay(d);
    return 0;
}

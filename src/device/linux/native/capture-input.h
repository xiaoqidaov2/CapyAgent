/* Included by capyagent-x11.c; keeps Xlib, capture and input in one process. */
static const char *check(Window w, const struct subject *s, bool focus) {
    struct subject live;
    if (!subject(w, &live)) return "window";
    if (s->pid != live.pid || s->start != live.start || s->dev != live.dev || s->ino != live.ino)
        return "identity";
    XWindowAttributes screen;
    if (!XGetWindowAttributes(display, root, &screen) ||
        s->screen_width != screen.width || s->screen_height != screen.height ||
        s->screen_dpi != screen_dpi || s->screen_layout != screen_layout || !screen_unchanged() ||
        s->x != live.x || s->y != live.y ||
        s->width != live.width || s->height != live.height || s->x < 0 || s->y < 0 ||
        s->x > screen.width - s->width || s->y > screen.height - s->height) return "geometry";
    return focus && !focused_on(w, s->pid) ? "focus" : error_seen ? "transport" : NULL;
}

static bool intersects(const XWindowAttributes *a, int x, int y, int width, int height) {
    return a->map_state == IsViewable && a->x < x + width && a->y < y + height &&
        a->x + a->width + 2 * a->border_width > x &&
        a->y + a->height + 2 * a->border_width > y;
}

/* Verify clipping and overlapping, mapped siblings at every ancestor. */
static bool exposed(Window w, int x, int y, int width, int height) {
    Window child;
    for (int depth = 0; w != root && depth < 16; depth++) {
        Window r, parent, *siblings;
        unsigned int count;
        int px, py;
        if (!XQueryTree(display, w, &r, &parent, &siblings, &count)) return false;
        if (siblings) XFree(siblings);
        XWindowAttributes area;
        if (!XGetWindowAttributes(display, parent, &area) ||
            !XTranslateCoordinates(display, w, parent, x, y, &px, &py, &child) ||
            px < 0 || py < 0 || px > area.width - width || py > area.height - height ||
            !XQueryTree(display, parent, &r, &r, &siblings, &count)) return false;
        bool found = false, ok = true;
        for (unsigned int i = 0; i < count; i++) {
            if (siblings[i] == w) { found = true; continue; }
            if (!found) continue;
            XWindowAttributes attr;
            if (!XGetWindowAttributes(display, siblings[i], &attr) ||
                intersects(&attr, px, py, width, height)) { ok = false; break; }
        }
        if (siblings) XFree(siblings);
        if (!found || !ok) return false;
        w = parent;
        x = px;
        y = py;
    }
    return w == root && !error_seen;
}

static bool owns_point(Window w, const struct subject *s, int x, int y) {
    if (x < 0 || y < 0 || x >= s->width || y >= s->height || !exposed(w, x, y, 1, 1)) return false;
    for (int depth = 0; depth < 16; depth++) {
        Window child;
        int px, py;
        if (!XTranslateCoordinates(display, root, w, s->x + x, s->y + y, &px, &py, &child))
            return false;
        if (!child) return !error_seen;
        if (owner_pid(child) != s->pid) return false;
        w = child;
    }
    return false;
}

static int window_state(Window w, const struct subject *s) {
    XGrabServer(display);
    const char *why = check(w, s, false);
    if (why) return fail(why); /* Exiting closes the connection and ungrabs. */
    Window rr, child, parent, *siblings;
    int rx, ry, x, y;
    unsigned int mask, count;
    if (!XQueryPointer(display, root, &rr, &child, &rx, &ry, &x, &y, &mask) ||
        !XQueryTree(display, w, &rr, &parent, &siblings, &count)) return fail("window");
    if (siblings) XFree(siblings);
    if (!XQueryTree(display, parent, &rr, &child, &siblings, &count)) return fail("window");
    unsigned int order = 0;
    while (order < count && siblings[order] != w) order++;
    if (siblings) XFree(siblings);
    const Atom above = XInternAtom(display, "_NET_WM_STATE_ABOVE", False);
    unsigned long items;
    unsigned char *states = property(w, XInternAtom(display, "_NET_WM_STATE", False),
                                     XA_ATOM, 32, 128, &items);
    bool topmost = false;
    if (states) {
        for (unsigned long i = 0; i < items; i++) if (((Atom *)states)[i] == above) topmost = true;
        XFree(states);
    }
    unsigned char *opacity = property(w, XInternAtom(display, "_NET_WM_WINDOW_OPACITY", False),
                                      XA_CARDINAL, 32, 1, &items);
    const double alpha = opacity && items == 1 ? *(unsigned long *)opacity / 4294967295.0 : -1;
    if (opacity) XFree(opacity);
    printf("0x%lx\t%d\t%d\t%lx:%u\t%d\t%.9f\n", focused(), rx, ry, parent, order, topmost, alpha);
    XUngrabServer(display);
    XSync(display, False);
    return error_seen ? fail("window") : 0;
}

/* XGetImage can include inferior windows. Do not capture a foreign child. */
static bool owned_descendants(Window w, unsigned long pid, int x, int y, int width,
                              int height, int depth, unsigned int *budget) {
    Window r, parent, *children;
    unsigned int count;
    if (depth == 0 || !XQueryTree(display, w, &r, &parent, &children, &count)) return false;
    bool ok = true;
    for (unsigned int i = 0; i < count; i++) {
        XWindowAttributes a;
        if (!*budget) { ok = false; break; }
        (*budget)--;
        if (!XGetWindowAttributes(display, children[i], &a)) { ok = false; break; }
        if (a.class != InputOutput || !intersects(&a, x, y, width, height)) continue;
        if (owner_pid(children[i]) != pid ||
            !owned_descendants(children[i], pid, x - a.x - a.border_width,
                               y - a.y - a.border_width, width, height, depth - 1, budget)) {
            ok = false; break;
        }
    }
    if (children) XFree(children);
    return ok;
}

static unsigned char component(unsigned long px, unsigned long mask) {
    if (!mask) return 0;
    while (!(mask & 1)) { px >>= 1; mask >>= 1; }
    return (unsigned char)((uint64_t)(px & mask) * 255 / mask);
}
static int capture(Window w, const struct subject *s, int x, int y, int width, int height, bool focus) {
    if (x < 0 || y < 0 || width < 1 || height < 1 || x > s->width - width ||
        y > s->height - height || (uint64_t)width * height > MAX_PIXELS) return fail("geometry");
    XGrabServer(display);
    const char *why = check(w, s, focus);
    XImage *pixels = NULL;
    XWindowAttributes attr;
    unsigned int budget = MAX_WINDOWS;
    if (!why && (!exposed(w, x, y, width, height) || !XGetWindowAttributes(display, w, &attr) ||
                 attr.visual->class != TrueColor ||
                 !owned_descendants(w, s->pid, x, y, width, height, 16, &budget))) why = "occluded";
    if (!why && !stopped) pixels = XGetImage(display, w, x, y, width, height, AllPlanes, ZPixmap);
    XUngrabServer(display);
    XSync(display, False);
    if (!pixels) return fail(why ? why : (stopped ? "cancelled" : "capture"));
    unsigned char *rgb = malloc((size_t)width * height * 3);
    if (!rgb) { XDestroyImage(pixels); return fail("capture"); }
    unsigned char *p = rgb;
    for (int row = 0; row < height; row++) {
        for (int col = 0; col < width; col++) {
            unsigned long value = XGetPixel(pixels, col, row);
            *p++ = component(value, pixels->red_mask);
            *p++ = component(value, pixels->green_mask);
            *p++ = component(value, pixels->blue_mask);
        }
    }
    XDestroyImage(pixels);
    png_image image = { .version = PNG_IMAGE_VERSION, .width = width, .height = height,
                        .format = PNG_FORMAT_RGB, .flags = PNG_IMAGE_FLAG_FAST };
    const int ok = png_image_write_to_stdio(&image, stdout, 0, rgb, 0, NULL);
    free(rgb);
    return ok ? 0 : fail("capture");
}

static int decode(void) {
    /* Reject oversized compressed inputs before libpng sees them. */
    unsigned char *data = NULL;
    size_t length = 0, capacity = 0;
    while (length <= MAX_PNG) {
        if (length == capacity) {
            capacity = capacity ? capacity * 2 : 8192;
            if (capacity > MAX_PNG + 1) capacity = MAX_PNG + 1;
            void *next = realloc(data, capacity);
            if (!next) { free(data); return fail("decode"); }
            data = next;
        }
        length += fread(data + length, 1, capacity - length, stdin);
        if (feof(stdin) || ferror(stdin)) break;
    }
    png_image image = { .version = PNG_IMAGE_VERSION };
    if (length > MAX_PNG || ferror(stdin) || !png_image_begin_read_from_memory(&image, data, length) ||
        (uint64_t)image.width * image.height > MAX_PIXELS) {
        free(data); png_image_free(&image); return fail("decode");
    }
    image.format = PNG_FORMAT_RGBA;
    const size_t size = PNG_IMAGE_SIZE(image);
    unsigned char *rgba = malloc(size);
    int ok = rgba && png_image_finish_read(&image, NULL, rgba, 0, NULL);
    free(data);
    if (ok) {
        printf("%u %u\n", image.width, image.height);
        ok = fwrite(rgba, 1, size, stdout) == size;
    }
    free(rgba);
    png_image_free(&image);
    return ok ? 0 : fail("decode");
}

static void fake(int type, int detail, int x, int y) {
    Display *dpy = display;
    LockDisplay(dpy);
    xXTestFakeInputReq *msg = _XGetRequest(dpy, xtest, sz_xXTestFakeInputReq);
    memset((char *)msg + 4, 0, sizeof(*msg) - 4);
    msg->xtReqType = X_XTestFakeInput;
    msg->type = type;
    msg->detail = detail;
    msg->root = type == MotionNotify ? root : None;
    msg->rootX = x;
    msg->rootY = y;
    UnlockDisplay(dpy);
    SyncHandle();
}

typedef struct { int type, detail; } pressed;
struct gesture {
    Window window;
    const struct subject *s;
    uint64_t first_deadline, deadline;
    int duration;
    bool sent;
    int x, y; /* Last verified pointer move; -1 for keyboard-only. */
    unsigned int count;
    pressed held[4];
    const char *error;
};

static bool deadline_passed(const struct gesture *g) {
    const uint64_t now = millis(CLOCK_REALTIME);
    return stopped || now >= g->deadline ||
        (!g->sent && (now >= g->first_deadline || g->deadline - now <= (uint64_t)g->duration + 60));
}

static bool pointer_at(const struct gesture *g, bool require_position, bool require_idle) {
    int rx, ry, x, y;
    Window rr, child;
    unsigned int mask;
    XkbStateRec state;
    return XQueryPointer(display, root, &rr, &child, &rx, &ry, &x, &y, &mask) &&
        (!require_position || (rx == g->s->x + g->x && ry == g->s->y + g->y)) &&
        (!require_idle || (!(mask & (Button1Mask | Button2Mask | Button3Mask | Button4Mask | Button5Mask)) &&
            XkbGetState(display, XkbUseCoreKbd, &state) == Success && !(state.base_mods | state.latched_mods) &&
            (g->x >= 0 || state.group == 0)));
}

/* Check foreign active grabs while the server is locked. Passive global
 * shortcuts are not inspectable: XTEST still proves transport, not delivery. */
static bool ungrabbed(Window w, bool pointer) {
    if (pointer) {
        if (XGrabPointer(display, w, False, 0, GrabModeAsync, GrabModeAsync,
                         None, None, CurrentTime) != GrabSuccess) return false;
        XUngrabPointer(display, CurrentTime);
    } else {
        if (XGrabKeyboard(display, w, False, GrabModeAsync, GrabModeAsync,
                          CurrentTime) != GrabSuccess) return false;
        XUngrabKeyboard(display, CurrentTime);
    }
    return true;
}

static bool guarded(struct gesture *g, int type, int detail, int x, int y) {
    if (deadline_passed(g)) { g->error = "cancelled"; return false; }
    const bool pointer = x >= 0;
    XGrabServer(display);
    g->error = check(g->window, g->s, true);
    if (!g->error && pointer && !owns_point(g->window, g->s, x, y)) g->error = "occluded";
    if (!g->error && !pointer_at(g, pointer && g->x >= 0, g->count == 0)) g->error = "busy";
    if (!g->error && (!g->count || !pointer) && !ungrabbed(g->window, pointer)) g->error = "busy";
    if (!g->error && type == KeyPress) {
        char keys[32];
        XQueryKeymap(display, keys);
        if (((unsigned char)keys[detail / 8] >> (detail % 8)) & 1) g->error = "busy";
    }
    if (!g->error && deadline_passed(g)) g->error = "cancelled";
    if (!g->error && error_seen) g->error = "transport";
    if (!g->error) {
        injection_begun = g->sent = true;
        g->x = x;
        g->y = y;
        fake(type, detail, pointer ? g->s->x + x : 0, pointer ? g->s->y + y : 0);
        if (type == KeyPress || type == ButtonPress) g->held[g->count++] = (pressed){type, detail};
    }
    XUngrabServer(display);
    XSync(display, False);
    if (error_seen && !g->error) g->error = "transport";
    return !g->error;
}

/* Release only our own discrete presses, including after lease/focus loss. */
static bool release(struct gesture *g) {
    error_seen = 0;
    while (g->count) {
        const pressed p = g->held[--g->count];
        fake(p.type == KeyPress ? KeyRelease : ButtonRelease, p.detail, 0, 0);
    }
    XSync(display, False);
    if (error_seen) { g->error = "release"; return false; }
    return true;
}
static bool wait_live(struct gesture *g, int ms) {
    const uint64_t until = millis(CLOCK_MONOTONIC) + (uint64_t)ms;
    while (!g->error) {
        if (deadline_passed(g)) { g->error = "cancelled"; break; }
        g->error = check(g->window, g->s, true);
        if (!g->error && g->x >= 0 &&
            (!pointer_at(g, true, false) || !owns_point(g->window, g->s, g->x, g->y))) g->error = "busy";
        const uint64_t now = millis(CLOCK_MONOTONIC);
        if (g->error || now >= until) break;
        const long usec = (long)(until - now < 30 ? until - now : 30) * 1000000L;
        const struct timespec ts = {0, usec};
        if (!stopped) nanosleep(&ts, NULL);
    }
    return !g->error;
}

static bool move(struct gesture *g, int x, int y) {
    if (x < 0 || y < 0 || x >= g->s->width || y >= g->s->height ||
        g->s->x + x > INT16_MAX || g->s->y + y > INT16_MAX) {
        g->error = "geometry"; return false;
    }
    return guarded(g, MotionNotify, 0, x, y);
}

static int keycode(const char *name) {
    KeySym sym = XStringToKeysym(name);
    if (sym == NoSymbol) return 0;
    const int code = XKeysymToKeycode(display, sym);
    /* Refuse mappings needing an unrequested layout change or modifier. */
    return code && XkbKeycodeToKeysym(display, code, 0, 0) == sym ? code : 0;
}

static int input(Window w, const struct subject *s, uint64_t first_deadline, uint64_t deadline,
                 const char *kind, int argc, char **a) {
    struct gesture g = { .window = w, .s = s, .first_deadline = first_deadline,
                         .deadline = deadline, .x = -1, .y = -1 };
    if (!xtest) return fail("xtest");
    if (deadline_passed(&g)) return fail("cancelled");
    const bool chord = !strcmp(kind, "chord");
    if ((!strcmp(kind, "key") || chord) && argc >= 3 && argc <= 6) {
        const int duration = integer(a[0]);
        const int count = integer(a[1]);
        if (count != argc - 2 || duration < 0 || duration > 5000 ||
            (duration && (chord || count != 1))) return fail("argument");
        int codes[4];
        for (int i = 0; i < count; i++) {
            codes[i] = keycode(a[i + 2]);
            if (!codes[i]) return fail("key");
            if (chord) for (int j = 0; j < i; j++) if (codes[i] == codes[j]) return fail("key");
        }
        g.duration = duration;
        for (int i = 0; i < count; i++) {
            if (!guarded(&g, KeyPress, codes[i], -1, -1)) break;
            if (duration) wait_live(&g, duration);
            if (!chord && !release(&g)) break;
        }
    } else if ((!strcmp(kind, "tap") || !strcmp(kind, "wheel") || !strcmp(kind, "hold")) && argc == 4) {
        const int button = integer(a[2]), n = integer(a[3]);
        const bool hold = !strcmp(kind, "hold"), wheel = !strcmp(kind, "wheel");
        if (button < (wheel ? 4 : 1) || button > (wheel ? 7 : 3) || n < 1 ||
            n > (hold ? 5000 : wheel ? 12 : 2)) return fail("argument");
        const int delay = wheel ? 10 : 85;
        g.duration = hold ? n : (n - 1) * delay;
        if (move(&g, integer(a[0]), integer(a[1]))) {
            for (int i = 0; i < (hold ? 1 : n); i++) {
                if (!guarded(&g, ButtonPress, button, g.x, g.y)) break;
                if (hold) wait_live(&g, n);
                if (!release(&g)) break;
                if (i + 1 < n && !hold && !wait_live(&g, delay)) break;
            }
        }
    } else if ((!strcmp(kind, "drag") || !strcmp(kind, "move")) && argc == 7) {
        const int x = integer(a[0]), y = integer(a[1]), tx = integer(a[2]), ty = integer(a[3]);
        const int button = integer(a[4]), duration = integer(a[5]), steps = integer(a[6]);
        if (button < 0 || button > 3 || duration < 1 || duration > 5000 || steps < 1 || steps > 64 ||
            x < 0 || y < 0 || tx < 0 || ty < 0 || x >= s->width || y >= s->height ||
            tx >= s->width || ty >= s->height) return fail("argument");
        g.duration = duration;
        if (move(&g, x, y) && (!button || guarded(&g, ButtonPress, button, g.x, g.y))) {
            for (int i = 1; i <= steps; i++) {
                if (!wait_live(&g, i * duration / steps - (i - 1) * duration / steps) ||
                    !move(&g, x + (tx - x) * i / steps, y + (ty - y) * i / steps)) break;
            }
        }
    } else {
        return fail("argument");
    }
    if (deadline_passed(&g) && !g.error) g.error = "cancelled";
    if (g.count) release(&g);
    if (g.error) {
        if (g.sent) puts(!strcmp(g.error, "release") ? "release_failed" : "unknown");
        return fail(g.error);
    }
    if (!g.sent) return fail("transport");
    puts("sent");
    return 0;
}

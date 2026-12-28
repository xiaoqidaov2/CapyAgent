#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/magic.h>
#include <linux/sched.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__x86_64__) && !defined(__ILP32__)
#define SANDBOX_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
#define SANDBOX_ARCH AUDIT_ARCH_AARCH64
#else
#error Unsupported sandbox architecture
#endif

/* ABI 6 is required at runtime, even when building against earlier UAPI headers. */
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef LANDLOCK_ACCESS_NET_BIND_TCP
#define LANDLOCK_ACCESS_NET_BIND_TCP (1ULL << 0)
#endif
#ifndef LANDLOCK_ACCESS_NET_CONNECT_TCP
#define LANDLOCK_ACCESS_NET_CONNECT_TCP (1ULL << 1)
#endif
#define FS_IOCTL_DEV (1ULL << 15)
#define SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define SCOPE_SIGNAL (1ULL << 1)
struct ruleset_abi6 {
    uint64_t handled_access_fs;
    uint64_t handled_access_net;
    uint64_t scoped;
};

#define FS_READ (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define FS_RUNTIME (FS_READ | LANDLOCK_ACCESS_FS_EXECUTE)
#define FS_COMMAND (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE)
#define FS_WRITE_FILE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define FS_WORKSPACE (FS_RUNTIME | FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR | \
                      LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR | \
                      LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SYM | \
                      LANDLOCK_ACCESS_FS_REFER)
#define FS_HANDLED (FS_WORKSPACE | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_SOCK | \
                    LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK | FS_IOCTL_DEV)

static _Noreturn void unavailable(void)
{
    static const char message[] = "capyagent-sandbox: isolation unavailable\n";
    /* A caller closing stderr must not replace the failure exit status with SIGPIPE. */
    (void)signal(SIGPIPE, SIG_IGN);
    ssize_t ignored = write(STDERR_FILENO, message, sizeof(message) - 1);
    (void)ignored;
    _exit(125);
}

enum path_kind { FILE_OR_DIRECTORY, COMMAND, DEVICE };

static void allow_path(int rules, const struct stat *root, const char *path,
                       uint64_t access, enum path_kind kind, bool optional)
{
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) {
        if (optional && errno == ENOENT)
            return;
        unavailable();
    }
    struct stat st;
    struct statfs fs;
    if (fstat(fd, &st) < 0 || fstatfs(fd, &fs) < 0)
        unavailable();
    switch ((unsigned long)fs.f_type) {
    case PROC_SUPER_MAGIC:
    case SYSFS_MAGIC:
    case DEBUGFS_MAGIC:
    case TRACEFS_MAGIC:
    case SECURITYFS_MAGIC:
    case CGROUP_SUPER_MAGIC:
    case CGROUP2_SUPER_MAGIC:
    case BPF_FS_MAGIC:
    case NSFS_MAGIC:
        unavailable();
    }
    if (kind == DEVICE ? !S_ISCHR(st.st_mode) :
        !S_ISREG(st.st_mode) && (kind == COMMAND || !S_ISDIR(st.st_mode)))
        unavailable();
    if (S_ISDIR(st.st_mode)) {
        if (st.st_dev == root->st_dev && st.st_ino == root->st_ino)
            unavailable();
    } else {
        access &= LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | FS_WRITE_FILE;
    }
    const struct landlock_path_beneath_attr rule = { .allowed_access = access, .parent_fd = fd };
    if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) < 0)
        unavailable();
    close(fd);
}

static void restrict_filesystem(bool shell, char *argv[], int separator)
{
    if (syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) < 6)
        unavailable();
    const struct ruleset_abi6 policy = {
        .handled_access_fs = FS_HANDLED,
        .handled_access_net = LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP,
        .scoped = SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL,
    };
    int rules = (int)syscall(SYS_landlock_create_ruleset, &policy, sizeof(policy), 0);
    struct stat root;
    if (rules < 0 || stat("/", &root) < 0)
        unavailable();

    static const char *const runtime[] = {
        "/bin", "/usr/bin", "/usr/local/bin",
        "/lib", "/lib32", "/lib64", "/usr/lib", "/usr/lib32", "/usr/lib64",
        "/usr/local/lib", "/usr/local/lib64",
    };
    static const char *const data[] = {
        "/etc/ld.so.cache", "/usr/share/locale", "/usr/share/zoneinfo",
        /* Node initializes OpenSSL even for a local-only script. Do not grant /etc/ssl itself. */
        "/etc/ssl/openssl.cnf", "/etc/pki/tls/openssl.cnf",
        "/etc/crypto-policies/back-ends/opensslcnf.config",
    };
    static const char *const devices[] = { "/dev/zero", "/dev/random", "/dev/urandom" };
    for (size_t i = 0; i < sizeof(runtime) / sizeof(*runtime); ++i)
        allow_path(rules, &root, runtime[i], FS_RUNTIME, FILE_OR_DIRECTORY, true);
    for (size_t i = 0; i < sizeof(data) / sizeof(*data); ++i)
        allow_path(rules, &root, data[i], FS_READ, FILE_OR_DIRECTORY, true);
    for (size_t i = 0; i < sizeof(devices) / sizeof(*devices); ++i)
        allow_path(rules, &root, devices[i], LANDLOCK_ACCESS_FS_READ_FILE, DEVICE, true);
    /* /dev/null is a sink, not writable storage; shells use it for background I/O. */
    allow_path(rules, &root, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | FS_WRITE_FILE, DEVICE, false);
    if (shell) {
        allow_path(rules, &root, ".", FS_WORKSPACE, FILE_OR_DIRECTORY, false);
        /* Trust only the launcher's exact Node file, not its install directory or PATH. */
        const char *node = getenv("CAPYAGENT_SHELL_NODE");
        if (node != NULL) {
            if (node[0] != '/' || strcmp(strrchr(node, '/') + 1, "node") != 0)
                unavailable();
            allow_path(rules, &root, node, FS_COMMAND, COMMAND, false);
        }
        /* npm ships beside node but outside the system PATH on nvm/toolcache
           installs. Grant read-only access to the one npm package directory
           the launcher resolved (…/bin/npm-cli.js lives under it), nothing else. */
        const char *npm_dir = getenv("CAPYAGENT_SHELL_NPM_DIR");
        if (npm_dir != NULL) {
            char npm_cli[4096];
            if (npm_dir[0] != '/' || strcmp(npm_dir, "/") == 0 ||
                snprintf(npm_cli, sizeof(npm_cli), "%s/bin/npm-cli.js", npm_dir) >= (int)sizeof(npm_cli))
                unavailable();
            struct stat npm_stat;
            if (stat(npm_cli, &npm_stat) < 0 || !S_ISREG(npm_stat.st_mode))
                unavailable();
            allow_path(rules, &root, npm_dir, FS_READ, FILE_OR_DIRECTORY, false);
        }
    }
    for (int i = 2; i < separator; ++i)
        allow_path(rules, &root, argv[i], FS_READ, FILE_OR_DIRECTORY, false);
    allow_path(rules, &root, argv[separator + 1], FS_COMMAND, COMMAND, false);
    if (syscall(SYS_landlock_restrict_self, rules, 0) < 0)
        unavailable();
    close(rules);
}

#define RETURN(action) BPF_STMT(BPF_RET | BPF_K, (action))
#define ALLOW RETURN(SECCOMP_RET_ALLOW)
#define DENY RETURN(SECCOMP_RET_ERRNO | EPERM)
#define SKIP_UNLESS(value, n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (value), 0, (n))
#define LOAD_ARG(i) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[(i)]))
#define SYSCALL(name) SKIP_UNLESS(__NR_##name, 1), ALLOW
/* Skip the argument load, n argument comparisons (two instructions each), and DENY. */
#define ARGUMENTS(name, i, n) SKIP_UNLESS(__NR_##name, 2 * (n) + 2), LOAD_ARG(i)
#define ACCEPT(value) SKIP_UNLESS((value), 1), ALLOW
#define CLONE_FLAGS (CSIGNAL | CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_VFORK | \
                     CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS | CLONE_PARENT_SETTID | \
                     CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID)

static void restrict_syscalls(void)
{
    /* The default denies namespace/group changes, external IPC, cross-process memory and
       descriptor access, io_uring, and metadata mutations Landlock cannot mediate. */
    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SANDBOX_ARCH, 1, 0),
        RETURN(SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),

        /* libc and libuv fall back from clone3 to inspectable legacy clone on ENOSYS. */
        SKIP_UNLESS(__NR_clone3, 1), RETURN(SECCOMP_RET_ERRNO | ENOSYS),
        SKIP_UNLESS(__NR_clone, 6),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]) + sizeof(uint32_t)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 3), LOAD_ARG(0),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, ~(uint32_t)CLONE_FLAGS, 1, 0), ALLOW, DENY,
        ARGUMENTS(socketpair, 0, 1), ACCEPT(AF_UNIX), DENY,
        ARGUMENTS(ioctl, 1, 4), ACCEPT(TCGETS), ACCEPT(TIOCGWINSZ), ACCEPT(FIONREAD), ACCEPT(FIONBIO), DENY,
        ARGUMENTS(fcntl, 1, 6), ACCEPT(F_DUPFD), ACCEPT(F_DUPFD_CLOEXEC), ACCEPT(F_GETFD),
        ACCEPT(F_SETFD), ACCEPT(F_GETFL), ACCEPT(F_SETFL), DENY,
        ARGUMENTS(prctl, 0, 6), ACCEPT(PR_SET_NAME), ACCEPT(PR_GET_NAME), ACCEPT(PR_SET_VMA),
        ACCEPT(PR_GET_NO_NEW_PRIVS), ACCEPT(PR_GET_DUMPABLE), ACCEPT(PR_GET_SECCOMP), DENY,
        ARGUMENTS(prlimit64, 0, 1), ACCEPT(0), DENY,
        ARGUMENTS(sched_getaffinity, 0, 1), ACCEPT(0), DENY,

        SYSCALL(read), SYSCALL(write), SYSCALL(readv), SYSCALL(writev), SYSCALL(pread64), SYSCALL(pwrite64),
        SYSCALL(preadv), SYSCALL(pwritev), SYSCALL(close), SYSCALL(close_range), SYSCALL(lseek),
        SYSCALL(openat), SYSCALL(faccessat), SYSCALL(faccessat2), SYSCALL(fstat), SYSCALL(newfstatat),
        SYSCALL(statx), SYSCALL(statfs), SYSCALL(fstatfs), SYSCALL(getdents64), SYSCALL(getcwd),
        SYSCALL(chdir), SYSCALL(fchdir), SYSCALL(readlinkat), SYSCALL(mkdirat), SYSCALL(unlinkat),
        SYSCALL(renameat), SYSCALL(renameat2), SYSCALL(linkat), SYSCALL(symlinkat),
        SYSCALL(truncate), SYSCALL(ftruncate), SYSCALL(fsync), SYSCALL(fdatasync), SYSCALL(umask),
        SYSCALL(copy_file_range), SYSCALL(sendfile),
        SYSCALL(dup), SYSCALL(dup3), SYSCALL(pipe2), SYSCALL(eventfd2), SYSCALL(epoll_create1),
        SYSCALL(epoll_ctl), SYSCALL(epoll_pwait), SYSCALL(ppoll), SYSCALL(pselect6),
        /* The only newly created sockets are nameless Unix pairs. These also support SDK pipes. */
        SYSCALL(getpeername), SYSCALL(getsockname), SYSCALL(getsockopt), SYSCALL(shutdown),
        SYSCALL(brk), SYSCALL(mmap), SYSCALL(munmap), SYSCALL(mprotect), SYSCALL(mremap), SYSCALL(madvise),
        SYSCALL(futex), SYSCALL(set_tid_address), SYSCALL(set_robust_list), SYSCALL(rseq),
        SYSCALL(clock_gettime), SYSCALL(clock_getres), SYSCALL(clock_nanosleep), SYSCALL(nanosleep),
        SYSCALL(gettimeofday), SYSCALL(getitimer), SYSCALL(setitimer), SYSCALL(times),
        SYSCALL(getpid), SYSCALL(getppid), SYSCALL(gettid), SYSCALL(getuid), SYSCALL(geteuid),
        SYSCALL(getgid), SYSCALL(getegid), SYSCALL(getgroups), SYSCALL(getresuid), SYSCALL(getresgid),
        SYSCALL(getpgid), SYSCALL(getsid), SYSCALL(getcpu), SYSCALL(sched_yield),
        SYSCALL(sched_getparam), SYSCALL(sched_getscheduler),
        SYSCALL(rt_sigaction), SYSCALL(rt_sigprocmask), SYSCALL(rt_sigreturn), SYSCALL(rt_sigtimedwait),
        SYSCALL(rt_sigpending), SYSCALL(rt_sigsuspend), SYSCALL(sigaltstack),
        /* Landlock's signal scope confines sending to this domain and its descendants. */
        SYSCALL(kill), SYSCALL(tgkill), SYSCALL(tkill), SYSCALL(wait4), SYSCALL(waitid),
        SYSCALL(execve), SYSCALL(exit), SYSCALL(exit_group), SYSCALL(restart_syscall),
        SYSCALL(uname), SYSCALL(sysinfo), SYSCALL(getrusage), SYSCALL(getrandom),
#ifdef __NR_epoll_pwait2
        SYSCALL(epoll_pwait2),
#endif
#ifdef __x86_64__
        SYSCALL(arch_prctl), SYSCALL(fork), SYSCALL(vfork), SYSCALL(open), SYSCALL(access),
        SYSCALL(stat), SYSCALL(lstat), SYSCALL(getdents), SYSCALL(readlink), SYSCALL(mkdir),
        SYSCALL(rmdir), SYSCALL(unlink), SYSCALL(rename), SYSCALL(link), SYSCALL(symlink),
        SYSCALL(dup2), SYSCALL(pipe), SYSCALL(poll), SYSCALL(select), SYSCALL(epoll_wait),
        SYSCALL(getpgrp), SYSCALL(getrlimit),
#endif
        DENY,
    };
    const struct sock_fprog program = {
        .len = (unsigned short)(sizeof(instructions) / sizeof(*instructions)), .filter = instructions,
    };
    if (syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &program) < 0)
        unavailable();
}

static _Noreturn void run_target(bool shell, char *argv[], int separator)
{
    char *env[] = { "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", "TZ=UTC", NULL, NULL };
    if (shell) {
        /* Tools resolving a home must not query the host account or load its config. */
        env[3] = "HOME=/nonexistent";
    } else {
        static const char credential[] = "CAPYAGENT_MCP_CREDENTIAL=";
        for (char **p = environ; *p; ++p) {
            if (strncmp(*p, credential, sizeof(credential) - 1) == 0) {
                env[3] = *p;
                break;
            }
        }
    }
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
    struct __user_cap_data_struct caps[_LINUX_CAPABILITY_U32S_3] = { { 0 } };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1UL, 0UL, 0UL, 0UL) < 0 || syscall(SYS_capset, &header, caps) < 0)
        unavailable();
    restrict_filesystem(shell, argv, separator);
    restrict_syscalls();
    execve(argv[separator + 1], &argv[separator + 1], env);
    unavailable();
}

static pid_t reap(pid_t pid, int *status)
{
    pid_t result;
    do {
        result = waitpid(pid, status, __WALL);
    } while (result < 0 && errno == EINTR);
    return result;
}

static int monitor(struct pollfd *fds, nfds_t n, int timeout)
{
    int result;
    do {
        result = poll(fds, n, timeout);
    } while (result < 0 && errno == EINTR);
    return result;
}

static _Noreturn void exit_like(int status)
{
    if (WIFEXITED(status))
        _exit(WEXITSTATUS(status));
    int signo = WTERMSIG(status);
    (void)signal(signo, SIG_DFL);
    (void)raise(signo);
    _exit(128 + signo);
}

/* Outside the host's process group, the reaper watches both the actual host's
   process lifetime and the launcher pipe (which also closes on timeout kills).
   The target cannot leave its own group after the gate. */
static _Noreturn void supervise(int owner, int host, bool shell, char *argv[], int separator)
{
    if (setsid() < 0 || prctl(PR_SET_CHILD_SUBREAPER, 1UL, 0UL, 0UL, 0UL) < 0 ||
        signal(SIGPIPE, SIG_IGN) == SIG_ERR)
        unavailable();
    int gate[2];
    if (pipe2(gate, O_CLOEXEC) < 0)
        unavailable();
    pid_t guardian = getpid();
    pid_t child = fork();
    if (child < 0)
        unavailable();
    if (child == 0) {
        close(gate[1]);
        close(owner);
        close(host);
        char start;
        ssize_t n;
        do {
            n = read(gate[0], &start, 1);
        } while (n < 0 && errno == EINTR);
        close(gate[0]);
        if (n != 1)
            _exit(125);
        if (signal(SIGPIPE, SIG_DFL) == SIG_ERR ||
            prctl(PR_SET_PDEATHSIG, (unsigned long)SIGKILL, 0UL, 0UL, 0UL) < 0 || getppid() != guardian)
            unavailable();
        run_target(shell, argv, separator);
    }
    close(gate[0]);

    bool grouped = setpgid(child, child) == 0;
    int pidfd = grouped ? (int)syscall(SYS_pidfd_open, child, 0) : -1;
    struct pollfd fds[] = {
        { .fd = owner, .events = POLLIN }, { .fd = host, .events = POLLIN }, { .fd = pidfd, .events = POLLIN },
    };
    const nfds_t count = sizeof(fds) / sizeof(*fds);
    bool failed = pidfd < 0 || monitor(fds, count, 0) != 0 || write(gate[1], "1", 1) != 1;
    close(gate[1]);
    if (!failed)
        failed = monitor(fds, count, -1) < 0 ||
                 ((fds[0].revents | fds[1].revents | fds[2].revents) & (POLLERR | POLLNVAL));

    /* Keep the leader unreaped until the group is killed, so its PGID cannot be recycled. */
    if (kill(grouped ? -child : child, SIGKILL) < 0 && errno != ESRCH)
        failed = true;
    int status;
    if (reap(child, &status) != child)
        failed = true;
    while (reap(-1, NULL) > 0)
        ;
    if (failed || errno != ECHILD)
        unavailable();
    exit_like(status);
}

int main(int argc, char *argv[])
{
    pid_t parent = getppid();
    const char *expected = getenv("CAPYAGENT_SANDBOX_HOST_PID");
    if (parent == 0 || (expected == NULL && parent == 1))
        unavailable();
    if (expected != NULL) {
        char *end;
        if (strtol(expected, &end, 10) != parent || *end != '\0')
            unavailable();
    }
    if (argc < 4 || (strcmp(argv[1], "shell") != 0 && strcmp(argv[1], "stdio") != 0))
        unavailable();
    bool shell = strcmp(argv[1], "shell") == 0;
    int sep = 2;
    for (; sep < argc && strcmp(argv[sep], "--") != 0; ++sep) {
        if (argv[sep][0] != '/')
            unavailable();
    }
    if (sep >= argc - 1 || argv[sep + 1][0] != '/')
        unavailable();

    /* Never carry arbitrary caller descriptors into the target. Keep 0–2 reserved. */
    if (syscall(SYS_close_range, 3U, UINT_MAX, 0) < 0)
        unavailable();
    for (int fd = STDIN_FILENO; fd <= STDERR_FILENO; ++fd) {
        if (fcntl(fd, F_GETFD) < 0 &&
            (errno != EBADF || open("/dev/null", fd == STDIN_FILENO ? O_RDONLY : O_WRONLY) != fd))
            unavailable();
    }
    sigset_t mask;
    if (sigemptyset(&mask) < 0 || sigprocmask(SIG_SETMASK, &mask, NULL) < 0 ||
        signal(SIGCHLD, SIG_DFL) == SIG_ERR || signal(SIGTERM, SIG_DFL) == SIG_ERR ||
        prctl(PR_SET_DUMPABLE, 0UL, 0UL, 0UL, 0UL) < 0 ||
        setrlimit(RLIMIT_CORE, &(struct rlimit){ 0, 0 }) < 0)
        unavailable();

    /* An already orphaned integrated launcher must not adopt a substitute host.
       Recheck the relationship after pinning the PID to close the open race. */
    int host = (int)syscall(SYS_pidfd_open, parent, 0);
    if (host < 0 || getppid() != parent)
        unavailable();
    int owner[2];
    if (pipe2(owner, O_CLOEXEC) < 0)
        unavailable();
    pid_t supervisor = fork();
    if (supervisor < 0)
        unavailable();
    if (supervisor == 0) {
        close(owner[1]);
        supervise(owner[0], host, shell, argv, sep);
    }
    close(host);
    close(owner[0]);
    int status;
    if (reap(supervisor, &status) != supervisor)
        unavailable();
    exit_like(status);
}

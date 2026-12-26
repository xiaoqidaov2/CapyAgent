#include "sandbox-process.h"

#include <shlobj.h>

#include <cwchar>
#include <limits>
#include <optional>

namespace sandbox {
namespace {

constexpr wchar_t kWorker[] = L"--cleanup-worker";
constexpr wchar_t kCredential[] = L"CAPYAGENT_MCP_CREDENTIAL";

// Match sandboxPlugin's Windows stdio protocol. Each grant fits in one
// environment variable; the Unicode block is not limited by argv length.
constexpr std::wstring_view kReadGrantPrefix = L"CAPYAGENT_SANDBOX_READ_";
constexpr size_t kReadGrantDigits = 4;
constexpr size_t kMaxReadGrants = 8192;
constexpr size_t kMaxReadGrantLength = 32766;

size_t grant_number(std::wstring_view value) {
    require(!value.empty() && value.size() <= kReadGrantDigits);
    size_t result = 0;
    for (const wchar_t digit : value) {
        require(digit >= L'0' && digit <= L'9');
        result = result * 10 + static_cast<size_t>(digit - L'0');
    }
    return result;
}

struct EnvironmentStringsDeleter {
    void operator()(wchar_t* value) const noexcept { FreeEnvironmentStringsW(value); }
};

class ReadGrantEnvironment {
public:
    ReadGrantEnvironment() {
        require(static_cast<bool>(source_));
        size_t count = 0;
        for (const wchar_t* cursor = source_.get(); *cursor;) {
            const std::wstring_view entry(cursor);
            cursor += entry.size() + 1;
            if (!equal_path(entry.substr(0, kReadGrantPrefix.size()), kReadGrantPrefix)) continue;
            const auto item = entry.substr(kReadGrantPrefix.size());
            const size_t separator = item.find(L'=');
            require(separator != std::wstring_view::npos);
            const auto key = item.substr(0, separator);
            const auto value = item.substr(separator + 1);
            if (equal_path(key, L"COUNT")) {
                require(!count && !value.starts_with(L'0'));
                count = grant_number(value);
                require(count <= kMaxReadGrants);
                count_entry_ = entry;
            } else {
                require(key.size() == kReadGrantDigits);
                const size_t index = grant_number(key);
                require(index < kMaxReadGrants && !value.empty() && value.size() <= kMaxReadGrantLength);
                if (index >= entries_.size()) entries_.resize(index + 1);
                require(entries_[index].empty());
                entries_[index] = entry;
            }
        }
        require(count && entries_.size() == count && std::none_of(entries_.begin(), entries_.end(),
            [](auto entry) { return entry.empty(); }));
    }

    void append_to(std::wstring& block) const {
        // Keep the explicit environment block sorted by variable name.
        for (const auto entry : entries_) block.append(entry).push_back(L'\0');
        block.append(count_entry_).push_back(L'\0');
    }

    std::vector<std::wstring> paths() const {
        std::vector<std::wstring> result;
        result.reserve(entries_.size());
        for (const auto entry : entries_) {
            result.push_back(absolute_path(entry.substr(kReadGrantPrefix.size() + kReadGrantDigits + 1)));
        }
        return result;
    }

private:
    std::unique_ptr<wchar_t, EnvironmentStringsDeleter> source_{GetEnvironmentStringsW()};
    std::vector<std::wstring_view> entries_;
    std::wstring_view count_entry_;
};

void add_variable(std::wstring& block, std::wstring_view name, std::wstring_view value) {
    block.append(name).append(L"=").append(value).push_back(L'\0');
}

void add_credential(std::wstring& block) {
    SetLastError(ERROR_SUCCESS);
    const DWORD size = GetEnvironmentVariableW(kCredential, nullptr, 0);
    if (size == 0) {
        const DWORD error = GetLastError();
        if (error == ERROR_ENVVAR_NOT_FOUND) return;
        require(error == ERROR_SUCCESS);
        add_variable(block, kCredential, L"");
        return;
    }
    block.append(kCredential).push_back(L'=');
    const auto offset = block.size();
    block.resize(offset + size);
    require(GetEnvironmentVariableW(kCredential, block.data() + offset, size) == size - 1);
}

// The CRT parsing convention does not apply to the raw string after cmd /c.
void append_quoted(std::wstring& line, std::wstring_view arg) {
    if (!line.empty()) line.push_back(L' ');
    line.push_back(L'"');
    size_t slashes = 0;
    for (wchar_t ch : arg) {
        if (ch == L'\\') {
            ++slashes;
        } else {
            if (ch == L'"') line.append(slashes + 1, L'\\');
            line.append(slashes, L'\\').push_back(ch);
            slashes = 0;
        }
    }
    line.append(slashes * 2, L'\\').push_back(L'"');
}

std::wstring directory_path(auto getter) {
    wchar_t path[MAX_PATH]{};
    const UINT size = getter(path, static_cast<UINT>(std::size(path)));
    require(size && size < std::size(path));
    return absolute_path(std::wstring_view(path, size));
}

std::wstring current_directory() {
    const DWORD size = GetCurrentDirectoryW(0, nullptr);
    require(size != 0);
    std::wstring path(size, L'\0');
    const DWORD length = GetCurrentDirectoryW(size, path.data());
    require(length && length < size);
    return absolute_path(std::wstring_view(path.data(), length));
}

std::wstring self_path() {
    std::wstring path(MAX_PATH, L'\0');
    for (;;) {
        const DWORD size = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
        require(size != 0 && size < 32767);
        if (size < path.size()) return absolute_path(std::wstring_view(path.data(), size));
        path.resize(std::min<size_t>(path.size() * 2, 32767));
    }
}

std::wstring local_appdata() {
    PWSTR path = nullptr;
    const HRESULT result = SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, nullptr, &path);
    const CoMemory memory(path);
    require(SUCCEEDED(result) && path);
    return absolute_path(path);
}

struct SystemPaths {
    std::wstring windows = directory_path(GetSystemWindowsDirectoryW);
    std::wstring system = directory_path(GetSystemDirectoryW);
    std::wstring cmd = system + L"\\cmd.exe";
    std::wstring local = local_appdata();
};

struct Request {
    bool shell;
    std::vector<std::wstring> reads;
    std::wstring image;
    std::wstring command;
};

bool is_shell(std::wstring_view mode) {
    require(mode == L"shell" || mode == L"stdio");
    return mode == L"shell";
}

Request parse(const SystemPaths& os, int argc, wchar_t** argv) {
    require(argc >= 3);
    Request request{};
    request.shell = is_shell(argv[0]);
    int end = 1;
    if (request.shell) {
        while (end < argc && std::wstring_view(argv[end]) != L"--") {
            auto path = absolute_path(argv[end++]);
            if (std::none_of(request.reads.begin(), request.reads.end(),
                [&](const auto& root) { return inside_path(path, root); })) {
                std::erase_if(request.reads, [&](const auto& root) { return inside_path(root, path); });
                request.reads.push_back(std::move(path));
            }
        }
    } else {
        request.reads = ReadGrantEnvironment{}.paths();
    }
    require(end + 1 < argc && std::wstring_view(argv[end]) == L"--");
    request.image = absolute_path(argv[++end]);
    if (request.shell) {
        require(equal_path(request.image, os.cmd) && argc - end == 5 && std::wstring_view(argv[end + 1]) == L"/d" &&
            std::wstring_view(argv[end + 2]) == L"/s" && std::wstring_view(argv[end + 3]) == L"/c");
        append_quoted(request.command, os.cmd);
        request.command.append(L" /d /s /c \"").append(argv[end + 4]).push_back(L'"');
    } else {
        require(inside_path(request.image, os.windows) || std::any_of(request.reads.begin(), request.reads.end(),
            [&](const auto& path) { return equal_path(request.image, path); }));
        append_quoted(request.command, request.image);
        while (++end < argc) append_quoted(request.command, argv[end]);
    }
    return request;
}

void append_node_paths(std::wstring& path, const Request& request) {
    for (const auto& root : request.reads) {
        const auto leaf = root.find_last_of(L'\\');
        std::wstring_view directory = root;
        if (equal_path(directory.substr(leaf + 1), L"node.exe")) {
            directory = directory.substr(0, leaf);
        } else {
            const DWORD attrs = GetFileAttributesW(extended_path(root + L"\\node.exe").c_str());
            if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) continue;
        }
        require(directory.find(L';') == std::wstring_view::npos);
        path.append(L";").append(directory);
        if (directory.size() == 2) path.push_back(L'\\');
    }
}

struct SystemNode {
    Handle file;
    std::wstring directory;
};

std::optional<SystemNode> open_system_node() {
    PWSTR program_files = nullptr;
    const HRESULT result = SHGetKnownFolderPath(FOLDERID_ProgramFiles, KF_FLAG_DONT_VERIFY, nullptr, &program_files);
    const CoMemory memory(program_files);
    if (FAILED(result) || !program_files) return std::nullopt;
    try {
        auto path = absolute_path(program_files);
        require(path.size() > 3 && path.find(L';') == std::wstring::npos &&
            GetDriveTypeW(path.substr(0, 3).c_str()) == DRIVE_FIXED);
        path.append(L"\\nodejs\\node.exe");
        // Check each component before descending and keep its name pinned until
        // the executable is open. OPEN_REPARSE_POINT only protects the leaf.
        std::vector<Handle> ancestors;
        for (auto end = path.find(L'\\', 3); end != std::wstring::npos; end = path.find(L'\\', end + 1)) {
            auto folder = open_file(path.substr(0, end), 0, FILE_SHARE_READ);
            require(folder.directory() && !folder.reparse());
            ancestors.push_back(std::move(folder.handle));
        }
        auto file = open_file(path, FILE_READ_DATA, FILE_SHARE_READ);
        require(!file.directory() && !file.reparse() && !file.shared_file());
        path.resize(path.find_last_of(L'\\'));
        return SystemNode{std::move(file.handle), std::move(path)};
    } catch (const SetupFailure&) {
        // An absent or unsafe optional runtime leaves the sandbox shell usable.
        return std::nullopt;
    }
}

// Copying an inaccessible MSI install is expensive. This hint only selects the
// optional private copy; it does not authorize a path. A computed command name
// without a Node literal can use an accessible installation but won't stage it.
bool may_reference_node(std::wstring_view command) {
    const auto word = [](wchar_t ch) {
        return (ch >= L'a' && ch <= L'z') || (ch >= L'A' && ch <= L'Z') ||
            (ch >= L'0' && ch <= L'9') || ch == L'_' || ch == L'-';
    };
    for (auto start = command.find_first_of(L"Nn"); start != std::wstring_view::npos;
        start = command.find_first_of(L"Nn", start + 1)) {
        const auto rest = command.substr(start);
        if ((!start || !word(command[start - 1])) && equal_path(rest.substr(0, 4), L"node") &&
            (rest.size() == 4 || !word(rest[4]))) return true;
    }
    return false;
}

std::wstring stage_system_node(const std::wstring& profile_root, HANDLE source, HANDLE launcher) {
    // The Node MSI may omit AppContainer access, and a standard user cannot
    // change its DACL. Stage only the executable in the disposable profile.
    const auto profile = open_file(profile_root, 0, FILE_SHARE_READ);
    require(profile.directory() && !profile.reparse());
    auto path = profile_root + L"\\node.exe";
    const Handle copy(CreateFileW(extended_path(path).c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    require(static_cast<bool>(copy));
    std::array<BYTE, 64 * 1024> buffer;
    for (;;) {
        DWORD count = 0;
        require(active(launcher) && ReadFile(source, buffer.data(), static_cast<DWORD>(buffer.size()), &count, nullptr));
        if (!count) break;
        DWORD written = 0;
        require(WriteFile(copy.get(), buffer.data(), count, &written, nullptr) && written == count);
    }
    return path;
}

std::wstring environment(const SystemPaths& os, bool shell, const std::wstring& appdata = {},
    const std::wstring& path = {}) {
    const bool target = !appdata.empty();
    std::wstring block;
    if (!shell) {
        add_credential(block);
        // The cleanup worker receives grants, never the sandboxed stdio target.
        if (!target) ReadGrantEnvironment{}.append_to(block);
    }
    add_variable(block, L"ComSpec", os.cmd);
    // The worker also needs the real per-user base to create the AppContainer.
    // Neither path comes from an ambient environment variable.
    add_variable(block, L"LOCALAPPDATA", target ? appdata : os.local);
    add_variable(block, L"Path", path.empty() ? os.system : path);
    add_variable(block, L"PATHEXT", L".EXE;.COM;.BAT;.CMD");
    add_variable(block, L"SystemDrive", std::wstring_view(os.windows).substr(0, 2));
    add_variable(block, L"SystemRoot", os.windows);
    if (target) {
        const auto temp = appdata + L"\\Temp";
        add_variable(block, L"TEMP", temp);
        add_variable(block, L"TMP", temp);
    }
    add_variable(block, L"windir", os.windows);
    block.push_back(L'\0');
    return block;
}

void require_trusted_host(PSID user, HANDLE token) {
    require(token_flag(token, TokenIsAppContainer) == 0 && !IsWellKnownSid(user, WinLocalSystemSid));
}

HANDLE worker_parent(const wchar_t* value) {
    wchar_t* end = nullptr;
    const auto raw = std::wcstoull(value, &end, 10);
    require(value[0] >= L'0' && value[0] <= L'9' && *end == L'\0' && raw != 0 &&
        raw <= std::numeric_limits<uintptr_t>::max());
    auto handle = reinterpret_cast<HANDLE>(static_cast<uintptr_t>(raw));
    const DWORD pid = GetProcessId(handle);
    require(pid && pid != GetCurrentProcessId());
    return handle;
}

DWORD forward_to_worker(const SystemPaths& os, int argc, wchar_t** argv) {
    require(argc >= 4);
    const bool shell = is_shell(argv[1]);
    require(shell || std::wstring_view(argv[2]) == L"--");
    const auto image = self_path();
    const auto binary = open_file(image, FILE_EXECUTE, FILE_SHARE_READ);
    require(!binary.directory() && !binary.reparse());
    const auto cwd = shell ? current_directory() : os.system;
    auto env = environment(os, shell);
    // Only SYNCHRONIZE and process identity are needed to watch the launcher.
    const auto parent = duplicate(GetCurrentProcess(), SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0);
    std::wstring command;
    append_quoted(command, image);
    append_quoted(command, kWorker);
    append_quoted(command, std::to_wstring(reinterpret_cast<uintptr_t>(parent.get())));
    append_quoted(command, cwd);
    for (int i = 1; i < argc; ++i) append_quoted(command, argv[i]);
    const Streams streams;
    HANDLE inherited[] = {streams.input.get(), streams.output.get(), streams.error.get(), parent.get()};
    Startup startup(1, streams);
    startup.attribute(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited);
    BOOL in_job = FALSE;
    require(IsProcessInJob(GetCurrentProcess(), nullptr, &in_job));
    const auto worker = create_process(startup, image, command, env, os.system, in_job ? CREATE_BREAKAWAY_FROM_JOB : 0);
    require(WaitForSingleObject(worker.process.get(), INFINITE) == WAIT_OBJECT_0);
    DWORD result = 0;
    require(GetExitCodeProcess(worker.process.get(), &result));
    return result;
}

Process create_target(Request& request, const std::wstring& cwd, std::wstring& env,
    PSID sid, Capability& capability, HANDLE job) {
    SECURITY_CAPABILITIES security{sid, &capability.entry, 1, 0};
    DWORD lpac = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    const Streams streams;
    HANDLE inherited[] = {streams.input.get(), streams.output.get(), streams.error.get()};
    Startup startup(4, streams);
    startup.attribute(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited);
    startup.attribute(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, security);
    startup.attribute(PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, lpac);
    startup.attribute(PROC_THREAD_ATTRIBUTE_JOB_LIST, job);
    return create_process(startup, request.image, request.command, env, cwd, CREATE_SUSPENDED);
}

DWORD run_worker(const SystemPaths& os, HANDLE launcher, const std::wstring& cwd,
    Request request, PSID user) {
    BOOL in_job = FALSE;
    require(active(launcher) && IsProcessInJob(GetCurrentProcess(), nullptr, &in_job) && !in_job);
    const std::wstring acl_lock_name = L"Global\\CapyAgent.Sandbox.ACL";
    std::optional<MutexLock> writer;
    if (request.shell) {
        require(!inside_path(cwd, os.windows) && !inside_path(os.windows, cwd) && !inside_path(self_path(), cwd));
        writer.emplace(L"Global\\CapyAgent.Sandbox.Workspace", launcher);
    }
    Capability capability;
    Profile profile;
    Handle job;
    Process target;
    std::optional<Grants> grants;
    DWORD result = kSetupFailure;
    bool failed = false;
    try {
        capability.init();
        profile.init(&capability.entry);
        const auto appdata = profile.appdata();
        const auto profile_root = appdata.substr(0, appdata.find_last_of(L'\\'));
        require(!inside_path(profile_root, cwd) || !request.shell);
        std::wstring path;
        std::optional<SystemNode> installed_node;
        bool may_stage_node = false;
        if (request.shell) {
            path = os.system;
            append_node_paths(path, request);
            if (path.size() == os.system.size()) {
                installed_node = open_system_node();
                if (installed_node) {
                    may_stage_node = profile_root.find(L';') == std::wstring::npos && may_reference_node(request.command);
                    // If needed, the private fallback must precede an installed
                    // executable on which CreateProcess would get access denied.
                    if (may_stage_node) path.append(L";").append(profile_root);
                    path.append(L";").append(installed_node->directory);
                }
            }
        }
        auto env = environment(os, request.shell, appdata, path);
        job = make_job();
        {
            MutexLock acl(acl_lock_name, launcher);
            grants.emplace(profile.sid, launcher);
            for (const auto& root : request.reads) {
                if (inside_path(root, os.windows)) {
                    // Windows-owned files keep their existing LPAC ACLs.
                    grants->system_resource(root, !request.shell);
                } else {
                    require(!inside_path(root, profile_root) && !inside_path(profile_root, root) && !inside_path(os.windows, root));
                    grants->read_only(root, !request.shell);
                }
            }
            if (request.shell) grants->workspace(cwd, request.reads);
            // Keep the checked executable in place through the suspended launch.
            const auto image = open_file(request.image, FILE_EXECUTE, FILE_SHARE_READ);
            require(active(launcher) && !image.directory() && !image.reparse());
            target = create_target(request, cwd, env, profile.sid, capability, job.get());
            const auto token = verified_token(target.process.get(), job.get(), profile.sid, capability.entry.Sid, user);
            const Security image_security(image.handle.get());
            const DWORD image_rights = allowed_access(image_security.descriptor.get(), token.get());
            require((image_rights & kRead) == kRead && (image_rights & kMutation) == 0);
            grants->lock_profile(profile_root, user);
            if (may_stage_node) {
                const HANDLE installed = installed_node->file.get();
                const Security security(installed);
                const DWORD rights = allowed_access(security.descriptor.get(), token.get());
                if ((rights & kRead) != kRead || (rights & kMutation) != 0) {
                    grants->read_only(stage_system_node(profile_root, installed, launcher), true);
                }
            }
            installed_node.reset();
            grants->verify(token.get());
            grants->prepare_run();
            require(active(launcher) && ResumeThread(target.thread.get()) == 1);
        }
        target.thread.reset();
        const HANDLE watched[] = {launcher, target.process.get()};
        const DWORD event = WaitForMultipleObjects(static_cast<DWORD>(std::size(watched)), watched, FALSE, INFINITE);
        if (event == WAIT_OBJECT_0) result = kCancelled;
        else require(event == WAIT_OBJECT_0 + 1 && GetExitCodeProcess(target.process.get(), &result));
    } catch (...) {
        failed = true;
    }

    if (target.process && !drain_job(job.get())) {
        job.reset(); // kill-on-close, including if accounting failed
        WaitForSingleObject(target.process.get(), INFINITE);
        failed = true;
    }
    target.thread.reset();
    target.process.reset();
    job.reset();
    if (grants) {
        try {
            MutexLock acl(acl_lock_name);
            if (!grants->restore()) failed = true;
        } catch (...) {
            failed = true;
        }
        grants.reset();
    }
    if (!profile.remove()) failed = true;
    require(!failed);
    return result;
}

int fail_closed() noexcept {
    constexpr char message[] = "capyagent-sandbox: isolation unavailable\r\n";
    DWORD written = 0;
    WriteFile(GetStdHandle(STD_ERROR_HANDLE), message, sizeof(message) - 1, &written, nullptr);
    return kSetupFailure;
}

}  // namespace
}  // namespace sandbox

int wmain(int argc, wchar_t** argv) {
    using namespace sandbox;
    try {
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
        require(SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32));
        const auto token = process_token(GetCurrentProcess(), TOKEN_QUERY);
        const auto identity = token_info(token.get(), TokenUser);
        const PSID user = reinterpret_cast<const TOKEN_USER*>(identity.data())->User.Sid;
        require_trusted_host(user, token.get());
        const SystemPaths os;
        if (argc > 1 && std::wstring_view(argv[1]) == kWorker) {
            require(argc >= 7);
            const Handle launcher(worker_parent(argv[2]));
            auto request = parse(os, argc - 4, argv + 4);
            const auto cwd = request.shell ? absolute_path(argv[3]) : os.system;
            return static_cast<int>(run_worker(os, launcher.get(), cwd, std::move(request), user));
        }
        return static_cast<int>(forward_to_worker(os, argc, argv));
    } catch (...) {
        return fail_closed();
    }
}

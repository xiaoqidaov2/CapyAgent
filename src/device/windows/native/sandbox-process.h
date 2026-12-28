#pragma once

#include "sandbox-files.h"

#include <objbase.h>
#include <userenv.h>

namespace sandbox {

constexpr DWORD kSetupFailure = 125;
constexpr DWORD kCancelled = ERROR_CANCELLED;
constexpr DWORD kProcessFlags = EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;

inline std::wstring sid_string(PSID sid) {
    LPWSTR value = nullptr;
    require(ConvertSidToStringSidW(sid, &value));
    const LocalMemory text(value);
    return value;
}

inline Handle process_token(HANDLE process, DWORD rights) {
    HANDLE token = nullptr;
    require(OpenProcessToken(process, rights, &token));
    return Handle(token);
}

inline std::vector<BYTE> token_info(HANDLE token, TOKEN_INFORMATION_CLASS type) {
    DWORD size = 0;
    require(!GetTokenInformation(token, type, nullptr, 0, &size) &&
        GetLastError() == ERROR_INSUFFICIENT_BUFFER && size != 0);
    std::vector<BYTE> result(size);
    require(GetTokenInformation(token, type, result.data(), size, &size));
    return result;
}

inline DWORD token_flag(HANDLE token, TOKEN_INFORMATION_CLASS type) {
    DWORD result = 0, size = 0;
    require(GetTokenInformation(token, type, &result, sizeof(result), &size) && size == sizeof(result));
    return result;
}

class Capability {
public:
    Capability() = default;
    Capability(const Capability&) = delete;
    ~Capability() {
        free(groups_, group_count_);
        free(caps_, cap_count_);
    }
    void init() {
        // Node's Winsock initialization requires the OS runtime registry. This
        // capability alone cannot create a network connection, grant COM, or read files.
        require(DeriveCapabilitySidsFromName(L"registryRead", &groups_, &group_count_, &caps_, &cap_count_) &&
            cap_count_ == 1 && IsValidSid(caps_[0]));
        entry = {caps_[0], SE_GROUP_ENABLED};
    }
    SID_AND_ATTRIBUTES entry{};
private:
    static void free(PSID* values, DWORD count) noexcept {
        if (!values) return;
        for (DWORD i = 0; i < count; ++i) LocalFree(values[i]);
        LocalFree(values);
    }
    PSID* groups_ = nullptr;
    PSID* caps_ = nullptr;
    DWORD group_count_ = 0;
    DWORD cap_count_ = 0;
};

struct CoFree {
    void operator()(void* value) const noexcept { CoTaskMemFree(value); }
};
using CoMemory = std::unique_ptr<void, CoFree>;

class Profile {
public:
    Profile() = default;
    Profile(const Profile&) = delete;
    ~Profile() { if (sid) FreeSid(sid); }

    void init(SID_AND_ATTRIBUTES* capability) {
        GUID guid{};
        require(SUCCEEDED(CoCreateGuid(&guid)));
        wchar_t text[39]{};
        require(StringFromGUID2(guid, text, static_cast<int>(std::size(text))) == std::size(text));
        name_ = L"CapyAgent.Sandbox.";
        name_.append(text + 1, 36);
        const HRESULT result = CreateAppContainerProfile(name_.c_str(), L"CapyAgent Sandbox",
            L"Disposable CapyAgent command sandbox", capability, 1, &sid);
        created_ = result == S_OK;
        require(created_ && sid && IsValidSid(sid));
    }

    std::wstring appdata() const {
        PWSTR folder = nullptr;
        const HRESULT result = GetAppContainerFolderPath(sid_string(sid).c_str(), &folder);
        const CoMemory memory(folder);
        require(SUCCEEDED(result) && folder);
        auto path = absolute_path(folder);
        const auto size = name_.size() + 4;
        require(path.size() > size && equal_path(std::wstring_view(path).substr(path.size() - size),
            L"\\" + name_ + L"\\AC"));
        return path;
    }

    bool remove() noexcept {
        if (!created_) return true;
        // The documented delete API permits a second call if deletion is incomplete.
        created_ = FAILED(DeleteAppContainerProfile(name_.c_str())) &&
            FAILED(DeleteAppContainerProfile(name_.c_str()));
        return !created_;
    }

    PSID sid = nullptr;
private:
    bool created_ = false;
    std::wstring name_;
};

inline Handle duplicate(HANDLE source, DWORD rights, DWORD flags) {
    HANDLE handle = nullptr;
    const HANDLE self = GetCurrentProcess();
    require(source && DuplicateHandle(self, source, self, &handle, rights, TRUE, flags));
    return Handle(handle);
}

inline Handle inherit_stream(DWORD id) {
    const HANDLE stream = GetStdHandle(id);
    require(stream != INVALID_HANDLE_VALUE);
    return duplicate(stream, 0, DUPLICATE_SAME_ACCESS);
}

struct Streams {
    Handle input = inherit_stream(STD_INPUT_HANDLE);
    Handle output = inherit_stream(STD_OUTPUT_HANDLE);
    Handle error = inherit_stream(STD_ERROR_HANDLE);
};

class Startup {
public:
    Startup(DWORD count, const Streams& streams) {
        SIZE_T size = 0;
        require(!InitializeProcThreadAttributeList(nullptr, count, 0, &size) &&
            GetLastError() == ERROR_INSUFFICIENT_BUFFER && size != 0);
        storage_.resize(size);
        auto* list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
        require(InitializeProcThreadAttributeList(list, count, 0, &size));
        info.lpAttributeList = list;
        info.StartupInfo.cb = sizeof(info);
        info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        info.StartupInfo.hStdInput = streams.input.get();
        info.StartupInfo.hStdOutput = streams.output.get();
        info.StartupInfo.hStdError = streams.error.get();
    }
    Startup(const Startup&) = delete;
    ~Startup() { DeleteProcThreadAttributeList(info.lpAttributeList); }

    template <typename T>
    void attribute(DWORD_PTR kind, T& value) {
        require(UpdateProcThreadAttribute(info.lpAttributeList, 0, kind, &value, sizeof(value), nullptr, nullptr));
    }

    STARTUPINFOEXW info{};
private:
    std::vector<BYTE> storage_;
};

struct Process {
    Handle process;
    Handle thread;
};

inline Process create_process(Startup& startup, const std::wstring& image, std::wstring& command,
    std::wstring& environment, const std::wstring& cwd, DWORD flags) {
    PROCESS_INFORMATION process{};
    require(CreateProcessW(image.c_str(), command.data(), nullptr, nullptr, TRUE, kProcessFlags | flags,
        environment.data(), cwd.c_str(), &startup.info.StartupInfo, &process));
    return {Handle(process.hProcess), Handle(process.hThread)};
}

inline Handle make_job() {
    Handle job(CreateJobObjectW(nullptr, nullptr));
    require(static_cast<bool>(job));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    require(SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation, &limits, sizeof(limits)));
    JOBOBJECT_BASIC_UI_RESTRICTIONS ui{JOB_OBJECT_UILIMIT_HANDLES | JOB_OBJECT_UILIMIT_READCLIPBOARD |
        JOB_OBJECT_UILIMIT_WRITECLIPBOARD | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS |
        JOB_OBJECT_UILIMIT_GLOBALATOMS | JOB_OBJECT_UILIMIT_DESKTOP | JOB_OBJECT_UILIMIT_EXITWINDOWS};
    require(SetInformationJobObject(job.get(), JobObjectBasicUIRestrictions, &ui, sizeof(ui)));
    return job;
}

inline void verify_lpac(HANDLE primary, HANDLE effective, PSID user, PSID package) {
    DWORD lpac = 0, size = 0;
    if (GetTokenInformation(primary, TokenIsLessPrivilegedAppContainer, &lpac, sizeof(lpac), &size)) {
        require(size == sizeof(lpac) && lpac != 0);
        return;
    }
    require(GetLastError() == ERROR_INVALID_PARAMETER);
    // Some builds do not expose the token flag. Verify that a DACL granting
    // Windows' broad app group does not authorize this token, but its own SID does.
    const auto dacl = L"O:SYG:SYD:(A;;0x1;;;" + sid_string(user) + L")(A;;0x1;;;";
    const auto can_read = [&](std::wstring_view trustee) {
        const auto text = std::wstring(dacl).append(trustee).append(L")");
        PSECURITY_DESCRIPTOR descriptor = nullptr;
        require(ConvertStringSecurityDescriptorToSecurityDescriptorW(text.c_str(), SDDL_REVISION_1,
            &descriptor, nullptr));
        const LocalMemory memory(descriptor);
        return (allowed_access(descriptor, effective) & FILE_READ_DATA) != 0;
    };
    require(!can_read(L"S-1-15-2-1") && can_read(sid_string(package)));
}

inline Handle verified_token(HANDLE process, HANDLE job, PSID sid, PSID capability, PSID user) {
    BOOL in_job = FALSE;
    require(IsProcessInJob(process, job, &in_job) && in_job);
    const auto primary = process_token(process, TOKEN_QUERY | TOKEN_DUPLICATE);
    require(token_flag(primary.get(), TokenIsAppContainer) != 0);
    const auto integrity = token_info(primary.get(), TokenIntegrityLevel);
    require(IsWellKnownSid(reinterpret_cast<const TOKEN_MANDATORY_LABEL*>(integrity.data())->Label.Sid, WinLowLabelSid));
    const auto identity = token_info(primary.get(), TokenAppContainerSid);
    const PSID actual = reinterpret_cast<const TOKEN_APPCONTAINER_INFORMATION*>(identity.data())->TokenAppContainer;
    require(actual && EqualSid(actual, sid));
    const auto capabilities = token_info(primary.get(), TokenCapabilities);
    const auto& items = *reinterpret_cast<const TOKEN_GROUPS*>(capabilities.data());
    require(items.GroupCount == 1 && EqualSid(items.Groups[0].Sid, capability) &&
        (items.Groups[0].Attributes & SE_GROUP_ENABLED) != 0);
    const auto account = token_info(primary.get(), TokenUser);
    require(EqualSid(reinterpret_cast<const TOKEN_USER*>(account.data())->User.Sid, user));
    HANDLE impersonation = nullptr;
    require(DuplicateToken(primary.get(), SecurityIdentification, &impersonation));
    Handle effective(impersonation);
    verify_lpac(primary.get(), effective.get(), user, sid);
    return effective;
}

inline bool drain_job(HANDLE job) noexcept {
    const bool stopped = TerminateJobObject(job, kCancelled) != FALSE;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION state{};
    do {
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &state, sizeof(state), nullptr)) return false;
        if (state.ActiveProcesses == 0) return true;
        if (!stopped) return false;
        Sleep(10);
    } while (true);
}

// Use a consistent lock order: optional long-lived writer lock, then ACL lock.
// The worker takes ACL lock again during teardown even if its launcher has died.
class MutexLock {
public:
    MutexLock(const std::wstring& name, HANDLE launcher = nullptr) : mutex_(CreateMutexW(nullptr, FALSE, name.c_str())) {
        require(static_cast<bool>(mutex_));
        const HANDLE wait_on[] = {launcher, mutex_.get()};
        const DWORD result = launcher ? WaitForMultipleObjects(2, wait_on, FALSE, INFINITE) :
            WaitForSingleObject(mutex_.get(), INFINITE);
        const DWORD index = launcher ? 1 : 0;
        require(result == WAIT_OBJECT_0 + index || result == WAIT_ABANDONED_0 + index);
    }
    MutexLock(const MutexLock&) = delete;
    ~MutexLock() { ReleaseMutex(mutex_.get()); }
private:
    Handle mutex_;
};

}  // namespace sandbox

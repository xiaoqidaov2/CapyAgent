#pragma once

#include <windows.h>
#include <aclapi.h>
#include <sddl.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <iterator>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace sandbox {

struct SetupFailure {};

inline void require(bool condition) {
    if (!condition) throw SetupFailure{};
}

class Handle {
public:
    explicit Handle(HANDLE value = nullptr) noexcept : value_(value) {}
    Handle(Handle&& other) noexcept : value_(std::exchange(other.value_, nullptr)) {}
    Handle& operator=(Handle&& other) noexcept {
        if (this != &other) {
            reset();
            value_ = std::exchange(other.value_, nullptr);
        }
        return *this;
    }
    ~Handle() { reset(); }
    HANDLE get() const noexcept { return value_; }
    explicit operator bool() const noexcept { return value_ && value_ != INVALID_HANDLE_VALUE; }
    void reset() noexcept {
        if (*this) CloseHandle(value_);
        value_ = nullptr;
    }

private:
    HANDLE value_;
};

struct LocalFreeDeleter {
    void operator()(void* value) const noexcept { LocalFree(value); }
};
using LocalMemory = std::unique_ptr<void, LocalFreeDeleter>;

inline bool equal_path(std::wstring_view a, std::wstring_view b) {
    return a.size() == b.size() && CompareStringOrdinal(a.data(), static_cast<int>(a.size()),
        b.data(), static_cast<int>(b.size()), TRUE) == CSTR_EQUAL;
}

inline bool inside_path(std::wstring_view path, std::wstring_view root) {
    return equal_path(path, root) || (path.size() > root.size() &&
        (root.back() == L'\\' || path[root.size()] == L'\\') && equal_path(path.substr(0, root.size()), root));
}

// Only local DOS paths. Reject devices/UNC/alternate streams; the final path of
// every object we change is checked on the open handle as well.
inline std::wstring absolute_path(std::wstring_view input) {
    if (input.substr(0, 4) == L"\\\\?\\") input.remove_prefix(4);
    require(input.size() >= 3 && input.size() < 32767 &&
        ((input[0] >= L'A' && input[0] <= L'Z') || (input[0] >= L'a' && input[0] <= L'z')) &&
        input[1] == L':' && (input[2] == L'\\' || input[2] == L'/') &&
        input.find_first_of(L":*?\"<>|", 2) == std::wstring_view::npos);
    const std::wstring original(input);
    const DWORD size = GetFullPathNameW(original.c_str(), 0, nullptr, nullptr);
    require(size != 0);
    std::wstring result(size, L'\0');
    const DWORD length = GetFullPathNameW(original.c_str(), size, result.data(), nullptr);
    require(length != 0 && length < size);
    result.resize(length);
    if (result.size() > 3 && result.back() == L'\\') result.pop_back();
    return result;
}

inline std::wstring extended_path(std::wstring_view path) {
    return std::wstring(L"\\\\?\\").append(path);
}

constexpr DWORD kShare = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
constexpr DWORD kOpenFlags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
constexpr DWORD kRead = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
constexpr DWORD kEditSecurity = WRITE_DAC | WRITE_OWNER;
constexpr DWORD kMutation = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES |
    FILE_DELETE_CHILD | DELETE | kEditSecurity;
constexpr BYTE kInherit = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;

struct File {
    Handle handle;
    BY_HANDLE_FILE_INFORMATION info{};
    bool directory() const { return (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0; }
    bool reparse() const { return (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0; }
    bool shared_file() const { return !directory() && info.nNumberOfLinks != 1; }
};

inline File open_file(const std::wstring& path, DWORD data_access = 0, DWORD share = kShare) {
    File result{Handle(CreateFileW(extended_path(path).c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES | data_access,
        share, nullptr, OPEN_EXISTING, kOpenFlags, nullptr))};
    require(result.handle && GetFileInformationByHandle(result.handle.get(), &result.info));
    if (!result.reparse()) {
        const DWORD size = GetFinalPathNameByHandleW(result.handle.get(), nullptr, 0, FILE_NAME_NORMALIZED);
        require(size != 0);
        std::wstring actual(size, L'\0');
        const DWORD length = GetFinalPathNameByHandleW(result.handle.get(), actual.data(), size, FILE_NAME_NORMALIZED);
        require(length >= 4 && length < size && actual.compare(0, 4, L"\\\\?\\") == 0 &&
            equal_path(std::wstring_view(actual).substr(4, length - 4), path));
    }
    return result;
}

inline void require_local_ntfs(const std::wstring& path, const File& file) {
    const UINT drive = GetDriveTypeW(path.substr(0, 3).c_str());
    require(drive == DRIVE_FIXED || drive == DRIVE_REMOVABLE);
    wchar_t fs[MAX_PATH]{};
    require(GetVolumeInformationByHandleW(file.handle.get(), nullptr, 0, nullptr, nullptr, nullptr, fs, MAX_PATH) &&
        equal_path(fs, L"NTFS"));
}

inline DWORD allowed_access(PSECURITY_DESCRIPTOR descriptor, HANDLE token) {
    GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
    PRIVILEGE_SET privileges{};
    DWORD bytes = sizeof(privileges);
    DWORD granted = 0;
    BOOL allowed = FALSE;
    require(AccessCheck(descriptor, token, MAXIMUM_ALLOWED, &mapping, &privileges, &bytes, &granted, &allowed));
    return allowed ? granted : 0;
}

struct Security {
    LocalMemory descriptor;
    PACL dacl = nullptr;
    PACL integrity = nullptr;

    explicit Security(HANDLE file) {
        PSECURITY_DESCRIPTOR value = nullptr;
        const DWORD error = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION |
            GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
            nullptr, nullptr, &dacl, &integrity, &value);
        descriptor.reset(value);
        require(error == ERROR_SUCCESS && dacl && IsValidAcl(dacl));
    }
};

struct Ace {
    DWORD mask;
    BYTE flags = 0;
};

inline ACE_HEADER* ace_at(PACL acl, DWORD index) {
    void* ace = nullptr;
    require(GetAce(acl, index, &ace));
    return static_cast<ACE_HEADER*>(ace);
}

struct RemovedAces {
    bool any = false;
    bool explicit_deny = false;
};

inline RemovedAces remove_aces(PACL acl, PSID sid) {
    RemovedAces removed;
    for (DWORD index = acl->AceCount; index > 0; --index) {
        const ACE_HEADER* ace = ace_at(acl, index - 1);
        if ((ace->AceType == ACCESS_ALLOWED_ACE_TYPE || ace->AceType == ACCESS_DENIED_ACE_TYPE) &&
            EqualSid(const_cast<DWORD*>(&reinterpret_cast<const ACCESS_ALLOWED_ACE*>(ace)->SidStart), sid)) {
            removed.any = true;
            if (ace->AceType == ACCESS_DENIED_ACE_TYPE && ace->AceFlags == 0) removed.explicit_deny = true;
            require(DeleteAce(acl, index - 1));
        }
    }
    return removed;
}

// Put our deny before all permits; the new explicit permits precede inherited
// ACEs, never an existing explicit deny. Preserve the other trustees' ACEs.
inline std::vector<BYTE> add_aces(PACL original, PSID sid, Ace deny, Ace allow, Ace inherit = {}) {
    ACL_SIZE_INFORMATION info{};
    require(GetAclInformation(original, &info, sizeof(info), AclSizeInformation));
    const DWORD ace_size = static_cast<DWORD>(sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD)) + GetLengthSid(sid);
    const DWORD size = info.AclBytesInUse + ace_size * ((deny.mask != 0u) + (allow.mask != 0u) + (inherit.mask != 0u));
    require(size <= MAXWORD);
    std::vector<BYTE> bytes(size);
    auto* acl = reinterpret_cast<PACL>(bytes.data());
    const DWORD revision = original->AclRevision;
    require(InitializeAcl(acl, size, revision));
    if (deny.mask) require(AddAccessDeniedAceEx(acl, revision, deny.flags, deny.mask, sid));
    const auto append_allows = [&] {
        if (allow.mask) require(AddAccessAllowedAceEx(acl, revision, allow.flags, allow.mask, sid));
        if (inherit.mask) require(AddAccessAllowedAceEx(acl, revision, inherit.flags, inherit.mask, sid));
    };
    bool added = false;
    for (DWORD index = 0; index < info.AceCount; ++index) {
        ACE_HEADER* ace = ace_at(original, index);
        if (!added && (ace->AceFlags & INHERITED_ACE)) {
            append_allows();
            added = true;
        }
        require(AddAce(acl, revision, MAXDWORD, ace, ace->AceSize));
    }
    if (!added) append_allows();
    return bytes;
}

inline std::vector<BYTE> low_label(bool directory) {
    std::array<BYTE, SECURITY_MAX_SID_SIZE> sid{};
    DWORD sid_size = static_cast<DWORD>(sid.size());
    require(CreateWellKnownSid(WinLowLabelSid, nullptr, sid.data(), &sid_size));
    const DWORD size = static_cast<DWORD>(sizeof(ACL) + sizeof(SYSTEM_MANDATORY_LABEL_ACE) - sizeof(DWORD)) + sid_size;
    std::vector<BYTE> bytes(size);
    auto* label = reinterpret_cast<PACL>(bytes.data());
    require(InitializeAcl(label, size, ACL_REVISION) && AddMandatoryAce(label, ACL_REVISION,
        directory ? kInherit : 0, SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, sid.data()));
    return bytes;
}

inline void set_security(HANDLE file, SECURITY_INFORMATION flags, PACL dacl, PACL label) {
    // SetSecurityInfo can walk and update children that this helper has not
    // checked (including links). Set only the descriptor on the opened object.
    using SetObject = LONG (NTAPI*)(HANDLE, SECURITY_INFORMATION, PSECURITY_DESCRIPTOR);
    static const auto set_object = reinterpret_cast<SetObject>(
        GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtSetSecurityObject"));
    SECURITY_DESCRIPTOR sd{};
    require(set_object && InitializeSecurityDescriptor(&sd, SECURITY_DESCRIPTOR_REVISION));
    if (flags & DACL_SECURITY_INFORMATION) require(SetSecurityDescriptorDacl(&sd, TRUE, dacl, FALSE));
    if (flags & PROTECTED_DACL_SECURITY_INFORMATION) {
        require(SetSecurityDescriptorControl(&sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED));
    }
    if (flags & LABEL_SECURITY_INFORMATION) require(SetSecurityDescriptorSacl(&sd, TRUE, label, FALSE));
    require(set_object(file, flags, &sd) >= 0);
}
inline Handle reopen(HANDLE handle, DWORD access) {
    Handle result(ReOpenFile(handle, access, kShare, kOpenFlags));
    require(static_cast<bool>(result));
    return result;
}

inline bool active(HANDLE launcher) { return WaitForSingleObject(launcher, 0) == WAIT_TIMEOUT; }

struct FindCloseDeleter {
    void operator()(void* handle) const noexcept { FindClose(handle); }
};

// The visitor decides whether to descend. A reparse point is always a leaf.
// Check the path on each opened handle. Updates use that handle, and existing
// grants are rolled back using their original handle or NTFS identity.
inline void walk(const std::wstring& root, auto&& visit) {
    std::vector<std::wstring> pending{root};
    while (!pending.empty()) {
        auto path = std::move(pending.back());
        pending.pop_back();
        File file = open_file(path);
        if (!visit(path, file) || !file.directory() || file.reparse()) continue;
        WIN32_FIND_DATAW entry{};
        HANDLE search = FindFirstFileW((extended_path(path) + L"\\*").c_str(), &entry);
        if (search == INVALID_HANDLE_VALUE) {
            require(GetLastError() == ERROR_FILE_NOT_FOUND);
            continue;
        }
        std::unique_ptr<void, FindCloseDeleter> entries(search);
        do {
            const std::wstring_view name(entry.cFileName);
            if (name != L"." && name != L"..") pending.push_back(path + L'\\' + entry.cFileName);
        } while (FindNextFileW(entries.get(), &entry));
        require(GetLastError() == ERROR_NO_MORE_FILES);
    }
}

class Grants {
public:
    Grants(PSID sid, HANDLE launcher) : sid_(sid), launcher_(launcher) {}

    void system_resource(const std::wstring& path, bool file_only) {
        auto file = open_file(path);
        require(!file.reparse() && (!file_only || !file.directory()));
        checks_.push_back({std::move(file.handle), kRead, kMutation});
    }

    void read_only(const std::wstring& root, bool file_only) {
        if (file_only) {
            require(active(launcher_));
            auto file = open_file(root);
            require(!file.directory() && !file.reparse() && !file.shared_file());
            require_local_ntfs(root, file);
            install_read_only(file);
            return;
        }
        apply(root, [this](const std::wstring&, File& file, bool is_root) {
            if (file.reparse() || file.shared_file()) {
                require(!is_root);
                return false;
            }
            install_read_only(file);
            return true;
        });
    }

    void workspace(const std::wstring& root, const std::vector<std::wstring>& read_only_roots) {
        auto root_file = open_file(root, FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE);
        require(root_file.directory() && !root_file.reparse());
        anchor_ = std::move(root_file.handle);
        workspace_ = root;
        apply(root, [&](const std::wstring& path, File& file, bool is_root) {
            if (file.reparse() || file.shared_file() || std::any_of(read_only_roots.begin(), read_only_roots.end(),
                [&](const auto& read_only_root) { return inside_path(path, read_only_root); })) {
                require(!is_root);
                return false;
            }
            const bool directory = file.directory();
            const bool preserve_name = is_root || (directory && std::any_of(read_only_roots.begin(), read_only_roots.end(),
                [&](const auto& read_only_root) { return inside_path(read_only_root, path); }));
            const DWORD write = kRead | FILE_GENERIC_WRITE;
            const DWORD forbidden = kEditSecurity | (preserve_name ? DELETE : 0) | (directory ? FILE_DELETE_CHILD : 0);
            const DWORD allowed = write | (preserve_name ? 0 : DELETE);
            // Neither a parent DELETE_CHILD grant nor renaming an ancestor may
            // change the name of a reserved read-only resource.
            const BYTE inherit = directory && !preserve_name ? kInherit : 0;
            install(file, {forbidden}, {allowed, inherit},
                {preserve_name ? write | DELETE : 0, kInherit | INHERIT_ONLY_ACE}, allowed, forbidden,
                is_root ? GrantKind::workspace_root : GrantKind::workspace_child);
            return true;
        });
    }

    void lock_profile(const std::wstring& root, PSID user) {
        LPWSTR text = nullptr;
        require(ConvertSidToStringSidW(user, &text));
        const LocalMemory sid_text(text);
        const auto sddl = std::wstring(L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;").append(text).append(L")");
        PSECURITY_DESCRIPTOR descriptor = nullptr;
        require(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr));
        const LocalMemory memory(descriptor);
        BOOL present = FALSE, defaulted = FALSE;
        PACL dacl = nullptr;
        require(GetSecurityDescriptorDacl(descriptor, &present, &dacl, &defaulted) && present && dacl);
        apply(root, [&](const std::wstring&, File& file, bool) {
            require(!file.shared_file());
            // The profile is disposable. Remove its default package grants,
            // rather than relying on an LPAC package deny ACE to mask them.
            const auto security = reopen(file.handle.get(), WRITE_DAC);
            set_security(security.get(), DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, dacl, nullptr);
            checks_.push_back({std::move(file.handle), 0, kMutation});
            return true;
        });
    }

    void verify(HANDLE token) {
        const auto check = [&](HANDLE file, DWORD needed, DWORD forbidden) {
            require(active(launcher_));
            const Security security(file);
            const DWORD rights = allowed_access(security.descriptor.get(), token);
            require((rights & needed) == needed && (rights & forbidden) == 0);
        };
        for (const auto& item : changed_) {
            if (item.workspace_id) {
                // Confirm the same object can be reopened with cleanup rights
                // before releasing its setup handle or resuming the target.
                require(active(launcher_));
                const auto file = open_workspace_id(*item.workspace_id);
                require(static_cast<bool>(file));
                check(file.get(), item.needed, item.forbidden);
            } else {
                check(item.file.get(), item.needed, item.forbidden);
            }
        }
        for (const auto& item : checks_) check(item.file.get(), item.needed, item.forbidden);
        checks_.clear();
    }

    void prepare_run() noexcept {
        // Even with FILE_SHARE_DELETE, a live metadata handle can delay legacy
        // deletion and prevent the child from reusing the pathname.
        for (auto& item : changed_) {
            if (item.workspace_id) item.file.reset();
        }
        outputs_ = !workspace_.empty();
    }

    // Restore surviving originals, even if renamed. Clean new output separately.
    bool restore() noexcept {
        bool ok = true;
        checks_.clear();
        for (auto it = changed_.rbegin(); it != changed_.rend(); ++it) {
            Handle reopened;
            HANDLE file = it->file.get();
            try {
                if (!file) {
                    reopened = open_workspace_id(*it->workspace_id);
                    if (!reopened) continue; // the original was deleted
                    file = reopened.get();
                }
                const Security current(file);
                const auto removed = remove_aces(current.dacl, sid_);
                // An NTFS ID can be reused. Fresh output inherits permissions,
                // not the non-inheritable deny installed on each original.
                if (reopened && !removed.explicit_deny) continue;
                SECURITY_INFORMATION flags = removed.any ? DACL_SECURITY_INFORMATION : 0;
                if (it->labeled) flags |= LABEL_SECURITY_INFORMATION;
                if (flags) set_security(file, flags, current.dacl, reinterpret_cast<PACL>(it->label.data()));
            } catch (...) {
                // Only a handle can confirm that a failed update is on an
                // object already pending deletion, not an inaccessible survivor.
                FILE_STANDARD_INFO info{};
                if (!file || !GetFileInformationByHandleEx(file, FileStandardInfo, &info, sizeof(info)) ||
                    !info.DeletePending || info.NumberOfLinks > 1) ok = false;
            }
        }
        changed_.clear();
        if (outputs_) {
            try {
                walk(workspace_, [&](const std::wstring&, File& file) {
                    const Security current(file.handle.get());
                    if (remove_aces(current.dacl, sid_).any) {
                        auto target = reopen(file.handle.get(), kEditSecurity);
                        set_security(target.get(), DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION, current.dacl, nullptr);
                    }
                    return true;
                });
            } catch (...) {
                ok = false;
            }
        }
        anchor_.reset();
        return ok;
    }

private:
    enum class GrantKind { read_only, workspace_root, workspace_child };

    struct WorkspaceId {
        DWORD volume;
        DWORD high;
        DWORD low;

        explicit WorkspaceId(const BY_HANDLE_FILE_INFORMATION& info)
            : volume(info.dwVolumeSerialNumber), high(info.nFileIndexHigh), low(info.nFileIndexLow) {}
        bool operator==(const WorkspaceId&) const = default;
    };

    struct Check {
        Handle file;
        DWORD needed;
        DWORD forbidden;
    };
    struct Change : Check {
        bool labeled;
        std::vector<BYTE> label;
        std::optional<WorkspaceId> workspace_id;
    };

    Handle open_workspace_id(const WorkspaceId& recorded) const {
        FILE_ID_DESCRIPTOR id{};
        id.dwSize = sizeof(id);
        id.Type = FileIdType;
        id.FileId.HighPart = static_cast<LONG>(recorded.high);
        id.FileId.LowPart = recorded.low;
        Handle file(OpenFileById(anchor_.get(), &id, READ_CONTROL | FILE_READ_ATTRIBUTES | kEditSecurity,
            kShare, nullptr, kOpenFlags));
        if (!file) {
            const DWORD error = GetLastError();
            // NTFS can also report a deleted ID as ERROR_INVALID_PARAMETER.
            // An invalid descriptor would have failed the identical setup open.
            require(error == ERROR_FILE_NOT_FOUND || error == ERROR_INVALID_PARAMETER);
            return file;
        }
        BY_HANDLE_FILE_INFORMATION info{};
        require(GetFileInformationByHandle(file.get(), &info) && WorkspaceId(info) == recorded);
        return file;
    }

    void apply(const std::wstring& root, auto&& policy) {
        require(root.size() > 3);
        walk(root, [&](const std::wstring& path, File& file) {
            require(active(launcher_));
            const bool is_root = path == root;
            if (is_root) {
                require(!file.reparse());
                require_local_ntfs(path, file);
            }
            return policy(path, file, is_root);
        });
    }

    void install_read_only(File& file) {
        install(file, {kMutation}, {kRead}, {}, kRead, kMutation);
    }

    void install(File& file, Ace deny, Ace allow, Ace inherit, DWORD needed, DWORD forbidden,
        GrantKind kind = GrantKind::read_only) {
        const bool labeled = kind != GrantKind::read_only;
        Handle recorded(ReOpenFile(file.handle.get(), READ_CONTROL | WRITE_DAC | (labeled ? WRITE_OWNER : 0),
            kShare, kOpenFlags));
        if (!recorded && !labeled && GetLastError() == ERROR_ACCESS_DENIED) {
            // An installed runtime may already have the necessary read-only LPAC
            // rights. Check that ACL without requiring permission to change it.
            checks_.push_back({std::move(file.handle), needed, forbidden});
            return;
        }
        require(static_cast<bool>(recorded));
        const Security before(file.handle.get());
        auto acl = add_aces(before.dacl, sid_, deny, allow, inherit);
        std::vector<BYTE> original_label;
        std::vector<BYTE> label;
        if (labeled) {
            if (before.integrity) {
                const auto* start = reinterpret_cast<const BYTE*>(before.integrity);
                original_label.assign(start, start + before.integrity->AclSize);
            }
            label = low_label(file.directory());
        }
        std::optional<WorkspaceId> workspace_id;
        if (kind == GrantKind::workspace_child) workspace_id.emplace(file.info);
        changed_.push_back({{std::move(recorded), needed, forbidden}, labeled, std::move(original_label), workspace_id});
        set_security(changed_.back().file.get(), DACL_SECURITY_INFORMATION | (labeled ? LABEL_SECURITY_INFORMATION : 0),
            reinterpret_cast<PACL>(acl.data()), labeled ? reinterpret_cast<PACL>(label.data()) : nullptr);
    }

    PSID sid_;
    HANDLE launcher_;
    Handle anchor_;
    std::vector<Check> checks_;
    std::vector<Change> changed_;
    std::wstring workspace_;
    bool outputs_ = false;
};

}  // namespace sandbox

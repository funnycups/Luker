#pragma once

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <limits>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <winioctl.h>
#include <fcntl.h>
#include <io.h>
#include <process.h>
#include <sys/stat.h>
#else
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace luker::native::platform {

inline std::filesystem::path utf8_to_fs_path(std::string_view utf8) {
#if defined(_WIN32)
    return std::filesystem::path(
        std::u8string_view(reinterpret_cast<const char8_t*>(utf8.data()), utf8.size()));
#else
    return std::filesystem::path(utf8);
#endif
}

inline std::string fs_path_to_utf8(const std::filesystem::path& p) {
    const auto u8 = p.u8string();
    return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
}

inline std::string fs_path_to_generic_utf8(const std::filesystem::path& p) {
    const auto u8 = p.generic_u8string();
    return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
}

#if defined(_WIN32)
inline int win32_error_to_errno(DWORD we) noexcept {
    switch (we) {
        case ERROR_FILE_NOT_FOUND:
        case ERROR_PATH_NOT_FOUND:
            return ENOENT;
        case ERROR_DIRECTORY:
            return ENOTDIR;
        case ERROR_INVALID_NAME:
        case ERROR_INVALID_PARAMETER:
            return EINVAL;
        case ERROR_ACCESS_DENIED:
        case ERROR_SHARING_VIOLATION:
        case ERROR_LOCK_VIOLATION:
            return EACCES;
        default:
            return EIO;
    }
}
#endif

inline std::FILE* fopen_utf8(std::string_view utf8_path, const char* mode) {
#if defined(_WIN32)
    if (mode == nullptr) {
        errno = EINVAL;
        return nullptr;
    }
    const std::filesystem::path wp = utf8_to_fs_path(utf8_path);
    if (mode[0] == 'r' && std::strchr(mode, '+') == nullptr) {
        HANDLE h = CreateFileW(
            wp.c_str(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            nullptr);
        if (h == INVALID_HANDLE_VALUE) {
            errno = win32_error_to_errno(GetLastError());
            return nullptr;
        }
        const int crt_flags = _O_RDONLY | (std::strchr(mode, 'b') != nullptr ? _O_BINARY : _O_TEXT);
        const int fd = _open_osfhandle(reinterpret_cast<intptr_t>(h), crt_flags);
        if (fd < 0) {
            CloseHandle(h);
            errno = EMFILE;
            return nullptr;
        }
        std::FILE* fp = _fdopen(fd, mode);
        if (fp == nullptr) {
            _close(fd);
            return nullptr;
        }
        return fp;
    }
    std::wstring wmode;
    const char* p = mode;
    while (*p != '\0') {
        wmode.push_back(static_cast<wchar_t>(static_cast<unsigned char>(*p++)));
    }
    return _wfopen(wp.c_str(), wmode.c_str());
#else
    return std::fopen(std::string(utf8_path).c_str(), mode);
#endif
}

inline int64_t file_size_of_fp(std::FILE* fp) noexcept {
    if (fp == nullptr) return -1;
#if defined(_WIN32)
    struct __stat64 st {};
    if (_fstat64(_fileno(fp), &st) != 0) return -1;
    return static_cast<int64_t>(st.st_size);
#else
    struct stat st {};
    if (::fstat(fileno(fp), &st) != 0) return -1;
    return static_cast<int64_t>(st.st_size);
#endif
}

inline bool fseek64_utf8(std::FILE* fp, uint64_t offset) noexcept {
    if (fp == nullptr || offset > static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) {
        return false;
    }
#if defined(_WIN32)
    return _fseeki64(fp, static_cast<int64_t>(offset), SEEK_SET) == 0;
#else
    return ::fseeko(fp, static_cast<off_t>(offset), SEEK_SET) == 0;
#endif
}

inline uint64_t current_process_id() noexcept {
#if defined(_WIN32)
    return static_cast<uint64_t>(_getpid());
#else
    return static_cast<uint64_t>(::getpid());
#endif
}

#if defined(_WIN32)
inline int64_t win32_large_int_to_unix_ns(const LARGE_INTEGER& li) noexcept {
    constexpr uint64_t kEpochDiff100ns = 116444736000000000ULL;
    const uint64_t ticks = static_cast<uint64_t>(li.QuadPart);
    if (ticks < kEpochDiff100ns) return 0;
    return static_cast<int64_t>((ticks - kEpochDiff100ns) * 100ULL);
}

inline bool win32_is_name_surrogate_reparse_point(HANDLE h, DWORD attrs, DWORD* err_out = nullptr) noexcept {
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
        return false;
    }
    FILE_ATTRIBUTE_TAG_INFO tag_info{};
    if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &tag_info, sizeof(tag_info))) {
        if (err_out != nullptr) *err_out = GetLastError();
        // Fail closed when tag cannot be inspected on a reparse point.
        return true;
    }
    return IsReparseTagNameSurrogate(tag_info.ReparseTag) != 0;
}
#endif

struct FileStatInfo {
    bool is_regular = false;
    bool is_directory = false;
    bool is_symlink = false;
    int64_t size = 0;
    int64_t mtime_ns = 0;
    int64_t ctime_ns = 0;
    uint64_t inode = 0;
};

inline bool lstat_utf8(std::string_view utf8_path, FileStatInfo* out, int* err_out = nullptr) noexcept {
    if (out != nullptr) *out = FileStatInfo{};
    if (err_out != nullptr) *err_out = 0;
#if defined(_WIN32)
    const std::filesystem::path wp = utf8_to_fs_path(utf8_path);
    HANDLE h = CreateFileW(
        wp.c_str(),
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
        nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        if (err_out != nullptr) *err_out = win32_error_to_errno(GetLastError());
        return false;
    }

    FILE_BASIC_INFO basic{};
    BY_HANDLE_FILE_INFORMATION bhfi{};
    if (!GetFileInformationByHandleEx(h, FileBasicInfo, &basic, sizeof(basic))
        || !GetFileInformationByHandle(h, &bhfi)) {
        const DWORD we = GetLastError();
        CloseHandle(h);
        if (err_out != nullptr) *err_out = win32_error_to_errno(we);
        return false;
    }

    const DWORD attrs = basic.FileAttributes;
    DWORD tag_err = 0;
    const bool is_symlink = win32_is_name_surrogate_reparse_point(h, attrs, &tag_err);
    const DWORD file_type = GetFileType(h);
    CloseHandle(h);

    if (tag_err != 0) {
        if (err_out != nullptr) *err_out = win32_error_to_errno(tag_err);
        return false;
    }

    FileStatInfo info{};
    info.is_symlink = is_symlink;
    info.is_directory = !is_symlink && ((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0);
    info.is_regular = !is_symlink && !info.is_directory && (file_type == FILE_TYPE_DISK);
    info.size = (static_cast<int64_t>(bhfi.nFileSizeHigh) << 32) | static_cast<int64_t>(bhfi.nFileSizeLow);
    info.inode = (static_cast<uint64_t>(bhfi.nFileIndexHigh) << 32) | static_cast<uint64_t>(bhfi.nFileIndexLow);
    info.mtime_ns = win32_large_int_to_unix_ns(basic.LastWriteTime);
    // Align with Node.js / libuv on Windows, where st_ctim maps to NTFS ChangeTime.
    info.ctime_ns = win32_large_int_to_unix_ns(basic.ChangeTime);

    if (out != nullptr) *out = info;
    return true;
#else
    struct stat st {};
    if (::lstat(std::string(utf8_path).c_str(), &st) != 0) {
        if (err_out != nullptr) *err_out = errno;
        return false;
    }
    FileStatInfo info{};
    info.is_regular = S_ISREG(st.st_mode);
    info.is_directory = S_ISDIR(st.st_mode);
    info.is_symlink = S_ISLNK(st.st_mode);
    info.size = static_cast<int64_t>(st.st_size);
#if defined(__APPLE__)
    info.mtime_ns = static_cast<int64_t>(st.st_mtimespec.tv_sec) * 1000000000LL
        + static_cast<int64_t>(st.st_mtimespec.tv_nsec);
    info.ctime_ns = static_cast<int64_t>(st.st_ctimespec.tv_sec) * 1000000000LL
        + static_cast<int64_t>(st.st_ctimespec.tv_nsec);
#else
    info.mtime_ns = static_cast<int64_t>(st.st_mtim.tv_sec) * 1000000000LL
        + static_cast<int64_t>(st.st_mtim.tv_nsec);
    info.ctime_ns = static_cast<int64_t>(st.st_ctim.tv_sec) * 1000000000LL
        + static_cast<int64_t>(st.st_ctim.tv_nsec);
#endif
    info.inode = static_cast<uint64_t>(st.st_ino);
    if (out != nullptr) *out = info;
    return true;
#endif
}

#if defined(_WIN32)
// Reads a regular non-symlink disk file without following symlinks/junctions
// into a contiguous byte container (`std::string` or `std::vector<char>`) with
// `trailing_pad` zeroed padding bytes.
template <typename ByteBuffer>
inline bool read_regular_file_win32_padded(
    std::string_view utf8_path,
    ByteBuffer* out_storage,
    size_t* out_byte_size,
    size_t trailing_pad,
    bool* out_not_found,
    bool* out_not_regular,
    int* out_errno) {
    out_storage->clear();
    *out_byte_size = 0;
    *out_not_found = false;
    *out_not_regular = false;
    *out_errno = 0;

    const std::filesystem::path wp = utf8_to_fs_path(utf8_path);
    HANDLE h = CreateFileW(
        wp.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
        nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        const int e = win32_error_to_errno(GetLastError());
        *out_errno = e;
        *out_not_found = (e == ENOENT);
        return false;
    }

    BY_HANDLE_FILE_INFORMATION bhfi{};
    if (!GetFileInformationByHandle(h, &bhfi)) {
        const int e = win32_error_to_errno(GetLastError());
        CloseHandle(h);
        *out_errno = e;
        return false;
    }

    DWORD tag_err = 0;
    const bool is_symlink = win32_is_name_surrogate_reparse_point(h, bhfi.dwFileAttributes, &tag_err);
    const DWORD file_type = GetFileType(h);
    if (tag_err != 0) {
        CloseHandle(h);
        *out_errno = win32_error_to_errno(tag_err);
        return false;
    }
    if (is_symlink || (bhfi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 || file_type != FILE_TYPE_DISK) {
        CloseHandle(h);
        *out_not_regular = true;
        *out_errno = EINVAL;
        return false;
    }

    const uint64_t initial_size = (static_cast<uint64_t>(bhfi.nFileSizeHigh) << 32)
        | static_cast<uint64_t>(bhfi.nFileSizeLow);
    out_storage->resize(static_cast<size_t>(initial_size) + trailing_pad);

    size_t total_read = 0;
    while (true) {
        if (total_read == out_storage->size() - trailing_pad) {
            const size_t extra = std::max<size_t>(65536, total_read);
            out_storage->resize(total_read + extra + trailing_pad);
        }
        const size_t avail = (out_storage->size() - trailing_pad) - total_read;
        const DWORD chunk = static_cast<DWORD>(std::min<size_t>(avail, 1u << 24));
        DWORD n = 0;
        if (!ReadFile(h, out_storage->data() + total_read, chunk, &n, nullptr)) {
            const DWORD we = GetLastError();
            if (we == ERROR_HANDLE_EOF) {
                break;
            }
            CloseHandle(h);
            *out_errno = win32_error_to_errno(we);
            return false;
        }
        if (n == 0) {
            break;
        }
        total_read += static_cast<size_t>(n);
    }

    CloseHandle(h);
    *out_byte_size = total_read;
    out_storage->resize(total_read + trailing_pad);
    if (trailing_pad > 0) {
        std::memset(out_storage->data() + total_read, 0, trailing_pad);
    }
    return true;
}
#endif

inline bool write_file_atomic_utf8(
    std::string_view target_path,
    std::span<const uint8_t> data,
    bool mode600,
    std::string* err_out = nullptr) {
    static std::atomic<uint64_t> seq{0};
    const uint64_t id = seq.fetch_add(1, std::memory_order_relaxed);
    const std::string tmp = std::string(target_path) + ".tmp-"
        + std::to_string(current_process_id()) + "-" + std::to_string(id);

#if defined(_WIN32)
    (void)mode600;
    const std::filesystem::path tmp_wp = utf8_to_fs_path(tmp);
    const std::filesystem::path target_wp = utf8_to_fs_path(target_path);
    HANDLE h = CreateFileW(
        tmp_wp.c_str(),
        GENERIC_WRITE,
        0,
        nullptr,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        if (err_out != nullptr) {
            *err_out = "Failed to create temporary file " + tmp + " (win32=" + std::to_string(GetLastError()) + ")";
        }
        return false;
    }
    size_t written = 0;
    while (written < data.size()) {
        const DWORD chunk = static_cast<DWORD>(std::min<size_t>(data.size() - written, 1u << 24));
        DWORD out_n = 0;
        if (!WriteFile(h, data.data() + written, chunk, &out_n, nullptr) || out_n == 0) {
            const DWORD we = GetLastError();
            CloseHandle(h);
            DeleteFileW(tmp_wp.c_str());
            if (err_out != nullptr) {
                *err_out = "Failed writing temporary file " + tmp + " (win32=" + std::to_string(we) + ")";
            }
            return false;
        }
        written += static_cast<size_t>(out_n);
    }
    if (!FlushFileBuffers(h)) {
        const DWORD we = GetLastError();
        CloseHandle(h);
        DeleteFileW(tmp_wp.c_str());
        if (err_out != nullptr) {
            *err_out = "Failed syncing temporary file " + tmp + " (win32=" + std::to_string(we) + ")";
        }
        return false;
    }
    if (!CloseHandle(h)) {
        const DWORD we = GetLastError();
        DeleteFileW(tmp_wp.c_str());
        if (err_out != nullptr) {
            *err_out = "Failed closing temporary file " + tmp + " (win32=" + std::to_string(we) + ")";
        }
        return false;
    }
    if (!MoveFileExW(tmp_wp.c_str(), target_wp.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DWORD we = GetLastError();
        bool moved = false;
        if (we == ERROR_ACCESS_DENIED) {
            const DWORD target_attrs = GetFileAttributesW(target_wp.c_str());
            if (target_attrs != INVALID_FILE_ATTRIBUTES && (target_attrs & FILE_ATTRIBUTE_READONLY) != 0) {
                if (SetFileAttributesW(target_wp.c_str(), target_attrs & ~FILE_ATTRIBUTE_READONLY)) {
                    moved = MoveFileExW(
                        tmp_wp.c_str(),
                        target_wp.c_str(),
                        MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != 0;
                    if (!moved) {
                        we = GetLastError();
                    }
                }
            }
        }
        if (!moved) {
            DeleteFileW(tmp_wp.c_str());
            if (err_out != nullptr) {
                *err_out = "Failed renaming temporary file to " + std::string(target_path)
                    + " (win32=" + std::to_string(we) + ")";
            }
            return false;
        }
    }
    return true;
#else
    const mode_t mode = mode600 ? 0600 : 0644;
    int flags = O_WRONLY | O_CREAT | O_TRUNC;
#ifdef O_NOFOLLOW
    flags |= O_NOFOLLOW;
#endif
    const int fd = ::open(tmp.c_str(), flags, mode);
    if (fd < 0) {
        if (err_out != nullptr) {
            *err_out = "Failed to create temporary file " + tmp + ": " + std::strerror(errno);
        }
        return false;
    }
    size_t written = 0;
    while (written < data.size()) {
        const ssize_t n = ::write(fd, data.data() + written, data.size() - written);
        if (n < 0) {
            if (errno == EINTR) continue;
            const int err = errno;
            ::close(fd);
            ::unlink(tmp.c_str());
            if (err_out != nullptr) {
                *err_out = "Failed writing temporary file " + tmp + ": " + std::strerror(err);
            }
            return false;
        }
        written += static_cast<size_t>(n);
    }
    if (mode600 && ::fchmod(fd, 0600) != 0) {
        const int err = errno;
        ::close(fd);
        ::unlink(tmp.c_str());
        if (err_out != nullptr) {
            *err_out = "Failed setting mode 0600 on temporary file " + tmp + ": " + std::strerror(err);
        }
        return false;
    }
    if (::fsync(fd) != 0) {
        const int err = errno;
        ::close(fd);
        ::unlink(tmp.c_str());
        if (err_out != nullptr) {
            *err_out = "Failed syncing temporary file " + tmp + ": " + std::strerror(err);
        }
        return false;
    }
    if (::close(fd) != 0) {
        const int err = errno;
        ::unlink(tmp.c_str());
        if (err_out != nullptr) {
            *err_out = "Failed closing temporary file " + tmp + ": " + std::strerror(err);
        }
        return false;
    }
    if (::rename(tmp.c_str(), std::string(target_path).c_str()) != 0) {
        const int err = errno;
        ::unlink(tmp.c_str());
        if (err_out != nullptr) {
            *err_out = "Failed renaming temporary file to " + std::string(target_path) + ": " + std::strerror(err);
        }
        return false;
    }
    return true;
#endif
}

}  // namespace luker::native::platform

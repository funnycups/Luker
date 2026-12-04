// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

#include "cdp_capture_core.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstring>
#include <limits>
#include <system_error>
#include <utility>

namespace luker::cdp {

const char* const kTraceCategories =
    "devtools.timeline,v8,blink,cc,gpu,"
    "disabled-by-default-devtools.timeline,"
    "disabled-by-default-devtools.timeline.frame,"
    "disabled-by-default-v8.cpu_profiler";

namespace {

constexpr size_t kIoBufferBytes = 64 * 1024;
constexpr int kMaxJsonParseDepth = 128;  // Stack guard for recursive control-JSON parsing.
constexpr char kTraceHeader[] = "{\"traceEvents\":[";
constexpr char kTraceFooter[] = "]}\n";

std::string formatErrno(int err) {
    return std::generic_category().message(err);
}

bool setFdCloexecAndNonblock(int fd) {
    int flags = ::fcntl(fd, F_GETFD, 0);
    if (flags >= 0) {
        (void)::fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
    }
    int status = ::fcntl(fd, F_GETFL, 0);
    if (status < 0) {
        return false;
    }
    return ::fcntl(fd, F_SETFL, status | O_NONBLOCK) == 0;
}

void suppressSigpipe(int fd) {
#ifdef SO_NOSIGPIPE
    int yes = 1;
    (void)::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#else
    (void)fd;
#endif
}

ssize_t sendNoSigpipe(int fd, const void* data, size_t len) {
#ifdef MSG_NOSIGNAL
    constexpr int kFlags = MSG_NOSIGNAL;
#else
    constexpr int kFlags = 0;
#endif
    return ::send(fd, data, len, kFlags);
}

class ScopedFd {
public:
    ScopedFd() = default;
    explicit ScopedFd(int fd) : fd_(fd) {}
    ~ScopedFd() { reset(); }

    ScopedFd(const ScopedFd&) = delete;
    ScopedFd& operator=(const ScopedFd&) = delete;

    ScopedFd(ScopedFd&& other) noexcept : fd_(other.fd_) { other.fd_ = -1; }
    ScopedFd& operator=(ScopedFd&& other) noexcept {
        if (this != &other) {
            reset();
            fd_ = other.fd_;
            other.fd_ = -1;
        }
        return *this;
    }

    int get() const { return fd_; }
    bool valid() const { return fd_ >= 0; }

    int release() {
        int out = fd_;
        fd_ = -1;
        return out;
    }

    void reset(int next_fd = -1) {
        if (fd_ >= 0) {
            ::close(fd_);
        }
        fd_ = next_fd;
    }

private:
    int fd_ = -1;
};

bool ensureParentDirExists(const std::string& file_path, std::string* error_out) {
    const size_t slash = file_path.rfind('/');
    if (slash == std::string::npos || slash == 0) {
        return true;
    }
    const std::string dir = file_path.substr(0, slash);
    size_t pos = (dir[0] == '/') ? 1 : 0;
    while (pos <= dir.size()) {
        const size_t next = dir.find('/', pos);
        const std::string sub = (next == std::string::npos) ? dir : dir.substr(0, next);
        if (!sub.empty()) {
            struct stat st;
            if (::stat(sub.c_str(), &st) == 0) {
                if (!S_ISDIR(st.st_mode)) {
                    if (error_out) {
                        *error_out = "cdp-capture: " + sub + ": " + formatErrno(ENOTDIR);
                    }
                    return false;
                }
            } else if (::mkdir(sub.c_str(), 0755) != 0) {
                const int mk_err = errno;
                if ((mk_err == EEXIST || mk_err == EROFS || mk_err == EACCES) &&
                    ::stat(sub.c_str(), &st) == 0) {
                    if (!S_ISDIR(st.st_mode)) {
                        if (error_out) {
                            *error_out = "cdp-capture: " + sub + ": " + formatErrno(ENOTDIR);
                        }
                        return false;
                    }
                } else {
                    if (error_out) {
                        *error_out = "cdp-capture: mkdir " + sub + " failed: " + formatErrno(mk_err);
                    }
                    return false;
                }
            }
        }
        if (next == std::string::npos) {
            break;
        }
        pos = next + 1;
    }
    return true;
}

bool startsWith(std::string_view s, std::string_view prefix) {
    return s.size() >= prefix.size() && s.substr(0, prefix.size()) == prefix;
}

bool endsWith(std::string_view s, std::string_view suffix) {
    return s.size() >= suffix.size() && s.substr(s.size() - suffix.size()) == suffix;
}

void pruneOldTraces(const std::string& file_path, size_t keep_count) {
    const size_t slash = file_path.rfind('/');
    if (slash == std::string::npos) {
        return;
    }
    const std::string dir_path = (slash == 0) ? "/" : file_path.substr(0, slash);
    DIR* dir = ::opendir(dir_path.c_str());
    if (!dir) {
        return;
    }

    struct TraceFileEntry {
        std::string full_path;
        std::string name;
        int64_t mtime_sec;
        int64_t mtime_nsec;
    };
    std::vector<TraceFileEntry> entries;

    struct dirent* ent = nullptr;
    while ((ent = ::readdir(dir)) != nullptr) {
        std::string name(ent->d_name);
        if (!startsWith(name, "luker-trace-") || !endsWith(name, ".json")) {
            continue;
        }
        std::string full = (dir_path == "/") ? ("/" + name) : (dir_path + "/" + name);
        struct stat st;
        if (::stat(full.c_str(), &st) != 0 || !S_ISREG(st.st_mode)) {
            continue;
        }
#if defined(__APPLE__)
        int64_t sec = static_cast<int64_t>(st.st_mtimespec.tv_sec);
        int64_t nsec = static_cast<int64_t>(st.st_mtimespec.tv_nsec);
#else
        int64_t sec = static_cast<int64_t>(st.st_mtim.tv_sec);
        int64_t nsec = static_cast<int64_t>(st.st_mtim.tv_nsec);
#endif
        entries.push_back(TraceFileEntry{std::move(full), std::move(name), sec, nsec});
    }
    ::closedir(dir);

    std::sort(entries.begin(), entries.end(), [](const TraceFileEntry& a, const TraceFileEntry& b) {
        if (a.mtime_sec != b.mtime_sec) {
            return a.mtime_sec > b.mtime_sec;
        }
        if (a.mtime_nsec != b.mtime_nsec) {
            return a.mtime_nsec > b.mtime_nsec;
        }
        return a.name > b.name;
    });

    for (size_t i = keep_count; i < entries.size(); ++i) {
        ::unlink(entries[i].full_path.c_str());
    }
}

class BufferedFileWriter {
public:
    BufferedFileWriter() : buf_(kIoBufferBytes) {}
    ~BufferedFileWriter() { close(); }

    BufferedFileWriter(const BufferedFileWriter&) = delete;
    BufferedFileWriter& operator=(const BufferedFileWriter&) = delete;

    bool open(const std::string& path, std::string* error_out) {
        if (!ensureParentDirExists(path, error_out)) {
            return false;
        }
        int flags = O_WRONLY | O_CREAT | O_TRUNC;
#ifdef O_CLOEXEC
        flags |= O_CLOEXEC;
#endif
        int fd = ::open(path.c_str(), flags, 0644);
        if (fd < 0) {
            if (error_out) {
                *error_out = "cdp-capture: open " + path + " failed: " + formatErrno(errno);
            }
            return false;
        }
#ifndef O_CLOEXEC
        int f = ::fcntl(fd, F_GETFD, 0);
        if (f >= 0) {
            (void)::fcntl(fd, F_SETFD, f | FD_CLOEXEC);
        }
#endif
        fd_ = fd;
        pos_ = 0;
        bytes_written_ = 0;
        return true;
    }

    bool write(const void* data, size_t len, std::string* error_out) {
        if (fd_ < 0) {
            if (error_out) {
                *error_out = "cdp-capture: write on closed file";
            }
            return false;
        }
        if (len == 0) {
            return true;
        }
        const uint8_t* ptr = static_cast<const uint8_t*>(data);
        if (pos_ + len <= buf_.size()) {
            std::memcpy(buf_.data() + pos_, ptr, len);
            pos_ += len;
            bytes_written_ += len;
            return true;
        }
        if (!flush(error_out)) {
            return false;
        }
        if (len >= buf_.size()) {
            if (!writeAllFd(ptr, len, error_out)) {
                return false;
            }
            bytes_written_ += len;
            return true;
        }
        std::memcpy(buf_.data(), ptr, len);
        pos_ = len;
        bytes_written_ += len;
        return true;
    }

    bool writeStr(std::string_view sv, std::string* error_out) {
        return write(sv.data(), sv.size(), error_out);
    }

    bool flush(std::string* error_out) {
        if (fd_ < 0) {
            return true;
        }
        if (pos_ == 0) {
            return true;
        }
        if (!writeAllFd(buf_.data(), pos_, error_out)) {
            return false;
        }
        pos_ = 0;
        return true;
    }

    bool close(std::string* error_out = nullptr) {
        if (fd_ < 0) {
            return true;
        }
        bool ok = flush(error_out);
        if (::close(fd_) != 0 && ok) {
            if (error_out) {
                *error_out = "cdp-capture: close failed: " + formatErrno(errno);
            }
            ok = false;
        }
        fd_ = -1;
        return ok;
    }

    size_t bytesWritten() const { return bytes_written_; }
    bool isOpen() const { return fd_ >= 0; }

private:
    bool writeAllFd(const uint8_t* ptr, size_t len, std::string* error_out) {
        size_t off = 0;
        while (off < len) {
            ssize_t n = ::write(fd_, ptr + off, len - off);
            if (n < 0) {
                if (errno == EINTR) {
                    continue;
                }
                if (error_out) {
                    *error_out = "cdp-capture: file write failed: " + formatErrno(errno);
                }
                return false;
            }
            off += static_cast<size_t>(n);
        }
        return true;
    }

    int fd_ = -1;
    std::vector<uint8_t> buf_;
    size_t pos_ = 0;
    size_t bytes_written_ = 0;
};

// ── Minimal RFC 8259 JSON parser (with UTF-16 surrogate pair decoding) ──────

struct JsonValue {
    enum class Type { kNull, kBool, kNumber, kString, kArray, kObject };

    Type type = Type::kNull;
    bool bool_val = false;
    bool has_int = false;
    int64_t int_val = 0;
    std::string str_val;
    std::vector<JsonValue> arr_val;
    std::vector<std::pair<std::string, JsonValue>> obj_val;

    const JsonValue* find(std::string_view key) const {
        if (type != Type::kObject) {
            return nullptr;
        }
        for (const auto& kv : obj_val) {
            if (kv.first == key) {
                return &kv.second;
            }
        }
        return nullptr;
    }

    std::string optString(std::string_view key, std::string_view fallback = "") const {
        const JsonValue* v = find(key);
        if (v && v->type == Type::kString) {
            return v->str_val;
        }
        return std::string(fallback);
    }

    bool optInt(std::string_view key, int64_t* out) const {
        const JsonValue* v = find(key);
        if (v && v->type == Type::kNumber && v->has_int) {
            *out = v->int_val;
            return true;
        }
        return false;
    }
};

class JsonParser {
public:
    static bool parse(std::string_view input, JsonValue* out, std::string* error_out = nullptr) {
        JsonParser p(input);
        p.skipWs();
        if (!p.parseValue(out, 0, error_out)) {
            return false;
        }
        p.skipWs();
        if (p.pos_ != p.input_.size()) {
            if (error_out) {
                *error_out = "json: unexpected trailing data";
            }
            return false;
        }
        return true;
    }

private:
    explicit JsonParser(std::string_view input) : input_(input) {}

    void skipWs() {
        while (pos_ < input_.size()) {
            char c = input_[pos_];
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
                ++pos_;
            } else {
                break;
            }
        }
    }

    static bool hexDigit(char c, uint32_t* out) {
        if (c >= '0' && c <= '9') {
            *out = static_cast<uint32_t>(c - '0');
            return true;
        }
        if (c >= 'a' && c <= 'f') {
            *out = static_cast<uint32_t>(10 + (c - 'a'));
            return true;
        }
        if (c >= 'A' && c <= 'F') {
            *out = static_cast<uint32_t>(10 + (c - 'A'));
            return true;
        }
        return false;
    }

    bool parseHex4(uint32_t* out) {
        if (pos_ + 4 > input_.size()) {
            return false;
        }
        uint32_t v = 0;
        for (int i = 0; i < 4; ++i) {
            uint32_t d = 0;
            if (!hexDigit(input_[pos_ + static_cast<size_t>(i)], &d)) {
                return false;
            }
            v = (v << 4) | d;
        }
        pos_ += 4;
        *out = v;
        return true;
    }

    static void appendUtf8(uint32_t cp, std::string* out) {
        if (cp <= 0x7F) {
            out->push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            out->push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
            out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            out->push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
            out->push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0x10FFFF) {
            out->push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
            out->push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out->push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out->append("\xEF\xBF\xBD", 3);
        }
    }

    bool parseString(std::string* out, std::string* error_out) {
        if (pos_ >= input_.size() || input_[pos_] != '"') {
            if (error_out) {
                *error_out = "json: expected string";
            }
            return false;
        }
        ++pos_;
        out->clear();
        while (pos_ < input_.size()) {
            const size_t chunk_start = pos_;
            while (pos_ < input_.size()) {
                unsigned char c = static_cast<unsigned char>(input_[pos_]);
                if (c == '"' || c == '\\') {
                    break;
                }
                if (c < 0x20) {
                    if (error_out) {
                        *error_out = "json: unescaped control character in string";
                    }
                    return false;
                }
                ++pos_;
            }
            if (pos_ > chunk_start) {
                out->append(input_.data() + chunk_start, pos_ - chunk_start);
            }
            if (pos_ >= input_.size()) {
                break;
            }
            char delim = input_[pos_++];
            if (delim == '"') {
                return true;
            }
            // Escape sequence after '\\'.
            if (pos_ >= input_.size()) {
                if (error_out) {
                    *error_out = "json: unterminated escape sequence";
                }
                return false;
            }
            char esc = input_[pos_++];
            switch (esc) {
                case '"':
                    out->push_back('"');
                    break;
                case '\\':
                    out->push_back('\\');
                    break;
                case '/':
                    out->push_back('/');
                    break;
                case 'b':
                    out->push_back('\b');
                    break;
                case 'f':
                    out->push_back('\f');
                    break;
                case 'n':
                    out->push_back('\n');
                    break;
                case 'r':
                    out->push_back('\r');
                    break;
                case 't':
                    out->push_back('\t');
                    break;
                case 'u': {
                    uint32_t unit = 0;
                    if (!parseHex4(&unit)) {
                        if (error_out) {
                            *error_out = "json: invalid \\u escape";
                        }
                        return false;
                    }
                    if (unit >= 0xD800 && unit <= 0xDBFF) {
                        if (pos_ + 2 <= input_.size() && input_[pos_] == '\\' && input_[pos_ + 1] == 'u') {
                            size_t saved = pos_;
                            pos_ += 2;
                            uint32_t low = 0;
                            if (parseHex4(&low) && low >= 0xDC00 && low <= 0xDFFF) {
                                uint32_t cp = 0x10000U + (((unit - 0xD800U) << 10) | (low - 0xDC00U));
                                appendUtf8(cp, out);
                            } else {
                                pos_ = saved;
                                appendUtf8(0xFFFD, out);
                            }
                        } else {
                            appendUtf8(0xFFFD, out);
                        }
                    } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
                        appendUtf8(0xFFFD, out);
                    } else {
                        appendUtf8(unit, out);
                    }
                    break;
                }
                default:
                    if (error_out) {
                        *error_out = "json: invalid escape character";
                    }
                    return false;
            }
        }
        if (error_out) {
            *error_out = "json: unterminated string";
        }
        return false;
    }

    bool parseNumber(JsonValue* out, std::string* error_out) {
        size_t start = pos_;
        bool neg = false;
        if (pos_ < input_.size() && input_[pos_] == '-') {
            neg = true;
            ++pos_;
        }
        if (pos_ >= input_.size()) {
            if (error_out) {
                *error_out = "json: invalid number";
            }
            return false;
        }
        if (input_[pos_] == '0') {
            ++pos_;
        } else if (input_[pos_] >= '1' && input_[pos_] <= '9') {
            while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9') {
                ++pos_;
            }
        } else {
            if (error_out) {
                *error_out = "json: invalid number";
            }
            return false;
        }

        bool is_float = false;
        if (pos_ < input_.size() && input_[pos_] == '.') {
            is_float = true;
            ++pos_;
            if (pos_ >= input_.size() || input_[pos_] < '0' || input_[pos_] > '9') {
                if (error_out) {
                    *error_out = "json: invalid number fraction";
                }
                return false;
            }
            while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9') {
                ++pos_;
            }
        }
        if (pos_ < input_.size() && (input_[pos_] == 'e' || input_[pos_] == 'E')) {
            is_float = true;
            ++pos_;
            if (pos_ < input_.size() && (input_[pos_] == '+' || input_[pos_] == '-')) {
                ++pos_;
            }
            if (pos_ >= input_.size() || input_[pos_] < '0' || input_[pos_] > '9') {
                if (error_out) {
                    *error_out = "json: invalid number exponent";
                }
                return false;
            }
            while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9') {
                ++pos_;
            }
        }

        out->type = JsonValue::Type::kNumber;
        out->has_int = false;
        if (!is_float) {
            size_t dpos = neg ? (start + 1) : start;
            uint64_t mag = 0;
            uint64_t limit = neg ? (static_cast<uint64_t>(std::numeric_limits<int64_t>::max()) + 1ULL)
                                 : static_cast<uint64_t>(std::numeric_limits<int64_t>::max());
            bool overflow = false;
            while (dpos < pos_) {
                uint64_t digit = static_cast<uint64_t>(input_[dpos] - '0');
                if (mag > (limit - digit) / 10ULL) {
                    overflow = true;
                    break;
                }
                mag = mag * 10ULL + digit;
                ++dpos;
            }
            if (!overflow) {
                out->has_int = true;
                if (neg) {
                    out->int_val = (mag == limit) ? std::numeric_limits<int64_t>::min()
                                                  : -static_cast<int64_t>(mag);
                } else {
                    out->int_val = static_cast<int64_t>(mag);
                }
            }
        }
        return true;
    }

    bool parseValue(JsonValue* out, int depth, std::string* error_out) {
        if (depth > kMaxJsonParseDepth) {
            if (error_out) {
                *error_out = "json: nesting depth exceeded";
            }
            return false;
        }
        skipWs();
        if (pos_ >= input_.size()) {
            if (error_out) {
                *error_out = "json: unexpected end of input";
            }
            return false;
        }
        char c = input_[pos_];
        if (c == '"') {
            out->type = JsonValue::Type::kString;
            return parseString(&out->str_val, error_out);
        }
        if (c == '{') {
            ++pos_;
            out->type = JsonValue::Type::kObject;
            out->obj_val.clear();
            skipWs();
            if (pos_ < input_.size() && input_[pos_] == '}') {
                ++pos_;
                return true;
            }
            for (;;) {
                skipWs();
                std::string key;
                if (!parseString(&key, error_out)) {
                    return false;
                }
                skipWs();
                if (pos_ >= input_.size() || input_[pos_] != ':') {
                    if (error_out) {
                        *error_out = "json: expected ':'";
                    }
                    return false;
                }
                ++pos_;
                JsonValue val;
                if (!parseValue(&val, depth + 1, error_out)) {
                    return false;
                }
                out->obj_val.emplace_back(std::move(key), std::move(val));
                skipWs();
                if (pos_ >= input_.size()) {
                    if (error_out) {
                        *error_out = "json: unterminated object";
                    }
                    return false;
                }
                if (input_[pos_] == '}') {
                    ++pos_;
                    return true;
                }
                if (input_[pos_] != ',') {
                    if (error_out) {
                        *error_out = "json: expected ',' or '}'";
                    }
                    return false;
                }
                ++pos_;
            }
        }
        if (c == '[') {
            ++pos_;
            out->type = JsonValue::Type::kArray;
            out->arr_val.clear();
            skipWs();
            if (pos_ < input_.size() && input_[pos_] == ']') {
                ++pos_;
                return true;
            }
            for (;;) {
                JsonValue elem;
                if (!parseValue(&elem, depth + 1, error_out)) {
                    return false;
                }
                out->arr_val.push_back(std::move(elem));
                skipWs();
                if (pos_ >= input_.size()) {
                    if (error_out) {
                        *error_out = "json: unterminated array";
                    }
                    return false;
                }
                if (input_[pos_] == ']') {
                    ++pos_;
                    return true;
                }
                if (input_[pos_] != ',') {
                    if (error_out) {
                        *error_out = "json: expected ',' or ']'";
                    }
                    return false;
                }
                ++pos_;
            }
        }
        if (c == 't') {
            if (input_.substr(pos_, 4) == "true") {
                pos_ += 4;
                out->type = JsonValue::Type::kBool;
                out->bool_val = true;
                return true;
            }
        } else if (c == 'f') {
            if (input_.substr(pos_, 5) == "false") {
                pos_ += 5;
                out->type = JsonValue::Type::kBool;
                out->bool_val = false;
                return true;
            }
        } else if (c == 'n') {
            if (input_.substr(pos_, 4) == "null") {
                pos_ += 4;
                out->type = JsonValue::Type::kNull;
                return true;
            }
        } else if (c == '-' || (c >= '0' && c <= '9')) {
            return parseNumber(out, error_out);
        }
        if (error_out) {
            *error_out = "json: unexpected token";
        }
        return false;
    }

    std::string_view input_;
    size_t pos_ = 0;
};

// ── Single-pass raw byte scanner helpers for Tracing.dataCollected ──────────

bool isJsonWsByte(uint8_t b) {
    return b == ' ' || b == '\t' || b == '\r' || b == '\n';
}

size_t skipJsonWs(const uint8_t* data, size_t size, size_t start) {
    size_t i = start;
    while (i < size && isJsonWsByte(data[i])) {
        ++i;
    }
    return i;
}

bool skipJsonString(const uint8_t* data, size_t size, size_t quote_pos, size_t* end_out) {
    size_t i = quote_pos + 1;
    while (i < size) {
        uint8_t b = data[i];
        if (b == '\\') {
            if (i + 1 >= size) {
                return false;
            }
            i += 2;
        } else if (b == '"') {
            *end_out = i + 1;
            return true;
        } else {
            ++i;
        }
    }
    return false;
}

bool jsonStringEqualsAscii(const uint8_t* data,
                           size_t quote_start,
                           size_t quote_end,
                           std::string_view expected) {
    size_t content_len = (quote_end - 1) - (quote_start + 1);
    if (content_len != expected.size()) {
        return false;
    }
    return std::memcmp(data + quote_start + 1, expected.data(), content_len) == 0;
}

bool skipJsonValue(const uint8_t* data, size_t size, size_t start, size_t* end_out) {
    if (start >= size) {
        return false;
    }
    uint8_t first = data[start];
    if (first == '"') {
        return skipJsonString(data, size, start, end_out);
    }
    if (first == '{' || first == '[') {
        std::vector<char> stack;
        stack.reserve(16);
        stack.push_back(first == '{' ? '}' : ']');
        size_t i = start + 1;
        while (i < size) {
            uint8_t b = data[i];
            if (b == '"') {
                size_t str_end = 0;
                if (!skipJsonString(data, size, i, &str_end)) {
                    return false;
                }
                i = str_end;
            } else if (b == '{' || b == '[') {
                stack.push_back(b == '{' ? '}' : ']');
                ++i;
            } else if (b == '}' || b == ']') {
                if (stack.empty() || stack.back() != static_cast<char>(b)) {
                    return false;
                }
                stack.pop_back();
                ++i;
                if (stack.empty()) {
                    *end_out = i;
                    return true;
                }
            } else {
                ++i;
            }
        }
        return false;
    }

    size_t i = start;
    while (i < size) {
        uint8_t c = data[i];
        if (c == ',' || c == '}' || c == ']' || isJsonWsByte(c)) {
            break;
        }
        if (c == '"' || c == '{' || c == '[' || c == ':') {
            return false;
        }
        ++i;
    }
    if (i == start) {
        return false;
    }
    *end_out = i;
    return true;
}

struct ParamsValueScan {
    bool has_value_array = false;
    size_t slice_start = 0;
    size_t slice_length = 0;
    size_t event_count = 0;
    size_t end_index = 0;
};

bool scanJsonValueArray(const uint8_t* data, size_t size, size_t array_start, ParamsValueScan* out) {
    size_t i = array_start + 1;
    size_t slice_start = 0;
    size_t slice_end = 0;
    size_t count = 0;
    bool expecting_element = true;
    for (;;) {
        i = skipJsonWs(data, size, i);
        if (i >= size) {
            return false;
        }
        uint8_t c = data[i];
        if (c == ']') {
            if (count > 0 && expecting_element) {
                return false;
            }
            out->has_value_array = true;
            out->slice_start = slice_start;
            out->slice_length = (count > 0) ? (slice_end - slice_start) : 0;
            out->event_count = count;
            out->end_index = i + 1;
            return true;
        }
        if (!expecting_element) {
            if (c != ',') {
                return false;
            }
            expecting_element = true;
            ++i;
            continue;
        }
        if (count == 0) {
            slice_start = i;
        }
        size_t elem_end = 0;
        if (!skipJsonValue(data, size, i, &elem_end)) {
            return false;
        }
        slice_end = elem_end;
        ++count;
        expecting_element = false;
        i = elem_end;
    }
}

bool scanParamsForValueArray(const uint8_t* data, size_t size, size_t obj_start, ParamsValueScan* out) {
    size_t i = obj_start + 1;
    bool first_field = true;
    ParamsValueScan result;

    for (;;) {
        i = skipJsonWs(data, size, i);
        if (i >= size) {
            return false;
        }
        if (data[i] == '}') {
            if (!first_field) {
                return false;
            }
            ++i;
            break;
        }
        first_field = false;
        if (data[i] != '"') {
            return false;
        }
        size_t key_start = i;
        size_t key_end = 0;
        if (!skipJsonString(data, size, key_start, &key_end)) {
            return false;
        }
        i = skipJsonWs(data, size, key_end);
        if (i >= size || data[i] != ':') {
            return false;
        }
        i = skipJsonWs(data, size, i + 1);
        if (i >= size) {
            return false;
        }

        if (jsonStringEqualsAscii(data, key_start, key_end, "value") && data[i] == '[') {
            ParamsValueScan arr;
            if (!scanJsonValueArray(data, size, i, &arr)) {
                return false;
            }
            result.has_value_array = true;
            result.slice_start = arr.slice_start;
            result.slice_length = arr.slice_length;
            result.event_count = arr.event_count;
            i = arr.end_index;
        } else {
            size_t val_end = 0;
            if (!skipJsonValue(data, size, i, &val_end)) {
                return false;
            }
            i = val_end;
        }

        i = skipJsonWs(data, size, i);
        if (i >= size) {
            return false;
        }
        if (data[i] == ',') {
            ++i;
        } else if (data[i] == '}') {
            ++i;
            break;
        } else {
            return false;
        }
    }

    result.end_index = i;
    *out = result;
    return true;
}

std::string extractDevToolsWsPath(std::string_view url) {
    const size_t idx = url.find("/devtools/");
    if (idx == std::string_view::npos) {
        return "";
    }
    return std::string(url.substr(idx));
}

// ── Random / Base64 helpers for RFC 6455 handshake & masking ─────────────────

bool readUrandomBytes(uint8_t* dst, size_t len, std::string* error_out) {
    int flags = O_RDONLY;
#ifdef O_CLOEXEC
    flags |= O_CLOEXEC;
#endif
    int fd = ::open("/dev/urandom", flags);
    if (fd < 0) {
        if (error_out) {
            *error_out = "cdp-ws: open /dev/urandom failed: " + formatErrno(errno);
        }
        return false;
    }
    size_t got = 0;
    while (got < len) {
        ssize_t n = ::read(fd, dst + got, len - got);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) {
                continue;
            }
            ::close(fd);
            if (error_out) {
                *error_out = "cdp-ws: read /dev/urandom failed";
            }
            return false;
        }
        got += static_cast<size_t>(n);
    }
    ::close(fd);
    return true;
}

std::string base64Encode(const uint8_t* data, size_t len) {
    static const char kAlphabet[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    for (size_t i = 0; i < len; i += 3) {
        uint32_t b0 = data[i];
        uint32_t b1 = (i + 1 < len) ? data[i + 1] : 0;
        uint32_t b2 = (i + 2 < len) ? data[i + 2] : 0;
        uint32_t triple = (b0 << 16) | (b1 << 8) | b2;
        out.push_back(kAlphabet[(triple >> 18) & 0x3F]);
        out.push_back(kAlphabet[(triple >> 12) & 0x3F]);
        out.push_back((i + 1 < len) ? kAlphabet[(triple >> 6) & 0x3F] : '=');
        out.push_back((i + 2 < len) ? kAlphabet[triple & 0x3F] : '=');
    }
    return out;
}

bool asciiCaseInsensitiveStartsWith(std::string_view s, std::string_view prefix) {
    if (s.size() < prefix.size()) {
        return false;
    }
    for (size_t i = 0; i < prefix.size(); ++i) {
        if (std::tolower(static_cast<unsigned char>(s[i])) !=
            std::tolower(static_cast<unsigned char>(prefix[i]))) {
            return false;
        }
    }
    return true;
}

}  // namespace

// ── Public helpers ───────────────────────────────────────────────────────────

SocketSpec defaultWebViewSocketSpec() {
    return SocketSpec{true, "webview_devtools_remote_" + std::to_string(::getpid())};
}

std::string originOf(std::string_view raw) {
    if (raw.empty()) {
        return "";
    }
    std::string lower;
    lower.reserve(raw.size());
    for (unsigned char c : raw) {
        lower.push_back(static_cast<char>(std::tolower(c)));
    }
    const size_t scheme_end = lower.find("://");
    if (scheme_end == std::string::npos || scheme_end == 0) {
        return "";
    }
    const std::string_view scheme(lower.data(), scheme_end);
    for (unsigned char c : scheme) {
        if (std::isspace(c)) {
            return "";
        }
    }

    const std::string_view rest(lower.data() + scheme_end + 3, lower.size() - (scheme_end + 3));
    size_t auth_end = rest.size();
    for (size_t i = 0; i < rest.size(); ++i) {
        char c = rest[i];
        if (c == '/' || c == '?' || c == '#') {
            auth_end = i;
            break;
        }
    }
    std::string_view authority = rest.substr(0, auth_end);
    const size_t at_pos = authority.rfind('@');
    if (at_pos != std::string_view::npos) {
        authority = authority.substr(at_pos + 1);
    }
    if (authority.empty()) {
        return "";
    }

    std::string_view host;
    std::string_view port_str;
    bool has_port = false;

    if (authority.front() == '[') {
        const size_t close_bracket = authority.find(']');
        if (close_bracket == std::string_view::npos || close_bracket <= 1) {
            return "";
        }
        host = authority.substr(0, close_bracket + 1);
        std::string_view suffix = authority.substr(close_bracket + 1);
        if (!suffix.empty()) {
            if (suffix.front() != ':') {
                return "";
            }
            port_str = suffix.substr(1);
            has_port = !port_str.empty();
        }
    } else {
        const size_t colon = authority.rfind(':');
        if (colon != std::string_view::npos) {
            // Multiple colons outside brackets indicate malformed host.
            if (authority.find(':') != colon) {
                return "";
            }
            host = authority.substr(0, colon);
            port_str = authority.substr(colon + 1);
            has_port = !port_str.empty();
        } else {
            host = authority;
        }
    }

    if (host.empty()) {
        return "";
    }
    for (unsigned char c : host) {
        if (std::isspace(c)) {
            return "";
        }
    }

    uint32_t port_num = 0;
    if (has_port) {
        for (char c : port_str) {
            if (c < '0' || c > '9') {
                return "";
            }
            port_num = port_num * 10U + static_cast<uint32_t>(c - '0');
            if (port_num > 65535U) {
                return "";
            }
        }
    }

    const bool default_port =
        has_port && ((scheme == "http" && port_num == 80U) || (scheme == "https" && port_num == 443U));

    std::string out;
    out.reserve(scheme.size() + 3 + host.size() + (has_port && !default_port ? 1 + port_str.size() : 0));
    out.append(scheme);
    out.append("://");
    out.append(host);
    if (has_port && !default_port) {
        out.push_back(':');
        out.append(std::to_string(port_num));
    }
    return out;
}

bool selectPageTarget(std::string_view targets_json,
                      std::string_view allowed_origin,
                      PageTarget* out) {
    const std::string expected = originOf(allowed_origin);
    if (expected.empty()) {
        return false;
    }
    JsonValue root;
    if (!JsonParser::parse(targets_json, &root) || root.type != JsonValue::Type::kArray) {
        return false;
    }
    for (const auto& item : root.arr_val) {
        if (item.type != JsonValue::Type::kObject) {
            continue;
        }
        if (item.optString("type") != "page") {
            continue;
        }
        std::string url = item.optString("url");
        if (originOf(url) != expected) {
            continue;
        }
        if (out) {
            out->id = item.optString("id");
            out->url = std::move(url);
            out->ws_path = extractDevToolsWsPath(item.optString("webSocketDebuggerUrl"));
        }
        return true;
    }
    return false;
}

std::string selectBrowserWsPath(std::string_view version_json) {
    JsonValue root;
    if (!JsonParser::parse(version_json, &root) || root.type != JsonValue::Type::kObject) {
        return "";
    }
    return extractDevToolsWsPath(root.optString("webSocketDebuggerUrl"));
}

bool extractDataCollectedEventsSlice(const uint8_t* data,
                                     size_t size,
                                     DataCollectedSlice* out) {
    if (!data || !out) {
        return false;
    }
    size_t i = skipJsonWs(data, size, 0);
    if (i >= size || data[i] != '{') {
        return false;
    }
    ++i;

    bool first_field = true;
    bool is_data_collected = false;
    size_t slice_start = 0;
    size_t slice_length = 0;
    size_t event_count = 0;

    for (;;) {
        i = skipJsonWs(data, size, i);
        if (i >= size) {
            return false;
        }
        if (data[i] == '}') {
            if (!first_field) {
                return false;
            }
            ++i;
            break;
        }
        first_field = false;
        if (data[i] != '"') {
            return false;
        }
        size_t key_start = i;
        size_t key_end = 0;
        if (!skipJsonString(data, size, key_start, &key_end)) {
            return false;
        }
        i = skipJsonWs(data, size, key_end);
        if (i >= size || data[i] != ':') {
            return false;
        }
        i = skipJsonWs(data, size, i + 1);
        if (i >= size) {
            return false;
        }

        if (jsonStringEqualsAscii(data, key_start, key_end, "method")) {
            if (data[i] != '"') {
                return false;
            }
            size_t val_end = 0;
            if (!skipJsonString(data, size, i, &val_end)) {
                return false;
            }
            if (!jsonStringEqualsAscii(data, i, val_end, "Tracing.dataCollected")) {
                return false;
            }
            is_data_collected = true;
            i = val_end;
        } else if (jsonStringEqualsAscii(data, key_start, key_end, "params") && data[i] == '{') {
            ParamsValueScan parsed;
            if (!scanParamsForValueArray(data, size, i, &parsed)) {
                return false;
            }
            if (parsed.has_value_array) {
                slice_start = parsed.slice_start;
                slice_length = parsed.slice_length;
                event_count = parsed.event_count;
            }
            i = parsed.end_index;
        } else {
            size_t val_end = 0;
            if (!skipJsonValue(data, size, i, &val_end)) {
                return false;
            }
            i = val_end;
        }

        i = skipJsonWs(data, size, i);
        if (i >= size) {
            return false;
        }
        if (data[i] == ',') {
            ++i;
        } else if (data[i] == '}') {
            ++i;
            break;
        } else {
            return false;
        }
    }

    if (skipJsonWs(data, size, i) != size) {
        return false;
    }
    if (!is_data_collected) {
        return false;
    }
    out->start_offset = slice_start;
    out->length = slice_length;
    out->event_count = event_count;
    return true;
}

// ── PendingStart & Transport primitives ──────────────────────────────────────

struct CaptureManager::PendingStart {
    PendingStart() {
        int fds[2] = {-1, -1};
        if (::pipe(fds) == 0) {
            setFdCloexecAndNonblock(fds[0]);
            setFdCloexecAndNonblock(fds[1]);
            wake_rd_ = fds[0];
            wake_wr_ = fds[1];
        }
    }

    ~PendingStart() {
        if (wake_rd_ >= 0) {
            ::close(wake_rd_);
        }
        if (wake_wr_ >= 0) {
            ::close(wake_wr_);
        }
    }

    bool isCancelled() const {
        std::lock_guard<std::mutex> lock(mu_);
        return cancelled_;
    }

    int wakeReadFd() const { return wake_rd_; }

    bool bindFd(int fd) {
        std::lock_guard<std::mutex> lock(mu_);
        if (cancelled_) {
            return false;
        }
        active_fd_ = fd;
        return true;
    }

    void clearFd(int fd) {
        std::lock_guard<std::mutex> lock(mu_);
        if (active_fd_ == fd) {
            active_fd_ = -1;
        }
    }

    void cancel() {
        int fd_to_shutdown = -1;
        int wr = -1;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (cancelled_) {
                return;
            }
            cancelled_ = true;
            fd_to_shutdown = active_fd_;
            wr = wake_wr_;
        }
        if (fd_to_shutdown >= 0) {
            ::shutdown(fd_to_shutdown, SHUT_RDWR);
        }
        if (wr >= 0) {
            const uint8_t byte = 1;
            ssize_t ignored = ::write(wr, &byte, 1);
            (void)ignored;
        }
    }

private:
    mutable std::mutex mu_;
    bool cancelled_ = false;
    int active_fd_ = -1;
    int wake_rd_ = -1;
    int wake_wr_ = -1;
};

namespace {

using SteadyClock = std::chrono::steady_clock;
using TimePoint = SteadyClock::time_point;

class AttemptFdBinding {
public:
    AttemptFdBinding() = default;
    ~AttemptFdBinding() { release(); }

    AttemptFdBinding(const AttemptFdBinding&) = delete;
    AttemptFdBinding& operator=(const AttemptFdBinding&) = delete;

    AttemptFdBinding(AttemptFdBinding&& other) noexcept
        : attempt_(other.attempt_), fd_(other.fd_) {
        other.attempt_ = nullptr;
        other.fd_ = -1;
    }
    AttemptFdBinding& operator=(AttemptFdBinding&& other) noexcept {
        if (this != &other) {
            release();
            attempt_ = other.attempt_;
            fd_ = other.fd_;
            other.attempt_ = nullptr;
            other.fd_ = -1;
        }
        return *this;
    }

    bool bind(CaptureManager::PendingStart* attempt, int fd) {
        release();
        if (!attempt) {
            return true;
        }
        if (!attempt->bindFd(fd)) {
            return false;
        }
        attempt_ = attempt;
        fd_ = fd;
        return true;
    }

    void release() {
        if (attempt_ && fd_ >= 0) {
            attempt_->clearFd(fd_);
        }
        attempt_ = nullptr;
        fd_ = -1;
    }

private:
    CaptureManager::PendingStart* attempt_ = nullptr;
    int fd_ = -1;
};

// Returns true if I/O must abort immediately; returns false after draining the wake
// signal and refreshing *has_deadline_out / *deadline_out so polling resumes intact.
using WakeHandler = std::function<bool(bool* has_deadline_out, TimePoint* deadline_out)>;

class SocketStream {
public:
    SocketStream(int fd, int wake_fd)
        : fd_(fd), read_wake_fd_(wake_fd), write_wake_fd_(wake_fd), rbuf_(kIoBufferBytes) {}

    void configureSessionWake(int read_wake_fd, WakeHandler read_wake_handler) {
        read_wake_fd_.store(read_wake_fd);
        write_wake_fd_.store(-1);
        read_wake_handler_ = std::move(read_wake_handler);
    }

    bool waitIo(bool want_read,
                bool want_write,
                bool* has_deadline,
                TimePoint* deadline,
                bool* wake_out,
                bool* timeout_out,
                std::string* error_out) {
        if (wake_out) {
            *wake_out = false;
        }
        if (timeout_out) {
            *timeout_out = false;
        }
        for (;;) {
            int timeout_ms = -1;
            if (has_deadline && *has_deadline && deadline) {
                auto now = SteadyClock::now();
                if (now >= *deadline) {
                    if (timeout_out) {
                        *timeout_out = true;
                    }
                    return false;
                }
                auto rem_ms = std::chrono::duration_cast<std::chrono::milliseconds>(*deadline - now).count();
                timeout_ms = static_cast<int>(rem_ms < 1 ? 1 : std::min<int64_t>(rem_ms, 60000));
            }

            int wfd = want_read ? read_wake_fd_.load() : write_wake_fd_.load();
            struct pollfd pfds[2];
            pfds[0].fd = fd_;
            pfds[0].events = static_cast<short>((want_read ? POLLIN : 0) | (want_write ? POLLOUT : 0));
            pfds[0].revents = 0;

            nfds_t nfds = 1;
            if (wfd >= 0) {
                pfds[1].fd = wfd;
                pfds[1].events = POLLIN;
                pfds[1].revents = 0;
                nfds = 2;
            }

            int rc = ::poll(pfds, nfds, timeout_ms);
            if (rc < 0) {
                if (errno == EINTR) {
                    continue;
                }
                if (error_out) {
                    *error_out = "cdp-io: poll failed: " + formatErrno(errno);
                }
                return false;
            }
            if (rc == 0) {
                if (has_deadline && *has_deadline && deadline && SteadyClock::now() >= *deadline) {
                    if (timeout_out) {
                        *timeout_out = true;
                    }
                    return false;
                }
                continue;
            }
            if (nfds == 2 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR)) != 0) {
                if (want_read && read_wake_handler_) {
                    bool next_has_dl = has_deadline ? *has_deadline : false;
                    TimePoint next_dl = deadline ? *deadline : TimePoint{};
                    if (read_wake_handler_(&next_has_dl, &next_dl)) {
                        if (wake_out) {
                            *wake_out = true;
                        }
                        return false;
                    }
                    if (has_deadline) {
                        *has_deadline = next_has_dl;
                    }
                    if (deadline) {
                        *deadline = next_dl;
                    }
                    if ((pfds[0].revents & (POLLIN | POLLOUT | POLLHUP | POLLERR | POLLNVAL)) != 0) {
                        return true;
                    }
                    continue;
                }
                if (wake_out) {
                    *wake_out = true;
                }
                return false;
            }
            if ((pfds[0].revents & (POLLIN | POLLOUT | POLLHUP | POLLERR | POLLNVAL)) != 0) {
                return true;
            }
        }
    }

    bool writeAll(const void* data,
                  size_t len,
                  bool* wake_out,
                  std::string* error_out) {
        if (wake_out) {
            *wake_out = false;
        }
        const uint8_t* ptr = static_cast<const uint8_t*>(data);
        size_t sent = 0;
        while (sent < len) {
            ssize_t n = sendNoSigpipe(fd_, ptr + sent, len - sent);
            if (n > 0) {
                sent += static_cast<size_t>(n);
                continue;
            }
            if (n == 0) {
                if (error_out) {
                    *error_out = "cdp-io: send returned 0";
                }
                return false;
            }
            if (errno == EINTR) {
                continue;
            }
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                bool woken = false;
                if (!waitIo(false, true, nullptr, nullptr, &woken, nullptr, error_out)) {
                    if (wake_out) {
                        *wake_out = woken;
                    }
                    return false;
                }
                continue;
            }
            if (error_out) {
                *error_out = "cdp-io: send failed: " + formatErrno(errno);
            }
            return false;
        }
        return true;
    }

    bool readExact(uint8_t* dst,
                   size_t len,
                   bool* has_deadline,
                   TimePoint* deadline,
                   bool* eof_out,
                   bool* wake_out,
                   bool* timeout_out,
                   std::string* error_out) {
        if (eof_out) {
            *eof_out = false;
        }
        if (wake_out) {
            *wake_out = false;
        }
        if (timeout_out) {
            *timeout_out = false;
        }

        size_t copied = 0;
        while (copied < len) {
            if (rpos_ < rlen_) {
                size_t avail = rlen_ - rpos_;
                size_t take = std::min(avail, len - copied);
                std::memcpy(dst + copied, rbuf_.data() + rpos_, take);
                rpos_ += take;
                copied += take;
                continue;
            }
            if (!refill(has_deadline, deadline, eof_out, wake_out, timeout_out, error_out)) {
                return false;
            }
        }
        return true;
    }

    bool readByte(uint8_t* out,
                  bool* has_deadline,
                  TimePoint* deadline,
                  bool* eof_out,
                  bool* wake_out,
                  bool* timeout_out,
                  std::string* error_out) {
        return readExact(out, 1, has_deadline, deadline, eof_out, wake_out, timeout_out, error_out);
    }

    bool readLineCrlf(std::string* line_out,
                      bool* eof_out,
                      bool* wake_out,
                      std::string* error_out) {
        line_out->clear();
        for (;;) {
            uint8_t b = 0;
            if (!readByte(&b, nullptr, nullptr, eof_out, wake_out, nullptr, error_out)) {
                return false;
            }
            line_out->push_back(static_cast<char>(b));
            if (line_out->size() >= 2 &&
                (*line_out)[line_out->size() - 2] == '\r' &&
                (*line_out)[line_out->size() - 1] == '\n') {
                line_out->resize(line_out->size() - 2);
                return true;
            }
            if (line_out->size() > kCaptureMaxMessageBytes) {
                if (error_out) {
                    *error_out = "cdp-http: header line exceeds message limit";
                }
                return false;
            }
        }
    }

private:
    bool refill(bool* has_deadline,
                TimePoint* deadline,
                bool* eof_out,
                bool* wake_out,
                bool* timeout_out,
                std::string* error_out) {
        rpos_ = 0;
        rlen_ = 0;
        for (;;) {
            ssize_t n = ::recv(fd_, rbuf_.data(), rbuf_.size(), 0);
            if (n > 0) {
                rlen_ = static_cast<size_t>(n);
                return true;
            }
            if (n == 0) {
                if (eof_out) {
                    *eof_out = true;
                }
                return false;
            }
            if (errno == EINTR) {
                continue;
            }
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                if (!waitIo(true, false, has_deadline, deadline, wake_out, timeout_out, error_out)) {
                    return false;
                }
                continue;
            }
            if (errno == ECONNRESET || errno == EPIPE || errno == ENOTCONN || errno == ESHUTDOWN) {
                if (eof_out) {
                    *eof_out = true;
                }
                return false;
            }
            if (error_out) {
                *error_out = "cdp-io: recv failed: " + formatErrno(errno);
            }
            return false;
        }
    }

    int fd_;
    std::atomic<int> read_wake_fd_;
    std::atomic<int> write_wake_fd_;
    WakeHandler read_wake_handler_;
    std::vector<uint8_t> rbuf_;
    size_t rpos_ = 0;
    size_t rlen_ = 0;
};

bool connectUnixSocket(const SocketSpec& spec,
                       CaptureManager::PendingStart* attempt,
                       ScopedFd* out_fd,
                       AttemptFdBinding* out_binding,
                       bool* cancelled_out,
                       std::string* error_out) {
    if (cancelled_out) {
        *cancelled_out = false;
    }
    if (attempt && attempt->isCancelled()) {
        if (cancelled_out) {
            *cancelled_out = true;
        }
        return false;
    }

    struct sockaddr_un addr;
    std::memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    socklen_t addrlen = 0;

    if (spec.name.empty()) {
        if (error_out) {
            *error_out = "cdp-socket: empty socket name";
        }
        return false;
    }
    if (spec.abstract_ns) {
        if (1 + spec.name.size() > sizeof(addr.sun_path)) {
            if (error_out) {
                *error_out = "cdp-socket: abstract socket name too long";
            }
            return false;
        }
        addr.sun_path[0] = '\0';
        std::memcpy(addr.sun_path + 1, spec.name.data(), spec.name.size());
        addrlen = static_cast<socklen_t>(offsetof(struct sockaddr_un, sun_path) + 1 + spec.name.size());
    } else {
        if (spec.name.size() + 1 > sizeof(addr.sun_path)) {
            if (error_out) {
                *error_out = "cdp-socket: socket path too long";
            }
            return false;
        }
        std::memcpy(addr.sun_path, spec.name.data(), spec.name.size() + 1);
        addrlen = static_cast<socklen_t>(offsetof(struct sockaddr_un, sun_path) + spec.name.size() + 1);
    }

    ScopedFd fd(::socket(AF_UNIX, SOCK_STREAM, 0));
    if (!fd.valid()) {
        if (error_out) {
            *error_out = "cdp-socket: socket() failed: " + formatErrno(errno);
        }
        return false;
    }
    suppressSigpipe(fd.get());
    if (!setFdCloexecAndNonblock(fd.get())) {
        if (error_out) {
            *error_out = "cdp-socket: fcntl failed: " + formatErrno(errno);
        }
        return false;
    }

    AttemptFdBinding binding;
    if (!binding.bind(attempt, fd.get())) {
        if (cancelled_out) {
            *cancelled_out = true;
        }
        return false;
    }

    int rc = ::connect(fd.get(), reinterpret_cast<struct sockaddr*>(&addr), addrlen);
    if (rc != 0) {
        if (errno != EINPROGRESS) {
            if (attempt && attempt->isCancelled()) {
                if (cancelled_out) {
                    *cancelled_out = true;
                }
                return false;
            }
            if (error_out) {
                *error_out = "cdp-socket: connect failed: " + formatErrno(errno);
            }
            return false;
        }
        SocketStream wait_stream(fd.get(), attempt ? attempt->wakeReadFd() : -1);
        bool woken = false;
        if (!wait_stream.waitIo(false, true, nullptr, nullptr, &woken, nullptr, error_out)) {
            if (woken || (attempt && attempt->isCancelled())) {
                if (cancelled_out) {
                    *cancelled_out = true;
                }
            }
            return false;
        }
        int so_err = 0;
        socklen_t slen = sizeof(so_err);
        if (::getsockopt(fd.get(), SOL_SOCKET, SO_ERROR, &so_err, &slen) != 0 || so_err != 0) {
            if (attempt && attempt->isCancelled()) {
                if (cancelled_out) {
                    *cancelled_out = true;
                }
                return false;
            }
            if (error_out) {
                int code = (so_err != 0) ? so_err : errno;
                *error_out = "cdp-socket: connect failed: " + formatErrno(code);
            }
            return false;
        }
    }

    if (attempt && attempt->isCancelled()) {
        if (cancelled_out) {
            *cancelled_out = true;
        }
        return false;
    }

    *out_fd = std::move(fd);
    if (out_binding) {
        *out_binding = std::move(binding);
    }
    return true;
}

bool parseHttpStatusLine(const std::string& line, int* status_out) {
    if (!asciiCaseInsensitiveStartsWith(line, "HTTP/")) {
        return false;
    }
    size_t sp = line.find(' ');
    if (sp == std::string::npos) {
        return false;
    }
    while (sp < line.size() && line[sp] == ' ') {
        ++sp;
    }
    if (sp + 3 > line.size()) {
        return false;
    }
    int code = 0;
    for (size_t i = 0; i < 3; ++i) {
        char c = line[sp + i];
        if (c < '0' || c > '9') {
            return false;
        }
        code = code * 10 + (c - '0');
    }
    *status_out = code;
    return true;
}

bool fetchHttpBody(const SocketSpec& spec,
                   std::string_view path,
                   CaptureManager::PendingStart* attempt,
                   std::string* body_out,
                   bool* cancelled_out,
                   std::string* error_out) {
    if (cancelled_out) {
        *cancelled_out = false;
    }
    ScopedFd fd;
    AttemptFdBinding binding;
    if (!connectUnixSocket(spec, attempt, &fd, &binding, cancelled_out, error_out)) {
        return false;
    }
    SocketStream stream(fd.get(), attempt ? attempt->wakeReadFd() : -1);

    std::string req = "GET ";
    req.append(path);
    req.append(" HTTP/1.1\r\nHost: localhost\r\n\r\n");

    bool woken = false;
    if (!stream.writeAll(req.data(), req.size(), &woken, error_out)) {
        if (woken || (attempt && attempt->isCancelled())) {
            if (cancelled_out) {
                *cancelled_out = true;
            }
        }
        return false;
    }

    std::string status_line;
    bool eof = false;
    if (!stream.readLineCrlf(&status_line, &eof, &woken, error_out)) {
        if (woken || (attempt && attempt->isCancelled())) {
            if (cancelled_out) {
                *cancelled_out = true;
            }
        } else if (eof && error_out) {
            *error_out = "http: eof in status line";
        }
        return false;
    }
    int status = 0;
    if (!parseHttpStatusLine(status_line, &status)) {
        if (error_out) {
            *error_out = "http: invalid status line";
        }
        return false;
    }
    if (status >= 400) {
        if (error_out) {
            *error_out = "http: status " + std::to_string(status);
        }
        return false;
    }

    bool has_len = false;
    size_t content_len = 0;
    for (;;) {
        std::string hdr;
        if (!stream.readLineCrlf(&hdr, &eof, &woken, error_out)) {
            if (woken || (attempt && attempt->isCancelled())) {
                if (cancelled_out) {
                    *cancelled_out = true;
                }
            } else if (eof && error_out) {
                *error_out = "http: eof in headers";
            }
            return false;
        }
        if (hdr.empty()) {
            break;
        }
        constexpr std::string_view kClPrefix = "content-length:";
        if (asciiCaseInsensitiveStartsWith(hdr, kClPrefix)) {
            std::string_view val(hdr.data() + kClPrefix.size(), hdr.size() - kClPrefix.size());
            while (!val.empty() && (val.front() == ' ' || val.front() == '\t')) {
                val.remove_prefix(1);
            }
            while (!val.empty() && (val.back() == ' ' || val.back() == '\t')) {
                val.remove_suffix(1);
            }
            if (val.empty()) {
                if (error_out) {
                    *error_out = "http: empty Content-Length";
                }
                return false;
            }
            size_t parsed = 0;
            for (char c : val) {
                if (c < '0' || c > '9') {
                    if (error_out) {
                        *error_out = "http: invalid Content-Length";
                    }
                    return false;
                }
                size_t d = static_cast<size_t>(c - '0');
                if (parsed > (kCaptureMaxMessageBytes - d) / 10) {
                    if (error_out) {
                        *error_out = "http: Content-Length exceeds limit";
                    }
                    return false;
                }
                parsed = parsed * 10 + d;
            }
            has_len = true;
            content_len = parsed;
        }
    }

    if (!has_len) {
        if (error_out) {
            *error_out = "http: no Content-Length";
        }
        return false;
    }

    body_out->resize(content_len);
    if (content_len > 0) {
        if (!stream.readExact(reinterpret_cast<uint8_t*>(&(*body_out)[0]),
                              content_len,
                              nullptr,
                              nullptr,
                              &eof,
                              &woken,
                              nullptr,
                              error_out)) {
            if (woken || (attempt && attempt->isCancelled())) {
                if (cancelled_out) {
                    *cancelled_out = true;
                }
            } else if (eof && error_out) {
                *error_out = "http: unexpected eof in body";
            }
            return false;
        }
    }
    return true;
}

class WsConnection {
public:
    WsConnection(ScopedFd fd, int wake_fd)
        : fd_(std::move(fd)), stream_(fd_.get(), wake_fd) {}

    void configureSessionWake(int read_wake_fd, WakeHandler read_wake_handler) {
        stream_.configureSessionWake(read_wake_fd, std::move(read_wake_handler));
    }
    int fd() const { return fd_.get(); }

    void shutdownSocket() {
        std::lock_guard<std::mutex> lock(close_mutex_);
        int raw = fd_.get();
        if (raw >= 0) {
            ::shutdown(raw, SHUT_RDWR);
        }
    }

    void closeSocket() {
        std::lock_guard<std::mutex> lock(close_mutex_);
        fd_.reset();
    }

    bool handshake(std::string_view ws_path, bool* woken_out, std::string* error_out) {
        if (woken_out) {
            *woken_out = false;
        }
        uint8_t key_bytes[16];
        if (!readUrandomBytes(key_bytes, sizeof(key_bytes), error_out)) {
            return false;
        }
        const std::string key = base64Encode(key_bytes, sizeof(key_bytes));

        std::string req;
        req.reserve(ws_path.size() + 160);
        req.append("GET ");
        req.append(ws_path);
        req.append(" HTTP/1.1\r\n");
        req.append("Host: localhost\r\n");
        req.append("Upgrade: websocket\r\n");
        req.append("Connection: Upgrade\r\n");
        req.append("Sec-WebSocket-Key: ");
        req.append(key);
        req.append("\r\n");
        req.append("Sec-WebSocket-Version: 13\r\n\r\n");

        if (!stream_.writeAll(req.data(), req.size(), woken_out, error_out)) {
            return false;
        }

        std::string status_line;
        bool eof = false;
        if (!stream_.readLineCrlf(&status_line, &eof, woken_out, error_out)) {
            if (eof && error_out && error_out->empty()) {
                *error_out = "ws-handshake: server closed before status line";
            }
            return false;
        }
        if (!asciiCaseInsensitiveStartsWith(status_line, "HTTP/1.1 101") &&
            !asciiCaseInsensitiveStartsWith(status_line, "HTTP/1.0 101")) {
            if (error_out) {
                *error_out = "ws-handshake: unexpected status: " + status_line;
            }
            return false;
        }
        for (;;) {
            std::string hdr;
            if (!stream_.readLineCrlf(&hdr, &eof, woken_out, error_out)) {
                if (eof && error_out && error_out->empty()) {
                    *error_out = "ws-handshake: server closed in headers";
                }
                return false;
            }
            if (hdr.empty()) {
                break;
            }
        }
        return true;
    }

    bool sendText(std::string_view text, bool* woken_out, std::string* error_out) {
        return writeFrame(true, 0x1, reinterpret_cast<const uint8_t*>(text.data()), text.size(),
                          woken_out, error_out);
    }

    bool readMessage(std::vector<uint8_t>* out,
                     bool* has_deadline,
                     TimePoint* deadline,
                     bool* closed_out,
                     bool* woken_out,
                     bool* timeout_out,
                     std::string* error_out) {
        if (closed_out) {
            *closed_out = false;
        }
        if (woken_out) {
            *woken_out = false;
        }
        if (timeout_out) {
            *timeout_out = false;
        }

        std::vector<uint8_t> assembled;
        bool expecting_cont = false;

        for (;;) {
            uint8_t hdr[2];
            bool eof = false;
            if (!stream_.readExact(hdr, 2, has_deadline, deadline, &eof, woken_out, timeout_out, error_out)) {
                if (eof && closed_out) {
                    *closed_out = true;
                }
                return false;
            }

            const bool fin = (hdr[0] & 0x80U) != 0;
            const uint8_t opcode = hdr[0] & 0x0FU;
            const bool masked = (hdr[1] & 0x80U) != 0;
            if (masked) {
                if (error_out) {
                    *error_out = "ws-read: server frame is masked";
                }
                return false;
            }

            uint64_t len = hdr[1] & 0x7FU;
            if (len == 126) {
                uint8_t ext[2];
                if (!stream_.readExact(ext, 2, has_deadline, deadline, &eof, woken_out, timeout_out, error_out)) {
                    if (eof && closed_out) {
                        *closed_out = true;
                    }
                    return false;
                }
                len = (static_cast<uint64_t>(ext[0]) << 8) | ext[1];
            } else if (len == 127) {
                uint8_t ext[8];
                if (!stream_.readExact(ext, 8, has_deadline, deadline, &eof, woken_out, timeout_out, error_out)) {
                    if (eof && closed_out) {
                        *closed_out = true;
                    }
                    return false;
                }
                len = 0;
                for (int i = 0; i < 8; ++i) {
                    len = (len << 8) | ext[i];
                }
                if ((len & (1ULL << 63)) != 0) {
                    if (error_out) {
                        *error_out = "ws-read: invalid 64-bit length";
                    }
                    return false;
                }
            }

            if (len > kCaptureMaxMessageBytes) {
                if (error_out) {
                    *error_out = "ws-read: frame length exceeds 16 MiB cap";
                }
                return false;
            }

            std::vector<uint8_t> payload(static_cast<size_t>(len));
            if (len > 0) {
                if (!stream_.readExact(payload.data(),
                                       static_cast<size_t>(len),
                                       has_deadline,
                                       deadline,
                                       &eof,
                                       woken_out,
                                       timeout_out,
                                       error_out)) {
                    if (eof && closed_out) {
                        *closed_out = true;
                    }
                    return false;
                }
            }

            if (opcode == 0x9) {
                // RFC 6455 Ping -> reply Pong without disrupting fragmented assembly.
                bool pong_woken = false;
                std::string pong_err;
                (void)writeFrame(true, 0xA, payload.data(), payload.size(), &pong_woken, &pong_err);
                continue;
            }
            if (opcode == 0xA) {
                continue;
            }
            if (opcode == 0x8) {
                if (closed_out) {
                    *closed_out = true;
                }
                return false;
            }
            if (opcode == 0x1) {
                if (expecting_cont) {
                    if (error_out) {
                        *error_out = "ws-read: new data frame during fragmentation";
                    }
                    return false;
                }
                if (fin) {
                    *out = std::move(payload);
                    return true;
                }
                expecting_cont = true;
                assembled = std::move(payload);
                continue;
            }
            if (opcode == 0x0) {
                if (!expecting_cont) {
                    if (error_out) {
                        *error_out = "ws-read: continuation without start";
                    }
                    return false;
                }
                if (assembled.size() + payload.size() > kCaptureMaxMessageBytes) {
                    if (error_out) {
                        *error_out = "ws-read: assembled message exceeds 16 MiB cap";
                    }
                    return false;
                }
                assembled.insert(assembled.end(), payload.begin(), payload.end());
                if (fin) {
                    *out = std::move(assembled);
                    return true;
                }
                continue;
            }
            if (error_out) {
                *error_out = "ws-read: unsupported opcode " + std::to_string(opcode);
            }
            return false;
        }
    }

private:
    bool writeFrame(bool fin,
                    uint8_t opcode,
                    const uint8_t* payload,
                    size_t len,
                    bool* woken_out,
                    std::string* error_out) {
        uint8_t mask[4] = {0, 0, 0, 0};
        if (!readUrandomBytes(mask, sizeof(mask), error_out)) {
            return false;
        }

        std::vector<uint8_t> frame;
        frame.reserve(14 + len);
        frame.push_back(static_cast<uint8_t>((fin ? 0x80U : 0x00U) | (opcode & 0x0FU)));
        if (len < 126) {
            frame.push_back(static_cast<uint8_t>(0x80U | len));
        } else if (len < 65536) {
            frame.push_back(0x80U | 126U);
            frame.push_back(static_cast<uint8_t>((len >> 8) & 0xFFU));
            frame.push_back(static_cast<uint8_t>(len & 0xFFU));
        } else {
            frame.push_back(0x80U | 127U);
            uint64_t ulen = static_cast<uint64_t>(len);
            for (int i = 7; i >= 0; --i) {
                frame.push_back(static_cast<uint8_t>((ulen >> (i * 8)) & 0xFFU));
            }
        }
        frame.insert(frame.end(), mask, mask + 4);
        for (size_t i = 0; i < len; ++i) {
            frame.push_back(static_cast<uint8_t>(payload[i] ^ mask[i & 3U]));
        }

        std::lock_guard<std::mutex> lock(send_mutex_);
        return stream_.writeAll(frame.data(), frame.size(), woken_out, error_out);
    }

    ScopedFd fd_;
    SocketStream stream_;
    std::mutex send_mutex_;
    std::mutex close_mutex_;
};

}  // namespace

// ── CaptureManager::TraceSession ─────────────────────────────────────────────

struct CaptureManager::TraceSession {
    TraceSession(std::string path,
                 std::string target_id,
                 std::unique_ptr<WsConnection> ws_conn,
                 std::unique_ptr<BufferedFileWriter> file_writer,
                 int init_next_id,
                 size_t init_bytes_written)
        : target_path(std::move(path)),
          tracked_target_id(std::move(target_id)),
          ws(std::move(ws_conn)),
          writer(std::move(file_writer)),
          next_id(init_next_id),
          header_written(true),
          bytes_written(init_bytes_written) {
        int fds[2] = {-1, -1};
        if (::pipe(fds) == 0) {
            setFdCloexecAndNonblock(fds[0]);
            setFdCloexecAndNonblock(fds[1]);
            wake_rd = fds[0];
            wake_wr = fds[1];
        }
    }

    ~TraceSession() {
        if (wake_rd >= 0) {
            ::close(wake_rd);
        }
        if (wake_wr >= 0) {
            ::close(wake_wr);
        }
    }

    void notifyWake() {
        if (wake_wr >= 0) {
            const uint8_t b = 1;
            ssize_t ignored = ::write(wake_wr, &b, 1);
            (void)ignored;
        }
    }

    void drainWakePipe() {
        if (wake_rd < 0) {
            return;
        }
        uint8_t buf[64];
        while (::read(wake_rd, buf, sizeof(buf)) > 0) {
        }
    }

    void requestAbort() {
        abort_requested = true;
        if (ws) {
            ws->shutdownSocket();
        }
        notifyWake();
    }

    const std::string target_path;
    const std::string tracked_target_id;
    std::unique_ptr<WsConnection> ws;
    std::unique_ptr<BufferedFileWriter> writer;
    int wake_rd = -1;
    int wake_wr = -1;

    // Guarded by CaptureManager::trace_mutex_:
    int next_id = 3;
    int end_id = 0;
    bool finalizing = false;
    bool finalize_started = false;
    bool finalize_done = false;
    bool reader_exited = false;
    bool unexpected = false;
    bool owner_is_reader = false;
    std::atomic<bool> abort_requested{false};
    bool has_deadline = false;
    TimePoint deadline;
    bool tracing_complete = false;
    bool io_error_or_eof = false;
    std::string protocol_error;
    std::string finalized_path;
    std::condition_variable cv;

    // Owned by readerLoop until reader_exited == true, then by session finalizer:
    bool header_written = false;
    bool sealed = false;
    bool disk_write_failed = false;
    size_t event_count = 0;
    size_t bytes_written = 0;
};

// ── CaptureManager ───────────────────────────────────────────────────────────

CaptureManager::CaptureManager() = default;

CaptureManager::~CaptureManager() {
    std::shared_ptr<PendingStart> pending;
    std::shared_ptr<TraceSession> session;
    std::vector<std::thread> to_join;
    {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        destroying_ = true;
        on_unexpected_finalize_ = nullptr;
        pending = std::move(pending_start_);
        session = active_session_;
        if (session) {
            session->requestAbort();
        }
        if (reader_thread_.joinable() && reader_thread_.get_id() != std::this_thread::get_id()) {
            to_join.push_back(std::move(reader_thread_));
        }
        for (auto& t : retired_threads_) {
            if (t.joinable() && t.get_id() != std::this_thread::get_id()) {
                to_join.push_back(std::move(t));
            }
        }
        retired_threads_.clear();
    }
    if (pending) {
        pending->cancel();
    }
    joinThreads(to_join);
}

void CaptureManager::collectJoinableThreadsLocked(std::vector<std::thread>* to_join) {
    const auto self_id = std::this_thread::get_id();
    if (reader_thread_.joinable()) {
        if (reader_thread_.get_id() != self_id) {
            to_join->push_back(std::move(reader_thread_));
        } else {
            retired_threads_.push_back(std::move(reader_thread_));
        }
    }
    std::vector<std::thread> keep;
    for (auto& t : retired_threads_) {
        if (!t.joinable()) {
            continue;
        }
        if (t.get_id() != self_id) {
            to_join->push_back(std::move(t));
        } else {
            keep.push_back(std::move(t));
        }
    }
    retired_threads_ = std::move(keep);
}

void CaptureManager::joinThreads(std::vector<std::thread>& threads) {
    for (auto& t : threads) {
        if (t.joinable()) {
            t.join();
        }
    }
    threads.clear();
}

bool CaptureManager::tryBeginHeapCapture() {
    bool expected = false;
    return heap_in_flight_.compare_exchange_strong(expected, true);
}

void CaptureManager::endHeapCapture() {
    heap_in_flight_.store(false);
}

bool CaptureManager::captureHeapSnapshot(const SocketSpec& spec,
                                         std::string_view allowed_origin,
                                         const std::string& target_path,
                                         std::string* error_out) {
    std::unique_lock<std::mutex> op_lock(heap_op_mutex_, std::try_to_lock);
    if (!op_lock.owns_lock()) {
        if (error_out) {
            *error_out = "cdp-capture: heap snapshot already in progress";
        }
        return false;
    }

    heap_in_flight_.store(true);
    struct HeapFlightGuard {
        std::atomic<bool>& flag;
        ~HeapFlightGuard() { flag.store(false); }
    } flight_guard{heap_in_flight_};

    if (error_out) {
        error_out->clear();
    }

    std::string list_body;
    if (!fetchHttpBody(spec, "/json/list", nullptr, &list_body, nullptr, error_out)) {
        return false;
    }

    PageTarget target;
    if (!selectPageTarget(list_body, allowed_origin, &target)) {
        if (error_out) {
            *error_out = "cdp-capture: no matching devtools page target";
        }
        return false;
    }
    if (target.ws_path.empty()) {
        if (error_out) {
            *error_out = "cdp-capture: page target has no websocket path";
        }
        return false;
    }

    ScopedFd fd;
    if (!connectUnixSocket(spec, nullptr, &fd, nullptr, nullptr, error_out)) {
        return false;
    }
    WsConnection ws(std::move(fd), -1);
    if (!ws.handshake(target.ws_path, nullptr, error_out)) {
        return false;
    }

    BufferedFileWriter writer;
    if (!writer.open(target_path, error_out)) {
        return false;
    }

    auto cleanupFailure = [&]() {
        writer.close();
        ::unlink(target_path.c_str());
    };

    if (!ws.sendText("{\"id\":1,\"method\":\"HeapProfiler.enable\"}", nullptr, error_out) ||
        !ws.sendText(
            "{\"id\":2,\"method\":\"HeapProfiler.takeHeapSnapshot\","
            "\"params\":{\"reportProgress\":true,\"captureNumericValue\":true}}",
            nullptr,
            error_out)) {
        cleanupFailure();
        return false;
    }

    size_t written = 0;
    for (;;) {
        std::vector<uint8_t> raw;
        bool closed = false;
        std::string read_err;
        if (!ws.readMessage(&raw, nullptr, nullptr, &closed, nullptr, nullptr, &read_err)) {
            if (error_out) {
                *error_out = !read_err.empty() ? read_err : "cdp-capture: websocket closed during heap snapshot";
            }
            cleanupFailure();
            return false;
        }

        JsonValue msg;
        std::string parse_err;
        if (!JsonParser::parse(std::string_view(reinterpret_cast<const char*>(raw.data()), raw.size()),
                               &msg,
                               &parse_err)) {
            if (error_out) {
                *error_out = "cdp-capture: " + parse_err;
            }
            cleanupFailure();
            return false;
        }

        const JsonValue* err_obj = msg.find("error");
        if (err_obj && err_obj->type == JsonValue::Type::kObject) {
            std::string detail = err_obj->optString("message", "heap snapshot failed");
            if (error_out) {
                *error_out = "cdp-capture: " + detail;
            }
            cleanupFailure();
            return false;
        }

        int64_t msg_id = -1;
        if (msg.optInt("id", &msg_id) && msg_id == 2) {
            break;
        }

        if (msg.optString("method") != "HeapProfiler.addHeapSnapshotChunk") {
            continue;
        }
        const JsonValue* params = msg.find("params");
        if (!params || params->type != JsonValue::Type::kObject) {
            continue;
        }
        const JsonValue* chunk = params->find("chunk");
        if (!chunk || chunk->type != JsonValue::Type::kString) {
            continue;
        }
        if (!writer.writeStr(chunk->str_val, error_out)) {
            cleanupFailure();
            return false;
        }
        written += chunk->str_val.size();
    }

    if (written == 0) {
        if (error_out) {
            *error_out = "cdp-capture: heap snapshot returned no data";
        }
        cleanupFailure();
        return false;
    }

    if (!writer.close(error_out)) {
        ::unlink(target_path.c_str());
        return false;
    }
    return true;
}

std::shared_ptr<CaptureManager::PendingStart> CaptureManager::claimTraceStart() {
    std::lock_guard<std::mutex> lock(trace_mutex_);
    if (destroying_ || pending_start_ || active_session_) {
        return nullptr;
    }
    auto attempt = std::make_shared<PendingStart>();
    pending_start_ = attempt;
    return attempt;
}

void CaptureManager::cancelPendingTraceStart(const std::shared_ptr<PendingStart>& attempt) {
    std::shared_ptr<PendingStart> to_cancel;
    {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        if (!pending_start_ || active_session_) {
            return;
        }
        if (attempt && pending_start_ != attempt) {
            return;
        }
        to_cancel = std::move(pending_start_);
    }
    if (to_cancel) {
        to_cancel->cancel();
    }
}

bool CaptureManager::runTraceStart(const std::shared_ptr<PendingStart>& attempt,
                                   const SocketSpec& spec,
                                   std::string_view allowed_origin,
                                   const std::string& target_path,
                                   bool* cancelled_out,
                                   std::string* error_out) {
    if (cancelled_out) {
        *cancelled_out = false;
    }
    if (error_out) {
        error_out->clear();
    }
    if (!attempt) {
        if (error_out) {
            *error_out = "cdp-capture: invalid trace start attempt";
        }
        return false;
    }

    auto retireCancelled = [&]() {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        if (pending_start_ == attempt) {
            pending_start_.reset();
        }
        if (cancelled_out) {
            *cancelled_out = true;
        }
        if (error_out) {
            error_out->clear();
        }
    };

    auto retireError = [&](const std::string& msg) {
        if (attempt->isCancelled()) {
            retireCancelled();
            return true;
        }
        {
            std::lock_guard<std::mutex> lock(trace_mutex_);
            if (pending_start_ == attempt) {
                pending_start_.reset();
            }
        }
        if (error_out) {
            *error_out = msg;
        }
        return false;
    };

    if (attempt->isCancelled()) {
        retireCancelled();
        return true;
    }

    std::string list_body;
    bool op_cancelled = false;
    std::string err;
    if (!fetchHttpBody(spec, "/json/list", attempt.get(), &list_body, &op_cancelled, &err)) {
        if (op_cancelled) {
            retireCancelled();
            return true;
        }
        return retireError(err);
    }

    PageTarget page_target;
    if (!selectPageTarget(list_body, allowed_origin, &page_target)) {
        return retireError("cdp-capture: no matching devtools page target");
    }
    if (page_target.ws_path.empty()) {
        return retireError("cdp-capture: page target has no websocket path");
    }

    std::string browser_ws_path;
    {
        std::string version_body;
        bool ver_cancelled = false;
        std::string ver_err;
        if (fetchHttpBody(spec, "/json/version", attempt.get(), &version_body, &ver_cancelled, &ver_err)) {
            browser_ws_path = selectBrowserWsPath(version_body);
        } else if (ver_cancelled || attempt->isCancelled()) {
            retireCancelled();
            return true;
        }
    }

    if (attempt->isCancelled()) {
        retireCancelled();
        return true;
    }

    if (!ensureParentDirExists(target_path, &err)) {
        return retireError(err);
    }
    pruneOldTraces(target_path, kRetainedTraceLimit > 0 ? kRetainedTraceLimit - 1 : 0);

    if (attempt->isCancelled()) {
        retireCancelled();
        return true;
    }

    auto writer = std::make_unique<BufferedFileWriter>();
    if (!writer->open(target_path, &err)) {
        return retireError(err);
    }
    bool created_file = true;

    auto deleteCreatedFile = [&]() {
        if (created_file) {
            writer->close();
            ::unlink(target_path.c_str());
            created_file = false;
        }
    };

    auto openEndpoint = [&](const std::string& ws_path,
                            bool discover_targets,
                            std::unique_ptr<WsConnection>* out_ws,
                            int* next_id_out,
                            bool* ep_cancelled,
                            std::string* ep_err) -> bool {
        *ep_cancelled = false;
        if (attempt->isCancelled()) {
            *ep_cancelled = true;
            return false;
        }
        // Declare ws before fd and fd_binding so reverse-order destruction clears
        // active_fd_ in AttemptFdBinding before ~WsConnection closes the socket fd.
        std::unique_ptr<WsConnection> ws;
        ScopedFd fd;
        AttemptFdBinding fd_binding;
        if (!connectUnixSocket(spec, attempt.get(), &fd, &fd_binding, ep_cancelled, ep_err)) {
            return false;
        }

        ws = std::make_unique<WsConnection>(std::move(fd), attempt->wakeReadFd());
        bool woken = false;
        if (!ws->handshake(ws_path, &woken, ep_err)) {
            if (woken || attempt->isCancelled()) {
                *ep_cancelled = true;
            }
            return false;
        }

        int next_id = 1;
        if (discover_targets) {
            std::string disc = "{\"id\":" + std::to_string(next_id++) +
                               ",\"method\":\"Target.setDiscoverTargets\",\"params\":{\"discover\":true}}";
            if (!ws->sendText(disc, &woken, ep_err)) {
                if (woken || attempt->isCancelled()) {
                    *ep_cancelled = true;
                }
                return false;
            }
        }

        const int start_id = next_id++;
        std::string start_cmd = "{\"id\":" + std::to_string(start_id) +
                                ",\"method\":\"Tracing.start\",\"params\":{\"categories\":\"" +
                                std::string(kTraceCategories) +
                                "\",\"transferMode\":\"ReportEvents\"}}";
        if (!ws->sendText(start_cmd, &woken, ep_err)) {
            if (woken || attempt->isCancelled()) {
                *ep_cancelled = true;
            }
            return false;
        }

        for (;;) {
            std::vector<uint8_t> raw;
            bool closed = false;
            bool ack_woken = false;
            if (!ws->readMessage(&raw, nullptr, nullptr, &closed, &ack_woken, nullptr, ep_err)) {
                if (ack_woken || attempt->isCancelled()) {
                    *ep_cancelled = true;
                } else if (closed && ep_err && ep_err->empty()) {
                    *ep_err = "cdp-trace: connection closed before Tracing.start ack";
                }
                return false;
            }

            JsonValue msg;
            std::string parse_err;
            if (!JsonParser::parse(std::string_view(reinterpret_cast<const char*>(raw.data()), raw.size()),
                                   &msg,
                                   &parse_err)) {
                if (ep_err) {
                    *ep_err = "cdp-trace: " + parse_err;
                }
                return false;
            }
            int64_t id = -1;
            if (!msg.optInt("id", &id) || id != start_id) {
                continue;
            }
            const JsonValue* rpc_err = msg.find("error");
            if (rpc_err && rpc_err->type == JsonValue::Type::kObject) {
                if (ep_err) {
                    *ep_err = "cdp-trace: Tracing.start failed: " +
                              rpc_err->optString("message", "unknown error");
                }
                return false;
            }
            break;
        }

        // Clear the attempt's socket tracking ONLY when ready to hand off, and still
        // check attempt->isCancelled() under trace_mutex_ before publishing active_session_.
        fd_binding.release();
        *out_ws = std::move(ws);
        *next_id_out = next_id;
        return true;
    };

    std::unique_ptr<WsConnection> active_ws;
    int next_id = 1;

    if (!browser_ws_path.empty()) {
        bool br_cancelled = false;
        std::string br_err;
        if (!openEndpoint(browser_ws_path, true, &active_ws, &next_id, &br_cancelled, &br_err)) {
            if (br_cancelled || attempt->isCancelled()) {
                deleteCreatedFile();
                retireCancelled();
                return true;
            }
            active_ws.reset();
        }
    }

    if (!active_ws) {
        bool pg_cancelled = false;
        if (!openEndpoint(page_target.ws_path, false, &active_ws, &next_id, &pg_cancelled, &err)) {
            deleteCreatedFile();
            if (pg_cancelled || attempt->isCancelled()) {
                retireCancelled();
                return true;
            }
            return retireError(err);
        }
    }

    if (!writer->writeStr(kTraceHeader, &err) || !writer->flush(&err)) {
        deleteCreatedFile();
        return retireError(err);
    }

    std::vector<std::thread> to_join;
    {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        if (destroying_ || attempt->isCancelled() || pending_start_ != attempt) {
            if (pending_start_ == attempt) {
                pending_start_.reset();
            }
            // Unlock before file cleanup.
        } else {
            collectJoinableThreadsLocked(&to_join);
            const size_t init_bytes = writer->bytesWritten();
            auto session = std::make_shared<TraceSession>(
                target_path,
                page_target.id,
                std::move(active_ws),
                std::move(writer),
                next_id,
                init_bytes);
            TraceSession* raw_session = session.get();
            session->ws->configureSessionWake(
                session->wake_rd,
                [this, raw_session](bool* has_dl, TimePoint* dl) -> bool {
                    std::lock_guard<std::mutex> wake_lock(trace_mutex_);
                    raw_session->drainWakePipe();
                    if (raw_session->abort_requested || raw_session->tracing_complete || destroying_) {
                        return true;
                    }
                    *has_dl = raw_session->has_deadline;
                    *dl = raw_session->deadline;
                    return false;
                });
            pending_start_.reset();
            active_session_ = session;
            reader_thread_ = std::thread(&CaptureManager::readerLoop, this, session);
            // Session ownership successfully published.
            active_ws = nullptr;
            writer = nullptr;
        }
    }

    // Join any previously retired reader threads outside trace_mutex_.
    joinThreads(to_join);

    if (writer) {
        // Not published -> cancelled or destroying during publication race.
        active_ws.reset();
        deleteCreatedFile();
        if (cancelled_out) {
            *cancelled_out = attempt->isCancelled();
        }
        if (attempt->isCancelled()) {
            return true;
        }
        if (error_out) {
            *error_out = "cdp-capture: trace start aborted";
        }
        return false;
    }

    return true;
}

bool CaptureManager::startTrace(const SocketSpec& spec,
                                std::string_view allowed_origin,
                                const std::string& target_path,
                                bool* cancelled_out,
                                std::string* error_out) {
    auto attempt = claimTraceStart();
    if (!attempt) {
        if (cancelled_out) {
            *cancelled_out = false;
        }
        if (error_out) {
            *error_out = "cdp-capture: a trace is already recording";
        }
        return false;
    }
    return runTraceStart(attempt, spec, allowed_origin, target_path, cancelled_out, error_out);
}

std::string CaptureManager::sealAndCleanupSession(const std::shared_ptr<TraceSession>& session,
                                                  bool keep_when_empty,
                                                  std::string* error_out) {
    std::string write_err;
    if (session->writer && session->header_written && !session->sealed && !session->disk_write_failed) {
        if (session->writer->writeStr(kTraceFooter, &write_err) &&
            session->writer->flush(&write_err)) {
            session->sealed = true;
            session->bytes_written = session->writer->bytesWritten();
        } else {
            session->bytes_written = session->writer->bytesWritten();
        }
    }
    if (session->writer) {
        std::string close_err;
        if (!session->writer->close(&close_err) && write_err.empty()) {
            write_err = std::move(close_err);
        }
    }
    if (session->ws) {
        session->ws->closeSocket();
    }

    if (!write_err.empty() && error_out && error_out->empty()) {
        *error_out = write_err;
    }

    const bool has_events = session->event_count > 0;
    const bool keep = session->sealed && !session->disk_write_failed && (keep_when_empty || has_events);
    if (!keep) {
        ::unlink(session->target_path.c_str());
        return "";
    }
    return session->target_path;
}

bool CaptureManager::stopTrace(std::string* saved_path_out, std::string* error_out) {
    if (saved_path_out) {
        saved_path_out->clear();
    }
    if (error_out) {
        error_out->clear();
    }

    std::shared_ptr<PendingStart> pending;
    std::shared_ptr<TraceSession> session;
    int end_cmd_id = 0;

    {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        if (pending_start_) {
            pending = std::move(pending_start_);
        } else if (!active_session_ || active_session_->finalize_started) {
            if (error_out) {
                *error_out = "cdp-capture: no trace is recording";
            }
            return false;
        } else {
            session = active_session_;
            session->finalize_started = true;
            session->finalizing = true;
            session->unexpected = false;
            session->owner_is_reader = false;
            end_cmd_id = session->next_id++;
            session->end_id = end_cmd_id;
        }
    }

    if (pending) {
        pending->cancel();
        if (saved_path_out) {
            saved_path_out->clear();
        }
        return true;
    }

    std::string send_err;
    bool woken = false;
    const std::string end_cmd =
        "{\"id\":" + std::to_string(end_cmd_id) + ",\"method\":\"Tracing.end\"}";
    if (!session->ws->sendText(end_cmd, &woken, &send_err)) {
        {
            std::lock_guard<std::mutex> lock(trace_mutex_);
            if (session->protocol_error.empty()) {
                session->protocol_error = !send_err.empty() ? send_err : "cdp-trace: failed to send Tracing.end";
            }
        }
        session->requestAbort();
    }

    std::string proto_err;
    {
        std::unique_lock<std::mutex> lock(trace_mutex_);
        session->cv.wait(lock, [&]() { return session->reader_exited; });
        proto_err = session->protocol_error;
        if (proto_err.empty() && !session->tracing_complete && session->io_error_or_eof) {
            proto_err = "cdp-trace: connection closed before Tracing.tracingComplete";
        }
    }

    std::string seal_err;
    const bool keep_empty = proto_err.empty();
    std::string saved = sealAndCleanupSession(session, keep_empty, &seal_err);

    if (saved.empty()) {
        std::string final_err = !proto_err.empty() ? proto_err : seal_err;
        if (final_err.empty()) {
            final_err = "cdp-trace: failed to seal trace";
        }
        {
            std::lock_guard<std::mutex> lock(trace_mutex_);
            session->finalized_path.clear();
            session->finalize_done = true;
            if (active_session_ == session) {
                active_session_.reset();
            }
            session->cv.notify_all();
        }
        if (error_out) {
            *error_out = final_err;
        }
        return false;
    }

    {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        session->finalized_path = saved;
        session->finalize_done = true;
        if (active_session_ == session) {
            active_session_.reset();
        }
        session->cv.notify_all();
    }

    if (saved_path_out) {
        *saved_path_out = std::move(saved);
    }
    return true;
}

std::string CaptureManager::finalizeTrace() {
    std::shared_ptr<PendingStart> pending;
    std::shared_ptr<TraceSession> session;
    int end_cmd_id = 0;

    {
        std::unique_lock<std::mutex> lock(trace_mutex_);
        if (pending_start_) {
            pending = std::move(pending_start_);
        } else if (!active_session_) {
            return "";
        } else {
            session = active_session_;
            if (session->finalize_started) {
                session->cv.wait(lock, [&]() { return session->finalize_done; });
                return session->finalized_path;
            }
            session->finalize_started = true;
            session->finalizing = true;
            session->unexpected = false;
            session->owner_is_reader = false;
            session->has_deadline = true;
            session->deadline = SteadyClock::now() + std::chrono::milliseconds(kFinalizeWaitTimeoutMs);
            end_cmd_id = session->next_id++;
            session->end_id = end_cmd_id;
            session->notifyWake();
        }
    }

    if (pending) {
        pending->cancel();
        return "";
    }

    // Best-effort Tracing.end; socket may already be closed.
    {
        bool woken = false;
        std::string ignore_err;
        const std::string end_cmd =
            "{\"id\":" + std::to_string(end_cmd_id) + ",\"method\":\"Tracing.end\"}";
        (void)session->ws->sendText(end_cmd, &woken, &ignore_err);
    }

    bool need_abort = false;
    {
        std::unique_lock<std::mutex> lock(trace_mutex_);
        if (!session->reader_exited) {
            session->cv.wait_until(lock, session->deadline, [&]() { return session->reader_exited; });
        }
        need_abort = !session->reader_exited;
    }

    if (need_abort) {
        session->requestAbort();
        std::unique_lock<std::mutex> lock(trace_mutex_);
        session->cv.wait(lock, [&]() { return session->reader_exited; });
    }

    std::string saved = sealAndCleanupSession(session, /*keep_when_empty=*/false, nullptr);

    {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        session->finalized_path = saved;
        session->finalize_done = true;
        if (active_session_ == session) {
            active_session_.reset();
        }
        session->cv.notify_all();
    }
    return saved;
}

bool CaptureManager::isTraceRecording() const {
    std::lock_guard<std::mutex> lock(trace_mutex_);
    if (pending_start_) {
        return true;
    }
    if (active_session_ && !active_session_->finalizing) {
        return true;
    }
    return false;
}

void CaptureManager::setOnUnexpectedFinalize(std::function<void(const std::string& saved_path)> cb) {
    std::lock_guard<std::mutex> lock(trace_mutex_);
    on_unexpected_finalize_ = std::move(cb);
}

void CaptureManager::readerLoop(const std::shared_ptr<TraceSession>& session) {
    for (;;) {
        bool use_deadline = false;
        TimePoint deadline;
        {
            std::lock_guard<std::mutex> lock(trace_mutex_);
            if (session->abort_requested || session->tracing_complete || destroying_) {
                break;
            }
            if (session->has_deadline) {
                if (SteadyClock::now() >= session->deadline) {
                    break;
                }
                use_deadline = true;
                deadline = session->deadline;
            }
            session->drainWakePipe();
        }

        std::vector<uint8_t> raw;
        bool closed = false;
        bool woken = false;
        bool timed_out = false;
        std::string read_err;

        if (!session->ws->readMessage(&raw,
                                      &use_deadline,
                                      &deadline,
                                      &closed,
                                      &woken,
                                      &timed_out,
                                      &read_err)) {
            if (woken) {
                continue;
            }
            if (timed_out) {
                std::lock_guard<std::mutex> lock(trace_mutex_);
                if (session->has_deadline && SteadyClock::now() >= session->deadline) {
                    break;
                }
                continue;
            }
            std::lock_guard<std::mutex> lock(trace_mutex_);
            session->io_error_or_eof = true;
            if (!read_err.empty() && session->protocol_error.empty()) {
                session->protocol_error = read_err;
            }
            break;
        }

        DataCollectedSlice slice;
        if (extractDataCollectedEventsSlice(raw.data(), raw.size(), &slice)) {
            if (slice.event_count > 0 && session->header_written && !session->sealed) {
                std::string write_err;
                if (session->event_count > 0) {
                    if (!session->writer->writeStr(",", &write_err)) {
                        session->disk_write_failed = true;
                        std::lock_guard<std::mutex> lock(trace_mutex_);
                        session->protocol_error = write_err;
                        break;
                    }
                }
                if (!session->writer->write(raw.data() + slice.start_offset, slice.length, &write_err)) {
                    session->disk_write_failed = true;
                    std::lock_guard<std::mutex> lock(trace_mutex_);
                    session->protocol_error = write_err;
                    break;
                }
                session->event_count += slice.event_count;
                session->bytes_written = session->writer->bytesWritten();
            }
            continue;
        }

        JsonValue msg;
        std::string parse_err;
        if (!JsonParser::parse(std::string_view(reinterpret_cast<const char*>(raw.data()), raw.size()),
                               &msg,
                               &parse_err)) {
            std::lock_guard<std::mutex> lock(trace_mutex_);
            session->protocol_error = "cdp-trace: " + parse_err;
            break;
        }

        int end_id_snapshot = 0;
        {
            std::lock_guard<std::mutex> lock(trace_mutex_);
            end_id_snapshot = session->end_id;
        }

        int64_t msg_id = -1;
        if (end_id_snapshot > 0 && msg.optInt("id", &msg_id) && msg_id == end_id_snapshot) {
            const JsonValue* rpc_err = msg.find("error");
            if (rpc_err && rpc_err->type == JsonValue::Type::kObject) {
                std::lock_guard<std::mutex> lock(trace_mutex_);
                session->protocol_error =
                    "cdp-trace: Tracing.end failed: " + rpc_err->optString("message", "unknown error");
                session->tracing_complete = true;
                break;
            }
        }

        const std::string method = msg.optString("method");
        if (method == "Tracing.tracingComplete") {
            std::lock_guard<std::mutex> lock(trace_mutex_);
            session->tracing_complete = true;
            break;
        }
        if (method == "Target.targetCrashed" || method == "Target.targetDestroyed") {
            std::string target_id;
            const JsonValue* params = msg.find("params");
            if (params && params->type == JsonValue::Type::kObject) {
                target_id = params->optString("targetId");
            }
            if (session->tracked_target_id.empty() || target_id == session->tracked_target_id) {
                int cmd_id = 0;
                bool send_end = false;
                {
                    std::lock_guard<std::mutex> lock(trace_mutex_);
                    if (!session->finalize_started) {
                        session->finalize_started = true;
                        session->finalizing = true;
                        session->unexpected = true;
                        session->owner_is_reader = true;
                        session->has_deadline = true;
                        session->deadline =
                            SteadyClock::now() + std::chrono::milliseconds(kFinalizeWaitTimeoutMs);
                        cmd_id = session->next_id++;
                        session->end_id = cmd_id;
                        send_end = true;
                    }
                }
                if (send_end) {
                    bool send_woken = false;
                    std::string send_err;
                    const std::string end_cmd =
                        "{\"id\":" + std::to_string(cmd_id) + ",\"method\":\"Tracing.end\"}";
                    if (!session->ws->sendText(end_cmd, &send_woken, &send_err)) {
                        std::lock_guard<std::mutex> lock(trace_mutex_);
                        session->io_error_or_eof = true;
                        break;
                    }
                }
            }
        }
    }

    bool caller_owns_finalize = false;
    bool invoke_cb = false;
    {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        session->reader_exited = true;
        if (session->finalize_started && !session->owner_is_reader) {
            caller_owns_finalize = true;
            session->cv.notify_all();
        } else {
            if (!session->finalize_started) {
                session->finalize_started = true;
                session->finalizing = true;
                session->unexpected = true;
                session->owner_is_reader = true;
            }
            invoke_cb = session->unexpected && !destroying_;
        }
    }

    if (caller_owns_finalize) {
        return;
    }

    std::string saved = sealAndCleanupSession(session, /*keep_when_empty=*/false, nullptr);

    std::function<void(const std::string&)> cb;
    {
        std::lock_guard<std::mutex> lock(trace_mutex_);
        session->finalized_path = saved;
        session->finalize_done = true;
        if (active_session_ == session) {
            active_session_.reset();
        }
        if (invoke_cb && !destroying_) {
            cb = on_unexpected_finalize_;
        }
        session->cv.notify_all();
    }

    if (cb) {
        cb(saved);
    }
}

}  // namespace luker::cdp

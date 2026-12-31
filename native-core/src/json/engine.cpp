#include "jsonl_engine.hpp"
#include "luker_native/platform_fs.hpp"
#include "luker_native/core_metadata.hpp"

#include "simdjson.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cstring>
#include <sstream>
#include <thread>
#include <unordered_set>

#if defined(_WIN32)
#include <fstream>
#else
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace luker::native {

bool json_engine_available() noexcept {
    return true;
}

}  // namespace luker::native

namespace luker::native::json {

const char* jsonl_error_code_name(JsonlErrorCode code) noexcept {
    switch (code) {
        case JsonlErrorCode::Ok:
            return "OK";
        case JsonlErrorCode::IoError:
            return "LUKER_JSONL_IO_ERROR";
        case JsonlErrorCode::NotFound:
            return "LUKER_JSONL_ENOENT";
        case JsonlErrorCode::NotRegularFile:
            return "LUKER_JSONL_NOT_REGULAR_FILE";
        case JsonlErrorCode::EmptyFile:
            return "LUKER_JSONL_EMPTY";
        case JsonlErrorCode::HeaderNotObject:
            return "LUKER_JSONL_HEADER_TYPE";
        case JsonlErrorCode::ParseError:
            return "LUKER_JSONL_PARSE_ERROR";
        case JsonlErrorCode::InvalidArgument:
            return "LUKER_JSONL_INVALID_ARG";
    }
    return "LUKER_JSONL_UNKNOWN";
}

namespace {

struct LineSpan {
    size_t offset = 0;
    size_t length = 0;
    size_t line_number = 0;  // 1-based physical line number
};

inline bool is_ascii_whitespace(char c) noexcept {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\v' || c == '\f';
}

inline char ascii_tolower(char c) noexcept {
    return (c >= 'A' && c <= 'Z') ? static_cast<char>(c + ('a' - 'A')) : c;
}

inline bool is_pure_ascii(std::string_view s) noexcept {
    for (unsigned char c : s) {
        if (c >= 0x80u) return false;
    }
    return true;
}

// Appends a UTF-8 encoded Unicode scalar value.
inline void append_utf8(std::string& out, uint32_t cp) {
    if (cp < 0x80u) {
        out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800u) {
        out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp < 0x10000u) {
        out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else {
        out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
}

// Decodes one UTF-8 codepoint starting at s[*pos], advancing *pos.
inline uint32_t decode_utf8_next(std::string_view s, size_t* pos) noexcept {
    const size_t i = *pos;
    const unsigned char b0 = static_cast<unsigned char>(s[i]);
    if (b0 < 0x80u) {
        *pos = i + 1;
        return b0;
    }
    if ((b0 & 0xE0u) == 0xC0u && i + 1 < s.size()) {
        const unsigned char b1 = static_cast<unsigned char>(s[i + 1]);
        if ((b1 & 0xC0u) == 0x80u) {
            *pos = i + 2;
            return ((b0 & 0x1Fu) << 6) | (b1 & 0x3Fu);
        }
    } else if ((b0 & 0xF0u) == 0xE0u && i + 2 < s.size()) {
        const unsigned char b1 = static_cast<unsigned char>(s[i + 1]);
        const unsigned char b2 = static_cast<unsigned char>(s[i + 2]);
        if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u) {
            *pos = i + 3;
            return ((b0 & 0x0Fu) << 12) | ((b1 & 0x3Fu) << 6) | (b2 & 0x3Fu);
        }
    } else if ((b0 & 0xF8u) == 0xF0u && i + 3 < s.size()) {
        const unsigned char b1 = static_cast<unsigned char>(s[i + 1]);
        const unsigned char b2 = static_cast<unsigned char>(s[i + 2]);
        const unsigned char b3 = static_cast<unsigned char>(s[i + 3]);
        if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u && (b3 & 0xC0u) == 0x80u) {
            *pos = i + 4;
            return ((b0 & 0x07u) << 18) | ((b1 & 0x3Fu) << 12) | ((b2 & 0x3Fu) << 6) | (b3 & 0x3Fu);
        }
    }
    *pos = i + 1;
    return b0;
}

// Unicode simple case folding across ASCII, Latin-1, Latin Extended-A/B,
// Latin Extended Additional (Vietnamese), Greek (unifying final sigma ς/Σ -> σ)
// and Greek Extended, Cyrillic, Armenian, Georgian, and Fullwidth Latin.
void unicode_casefold_utf8(std::string_view input, std::string* out) {
    out->clear();
    out->reserve(input.size());
    size_t pos = 0;
    while (pos < input.size()) {
        const unsigned char lead = static_cast<unsigned char>(input[pos]);
        if (lead < 0x80u) {
            out->push_back(ascii_tolower(static_cast<char>(lead)));
            ++pos;
            continue;
        }
        const uint32_t cp = decode_utf8_next(input, &pos);
        // Turkish dotted capital I (U+0130 -> 'i' + U+0307) matching JS toLowerCase()
        if (cp == 0x0130u) {
            out->push_back('i');
            append_utf8(*out, 0x0307u);
            continue;
        }
        uint32_t lower = cp;
        if (cp == 0x00B5u) {
            lower = 0x03BCu;
        } else if ((cp >= 0x00C0u && cp <= 0x00D6u) || (cp >= 0x00D8u && cp <= 0x00DEu)) {
            lower = cp + 0x20u;
        } else if (cp >= 0x0100u && cp <= 0x012Eu && (cp % 2u == 0u)) {
            lower = cp + 1u;
        } else if (cp >= 0x0132u && cp <= 0x0136u && (cp % 2u == 0u)) {
            lower = cp + 1u;
        } else if (cp >= 0x0139u && cp <= 0x0147u && (cp % 2u == 1u)) {
            lower = cp + 1u;
        } else if (cp >= 0x014Au && cp <= 0x0176u && (cp % 2u == 0u)) {
            lower = cp + 1u;
        } else if (cp == 0x0178u) {
            lower = 0x00FFu;
        } else if (cp >= 0x0179u && cp <= 0x017Du && (cp % 2u == 1u)) {
            lower = cp + 1u;
        } else if (cp == 0x017Fu) {
            lower = 's';
        } else if ((cp >= 0x01CDu && cp <= 0x01DBu && (cp % 2u == 1u))
                   || (cp >= 0x01DEu && cp <= 0x01EEu && (cp % 2u == 0u))
                   || (cp >= 0x01F8u && cp <= 0x021Eu && (cp % 2u == 0u))
                   || (cp >= 0x0222u && cp <= 0x0232u && (cp % 2u == 0u))) {
            lower = cp + 1u;
        } else if (cp == 0x01C4u || cp == 0x01C5u) {
            lower = 0x01C6u;
        } else if (cp == 0x01C7u || cp == 0x01C8u) {
            lower = 0x01C9u;
        } else if (cp == 0x01CAu || cp == 0x01CBu) {
            lower = 0x01CCu;
        } else if (cp == 0x01F1u || cp == 0x01F2u) {
            lower = 0x01F3u;
        } else if (cp == 0x01F4u) {
            lower = 0x01F5u;
        } else if (cp == 0x03C2u) {
            // Unify Greek final sigma with normal lowercase sigma so word-final
            // uppercase/lowercase queries always match regardless of word boundary.
            lower = 0x03C3u;
        } else if (cp >= 0x0391u && cp <= 0x03ABu && cp != 0x03A2u) {
            lower = cp + 0x20u;
        } else if (cp == 0x0386u) {
            lower = 0x03ACu;
        } else if (cp >= 0x0388u && cp <= 0x038Au) {
            lower = cp + 0x25u;
        } else if (cp == 0x038Cu) {
            lower = 0x03CCu;
        } else if (cp >= 0x038Eu && cp <= 0x038Fu) {
            lower = cp + 0x3Fu;
        } else if (cp >= 0x0400u && cp <= 0x040Fu) {
            lower = cp + 0x50u;
        } else if (cp >= 0x0410u && cp <= 0x042Fu) {
            lower = cp + 0x20u;
        } else if (cp >= 0x0460u && cp <= 0x0480u && (cp % 2u == 0u)) {
            lower = cp + 1u;
        } else if (cp >= 0x048Au && cp <= 0x04BEu && (cp % 2u == 0u)) {
            lower = cp + 1u;
        } else if (cp == 0x04C0u) {
            lower = 0x04CFu;
        } else if (cp >= 0x04C1u && cp <= 0x04CDu && (cp % 2u == 1u)) {
            lower = cp + 1u;
        } else if (cp >= 0x04D0u && cp <= 0x052Eu && (cp % 2u == 0u)) {
            lower = cp + 1u;
        } else if (cp >= 0x0531u && cp <= 0x0556u) {
            lower = cp + 0x30u;
        } else if (cp >= 0x10A0u && cp <= 0x10C5u) {
            lower = cp + 0x1C60u;
        } else if ((cp >= 0x1C90u && cp <= 0x1CBAu) || (cp >= 0x1CBDu && cp <= 0x1CBFu)) {
            lower = cp - 0x0BC0u;
        } else if ((cp >= 0x1E00u && cp <= 0x1E94u && (cp % 2u == 0u))
                   || (cp >= 0x1EA0u && cp <= 0x1EFEu && (cp % 2u == 0u))) {
            lower = cp + 1u;
        } else if (cp == 0x1E9Eu) {
            lower = 0x00DFu;
        } else if ((cp >= 0x1F08u && cp <= 0x1F0Fu)
                   || (cp >= 0x1F18u && cp <= 0x1F1Du)
                   || (cp >= 0x1F28u && cp <= 0x1F2Fu)
                   || (cp >= 0x1F38u && cp <= 0x1F3Fu)
                   || (cp >= 0x1F48u && cp <= 0x1F4Du)
                   || (cp == 0x1F59u || cp == 0x1F5Bu || cp == 0x1F5Du || cp == 0x1F5Fu)
                   || (cp >= 0x1F68u && cp <= 0x1F6Fu)
                   || (cp >= 0x1F88u && cp <= 0x1F8Fu)
                   || (cp >= 0x1F98u && cp <= 0x1F9Fu)
                   || (cp >= 0x1FA8u && cp <= 0x1FAFu)
                   || (cp == 0x1FB8u || cp == 0x1FB9u)
                   || (cp == 0x1FD8u || cp == 0x1FD9u)
                   || (cp == 0x1FE8u || cp == 0x1FE9u)) {
            lower = cp - 8u;
        } else if (cp == 0x1FBAu || cp == 0x1FBBu) {
            lower = cp - 0x4Au;
        } else if (cp >= 0x1FC8u && cp <= 0x1FCBu) {
            lower = cp - 0x56u;
        } else if (cp == 0x1FDAu || cp == 0x1FDBu) {
            lower = cp - 0x64u;
        } else if (cp == 0x1FEAu || cp == 0x1FEBu) {
            lower = cp - 0x70u;
        } else if (cp == 0x1FECu) {
            lower = 0x1FE5u;
        } else if (cp == 0x1FF8u || cp == 0x1FF9u) {
            lower = cp - 0x80u;
        } else if (cp == 0x1FFAu || cp == 0x1FFBu) {
            lower = cp - 0x7Eu;
        } else if (cp == 0x1FBCu || cp == 0x1FCCu || cp == 0x1FFCu) {
            lower = cp - 9u;
        } else if (cp == 0x2126u) {
            lower = 0x03C9u;
        } else if (cp == 0x212Au) {
            lower = 'k';
        } else if (cp == 0x212Bu) {
            lower = 0x00E5u;
        } else if (cp >= 0xFF21u && cp <= 0xFF3Au) {
            lower = cp + 0x20u;
        } else if (cp >= 0x10400u && cp <= 0x10427u) {
            lower = cp + 0x28u;
        }
        append_utf8(*out, lower);
    }
}

bool contains_case_insensitive_ascii(std::string_view haystack, std::string_view lowered_ascii_needle) noexcept {
    if (lowered_ascii_needle.empty()) return true;
    if (haystack.size() < lowered_ascii_needle.size()) return false;
    const size_t nlen = lowered_ascii_needle.size();
    const char first = lowered_ascii_needle[0];
    const size_t limit = haystack.size() - nlen;
    for (size_t i = 0; i <= limit; ++i) {
        if (ascii_tolower(haystack[i]) != first) continue;
        size_t j = 1;
        while (j < nlen && ascii_tolower(haystack[i + j]) == lowered_ascii_needle[j]) {
            ++j;
        }
        if (j == nlen) return true;
    }
    return false;
}

bool contains_lowered_needle(
    std::string_view haystack,
    std::string_view lowered_needle,
    bool needle_is_ascii,
    std::string* scratch_lower,
    bool* haystack_lowered) {
    if (lowered_needle.empty()) return true;
    if (needle_is_ascii && is_pure_ascii(haystack)) {
        return contains_case_insensitive_ascii(haystack, lowered_needle);
    }
    if (!(*haystack_lowered)) {
        unicode_casefold_utf8(haystack, scratch_lower);
        *haystack_lowered = true;
    }
    return scratch_lower->find(lowered_needle) != std::string::npos;
}

std::string_view trim_ascii_ws(std::string_view s) noexcept {
    size_t start = 0;
    while (start < s.size() && is_ascii_whitespace(s[start])) ++start;
    size_t end = s.size();
    while (end > start && is_ascii_whitespace(s[end - 1])) --end;
    return s.substr(start, end - start);
}

// Iterates JSONL lines, normalizing optional trailing CR (CRLF) and stripping
// a leading UTF-8 BOM (EF BB BF) from each line. Empty lines (after CR strip)
// are skipped; whitespace-only lines are skipped only when requested.
template <typename Callback>
bool iterate_jsonl_lines(
    const char* data,
    size_t len,
    bool skip_whitespace_lines,
    Callback&& cb) {
    size_t pos = 0;
    size_t line_no = 0;
    while (pos < len) {
        ++line_no;
        const char* nl = static_cast<const char*>(std::memchr(data + pos, '\n', len - pos));
        const size_t raw_end = nl ? static_cast<size_t>(nl - data) : len;
        size_t start = pos;
        size_t end = raw_end;
        pos = nl ? (raw_end + 1) : len;

        // Normalize CRLF by removing a single trailing CR.
        if (end > start && data[end - 1] == '\r') {
            --end;
        }
        if (end == start) {
            continue;
        }
        // Strip leading UTF-8 BOM if present on the line.
        if (end - start >= 3 &&
            static_cast<unsigned char>(data[start]) == 0xEFu &&
            static_cast<unsigned char>(data[start + 1]) == 0xBBu &&
            static_cast<unsigned char>(data[start + 2]) == 0xBFu) {
            start += 3;
            if (end == start) {
                continue;
            }
        }
        if (skip_whitespace_lines) {
            bool all_ws = true;
            for (size_t i = start; i < end; ++i) {
                if (!is_ascii_whitespace(data[i])) {
                    all_ws = false;
                    break;
                }
            }
            if (all_ws) {
                continue;
            }
        }

        if (!cb(LineSpan{start, end - start, line_no})) {
            return false;
        }
    }
    return true;
}

inline simdjson::simdjson_result<simdjson::dom::element> parse_line_in_place(
    simdjson::dom::parser& parser,
    const char* base,
    size_t allocated_capacity,
    const LineSpan& span) noexcept {
    const size_t remaining_capacity = allocated_capacity > span.offset
        ? (allocated_capacity - span.offset)
        : 0;
    const bool realloc_needed = remaining_capacity < (span.length + simdjson::SIMDJSON_PADDING);
    return parser.parse(base + span.offset, span.length, realloc_needed);
}

void set_parse_error(
    JsonlError* err,
    const std::string& location,
    size_t line_no,
    simdjson::error_code code) {
    if (!err) return;
    err->code = JsonlErrorCode::ParseError;
    err->errno_value = 0;
    err->line = line_no;
    std::ostringstream oss;
    oss << "Invalid JSON at " << location << " line " << line_no << ": " << simdjson::error_message(code);
    err->message = oss.str();
}

void set_empty_error(JsonlError* err, const std::string& location) {
    if (!err) return;
    err->code = JsonlErrorCode::EmptyFile;
    err->errno_value = 0;
    err->line = 0;
    err->message = "Unreadable JSONL document at " + location + ": empty file";
}

void set_header_type_error(JsonlError* err, const std::string& location, size_t line_no) {
    if (!err) return;
    err->code = JsonlErrorCode::HeaderNotObject;
    err->errno_value = 0;
    err->line = line_no;
    std::ostringstream oss;
    oss << "Unreadable JSONL header at " << location << " line " << line_no << ": expected an object";
    err->message = oss.str();
}

struct PaddedFileBuffer {
    std::string storage;
    size_t byte_size = 0;
};

bool read_regular_file_padded(
    const std::string& file_path,
    PaddedFileBuffer* out,
    JsonlError* err) {
    out->storage.clear();
    out->byte_size = 0;

#if defined(_WIN32)
    bool not_found = false;
    bool not_regular = false;
    int read_errno = 0;
    if (!platform::read_regular_file_win32_padded(
            file_path,
            &out->storage,
            &out->byte_size,
            simdjson::SIMDJSON_PADDING,
            &not_found,
            &not_regular,
            &read_errno)) {
        if (err) {
            if (not_found) {
                err->code = JsonlErrorCode::NotFound;
                err->message = "Cannot open JSONL file at " + file_path + ": " + std::strerror(read_errno);
            } else if (not_regular) {
                err->code = JsonlErrorCode::NotRegularFile;
                err->message = "Unsafe JSONL entry at " + file_path + ": expected a regular file";
            } else {
                err->code = JsonlErrorCode::IoError;
                err->message = "Cannot read JSONL file at " + file_path + ": " + std::strerror(read_errno);
            }
            err->errno_value = read_errno;
        }
        return false;
    }
    return true;
#else
    int flags = O_RDONLY;
#ifdef O_NOFOLLOW
    flags |= O_NOFOLLOW;
#endif
    int fd = -1;
    do {
        fd = ::open(file_path.c_str(), flags);
    } while (fd < 0 && errno == EINTR);

    if (fd < 0) {
        const int e = errno;
        if (err) {
            if (e == ENOENT) {
                err->code = JsonlErrorCode::NotFound;
            } else if (e == ELOOP) {
                err->code = JsonlErrorCode::NotRegularFile;
            } else {
                err->code = JsonlErrorCode::IoError;
            }
            err->errno_value = e;
            err->message = "Cannot open JSONL file at " + file_path + ": " + std::strerror(e);
        }
        return false;
    }

    struct stat st {};
    if (::fstat(fd, &st) != 0) {
        const int e = errno;
        ::close(fd);
        if (err) {
            err->code = JsonlErrorCode::IoError;
            err->errno_value = e;
            err->message = "Cannot stat JSONL file at " + file_path + ": " + std::strerror(e);
        }
        return false;
    }

    if (!S_ISREG(st.st_mode)) {
        ::close(fd);
        if (err) {
            err->code = JsonlErrorCode::NotRegularFile;
            err->errno_value = EINVAL;
            err->message = "Unsafe JSONL entry at " + file_path + ": expected a regular file";
        }
        return false;
    }

    const size_t initial_size = st.st_size > 0 ? static_cast<size_t>(st.st_size) : 0;
    out->storage.resize(initial_size + simdjson::SIMDJSON_PADDING);
    size_t total_read = 0;

    while (true) {
        if (total_read == out->storage.size() - simdjson::SIMDJSON_PADDING) {
            // File grew since fstat or size was 0 on a special fs; double buffer.
            const size_t extra = std::max<size_t>(65536, total_read);
            out->storage.resize(total_read + extra + simdjson::SIMDJSON_PADDING);
        }
        const size_t avail = (out->storage.size() - simdjson::SIMDJSON_PADDING) - total_read;
        const ssize_t n = ::read(fd, out->storage.data() + total_read, avail);
        if (n > 0) {
            total_read += static_cast<size_t>(n);
        } else if (n == 0) {
            break;
        } else if (errno == EINTR) {
            continue;
        } else {
            const int e = errno;
            ::close(fd);
            if (err) {
                err->code = JsonlErrorCode::IoError;
                err->errno_value = e;
                err->message = "Cannot read JSONL file at " + file_path + ": " + std::strerror(e);
            }
            return false;
        }
    }

    ::close(fd);
    out->byte_size = total_read;
    out->storage.resize(total_read + simdjson::SIMDJSON_PADDING);
    std::memset(out->storage.data() + total_read, 0, simdjson::SIMDJSON_PADDING);
    return true;
#endif
}

// Extracts a string view directly from simdjson's tape without copying when
// the field is a JSON string, falling back to `fallback_buf` only for non-string
// primitives (numbers/booleans).
bool extract_field_view(
    simdjson::dom::element elem,
    const char* key,
    std::string_view* out_view,
    std::string* fallback_buf) {
    *out_view = std::string_view{};
    if (elem.type() != simdjson::dom::element_type::OBJECT) {
        return false;
    }
    simdjson::dom::element field;
    if (elem[key].get(field) != simdjson::SUCCESS) {
        return false;
    }
    switch (field.type()) {
        case simdjson::dom::element_type::STRING:
            return field.get_string().get(*out_view) == simdjson::SUCCESS;
        case simdjson::dom::element_type::NULL_VALUE:
            return false;
        case simdjson::dom::element_type::INT64: {
            int64_t v = 0;
            if (field.get_int64().get(v) == simdjson::SUCCESS) {
                *fallback_buf = std::to_string(v);
                *out_view = *fallback_buf;
                return true;
            }
            return false;
        }
        case simdjson::dom::element_type::UINT64: {
            uint64_t v = 0;
            if (field.get_uint64().get(v) == simdjson::SUCCESS) {
                *fallback_buf = std::to_string(v);
                *out_view = *fallback_buf;
                return true;
            }
            return false;
        }
        case simdjson::dom::element_type::DOUBLE: {
            double v = 0;
            if (field.get_double().get(v) == simdjson::SUCCESS) {
                std::ostringstream oss;
                oss << v;
                *fallback_buf = oss.str();
                *out_view = *fallback_buf;
                return true;
            }
            return false;
        }
        default:
            return false;
    }
}

bool extract_field_as_string(simdjson::dom::element elem, const char* key, std::string* out) {
    out->clear();
    std::string_view sv;
    std::string tmp;
    if (!extract_field_view(elem, key, &sv, &tmp)) {
        return false;
    }
    out->assign(sv.data(), sv.size());
    return true;
}

bool inspect_jsonl_impl(
    const char* data,
    size_t len,
    size_t allocated_capacity,
    const std::string& location,
    JsonlInspectResult* out,
    JsonlError* err) {
    *out = JsonlInspectResult{};
    out->byte_size = len;

    simdjson::dom::parser parser;
    bool has_header = false;
    LineSpan header_span{};
    LineSpan last_msg_span{};
    size_t msg_count = 0;
    size_t body_bytes = 0;
    bool ok = true;

    iterate_jsonl_lines(data, len, /*skip_whitespace_lines=*/false, [&](const LineSpan& span) {
        simdjson::dom::element elem;
        const auto parse_err = parse_line_in_place(parser, data, allocated_capacity, span).get(elem);
        if (parse_err != simdjson::SUCCESS) {
            set_parse_error(err, location, span.line_number, parse_err);
            ok = false;
            return false;
        }
        if (!has_header) {
            if (elem.type() != simdjson::dom::element_type::OBJECT) {
                set_header_type_error(err, location, span.line_number);
                ok = false;
                return false;
            }
            has_header = true;
            header_span = span;
        } else {
            last_msg_span = span;
            ++msg_count;
            body_bytes += span.length;
        }
        return true;
    });

    if (!ok) {
        return false;
    }
    if (!has_header) {
        set_empty_error(err, location);
        return false;
    }

    out->header_json.assign(data + header_span.offset, header_span.length);
    out->first_line_bytes = header_span.length;
    out->message_count = msg_count;
    out->body_bytes = body_bytes;
    out->serialized_bytes = header_span.length + (msg_count > 0 ? (body_bytes + msg_count) : 0);
    if (msg_count > 0) {
        out->has_last_message = true;
        out->last_message_json.assign(data + last_msg_span.offset, last_msg_span.length);
    }
    return true;
}

bool read_jsonl_range_impl(
    const char* data,
    size_t len,
    size_t allocated_capacity,
    const std::string& location,
    int64_t from_seq,
    bool has_count,
    int64_t count,
    std::vector<std::string>* out,
    JsonlError* err) {
    out->clear();
    simdjson::dom::parser parser;
    bool has_header = false;
    std::vector<LineSpan> message_spans;
    bool ok = true;

    iterate_jsonl_lines(data, len, /*skip_whitespace_lines=*/false, [&](const LineSpan& span) {
        simdjson::dom::element elem;
        const auto parse_err = parse_line_in_place(parser, data, allocated_capacity, span).get(elem);
        if (parse_err != simdjson::SUCCESS) {
            set_parse_error(err, location, span.line_number, parse_err);
            ok = false;
            return false;
        }
        if (!has_header) {
            if (elem.type() != simdjson::dom::element_type::OBJECT) {
                set_header_type_error(err, location, span.line_number);
                ok = false;
                return false;
            }
            has_header = true;
        } else {
            message_spans.push_back(span);
        }
        return true;
    });

    if (!ok) {
        return false;
    }
    if (!has_header) {
        set_empty_error(err, location);
        return false;
    }

    const size_t total = message_spans.size();
    if (total == 0) {
        return true;
    }

    size_t start = 0;
    if (from_seq < 0) {
        const int64_t resolved = static_cast<int64_t>(total) + from_seq;
        start = resolved > 0 ? static_cast<size_t>(resolved) : 0;
    } else if (static_cast<uint64_t>(from_seq) >= total) {
        return true;
    } else {
        start = static_cast<size_t>(from_seq);
    }

    size_t end = total;
    if (has_count) {
        if (count <= 0) {
            return true;
        }
        const size_t max_len = static_cast<size_t>(count);
        if (end - start > max_len) {
            end = start + max_len;
        }
    }

    out->reserve(end - start);
    for (size_t i = start; i < end; ++i) {
        const LineSpan& sp = message_spans[i];
        out->emplace_back(data + sp.offset, sp.length);
    }
    return true;
}

bool read_jsonl_by_seq_impl(
    const char* data,
    size_t len,
    size_t allocated_capacity,
    const std::string& location,
    const std::vector<size_t>& seqs,
    std::vector<JsonlSeqMessage>* out,
    JsonlError* err) {
    out->clear();
    simdjson::dom::parser parser;
    bool has_header = false;
    std::unordered_set<size_t> wanted(seqs.begin(), seqs.end());
    std::vector<std::pair<size_t, LineSpan>> captured;
    captured.reserve(wanted.size());
    size_t seq = 0;
    bool ok = true;

    iterate_jsonl_lines(data, len, /*skip_whitespace_lines=*/false, [&](const LineSpan& span) {
        simdjson::dom::element elem;
        const auto parse_err = parse_line_in_place(parser, data, allocated_capacity, span).get(elem);
        if (parse_err != simdjson::SUCCESS) {
            set_parse_error(err, location, span.line_number, parse_err);
            ok = false;
            return false;
        }
        if (!has_header) {
            if (elem.type() != simdjson::dom::element_type::OBJECT) {
                set_header_type_error(err, location, span.line_number);
                ok = false;
                return false;
            }
            has_header = true;
        } else {
            if (wanted.find(seq) != wanted.end()) {
                captured.emplace_back(seq, span);
            }
            ++seq;
        }
        return true;
    });

    if (!ok) {
        return false;
    }
    if (!has_header) {
        set_empty_error(err, location);
        return false;
    }

    out->reserve(captured.size());
    for (const auto& [msg_seq, sp] : captured) {
        out->push_back(JsonlSeqMessage{msg_seq, std::string(data + sp.offset, sp.length)});
    }
    return true;
}

bool search_jsonl_impl(
    simdjson::dom::parser& parser,
    const char* data,
    size_t len,
    size_t allocated_capacity,
    const std::string& file_path,
    std::string_view query,
    const JsonlSearchOptions& options,
    JsonlSearchResult* out,
    JsonlError* err) {
    *out = JsonlSearchResult{};
    out->file_path = file_path;
    out->byte_size = len;

    // Prepare lowered needle(s) once before scanning lines.
    struct LoweredNeedle {
        std::string text;
        bool is_ascii = true;
    };
    std::vector<LoweredNeedle> fragments;
    LoweredNeedle single_needle;

    if (options.match_all_fragments) {
        if (!options.fragments.empty()) {
            fragments.reserve(options.fragments.size());
            for (const auto& raw_frag : options.fragments) {
                std::string lowered;
                unicode_casefold_utf8(raw_frag, &lowered);
                if (!lowered.empty()) {
                    const bool ascii = is_pure_ascii(lowered);
                    fragments.push_back(LoweredNeedle{std::move(lowered), ascii});
                }
            }
        } else {
            size_t i = 0;
            while (i < query.size()) {
                while (i < query.size() && is_ascii_whitespace(query[i])) ++i;
                const size_t start = i;
                while (i < query.size() && !is_ascii_whitespace(query[i])) ++i;
                if (i > start) {
                    std::string lowered;
                    unicode_casefold_utf8(query.substr(start, i - start), &lowered);
                    if (!lowered.empty()) {
                        const bool ascii = is_pure_ascii(lowered);
                        fragments.push_back(LoweredNeedle{std::move(lowered), ascii});
                    }
                }
            }
        }
        if (fragments.empty()) {
            out->all_fragments_matched = true;
        }
    } else {
        unicode_casefold_utf8(query, &single_needle.text);
        single_needle.is_ascii = is_pure_ascii(single_needle.text);
        if (single_needle.text.empty()) {
            out->all_fragments_matched = true;
        }
    }

    std::vector<size_t> missing_fragments;
    if (options.match_all_fragments && !fragments.empty()) {
        missing_fragments.resize(fragments.size());
        for (size_t i = 0; i < fragments.size(); ++i) {
            missing_fragments[i] = i;
        }
    }

    bool has_header = false;
    size_t first_line_bytes = 0;
    size_t body_bytes = 0;
    size_t msg_count = 0;
    LineSpan last_msg_span{};
    bool ok = true;

    std::string scratch_fallback;
    std::string scratch_lower;
    std::string name;
    std::string send_date;

    const std::string& location = file_path.empty() ? std::string("<buffer>") : file_path;

    iterate_jsonl_lines(data, len, /*skip_whitespace_lines=*/false, [&](const LineSpan& span) {
        simdjson::dom::element elem;
        const auto parse_err = parse_line_in_place(parser, data, allocated_capacity, span).get(elem);
        if (parse_err != simdjson::SUCCESS) {
            set_parse_error(err, location, span.line_number, parse_err);
            ok = false;
            return false;
        }
        if (!has_header) {
            if (elem.type() != simdjson::dom::element_type::OBJECT) {
                set_header_type_error(err, location, span.line_number);
                ok = false;
                return false;
            }
            has_header = true;
            first_line_bytes = span.length;
            return true;
        }

        const size_t seq = msg_count++;
        body_bytes += span.length;
        last_msg_span = span;

        if (options.match_all_fragments) {
            if (!missing_fragments.empty()) {
                std::string_view mes_view;
                extract_field_view(elem, "mes", &mes_view, &scratch_fallback);
                bool lowered_ready = false;
                size_t write_idx = 0;
                for (size_t idx = 0; idx < missing_fragments.size(); ++idx) {
                    const size_t frag_id = missing_fragments[idx];
                    const auto& frag = fragments[frag_id];
                    if (!contains_lowered_needle(mes_view, frag.text, frag.is_ascii, &scratch_lower, &lowered_ready)) {
                        missing_fragments[write_idx++] = frag_id;
                    }
                }
                missing_fragments.resize(write_idx);

                if (missing_fragments.empty()) {
                    out->all_fragments_matched = true;
                    out->completing_seq = static_cast<int64_t>(seq);
                    out->completing_message.assign(mes_view.data(), mes_view.size());
                }
            }
            return true;
        }

        if (single_needle.text.empty()) {
            return true;
        }

        std::string_view mes_view;
        extract_field_view(elem, "mes", &mes_view, &scratch_fallback);
        bool lowered_ready = false;
        if (contains_lowered_needle(mes_view, single_needle.text, single_needle.is_ascii, &scratch_lower, &lowered_ready)) {
            extract_field_as_string(elem, "name", &name);
            extract_field_as_string(elem, "send_date", &send_date);
            std::string mes_owned(mes_view.data(), mes_view.size());
            out->matches.push_back(JsonlSearchMatch{
                seq,
                mes_owned,
                name,
                send_date,
                "mes",
                -1,
            });
            out->all_fragments_matched = true;
            if (out->completing_seq < 0) {
                out->completing_seq = static_cast<int64_t>(seq);
                out->completing_message = std::move(mes_owned);
            }
            return true;
        }

        if (options.include_name) {
            std::string_view name_view;
            std::string name_fallback;
            extract_field_view(elem, "name", &name_view, &name_fallback);
            bool name_lowered = false;
            if (contains_lowered_needle(name_view, single_needle.text, single_needle.is_ascii, &scratch_lower, &name_lowered)) {
                extract_field_as_string(elem, "send_date", &send_date);
                std::string name_owned(name_view.data(), name_view.size());
                out->matches.push_back(JsonlSearchMatch{
                    seq,
                    std::string(mes_view.data(), mes_view.size()),
                    name_owned,
                    send_date,
                    "name",
                    -1,
                });
                out->all_fragments_matched = true;
                if (out->completing_seq < 0) {
                    out->completing_seq = static_cast<int64_t>(seq);
                    out->completing_message = std::move(name_owned);
                }
                return true;
            }
        }

        if (options.include_swipes && elem.type() == simdjson::dom::element_type::OBJECT) {
            simdjson::dom::array swipes;
            if (elem["swipes"].get_array().get(swipes) == simdjson::SUCCESS) {
                int64_t swipe_idx = 0;
                for (simdjson::dom::element swipe_el : swipes) {
                    std::string_view swipe_sv;
                    if (swipe_el.get_string().get(swipe_sv) == simdjson::SUCCESS) {
                        bool swipe_lowered = false;
                        if (contains_lowered_needle(swipe_sv, single_needle.text, single_needle.is_ascii, &scratch_lower, &swipe_lowered)) {
                            extract_field_as_string(elem, "name", &name);
                            extract_field_as_string(elem, "send_date", &send_date);
                            std::string swipe_owned(swipe_sv.data(), swipe_sv.size());
                            out->matches.push_back(JsonlSearchMatch{
                                seq,
                                swipe_owned,
                                name,
                                send_date,
                                "swipe",
                                swipe_idx,
                            });
                            out->all_fragments_matched = true;
                            if (out->completing_seq < 0) {
                                out->completing_seq = static_cast<int64_t>(seq);
                                out->completing_message = std::move(swipe_owned);
                            }
                            break;
                        }
                    }
                    ++swipe_idx;
                }
            }
        }
        return true;
    });

    if (!ok) {
        return false;
    }
    if (!has_header) {
        set_empty_error(err, location);
        return false;
    }

    out->message_count = msg_count;
    out->serialized_bytes = first_line_bytes + (msg_count > 0 ? (body_bytes + msg_count) : 0);
    out->has_last_message = msg_count > 0;
    if (msg_count > 0) {
        // Parse the final message span once to extract last_message metadata
        // without copying mes/send_date on every intermediate line.
        simdjson::dom::element last_el;
        if (parse_line_in_place(parser, data, allocated_capacity, last_msg_span).get(last_el) == simdjson::SUCCESS) {
            extract_field_as_string(last_el, "mes", &out->last_message_mes);
            extract_field_as_string(last_el, "send_date", &out->last_message_send_date);
            if (last_el.type() == simdjson::dom::element_type::OBJECT) {
                simdjson::dom::element sd_el;
                if (last_el["send_date"].get(sd_el) == simdjson::SUCCESS) {
                    if (sd_el.type() == simdjson::dom::element_type::INT64) {
                        int64_t v = 0;
                        if (sd_el.get_int64().get(v) == simdjson::SUCCESS) {
                            out->last_message_send_date_is_number = true;
                            out->last_message_send_date_number = static_cast<double>(v);
                        }
                    } else if (sd_el.type() == simdjson::dom::element_type::UINT64) {
                        uint64_t v = 0;
                        if (sd_el.get_uint64().get(v) == simdjson::SUCCESS) {
                            out->last_message_send_date_is_number = true;
                            out->last_message_send_date_number = static_cast<double>(v);
                        }
                    } else if (sd_el.type() == simdjson::dom::element_type::DOUBLE) {
                        double v = 0;
                        if (sd_el.get_double().get(v) == simdjson::SUCCESS) {
                            out->last_message_send_date_is_number = true;
                            out->last_message_send_date_number = v;
                        }
                    }
                }
            }
        }
    }
    return true;
}

}  // namespace

bool inspect_jsonl_buffer(
    const char* data,
    size_t len,
    JsonlInspectResult* out,
    JsonlError* err) {
    return inspect_jsonl_impl(data, len, len, "<buffer>", out, err);
}

bool inspect_jsonl_file(
    const std::string& file_path,
    JsonlInspectResult* out,
    JsonlError* err) {
    PaddedFileBuffer buf;
    if (!read_regular_file_padded(file_path, &buf, err)) {
        return false;
    }
    return inspect_jsonl_impl(buf.storage.data(), buf.byte_size, buf.storage.size(), file_path, out, err);
}

bool read_jsonl_range_buffer(
    const char* data,
    size_t len,
    int64_t from_seq,
    bool has_count,
    int64_t count,
    std::vector<std::string>* out,
    JsonlError* err) {
    return read_jsonl_range_impl(data, len, len, "<buffer>", from_seq, has_count, count, out, err);
}

bool read_jsonl_range_file(
    const std::string& file_path,
    int64_t from_seq,
    bool has_count,
    int64_t count,
    std::vector<std::string>* out,
    JsonlError* err) {
    PaddedFileBuffer buf;
    if (!read_regular_file_padded(file_path, &buf, err)) {
        return false;
    }
    return read_jsonl_range_impl(buf.storage.data(), buf.byte_size, buf.storage.size(), file_path, from_seq, has_count, count, out, err);
}

bool read_jsonl_by_seq_buffer(
    const char* data,
    size_t len,
    const std::vector<size_t>& seqs,
    std::vector<JsonlSeqMessage>* out,
    JsonlError* err) {
    return read_jsonl_by_seq_impl(data, len, len, "<buffer>", seqs, out, err);
}

bool read_jsonl_by_seq_file(
    const std::string& file_path,
    const std::vector<size_t>& seqs,
    std::vector<JsonlSeqMessage>* out,
    JsonlError* err) {
    PaddedFileBuffer buf;
    if (!read_regular_file_padded(file_path, &buf, err)) {
        return false;
    }
    return read_jsonl_by_seq_impl(buf.storage.data(), buf.byte_size, buf.storage.size(), file_path, seqs, out, err);
}

bool find_gen_ids_buffer(
    const char* data,
    size_t len,
    const std::vector<std::string>& gen_ids,
    const std::vector<std::string>& luker_gen_ids,
    JsonlGenIdMatchResult* out,
    JsonlError* err) {
    out->matched_gen_ids.clear();
    out->matched_luker_gen_ids.clear();

    std::unordered_set<std::string> want_gen(gen_ids.begin(), gen_ids.end());
    want_gen.erase("");
    std::unordered_set<std::string> want_luker(luker_gen_ids.begin(), luker_gen_ids.end());
    want_luker.erase("");

    std::unordered_set<std::string> found_gen;
    std::unordered_set<std::string> found_luker;

    simdjson::dom::parser parser;
    bool has_header = false;
    bool ok = true;

    iterate_jsonl_lines(data, len, /*skip_whitespace_lines=*/false, [&](const LineSpan& span) {
        simdjson::dom::element elem;
        const auto parse_err = parse_line_in_place(parser, data, len, span).get(elem);
        if (parse_err != simdjson::SUCCESS) {
            set_parse_error(err, "<buffer>", span.line_number, parse_err);
            ok = false;
            return false;
        }
        if (!has_header) {
            if (elem.type() != simdjson::dom::element_type::OBJECT) {
                set_header_type_error(err, "<buffer>", span.line_number);
                ok = false;
                return false;
            }
            has_header = true;
            return true;
        }
        if (elem.type() != simdjson::dom::element_type::OBJECT) {
            return true;
        }
        simdjson::dom::element extra;
        if (elem["extra"].get(extra) != simdjson::SUCCESS || extra.type() != simdjson::dom::element_type::OBJECT) {
            return true;
        }
        if (!want_gen.empty()) {
            std::string_view gid;
            if (extra["gen_id"].get_string().get(gid) == simdjson::SUCCESS && !gid.empty()) {
                std::string key(gid.data(), gid.size());
                if (want_gen.find(key) != want_gen.end()) {
                    found_gen.insert(std::move(key));
                }
            }
        }
        if (!want_luker.empty()) {
            std::string_view lgid;
            if (extra["luker_generation_id"].get_string().get(lgid) == simdjson::SUCCESS) {
                const std::string_view trimmed = trim_ascii_ws(lgid);
                if (!trimmed.empty()) {
                    std::string key(trimmed.data(), trimmed.size());
                    if (want_luker.find(key) != want_luker.end()) {
                        found_luker.insert(std::move(key));
                    }
                }
            }
        }
        return true;
    });

    if (!ok) {
        return false;
    }
    if (!has_header) {
        set_empty_error(err, "<buffer>");
        return false;
    }

    out->matched_gen_ids.assign(found_gen.begin(), found_gen.end());
    out->matched_luker_gen_ids.assign(found_luker.begin(), found_luker.end());
    return true;
}

bool search_jsonl_buffer(
    const char* data,
    size_t len,
    std::string_view query,
    const JsonlSearchOptions& options,
    JsonlSearchResult* out,
    JsonlError* err) {
    simdjson::dom::parser parser;
    return search_jsonl_impl(parser, data, len, len, "", query, options, out, err);
}

bool search_jsonl_file(
    const std::string& file_path,
    std::string_view query,
    const JsonlSearchOptions& options,
    JsonlSearchResult* out,
    JsonlError* err) {
    PaddedFileBuffer buf;
    if (!read_regular_file_padded(file_path, &buf, err)) {
        return false;
    }
    simdjson::dom::parser parser;
    return search_jsonl_impl(parser, buf.storage.data(), buf.byte_size, buf.storage.size(), file_path, query, options, out, err);
}

std::vector<JsonlBatchSearchEntry> search_jsonl_files(
    const std::vector<std::string>& file_paths,
    std::string_view query,
    const JsonlSearchOptions& options) {
    std::vector<JsonlBatchSearchEntry> results(file_paths.size());
    if (file_paths.empty()) {
        return results;
    }

    auto process_one = [&](size_t idx, simdjson::dom::parser& parser, PaddedFileBuffer& buf) {
        auto& entry = results[idx];
        entry.file_path = file_paths[idx];
        if (!read_regular_file_padded(entry.file_path, &buf, &entry.error)) {
            entry.ok = false;
            return;
        }
        entry.ok = search_jsonl_impl(
            parser,
            buf.storage.data(),
            buf.byte_size,
            buf.storage.size(),
            entry.file_path,
            query,
            options,
            &entry.result,
            &entry.error);
    };

    // Hardware I/O concurrency bound: saturate local SSD queues without spawning
    // dozens of competing OS reader threads on high-core-count container hosts.
    const unsigned int hw = std::thread::hardware_concurrency();
    const size_t thread_count = (hw > 1 && file_paths.size() > 1)
        ? std::min<size_t>({file_paths.size(), static_cast<size_t>(hw), static_cast<size_t>(8)})
        : 1;

    if (thread_count <= 1) {
        simdjson::dom::parser parser;
        PaddedFileBuffer buf;
        for (size_t i = 0; i < file_paths.size(); ++i) {
            process_one(i, parser, buf);
        }
        return results;
    }

    std::atomic<size_t> next_index{0};
    std::vector<std::thread> workers;
    workers.reserve(thread_count);
    for (size_t t = 0; t < thread_count; ++t) {
        workers.emplace_back([&]() {
            simdjson::dom::parser parser;
            PaddedFileBuffer buf;
            while (true) {
                const size_t idx = next_index.fetch_add(1, std::memory_order_relaxed);
                if (idx >= file_paths.size()) break;
                process_one(idx, parser, buf);
            }
        });
    }
    for (auto& w : workers) {
        w.join();
    }
    return results;
}

bool parse_jsonl_lines(
    const char* data,
    size_t len,
    const JsonlParseOptions& options,
    std::vector<std::string>* out,
    JsonlError* err) {
    out->clear();
    simdjson::dom::parser parser;
    bool has_header = false;
    bool ok = true;

    iterate_jsonl_lines(data, len, options.skip_whitespace_lines, [&](const LineSpan& span) {
        simdjson::dom::element elem;
        const auto parse_err = parse_line_in_place(parser, data, len, span).get(elem);
        if (parse_err != simdjson::SUCCESS) {
            set_parse_error(err, "<buffer>", span.line_number, parse_err);
            ok = false;
            return false;
        }
        if (!has_header) {
            if (options.require_header_object && elem.type() != simdjson::dom::element_type::OBJECT) {
                set_header_type_error(err, "<buffer>", span.line_number);
                ok = false;
                return false;
            }
            has_header = true;
        }
        out->emplace_back(data + span.offset, span.length);
        return true;
    });

    if (!ok) {
        return false;
    }
    if (options.require_header_object && !has_header) {
        set_empty_error(err, "<buffer>");
        return false;
    }
    return true;
}

}  // namespace luker::native::json

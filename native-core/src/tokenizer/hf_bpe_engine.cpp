#include "hf_bpe_engine.hpp"
#include "luker_native/platform_fs.hpp"
#include "simdjson.h"
#include "unicode_norm_tables.hpp"
#include "unicode_tables.hpp"

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <deque>
#include <filesystem>
#include <limits>
#include <mutex>
#include <queue>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace luker::native::tokenizer {

namespace {

// ---------------------------------------------------------------------------
// Hashing & UTF-8 helpers
// ---------------------------------------------------------------------------
inline uint64_t hash_str(std::string_view s) noexcept {
    uint64_t h = 14695981039346656037ull;
    for (char ch : s) {
        h ^= static_cast<uint64_t>(static_cast<unsigned char>(ch));
        h *= 1099511628211ull;
    }
    h ^= h >> 30;
    h *= 0xbf58476d1ce4e5b9ull;
    h ^= h >> 27;
    h *= 0x94d049bb133111ebull;
    h ^= h >> 31;
    return h;
}

inline uint64_t hash_u64(uint64_t x) noexcept {
    x += 0x9e3779b97f4a7c15ull;
    x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9ull;
    x = (x ^ (x >> 27)) * 0x94d049bb133111ebull;
    return x ^ (x >> 31);
}

struct DecodedCp {
    uint32_t cp;
    size_t len;
};

inline DecodedCp decode_utf8(const uint8_t* s, size_t len, size_t pos) noexcept {
    const uint8_t b0 = s[pos];
    if (b0 < 0x80u) return {b0, 1};
    if ((b0 & 0xE0u) == 0xC0u && pos + 1 < len) {
        const uint8_t b1 = s[pos + 1];
        if ((b1 & 0xC0u) == 0x80u) {
            const uint32_t cp = (static_cast<uint32_t>(b0 & 0x1Fu) << 6) | static_cast<uint32_t>(b1 & 0x3Fu);
            if (cp >= 0x80u) return {cp, 2};
        }
    } else if ((b0 & 0xF0u) == 0xE0u && pos + 2 < len) {
        const uint8_t b1 = s[pos + 1];
        const uint8_t b2 = s[pos + 2];
        if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u) {
            const uint32_t cp = (static_cast<uint32_t>(b0 & 0x0Fu) << 12)
                | (static_cast<uint32_t>(b1 & 0x3Fu) << 6)
                | static_cast<uint32_t>(b2 & 0x3Fu);
            if (cp >= 0x800u && !(cp >= 0xD800u && cp <= 0xDFFFu)) return {cp, 3};
        }
    } else if ((b0 & 0xF8u) == 0xF0u && pos + 3 < len) {
        const uint8_t b1 = s[pos + 1];
        const uint8_t b2 = s[pos + 2];
        const uint8_t b3 = s[pos + 3];
        if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u && (b3 & 0xC0u) == 0x80u) {
            const uint32_t cp = (static_cast<uint32_t>(b0 & 0x07u) << 18)
                | (static_cast<uint32_t>(b1 & 0x3Fu) << 12)
                | (static_cast<uint32_t>(b2 & 0x3Fu) << 6)
                | static_cast<uint32_t>(b3 & 0x3Fu);
            if (cp >= 0x10000u && cp <= 0x10FFFFu) return {cp, 4};
        }
    }
    return {0xFFFDu, 1};
}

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

// WHATWG / Rust String::from_utf8_lossy replacement on raw bytes.
void append_utf8_lossy(std::string& out, const uint8_t* data, size_t len) {
    size_t i = 0;
    while (i < len) {
        const uint8_t b0 = data[i];
        if (b0 < 0x80u) {
            out.push_back(static_cast<char>(b0));
            ++i;
            continue;
        }
        if (b0 >= 0xC2u && b0 <= 0xDFu) {
            if (i + 1 < len && (data[i + 1] & 0xC0u) == 0x80u) {
                out.append(reinterpret_cast<const char*>(data + i), 2);
                i += 2;
                continue;
            }
        } else if (b0 >= 0xE0u && b0 <= 0xEFu) {
            if (i + 1 < len) {
                const uint8_t b1 = data[i + 1];
                const bool b1_ok = (b0 == 0xE0u) ? (b1 >= 0xA0u && b1 <= 0xBFu)
                    : (b0 == 0xEDu ? (b1 >= 0x80u && b1 <= 0x9Fu) : ((b1 & 0xC0u) == 0x80u));
                if (b1_ok) {
                    if (i + 2 < len && (data[i + 2] & 0xC0u) == 0x80u) {
                        out.append(reinterpret_cast<const char*>(data + i), 3);
                        i += 3;
                        continue;
                    }
                    // Maximal subpart of length 2 when third byte is invalid/missing.
                    append_utf8(out, 0xFFFDu);
                    i += 2;
                    continue;
                }
            }
        } else if (b0 >= 0xF0u && b0 <= 0xF4u) {
            if (i + 1 < len) {
                const uint8_t b1 = data[i + 1];
                const bool b1_ok = (b0 == 0xF0u) ? (b1 >= 0x90u && b1 <= 0xBFu)
                    : (b0 == 0xF4u ? (b1 >= 0x80u && b1 <= 0x8Fu) : ((b1 & 0xC0u) == 0x80u));
                if (b1_ok) {
                    if (i + 2 < len && (data[i + 2] & 0xC0u) == 0x80u) {
                        if (i + 3 < len && (data[i + 3] & 0xC0u) == 0x80u) {
                            out.append(reinterpret_cast<const char*>(data + i), 4);
                            i += 4;
                            continue;
                        }
                        append_utf8(out, 0xFFFDu);
                        i += 3;
                        continue;
                    }
                    append_utf8(out, 0xFFFDu);
                    i += 2;
                    continue;
                }
            }
        }
        append_utf8(out, 0xFFFDu);
        ++i;
    }
}

// ---------------------------------------------------------------------------
// GPT-2 ByteLevel byte <-> Unicode codepoint bijection
// ---------------------------------------------------------------------------
struct ByteLevelTables {
    std::array<uint32_t, 256> byte_to_cp{};
    std::array<std::string, 256> byte_to_utf8{};
    std::array<int16_t, 512> cp_to_byte{};

    ByteLevelTables() {
        cp_to_byte.fill(-1);
        std::array<bool, 256> direct{};
        for (size_t b = 33; b <= 126; ++b) direct[b] = true;
        for (size_t b = 161; b <= 172; ++b) direct[b] = true;
        for (size_t b = 174; b <= 255; ++b) direct[b] = true;

        uint32_t extra = 256;
        for (size_t b = 0; b < 256; ++b) {
            const uint32_t cp = direct[b] ? static_cast<uint32_t>(b) : extra++;
            byte_to_cp[b] = cp;
            cp_to_byte[cp] = static_cast<int16_t>(b);
            append_utf8(byte_to_utf8[b], cp);
        }
    }
};

const ByteLevelTables& byte_level_tables() {
    static const ByteLevelTables kTables;
    return kTables;
}

// ---------------------------------------------------------------------------
// Unicode UAX #15 Normalization (NFC / NFKC)
// ---------------------------------------------------------------------------
constexpr uint32_t kHangulSBase = 0xAC00u;
constexpr uint32_t kHangulLBase = 0x1100u;
constexpr uint32_t kHangulVBase = 0x1161u;
constexpr uint32_t kHangulTBase = 0x11A7u;
constexpr uint32_t kHangulLCount = 19u;
constexpr uint32_t kHangulVCount = 21u;
constexpr uint32_t kHangulTCount = 28u;
constexpr uint32_t kHangulNCount = kHangulVCount * kHangulTCount;  // 588
constexpr uint32_t kHangulSCount = kHangulLCount * kHangulNCount;  // 11172

void decompose_codepoint(uint32_t cp, bool compat, std::vector<uint32_t>& out) {
    if (cp >= kHangulSBase && cp < kHangulSBase + kHangulSCount) {
        const uint32_t s_index = cp - kHangulSBase;
        const uint32_t l = kHangulLBase + s_index / kHangulNCount;
        const uint32_t v = kHangulVBase + (s_index % kHangulNCount) / kHangulTCount;
        const uint32_t t = kHangulTBase + s_index % kHangulTCount;
        out.push_back(l);
        out.push_back(v);
        if (t != kHangulTBase) out.push_back(t);
        return;
    }
    const unicode::DecompEntry* entry = compat ? unicode::lookup_nfkd(cp) : unicode::lookup_nfd(cp);
    if (entry != nullptr) {
        for (uint8_t i = 0; i < entry->len; ++i) {
            out.push_back(unicode::kDecompPool[entry->offset + i]);
        }
        return;
    }
    out.push_back(cp);
}

void canonical_order(std::vector<uint32_t>& cps) {
    const size_t n = cps.size();
    size_t i = 0;
    while (i < n) {
        if (unicode::combining_class(cps[i]) == 0) {
            ++i;
            continue;
        }
        size_t j = i + 1;
        while (j < n && unicode::combining_class(cps[j]) != 0) {
            ++j;
        }
        // Stable insertion sort by canonical combining class (runs are tiny).
        for (size_t a = i + 1; a < j; ++a) {
            const uint32_t key = cps[a];
            const uint8_t key_ccc = unicode::combining_class(key);
            size_t b = a;
            while (b > i && unicode::combining_class(cps[b - 1]) > key_ccc) {
                cps[b] = cps[b - 1];
                --b;
            }
            cps[b] = key;
        }
        i = j;
    }
}

uint32_t try_compose_pair(uint32_t lead, uint32_t trail) noexcept {
    // Hangul L + V -> LV
    if (lead >= kHangulLBase && lead < kHangulLBase + kHangulLCount
        && trail >= kHangulVBase && trail < kHangulVBase + kHangulVCount) {
        return kHangulSBase + ((lead - kHangulLBase) * kHangulVCount + (trail - kHangulVBase)) * kHangulTCount;
    }
    // Hangul LV + T -> LVT
    if (lead >= kHangulSBase && lead < kHangulSBase + kHangulSCount
        && ((lead - kHangulSBase) % kHangulTCount) == 0
        && trail > kHangulTBase && trail < kHangulTBase + kHangulTCount) {
        return lead + (trail - kHangulTBase);
    }
    return unicode::lookup_canonical_comp(lead, trail);
}

void canonical_compose(std::vector<uint32_t>& cps) {
    if (cps.size() < 2) return;
    size_t write = 0;
    size_t starter_idx = std::numeric_limits<size_t>::max();
    uint8_t last_ccc = 0;

    for (size_t read = 0; read < cps.size(); ++read) {
        const uint32_t ch = cps[read];
        const uint8_t ccc = unicode::combining_class(ch);
        if (starter_idx != std::numeric_limits<size_t>::max() && (last_ccc < ccc || last_ccc == 0)) {
            const uint32_t composed = try_compose_pair(cps[starter_idx], ch);
            if (composed != 0) {
                cps[starter_idx] = composed;
                continue;
            }
        }
        if (ccc == 0) {
            starter_idx = write;
            last_ccc = 0;
        } else {
            last_ccc = ccc;
        }
        cps[write++] = ch;
    }
    cps.resize(write);
}

std::string normalize_unicode(std::string_view input, bool compat) {
    // Fast ASCII check: ASCII is always already in NFC and NFKC!
    bool all_ascii = true;
    for (char ch : input) {
        if (static_cast<unsigned char>(ch) >= 0x80u) {
            all_ascii = false;
            break;
        }
    }
    if (all_ascii) {
        return std::string(input);
    }

    std::vector<uint32_t> cps;
    cps.reserve(input.size());
    const auto* bytes = reinterpret_cast<const uint8_t*>(input.data());
    size_t pos = 0;
    while (pos < input.size()) {
        const auto d = decode_utf8(bytes, input.size(), pos);
        decompose_codepoint(d.cp, compat, cps);
        pos += d.len;
    }
    canonical_order(cps);
    canonical_compose(cps);

    std::string out;
    out.reserve(input.size());
    for (uint32_t cp : cps) {
        append_utf8(out, cp);
    }
    return out;
}

// ---------------------------------------------------------------------------
// Pre-tokenizer scanners (zero std::regex, exact Unicode parity)
// ---------------------------------------------------------------------------
inline uint8_t ascii_lower(uint8_t c) noexcept {
    return (c >= 'A' && c <= 'Z') ? static_cast<uint8_t>(c + ('a' - 'A')) : c;
}

inline size_t match_contraction(const uint8_t* s, size_t len, size_t pos, bool ignore_case) noexcept {
    if (pos + 1 >= len || s[pos] != '\'') return 0;
    const uint8_t c1 = ignore_case ? ascii_lower(s[pos + 1]) : s[pos + 1];
    if (c1 == 's' || c1 == 't' || c1 == 'm' || c1 == 'd') return 2;
    if (pos + 2 < len) {
        const uint8_t c2 = ignore_case ? ascii_lower(s[pos + 2]) : s[pos + 2];
        if ((c1 == 'r' && c2 == 'e') || (c1 == 'v' && c2 == 'e') || (c1 == 'l' && c2 == 'l')) return 3;
    }
    return 0;
}

inline bool is_letter(uint8_t m) noexcept { return (m & unicode::kLetter) != 0; }
inline bool is_number(uint8_t m) noexcept { return (m & unicode::kN) != 0; }
inline bool is_ws(uint8_t m) noexcept { return (m & unicode::kWS) != 0; }
inline bool is_mark(uint8_t m) noexcept { return (m & unicode::kM) != 0; }
inline bool is_cr_or_lf(uint32_t cp) noexcept { return cp == '\r' || cp == '\n'; }
inline bool is_not_ws_letter_num(uint8_t m) noexcept {
    return (m & (unicode::kWS | unicode::kLetter | unicode::kN)) == 0;
}
inline bool is_not_crlf_letter_num(uint32_t cp, uint8_t m) noexcept {
    return !is_cr_or_lf(cp) && (m & (unicode::kLetter | unicode::kN)) == 0;
}
inline bool is_o200k_upper(uint8_t m) noexcept { return (m & unicode::kO200kUpper) != 0; }
inline bool is_o200k_lower(uint8_t m) noexcept { return (m & unicode::kO200kLower) != 0; }
inline bool is_punct_or_sym(uint32_t cp) noexcept { return unicode::punct_sym_mask(cp) != 0; }
inline bool is_ascii_alpha(uint32_t cp) noexcept {
    return (cp >= 'A' && cp <= 'Z') || (cp >= 'a' && cp <= 'z');
}
inline bool is_deepseek_ascii_punct(uint32_t cp) noexcept {
    return (cp >= '!' && cp <= '/')
        || (cp >= ':' && cp <= '@')
        || (cp >= '[' && cp <= '`')
        || (cp >= '{' && cp <= '~');
}
inline bool is_deepseek_cjk_kana(uint32_t cp) noexcept {
    return (cp >= 0x4E00u && cp <= 0x9FA5u)
        || (cp >= 0x3040u && cp <= 0x309Fu)
        || (cp >= 0x30A0u && cp <= 0x30FFu);
}

size_t match_trailing_ws(const uint8_t* s, size_t len, size_t pos) noexcept {
    size_t cur = pos;
    size_t last_ws_start = pos;
    size_t ws_count = 0;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_ws(unicode::category_mask(d.cp))) break;
        last_ws_start = cur;
        cur += d.len;
        ++ws_count;
    }
    if (cur == len) return cur;
    if (ws_count >= 2) return last_ws_start;
    return cur;
}

// Match \s*[\r\n]+ starting at `pos`. Returns 0 if no CR/LF reachable through \s*.
size_t match_ws_crlf(const uint8_t* s, size_t len, size_t pos) noexcept {
    size_t cur = pos;
    size_t last_crlf_end = 0;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_ws(unicode::category_mask(d.cp))) break;
        cur += d.len;
        if (is_cr_or_lf(d.cp)) last_crlf_end = cur;
    }
    return last_crlf_end;
}

// GPT-2 ByteLevel regex (claude, command-r, command-a)
size_t next_piece_gpt2(const uint8_t* s, size_t len, size_t pos) noexcept {
    if (const size_t c = match_contraction(s, len, pos, false); c > 0) return pos + c;
    const auto d0 = decode_utf8(s, len, pos);
    const uint8_t m0 = unicode::category_mask(d0.cp);

    if (is_letter(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_letter(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        return cur;
    }
    if (d0.cp == ' ' && pos + 1 < len) {
        const auto d1 = decode_utf8(s, len, pos + 1);
        const uint8_t m1 = unicode::category_mask(d1.cp);
        if (is_letter(m1)) {
            size_t cur = pos + 1 + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_letter(unicode::category_mask(d.cp))) break;
                cur += d.len;
            }
            return cur;
        }
        if (is_number(m1)) {
            size_t cur = pos + 1 + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_number(unicode::category_mask(d.cp))) break;
                cur += d.len;
            }
            return cur;
        }
        if (is_not_ws_letter_num(m1)) {
            size_t cur = pos + 1 + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
                cur += d.len;
            }
            return cur;
        }
    }
    if (is_number(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_number(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        return cur;
    }
    if (is_not_ws_letter_num(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        return cur;
    }
    if (is_ws(m0)) return match_trailing_ws(s, len, pos);
    return pos + d0.len;
}

// Llama3 (max_digits=3) and Qwen2 (max_digits=1)
size_t next_piece_cl100k_family(const uint8_t* s, size_t len, size_t pos, int max_digits) noexcept {
    if (const size_t c = match_contraction(s, len, pos, true); c > 0) return pos + c;
    const auto d0 = decode_utf8(s, len, pos);
    const uint8_t m0 = unicode::category_mask(d0.cp);

    if (is_letter(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_letter(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        return cur;
    }
    if (is_not_crlf_letter_num(d0.cp, m0) && pos + d0.len < len) {
        const auto d1 = decode_utf8(s, len, pos + d0.len);
        if (is_letter(unicode::category_mask(d1.cp))) {
            size_t cur = pos + d0.len + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_letter(unicode::category_mask(d.cp))) break;
                cur += d.len;
            }
            return cur;
        }
    }
    if (is_number(m0)) {
        size_t cur = pos + d0.len;
        int count = 1;
        while (count < max_digits && cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_number(unicode::category_mask(d.cp))) break;
            cur += d.len;
            ++count;
        }
        return cur;
    }
    if (is_not_ws_letter_num(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        while (cur < len && (s[cur] == '\r' || s[cur] == '\n')) ++cur;
        return cur;
    }
    if (d0.cp == ' ' && pos + 1 < len) {
        const auto d1 = decode_utf8(s, len, pos + 1);
        if (is_not_ws_letter_num(unicode::category_mask(d1.cp))) {
            size_t cur = pos + 1 + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
                cur += d.len;
            }
            while (cur < len && (s[cur] == '\r' || s[cur] == '\n')) ++cur;
            return cur;
        }
    }
    if (const size_t crlf_end = match_ws_crlf(s, len, pos); crlf_end > 0) return crlf_end;
    if (is_ws(m0)) return match_trailing_ws(s, len, pos);
    return pos + d0.len;
}

// Nemo pattern:
// [^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+
// | [^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*
// | \p{N} | ?[^\s\p{L}\p{N}]+[\r\n/]* | \s*[\r\n]+ | \s+(?!\S) | \s+
size_t match_nemo_branch1(const uint8_t* s, size_t len, size_t start) noexcept {
    // [\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+
    // Step 1: greedily consume Upper*, tracking the rightmost char also in Lower
    // (for backtracking when no strictly-Lower tail follows).
    size_t cur = start;
    size_t last_shared_lower_end = 0;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        const uint8_t m = unicode::category_mask(d.cp);
        if (!is_o200k_upper(m)) break;
        cur += d.len;
        if (is_o200k_lower(m)) {
            last_shared_lower_end = cur;
        }
    }
    // Step 2: greedily consume Lower+ after Upper*.
    const size_t lower_start = cur;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_o200k_lower(unicode::category_mask(d.cp))) break;
        cur += d.len;
    }
    if (cur > lower_start) {
        return cur;
    }
    return last_shared_lower_end;
}

size_t match_nemo_branch2(const uint8_t* s, size_t len, size_t start) noexcept {
    // [\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*
    if (start >= len) return 0;
    const auto d0 = decode_utf8(s, len, start);
    if (!is_o200k_upper(unicode::category_mask(d0.cp))) return 0;
    size_t cur = start + d0.len;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_o200k_upper(unicode::category_mask(d.cp))) break;
        cur += d.len;
    }
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_o200k_lower(unicode::category_mask(d.cp))) break;
        cur += d.len;
    }
    return cur;
}

size_t next_piece_nemo(const uint8_t* s, size_t len, size_t pos) noexcept {
    const auto d0 = decode_utf8(s, len, pos);
    const uint8_t m0 = unicode::category_mask(d0.cp);

    // Branch 1: optional [^\r\n\p{L}\p{N}]? + Upper*Lower+
    if (is_not_crlf_letter_num(d0.cp, m0)) {
        if (const size_t end = match_nemo_branch1(s, len, pos + d0.len); end > 0) return end;
    }
    if (const size_t end = match_nemo_branch1(s, len, pos); end > 0) return end;

    // Branch 2: optional [^\r\n\p{L}\p{N}]? + Upper+Lower*
    if (is_not_crlf_letter_num(d0.cp, m0)) {
        if (const size_t end = match_nemo_branch2(s, len, pos + d0.len); end > 0) return end;
    }
    if (const size_t end = match_nemo_branch2(s, len, pos); end > 0) return end;

    // Branch 3: \p{N}
    if (is_number(m0)) return pos + d0.len;

    // Branch 4:  ?[^\s\p{L}\p{N}]+[\r\n/]*
    if (is_not_ws_letter_num(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        while (cur < len && (s[cur] == '\r' || s[cur] == '\n' || s[cur] == '/')) ++cur;
        return cur;
    }
    if (d0.cp == ' ' && pos + 1 < len) {
        const auto d1 = decode_utf8(s, len, pos + 1);
        if (is_not_ws_letter_num(unicode::category_mask(d1.cp))) {
            size_t cur = pos + 1 + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
                cur += d.len;
            }
            while (cur < len && (s[cur] == '\r' || s[cur] == '\n' || s[cur] == '/')) ++cur;
            return cur;
        }
    }

    // Branch 5: \s*[\r\n]+
    if (const size_t crlf_end = match_ws_crlf(s, len, pos); crlf_end > 0) return crlf_end;

    // Branch 6 & 7: \s+(?!\S)|\s+
    if (is_ws(m0)) return match_trailing_ws(s, len, pos);
    return pos + d0.len;
}

// DeepSeek final Split regex:
// [ASCII_PUNCT][A-Za-z]+ | [^\r\n\p{L}\p{P}\p{S}]?[\p{L}\p{M}]+ |  ?[\p{P}\p{S}]+[\r\n]* | \s*[\r\n]+ | \s+(?!\S) | \s+
// Returns {matched, end_pos}. If unmatched at `pos`, caller accumulates gap per Behavior::Isolated.
size_t match_deepseek_stage3_at(const uint8_t* s, size_t len, size_t pos) noexcept {
    const auto d0 = decode_utf8(s, len, pos);
    const uint8_t m0 = unicode::category_mask(d0.cp);

    // 1. [!"#$%&'()*+,\-./:;<=>?@\[\\\]^_`{|}~][A-Za-z]+
    if (is_deepseek_ascii_punct(d0.cp) && pos + d0.len < len) {
        const auto d1 = decode_utf8(s, len, pos + d0.len);
        if (is_ascii_alpha(d1.cp)) {
            size_t cur = pos + d0.len + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_ascii_alpha(d.cp)) break;
                cur += d.len;
            }
            return cur;
        }
    }

    // 2. [^\r\n\p{L}\p{P}\p{S}]?[\p{L}\p{M}]+
    const bool d0_not_crlf_lps = !is_cr_or_lf(d0.cp) && !is_letter(m0) && !is_punct_or_sym(d0.cp);
    if (d0_not_crlf_lps && pos + d0.len < len) {
        const auto d1 = decode_utf8(s, len, pos + d0.len);
        const uint8_t m1 = unicode::category_mask(d1.cp);
        if (is_letter(m1) || is_mark(m1)) {
            size_t cur = pos + d0.len + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                const uint8_t m = unicode::category_mask(d.cp);
                if (!is_letter(m) && !is_mark(m)) break;
                cur += d.len;
            }
            return cur;
        }
    }
    if (is_letter(m0) || is_mark(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            const uint8_t m = unicode::category_mask(d.cp);
            if (!is_letter(m) && !is_mark(m)) break;
            cur += d.len;
        }
        return cur;
    }

    // 3.  ?[\p{P}\p{S}]+[\r\n]*
    if (d0.cp == ' ' && pos + 1 < len) {
        const auto d1 = decode_utf8(s, len, pos + 1);
        if (is_punct_or_sym(d1.cp)) {
            size_t cur = pos + 1 + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_punct_or_sym(d.cp)) break;
                cur += d.len;
            }
            while (cur < len && (s[cur] == '\r' || s[cur] == '\n')) ++cur;
            return cur;
        }
    }
    if (is_punct_or_sym(d0.cp)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_punct_or_sym(d.cp)) break;
            cur += d.len;
        }
        while (cur < len && (s[cur] == '\r' || s[cur] == '\n')) ++cur;
        return cur;
    }

    // 4. \s*[\r\n]+
    if (const size_t crlf_end = match_ws_crlf(s, len, pos); crlf_end > 0) return crlf_end;

    // 5 & 6. \s+(?!\S)|\s+
    if (is_ws(m0)) return match_trailing_ws(s, len, pos);

    return 0;  // Unmatched at `pos`
}

void split_deepseek_piece(std::string_view input, std::vector<std::string_view>& out) {
    // First pass: Split(\p{N}{1,3}, Isolated)
    std::vector<std::string_view> stage1;
    const auto* s = reinterpret_cast<const uint8_t*>(input.data());
    const size_t len = input.size();
    size_t pos = 0;
    size_t gap_start = 0;
    while (pos < len) {
        const auto d = decode_utf8(s, len, pos);
        if (is_number(unicode::category_mask(d.cp))) {
            if (pos > gap_start) stage1.push_back(input.substr(gap_start, pos - gap_start));
            size_t run_end = pos + d.len;
            int cnt = 1;
            while (cnt < 3 && run_end < len) {
                const auto dn = decode_utf8(s, len, run_end);
                if (!is_number(unicode::category_mask(dn.cp))) break;
                run_end += dn.len;
                ++cnt;
            }
            stage1.push_back(input.substr(pos, run_end - pos));
            pos = run_end;
            gap_start = pos;
        } else {
            pos += d.len;
        }
    }
    if (len > gap_start) stage1.push_back(input.substr(gap_start, len - gap_start));

    // Second pass: Split([一-龥぀-ゟ゠-ヿ]+, Isolated)
    std::vector<std::string_view> stage2;
    for (std::string_view seg : stage1) {
        const auto* p = reinterpret_cast<const uint8_t*>(seg.data());
        const size_t n = seg.size();
        size_t i = 0;
        size_t gs = 0;
        while (i < n) {
            const auto d = decode_utf8(p, n, i);
            if (is_deepseek_cjk_kana(d.cp)) {
                if (i > gs) stage2.push_back(seg.substr(gs, i - gs));
                size_t run_end = i + d.len;
                while (run_end < n) {
                    const auto dn = decode_utf8(p, n, run_end);
                    if (!is_deepseek_cjk_kana(dn.cp)) break;
                    run_end += dn.len;
                }
                stage2.push_back(seg.substr(i, run_end - i));
                i = run_end;
                gs = i;
            } else {
                i += d.len;
            }
        }
        if (n > gs) stage2.push_back(seg.substr(gs, n - gs));
    }

    // Third pass: Split(deepseek_main_regex, Isolated)
    for (std::string_view seg : stage2) {
        const auto* p = reinterpret_cast<const uint8_t*>(seg.data());
        const size_t n = seg.size();
        size_t i = 0;
        size_t gs = 0;
        while (i < n) {
            const size_t end = match_deepseek_stage3_at(p, n, i);
            if (end > i) {
                if (i > gs) out.push_back(seg.substr(gs, i - gs));
                out.push_back(seg.substr(i, end - i));
                i = end;
                gs = i;
            } else {
                const auto d = decode_utf8(p, n, i);
                i += d.len;
            }
        }
        if (n > gs) out.push_back(seg.substr(gs, n - gs));
    }
}

constexpr std::string_view kLlama3SplitRegex =
    "(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
constexpr std::string_view kQwen2SplitRegex =
    "(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
constexpr std::string_view kNemoSplitRegex =
    "[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]*[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]+|[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]+[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]*|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n/]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
constexpr std::string_view kDeepSeekRegex0 = "\\p{N}{1,3}";
constexpr std::string_view kDeepSeekRegex1 = "[\xE4\xB8\x80-\xE9\xBE\xA5\xE3\x81\x80-\xE3\x82\x9F\xE3\x82\xA0-\xE3\x83\xBF]+";
constexpr std::string_view kDeepSeekRegex2 =
    "[!\"#$%&'()*+,\\-./:;<=>?@\\[\\\\\\]^_`{|}~][A-Za-z]+|[^\r\n\\p{L}\\p{P}\\p{S}]?[\\p{L}\\p{M}]+| ?[\\p{P}\\p{S}]+[\r\n]*|\\s*[\r\n]+|\\s+(?!\\S)|\\s+";

HfNormalizerKind parse_normalizer(simdjson::dom::element norm) {
    if (norm.is_null()) return HfNormalizerKind::kNone;
    if (norm.type() != simdjson::dom::element_type::OBJECT) {
        throw UnsupportedTokenizerError("Unsupported HF normalizer structure");
    }
    std::string_view type;
    if (norm["type"].get_string().get(type) != simdjson::SUCCESS) {
        throw std::invalid_argument("HF normalizer missing type");
    }
    if (type == "NFC") return HfNormalizerKind::kNfc;
    if (type == "NFKC") return HfNormalizerKind::kNfkc;
    if (type == "Sequence") {
        simdjson::dom::array items;
        if (norm["normalizers"].get_array().get(items) != simdjson::SUCCESS) {
            throw std::invalid_argument("HF Sequence normalizer missing normalizers array");
        }
        HfNormalizerKind active = HfNormalizerKind::kNone;
        for (auto item : items) {
            const auto child = parse_normalizer(item);
            if (child != HfNormalizerKind::kNone) {
                if (active != HfNormalizerKind::kNone && active != child) {
                    throw UnsupportedTokenizerError("Unsupported chained HF normalizers");
                }
                active = child;
            }
        }
        return active;
    }
    throw UnsupportedTokenizerError("Unsupported HF normalizer type: " + std::string(type));
}

bool get_bool_field(simdjson::dom::element obj, const char* key, bool fallback) {
    bool v = fallback;
    if (obj.type() == simdjson::dom::element_type::OBJECT) {
        const auto err = obj[key].get_bool().get(v);
        (void)err;
    }
    return v;
}

void validate_bytelevel_decoder(simdjson::dom::element dec) {
    if (dec.is_null()) {
        throw UnsupportedTokenizerError("Unsupported HF tokenizer with null decoder");
    }
    if (dec.type() != simdjson::dom::element_type::OBJECT) {
        throw UnsupportedTokenizerError("Unsupported HF decoder structure");
    }
    std::string_view type;
    if (dec["type"].get_string().get(type) != simdjson::SUCCESS) {
        throw std::invalid_argument("HF decoder missing type");
    }
    if (type == "ByteLevel") {
        return;
    }
    if (type == "Sequence") {
        simdjson::dom::array items;
        if (dec["decoders"].get_array().get(items) != simdjson::SUCCESS) {
            throw std::invalid_argument("HF Sequence decoder missing decoders array");
        }
        if (items.size() == 1) {
            validate_bytelevel_decoder(items.at(0));
            return;
        }
    }
    throw UnsupportedTokenizerError("Unsupported HF decoder type: " + std::string(type));
}

void parse_pre_tokenizer(simdjson::dom::element pt, HfPreTokenizerKind* out_kind, bool* out_add_prefix_space) {
    *out_add_prefix_space = false;
    if (pt.is_null()) {
        throw UnsupportedTokenizerError("Unsupported HF tokenizer with null pre_tokenizer");
    }
    if (pt.type() != simdjson::dom::element_type::OBJECT) {
        throw UnsupportedTokenizerError("Unsupported HF pre_tokenizer structure");
    }
    std::string_view type;
    if (pt["type"].get_string().get(type) != simdjson::SUCCESS) {
        throw std::invalid_argument("HF pre_tokenizer missing type");
    }
    if (type == "ByteLevel") {
        *out_add_prefix_space = get_bool_field(pt, "add_prefix_space", false);
        const bool use_regex = get_bool_field(pt, "use_regex", true);
        if (!use_regex) {
            throw UnsupportedTokenizerError("Unsupported standalone ByteLevel(use_regex=false) pre_tokenizer");
        }
        *out_kind = HfPreTokenizerKind::kByteLevelRegex;
        return;
    }
    if (type != "Sequence") {
        throw UnsupportedTokenizerError("Unsupported HF pre_tokenizer type: " + std::string(type));
    }

    simdjson::dom::array items;
    if (pt["pretokenizers"].get_array().get(items) != simdjson::SUCCESS) {
        throw std::invalid_argument("HF Sequence pre_tokenizer missing pretokenizers");
    }

    struct StageInfo {
        std::string kind;
        std::string regex;
        bool individual_digits = false;
        bool add_prefix_space = false;
        bool use_regex = true;
    };
    std::vector<StageInfo> stages;
    stages.reserve(items.size());

    for (auto item : items) {
        std::string_view item_type;
        if (item["type"].get_string().get(item_type) != simdjson::SUCCESS) {
            throw std::invalid_argument("HF pre_tokenizer item missing type");
        }
        StageInfo st;
        st.kind = std::string(item_type);
        if (item_type == "Digits") {
            st.individual_digits = get_bool_field(item, "individual_digits", false);
            if (!st.individual_digits) {
                throw UnsupportedTokenizerError("Unsupported Digits(individual_digits=false) pre_tokenizer");
            }
        } else if (item_type == "ByteLevel") {
            st.add_prefix_space = get_bool_field(item, "add_prefix_space", false);
            st.use_regex = get_bool_field(item, "use_regex", true);
        } else if (item_type == "Split") {
            std::string_view behavior = "Isolated";
            const auto behavior_err = item["behavior"].get_string().get(behavior);
            (void)behavior_err;
            if (behavior != "Isolated" || get_bool_field(item, "invert", false)) {
                throw UnsupportedTokenizerError("Unsupported HF Split pre_tokenizer behavior");
            }
            std::string_view rx;
            if (item["pattern"]["Regex"].get_string().get(rx) != simdjson::SUCCESS) {
                throw UnsupportedTokenizerError("Unsupported HF Split pre_tokenizer pattern");
            }
            st.regex = std::string(rx);
        } else {
            throw UnsupportedTokenizerError("Unsupported HF pre_tokenizer item: " + std::string(item_type));
        }
        stages.push_back(std::move(st));
    }

    // Strict ordered Sequence matching:
    // 1. [Digits(individual_digits=true), ByteLevel(use_regex=true)]
    if (stages.size() == 2
        && stages[0].kind == "Digits" && stages[0].individual_digits
        && stages[1].kind == "ByteLevel" && stages[1].use_regex) {
        *out_add_prefix_space = stages[1].add_prefix_space;
        *out_kind = HfPreTokenizerKind::kDigitsByteLevelRegex;
        return;
    }

    // 2. [Split(exact known regex), ByteLevel(use_regex=false)]
    if (stages.size() == 2
        && stages[0].kind == "Split"
        && stages[1].kind == "ByteLevel" && !stages[1].use_regex) {
        *out_add_prefix_space = stages[1].add_prefix_space;
        if (stages[0].regex == kLlama3SplitRegex) {
            *out_kind = HfPreTokenizerKind::kLlama3;
            return;
        }
        if (stages[0].regex == kQwen2SplitRegex) {
            *out_kind = HfPreTokenizerKind::kQwen2;
            return;
        }
        if (stages[0].regex == kNemoSplitRegex) {
            *out_kind = HfPreTokenizerKind::kNemo;
            return;
        }
    }

    // 3. [Split(digits), Split(cjk+kana), Split(deepseek_main), ByteLevel(use_regex=false)]
    if (stages.size() == 4
        && stages[0].kind == "Split" && stages[0].regex == kDeepSeekRegex0
        && stages[1].kind == "Split" && stages[1].regex == kDeepSeekRegex1
        && stages[2].kind == "Split" && stages[2].regex == kDeepSeekRegex2
        && stages[3].kind == "ByteLevel" && !stages[3].use_regex) {
        *out_add_prefix_space = stages[3].add_prefix_space;
        *out_kind = HfPreTokenizerKind::kDeepSeek;
        return;
    }

    throw UnsupportedTokenizerError("Unsupported HF pre_tokenizer Sequence configuration");
}

bool is_word_char(uint32_t cp) noexcept {
    return unicode::is_word_char(cp);
}

struct SplitChunk {
    std::string_view text;
    int32_t added_id = -1;  // >= 0 means added token
};

template <size_t N>
void split_by_added_tokens(
    std::string_view input,
    const std::array<std::vector<HfBpeEngine::AddedToken>, N>& buckets,
    std::vector<SplitChunk>& out) {
    // Declared friend-free via template helper; instantiated with private AddedToken below.
    const auto* bytes = reinterpret_cast<const uint8_t*>(input.data());
    const size_t len = input.size();
    size_t pos = 0;
    size_t plain_start = 0;

    while (pos < len) {
        const auto& bucket = buckets[bytes[pos]];
        const typename std::remove_reference_t<decltype(bucket)>::value_type* matched = nullptr;
        for (const auto& tok : bucket) {
            const size_t tlen = tok.content.size();
            if (tlen == 0 || pos + tlen > len) continue;
            if (std::memcmp(bytes + pos, tok.content.data(), tlen) != 0) continue;
            if (tok.single_word) {
                if (pos > 0) {
                    // Check preceding char
                    size_t p = pos - 1;
                    while (p > 0 && (bytes[p] & 0xC0u) == 0x80u) --p;
                    if (is_word_char(decode_utf8(bytes, len, p).cp)) continue;
                }
                if (pos + tlen < len) {
                    if (is_word_char(decode_utf8(bytes, len, pos + tlen).cp)) continue;
                }
            }
            matched = &tok;
            break;  // Bucket is sorted by descending length -> leftmost-longest
        }

        if (matched != nullptr) {
            size_t match_start = pos;
            size_t match_end = pos + matched->content.size();
            if (matched->lstrip) {
                while (match_start > plain_start) {
                    size_t p = match_start - 1;
                    while (p > plain_start && (bytes[p] & 0xC0u) == 0x80u) --p;
                    if (!is_ws(unicode::category_mask(decode_utf8(bytes, len, p).cp))) break;
                    match_start = p;
                }
            }
            if (matched->rstrip) {
                while (match_end < len) {
                    const auto d = decode_utf8(bytes, len, match_end);
                    if (!is_ws(unicode::category_mask(d.cp))) break;
                    match_end += d.len;
                }
            }
            if (match_start > plain_start) {
                out.push_back(SplitChunk{input.substr(plain_start, match_start - plain_start), -1});
            }
            out.push_back(SplitChunk{{}, matched->id});
            pos = match_end;
            plain_start = pos;
        } else {
            ++pos;
        }
    }
    if (len > plain_start) {
        out.push_back(SplitChunk{input.substr(plain_start, len - plain_start), -1});
    }
}

constexpr size_t kMaxCachedHfEngines = 16;

struct CachedHfEngine {
    std::string file_path;
    std::shared_ptr<const HfBpeEngine> engine;
    uintmax_t file_size = 0;
    std::filesystem::file_time_type mtime{};
    bool has_stat = false;
};

bool stat_file_for_cache(const std::string& file_path, uintmax_t* out_size, std::filesystem::file_time_type* out_mtime) noexcept {
    std::error_code ec;
    const auto p = platform::utf8_to_fs_path(file_path);
    const auto sz = std::filesystem::file_size(p, ec);
    if (ec) return false;
    const auto mt = std::filesystem::last_write_time(p, ec);
    if (ec) return false;
    *out_size = sz;
    *out_mtime = mt;
    return true;
}

std::mutex g_hf_cache_mutex;
std::deque<CachedHfEngine> g_hf_cache;

}  // namespace

std::shared_ptr<const HfBpeEngine> HfBpeEngine::load_from_file(const std::string& file_path) {
    std::error_code ec;
    if (std::filesystem::is_directory(platform::utf8_to_fs_path(file_path), ec)) {
        throw std::runtime_error("HF tokenizer path is a directory: " + file_path);
    }
    std::FILE* fp = platform::fopen_utf8(file_path, "rb");
    if (fp == nullptr) {
        throw std::runtime_error("Failed to open HF tokenizer file: " + file_path);
    }
    const int64_t size = platform::file_size_of_fp(fp);
    if (size <= 0) {
        std::fclose(fp);
        throw std::runtime_error("HF tokenizer file is empty: " + file_path);
    }
    std::vector<uint8_t> bytes(static_cast<size_t>(size));
    const size_t got = std::fread(bytes.data(), 1, bytes.size(), fp);
    const bool had_err = std::ferror(fp) != 0;
    std::fclose(fp);
    if (had_err || got != bytes.size()) {
        throw std::runtime_error("Failed to read HF tokenizer file: " + file_path);
    }
    return load_from_bytes(bytes.data(), bytes.size());
}

std::shared_ptr<const HfBpeEngine> HfBpeEngine::get_or_load_cached(const std::string& file_path) {
    uintmax_t cur_size = 0;
    std::filesystem::file_time_type cur_mtime{};
    const bool has_stat = stat_file_for_cache(file_path, &cur_size, &cur_mtime);
    {
        std::lock_guard<std::mutex> lock(g_hf_cache_mutex);
        for (auto it = g_hf_cache.begin(); it != g_hf_cache.end(); ++it) {
            if (it->file_path != file_path) continue;
            const bool unchanged = has_stat && it->has_stat
                && it->file_size == cur_size
                && it->mtime == cur_mtime;
            if (unchanged) {
                auto found = it->engine;
                CachedHfEngine moved = std::move(*it);
                g_hf_cache.erase(it);
                g_hf_cache.push_back(std::move(moved));
                return found;
            }
            g_hf_cache.erase(it);
            break;
        }
    }
    auto created = load_from_file(file_path);
    uintmax_t after_size = 0;
    std::filesystem::file_time_type after_mtime{};
    const bool has_after = stat_file_for_cache(file_path, &after_size, &after_mtime);
    std::lock_guard<std::mutex> lock(g_hf_cache_mutex);
    for (auto it = g_hf_cache.begin(); it != g_hf_cache.end(); ++it) {
        if (it->file_path == file_path) {
            g_hf_cache.erase(it);
            break;
        }
    }
    if (g_hf_cache.size() >= kMaxCachedHfEngines) {
        g_hf_cache.pop_front();
    }
    g_hf_cache.push_back(CachedHfEngine{
        file_path,
        created,
        has_after ? after_size : 0u,
        after_mtime,
        has_after,
    });
    return created;
}

size_t HfBpeEngine::estimated_memory_bytes() const noexcept {
    size_t total = sizeof(HfBpeEngine);
    total += id_to_token_.capacity() * sizeof(std::string);
    for (const auto& s : id_to_token_) {
        total += s.capacity();
    }
    total += vocab_table_.capacity() * sizeof(VocabSlot);
    total += merge_table_.capacity() * sizeof(MergeSlot);
    return total;
}

std::shared_ptr<const HfBpeEngine> HfBpeEngine::load_from_bytes(const uint8_t* data, size_t len) {
    if (data == nullptr || len == 0) {
        throw std::invalid_argument("HF tokenizer JSON payload is empty");
    }

    simdjson::padded_string padded(reinterpret_cast<const char*>(data), len);
    simdjson::dom::parser parser;
    simdjson::dom::element root;
    const auto parse_err = parser.parse(padded).get(root);
    if (parse_err != simdjson::SUCCESS || root.type() != simdjson::dom::element_type::OBJECT) {
        throw std::invalid_argument("Failed to parse HF tokenizer JSON");
    }

    auto engine = std::make_shared<HfBpeEngine>();
    engine->single_byte_ids_.fill(-1);

    // 1. Validate Model (BPE) first so non-BPE models (Unigram/WordPiece) cleanly report unsupported
    // even when they omit pre_tokenizer or use non-ByteLevel pipelines.
    simdjson::dom::element model_el;
    if (root["model"].get(model_el) != simdjson::SUCCESS || model_el.type() != simdjson::dom::element_type::OBJECT) {
        throw std::invalid_argument("HF tokenizer JSON missing model object");
    }
    std::string_view model_type;
    if (model_el["type"].get_string().get(model_type) != simdjson::SUCCESS) {
        throw std::invalid_argument("HF tokenizer model missing type");
    }
    if (model_type != "BPE") {
        throw UnsupportedTokenizerError("Unsupported HF tokenizer model type: " + std::string(model_type));
    }
    std::string_view subword_prefix;
    if (model_el["continuing_subword_prefix"].get_string().get(subword_prefix) == simdjson::SUCCESS
        && !subword_prefix.empty()) {
        throw UnsupportedTokenizerError("Unsupported HF BPE continuing_subword_prefix");
    }
    std::string_view eow_suffix;
    if (model_el["end_of_word_suffix"].get_string().get(eow_suffix) == simdjson::SUCCESS
        && !eow_suffix.empty()) {
        throw UnsupportedTokenizerError("Unsupported HF BPE end_of_word_suffix");
    }
    if (get_bool_field(model_el, "byte_fallback", false)) {
        throw UnsupportedTokenizerError("Unsupported HF BPE byte_fallback=true");
    }
    simdjson::dom::element dropout_el;
    if (model_el["dropout"].get(dropout_el) == simdjson::SUCCESS && !dropout_el.is_null()) {
        double dropout_val = 0.0;
        if (dropout_el.get_double().get(dropout_val) != simdjson::SUCCESS || dropout_val != 0.0) {
            throw UnsupportedTokenizerError("Unsupported HF BPE dropout configuration");
        }
    }
    engine->ignore_merges_ = get_bool_field(model_el, "ignore_merges", false);
    engine->fuse_unk_ = get_bool_field(model_el, "fuse_unk", false);

    // 2. Normalizer
    simdjson::dom::element norm_el;
    if (root["normalizer"].get(norm_el) == simdjson::SUCCESS) {
        engine->normalizer_kind_ = parse_normalizer(norm_el);
    }

    // 3. Pre-tokenizer
    simdjson::dom::element pt_el;
    if (root["pre_tokenizer"].get(pt_el) != simdjson::SUCCESS) {
        throw UnsupportedTokenizerError("Unsupported HF tokenizer without pre_tokenizer");
    }
    parse_pre_tokenizer(pt_el, &engine->pre_tokenizer_kind_, &engine->add_prefix_space_);

    // 4. Decoder (must be ByteLevel)
    simdjson::dom::element dec_el;
    if (root["decoder"].get(dec_el) != simdjson::SUCCESS) {
        throw UnsupportedTokenizerError("Unsupported HF tokenizer without ByteLevel decoder");
    }
    validate_bytelevel_decoder(dec_el);

    // 5. Vocab
    simdjson::dom::object vocab_obj;
    if (model_el["vocab"].get_object().get(vocab_obj) != simdjson::SUCCESS) {
        throw std::invalid_argument("HF tokenizer model missing vocab");
    }

    std::vector<std::pair<std::string, int32_t>> vocab_entries;
    vocab_entries.reserve(vocab_obj.size());
    int32_t max_id = -1;
    for (auto field : vocab_obj) {
        int64_t id64 = -1;
        if (field.value.get_int64().get(id64) != simdjson::SUCCESS || id64 < 0 || id64 > 0x7FFFFFFFll) {
            throw std::invalid_argument("Invalid vocab token ID in HF tokenizer");
        }
        const int32_t id = static_cast<int32_t>(id64);
        if (id > max_id) max_id = id;
        vocab_entries.emplace_back(std::string(field.key), id);
    }

    // 6. Added tokens (collect first so max_id covers added tokens too)
    std::vector<AddedToken> all_added;
    simdjson::dom::element added_el;
    if (root["added_tokens"].get(added_el) == simdjson::SUCCESS && !added_el.is_null()) {
        simdjson::dom::array added_arr;
        if (added_el.get_array().get(added_arr) != simdjson::SUCCESS) {
            throw std::invalid_argument("HF tokenizer added_tokens must be an array");
        }
        all_added.reserve(added_arr.size());
        for (auto item : added_arr) {
            if (item.type() != simdjson::dom::element_type::OBJECT) {
                throw std::invalid_argument("HF tokenizer added_tokens item must be an object");
            }
            int64_t id64 = -1;
            std::string_view content;
            if (item["id"].get_int64().get(id64) != simdjson::SUCCESS || id64 < 0 || id64 > 0x7FFFFFFFll) {
                throw std::invalid_argument("Invalid added_token ID in HF tokenizer");
            }
            if (item["content"].get_string().get(content) != simdjson::SUCCESS || content.empty()) {
                throw std::invalid_argument("Invalid added_token content in HF tokenizer");
            }
            AddedToken tok;
            tok.id = static_cast<int32_t>(id64);
            tok.content = std::string(content);
            tok.single_word = get_bool_field(item, "single_word", false);
            tok.lstrip = get_bool_field(item, "lstrip", false);
            tok.rstrip = get_bool_field(item, "rstrip", false);
            tok.normalized = get_bool_field(item, "normalized", false);
            tok.special = get_bool_field(item, "special", false);
            if (tok.id > max_id) max_id = tok.id;
            all_added.push_back(std::move(tok));
        }
    }

    if (max_id < 0) {
        throw std::invalid_argument("HF tokenizer has empty vocabulary");
    }

    // Reject excessively sparse token IDs so id_to_token_ remains densely bounded;
    // callers fall back to non-dense tokenizers when needed.
    const size_t total_entries = vocab_entries.size() + all_added.size();
    const size_t max_dense_id = total_entries * 2 + 65536;
    if (static_cast<size_t>(max_id) > max_dense_id) {
        throw UnsupportedTokenizerError("HF tokenizer vocabulary IDs are excessively sparse");
    }

    engine->id_to_token_.resize(static_cast<size_t>(max_id) + 1);

    // Build vocab hash table (load factor <= 0.5)
    size_t vcap = 1024;
    while (vcap < vocab_entries.size() * 2 + 16) vcap <<= 1;
    engine->vocab_table_.assign(vcap, VocabSlot{});
    engine->vocab_mask_ = vcap - 1;

    for (auto& [tok_str, id] : vocab_entries) {
        engine->id_to_token_[static_cast<size_t>(id)] = tok_str;
        const uint64_t h = hash_str(tok_str);
        size_t slot = static_cast<size_t>(h) & engine->vocab_mask_;
        while (engine->vocab_table_[slot].id >= 0) {
            if (engine->vocab_table_[slot].hash == h
                && engine->id_to_token_[static_cast<size_t>(engine->vocab_table_[slot].id)] == tok_str) {
                break;
            }
            slot = (slot + 1) & engine->vocab_mask_;
        }
        engine->vocab_table_[slot] = VocabSlot{h, id};
    }

    // Resolve single-byte ByteLevel IDs (0..255)
    const auto& bl = byte_level_tables();
    for (size_t b = 0; b < 256; ++b) {
        engine->single_byte_ids_[b] = engine->lookup_vocab(bl.byte_to_utf8[b]);
    }

    // Optional unk_token
    std::string_view unk_str;
    if (model_el["unk_token"].get_string().get(unk_str) == simdjson::SUCCESS) {
        engine->unk_id_ = engine->lookup_vocab(unk_str);
    }

    // Register added tokens into id_to_token_ (raw content) and matcher buckets
    // (normalized content for normalized=true tokens when a normalizer is active).
    for (auto& tok : all_added) {
        engine->id_to_token_[static_cast<size_t>(tok.id)] = tok.content;
        if (tok.normalized) {
            if (engine->normalizer_kind_ != HfNormalizerKind::kNone) {
                tok.content = engine->normalize_text(tok.content);
                if (tok.content.empty()) continue;
            }
            const uint8_t lead = static_cast<uint8_t>(tok.content[0]);
            engine->norm_added_buckets_[lead].push_back(std::move(tok));
            engine->has_norm_added_ = true;
        } else {
            const uint8_t lead = static_cast<uint8_t>(tok.content[0]);
            engine->unnorm_added_buckets_[lead].push_back(std::move(tok));
            engine->has_unnorm_added_ = true;
        }
    }
    auto sort_desc = [](const AddedToken& a, const AddedToken& b) {
        return a.content.size() > b.content.size();
    };
    for (auto& b : engine->unnorm_added_buckets_) std::sort(b.begin(), b.end(), sort_desc);
    for (auto& b : engine->norm_added_buckets_) std::sort(b.begin(), b.end(), sort_desc);

    // 6. Merges
    simdjson::dom::array merges_arr;
    if (model_el["merges"].get_array().get(merges_arr) != simdjson::SUCCESS) {
        throw std::invalid_argument("HF tokenizer model missing merges");
    }

    size_t mcap = 1024;
    while (mcap < merges_arr.size() * 2 + 16) mcap <<= 1;
    engine->merge_table_.assign(mcap, MergeSlot{});
    engine->merge_mask_ = mcap - 1;

    uint32_t rank = 0;
    std::string combined;
    combined.reserve(64);
    for (auto item : merges_arr) {
        std::string_view left_sv;
        std::string_view right_sv;
        if (item.type() == simdjson::dom::element_type::STRING) {
            std::string_view line;
            if (item.get_string().get(line) != simdjson::SUCCESS) {
                throw std::invalid_argument("Malformed merge rule string in HF tokenizer");
            }
            const size_t sp = line.find(' ');
            if (sp == std::string_view::npos || sp == 0 || sp + 1 >= line.size()
                || line.find(' ', sp + 1) != std::string_view::npos) {
                throw std::invalid_argument("Malformed merge rule pair in HF tokenizer");
            }
            left_sv = line.substr(0, sp);
            right_sv = line.substr(sp + 1);
        } else if (item.type() == simdjson::dom::element_type::ARRAY) {
            simdjson::dom::array pair;
            if (item.get_array().get(pair) != simdjson::SUCCESS || pair.size() != 2) {
                throw std::invalid_argument("Malformed merge rule array in HF tokenizer");
            }
            if (pair.at(0).get_string().get(left_sv) != simdjson::SUCCESS
                || pair.at(1).get_string().get(right_sv) != simdjson::SUCCESS
                || left_sv.empty() || right_sv.empty()) {
                throw std::invalid_argument("Malformed merge rule tokens in HF tokenizer");
            }
        } else {
            throw std::invalid_argument("Unsupported merge rule item type in HF tokenizer");
        }

        const int32_t left_id = engine->lookup_vocab(left_sv);
        const int32_t right_id = engine->lookup_vocab(right_sv);
        if (left_id < 0 || right_id < 0) {
            throw std::invalid_argument("HF merge rule references unknown vocabulary token");
        }
        combined.clear();
        combined.append(left_sv);
        combined.append(right_sv);
        const int32_t merged_id = engine->lookup_vocab(combined);
        if (merged_id < 0) {
            throw std::invalid_argument("HF merge rule result absent from vocabulary");
        }

        const uint64_t key = (static_cast<uint64_t>(static_cast<uint32_t>(left_id)) << 32)
            | static_cast<uint64_t>(static_cast<uint32_t>(right_id));
        size_t slot = static_cast<size_t>(hash_u64(key)) & engine->merge_mask_;
        while (engine->merge_table_[slot].key != 0xFFFFFFFFFFFFFFFFull) {
            if (engine->merge_table_[slot].key == key) break;  // Keep earliest rank on duplicate
            slot = (slot + 1) & engine->merge_mask_;
        }
        if (engine->merge_table_[slot].key == 0xFFFFFFFFFFFFFFFFull) {
            engine->merge_table_[slot] = MergeSlot{key, rank, merged_id};
        }
        ++rank;
    }

    return engine;
}

int32_t HfBpeEngine::lookup_vocab(std::string_view token) const noexcept {
    if (vocab_table_.empty()) return -1;
    const uint64_t h = hash_str(token);
    size_t slot = static_cast<size_t>(h) & vocab_mask_;
    while (true) {
        const VocabSlot& entry = vocab_table_[slot];
        if (entry.id < 0) return -1;
        if (entry.hash == h && id_to_token_[static_cast<size_t>(entry.id)] == token) {
            return entry.id;
        }
        slot = (slot + 1) & vocab_mask_;
    }
}

bool HfBpeEngine::lookup_merge(
    int32_t left,
    int32_t right,
    uint32_t* out_rank,
    int32_t* out_merged) const noexcept {
    if (merge_table_.empty()) return false;
    const uint64_t key = (static_cast<uint64_t>(static_cast<uint32_t>(left)) << 32)
        | static_cast<uint64_t>(static_cast<uint32_t>(right));
    size_t slot = static_cast<size_t>(hash_u64(key)) & merge_mask_;
    while (true) {
        const MergeSlot& entry = merge_table_[slot];
        if (entry.key == 0xFFFFFFFFFFFFFFFFull) return false;
        if (entry.key == key) {
            *out_rank = entry.rank;
            *out_merged = entry.merged_id;
            return true;
        }
        slot = (slot + 1) & merge_mask_;
    }
}

std::string HfBpeEngine::normalize_text(std::string_view input) const {
    if (normalizer_kind_ == HfNormalizerKind::kNfc) {
        return normalize_unicode(input, false);
    }
    if (normalizer_kind_ == HfNormalizerKind::kNfkc) {
        return normalize_unicode(input, true);
    }
    return std::string(input);
}

void HfBpeEngine::encode_bytelevel_word(
    std::string_view raw_bytes,
    std::vector<int32_t>* out,
    size_t* out_count) const {
    if (raw_bytes.empty()) return;

    const auto& bl = byte_level_tables();

    // Fast path for ignore_merges (llama3, nemo): whole ByteLevel piece lookup.
    if (ignore_merges_) {
        std::string bl_str;
        bl_str.reserve(raw_bytes.size() * 2);
        for (char ch : raw_bytes) {
            bl_str.append(bl.byte_to_utf8[static_cast<unsigned char>(ch)]);
        }
        const int32_t direct = lookup_vocab(bl_str);
        if (direct >= 0) {
            if (out) out->push_back(direct);
            if (out_count) *out_count += 1;
            return;
        }
    }

    const size_t n = raw_bytes.size();
    if (n == 1) {
        const int32_t id = single_byte_ids_[static_cast<unsigned char>(raw_bytes[0])];
        if (id >= 0) {
            if (out) out->push_back(id);
            if (out_count) *out_count += 1;
        } else if (unk_id_ >= 0) {
            if (out) out->push_back(unk_id_);
            if (out_count) *out_count += 1;
        }
        return;
    }

    // Doubly-linked symbol list + min-heap of merge candidates (matches HF tokenizers Word::merge_all).
    struct Node {
        int32_t id = -1;
        int32_t prev = -1;
        int32_t next = -1;
        uint32_t version = 0;
        bool alive = true;
        bool is_unk = false;
    };

    std::vector<Node> nodes;
    nodes.reserve(n);
    for (size_t i = 0; i < n; ++i) {
        int32_t id = single_byte_ids_[static_cast<unsigned char>(raw_bytes[i])];
        bool is_unk = false;
        if (id < 0) {
            id = unk_id_;
            is_unk = true;
        }
        if (id < 0) continue;
        if (fuse_unk_ && is_unk && !nodes.empty() && nodes.back().is_unk) {
            continue;
        }
        const int32_t idx = static_cast<int32_t>(nodes.size());
        Node node;
        node.id = id;
        node.prev = idx - 1;
        node.next = -1;
        node.is_unk = is_unk;
        if (idx > 0) nodes[static_cast<size_t>(idx - 1)].next = idx;
        nodes.push_back(node);
    }
    if (nodes.empty()) return;
    if (nodes.size() == 1) {
        if (out) out->push_back(nodes[0].id);
        if (out_count) *out_count += 1;
        return;
    }

    struct HeapEntry {
        uint32_t rank;
        int32_t left_pos;
        int32_t right_pos;
        int32_t merged_id;
        uint32_t left_ver;
        uint32_t right_ver;
    };
    struct HeapGreater {
        bool operator()(const HeapEntry& a, const HeapEntry& b) const noexcept {
            if (a.rank != b.rank) return a.rank > b.rank;
            return a.left_pos > b.left_pos;
        }
    };

    std::priority_queue<HeapEntry, std::vector<HeapEntry>, HeapGreater> heap;
    auto push_pair = [&](int32_t lp, int32_t rp) {
        if (lp < 0 || rp < 0) return;
        uint32_t rank = 0;
        int32_t merged_id = -1;
        if (lookup_merge(nodes[static_cast<size_t>(lp)].id, nodes[static_cast<size_t>(rp)].id, &rank, &merged_id)) {
            heap.push(HeapEntry{
                rank,
                lp,
                rp,
                merged_id,
                nodes[static_cast<size_t>(lp)].version,
                nodes[static_cast<size_t>(rp)].version,
            });
        }
    };

    for (int32_t i = 0; i + 1 < static_cast<int32_t>(nodes.size()); ++i) {
        push_pair(i, i + 1);
    }

    while (!heap.empty()) {
        const HeapEntry top = heap.top();
        heap.pop();
        Node& left = nodes[static_cast<size_t>(top.left_pos)];
        Node& right = nodes[static_cast<size_t>(top.right_pos)];
        if (!left.alive || !right.alive) continue;
        if (left.next != top.right_pos) continue;
        if (left.version != top.left_ver || right.version != top.right_ver) continue;

        left.id = top.merged_id;
        left.version += 1;
        right.alive = false;
        const int32_t next_pos = right.next;
        left.next = next_pos;
        if (next_pos >= 0) {
            nodes[static_cast<size_t>(next_pos)].prev = top.left_pos;
        }
        if (left.prev >= 0) {
            push_pair(left.prev, top.left_pos);
        }
        if (left.next >= 0) {
            push_pair(top.left_pos, left.next);
        }
    }

    for (int32_t cur = 0; cur >= 0; cur = nodes[static_cast<size_t>(cur)].next) {
        if (out) out->push_back(nodes[static_cast<size_t>(cur)].id);
        if (out_count) *out_count += 1;
    }
}

void HfBpeEngine::encode_bytelevel_regex_split(
    std::string_view split,
    std::vector<int32_t>* out,
    size_t* out_count) const {
    if (split.empty()) return;
    std::string prefixed;
    std::string_view target = split;
    if (add_prefix_space_ && split[0] != ' ') {
        prefixed.reserve(split.size() + 1);
        prefixed.push_back(' ');
        prefixed.append(split);
        target = prefixed;
    }
    const auto* sp = reinterpret_cast<const uint8_t*>(target.data());
    size_t p = 0;
    while (p < target.size()) {
        const size_t nxt = next_piece_gpt2(sp, target.size(), p);
        encode_bytelevel_word(target.substr(p, nxt - p), out, out_count);
        p = nxt;
    }
}

void HfBpeEngine::encode_bytelevel_no_regex_split(
    std::string_view split,
    std::vector<int32_t>* out,
    size_t* out_count) const {
    if (split.empty()) return;
    if (add_prefix_space_ && split[0] != ' ') {
        std::string prefixed;
        prefixed.reserve(split.size() + 1);
        prefixed.push_back(' ');
        prefixed.append(split);
        encode_bytelevel_word(prefixed, out, out_count);
        return;
    }
    encode_bytelevel_word(split, out, out_count);
}

void HfBpeEngine::encode_plain_segment(
    std::string_view text,
    std::vector<int32_t>* out,
    size_t* out_count) const {
    if (text.empty()) return;

    const auto* bytes = reinterpret_cast<const uint8_t*>(text.data());
    const size_t len = text.size();

    switch (pre_tokenizer_kind_) {
        case HfPreTokenizerKind::kByteLevelRegex: {
            encode_bytelevel_regex_split(text, out, out_count);
            break;
        }
        case HfPreTokenizerKind::kDigitsByteLevelRegex: {
            // Digits(individual_digits=true) splits every \p{N} codepoint individually,
            // then ByteLevel(use_regex=true) runs on each resulting split.
            size_t pos = 0;
            size_t seg_start = 0;
            while (pos < len) {
                const auto d = decode_utf8(bytes, len, pos);
                if (is_number(unicode::category_mask(d.cp))) {
                    if (pos > seg_start) encode_bytelevel_regex_split(text.substr(seg_start, pos - seg_start), out, out_count);
                    encode_bytelevel_regex_split(text.substr(pos, d.len), out, out_count);
                    pos += d.len;
                    seg_start = pos;
                } else {
                    pos += d.len;
                }
            }
            if (len > seg_start) encode_bytelevel_regex_split(text.substr(seg_start, len - seg_start), out, out_count);
            break;
        }
        case HfPreTokenizerKind::kLlama3: {
            size_t pos = 0;
            while (pos < len) {
                const size_t next = next_piece_cl100k_family(bytes, len, pos, 3);
                encode_bytelevel_no_regex_split(text.substr(pos, next - pos), out, out_count);
                pos = next;
            }
            break;
        }
        case HfPreTokenizerKind::kQwen2: {
            size_t pos = 0;
            while (pos < len) {
                const size_t next = next_piece_cl100k_family(bytes, len, pos, 1);
                encode_bytelevel_no_regex_split(text.substr(pos, next - pos), out, out_count);
                pos = next;
            }
            break;
        }
        case HfPreTokenizerKind::kNemo: {
            size_t pos = 0;
            while (pos < len) {
                const size_t next = next_piece_nemo(bytes, len, pos);
                encode_bytelevel_no_regex_split(text.substr(pos, next - pos), out, out_count);
                pos = next;
            }
            break;
        }
        case HfPreTokenizerKind::kDeepSeek: {
            std::vector<std::string_view> pieces;
            split_deepseek_piece(text, pieces);
            for (std::string_view piece : pieces) {
                encode_bytelevel_no_regex_split(piece, out, out_count);
            }
            break;
        }
    }
}

std::vector<int32_t> HfBpeEngine::encode(std::string_view text) const {
    std::vector<int32_t> out;
    if (text.empty()) return out;
    out.reserve(text.size() / 3 + 8);

    std::vector<SplitChunk> stage1;
    if (has_unnorm_added_) {
        split_by_added_tokens(text, unnorm_added_buckets_, stage1);
    } else {
        stage1.push_back(SplitChunk{text, -1});
    }

    std::vector<SplitChunk> stage2;
    for (const auto& chunk : stage1) {
        if (chunk.added_id >= 0) {
            out.push_back(chunk.added_id);
            continue;
        }
        const std::string normalized = (normalizer_kind_ == HfNormalizerKind::kNone)
            ? std::string{}
            : normalize_text(chunk.text);
        const std::string_view view = (normalizer_kind_ == HfNormalizerKind::kNone)
            ? chunk.text
            : std::string_view(normalized);

        if (has_norm_added_) {
            stage2.clear();
            split_by_added_tokens(view, norm_added_buckets_, stage2);
            for (const auto& sub : stage2) {
                if (sub.added_id >= 0) {
                    out.push_back(sub.added_id);
                } else {
                    encode_plain_segment(sub.text, &out, nullptr);
                }
            }
        } else {
            encode_plain_segment(view, &out, nullptr);
        }
    }

    return out;
}

size_t HfBpeEngine::count(std::string_view text) const {
    if (text.empty()) return 0;
    size_t total = 0;

    std::vector<SplitChunk> stage1;
    if (has_unnorm_added_) {
        split_by_added_tokens(text, unnorm_added_buckets_, stage1);
    } else {
        stage1.push_back(SplitChunk{text, -1});
    }

    std::vector<SplitChunk> stage2;
    for (const auto& chunk : stage1) {
        if (chunk.added_id >= 0) {
            total += 1;
            continue;
        }
        const std::string normalized = (normalizer_kind_ == HfNormalizerKind::kNone)
            ? std::string{}
            : normalize_text(chunk.text);
        const std::string_view view = (normalizer_kind_ == HfNormalizerKind::kNone)
            ? chunk.text
            : std::string_view(normalized);

        if (has_norm_added_) {
            stage2.clear();
            split_by_added_tokens(view, norm_added_buckets_, stage2);
            for (const auto& sub : stage2) {
                if (sub.added_id >= 0) {
                    total += 1;
                } else {
                    encode_plain_segment(sub.text, nullptr, &total);
                }
            }
        } else {
            encode_plain_segment(view, nullptr, &total);
        }
    }

    return total;
}

std::string HfBpeEngine::decode(const int32_t* ids, size_t count) const {
    if (ids == nullptr || count == 0) return {};
    const auto& bl = byte_level_tables();

    std::vector<uint8_t> raw_buf;
    raw_buf.reserve(count * 4);

    for (size_t i = 0; i < count; ++i) {
        const int32_t id = ids[i];
        if (id < 0 || static_cast<size_t>(id) >= id_to_token_.size()) continue;
        const std::string& tok = id_to_token_[static_cast<size_t>(id)];
        if (tok.empty()) continue;

        const auto* bytes = reinterpret_cast<const uint8_t*>(tok.data());
        size_t pos = 0;
        while (pos < tok.size()) {
            const auto d = decode_utf8(bytes, tok.size(), pos);
            if (d.cp < bl.cp_to_byte.size() && bl.cp_to_byte[d.cp] >= 0) {
                raw_buf.push_back(static_cast<uint8_t>(bl.cp_to_byte[d.cp]));
            } else {
                for (size_t k = 0; k < d.len; ++k) raw_buf.push_back(bytes[pos + k]);
            }
            pos += d.len;
        }
    }

    std::string out;
    out.reserve(raw_buf.size());
    append_utf8_lossy(out, raw_buf.data(), raw_buf.size());
    return out;
}

}  // namespace luker::native::tokenizer

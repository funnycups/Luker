#include "bpe_engine.hpp"
#include "unicode_tables.hpp"

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <deque>
#include <limits>
#include <mutex>
#include <queue>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace luker::native::tokenizer {

namespace {

inline uint64_t hash_bytes(const uint8_t* data, size_t len) noexcept {
    // 64-bit FNV-1a followed by a splitmix64 avalanche for strong table distribution.
    uint64_t h = 14695981039346656037ull;
    for (size_t i = 0; i < len; ++i) {
        h ^= static_cast<uint64_t>(data[i]);
        h *= 1099511628211ull;
    }
    h ^= h >> 30;
    h *= 0xbf58476d1ce4e5b9ull;
    h ^= h >> 27;
    h *= 0x94d049bb133111ebull;
    h ^= h >> 31;
    return h;
}

inline int8_t base64_decode_char(unsigned char c) noexcept {
    if (c >= 'A' && c <= 'Z') return static_cast<int8_t>(c - 'A');
    if (c >= 'a' && c <= 'z') return static_cast<int8_t>(c - 'a' + 26);
    if (c >= '0' && c <= '9') return static_cast<int8_t>(c - '0' + 52);
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

bool decode_base64_into(std::string_view input, std::vector<uint8_t>& out) {
    out.clear();
    if (input.empty()) {
        return true;
    }
    out.reserve((input.size() * 3) / 4 + 3);
    uint32_t accum = 0;
    int bits = 0;
    for (char ch : input) {
        if (ch == '=') {
            break;
        }
        const int8_t val = base64_decode_char(static_cast<unsigned char>(ch));
        if (val < 0) {
            return false;
        }
        accum = (accum << 6) | static_cast<uint32_t>(val);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push_back(static_cast<uint8_t>((accum >> bits) & 0xFFu));
        }
    }
    return true;
}

bool parse_uint32(std::string_view sv, uint32_t* out) noexcept {
    if (sv.empty()) return false;
    uint64_t val = 0;
    for (char c : sv) {
        if (c < '0' || c > '9') return false;
        val = val * 10 + static_cast<uint64_t>(c - '0');
        if (val > 0xFFFFFFFEull) return false;
    }
    *out = static_cast<uint32_t>(val);
    return true;
}

struct DecodedCodepoint {
    uint32_t cp;
    size_t len;
};

inline DecodedCodepoint decode_utf8(const uint8_t* s, size_t len, size_t pos) noexcept {
    const uint8_t b0 = s[pos];
    if (b0 < 0x80u) {
        return {b0, 1};
    }
    if ((b0 & 0xE0u) == 0xC0u && pos + 1 < len) {
        const uint8_t b1 = s[pos + 1];
        if ((b1 & 0xC0u) == 0x80u) {
            const uint32_t cp = (static_cast<uint32_t>(b0 & 0x1Fu) << 6) |
                                static_cast<uint32_t>(b1 & 0x3Fu);
            if (cp >= 0x80u) {
                return {cp, 2};
            }
        }
    } else if ((b0 & 0xF0u) == 0xE0u && pos + 2 < len) {
        const uint8_t b1 = s[pos + 1];
        const uint8_t b2 = s[pos + 2];
        if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u) {
            const uint32_t cp = (static_cast<uint32_t>(b0 & 0x0Fu) << 12) |
                                (static_cast<uint32_t>(b1 & 0x3Fu) << 6) |
                                static_cast<uint32_t>(b2 & 0x3Fu);
            if (cp >= 0x800u && !(cp >= 0xD800u && cp <= 0xDFFFu)) {
                return {cp, 3};
            }
        }
    } else if ((b0 & 0xF8u) == 0xF0u && pos + 3 < len) {
        const uint8_t b1 = s[pos + 1];
        const uint8_t b2 = s[pos + 2];
        const uint8_t b3 = s[pos + 3];
        if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u && (b3 & 0xC0u) == 0x80u) {
            const uint32_t cp = (static_cast<uint32_t>(b0 & 0x07u) << 18) |
                                (static_cast<uint32_t>(b1 & 0x3Fu) << 12) |
                                (static_cast<uint32_t>(b2 & 0x3Fu) << 6) |
                                static_cast<uint32_t>(b3 & 0x3Fu);
            if (cp >= 0x10000u && cp <= 0x10FFFFu) {
                return {cp, 4};
            }
        }
    }
    return {0xFFFDu, 1};
}

inline uint8_t ascii_lower(uint8_t c) noexcept {
    return (c >= 'A' && c <= 'Z') ? static_cast<uint8_t>(c + ('a' - 'A')) : c;
}

// Matches 's|'t|'re|'ve|'m|'ll|'d (optionally ASCII case-insensitive).
inline size_t match_contraction(const uint8_t* s, size_t len, size_t pos, bool ignore_case) noexcept {
    if (pos + 1 >= len || s[pos] != '\'') {
        return 0;
    }
    const uint8_t c1 = ignore_case ? ascii_lower(s[pos + 1]) : s[pos + 1];
    if (c1 == 's' || c1 == 't' || c1 == 'm' || c1 == 'd') {
        return 2;
    }
    if (pos + 2 < len) {
        const uint8_t c2 = ignore_case ? ascii_lower(s[pos + 2]) : s[pos + 2];
        if ((c1 == 'r' && c2 == 'e') || (c1 == 'v' && c2 == 'e') || (c1 == 'l' && c2 == 'l')) {
            return 3;
        }
    }
    return 0;
}

inline bool is_letter(uint8_t mask) noexcept { return (mask & unicode::kLetter) != 0; }
inline bool is_number(uint8_t mask) noexcept { return (mask & unicode::kN) != 0; }
inline bool is_ws(uint8_t mask) noexcept { return (mask & unicode::kWS) != 0; }
inline bool is_cr_or_lf(uint32_t cp) noexcept { return cp == '\r' || cp == '\n'; }
inline bool is_not_ws_letter_num(uint8_t mask) noexcept {
    return (mask & (unicode::kWS | unicode::kLetter | unicode::kN)) == 0;
}
inline bool is_not_crlf_letter_num(uint32_t cp, uint8_t mask) noexcept {
    return !is_cr_or_lf(cp) && (mask & (unicode::kLetter | unicode::kN)) == 0;
}
inline bool is_o200k_upper(uint8_t mask) noexcept { return (mask & unicode::kO200kUpper) != 0; }
inline bool is_o200k_lower(uint8_t mask) noexcept { return (mask & unicode::kO200kLower) != 0; }

// Matches \s+(?!\S)|\s+ starting at `pos`, assuming s[pos] is whitespace.
size_t match_trailing_ws(const uint8_t* s, size_t len, size_t pos) noexcept {
    size_t cur = pos;
    size_t last_ws_start = pos;
    size_t ws_count = 0;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_ws(unicode::category_mask(d.cp))) {
            break;
        }
        last_ws_start = cur;
        cur += d.len;
        ++ws_count;
    }
    if (cur == len) {
        return cur;
    }
    if (ws_count >= 2) {
        return last_ws_start;
    }
    return cur;
}

// Pattern A: 's|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+
size_t next_piece_gpt2(const uint8_t* s, size_t len, size_t pos) noexcept {
    // 1. Contractions (case-sensitive)
    if (const size_t c = match_contraction(s, len, pos, false); c > 0) {
        return pos + c;
    }

    const auto d0 = decode_utf8(s, len, pos);
    const uint8_t m0 = unicode::category_mask(d0.cp);

    // 2. ?\p{L}+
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
        // 3. ' '\p{N}+
        if (is_number(m1)) {
            size_t cur = pos + 1 + d1.len;
            while (cur < len) {
                const auto d = decode_utf8(s, len, cur);
                if (!is_number(unicode::category_mask(d.cp))) break;
                cur += d.len;
            }
            return cur;
        }
        // 4. ' '[^\s\p{L}\p{N}]+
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

    // 3. \p{N}+
    if (is_number(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_number(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        return cur;
    }

    // 4. [^\s\p{L}\p{N}]+
    if (is_not_ws_letter_num(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        return cur;
    }

    // 5 & 6. \s+(?!\S)|\s+
    if (is_ws(m0)) {
        return match_trailing_ws(s, len, pos);
    }

    return pos + d0.len;
}

// Pattern B: (?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+
size_t next_piece_cl100k(const uint8_t* s, size_t len, size_t pos) noexcept {
    // 1. Case-insensitive contractions
    if (const size_t c = match_contraction(s, len, pos, true); c > 0) {
        return pos + c;
    }

    const auto d0 = decode_utf8(s, len, pos);
    const uint8_t m0 = unicode::category_mask(d0.cp);

    // 2. [^\r\n\p{L}\p{N}]?\p{L}+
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

    // 3. \p{N}{1,3}
    if (is_number(m0)) {
        size_t cur = pos + d0.len;
        int count = 1;
        while (count < 3 && cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_number(unicode::category_mask(d.cp))) break;
            cur += d.len;
            ++count;
        }
        return cur;
    }

    // 4.  ?[^\s\p{L}\p{N}]+[\r\n]*
    if (is_not_ws_letter_num(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        while (cur < len && (s[cur] == '\r' || s[cur] == '\n')) {
            ++cur;
        }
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
            while (cur < len && (s[cur] == '\r' || s[cur] == '\n')) {
                ++cur;
            }
            return cur;
        }
    }

    // 5. \s*[\r\n]+
    if (is_ws(m0)) {
        size_t cur = pos;
        size_t last_nl_end = 0;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_ws(unicode::category_mask(d.cp))) break;
            cur += d.len;
            if (is_cr_or_lf(d.cp)) {
                last_nl_end = cur;
            }
        }
        if (last_nl_end > 0) {
            return last_nl_end;
        }
        // 6 & 7. \s+(?!\S)|\s+
        return match_trailing_ws(s, len, pos);
    }

    return pos + d0.len;
}

// Helper for o200k branch 1: matches U* L+ (?i:contraction)? starting at `start`.
// Returns end offset (> start) on match, or 0 if no match.
size_t match_o200k_branch1_body(const uint8_t* s, size_t len, size_t start) noexcept {
    if (start >= len) return 0;

    // Scan greedy U* while tracking the end of the last character that also belongs to L.
    size_t cur = start;
    size_t last_l_in_u_end = 0;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        const uint8_t m = unicode::category_mask(d.cp);
        if (!is_o200k_upper(m)) break;
        cur += d.len;
        if (is_o200k_lower(m)) {
            last_l_in_u_end = cur;
        }
    }

    // Scan greedy L+ from `cur`.
    const size_t u_end = cur;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_o200k_lower(unicode::category_mask(d.cp))) break;
        cur += d.len;
    }

    size_t match_end = 0;
    if (cur > u_end) {
        // Matched U* followed by at least one L.
        match_end = cur;
    } else if (last_l_in_u_end > 0) {
        // Backtrack U* so the last character belonging to (U intersect L) satisfies L+.
        match_end = last_l_in_u_end;
    } else {
        return 0;
    }

    match_end += match_contraction(s, len, match_end, true);
    return match_end;
}

// Helper for o200k branch 2: matches U+ L* (?i:contraction)? starting at `start`.
// Returns end offset (> start) on match, or 0 if no match.
size_t match_o200k_branch2_body(const uint8_t* s, size_t len, size_t start) noexcept {
    if (start >= len) return 0;

    size_t cur = start;
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_o200k_upper(unicode::category_mask(d.cp))) break;
        cur += d.len;
    }
    if (cur == start) {
        return 0;
    }
    while (cur < len) {
        const auto d = decode_utf8(s, len, cur);
        if (!is_o200k_lower(unicode::category_mask(d.cp))) break;
        cur += d.len;
    }
    cur += match_contraction(s, len, cur, true);
    return cur;
}

// Pattern C (o200k_base):
// [^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+(?i:'s|'t|'re|'ve|'m|'ll|'d)?
// |[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*(?i:'s|'t|'re|'ve|'m|'ll|'d)?
// |\p{N}{1,3}
// | ?[^\s\p{L}\p{N}]+[\r\n/]*
// |\s*[\r\n]+
// |\s+(?!\S)
// |\s+
size_t next_piece_o200k(const uint8_t* s, size_t len, size_t pos) noexcept {
    const auto d0 = decode_utf8(s, len, pos);
    const uint8_t m0 = unicode::category_mask(d0.cp);
    const bool can_prefix = is_not_crlf_letter_num(d0.cp, m0);

    // Branch 1: [^\r\n\p{L}\p{N}]? U* L+ (?i:contraction)?
    if (can_prefix) {
        if (const size_t end = match_o200k_branch1_body(s, len, pos + d0.len); end > 0) {
            return end;
        }
    }
    if (const size_t end = match_o200k_branch1_body(s, len, pos); end > 0) {
        return end;
    }

    // Branch 2: [^\r\n\p{L}\p{N}]? U+ L* (?i:contraction)?
    if (can_prefix) {
        if (const size_t end = match_o200k_branch2_body(s, len, pos + d0.len); end > 0) {
            return end;
        }
    }
    if (const size_t end = match_o200k_branch2_body(s, len, pos); end > 0) {
        return end;
    }

    // Branch 3: \p{N}{1,3}
    if (is_number(m0)) {
        size_t cur = pos + d0.len;
        int count = 1;
        while (count < 3 && cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_number(unicode::category_mask(d.cp))) break;
            cur += d.len;
            ++count;
        }
        return cur;
    }

    // Branch 4:  ?[^\s\p{L}\p{N}]+[\r\n/]*
    if (is_not_ws_letter_num(m0)) {
        size_t cur = pos + d0.len;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_not_ws_letter_num(unicode::category_mask(d.cp))) break;
            cur += d.len;
        }
        while (cur < len && (s[cur] == '\r' || s[cur] == '\n' || s[cur] == '/')) {
            ++cur;
        }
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
            while (cur < len && (s[cur] == '\r' || s[cur] == '\n' || s[cur] == '/')) {
                ++cur;
            }
            return cur;
        }
    }

    // Branch 5: \s*[\r\n]+
    if (is_ws(m0)) {
        size_t cur = pos;
        size_t last_nl_end = 0;
        while (cur < len) {
            const auto d = decode_utf8(s, len, cur);
            if (!is_ws(unicode::category_mask(d.cp))) break;
            cur += d.len;
            if (is_cr_or_lf(d.cp)) {
                last_nl_end = cur;
            }
        }
        if (last_nl_end > 0) {
            return last_nl_end;
        }
        // Branch 6 & 7: \s+(?!\S)|\s+
        return match_trailing_ws(s, len, pos);
    }

    return pos + d0.len;
}

inline size_t next_piece(BpePatternKind kind, const uint8_t* s, size_t len, size_t pos) noexcept {
    switch (kind) {
        case BpePatternKind::kGpt2:
            return next_piece_gpt2(s, len, pos);
        case BpePatternKind::kCl100k:
            return next_piece_cl100k(s, len, pos);
        case BpePatternKind::kO200k:
            return next_piece_o200k(s, len, pos);
    }
    return pos + 1;
}

constexpr size_t kMaxCachedBpeEngines = 16;

struct BpeCacheEntry {
    std::string encoding_name;
    std::string pat_str;
    size_t ranks_len = 0;
    uint64_t ranks_hash = 0;
    size_t specials_count = 0;
    uint64_t specials_hash = 0;
    std::shared_ptr<const BpeEngine> engine;
};

uint64_t hash_special_tokens(const std::unordered_map<std::string, uint32_t>& special_tokens) noexcept {
    uint64_t acc = 0;
    for (const auto& [tok, id] : special_tokens) {
        uint64_t h = hash_bytes(reinterpret_cast<const uint8_t*>(tok.data()), tok.size());
        uint64_t mixed_id = (static_cast<uint64_t>(id) + 0x9e3779b97f4a7c15ull) * 0xbf58476d1ce4e5b9ull;
        mixed_id ^= mixed_id >> 29;
        acc ^= (h + mixed_id);
    }
    return acc;
}

std::mutex& engine_cache_mutex() {
    static std::mutex m;
    return m;
}

std::deque<BpeCacheEntry>& engine_cache() {
    static std::deque<BpeCacheEntry> cache;
    return cache;
}

}  // namespace

BpePatternKind BpeEngine::detect_pattern_kind(
    std::string_view encoding_name,
    std::string_view pat_str) {
    if (encoding_name == "o200k_base") return BpePatternKind::kO200k;
    if (encoding_name == "cl100k_base") return BpePatternKind::kCl100k;
    if (encoding_name == "p50k_base" || encoding_name == "p50k_edit" ||
        encoding_name == "r50k_base" || encoding_name == "gpt2") {
        return BpePatternKind::kGpt2;
    }
    if (pat_str.find("\\p{Lu}") != std::string_view::npos) {
        return BpePatternKind::kO200k;
    }
    if (pat_str.find("(?i:'s") != std::string_view::npos) {
        return BpePatternKind::kCl100k;
    }
    if (pat_str.find("'s|'t|'re") != std::string_view::npos) {
        return BpePatternKind::kGpt2;
    }
    throw std::invalid_argument(
        "Unsupported BPE pre-tokenization pattern for encoding: " + std::string(encoding_name));
}

std::shared_ptr<const BpeEngine> BpeEngine::create(
    std::string_view encoding_name,
    std::string_view bpe_ranks,
    const std::unordered_map<std::string, uint32_t>& special_tokens,
    std::string_view pat_str) {
    auto engine = std::make_shared<BpeEngine>();
    engine->pattern_kind_ = detect_pattern_kind(encoding_name, pat_str);
    engine->single_byte_ranks_.fill(kEmptyRank);
    engine->token_arena_.reserve(bpe_ranks.size());

    struct ParsedEntry {
        uint32_t offset;
        uint32_t len;
        uint32_t rank;
    };
    std::vector<ParsedEntry> entries;
    entries.reserve(bpe_ranks.size() / 8 + 256);

    uint32_t max_rank = 0;
    std::vector<uint8_t> decoded;
    decoded.reserve(64);

    size_t pos = 0;
    const size_t n = bpe_ranks.size();
    while (pos < n) {
        size_t line_end = bpe_ranks.find('\n', pos);
        if (line_end == std::string_view::npos) {
            line_end = n;
        }
        std::string_view line = bpe_ranks.substr(pos, line_end - pos);
        pos = line_end + 1;
        while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) {
            line.remove_suffix(1);
        }
        if (line.empty()) {
            continue;
        }

        if (line.size() >= 2 && line[0] == '!' && line[1] == ' ') {
            // Compressed tiktoken format: "! <offset> <b64_0> <b64_1> ..."
            size_t cursor = 2;
            while (cursor < line.size() && line[cursor] == ' ') ++cursor;
            const size_t off_end = line.find(' ', cursor);
            if (off_end == std::string_view::npos) {
                continue;
            }
            uint32_t base_rank = 0;
            if (!parse_uint32(line.substr(cursor, off_end - cursor), &base_rank)) {
                throw std::invalid_argument("Invalid rank offset in compressed BPE ranks table");
            }
            uint64_t rank64 = base_rank;
            cursor = off_end + 1;
            while (cursor < line.size()) {
                while (cursor < line.size() && line[cursor] == ' ') ++cursor;
                if (cursor >= line.size()) break;
                if (rank64 >= kEmptyRank) {
                    throw std::invalid_argument("Rank overflow in compressed BPE ranks table");
                }
                size_t tok_end = line.find(' ', cursor);
                if (tok_end == std::string_view::npos) tok_end = line.size();
                const std::string_view b64 = line.substr(cursor, tok_end - cursor);
                cursor = tok_end;
                if (!decode_base64_into(b64, decoded)) {
                    throw std::invalid_argument("Invalid base64 token in compressed BPE ranks table");
                }
                if (engine->token_arena_.size() + decoded.size() > std::numeric_limits<uint32_t>::max()) {
                    throw std::invalid_argument("BPE token arena exceeds uint32 capacity");
                }
                const uint32_t rank = static_cast<uint32_t>(rank64);
                const uint32_t arena_offset = static_cast<uint32_t>(engine->token_arena_.size());
                engine->token_arena_.insert(engine->token_arena_.end(), decoded.begin(), decoded.end());
                entries.push_back(ParsedEntry{arena_offset, static_cast<uint32_t>(decoded.size()), rank});
                if (rank > max_rank) max_rank = rank;
                ++rank64;
            }
        } else {
            // Standard tiktoken format: "<b64> <rank>"
            const size_t sp = line.find(' ');
            if (sp == std::string_view::npos) {
                throw std::invalid_argument("Malformed BPE rank line: expected '<base64> <rank>'");
            }
            const std::string_view b64 = line.substr(0, sp);
            size_t rstart = sp + 1;
            while (rstart < line.size() && line[rstart] == ' ') ++rstart;
            uint32_t rank = 0;
            if (!parse_uint32(line.substr(rstart), &rank) || !decode_base64_into(b64, decoded)) {
                throw std::invalid_argument("Invalid base64 or rank in BPE ranks table");
            }
            if (engine->token_arena_.size() + decoded.size() > std::numeric_limits<uint32_t>::max()) {
                throw std::invalid_argument("BPE token arena exceeds uint32 capacity");
            }
            const uint32_t arena_offset = static_cast<uint32_t>(engine->token_arena_.size());
            engine->token_arena_.insert(engine->token_arena_.end(), decoded.begin(), decoded.end());
            entries.push_back(ParsedEntry{arena_offset, static_cast<uint32_t>(decoded.size()), rank});
            if (rank > max_rank) max_rank = rank;
        }
    }

    if (entries.empty()) {
        throw std::invalid_argument("BPE ranks table is empty");
    }

    const size_t max_dense_rank = entries.size() * 2 + 65536;
    if (static_cast<size_t>(max_rank) > max_dense_rank) {
        throw std::invalid_argument("BPE ranks table IDs are excessively sparse");
    }

    engine->vocab_count_ = entries.size();
    engine->id_to_slice_.assign(static_cast<size_t>(max_rank) + 1, Slice{0, kEmptyRank});

    // Size open-addressed hash table to next power of 2 >= 2 * entries.size()
    size_t table_size = 1024;
    while (table_size < entries.size() * 2) {
        table_size <<= 1;
    }
    engine->rank_table_.assign(table_size, HashSlot{0, kEmptyRank});
    engine->rank_mask_ = table_size - 1;

    const uint8_t* arena = engine->token_arena_.data();
    for (const auto& entry : entries) {
        engine->id_to_slice_[entry.rank] = Slice{entry.offset, entry.len};
        if (entry.len == 1) {
            engine->single_byte_ranks_[arena[entry.offset]] = entry.rank;
        }
        const uint64_t h = hash_bytes(arena + entry.offset, entry.len);
        size_t idx = static_cast<size_t>(h) & engine->rank_mask_;
        while (engine->rank_table_[idx].rank != kEmptyRank) {
            idx = (idx + 1) & engine->rank_mask_;
        }
        engine->rank_table_[idx] = HashSlot{h, entry.rank};
    }

    engine->special_tokens_ = special_tokens;
    engine->sorted_special_tokens_.reserve(special_tokens.size());
    for (const auto& [tok, id] : special_tokens) {
        engine->inverse_special_tokens_[id] = tok;
        if (!tok.empty()) {
            engine->sorted_special_tokens_.push_back(tok);
        }
    }
    std::sort(engine->sorted_special_tokens_.begin(), engine->sorted_special_tokens_.end(),
              [](const std::string& a, const std::string& b) {
                  return a.size() > b.size();
              });

    return engine;
}

std::shared_ptr<const BpeEngine> BpeEngine::get_or_create_cached(
    const std::string& encoding_name,
    std::string_view bpe_ranks,
    const std::unordered_map<std::string, uint32_t>& special_tokens,
    std::string_view pat_str) {
    const uint64_t ranks_hash = hash_bytes(
        reinterpret_cast<const uint8_t*>(bpe_ranks.data()),
        bpe_ranks.size());
    const uint64_t specials_hash = hash_special_tokens(special_tokens);

    auto matches_key = [&](const BpeCacheEntry& e) noexcept {
        return e.encoding_name == encoding_name
            && e.pat_str == pat_str
            && e.ranks_len == bpe_ranks.size()
            && e.ranks_hash == ranks_hash
            && e.specials_count == special_tokens.size()
            && e.specials_hash == specials_hash;
    };

    {
        std::lock_guard<std::mutex> lock(engine_cache_mutex());
        auto& cache = engine_cache();
        for (auto it = cache.begin(); it != cache.end(); ++it) {
            if (matches_key(*it)) {
                auto found = it->engine;
                BpeCacheEntry moved = std::move(*it);
                cache.erase(it);
                cache.push_back(std::move(moved));
                return found;
            }
        }
    }
    auto created = create(encoding_name, bpe_ranks, special_tokens, pat_str);
    {
        std::lock_guard<std::mutex> lock(engine_cache_mutex());
        auto& cache = engine_cache();
        for (auto it = cache.begin(); it != cache.end(); ++it) {
            if (matches_key(*it)) {
                return it->engine;
            }
        }
        if (cache.size() >= kMaxCachedBpeEngines) {
            cache.pop_front();
        }
        cache.push_back(BpeCacheEntry{
            encoding_name,
            std::string(pat_str),
            bpe_ranks.size(),
            ranks_hash,
            special_tokens.size(),
            specials_hash,
            created,
        });
        return created;
    }
}

size_t BpeEngine::estimated_memory_bytes() const noexcept {
    size_t total = sizeof(BpeEngine);
    total += token_arena_.capacity() * sizeof(uint8_t);
    total += id_to_slice_.capacity() * sizeof(Slice);
    total += rank_table_.capacity() * sizeof(HashSlot);
    for (const auto& [tok, _] : special_tokens_) {
        total += sizeof(std::string) + tok.capacity() + 32;
    }
    return total;
}

uint32_t BpeEngine::lookup_rank(const uint8_t* data, size_t len) const noexcept {
    if (len == 1) {
        return single_byte_ranks_[data[0]];
    }
    const uint64_t h = hash_bytes(data, len);
    const uint8_t* arena = token_arena_.data();
    size_t idx = static_cast<size_t>(h) & rank_mask_;
    while (true) {
        const HashSlot slot = rank_table_[idx];
        if (slot.rank == kEmptyRank) {
            return kEmptyRank;
        }
        if (slot.hash == h) {
            const Slice sl = id_to_slice_[slot.rank];
            if (sl.len == len && std::memcmp(arena + sl.offset, data, len) == 0) {
                return slot.rank;
            }
        }
        idx = (idx + 1) & rank_mask_;
    }
}

void BpeEngine::encode_piece_into(
    const uint8_t* data,
    size_t len,
    std::vector<uint32_t>& out) const {
    if (len == 0) return;
    if (len == 1) {
        const uint32_t r = single_byte_ranks_[data[0]];
        if (r != kEmptyRank) out.push_back(r);
        return;
    }
    if (const uint32_t whole = lookup_rank(data, len); whole != kEmptyRank) {
        out.push_back(whole);
        return;
    }

    // Fast path for normal-length pieces: compact array merge (mirrors tiktoken Rust byte_pair_merge).
    if (len <= 256) {
        struct Part {
            uint32_t start;
            uint32_t rank;
        };
        Part parts[257];
        size_t count = len + 1;
        uint32_t min_rank = kEmptyRank;
        size_t min_idx = 0;

        for (size_t i = 0; i < len - 1; ++i) {
            const uint32_t r = lookup_rank(data + i, 2);
            parts[i] = Part{static_cast<uint32_t>(i), r};
            if (r < min_rank) {
                min_rank = r;
                min_idx = i;
            }
        }
        parts[len - 1] = Part{static_cast<uint32_t>(len - 1), kEmptyRank};
        parts[len] = Part{static_cast<uint32_t>(len), kEmptyRank};

        auto get_pair_rank = [&](size_t idx) noexcept -> uint32_t {
            if (idx + 3 < count) {
                return lookup_rank(data + parts[idx].start,
                                   parts[idx + 3].start - parts[idx].start);
            }
            return kEmptyRank;
        };

        while (min_rank != kEmptyRank) {
            const size_t i = min_idx;
            if (i > 0) {
                parts[i - 1].rank = get_pair_rank(i - 1);
            }
            parts[i].rank = get_pair_rank(i);
            // Remove parts[i + 1]
            std::memmove(&parts[i + 1], &parts[i + 2], (count - i - 2) * sizeof(Part));
            --count;

            min_rank = kEmptyRank;
            min_idx = 0;
            for (size_t j = 0; j + 2 < count; ++j) {
                if (parts[j].rank < min_rank) {
                    min_rank = parts[j].rank;
                    min_idx = j;
                }
            }
        }

        for (size_t i = 0; i + 1 < count; ++i) {
            const uint32_t r = lookup_rank(data + parts[i].start,
                                           parts[i + 1].start - parts[i].start);
            if (r != kEmptyRank) out.push_back(r);
        }
        return;
    }

    // Large-piece O(N log N) path: doubly linked list + min-heap producing identical merge order.
    struct Node {
        uint32_t start;
        uint32_t len;
        int32_t prev;
        int32_t next;
        bool alive;
    };
    struct HeapItem {
        uint32_t rank;
        uint32_t start;
        int32_t left;
        int32_t right;
        uint32_t merged_len;
        bool operator>(const HeapItem& other) const noexcept {
            if (rank != other.rank) return rank > other.rank;
            return start > other.start;
        }
    };

    std::vector<Node> nodes(len);
    for (size_t i = 0; i < len; ++i) {
        nodes[i] = Node{
            static_cast<uint32_t>(i),
            1u,
            static_cast<int32_t>(i) - 1,
            (i + 1 < len) ? static_cast<int32_t>(i + 1) : -1,
            true,
        };
    }

    std::priority_queue<HeapItem, std::vector<HeapItem>, std::greater<HeapItem>> heap;
    auto push_pair = [&](int32_t l, int32_t r) {
        if (l < 0 || r < 0) return;
        const uint32_t merged_len = nodes[l].len + nodes[r].len;
        const uint32_t rank = lookup_rank(data + nodes[l].start, merged_len);
        if (rank != kEmptyRank) {
            heap.push(HeapItem{rank, nodes[l].start, l, r, merged_len});
        }
    };

    for (size_t i = 0; i + 1 < len; ++i) {
        push_pair(static_cast<int32_t>(i), static_cast<int32_t>(i + 1));
    }

    while (!heap.empty()) {
        const HeapItem top = heap.top();
        heap.pop();
        Node& left = nodes[top.left];
        Node& right = nodes[top.right];
        if (!left.alive || !right.alive || left.next != top.right ||
            left.len + right.len != top.merged_len) {
            continue;
        }
        left.len = top.merged_len;
        left.next = right.next;
        right.alive = false;
        if (right.next >= 0) {
            nodes[right.next].prev = top.left;
        }
        push_pair(left.prev, top.left);
        push_pair(top.left, left.next);
    }

    for (int32_t cur = 0; cur >= 0; cur = nodes[cur].next) {
        const uint32_t r = lookup_rank(data + nodes[cur].start, nodes[cur].len);
        if (r != kEmptyRank) out.push_back(r);
    }
}

size_t BpeEngine::count_piece(const uint8_t* data, size_t len) const {
    if (len == 0) return 0;
    if (len == 1) return single_byte_ranks_[data[0]] != kEmptyRank ? 1 : 0;
    if (lookup_rank(data, len) != kEmptyRank) return 1;
    std::vector<uint32_t> tmp;
    tmp.reserve(len);
    encode_piece_into(data, len, tmp);
    return tmp.size();
}

void BpeEngine::encode_ordinary_range(
    std::string_view text,
    std::vector<uint32_t>& out) const {
    const auto* s = reinterpret_cast<const uint8_t*>(text.data());
    const size_t len = text.size();
    size_t pos = 0;
    while (pos < len) {
        const size_t end = next_piece(pattern_kind_, s, len, pos);
        encode_piece_into(s + pos, end - pos, out);
        pos = end;
    }
}

std::vector<uint32_t> BpeEngine::encode_ordinary(std::string_view text) const {
    std::vector<uint32_t> out;
    out.reserve(text.size() / 3 + 8);
    encode_ordinary_range(text, out);
    return out;
}

size_t BpeEngine::count_ordinary(std::string_view text) const {
    const auto* s = reinterpret_cast<const uint8_t*>(text.data());
    const size_t len = text.size();
    size_t pos = 0;
    size_t count = 0;
    while (pos < len) {
        const size_t end = next_piece(pattern_kind_, s, len, pos);
        count += count_piece(s + pos, end - pos);
        pos = end;
    }
    return count;
}

std::vector<uint32_t> BpeEngine::encode(
    std::string_view text,
    const SpecialTokenPolicy& policy) const {
    struct Candidate {
        std::string_view tok;
        uint32_t id = 0;
        bool is_allowed = false;
        bool is_disallowed = false;
        size_t next_pos = 0;
    };

    std::vector<Candidate> candidates;
    candidates.reserve(sorted_special_tokens_.size() + policy.disallowed.size());

    for (const auto& tok : sorted_special_tokens_) {
        const bool is_allowed = policy.allow_all || (policy.allowed.find(tok) != policy.allowed.end());
        const bool is_disallowed = policy.disallow_all
            ? !is_allowed
            : (policy.disallowed.find(tok) != policy.disallowed.end());
        if (!is_allowed && !is_disallowed) {
            continue;
        }
        const size_t first_pos = text.find(tok);
        if (first_pos == std::string_view::npos) {
            continue;
        }
        candidates.push_back(Candidate{
            tok,
            special_tokens_.at(tok),
            is_allowed,
            is_disallowed,
            first_pos,
        });
    }

    if (!policy.disallow_all) {
        for (const auto& tok : policy.disallowed) {
            if (!tok.empty() && special_tokens_.find(tok) == special_tokens_.end()) {
                const size_t first_pos = text.find(tok);
                if (first_pos != std::string_view::npos) {
                    candidates.push_back(Candidate{tok, 0, false, true, first_pos});
                }
            }
        }
    }

    if (candidates.empty()) {
        return encode_ordinary(text);
    }

    std::vector<uint32_t> out;
    out.reserve(text.size() / 3 + 8);
    size_t start = 0;
    while (start < text.size()) {
        size_t best_pos = std::string_view::npos;
        const Candidate* best = nullptr;
        for (auto& cand : candidates) {
            if (cand.next_pos == std::string_view::npos) {
                continue;
            }
            if (cand.next_pos < start) {
                cand.next_pos = text.find(cand.tok, start);
                if (cand.next_pos == std::string_view::npos) {
                    continue;
                }
            }
            if (cand.next_pos < best_pos
                || (cand.next_pos == best_pos && best != nullptr && cand.tok.size() > best->tok.size())) {
                best_pos = cand.next_pos;
                best = &cand;
            }
        }

        if (best == nullptr) {
            encode_ordinary_range(text.substr(start), out);
            break;
        }
        if (best->is_disallowed) {
            throw DisallowedSpecialTokenError(
                "Encountered text corresponding to disallowed special token '" +
                std::string(best->tok) + "'.");
        }
        if (best_pos > start) {
            encode_ordinary_range(text.substr(start, best_pos - start), out);
        }
        out.push_back(best->id);
        start = best_pos + best->tok.size();
    }
    return out;
}

std::vector<uint8_t> BpeEngine::decode(const uint32_t* tokens, size_t count) const {
    std::vector<uint8_t> out;
    out.reserve(count * 4);
    const uint8_t* arena = token_arena_.data();
    for (size_t i = 0; i < count; ++i) {
        const uint32_t id = tokens[i];
        if (id < id_to_slice_.size() && id_to_slice_[id].len != kEmptyRank) {
            const Slice sl = id_to_slice_[id];
            out.insert(out.end(), arena + sl.offset, arena + sl.offset + sl.len);
            continue;
        }
        auto it = inverse_special_tokens_.find(id);
        if (it != inverse_special_tokens_.end()) {
            const auto& s = it->second;
            out.insert(out.end(),
                       reinterpret_cast<const uint8_t*>(s.data()),
                       reinterpret_cast<const uint8_t*>(s.data()) + s.size());
            continue;
        }
        throw std::out_of_range("Unknown BPE token id: " + std::to_string(id));
    }
    return out;
}

}  // namespace luker::native::tokenizer

#include "sentencepiece_engine.hpp"
#include "luker_native/platform_fs.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <limits>
#include <queue>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace luker::native::tokenizer {

namespace {

// UTF-8 encoding of U+2581 LOWER ONE EIGHTH BLOCK ("▁")
constexpr std::string_view kSpaceSymbol = "\xE2\x96\x81";

// ---------------------------------------------------------------------------
// Minimal zero-dependency Protobuf wire reader (proto2/proto3 binary wire)
// ---------------------------------------------------------------------------
struct ProtoReader {
    const uint8_t* data;
    size_t size;
    size_t pos = 0;

    bool eof() const noexcept { return pos >= size; }

    bool read_varint(uint64_t* out) noexcept {
        uint64_t result = 0;
        int shift = 0;
        while (pos < size && shift < 64) {
            const uint8_t b = data[pos++];
            result |= static_cast<uint64_t>(b & 0x7Fu) << shift;
            if ((b & 0x80u) == 0) {
                *out = result;
                return true;
            }
            shift += 7;
        }
        return false;
    }

    bool read_fixed32(uint32_t* out) noexcept {
        if (pos + 4 > size) return false;
        uint32_t v = 0;
        std::memcpy(&v, data + pos, 4);
        pos += 4;
        *out = v;
        return true;
    }

    bool read_fixed64(uint64_t* out) noexcept {
        if (pos + 8 > size) return false;
        uint64_t v = 0;
        std::memcpy(&v, data + pos, 8);
        pos += 8;
        *out = v;
        return true;
    }

    bool read_bytes(const uint8_t** ptr, size_t* len) noexcept {
        uint64_t n = 0;
        if (!read_varint(&n) || n > size - pos) return false;
        *ptr = data + pos;
        *len = static_cast<size_t>(n);
        pos += *len;
        return true;
    }

    bool skip_field(uint32_t wire_type) noexcept {
        uint64_t dummy64 = 0;
        uint32_t dummy32 = 0;
        const uint8_t* ptr = nullptr;
        size_t len = 0;
        switch (wire_type) {
            case 0: return read_varint(&dummy64);
            case 1: return read_fixed64(&dummy64);
            case 2: return read_bytes(&ptr, &len);
            case 5: return read_fixed32(&dummy32);
            default: return false;
        }
    }
};

inline size_t utf8_char_len(const uint8_t* s, size_t len, size_t pos) noexcept {
    const uint8_t b0 = s[pos];
    if (b0 < 0x80u) return 1;
    if ((b0 & 0xE0u) == 0xC0u && pos + 1 < len && (s[pos + 1] & 0xC0u) == 0x80u) return 2;
    if ((b0 & 0xF0u) == 0xE0u && pos + 2 < len &&
        (s[pos + 1] & 0xC0u) == 0x80u && (s[pos + 2] & 0xC0u) == 0x80u) return 3;
    if ((b0 & 0xF8u) == 0xF0u && pos + 3 < len &&
        (s[pos + 1] & 0xC0u) == 0x80u && (s[pos + 2] & 0xC0u) == 0x80u &&
        (s[pos + 3] & 0xC0u) == 0x80u) return 4;
    return 1;
}

inline int hex_digit(char c) noexcept {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

// Parses byte token format `<0xHH>` -> 0..255, or -1 if not a byte piece.
inline int parse_byte_piece(std::string_view piece) noexcept {
    if (piece.size() != 6) return -1;
    if (piece[0] != '<' || piece[1] != '0' || (piece[2] != 'x' && piece[2] != 'X') || piece[5] != '>') {
        return -1;
    }
    const int hi = hex_digit(piece[3]);
    const int lo = hex_digit(piece[4]);
    if (hi < 0 || lo < 0) return -1;
    return (hi << 4) | lo;
}

// Flushes raw UTF-8 bytes into `out`, replacing invalid byte sequences with U+FFFD
// (matches SentencePiece's UTF-8 decoder for <0xHH> byte fallback tokens).
void flush_utf8_bytes(std::vector<uint8_t>& buf, std::string& out) {
    if (buf.empty()) return;
    const uint8_t* s = buf.data();
    const size_t n = buf.size();
    size_t pos = 0;
    while (pos < n) {
        const uint8_t b0 = s[pos];
        if (b0 < 0x80u) {
            out.push_back(static_cast<char>(b0));
            pos += 1;
            continue;
        }
        if ((b0 & 0xE0u) == 0xC0u && pos + 1 < n) {
            const uint8_t b1 = s[pos + 1];
            if ((b1 & 0xC0u) == 0x80u) {
                const uint32_t cp = (static_cast<uint32_t>(b0 & 0x1Fu) << 6) |
                                    static_cast<uint32_t>(b1 & 0x3Fu);
                if (cp >= 0x80u) {
                    out.append(reinterpret_cast<const char*>(s + pos), 2);
                    pos += 2;
                    continue;
                }
            }
        } else if ((b0 & 0xF0u) == 0xE0u && pos + 2 < n) {
            const uint8_t b1 = s[pos + 1];
            const uint8_t b2 = s[pos + 2];
            if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u) {
                const uint32_t cp = (static_cast<uint32_t>(b0 & 0x0Fu) << 12) |
                                    (static_cast<uint32_t>(b1 & 0x3Fu) << 6) |
                                    static_cast<uint32_t>(b2 & 0x3Fu);
                if (cp >= 0x800u && !(cp >= 0xD800u && cp <= 0xDFFFu)) {
                    out.append(reinterpret_cast<const char*>(s + pos), 3);
                    pos += 3;
                    continue;
                }
            }
        } else if ((b0 & 0xF8u) == 0xF0u && pos + 3 < n) {
            const uint8_t b1 = s[pos + 1];
            const uint8_t b2 = s[pos + 2];
            const uint8_t b3 = s[pos + 3];
            if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u && (b3 & 0xC0u) == 0x80u) {
                const uint32_t cp = (static_cast<uint32_t>(b0 & 0x07u) << 18) |
                                    (static_cast<uint32_t>(b1 & 0x3Fu) << 12) |
                                    (static_cast<uint32_t>(b2 & 0x3Fu) << 6) |
                                    static_cast<uint32_t>(b3 & 0x3Fu);
                if (cp >= 0x10000u && cp <= 0x10FFFFu) {
                    out.append(reinterpret_cast<const char*>(s + pos), 4);
                    pos += 4;
                    continue;
                }
            }
        }
        // Invalid UTF-8 byte -> replacement character U+FFFD
        out.append("\xEF\xBF\xBD", 3);
        pos += 1;
    }
    buf.clear();
}

void replace_space_symbol(std::string_view src, std::string& dst) {
    size_t pos = 0;
    while (pos < src.size()) {
        const size_t found = src.find(kSpaceSymbol, pos);
        if (found == std::string_view::npos) {
            dst.append(src.data() + pos, src.size() - pos);
            break;
        }
        dst.append(src.data() + pos, found - pos);
        dst.push_back(' ');
        pos = found + kSpaceSymbol.size();
    }
}

}  // namespace

// ---------------------------------------------------------------------------
// PrecompiledCharsMap (Darts Double-Array Trie used by SentencePiece)
// ---------------------------------------------------------------------------
bool SentencePieceEngine::PrecompiledCharsMap::load(const uint8_t* data, size_t len) {
    trie_array.clear();
    normalized_pool.clear();
    if (len == 0) return true;
    if (len < 4) return false;
    uint32_t trie_blob_size = 0;
    std::memcpy(&trie_blob_size, data, 4);
    if (trie_blob_size == 0 || (trie_blob_size % 4) != 0 || 4u + trie_blob_size > len) {
        return false;
    }
    const size_t num_units = trie_blob_size / 4u;
    trie_array.resize(num_units);
    std::memcpy(trie_array.data(), data + 4, trie_blob_size);
    normalized_pool.assign(reinterpret_cast<const char*>(data + 4 + trie_blob_size),
                           len - 4 - trie_blob_size);
    return true;
}

bool SentencePieceEngine::PrecompiledCharsMap::lookup_prefix(
    std::string_view input,
    size_t* consumed_len,
    std::string_view* replacement) const noexcept {
    if (trie_array.empty() || input.empty()) return false;

    // Darts-clone DoubleArray unit layout:
    //   has_leaf(u): (u >> 8) & 1
    //   value(u):    u & 0x7FFFFFFFu (stored in child node at offset ^ 0 when has_leaf)
    //   label(u):    u & ((1u << 31) | 0xFFu)
    //   offset(u):   ((u >> 10) << ((u & (1u << 9)) >> 6))
    auto unit_offset = [](uint32_t u) noexcept -> uint32_t {
        return (u >> 10) << ((u & (1u << 9)) >> 6);
    };
    auto unit_has_leaf = [](uint32_t u) noexcept -> bool {
        return ((u >> 8) & 1u) != 0;
    };
    auto unit_label = [](uint32_t u) noexcept -> uint32_t {
        return u & ((1u << 31) | 0xFFu);
    };
    auto unit_value = [](uint32_t u) noexcept -> uint32_t {
        return u & 0x7FFFFFFFu;
    };

    const size_t n = trie_array.size();
    uint32_t node_pos = 0;
    uint32_t unit = trie_array[node_pos];
    node_pos ^= unit_offset(unit);

    size_t best_len = 0;
    uint32_t best_val = 0;
    bool found = false;

    for (size_t i = 0; i < input.size(); ++i) {
        const uint8_t ch = static_cast<uint8_t>(input[i]);
        if (ch == 0) break;
        node_pos ^= ch;
        if (node_pos >= n) break;
        unit = trie_array[node_pos];
        if (unit_label(unit) != ch) break;
        node_pos ^= unit_offset(unit);
        if (unit_has_leaf(unit)) {
            if (node_pos < n) {
                best_val = unit_value(trie_array[node_pos]);
                best_len = i + 1;
                found = true;
            }
        }
    }

    if (!found || best_val >= normalized_pool.size()) {
        return false;
    }
    const char* start = normalized_pool.data() + best_val;
    const size_t max_rem = normalized_pool.size() - best_val;
    const void* nul = std::memchr(start, '\0', max_rem);
    const size_t rep_len = nul
        ? static_cast<size_t>(static_cast<const char*>(nul) - start)
        : max_rem;
    *consumed_len = best_len;
    *replacement = std::string_view(start, rep_len);
    return true;
}

struct SentencePieceEngine::TokenSink {
    std::vector<int32_t>* ids = nullptr;
    std::vector<std::string>* pieces = nullptr;
    size_t count = 0;
    bool prev_collapsed_unk = false;
};

// ---------------------------------------------------------------------------
// Model loading
// ---------------------------------------------------------------------------
std::shared_ptr<const SentencePieceEngine> SentencePieceEngine::load_from_file(
    const std::string& file_path) {
    std::error_code ec;
    if (std::filesystem::is_directory(platform::utf8_to_fs_path(file_path), ec)) {
        throw std::runtime_error("SentencePiece model path is a directory: " + file_path);
    }
    std::FILE* fp = platform::fopen_utf8(file_path, "rb");
    if (fp == nullptr) {
        throw std::runtime_error("Failed to open SentencePiece model file: " + file_path);
    }
    const int64_t size = platform::file_size_of_fp(fp);
    if (size <= 0) {
        std::fclose(fp);
        throw std::runtime_error("SentencePiece model file is empty: " + file_path);
    }
    std::vector<uint8_t> bytes(static_cast<size_t>(size));
    const size_t got = std::fread(bytes.data(), 1, bytes.size(), fp);
    const bool had_err = std::ferror(fp) != 0;
    std::fclose(fp);
    if (had_err || got != bytes.size()) {
        throw std::runtime_error("Failed to read SentencePiece model file: " + file_path);
    }
    return load_from_bytes(bytes.data(), bytes.size());
}

std::shared_ptr<const SentencePieceEngine> SentencePieceEngine::load_from_bytes(
    const uint8_t* data,
    size_t len) {
    if (data == nullptr || len == 0) {
        throw std::invalid_argument("SentencePiece model buffer is empty");
    }

    auto engine = std::make_shared<SentencePieceEngine>();
    engine->byte_piece_ids_.fill(-1);

    ProtoReader top{data, len, 0};
    while (!top.eof()) {
        uint64_t tag = 0;
        if (!top.read_varint(&tag)) {
            throw std::invalid_argument("Corrupted SentencePiece ModelProto tag");
        }
        const uint32_t field = static_cast<uint32_t>(tag >> 3);
        const uint32_t wire = static_cast<uint32_t>(tag & 7u);

        if (field == 1 && wire == 2) {
            const uint8_t* sub_ptr = nullptr;
            size_t sub_len = 0;
            if (!top.read_bytes(&sub_ptr, &sub_len)) {
                throw std::invalid_argument("Corrupted SentencePiece piece submessage");
            }
            Piece piece;
            ProtoReader pr{sub_ptr, sub_len, 0};
            while (!pr.eof()) {
                uint64_t ptag = 0;
                if (!pr.read_varint(&ptag)) {
                    throw std::invalid_argument("Corrupted SentencePiece piece tag");
                }
                const uint32_t pfield = static_cast<uint32_t>(ptag >> 3);
                const uint32_t pwire = static_cast<uint32_t>(ptag & 7u);
                if (pfield == 1 && pwire == 2) {
                    const uint8_t* sp = nullptr;
                    size_t sl = 0;
                    if (!pr.read_bytes(&sp, &sl)) {
                        throw std::invalid_argument("Corrupted SentencePiece piece string");
                    }
                    piece.text.assign(reinterpret_cast<const char*>(sp), sl);
                } else if (pfield == 2 && pwire == 5) {
                    uint32_t bits = 0;
                    if (!pr.read_fixed32(&bits)) {
                        throw std::invalid_argument("Corrupted SentencePiece piece score");
                    }
                    std::memcpy(&piece.score, &bits, sizeof(float));
                } else if (pfield == 3 && pwire == 0) {
                    uint64_t tv = 0;
                    if (!pr.read_varint(&tv)) {
                        throw std::invalid_argument("Corrupted SentencePiece piece type");
                    }
                    piece.type = static_cast<SpPieceType>(tv);
                } else {
                    if (!pr.skip_field(pwire)) {
                        throw std::invalid_argument("Corrupted SentencePiece piece field");
                    }
                }
            }
            engine->pieces_.push_back(std::move(piece));
        } else if (field == 2 && wire == 2) {
            // TrainerSpec
            const uint8_t* sub_ptr = nullptr;
            size_t sub_len = 0;
            if (!top.read_bytes(&sub_ptr, &sub_len)) {
                throw std::invalid_argument("Corrupted SentencePiece TrainerSpec");
            }
            ProtoReader tr{sub_ptr, sub_len, 0};
            while (!tr.eof()) {
                uint64_t ttag = 0;
                if (!tr.read_varint(&ttag)) {
                    throw std::invalid_argument("Corrupted TrainerSpec tag");
                }
                const uint32_t tfield = static_cast<uint32_t>(ttag >> 3);
                const uint32_t twire = static_cast<uint32_t>(ttag & 7u);
                if (twire == 0) {
                    uint64_t v = 0;
                    if (!tr.read_varint(&v)) throw std::invalid_argument("Corrupted TrainerSpec varint");
                    switch (tfield) {
                        case 3: engine->model_type_ = static_cast<SpModelType>(v); break;
                        case 35: engine->byte_fallback_ = (v != 0); break;
                        case 40: engine->unk_id_ = static_cast<int32_t>(v); break;
                        case 41: engine->bos_id_ = static_cast<int32_t>(v); break;
                        case 42: engine->eos_id_ = static_cast<int32_t>(v); break;
                        case 43: engine->pad_id_ = static_cast<int32_t>(v); break;
                        case 50: engine->treat_whitespace_as_suffix_ = (v != 0); break;
                        default: break;
                    }
                } else if (tfield == 44 && twire == 2) {
                    const uint8_t* sp = nullptr;
                    size_t sl = 0;
                    if (!tr.read_bytes(&sp, &sl)) throw std::invalid_argument("Corrupted unk_surface");
                    engine->unk_surface_.assign(reinterpret_cast<const char*>(sp), sl);
                } else {
                    if (!tr.skip_field(twire)) throw std::invalid_argument("Corrupted TrainerSpec field");
                }
            }
        } else if (field == 3 && wire == 2) {
            // NormalizerSpec
            const uint8_t* sub_ptr = nullptr;
            size_t sub_len = 0;
            if (!top.read_bytes(&sub_ptr, &sub_len)) {
                throw std::invalid_argument("Corrupted SentencePiece NormalizerSpec");
            }
            ProtoReader nr{sub_ptr, sub_len, 0};
            while (!nr.eof()) {
                uint64_t ntag = 0;
                if (!nr.read_varint(&ntag)) {
                    throw std::invalid_argument("Corrupted NormalizerSpec tag");
                }
                const uint32_t nfield = static_cast<uint32_t>(ntag >> 3);
                const uint32_t nwire = static_cast<uint32_t>(ntag & 7u);
                if (nfield == 2 && nwire == 2) {
                    const uint8_t* mp = nullptr;
                    size_t ml = 0;
                    if (!nr.read_bytes(&mp, &ml)) throw std::invalid_argument("Corrupted precompiled_charsmap");
                    if (ml > 0 && !engine->charsmap_.load(mp, ml)) {
                        throw std::invalid_argument("Invalid SentencePiece precompiled_charsmap");
                    }
                } else if (nwire == 0) {
                    uint64_t v = 0;
                    if (!nr.read_varint(&v)) throw std::invalid_argument("Corrupted NormalizerSpec varint");
                    switch (nfield) {
                        case 3: engine->add_dummy_prefix_ = (v != 0); break;
                        case 4: engine->remove_extra_whitespaces_ = (v != 0); break;
                        case 5: engine->escape_whitespaces_ = (v != 0); break;
                        default: break;
                    }
                } else {
                    if (!nr.skip_field(nwire)) throw std::invalid_argument("Corrupted NormalizerSpec field");
                }
            }
        } else {
            if (!top.skip_field(wire)) {
                throw std::invalid_argument("Corrupted SentencePiece ModelProto field");
            }
        }
    }

    if (engine->pieces_.empty()) {
        throw std::invalid_argument("SentencePiece ModelProto contains no pieces");
    }
    if (engine->model_type_ != SpModelType::kUnigram && engine->model_type_ != SpModelType::kBpe) {
        throw UnsupportedTokenizerError(
            "Unsupported SentencePiece model_type: " +
            std::to_string(static_cast<int32_t>(engine->model_type_)));
    }
    if (engine->unk_id_ < 0 || static_cast<size_t>(engine->unk_id_) >= engine->pieces_.size()) {
        throw std::invalid_argument("SentencePiece unk_id out of vocabulary range");
    }

    engine->normal_piece_to_id_.reserve(engine->pieces_.size() * 2);
    size_t byte_piece_count = 0;
    float min_score = std::numeric_limits<float>::infinity();

    for (size_t i = 0; i < engine->pieces_.size(); ++i) {
        const auto& p = engine->pieces_[i];
        const int32_t id = static_cast<int32_t>(i);
        if (p.type == SpPieceType::kNormal) {
            if (!std::isfinite(p.score)) {
                throw std::invalid_argument("Invalid non-finite piece score in SentencePiece model");
            }
            engine->normal_piece_to_id_.emplace(p.text, id);
            if (p.text.size() > engine->max_piece_bytes_) {
                engine->max_piece_bytes_ = p.text.size();
            }
            if (p.score < min_score) {
                min_score = p.score;
            }
        } else if (p.type == SpPieceType::kUserDefined) {
            if (!p.text.empty()) {
                engine->user_defined_by_first_byte_[static_cast<uint8_t>(p.text[0])].emplace_back(p.text, id);
                engine->has_user_defined_ = true;
            }
        } else if (p.type == SpPieceType::kByte) {
            const int b = parse_byte_piece(p.text);
            if (b >= 0 && b < 256 && engine->byte_piece_ids_[static_cast<size_t>(b)] < 0) {
                engine->byte_piece_ids_[static_cast<size_t>(b)] = id;
                ++byte_piece_count;
            }
        }
    }

    engine->has_all_byte_pieces_ = (byte_piece_count == 256);
    engine->min_normal_score_ = std::isfinite(min_score) ? min_score : 0.0f;

    if (engine->has_user_defined_) {
        for (auto& bucket : engine->user_defined_by_first_byte_) {
            std::sort(bucket.begin(), bucket.end(),
                      [](const auto& a, const auto& b) { return a.first.size() > b.first.size(); });
        }
    }

    return engine;
}

// ---------------------------------------------------------------------------
// Normalization + post-normalization USER_DEFINED segmentation
// Matches SentencePiece: Normalizer produces the escaped/normalized string
// first, then the encoder freezes longest-prefix USER_DEFINED pieces (which
// include escaped multi-space pieces like "▁▁", "▁▁▁" in gemma/yi/nerdstash).
// ---------------------------------------------------------------------------
std::vector<SentencePieceEngine::Segment> SentencePieceEngine::normalize(
    std::string_view input) const {
    std::vector<Segment> segments;
    if (input.empty()) {
        return segments;
    }

    auto append_normal_char = [&](std::string& dst, std::string_view piece, bool& prev_space) {
        if (!remove_extra_whitespaces_) {
            if (escape_whitespaces_) {
                for (char c : piece) {
                    if (c == ' ') dst.append(kSpaceSymbol);
                    else dst.push_back(c);
                }
            } else {
                dst.append(piece);
            }
            return;
        }
        for (char c : piece) {
            if (c == ' ') {
                if (!prev_space) {
                    if (escape_whitespaces_) dst.append(kSpaceSymbol);
                    else dst.push_back(' ');
                    prev_space = true;
                }
            } else {
                dst.push_back(c);
                prev_space = false;
            }
        }
    };

    std::string normalized;
    normalized.reserve(input.size() * 2 + 8);
    bool prev_space = remove_extra_whitespaces_;
    bool prefix_added = false;

    auto ensure_dummy_prefix = [&]() {
        if (add_dummy_prefix_ && !prefix_added && !treat_whitespace_as_suffix_) {
            if (escape_whitespaces_) normalized.append(kSpaceSymbol);
            else normalized.push_back(' ');
            prefix_added = true;
        }
    };

    const auto* bytes = reinterpret_cast<const uint8_t*>(input.data());
    const size_t n = input.size();
    size_t pos = 0;

    while (pos < n) {
        // When a precompiled_charsmap is active, protect literal USER_DEFINED
        // symbols from NFKC/character rewriting.
        if (has_user_defined_ && !charsmap_.empty()) {
            const auto& bucket = user_defined_by_first_byte_[bytes[pos]];
            size_t matched_ud_len = 0;
            for (const auto& [sym, id] : bucket) {
                (void)id;
                if (sym.size() <= n - pos &&
                    std::memcmp(input.data() + pos, sym.data(), sym.size()) == 0) {
                    matched_ud_len = sym.size();
                    break;
                }
            }
            if (matched_ud_len > 0) {
                ensure_dummy_prefix();
                normalized.append(input.data() + pos, matched_ud_len);
                prev_space = false;
                pos += matched_ud_len;
                continue;
            }
        }

        size_t consumed = 0;
        std::string_view mapped;
        if (!charsmap_.empty() && charsmap_.lookup_prefix(input.substr(pos), &consumed, &mapped)) {
            if (remove_extra_whitespaces_ && prev_space) {
                size_t k = 0;
                while (k < mapped.size() && mapped[k] == ' ') ++k;
                if (k < mapped.size()) {
                    ensure_dummy_prefix();
                    append_normal_char(normalized, mapped.substr(k), prev_space);
                }
            } else {
                ensure_dummy_prefix();
                append_normal_char(normalized, mapped, prev_space);
            }
            pos += consumed;
        } else {
            const size_t clen = utf8_char_len(bytes, n, pos);
            const std::string_view ch = input.substr(pos, clen);
            if (remove_extra_whitespaces_ && prev_space && clen == 1 && ch[0] == ' ') {
                // Skip leading ASCII space.
            } else {
                ensure_dummy_prefix();
                append_normal_char(normalized, ch, prev_space);
            }
            pos += clen;
        }
    }

    if (remove_extra_whitespaces_ && !normalized.empty()) {
        if (escape_whitespaces_) {
            while (normalized.size() >= kSpaceSymbol.size() &&
                   std::string_view(normalized).ends_with(kSpaceSymbol)) {
                normalized.resize(normalized.size() - kSpaceSymbol.size());
            }
        } else {
            while (!normalized.empty() && normalized.back() == ' ') {
                normalized.pop_back();
            }
        }
    }

    if (add_dummy_prefix_ && treat_whitespace_as_suffix_ && !normalized.empty()) {
        if (escape_whitespaces_) normalized.append(kSpaceSymbol);
        else normalized.push_back(' ');
    }

    if (normalized.empty()) {
        return segments;
    }

    if (!has_user_defined_) {
        segments.push_back(Segment{std::move(normalized), -1});
        return segments;
    }

    // Split normalized string into frozen USER_DEFINED symbols and normal runs
    // using greedy leftmost-longest matching (identical to SentencePiece's
    // SplitByUserDefined / BPE freeze semantics).
    const auto* nbytes = reinterpret_cast<const uint8_t*>(normalized.data());
    const size_t nlen = normalized.size();
    size_t run_start = 0;
    size_t cur = 0;
    while (cur < nlen) {
        const auto& bucket = user_defined_by_first_byte_[nbytes[cur]];
        int32_t matched_ud_id = -1;
        size_t matched_ud_len = 0;
        for (const auto& [sym, id] : bucket) {
            if (sym.size() <= nlen - cur &&
                std::memcmp(normalized.data() + cur, sym.data(), sym.size()) == 0) {
                matched_ud_id = id;
                matched_ud_len = sym.size();
                break;
            }
        }
        if (matched_ud_id >= 0) {
            if (cur > run_start) {
                segments.push_back(Segment{normalized.substr(run_start, cur - run_start), -1});
            }
            segments.push_back(Segment{normalized.substr(cur, matched_ud_len), matched_ud_id});
            cur += matched_ud_len;
            run_start = cur;
        } else {
            cur += utf8_char_len(nbytes, nlen, cur);
        }
    }
    if (run_start < nlen) {
        segments.push_back(Segment{normalized.substr(run_start), -1});
    }

    return segments;
}

size_t SentencePieceEngine::estimated_memory_bytes() const noexcept {
    size_t total = sizeof(SentencePieceEngine);
    total += pieces_.capacity() * sizeof(Piece);
    for (const auto& p : pieces_) {
        total += p.text.capacity();
    }
    total += normal_piece_to_id_.bucket_count() * 24;
    total += charsmap_.trie_array.capacity() * sizeof(uint32_t);
    total += charsmap_.normalized_pool.capacity();
    return total;
}

void SentencePieceEngine::emit_known_token(int32_t id, TokenSink& sink) const {
    if (sink.ids != nullptr) {
        sink.ids->push_back(id);
    }
    if (sink.pieces != nullptr) {
        sink.pieces->push_back(pieces_[static_cast<size_t>(id)].text);
    }
    sink.count += 1;
    sink.prev_collapsed_unk = false;
}

void SentencePieceEngine::emit_unknown_or_bytes(
    std::string_view chunk,
    TokenSink& sink) const {
    if (byte_fallback_ && has_all_byte_pieces_) {
        for (unsigned char b : chunk) {
            emit_known_token(byte_piece_ids_[b], sink);
        }
        return;
    }
    // SentencePiece collapses consecutive unknown spans into one unk_id and one raw surface piece.
    if (!sink.prev_collapsed_unk) {
        if (sink.ids != nullptr) {
            sink.ids->push_back(unk_id_);
        }
        if (sink.pieces != nullptr) {
            sink.pieces->emplace_back(chunk);
        }
        sink.count += 1;
        sink.prev_collapsed_unk = true;
    } else if (sink.pieces != nullptr && !sink.pieces->empty()) {
        sink.pieces->back().append(chunk);
    }
}

// ---------------------------------------------------------------------------
// BPE encoding (O(N log N), highest score first, leftmost tie-break)
// ---------------------------------------------------------------------------
void SentencePieceEngine::encode_segment_bpe(
    std::string_view normalized,
    TokenSink& sink) const {
    if (normalized.empty()) return;

    struct Symbol {
        size_t start;
        size_t len;
        int32_t prev;
        int32_t next;
        bool alive;
    };

    struct MergeCandidate {
        float score;
        int32_t left;
        int32_t right;
        size_t merged_len;

        bool operator<(const MergeCandidate& other) const noexcept {
            // Max-heap: higher score wins; on equal score, smaller left index wins.
            if (score != other.score) return score < other.score;
            return left > other.left;
        }
    };

    const auto* bytes = reinterpret_cast<const uint8_t*>(normalized.data());
    const size_t n = normalized.size();

    std::vector<Symbol> symbols;
    symbols.reserve(n);
    size_t pos = 0;
    while (pos < n) {
        const size_t clen = utf8_char_len(bytes, n, pos);
        const int32_t idx = static_cast<int32_t>(symbols.size());
        symbols.push_back(Symbol{pos, clen, idx - 1, -1, true});
        if (idx > 0) {
            symbols[idx - 1].next = idx;
        }
        pos += clen;
    }

    std::priority_queue<MergeCandidate> heap;
    auto maybe_push_pair = [&](int32_t left_idx, int32_t right_idx) {
        if (left_idx < 0 || right_idx < 0) return;
        const size_t merged_len = symbols[left_idx].len + symbols[right_idx].len;
        const std::string_view merged = normalized.substr(symbols[left_idx].start, merged_len);
        auto it = normal_piece_to_id_.find(merged);
        if (it == normal_piece_to_id_.end()) return;
        heap.push(MergeCandidate{
            pieces_[static_cast<size_t>(it->second)].score,
            left_idx,
            right_idx,
            merged_len,
        });
    };

    for (size_t i = 0; i + 1 < symbols.size(); ++i) {
        maybe_push_pair(static_cast<int32_t>(i), static_cast<int32_t>(i + 1));
    }

    while (!heap.empty()) {
        const MergeCandidate top = heap.top();
        heap.pop();
        Symbol& left = symbols[top.left];
        Symbol& right = symbols[top.right];
        if (!left.alive || !right.alive || left.next != top.right ||
            left.len + right.len != top.merged_len) {
            continue;
        }
        left.len = top.merged_len;
        left.next = right.next;
        right.alive = false;
        if (right.next >= 0) {
            symbols[right.next].prev = top.left;
        }
        maybe_push_pair(left.prev, top.left);
        maybe_push_pair(top.left, left.next);
    }

    for (int32_t cur = 0; cur >= 0; cur = symbols[cur].next) {
        const std::string_view piece = normalized.substr(symbols[cur].start, symbols[cur].len);
        auto it = normal_piece_to_id_.find(piece);
        if (it != normal_piece_to_id_.end()) {
            emit_known_token(it->second, sink);
        } else {
            emit_unknown_or_bytes(piece, sink);
        }
    }
}

// ---------------------------------------------------------------------------
// Unigram Viterbi DP encoding
// ---------------------------------------------------------------------------
void SentencePieceEngine::encode_segment_unigram(
    std::string_view normalized,
    TokenSink& sink) const {
    if (normalized.empty()) return;

    const auto* bytes = reinterpret_cast<const uint8_t*>(normalized.data());
    const size_t n = normalized.size();
    const double neg_inf = -std::numeric_limits<double>::infinity();
    const double unk_penalty = static_cast<double>(min_normal_score_) - 10.0;

    std::vector<double> best_score(n + 1, neg_inf);
    std::vector<size_t> best_prev(n + 1, 0);
    std::vector<int32_t> best_id(n + 1, -1);
    best_score[0] = 0.0;

    size_t pos = 0;
    while (pos < n) {
        const size_t first_clen = utf8_char_len(bytes, n, pos);
        if (std::isfinite(best_score[pos])) {
            bool matched_single_char = false;
            const size_t limit = std::min(n, pos + std::max(max_piece_bytes_, first_clen));
            size_t end = pos;
            while (end < limit) {
                end += utf8_char_len(bytes, n, end);
                if (end > limit) break;
                const std::string_view sub = normalized.substr(pos, end - pos);
                auto it = normal_piece_to_id_.find(sub);
                if (it != normal_piece_to_id_.end()) {
                    if (end == pos + first_clen) matched_single_char = true;
                    const double cand = best_score[pos] + static_cast<double>(pieces_[static_cast<size_t>(it->second)].score);
                    if (cand > best_score[end]) {
                        best_score[end] = cand;
                        best_prev[end] = pos;
                        best_id[end] = it->second;
                    }
                }
            }
            if (!matched_single_char) {
                const size_t end1 = pos + first_clen;
                const double cand = best_score[pos] + unk_penalty;
                if (cand > best_score[end1]) {
                    best_score[end1] = cand;
                    best_prev[end1] = pos;
                    best_id[end1] = -1;
                }
            }
        }
        pos += first_clen;
    }

    struct Step {
        size_t start;
        size_t len;
        int32_t id;
    };
    std::vector<Step> steps;
    for (size_t cur = n; cur > 0; cur = best_prev[cur]) {
        const size_t prev = best_prev[cur];
        steps.push_back(Step{prev, cur - prev, best_id[cur]});
    }
    std::reverse(steps.begin(), steps.end());

    for (const auto& step : steps) {
        if (step.id >= 0) {
            emit_known_token(step.id, sink);
        } else {
            emit_unknown_or_bytes(normalized.substr(step.start, step.len), sink);
        }
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
void SentencePieceEngine::encode_with_sink(std::string_view text, TokenSink& sink) const {
    if (text.empty()) return;
    const auto segments = normalize(text);
    for (const auto& seg : segments) {
        if (seg.user_defined_id >= 0) {
            emit_known_token(seg.user_defined_id, sink);
        } else if (model_type_ == SpModelType::kBpe) {
            encode_segment_bpe(seg.text, sink);
        } else {
            encode_segment_unigram(seg.text, sink);
        }
    }
}

std::vector<int32_t> SentencePieceEngine::encode_ids(std::string_view text) const {
    std::vector<int32_t> out;
    if (text.empty()) return out;
    out.reserve(text.size() / 3 + 8);
    TokenSink sink;
    sink.ids = &out;
    encode_with_sink(text, sink);
    return out;
}

std::vector<std::string> SentencePieceEngine::encode_pieces(std::string_view text) const {
    std::vector<std::string> out;
    if (text.empty()) return out;
    out.reserve(text.size() / 3 + 8);
    TokenSink sink;
    sink.pieces = &out;
    encode_with_sink(text, sink);
    return out;
}

size_t SentencePieceEngine::count_ids(std::string_view text) const {
    TokenSink sink;
    encode_with_sink(text, sink);
    return sink.count;
}

std::string SentencePieceEngine::decode_ids(const int32_t* ids, size_t count) const {
    std::string out;
    out.reserve(count * 4);
    std::vector<uint8_t> byte_buf;
    bool consumed_dummy_prefix = false;

    for (size_t i = 0; i < count; ++i) {
        const int32_t id = ids[i];
        if (id < 0 || static_cast<size_t>(id) >= pieces_.size()) {
            throw std::out_of_range("SentencePiece token id out of range: " + std::to_string(id));
        }
        const Piece& p = pieces_[static_cast<size_t>(id)];
        if (p.type == SpPieceType::kControl || p.type == SpPieceType::kUnused) {
            continue;
        }
        if (p.type == SpPieceType::kByte) {
            const int b = parse_byte_piece(p.text);
            if (b >= 0) {
                byte_buf.push_back(static_cast<uint8_t>(b));
                consumed_dummy_prefix = true;
            }
            continue;
        }
        if (!byte_buf.empty()) {
            flush_utf8_bytes(byte_buf, out);
        }
        if (p.type == SpPieceType::kUnknown) {
            out.append(unk_surface_);
            consumed_dummy_prefix = true;
            continue;
        }

        std::string_view piece_view = p.text;
        if (!consumed_dummy_prefix) {
            consumed_dummy_prefix = true;
            if (add_dummy_prefix_ && !treat_whitespace_as_suffix_) {
                if (escape_whitespaces_ && piece_view.starts_with(kSpaceSymbol)) {
                    piece_view.remove_prefix(kSpaceSymbol.size());
                } else if (!escape_whitespaces_ && !piece_view.empty() && piece_view[0] == ' ') {
                    piece_view.remove_prefix(1);
                }
            }
        }
        if (escape_whitespaces_) {
            replace_space_symbol(piece_view, out);
        } else {
            out.append(piece_view);
        }
    }

    if (!byte_buf.empty()) {
        flush_utf8_bytes(byte_buf, out);
    }

    if (add_dummy_prefix_ && treat_whitespace_as_suffix_ && !out.empty() && out.back() == ' ') {
        out.pop_back();
    }

    return out;
}

}  // namespace luker::native::tokenizer

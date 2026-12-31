#pragma once

#include "tokenizer_errors.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace luker::native::tokenizer {

enum class SpModelType : int32_t {
    kUnigram = 1,
    kBpe = 2,
    kWord = 3,
    kChar = 4,
};

enum class SpPieceType : int32_t {
    kNormal = 1,
    kUnknown = 2,
    kControl = 3,
    kUserDefined = 4,
    kUnused = 5,
    kByte = 6,
};

/**
 * Pure C++20 SentencePiece tokenizer supporting both BPE and Unigram models
 * loaded directly from `.model` protobuf binaries without libprotobuf.
 */
class SentencePieceEngine {
public:
    SentencePieceEngine() = default;

    static std::shared_ptr<const SentencePieceEngine> load_from_file(const std::string& file_path);
    static std::shared_ptr<const SentencePieceEngine> load_from_bytes(const uint8_t* data, size_t len);

    std::vector<int32_t> encode_ids(std::string_view text) const;
    std::vector<std::string> encode_pieces(std::string_view text) const;
    size_t count_ids(std::string_view text) const;
    std::string decode_ids(const int32_t* ids, size_t count) const;

    size_t vocab_size() const noexcept { return pieces_.size(); }
    SpModelType model_type() const noexcept { return model_type_; }
    bool byte_fallback() const noexcept { return byte_fallback_; }
    size_t estimated_memory_bytes() const noexcept;

private:
    struct TokenSink;
    struct Piece {
        std::string text;
        float score = 0.0f;
        SpPieceType type = SpPieceType::kNormal;
    };

    struct Segment {
        std::string text;
        int32_t user_defined_id = -1;
    };

    struct StringHash {
        using is_transparent = void;
        size_t operator()(std::string_view sv) const noexcept {
            uint64_t h = 14695981039346656037ull;
            for (unsigned char c : sv) {
                h ^= c;
                h *= 1099511628211ull;
            }
            return static_cast<size_t>(h);
        }
    };

    struct StringEq {
        using is_transparent = void;
        bool operator()(std::string_view a, std::string_view b) const noexcept {
            return a == b;
        }
    };

    // Double-array trie decoder for optional NormalizerSpec.precompiled_charsmap.
    struct PrecompiledCharsMap {
        std::vector<uint32_t> trie_array;
        std::string normalized_pool;

        bool load(const uint8_t* data, size_t len);
        bool empty() const noexcept { return trie_array.empty(); }
        bool lookup_prefix(std::string_view input, size_t* consumed_len, std::string_view* replacement) const noexcept;
    };

    std::vector<Segment> normalize(std::string_view input) const;
    void encode_with_sink(std::string_view text, TokenSink& sink) const;
    void encode_segment_bpe(std::string_view normalized, TokenSink& sink) const;
    void encode_segment_unigram(std::string_view normalized, TokenSink& sink) const;
    void emit_known_token(int32_t id, TokenSink& sink) const;
    void emit_unknown_or_bytes(std::string_view chunk, TokenSink& sink) const;

    std::vector<Piece> pieces_;
    std::unordered_map<std::string, int32_t, StringHash, StringEq> normal_piece_to_id_;
    std::array<std::vector<std::pair<std::string, int32_t>>, 256> user_defined_by_first_byte_;
    bool has_user_defined_ = false;
    std::array<int32_t, 256> byte_piece_ids_{};
    bool has_all_byte_pieces_ = false;
    size_t max_piece_bytes_ = 0;
    float min_normal_score_ = 0.0f;

    SpModelType model_type_ = SpModelType::kUnigram;
    bool byte_fallback_ = false;
    int32_t unk_id_ = 0;
    int32_t bos_id_ = 1;
    int32_t eos_id_ = 2;
    int32_t pad_id_ = -1;
    std::string unk_surface_ = " \xE2\x81\x87 ";
    bool treat_whitespace_as_suffix_ = false;

    bool add_dummy_prefix_ = true;
    bool remove_extra_whitespaces_ = true;
    bool escape_whitespaces_ = true;
    PrecompiledCharsMap charsmap_;
};

}  // namespace luker::native::tokenizer

#pragma once

#include "tokenizer_errors.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace luker::native::tokenizer {

enum class HfNormalizerKind {
    kNone = 0,
    kNfc,
    kNfkc,
};

enum class HfPreTokenizerKind {
    kByteLevelRegex,      // ByteLevel(use_regex=true) (e.g. claude)
    kDigitsByteLevelRegex,// Sequence([Digits(individual_digits=true), ByteLevel(use_regex=true)]) (command-r/a)
    kLlama3,              // Split(cl100k regex) + ByteLevel(use_regex=false)
    kQwen2,               // Split(qwen2 regex, single digit) + ByteLevel(use_regex=false)
    kNemo,                // Split(nemo regex) + ByteLevel(use_regex=false)
    kDeepSeek,            // 3-stage DeepSeek Split + ByteLevel(use_regex=false)
};

/**
 * Pure C++20 HuggingFace `tokenizer.json` Byte-Level BPE tokenizer engine.
 * Supports NFC/NFKC normalization, added/special token extraction, deterministic
 * Unicode pre-tokenizers, ignore_merges fast-path, and ByteLevel decoding with
 * zero WebAssembly or external regex library dependencies.
 */
class HfBpeEngine {
public:
    HfBpeEngine() = default;

    static std::shared_ptr<const HfBpeEngine> load_from_file(const std::string& file_path);
    static std::shared_ptr<const HfBpeEngine> load_from_bytes(const uint8_t* data, size_t len);
    static std::shared_ptr<const HfBpeEngine> get_or_load_cached(const std::string& file_path);

    std::vector<int32_t> encode(std::string_view text) const;
    size_t count(std::string_view text) const;
    std::string decode(const int32_t* ids, size_t count) const;

    size_t vocab_size() const noexcept { return id_to_token_.size(); }
    HfNormalizerKind normalizer_kind() const noexcept { return normalizer_kind_; }
    HfPreTokenizerKind pre_tokenizer_kind() const noexcept { return pre_tokenizer_kind_; }
    size_t estimated_memory_bytes() const noexcept;

    struct AddedToken {
        int32_t id = -1;
        std::string content;
        bool single_word = false;
        bool lstrip = false;
        bool rstrip = false;
        bool normalized = false;
        bool special = false;
    };

private:
    struct MergeSlot {
        uint64_t key = 0xFFFFFFFFFFFFFFFFull;
        uint32_t rank = 0xFFFFFFFFu;
        int32_t merged_id = -1;
    };

    struct VocabSlot {
        uint64_t hash = 0;
        int32_t id = -1;
    };

    int32_t lookup_vocab(std::string_view token) const noexcept;
    bool lookup_merge(int32_t left, int32_t right, uint32_t* out_rank, int32_t* out_merged) const noexcept;

    void encode_plain_segment(std::string_view text, std::vector<int32_t>* out, size_t* out_count) const;
    void encode_bytelevel_word(std::string_view bl_word, std::vector<int32_t>* out, size_t* out_count) const;
    void encode_bytelevel_regex_split(std::string_view split, std::vector<int32_t>* out, size_t* out_count) const;
    void encode_bytelevel_no_regex_split(std::string_view split, std::vector<int32_t>* out, size_t* out_count) const;

    std::string normalize_text(std::string_view input) const;

    HfNormalizerKind normalizer_kind_ = HfNormalizerKind::kNone;
    HfPreTokenizerKind pre_tokenizer_kind_ = HfPreTokenizerKind::kByteLevelRegex;
    bool add_prefix_space_ = false;
    bool ignore_merges_ = false;
    bool fuse_unk_ = false;
    int32_t unk_id_ = -1;

    std::vector<std::string> id_to_token_;
    std::array<int32_t, 256> single_byte_ids_{};

    std::vector<VocabSlot> vocab_table_;
    size_t vocab_mask_ = 0;

    std::vector<MergeSlot> merge_table_;
    size_t merge_mask_ = 0;

    // Added tokens bucketed by leading byte and sorted by descending content length.
    std::array<std::vector<AddedToken>, 256> unnorm_added_buckets_;
    std::array<std::vector<AddedToken>, 256> norm_added_buckets_;
    bool has_unnorm_added_ = false;
    bool has_norm_added_ = false;
};

}  // namespace luker::native::tokenizer

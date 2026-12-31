#pragma once

#include "tokenizer_errors.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace luker::native::tokenizer {

enum class BpePatternKind {
    kGpt2,
    kCl100k,
    kO200k,
};

struct SpecialTokenPolicy {
    bool allow_all = false;
    bool disallow_all = false;
    std::unordered_set<std::string> allowed;
    std::unordered_set<std::string> disallowed;
};

/**
 * Pure C++20 byte-level BPE tokenizer compatible with tiktoken encodings
 * (`o200k_base`, `cl100k_base`, `p50k_base`, `p50k_edit`, `r50k_base`, `gpt2`).
 * Decoupled from Node-API so it can be unit-tested via CTest and embedded directly.
 */
class BpeEngine {
public:
    BpeEngine() = default;

    /**
     * Loads a BPE rank table (either tiktoken compressed `! <offset> <b64>...`
     * lines or standard `<b64> <rank>` lines), special tokens map, and pattern.
     * Throws std::invalid_argument on malformed input or unsupported pattern.
     */
    static std::shared_ptr<const BpeEngine> create(
        std::string_view encoding_name,
        std::string_view bpe_ranks,
        const std::unordered_map<std::string, uint32_t>& special_tokens,
        std::string_view pat_str);

    /**
     * Returns a process-cached BpeEngine for `encoding_name`, creating and
     * caching it on first request.
     */
    static std::shared_ptr<const BpeEngine> get_or_create_cached(
        const std::string& encoding_name,
        std::string_view bpe_ranks,
        const std::unordered_map<std::string, uint32_t>& special_tokens,
        std::string_view pat_str);

    /**
     * Infers the lexical pre-tokenization rule from encoding name and pat_str.
     */
    static BpePatternKind detect_pattern_kind(
        std::string_view encoding_name,
        std::string_view pat_str);

    std::vector<uint32_t> encode_ordinary(std::string_view text) const;
    size_t count_ordinary(std::string_view text) const;

    std::vector<uint32_t> encode(
        std::string_view text,
        const SpecialTokenPolicy& policy) const;

    std::vector<uint8_t> decode(const uint32_t* tokens, size_t count) const;

    const std::unordered_map<std::string, uint32_t>& special_tokens() const noexcept {
        return special_tokens_;
    }

    size_t vocab_size() const noexcept { return vocab_count_; }
    BpePatternKind pattern_kind() const noexcept { return pattern_kind_; }
    size_t estimated_memory_bytes() const noexcept;

private:
    static constexpr uint32_t kEmptyRank = 0xFFFFFFFFu;

    struct Slice {
        uint32_t offset = 0;
        uint32_t len = 0xFFFFFFFFu;
    };

    struct HashSlot {
        uint64_t hash = 0;
        uint32_t rank = kEmptyRank;
    };

    uint32_t lookup_rank(const uint8_t* data, size_t len) const noexcept;
    void encode_piece_into(const uint8_t* data, size_t len, std::vector<uint32_t>& out) const;
    size_t count_piece(const uint8_t* data, size_t len) const;
    void encode_ordinary_range(std::string_view text, std::vector<uint32_t>& out) const;

    BpePatternKind pattern_kind_ = BpePatternKind::kCl100k;
    std::vector<uint8_t> token_arena_;
    std::vector<Slice> id_to_slice_;
    std::array<uint32_t, 256> single_byte_ranks_{};
    std::vector<HashSlot> rank_table_;
    size_t rank_mask_ = 0;
    size_t vocab_count_ = 0;

    std::unordered_map<std::string, uint32_t> special_tokens_;
    std::unordered_map<uint32_t, std::string> inverse_special_tokens_;
    std::vector<std::string> sorted_special_tokens_;
};

}  // namespace luker::native::tokenizer

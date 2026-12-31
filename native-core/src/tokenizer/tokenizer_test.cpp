#include "bpe_engine.hpp"
#include "hf_bpe_engine.hpp"
#include "luker_native/core_metadata.hpp"
#include "sentencepiece_engine.hpp"
#include "test_harness.hpp"
#include "unicode_tables.hpp"

#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

using namespace luker::native::tokenizer;

std::string to_base64(std::string_view input) {
    static constexpr char kAlpha[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((input.size() + 2) / 3) * 4);
    size_t i = 0;
    while (i + 3 <= input.size()) {
        const uint32_t v = (static_cast<uint8_t>(input[i]) << 16) |
                           (static_cast<uint8_t>(input[i + 1]) << 8) |
                           static_cast<uint8_t>(input[i + 2]);
        out.push_back(kAlpha[(v >> 18) & 63]);
        out.push_back(kAlpha[(v >> 12) & 63]);
        out.push_back(kAlpha[(v >> 6) & 63]);
        out.push_back(kAlpha[v & 63]);
        i += 3;
    }
    const size_t rem = input.size() - i;
    if (rem == 1) {
        const uint32_t v = static_cast<uint8_t>(input[i]) << 16;
        out.push_back(kAlpha[(v >> 18) & 63]);
        out.push_back(kAlpha[(v >> 12) & 63]);
        out.push_back('=');
        out.push_back('=');
    } else if (rem == 2) {
        const uint32_t v = (static_cast<uint8_t>(input[i]) << 16) |
                           (static_cast<uint8_t>(input[i + 1]) << 8);
        out.push_back(kAlpha[(v >> 18) & 63]);
        out.push_back(kAlpha[(v >> 12) & 63]);
        out.push_back(kAlpha[(v >> 6) & 63]);
        out.push_back('=');
    }
    return out;
}

std::string build_synthetic_bpe_ranks() {
    std::string ranks = "! 0";
    for (int b = 0; b < 256; ++b) {
        char ch = static_cast<char>(b);
        ranks.push_back(' ');
        ranks.append(to_base64(std::string_view(&ch, 1)));
    }
    // Add merges: "he" (256), "ll" (257), "hell" (258), "hello" (259), " world" (260)
    ranks.append("\n! 256 ");
    ranks.append(to_base64("he"));
    ranks.push_back(' ');
    ranks.append(to_base64("ll"));
    ranks.push_back(' ');
    ranks.append(to_base64("hell"));
    ranks.push_back(' ');
    ranks.append(to_base64("hello"));
    ranks.push_back(' ');
    ranks.append(to_base64(" world"));
    return ranks;
}

// Protobuf encoding helpers for building synthetic SentencePiece Unigram & BPE test models.
void append_varint(std::vector<uint8_t>& out, uint64_t v) {
    while (v >= 0x80u) {
        out.push_back(static_cast<uint8_t>((v & 0x7Fu) | 0x80u));
        v >>= 7;
    }
    out.push_back(static_cast<uint8_t>(v));
}

void append_tag(std::vector<uint8_t>& out, uint32_t field, uint32_t wire) {
    append_varint(out, (static_cast<uint64_t>(field) << 3) | wire);
}

void append_bytes_field(std::vector<uint8_t>& out, uint32_t field, const std::vector<uint8_t>& bytes) {
    append_tag(out, field, 2);
    append_varint(out, bytes.size());
    out.insert(out.end(), bytes.begin(), bytes.end());
}

void append_string_field(std::vector<uint8_t>& out, uint32_t field, std::string_view s) {
    append_tag(out, field, 2);
    append_varint(out, s.size());
    out.insert(out.end(), reinterpret_cast<const uint8_t*>(s.data()),
               reinterpret_cast<const uint8_t*>(s.data()) + s.size());
}

void append_float_field(std::vector<uint8_t>& out, uint32_t field, float f) {
    append_tag(out, field, 5);
    uint32_t bits = 0;
    std::memcpy(&bits, &f, 4);
    const auto* p = reinterpret_cast<const uint8_t*>(&bits);
    out.insert(out.end(), p, p + 4);
}

void append_varint_field(std::vector<uint8_t>& out, uint32_t field, uint64_t v) {
    append_tag(out, field, 0);
    append_varint(out, v);
}

std::vector<uint8_t> make_piece_msg(std::string_view piece, float score, int32_t type) {
    std::vector<uint8_t> msg;
    append_string_field(msg, 1, piece);
    append_float_field(msg, 2, score);
    append_varint_field(msg, 3, static_cast<uint64_t>(type));
    return msg;
}

std::vector<uint8_t> build_synthetic_sp_model(int32_t model_type, bool add_dummy_prefix) {
    std::vector<uint8_t> proto;
    // id 0: <unk> (UNKNOWN = 2)
    append_bytes_field(proto, 1, make_piece_msg("<unk>", 0.0f, 2));
    // id 1: <s> (CONTROL = 3)
    append_bytes_field(proto, 1, make_piece_msg("<s>", 0.0f, 3));
    // id 2..257: <0x00>..<0xFF> (BYTE = 6)
    char hex_buf[8];
    for (int b = 0; b < 256; ++b) {
        std::snprintf(hex_buf, sizeof(hex_buf), "<0x%02X>", b);
        append_bytes_field(proto, 1, make_piece_msg(hex_buf, 0.0f, 6));
    }
    // id 258+: normal & user-defined pieces
    append_bytes_field(proto, 1, make_piece_msg("\xE2\x96\x81", -5.0f, 1));          // 258: ▁
    append_bytes_field(proto, 1, make_piece_msg("h", -5.0f, 1));                     // 259
    append_bytes_field(proto, 1, make_piece_msg("e", -5.0f, 1));                     // 260
    append_bytes_field(proto, 1, make_piece_msg("l", -5.0f, 1));                     // 261
    append_bytes_field(proto, 1, make_piece_msg("o", -5.0f, 1));                     // 262
    append_bytes_field(proto, 1, make_piece_msg("he", -2.0f, 1));                    // 263
    append_bytes_field(proto, 1, make_piece_msg("ll", -2.5f, 1));                    // 264
    append_bytes_field(proto, 1, make_piece_msg("hel", -1.5f, 1));                   // 265
    append_bytes_field(proto, 1, make_piece_msg("hello", -0.5f, 1));                 // 266
    append_bytes_field(proto, 1, make_piece_msg("\xE2\x96\x81hello", -0.2f, 1));     // 267: ▁hello
    append_bytes_field(proto, 1, make_piece_msg("<|tag|>", 0.0f, 4));                // 268: USER_DEFINED

    std::vector<uint8_t> trainer;
    append_varint_field(trainer, 3, static_cast<uint64_t>(model_type));
    append_varint_field(trainer, 35, 1);  // byte_fallback = true
    append_varint_field(trainer, 40, 0);  // unk_id
    append_varint_field(trainer, 41, 1);  // bos_id
    append_bytes_field(proto, 2, trainer);

    std::vector<uint8_t> norm;
    append_string_field(norm, 1, "identity");
    append_varint_field(norm, 3, add_dummy_prefix ? 1 : 0);
    append_varint_field(norm, 4, 0);  // remove_extra_whitespaces = false
    append_varint_field(norm, 5, 1);  // escape_whitespaces = true
    append_bytes_field(proto, 3, norm);

    return proto;
}

}  // namespace

LUKER_TEST(tokenizer_engine_reports_available) {
    LUKER_EXPECT_TRUE(luker::native::tokenizer_engine_available());
}

LUKER_TEST(unicode_category_masks_cover_ascii_and_cjk) {
    LUKER_EXPECT_TRUE((unicode::category_mask('A') & unicode::kLu) != 0);
    LUKER_EXPECT_TRUE((unicode::category_mask('z') & unicode::kLl) != 0);
    LUKER_EXPECT_TRUE((unicode::category_mask('7') & unicode::kN) != 0);
    LUKER_EXPECT_TRUE((unicode::category_mask(' ') & unicode::kWS) != 0);
    LUKER_EXPECT_TRUE((unicode::category_mask(0x0085u) & unicode::kWS) != 0);
    LUKER_EXPECT_EQ(unicode::category_mask(0xFEFFu), static_cast<uint8_t>(0));
    LUKER_EXPECT_TRUE((unicode::category_mask(0x4E2Du) & unicode::kLo) != 0);
    LUKER_EXPECT_TRUE((unicode::category_mask(0x0301u) & unicode::kM) != 0);
}

LUKER_TEST(bpe_synthetic_merge_and_special_tokens) {
    const std::string ranks = build_synthetic_bpe_ranks();
    const std::unordered_map<std::string, uint32_t> specials = {
        {"<|endoftext|>", 500},
        {"<|end", 501},
    };
    auto eng = BpeEngine::create("cl100k_base", ranks, specials, "");
    LUKER_EXPECT_EQ(eng->vocab_size(), static_cast<size_t>(261));

    // "hello world" -> ["hello", " world"] -> [259, 260]
    const auto ids = eng->encode_ordinary("hello world");
    LUKER_EXPECT_EQ(ids.size(), static_cast<size_t>(2));
    LUKER_EXPECT_EQ(ids[0], 259u);
    LUKER_EXPECT_EQ(ids[1], 260u);
    LUKER_EXPECT_EQ(eng->count_ordinary("hello world"), static_cast<size_t>(2));

    // Round-trip decode yields exact UTF-8 bytes
    const auto bytes = eng->decode(ids.data(), ids.size());
    LUKER_EXPECT_EQ(std::string(bytes.begin(), bytes.end()), std::string("hello world"));

    // Special token policy: allowed longer token wins over disallowed shorter prefix
    SpecialTokenPolicy allow_long_only;
    allow_long_only.allowed.insert("<|endoftext|>");
    allow_long_only.disallow_all = true;
    const auto with_special = eng->encode("hello<|endoftext|> world", allow_long_only);
    LUKER_EXPECT_EQ(with_special.size(), static_cast<size_t>(3));
    LUKER_EXPECT_EQ(with_special[0], 259u);
    LUKER_EXPECT_EQ(with_special[1], 500u);
    LUKER_EXPECT_EQ(with_special[2], 260u);

    SpecialTokenPolicy disallow_all;
    disallow_all.disallow_all = true;
    bool threw = false;
    try {
        (void)eng->encode("hello<|endoftext|>", disallow_all);
    } catch (const DisallowedSpecialTokenError&) {
        threw = true;
    }
    LUKER_EXPECT_TRUE(threw);

    // Distinct custom rank tables under the same encoding name must not collide in cache.
    const std::unordered_map<std::string, uint32_t> alt_specials = {{"<|endoftext|>", 777}};
    auto cached_a = BpeEngine::get_or_create_cached("custom_enc", ranks, specials, "cl100k (?i:'s");
    auto cached_b = BpeEngine::get_or_create_cached("custom_enc", ranks, alt_specials, "cl100k (?i:'s");
    const auto cached_a_ids = cached_a->encode("<|endoftext|>", allow_long_only);
    const auto cached_b_ids = cached_b->encode("<|endoftext|>", allow_long_only);
    LUKER_EXPECT_EQ(cached_a_ids.size(), static_cast<size_t>(1));
    LUKER_EXPECT_EQ(cached_b_ids.size(), static_cast<size_t>(1));
    LUKER_EXPECT_EQ(cached_a_ids[0], 500u);
    LUKER_EXPECT_EQ(cached_b_ids[0], 777u);

    // Overflow and sparse rank tables must reject without huge allocations.
    bool threw_overflow = false;
    try {
        (void)BpeEngine::create("cl100k_base", "! 4294967294 YQ== Yg==", {}, "");
    } catch (const std::invalid_argument&) {
        threw_overflow = true;
    }
    LUKER_EXPECT_TRUE(threw_overflow);

    bool threw_sparse_bpe = false;
    try {
        (void)BpeEngine::create("cl100k_base", "YQ== 5000000", {}, "");
    } catch (const std::invalid_argument&) {
        threw_sparse_bpe = true;
    }
    LUKER_EXPECT_TRUE(threw_sparse_bpe);
}

LUKER_TEST(bpe_large_piece_heap_path_matches_linear_merge) {
    const std::string ranks = build_synthetic_bpe_ranks();
    auto eng = BpeEngine::create("cl100k_base", ranks, {}, "");
    std::string long_word;
    for (int i = 0; i < 80; ++i) long_word.append("hello");  // 400 bytes (> 256 heap threshold)
    const auto ids = eng->encode_ordinary(long_word);
    const auto bytes = eng->decode(ids.data(), ids.size());
    LUKER_EXPECT_EQ(std::string(bytes.begin(), bytes.end()), long_word);
    LUKER_EXPECT_EQ(ids.size(), static_cast<size_t>(80));
}

LUKER_TEST(sentencepiece_unigram_and_bpe_synthetic_roundtrip) {
    // Unigram (model_type = 1) with dummy prefix
    const auto unigram_proto = build_synthetic_sp_model(1, true);
    auto uni = SentencePieceEngine::load_from_bytes(unigram_proto.data(), unigram_proto.size());
    LUKER_EXPECT_EQ(static_cast<int32_t>(uni->model_type()), 1);
    LUKER_EXPECT_TRUE(uni->byte_fallback());

    const auto uni_ids = uni->encode_ids("hello<|tag|>🚀");
    LUKER_EXPECT_EQ(uni_ids.size(), static_cast<size_t>(6));
    LUKER_EXPECT_EQ(uni_ids[0], 267);  // ▁hello
    LUKER_EXPECT_EQ(uni_ids[1], 268);  // <|tag|>
    LUKER_EXPECT_EQ(uni_ids[2], 2 + 0xF0);
    LUKER_EXPECT_EQ(uni_ids[3], 2 + 0x9F);
    LUKER_EXPECT_EQ(uni_ids[4], 2 + 0x9A);
    LUKER_EXPECT_EQ(uni_ids[5], 2 + 0x80);
    LUKER_EXPECT_EQ(uni->decode_ids(uni_ids.data(), uni_ids.size()), std::string("hello<|tag|>🚀"));

    // BPE (model_type = 2) without dummy prefix
    const auto bpe_proto = build_synthetic_sp_model(2, false);
    auto bpe = SentencePieceEngine::load_from_bytes(bpe_proto.data(), bpe_proto.size());
    LUKER_EXPECT_EQ(static_cast<int32_t>(bpe->model_type()), 2);
    const auto bpe_ids = bpe->encode_ids("hello<|tag|>🚀");
    LUKER_EXPECT_EQ(bpe->decode_ids(bpe_ids.data(), bpe_ids.size()), std::string("hello<|tag|>🚀"));
    LUKER_EXPECT_EQ(bpe->encode_ids("").size(), static_cast<size_t>(0));

    // Unsupported WORD (3) and CHAR (4) SentencePiece model_types must throw UnsupportedTokenizerError.
    for (int32_t unsupported_mt : {3, 4}) {
        const auto bad_proto = build_synthetic_sp_model(unsupported_mt, true);
        bool threw_sp_unsupported = false;
        try {
            (void)SentencePieceEngine::load_from_bytes(bad_proto.data(), bad_proto.size());
        } catch (const UnsupportedTokenizerError&) {
            threw_sp_unsupported = true;
        }
        LUKER_EXPECT_TRUE(threw_sp_unsupported);
    }
}

LUKER_TEST(hf_bpe_synthetic_normalization_added_tokens_and_merges) {
    // Minimal synthetic ByteLevel HF tokenizer.json with NFKC normalizer,
    // added tokens (special + lstrip/rstrip + normalized + single_word), decoder, and merges.
    const std::string json = R"({
        "normalizer": { "type": "NFKC" },
        "pre_tokenizer": { "type": "ByteLevel", "add_prefix_space": false, "use_regex": true },
        "decoder": { "type": "ByteLevel", "add_prefix_space": false, "use_regex": true },
        "added_tokens": [
            { "id": 300, "content": "<|bos|>", "single_word": false, "lstrip": false, "rstrip": false, "normalized": false, "special": true },
            { "id": 301, "content": "<|strip|>", "single_word": false, "lstrip": true, "rstrip": true, "normalized": false, "special": true },
            { "id": 302, "content": "\ufb01", "single_word": false, "lstrip": false, "rstrip": false, "normalized": true, "special": false },
            { "id": 303, "content": "TOK", "single_word": true, "lstrip": false, "rstrip": false, "normalized": false, "special": false }
        ],
        "model": {
            "type": "BPE",
            "ignore_merges": false,
            "vocab": {
                "a": 0, "b": 1, "c": 2, "e": 3, "f": 4, "h": 5, "i": 6, "l": 7, "o": 8,
                "2": 9, "\u0120": 10, "\u00c3": 11, "\u00a9": 12, "T": 13, "O": 14, "K": 15,
                "\u00cc": 16, "\u0081": 17,
                "he": 20, "ll": 21, "hell": 22, "hello": 23, "fi": 24, "\u01202": 25, "\u00c3\u00a9": 26
            },
            "merges": [
                "h e",
                "l l",
                "he ll",
                "hell o",
                "f i",
                "\u0120 2",
                "\u00c3 \u00a9"
            ]
        }
    })";

    auto eng = HfBpeEngine::load_from_bytes(
        reinterpret_cast<const uint8_t*>(json.data()),
        json.size());
    LUKER_EXPECT_EQ(static_cast<int>(eng->normalizer_kind()), static_cast<int>(HfNormalizerKind::kNfkc));
    LUKER_EXPECT_EQ(static_cast<int>(eng->pre_tokenizer_kind()), static_cast<int>(HfPreTokenizerKind::kByteLevelRegex));

    // "<|bos|>hello  <|strip|>  \ufb01" -> [300, 23, 301, 302] (normalized added_token matches NFKC "fi")
    const auto ids = eng->encode("<|bos|>hello  <|strip|>  \xEF\xAC\x81");
    LUKER_EXPECT_EQ(ids.size(), static_cast<size_t>(4));
    LUKER_EXPECT_EQ(ids[0], 300);
    LUKER_EXPECT_EQ(ids[1], 23);
    LUKER_EXPECT_EQ(ids[2], 301);
    LUKER_EXPECT_EQ(ids[3], 302);
    LUKER_EXPECT_EQ(eng->count("<|bos|>hello  <|strip|>  \xEF\xAC\x81"), static_cast<size_t>(4));
    LUKER_EXPECT_EQ(eng->decode(ids.data(), ids.size()), std::string("<|bos|>hello<|strip|>\xEF\xAC\x81"));

    // single_word=true rejects combining mark (\p{M}) adjacent to token, allows non-word superscript
    const auto blocked_by_mark = eng->encode("TOK\xCC\x81");
    LUKER_EXPECT_TRUE(blocked_by_mark.empty() || blocked_by_mark[0] != 303);
    const auto allowed_standalone = eng->encode("TOK");
    LUKER_EXPECT_EQ(allowed_standalone.size(), static_cast<size_t>(1));
    LUKER_EXPECT_EQ(allowed_standalone[0], 303);

    // NFC/NFKC combining acute accent + superscript 2: "e\u0301 \u00b2" -> "é 2" -> [26, 25]
    const auto norm_ids = eng->encode("e\xCC\x81 \xC2\xB2");
    LUKER_EXPECT_EQ(norm_ids.size(), static_cast<size_t>(2));
    LUKER_EXPECT_EQ(norm_ids[0], 26);
    LUKER_EXPECT_EQ(norm_ids[1], 25);
    LUKER_EXPECT_EQ(eng->decode(norm_ids.data(), norm_ids.size()), std::string("\xC3\xA9 2"));

    // Unsupported configurations must throw UnsupportedTokenizerError.
    const std::vector<std::string> unsupported_specs = {
        R"({"normalizer":null,"pre_tokenizer":{"type":"Whitespace"},"decoder":{"type":"ByteLevel"},"model":{"type":"BPE","vocab":{"a":0},"merges":[]}})",
        R"({"normalizer":null,"pre_tokenizer":null,"decoder":{"type":"Metaspace"},"model":{"type":"Unigram","vocab":[["a",0.0]]}})",
        R"({"normalizer":null,"pre_tokenizer":{"type":"ByteLevel","use_regex":true},"decoder":{"type":"Metaspace"},"model":{"type":"BPE","vocab":{"a":0},"merges":[]}})",
        R"({"normalizer":null,"pre_tokenizer":{"type":"ByteLevel","use_regex":true},"decoder":{"type":"ByteLevel"},"model":{"type":"BPE","continuing_subword_prefix":"##","vocab":{"a":0},"merges":[]}})",
        R"({"normalizer":null,"pre_tokenizer":{"type":"ByteLevel","use_regex":true},"decoder":{"type":"ByteLevel"},"model":{"type":"BPE","byte_fallback":true,"vocab":{"a":0},"merges":[]}})",
        R"({"normalizer":null,"pre_tokenizer":{"type":"Sequence","pretokenizers":[{"type":"ByteLevel","use_regex":true},{"type":"Digits","individual_digits":true}]},"decoder":{"type":"ByteLevel"},"model":{"type":"BPE","vocab":{"a":0},"merges":[]}})",
    };
    for (const auto& spec : unsupported_specs) {
        bool threw_unsupported = false;
        try {
            (void)HfBpeEngine::load_from_bytes(
                reinterpret_cast<const uint8_t*>(spec.data()),
                spec.size());
        } catch (const UnsupportedTokenizerError&) {
            threw_unsupported = true;
        }
        LUKER_EXPECT_TRUE(threw_unsupported);
    }

    // Excessively sparse token IDs must throw UnsupportedTokenizerError without huge allocations.
    const std::string sparse_spec = R"({
        "normalizer": null,
        "pre_tokenizer": { "type": "ByteLevel", "use_regex": true },
        "decoder": { "type": "ByteLevel" },
        "model": { "type": "BPE", "vocab": { "a": 2147483647 }, "merges": [] }
    })";
    bool threw_sparse = false;
    try {
        (void)HfBpeEngine::load_from_bytes(
            reinterpret_cast<const uint8_t*>(sparse_spec.data()),
            sparse_spec.size());
    } catch (const UnsupportedTokenizerError&) {
        threw_sparse = true;
    }
    LUKER_EXPECT_TRUE(threw_sparse);

    // fuse_unk=true fuses consecutive unknown single-byte fallback tokens before merging.
    const std::string fuse_unk_spec = R"({
        "normalizer": null,
        "pre_tokenizer": { "type": "ByteLevel", "add_prefix_space": false, "use_regex": true },
        "decoder": { "type": "ByteLevel", "add_prefix_space": false, "use_regex": true },
        "model": {
            "type": "BPE",
            "unk_token": "<unk>",
            "fuse_unk": true,
            "vocab": { "<unk>": 0, "a": 1 },
            "merges": []
        }
    })";
    auto fuse_eng = HfBpeEngine::load_from_bytes(
        reinterpret_cast<const uint8_t*>(fuse_unk_spec.data()),
        fuse_unk_spec.size());
    const auto fused_ids = fuse_eng->encode("axyza");
    LUKER_EXPECT_EQ(fused_ids.size(), static_cast<size_t>(3));
    LUKER_EXPECT_EQ(fused_ids[0], 1);
    LUKER_EXPECT_EQ(fused_ids[1], 0);
    LUKER_EXPECT_EQ(fused_ids[2], 1);

    // Malformed merges must throw std::invalid_argument rather than silently skipping.
    const std::string bad_merge_spec = R"({
        "normalizer": null,
        "pre_tokenizer": { "type": "ByteLevel", "use_regex": true },
        "decoder": { "type": "ByteLevel" },
        "model": { "type": "BPE", "vocab": { "a": 0, "b": 1 }, "merges": ["a missing_tok"] }
    })";
    bool threw_bad_merge = false;
    try {
        (void)HfBpeEngine::load_from_bytes(
            reinterpret_cast<const uint8_t*>(bad_merge_spec.data()),
            bad_merge_spec.size());
    } catch (const std::invalid_argument&) {
        threw_bad_merge = true;
    }
    LUKER_EXPECT_TRUE(threw_bad_merge);
}

int main() {
    return luker::test::run_all();
}

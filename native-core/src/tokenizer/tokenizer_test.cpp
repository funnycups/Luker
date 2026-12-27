#include "bpe_engine.hpp"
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

    // Special token policy: allowed vs disallowed
    SpecialTokenPolicy allow_all;
    allow_all.allow_all = true;
    const auto with_special = eng->encode("hello<|endoftext|> world", allow_all);
    LUKER_EXPECT_EQ(with_special.size(), static_cast<size_t>(3));
    LUKER_EXPECT_EQ(with_special[0], 259u);
    LUKER_EXPECT_EQ(with_special[1], 500u);
    LUKER_EXPECT_EQ(with_special[2], 260u);

    SpecialTokenPolicy disallow_all;
    disallow_all.disallow_all = true;
    bool threw = false;
    try {
        (void)eng->encode("hello<|endoftext|>", disallow_all);
    } catch (const std::runtime_error&) {
        threw = true;
    }
    LUKER_EXPECT_TRUE(threw);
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
}

int main() {
    return luker::test::run_all();
}

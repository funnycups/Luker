#include "image_engine.hpp"
#include "luker_native/core_metadata.hpp"
#include "test_harness.hpp"
#include "zlib.h"

#include <array>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace {

using namespace luker::native::image;

// Valid 8x6 lossy VP8 WebP fixture (primarily #336699 with red/green corners).
constexpr std::array<uint8_t, 158> kWebp8x6 = {
    0x52, 0x49, 0x46, 0x46, 0x96, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x20, 0x8a, 0x00, 0x00, 0x00, 0x90, 0x03, 0x00, 0x9d,
    0x01, 0x2a, 0x08, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x25, 0xb0, 0x02,
    0x74, 0xba, 0x01, 0xf8, 0x01, 0xfa, 0x80, 0x8b, 0x33, 0xf6, 0x00, 0xfd,
    0x33, 0xf4, 0x80, 0x06, 0x14, 0xbe, 0xca, 0xf9, 0x00, 0x00, 0xfe, 0xff,
    0xfd, 0xc1, 0x1b, 0x09, 0x1f, 0x53, 0x7d, 0xad, 0xff, 0x8d, 0x66, 0xf5,
    0x31, 0xff, 0xa4, 0x1b, 0xc7, 0x9b, 0xf7, 0x7f, 0xe7, 0xbf, 0xff, 0xef,
    0xff, 0xd2, 0x7a, 0x1d, 0xdb, 0x6a, 0x1c, 0x72, 0x1f, 0x10, 0x90, 0xfa,
    0x26, 0xff, 0xea, 0x0e, 0x1f, 0x83, 0x93, 0xbb, 0xfd, 0x39, 0xd5, 0xc6,
    0x77, 0xe7, 0x5b, 0xff, 0xc0, 0xee, 0xc7, 0x66, 0xd9, 0x3e, 0xff, 0x34,
    0x45, 0xf9, 0xff, 0xfd, 0x03, 0xff, 0xff, 0xb3, 0x5f, 0x2c, 0xb5, 0xb1,
    0x27, 0xf8, 0xdb, 0x57, 0xbb, 0xff, 0x6b, 0x47, 0x0f, 0xc9, 0xa8, 0xb9,
    0x37, 0x2d, 0x7d, 0xd7, 0x1f, 0x3f, 0xfe, 0x0d, 0xff, 0xfa, 0xa7, 0x20,
    0x00, 0x00,
};

// Build a valid solid-color 16x10 PNG via our own encoder starting from WebP,
// then verify PNG round-trip and metadata operations.
std::vector<uint8_t> make_test_png(int32_t w, int32_t h) {
    ProcessOptions opts;
    opts.resize = ResizeSpec{true, w, h, ResizeMode::Exact};
    opts.format = OutputFormat::Png;
    return process_image(kWebp8x6, opts).buffer;
}

}  // namespace

LUKER_TEST(image_engine_reports_available) {
    LUKER_EXPECT_TRUE(luker::native::image_engine_available());
    LUKER_EXPECT_TRUE(luker::native::get_engine_capabilities().image);
}

LUKER_TEST(webp_probe_decode_resize_and_encode_png_jpeg) {
    const auto probed = probe_image(kWebp8x6);
    LUKER_EXPECT_EQ(probed.format, std::string("webp"));
    LUKER_EXPECT_EQ(probed.width, 8);
    LUKER_EXPECT_EQ(probed.height, 6);
    LUKER_EXPECT_FALSE(probed.is_animated);

    // Transcode WebP -> resized PNG (cover 12x12)
    ProcessOptions png_opts;
    png_opts.resize = ResizeSpec{true, 12, 12, ResizeMode::Cover};
    png_opts.format = OutputFormat::Png;
    const auto png_res = process_image(kWebp8x6, png_opts);
    LUKER_EXPECT_EQ(png_res.format, std::string("png"));
    LUKER_EXPECT_EQ(png_res.width, 12);
    LUKER_EXPECT_EQ(png_res.height, 12);
    LUKER_EXPECT_EQ(png_res.source_width, 8);
    LUKER_EXPECT_EQ(png_res.source_height, 6);
    LUKER_EXPECT_TRUE(is_valid_png(png_res.buffer));

    const auto probed_png = probe_image(png_res.buffer);
    LUKER_EXPECT_EQ(probed_png.format, std::string("png"));
    LUKER_EXPECT_EQ(probed_png.width, 12);
    LUKER_EXPECT_EQ(probed_png.height, 12);
    LUKER_EXPECT_FALSE(probed_png.is_animated);

    // Transcode WebP -> cropped & contained JPEG
    ProcessOptions jpg_opts;
    jpg_opts.crop = CropRect{true, 1.0, 1.0, 6.0, 4.0};
    jpg_opts.resize = ResizeSpec{true, 12, 12, ResizeMode::Contain};
    jpg_opts.format = OutputFormat::Jpeg;
    jpg_opts.quality = 90;
    const auto jpg_res = process_image(kWebp8x6, jpg_opts);
    LUKER_EXPECT_EQ(jpg_res.format, std::string("jpeg"));
    LUKER_EXPECT_EQ(jpg_res.width, 12);
    LUKER_EXPECT_EQ(jpg_res.height, 8);
    LUKER_EXPECT_EQ(jpg_res.source_width, 8);
    LUKER_EXPECT_EQ(jpg_res.source_height, 6);

    const auto probed_jpg = probe_image(jpg_res.buffer);
    LUKER_EXPECT_EQ(probed_jpg.format, std::string("jpeg"));
    LUKER_EXPECT_EQ(probed_jpg.width, 12);
    LUKER_EXPECT_EQ(probed_jpg.height, 8);
    LUKER_EXPECT_FALSE(probed_jpg.is_animated);
}

LUKER_TEST(card_png_write_read_precedence_and_strip_roundtrip) {
    const auto base_png = make_test_png(16, 12);
    LUKER_EXPECT_TRUE(is_valid_png(base_png));

    // Base PNG has no card metadata.
    bool threw_no_meta = false;
    try {
        (void)read_card_chunks(base_png);
    } catch (const ImageError& err) {
        threw_no_meta = (err.code() == "PNG_NO_METADATA");
    }
    LUKER_EXPECT_TRUE(threw_no_meta);

    // Write V2-only chunk with Unicode + emoji.
    const std::string v2_json = "{\"spec\":\"chara_card_v2\",\"data\":{\"name\":\"测试🙂\"}}";
    const auto v2_png = write_card_png(base_png, {CardTextChunk{"chara", v2_json}});
    LUKER_EXPECT_TRUE(is_valid_png(v2_png));
    const auto read_v2 = read_card_chunks(v2_png);
    LUKER_EXPECT_EQ(read_v2.keyword, std::string("chara"));
    LUKER_EXPECT_EQ(read_v2.data, v2_json);

    // Write dual-chunk (chara + ccv3): ccv3 takes precedence.
    const std::string v3_json = "{\"spec\":\"chara_card_v3\",\"data\":{\"name\":\"V3版本\"}}";
    const auto compat_png = write_card_png(v2_png, {
        CardTextChunk{"chara", v2_json},
        CardTextChunk{"ccv3", v3_json},
    });
    const auto read_v3 = read_card_chunks(compat_png);
    LUKER_EXPECT_EQ(read_v3.keyword, std::string("ccv3"));
    LUKER_EXPECT_EQ(read_v3.data, v3_json);

    // Strip metadata returns structurally identical PNG without chara/ccv3.
    const auto stripped = strip_card_metadata(compat_png);
    LUKER_EXPECT_TRUE(is_valid_png(stripped));
    LUKER_EXPECT_EQ(stripped.size(), base_png.size());
    LUKER_EXPECT_TRUE(std::memcmp(stripped.data(), base_png.data(), base_png.size()) == 0);
}

LUKER_TEST(png_validation_rejects_corrupt_crc_and_truncation) {
    const auto base_png = make_test_png(8, 8);
    auto bad_crc = base_png;
    bad_crc[16] ^= 0xFFu;
    LUKER_EXPECT_FALSE(is_valid_png(bad_crc));

    bool threw_bad_crc = false;
    try {
        (void)read_card_chunks(bad_crc);
    } catch (const ImageError& err) {
        threw_bad_crc = (err.code() == "PNG_BAD_CRC");
    }
    LUKER_EXPECT_TRUE(threw_bad_crc);

    std::vector<uint8_t> truncated(base_png.begin(), base_png.begin() + 20);
    LUKER_EXPECT_FALSE(is_valid_png(truncated));
    bool threw_truncated = false;
    try {
        (void)read_card_chunks(truncated);
    } catch (const ImageError& err) {
        threw_truncated = (err.code() == "PNG_TRUNCATED");
    }
    LUKER_EXPECT_TRUE(threw_truncated);
}

LUKER_TEST(average_color_hex_returns_valid_rgb_hex) {
    const std::string hex = average_color_hex(kWebp8x6);
    LUKER_EXPECT_EQ(hex.size(), static_cast<size_t>(7));
    LUKER_EXPECT_EQ(hex[0], '#');
    // Fixture is predominantly #336699 so blue channel must exceed red channel.
    const int r = std::stoi(hex.substr(1, 2), nullptr, 16);
    const int b = std::stoi(hex.substr(5, 2), nullptr, 16);
    LUKER_EXPECT_TRUE(b > r);
}

// Valid 2x2 RGBA PNG fixture:
//   (0,0) = transparent (0,0,0,0)
//   (1,0) = semi-transparent red (255,0,0,128)
//   (0,1) = opaque green (0,255,0,255)
//   (1,1) = opaque blue (0,0,255,255)
constexpr std::array<uint8_t, 78> kTransparentPng2x2 = {
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x72, 0xB6, 0x0D, 0x24, 0x00, 0x00, 0x00,
    0x15, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x60, 0x00, 0x82, 0xFF,
    0x0C, 0x0C, 0x0D, 0x20, 0x12, 0x48, 0xFF, 0xFF, 0x0F, 0x00, 0x20, 0xF6,
    0x05, 0x7C, 0x16, 0xC1, 0x6A, 0xE6, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
};

LUKER_TEST(webp_encode_opaque_and_transparent_rgba_with_resize_roundtrip) {
    // 1. Opaque PNG -> resized WebP -> probe & decode roundtrip
    const auto opaque_png = make_test_png(32, 24);
    ProcessOptions webp_opts;
    webp_opts.resize = ResizeSpec{true, 16, 12, ResizeMode::Exact};
    webp_opts.format = OutputFormat::Webp;
    webp_opts.quality = 84;
    const auto webp_res = process_image(opaque_png, webp_opts);
    LUKER_EXPECT_EQ(webp_res.format, std::string("webp"));
    LUKER_EXPECT_EQ(webp_res.width, 16);
    LUKER_EXPECT_EQ(webp_res.height, 12);
    LUKER_EXPECT_EQ(webp_res.source_width, 32);
    LUKER_EXPECT_EQ(webp_res.source_height, 24);
    LUKER_EXPECT_TRUE(webp_res.buffer.size() >= 12);
    LUKER_EXPECT_TRUE(std::memcmp(webp_res.buffer.data(), "RIFF", 4) == 0);
    LUKER_EXPECT_TRUE(std::memcmp(webp_res.buffer.data() + 8, "WEBP", 4) == 0);

    const auto probed_webp = probe_image(webp_res.buffer);
    LUKER_EXPECT_EQ(probed_webp.format, std::string("webp"));
    LUKER_EXPECT_EQ(probed_webp.width, 16);
    LUKER_EXPECT_EQ(probed_webp.height, 12);
    LUKER_EXPECT_FALSE(probed_webp.is_animated);

    // Roundtrip decode WebP -> PNG succeeds and preserves dimensions.
    ProcessOptions roundtrip_opts;
    roundtrip_opts.format = OutputFormat::Png;
    const auto roundtrip_png = process_image(webp_res.buffer, roundtrip_opts);
    LUKER_EXPECT_TRUE(is_valid_png(roundtrip_png.buffer));
    LUKER_EXPECT_EQ(roundtrip_png.width, 16);
    LUKER_EXPECT_EQ(roundtrip_png.height, 12);

    // 2. Transparent RGBA PNG -> WebP preserves alpha channel (VP8X + ALPH) and decodes cleanly.
    LUKER_EXPECT_TRUE(is_valid_png(kTransparentPng2x2));
    ProcessOptions alpha_opts;
    alpha_opts.resize = ResizeSpec{true, 8, 8, ResizeMode::Exact};
    alpha_opts.format = OutputFormat::Webp;
    alpha_opts.quality = 90;
    const auto alpha_webp = process_image(kTransparentPng2x2, alpha_opts);
    LUKER_EXPECT_EQ(alpha_webp.format, std::string("webp"));
    LUKER_EXPECT_EQ(alpha_webp.width, 8);
    LUKER_EXPECT_EQ(alpha_webp.height, 8);
    LUKER_EXPECT_EQ(alpha_webp.source_width, 2);
    LUKER_EXPECT_EQ(alpha_webp.source_height, 2);

    const auto probed_alpha = probe_image(alpha_webp.buffer);
    LUKER_EXPECT_EQ(probed_alpha.format, std::string("webp"));
    LUKER_EXPECT_EQ(probed_alpha.width, 8);
    LUKER_EXPECT_EQ(probed_alpha.height, 8);
    LUKER_EXPECT_FALSE(probed_alpha.is_animated);

    // Alpha WebP uses VP8X container with alpha flag (bit 4 of VP8X flags byte at offset 20).
    LUKER_EXPECT_TRUE(alpha_webp.buffer.size() > 20);
    LUKER_EXPECT_TRUE(std::memcmp(alpha_webp.buffer.data() + 12, "VP8X", 4) == 0);
    LUKER_EXPECT_TRUE((alpha_webp.buffer[20] & 0x10u) != 0);

    // Decode the encoded transparent WebP back to PNG to confirm decoder interoperability.
    const auto decoded_alpha = process_image(alpha_webp.buffer, roundtrip_opts);
    LUKER_EXPECT_TRUE(is_valid_png(decoded_alpha.buffer));
    LUKER_EXPECT_EQ(decoded_alpha.width, 8);
    LUKER_EXPECT_EQ(decoded_alpha.height, 8);
}

LUKER_TEST(decode_rejects_oversized_pixel_bomb_before_allocation) {
    // Patch a valid 2x2 PNG IHDR width/height to 12000x12000 (144M pixels > 100M pixel ceiling)
    // and recompute the IHDR CRC so header probing accepts it while decode_to_rgba must reject it
    // before allocating ~576 MiB of RGBA pixel memory.
    std::vector<uint8_t> oversized_png(kTransparentPng2x2.begin(), kTransparentPng2x2.end());
    auto write_be32 = [](uint8_t* p, uint32_t v) {
        p[0] = static_cast<uint8_t>((v >> 24) & 0xFFu);
        p[1] = static_cast<uint8_t>((v >> 16) & 0xFFu);
        p[2] = static_cast<uint8_t>((v >> 8) & 0xFFu);
        p[3] = static_cast<uint8_t>(v & 0xFFu);
    };
    write_be32(oversized_png.data() + 16, 12000u);
    write_be32(oversized_png.data() + 20, 12000u);
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 12; i < 29; ++i) {
        crc ^= oversized_png[i];
        for (int b = 0; b < 8; ++b) {
            crc = (crc & 1u) ? (0xEDB88320u ^ (crc >> 1)) : (crc >> 1);
        }
    }
    write_be32(oversized_png.data() + 29, crc ^ 0xFFFFFFFFu);

    const auto probed = probe_image(oversized_png);
    LUKER_EXPECT_EQ(probed.format, std::string("png"));
    LUKER_EXPECT_EQ(probed.width, 12000);
    LUKER_EXPECT_EQ(probed.height, 12000);

    bool avg_rejected = false;
    try {
        (void)average_color_hex(oversized_png);
    } catch (const ImageError& err) {
        avg_rejected = (err.code() == "IMAGE_TOO_LARGE");
    }
    LUKER_EXPECT_TRUE(avg_rejected);

    bool process_rejected = false;
    try {
        ProcessOptions opts;
        opts.format = OutputFormat::Png;
        (void)process_image(oversized_png, opts);
    } catch (const ImageError& err) {
        process_rejected = (err.code() == "IMAGE_TOO_LARGE");
    }
    LUKER_EXPECT_TRUE(process_rejected);

    // Oversized VP8X WebP header (12000x12000) must also be rejected before WebPDecodeRGBA.
    const std::array<uint8_t, 30> oversized_webp = {
        'R', 'I', 'F', 'F', 22, 0, 0, 0,
        'W', 'E', 'B', 'P',
        'V', 'P', '8', 'X', 10, 0, 0, 0,
        0x00, 0x00, 0x00, 0x00,
        0xDF, 0x2E, 0x00,  // canvas width - 1 = 11999 (0x002EDF)
        0xDF, 0x2E, 0x00,  // canvas height - 1 = 11999 (0x002EDF)
    };
    const auto probed_webp = probe_image(oversized_webp);
    LUKER_EXPECT_EQ(probed_webp.width, 12000);
    LUKER_EXPECT_EQ(probed_webp.height, 12000);

    bool webp_rejected = false;
    try {
        (void)average_color_hex(oversized_webp);
    } catch (const ImageError& err) {
        webp_rejected = (err.code() == "IMAGE_TOO_LARGE");
    }
    LUKER_EXPECT_TRUE(webp_rejected);

    // Oversized resize target from a tiny valid image must also be rejected.
    bool resize_rejected = false;
    try {
        ProcessOptions resize_opts;
        resize_opts.resize = ResizeSpec{true, 12000, 12000, ResizeMode::Exact};
        resize_opts.format = OutputFormat::Png;
        (void)process_image(kWebp8x6, resize_opts);
    } catch (const ImageError& err) {
        resize_rejected = (err.code() == "IMAGE_TOO_LARGE");
    }
    LUKER_EXPECT_TRUE(resize_rejected);

    // Custom dynamic max_pixels budget rejects images larger than the caller budget.
    bool custom_budget_rejected = false;
    try {
        (void)average_color_hex(kWebp8x6, 20);
    } catch (const ImageError& err) {
        custom_budget_rejected = (err.code() == "IMAGE_TOO_LARGE");
    }
    LUKER_EXPECT_TRUE(custom_budget_rejected);

    // Oversized JPEG SOF0 header (12000x12000 and 65535x65535) must report IMAGE_TOO_LARGE before pixel allocation.
    const std::array<uint8_t, 24> oversized_jpeg = {
        0xFF, 0xD8,
        0xFF, 0xC0, 0x00, 0x0B,
        0x08,
        0x2E, 0xE0,
        0x2E, 0xE0,
        0x01,
        0x01, 0x11, 0x00,
        0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F,
    };
    const auto probed_jpg = probe_image(oversized_jpeg);
    LUKER_EXPECT_EQ(probed_jpg.format, std::string("jpeg"));
    LUKER_EXPECT_EQ(probed_jpg.width, 12000);
    LUKER_EXPECT_EQ(probed_jpg.height, 12000);

    for (uint16_t dim : {uint16_t{12000}, uint16_t{65535}}) {
        auto jpg = oversized_jpeg;
        jpg[7] = static_cast<uint8_t>((dim >> 8) & 0xFFu);
        jpg[8] = static_cast<uint8_t>(dim & 0xFFu);
        jpg[9] = static_cast<uint8_t>((dim >> 8) & 0xFFu);
        jpg[10] = static_cast<uint8_t>(dim & 0xFFu);
        bool jpg_rejected = false;
        try {
            (void)average_color_hex(jpg);
        } catch (const ImageError& err) {
            jpg_rejected = (err.code() == "IMAGE_TOO_LARGE");
        }
        LUKER_EXPECT_TRUE(jpg_rejected);
    }
}

LUKER_TEST(libspng_ancillary_ztxt_bomb_exif_orientation_and_compressed_card_chunks) {
    // 1. libspng transparent PNG preserves alpha (color_type=6), opaque encodes compact RGB (color_type=2).
    ProcessOptions png_opts;
    png_opts.format = OutputFormat::Png;
    const auto alpha_png = process_image(kTransparentPng2x2, png_opts);
    LUKER_EXPECT_TRUE(is_valid_png(alpha_png.buffer));
    LUKER_EXPECT_EQ(alpha_png.buffer[25], static_cast<uint8_t>(6));

    const auto opaque_png = process_image(kWebp8x6, png_opts);
    LUKER_EXPECT_TRUE(is_valid_png(opaque_png.buffer));
    LUKER_EXPECT_EQ(opaque_png.buffer[25], static_cast<uint8_t>(2));

    // 2. Helper to build a valid PNG chunk with CRC32.
    auto make_chunk = [](const char type[4], const std::vector<uint8_t>& payload) {
        std::vector<uint8_t> out(12 + payload.size());
        const uint32_t len = static_cast<uint32_t>(payload.size());
        out[0] = static_cast<uint8_t>((len >> 24) & 0xFFu);
        out[1] = static_cast<uint8_t>((len >> 16) & 0xFFu);
        out[2] = static_cast<uint8_t>((len >> 8) & 0xFFu);
        out[3] = static_cast<uint8_t>(len & 0xFFu);
        std::memcpy(out.data() + 4, type, 4);
        if (!payload.empty()) {
            std::memcpy(out.data() + 8, payload.data(), payload.size());
        }
        uint32_t crc = 0xFFFFFFFFu;
        for (size_t i = 4; i < 8 + payload.size(); ++i) {
            crc ^= out[i];
            for (int b = 0; b < 8; ++b) {
                crc = (crc & 1u) ? (0xEDB88320u ^ (crc >> 1)) : (crc >> 1);
            }
        }
        const uint32_t final_crc = crc ^ 0xFFFFFFFFu;
        const size_t cpos = 8 + payload.size();
        out[cpos] = static_cast<uint8_t>((final_crc >> 24) & 0xFFu);
        out[cpos + 1] = static_cast<uint8_t>((final_crc >> 16) & 0xFFu);
        out[cpos + 2] = static_cast<uint8_t>((final_crc >> 8) & 0xFFu);
        out[cpos + 3] = static_cast<uint8_t>(final_crc & 0xFFu);
        return out;
    };

    auto deflate_bytes = [](const uint8_t* src, size_t len) {
        uLongf bound = compressBound(static_cast<uLong>(len));
        std::vector<uint8_t> dst(bound);
        if (compress2(dst.data(), &bound, src, static_cast<uLong>(len), 1) != Z_OK) {
            return std::vector<uint8_t>{};
        }
        dst.resize(bound);
        return dst;
    };

    // 3. Compressed zTXt and iTXt character card chunks read and strip cleanly.
    // Base64 of {"name":"ZtxtCard"} is eyJuYW1lIjoiWnR4dENhcmQifQ==
    const std::string b64_v2 = "eyJuYW1lIjoiWnR4dENhcmQifQ==";
    const auto comp_v2 = deflate_bytes(reinterpret_cast<const uint8_t*>(b64_v2.data()), b64_v2.size());
    std::vector<uint8_t> ztxt_payload = {'c', 'h', 'a', 'r', 'a', 0, 0};
    ztxt_payload.insert(ztxt_payload.end(), comp_v2.begin(), comp_v2.end());
    const auto ztxt_chunk = make_chunk("zTXt", ztxt_payload);

    std::vector<uint8_t> ztxt_png(opaque_png.buffer.begin(), opaque_png.buffer.end() - 12);
    ztxt_png.insert(ztxt_png.end(), ztxt_chunk.begin(), ztxt_chunk.end());
    ztxt_png.insert(ztxt_png.end(), opaque_png.buffer.end() - 12, opaque_png.buffer.end());

    const auto ztxt_read = read_card_chunks(ztxt_png);
    LUKER_EXPECT_EQ(ztxt_read.keyword, std::string("chara"));
    LUKER_EXPECT_EQ(ztxt_read.data, std::string("{\"name\":\"ZtxtCard\"}"));
    const auto ztxt_stripped = strip_card_metadata(ztxt_png);
    LUKER_EXPECT_EQ(ztxt_stripped.size(), opaque_png.buffer.size());

    // Compressed iTXt ccv3 takes precedence over zTXt chara and strips both!
    // Base64 of {"name":"ItxtV3"} is eyJuYW1lIjoiSXR4dFYzIn0=
    const std::string b64_v3 = "eyJuYW1lIjoiSXR4dFYzIn0=";
    const auto comp_v3 = deflate_bytes(reinterpret_cast<const uint8_t*>(b64_v3.data()), b64_v3.size());
    std::vector<uint8_t> itxt_payload = {'c', 'c', 'v', '3', 0, 1, 0, 0, 0};
    itxt_payload.insert(itxt_payload.end(), comp_v3.begin(), comp_v3.end());
    const auto itxt_chunk = make_chunk("iTXt", itxt_payload);

    std::vector<uint8_t> dual_comp_png(ztxt_png.begin(), ztxt_png.end() - 12);
    dual_comp_png.insert(dual_comp_png.end(), itxt_chunk.begin(), itxt_chunk.end());
    dual_comp_png.insert(dual_comp_png.end(), ztxt_png.end() - 12, ztxt_png.end());

    const auto itxt_read = read_card_chunks(dual_comp_png);
    LUKER_EXPECT_EQ(itxt_read.keyword, std::string("ccv3"));
    LUKER_EXPECT_EQ(itxt_read.data, std::string("{\"name\":\"ItxtV3\"}"));
    const auto dual_stripped = strip_card_metadata(dual_comp_png);
    LUKER_EXPECT_EQ(dual_stripped.size(), opaque_png.buffer.size());

    // 4. 70 MiB compressed zTXt bomb before IDAT is rejected by patched spng__inflate_stream cache limit.
    std::vector<uint8_t> zeroes_70m(70u * 1024u * 1024u, 0);
    const auto bomb_stream = deflate_bytes(zeroes_70m.data(), zeroes_70m.size());
    std::vector<uint8_t>().swap(zeroes_70m);
    std::vector<uint8_t> bomb_ztxt_payload = {'n', 'o', 't', 'e', 0, 0};
    bomb_ztxt_payload.insert(bomb_ztxt_payload.end(), bomb_stream.begin(), bomb_stream.end());
    const auto bomb_ztxt_chunk = make_chunk("zTXt", bomb_ztxt_payload);

    const size_t ihdr_end = 8 + 4 + 4 + 13 + 4;
    std::vector<uint8_t> ztxt_bomb_png(opaque_png.buffer.begin(), opaque_png.buffer.begin() + ihdr_end);
    ztxt_bomb_png.insert(ztxt_bomb_png.end(), bomb_ztxt_chunk.begin(), bomb_ztxt_chunk.end());
    ztxt_bomb_png.insert(ztxt_bomb_png.end(), opaque_png.buffer.begin() + ihdr_end, opaque_png.buffer.end());

    bool ztxt_bomb_rejected = false;
    try {
        (void)average_color_hex(ztxt_bomb_png);
    } catch (const ImageError& err) {
        ztxt_bomb_rejected = (err.code() == "IMAGE_TOO_LARGE");
    }
    LUKER_EXPECT_TRUE(ztxt_bomb_rejected);

    // 5. JPEG EXIF Orientation 6 (90 deg CW) swaps dimensions in probe_image and rotates pixels in process_image.
    ProcessOptions base_jpg_opts;
    base_jpg_opts.format = OutputFormat::Jpeg;
    base_jpg_opts.quality = 95;
    const auto raw_jpg = process_image(kWebp8x6, base_jpg_opts).buffer;  // 8x6 JPEG

    // Inject APP1 Exif ("MM" big-endian, Orientation = 6) right after SOI (0xFF 0xD8).
    const std::array<uint8_t, 32> app1_orient6 = {
        0xFF, 0xE1, 0x00, 0x1E,
        'E', 'x', 'i', 'f', 0x00, 0x00,
        'M', 'M', 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08,
        0x00, 0x01,
        0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00,
    };
    std::vector<uint8_t> exif_jpg;
    exif_jpg.insert(exif_jpg.end(), raw_jpg.begin(), raw_jpg.begin() + 2);
    exif_jpg.insert(exif_jpg.end(), app1_orient6.begin(), app1_orient6.end());
    exif_jpg.insert(exif_jpg.end(), raw_jpg.begin() + 2, raw_jpg.end());

    const auto probed_exif = probe_image(exif_jpg);
    LUKER_EXPECT_EQ(probed_exif.format, std::string("jpeg"));
    LUKER_EXPECT_EQ(probed_exif.width, 6);
    LUKER_EXPECT_EQ(probed_exif.height, 8);

    const auto rotated_res = process_image(exif_jpg, png_opts);
    LUKER_EXPECT_EQ(rotated_res.width, 6);
    LUKER_EXPECT_EQ(rotated_res.height, 8);
    LUKER_EXPECT_EQ(rotated_res.source_width, 6);
    LUKER_EXPECT_EQ(rotated_res.source_height, 8);

    // 6. OS/2 12-byte BITMAPCOREHEADER BMP probes uint16 dimensions cleanly; negative crop intersects bounds.
    const std::array<uint8_t, 26> os2_bmp = {
        'B', 'M', 26, 0, 0, 0, 0, 0, 0, 0, 26, 0, 0, 0,
        12, 0, 0, 0,  // BITMAPCOREHEADER size = 12
        19, 0,        // width = 19
        7, 0,         // height = 7
        1, 0, 24, 0,
    };
    const auto probed_bmp = probe_image(os2_bmp);
    LUKER_EXPECT_EQ(probed_bmp.format, std::string("bmp"));
    LUKER_EXPECT_EQ(probed_bmp.width, 19);
    LUKER_EXPECT_EQ(probed_bmp.height, 7);

    ProcessOptions neg_crop_opts;
    neg_crop_opts.crop = CropRect{true, -2.0, -1.0, 6.0, 4.0};
    neg_crop_opts.format = OutputFormat::Png;
    const auto neg_cropped = process_image(kWebp8x6, neg_crop_opts);
    LUKER_EXPECT_EQ(neg_cropped.width, 4);
    LUKER_EXPECT_EQ(neg_cropped.height, 3);
}

int main() {
    return luker::test::run_all();
}

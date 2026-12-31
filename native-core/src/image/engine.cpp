#include "image_engine.hpp"
#include "luker_native/core_metadata.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <limits>
#include <memory>

#if defined(__ARM_FEATURE_CRC32)
#include <arm_acle.h>
#endif

#define STBI_NO_STDIO
#define STBI_NO_PSD
#define STBI_NO_TGA
#define STBI_NO_HDR
#define STBI_NO_PIC
#define STBI_NO_PNM
#include "stb_image.h"
#include "stb_image_resize2.h"
#include "stb_image_write.h"

#include "src/webp/decode.h"
#include "src/webp/encode.h"

namespace luker::native {

bool image_engine_available() noexcept {
    return true;
}

}  // namespace luker::native

namespace luker::native::image {

namespace {

constexpr std::array<uint8_t, 8> kPngSignature = {
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
};

#if !defined(__ARM_FEATURE_CRC32)
// Standard IEEE 802.3 CRC-32 Slice-by-8 tables (polynomial 0xEDB88320).
constexpr std::array<std::array<uint32_t, 256>, 8> make_crc32_tables() {
    std::array<std::array<uint32_t, 256>, 8> tables{};
    for (uint32_t i = 0; i < 256; ++i) {
        uint32_t c = i;
        for (int k = 0; k < 8; ++k) {
            c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
        }
        tables[0][i] = c;
    }
    for (uint32_t i = 0; i < 256; ++i) {
        uint32_t c = tables[0][i];
        for (size_t t = 1; t < 8; ++t) {
            c = tables[0][c & 0xFFu] ^ (c >> 8);
            tables[t][i] = c;
        }
    }
    return tables;
}

constexpr auto kCrc32Tables = make_crc32_tables();
#endif

uint32_t compute_crc32(const uint8_t* data, size_t len) noexcept {
    uint32_t crc = 0xFFFFFFFFu;
    size_t i = 0;

#if defined(__ARM_FEATURE_CRC32)
    while (i + 8 <= len) {
        uint64_t word = 0;
        std::memcpy(&word, data + i, sizeof(word));
        crc = __crc32d(crc, word);
        i += 8;
    }
    if (i + 4 <= len) {
        uint32_t word = 0;
        std::memcpy(&word, data + i, sizeof(word));
        crc = __crc32w(crc, word);
        i += 4;
    }
    while (i < len) {
        crc = __crc32b(crc, data[i++]);
    }
#else
    while (i + 8 <= len) {
        uint32_t lo = 0;
        uint32_t hi = 0;
        std::memcpy(&lo, data + i, 4);
        std::memcpy(&hi, data + i + 4, 4);
        lo ^= crc;
        crc = kCrc32Tables[7][lo & 0xFFu]
            ^ kCrc32Tables[6][(lo >> 8) & 0xFFu]
            ^ kCrc32Tables[5][(lo >> 16) & 0xFFu]
            ^ kCrc32Tables[4][(lo >> 24) & 0xFFu]
            ^ kCrc32Tables[3][hi & 0xFFu]
            ^ kCrc32Tables[2][(hi >> 8) & 0xFFu]
            ^ kCrc32Tables[1][(hi >> 16) & 0xFFu]
            ^ kCrc32Tables[0][(hi >> 24) & 0xFFu];
        i += 8;
    }
    while (i < len) {
        crc = kCrc32Tables[0][(crc ^ data[i++]) & 0xFFu] ^ (crc >> 8);
    }
#endif

    return crc ^ 0xFFFFFFFFu;
}

uint32_t read_be32(const uint8_t* p) noexcept {
    return (static_cast<uint32_t>(p[0]) << 24)
        | (static_cast<uint32_t>(p[1]) << 16)
        | (static_cast<uint32_t>(p[2]) << 8)
        | static_cast<uint32_t>(p[3]);
}

uint16_t read_be16(const uint8_t* p) noexcept {
    return static_cast<uint16_t>((static_cast<uint16_t>(p[0]) << 8) | static_cast<uint16_t>(p[1]));
}

uint16_t read_le16(const uint8_t* p) noexcept {
    return static_cast<uint16_t>(static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8));
}

int32_t read_le32_signed(const uint8_t* p) noexcept {
    const uint32_t u = static_cast<uint32_t>(p[0])
        | (static_cast<uint32_t>(p[1]) << 8)
        | (static_cast<uint32_t>(p[2]) << 16)
        | (static_cast<uint32_t>(p[3]) << 24);
    int32_t s = 0;
    std::memcpy(&s, &u, sizeof(s));
    return s;
}

bool has_png_signature(std::span<const uint8_t> data) noexcept {
    return data.size() >= kPngSignature.size()
        && std::memcmp(data.data(), kPngSignature.data(), kPngSignature.size()) == 0;
}

bool has_webp_signature(std::span<const uint8_t> data) noexcept {
    return data.size() >= 12
        && std::memcmp(data.data(), "RIFF", 4) == 0
        && std::memcmp(data.data() + 8, "WEBP", 4) == 0;
}

bool has_gif_signature(std::span<const uint8_t> data) noexcept {
    return data.size() >= 6
        && (std::memcmp(data.data(), "GIF87a", 6) == 0 || std::memcmp(data.data(), "GIF89a", 6) == 0);
}

bool has_jpeg_signature(std::span<const uint8_t> data) noexcept {
    return data.size() >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF;
}

bool has_bmp_signature(std::span<const uint8_t> data) noexcept {
    return data.size() >= 26 && data[0] == 'B' && data[1] == 'M';
}

char ascii_tolower(uint8_t ch) noexcept {
    return (ch >= 'A' && ch <= 'Z') ? static_cast<char>(ch + ('a' - 'A')) : static_cast<char>(ch);
}

bool equals_ascii_ci(const uint8_t* data, size_t len, const char* target) noexcept {
    size_t i = 0;
    for (; i < len && target[i] != '\0'; ++i) {
        if (ascii_tolower(data[i]) != target[i]) {
            return false;
        }
    }
    return i == len && target[i] == '\0';
}

void base64_encode_into(std::string_view input, uint8_t* dst) noexcept {
    static constexpr char kAlphabet[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const size_t n = input.size();
    const auto* src = reinterpret_cast<const uint8_t*>(input.data());
    size_t i = 0;
    size_t j = 0;
    while (i + 3 <= n) {
        const uint32_t triple = (static_cast<uint32_t>(src[i]) << 16)
            | (static_cast<uint32_t>(src[i + 1]) << 8)
            | static_cast<uint32_t>(src[i + 2]);
        dst[j++] = static_cast<uint8_t>(kAlphabet[(triple >> 18) & 0x3Fu]);
        dst[j++] = static_cast<uint8_t>(kAlphabet[(triple >> 12) & 0x3Fu]);
        dst[j++] = static_cast<uint8_t>(kAlphabet[(triple >> 6) & 0x3Fu]);
        dst[j++] = static_cast<uint8_t>(kAlphabet[triple & 0x3Fu]);
        i += 3;
    }
    const size_t rem = n - i;
    if (rem == 1) {
        const uint32_t triple = static_cast<uint32_t>(src[i]) << 16;
        dst[j++] = static_cast<uint8_t>(kAlphabet[(triple >> 18) & 0x3Fu]);
        dst[j++] = static_cast<uint8_t>(kAlphabet[(triple >> 12) & 0x3Fu]);
        dst[j++] = '=';
        dst[j++] = '=';
    } else if (rem == 2) {
        const uint32_t triple = (static_cast<uint32_t>(src[i]) << 16)
            | (static_cast<uint32_t>(src[i + 1]) << 8);
        dst[j++] = static_cast<uint8_t>(kAlphabet[(triple >> 18) & 0x3Fu]);
        dst[j++] = static_cast<uint8_t>(kAlphabet[(triple >> 12) & 0x3Fu]);
        dst[j++] = static_cast<uint8_t>(kAlphabet[(triple >> 6) & 0x3Fu]);
        dst[j++] = '=';
    }
}

constexpr std::array<int8_t, 256> make_base64_decode_table() {
    std::array<int8_t, 256> table{};
    for (auto& v : table) {
        v = -1;
    }
    for (int c = 'A'; c <= 'Z'; ++c) table[static_cast<size_t>(c)] = static_cast<int8_t>(c - 'A');
    for (int c = 'a'; c <= 'z'; ++c) table[static_cast<size_t>(c)] = static_cast<int8_t>(26 + (c - 'a'));
    for (int c = '0'; c <= '9'; ++c) table[static_cast<size_t>(c)] = static_cast<int8_t>(52 + (c - '0'));
    table[static_cast<size_t>('+')] = 62;
    table[static_cast<size_t>('-')] = 62;
    table[static_cast<size_t>('/')] = 63;
    table[static_cast<size_t>('_')] = 63;
    return table;
}

constexpr std::array<int8_t, 256> kBase64DecodeTable = make_base64_decode_table();

// Matches Node Buffer.from(str, 'base64') behavior with a fast 4-byte block
// path for clean contiguous base64 payloads and a fallback for whitespace/unpadded tails.
std::string base64_decode(const uint8_t* data, size_t len) {
    std::string out;
    out.resize((len / 4) * 3 + 3);
    char* dst = out.data();
    size_t out_len = 0;
    size_t i = 0;

    while (i + 4 <= len) {
        const int8_t v0 = kBase64DecodeTable[data[i]];
        const int8_t v1 = kBase64DecodeTable[data[i + 1]];
        const int8_t v2 = kBase64DecodeTable[data[i + 2]];
        const int8_t v3 = kBase64DecodeTable[data[i + 3]];
        if ((v0 | v1 | v2 | v3) < 0) {
            break;
        }
        const uint32_t triple = (static_cast<uint32_t>(v0) << 18)
            | (static_cast<uint32_t>(v1) << 12)
            | (static_cast<uint32_t>(v2) << 6)
            | static_cast<uint32_t>(v3);
        dst[out_len++] = static_cast<char>((triple >> 16) & 0xFFu);
        dst[out_len++] = static_cast<char>((triple >> 8) & 0xFFu);
        dst[out_len++] = static_cast<char>(triple & 0xFFu);
        i += 4;
    }

    uint32_t accum = 0;
    int bits = 0;
    for (; i < len; ++i) {
        const uint8_t ch = data[i];
        if (ch == '=') {
            break;
        }
        const int8_t val = kBase64DecodeTable[ch];
        if (val < 0) {
            continue;
        }
        accum = (accum << 6) | static_cast<uint32_t>(val);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            dst[out_len++] = static_cast<char>((accum >> bits) & 0xFFu);
        }
    }

    out.resize(out_len);
    return out;
}

struct ParsedPngChunk {
    size_t raw_offset = 0;
    size_t raw_length = 0;
    size_t data_offset = 0;
    uint32_t data_length = 0;
    char name[4] = {};
};

std::vector<ParsedPngChunk> parse_png_chunks(std::span<const uint8_t> data) {
    const uint8_t* bytes = data.data();
    const size_t len = data.size();
    if (!has_png_signature(data)) {
        throw ImageError("PNG_INVALID_HEADER", "Invalid .png file header");
    }

    std::vector<ParsedPngChunk> chunks;
    bool ended = false;
    size_t idx = 8;

    while (idx < len) {
        if (idx + 8 > len) {
            throw ImageError("PNG_TRUNCATED", ".png file ended prematurely: truncated chunk header");
        }
        const uint32_t chunk_len = read_be32(bytes + idx);
        const size_t type_start = idx + 4;
        const size_t data_start = idx + 8;

        ParsedPngChunk chunk;
        chunk.raw_offset = idx;
        chunk.data_offset = data_start;
        chunk.data_length = chunk_len;
        std::memcpy(chunk.name, bytes + type_start, 4);

        const std::string name_str(chunk.name, 4);

        if (chunks.empty() && name_str != "IHDR") {
            throw ImageError("PNG_MISSING_IHDR", "IHDR header missing");
        }

        if (name_str == "IEND") {
            ended = true;
            chunk.data_length = 0;
            chunk.raw_length = (idx + 12 <= len) ? 12 : (len - idx);
            chunks.push_back(chunk);
            break;
        }

        if (chunk_len > len - data_start || (len - data_start - chunk_len) < 4) {
            throw ImageError("PNG_TRUNCATED", ".png file ended prematurely: truncated " + name_str + " chunk");
        }

        const size_t crc_offset = data_start + chunk_len;
        const uint32_t crc_actual = read_be32(bytes + crc_offset);
        const uint32_t crc_expect = compute_crc32(bytes + type_start, static_cast<size_t>(chunk_len) + 4);
        if (crc_expect != crc_actual) {
            throw ImageError(
                "PNG_BAD_CRC",
                "CRC values for " + name_str + " header do not match, PNG file is likely corrupted");
        }

        chunk.raw_length = static_cast<size_t>(chunk_len) + 12;
        chunks.push_back(chunk);
        idx = crc_offset + 4;
    }

    if (!ended) {
        throw ImageError("PNG_MISSING_IEND", ".png file ended prematurely: no IEND header was found");
    }

    return chunks;
}

bool is_card_text_chunk(const uint8_t* bytes, const ParsedPngChunk& chunk) noexcept {
    if (std::memcmp(chunk.name, "tEXt", 4) != 0) {
        return false;
    }
    const uint8_t* payload = bytes + chunk.data_offset;
    const void* nul = std::memchr(payload, 0, chunk.data_length);
    if (nul == nullptr) {
        return false;
    }
    const size_t key_len = static_cast<size_t>(static_cast<const uint8_t*>(nul) - payload);
    return equals_ascii_ci(payload, key_len, "chara") || equals_ascii_ci(payload, key_len, "ccv3");
}

void append_text_chunk(std::vector<uint8_t>& out, const CardTextChunk& chunk) {
    if (chunk.keyword.empty() || chunk.keyword.size() > 79) {
        throw ImageError("PNG_INVALID_KEYWORD", "PNG tEXt keyword must be 1..79 bytes");
    }
    if (chunk.keyword.find('\0') != std::string::npos) {
        throw ImageError("PNG_INVALID_KEYWORD", "PNG tEXt keyword must not contain NUL bytes");
    }
    const size_t encoded_len = ((chunk.data.size() + 2) / 3) * 4;
    const uint64_t payload_size = static_cast<uint64_t>(chunk.keyword.size()) + 1u + static_cast<uint64_t>(encoded_len);
    if (payload_size > static_cast<uint64_t>(std::numeric_limits<uint32_t>::max())) {
        throw ImageError("PNG_CHUNK_TOO_LARGE", "PNG tEXt chunk exceeds 32-bit PNG length limit");
    }

    const size_t start = out.size();
    const size_t chunk_total = static_cast<size_t>(payload_size) + 12u;
    out.resize(start + chunk_total);
    uint8_t* dst = out.data() + start;

    const uint32_t len32 = static_cast<uint32_t>(payload_size);
    dst[0] = static_cast<uint8_t>((len32 >> 24) & 0xFFu);
    dst[1] = static_cast<uint8_t>((len32 >> 16) & 0xFFu);
    dst[2] = static_cast<uint8_t>((len32 >> 8) & 0xFFu);
    dst[3] = static_cast<uint8_t>(len32 & 0xFFu);
    dst[4] = 't';
    dst[5] = 'E';
    dst[6] = 'X';
    dst[7] = 't';
    std::memcpy(dst + 8, chunk.keyword.data(), chunk.keyword.size());
    dst[8 + chunk.keyword.size()] = 0;
    base64_encode_into(chunk.data, dst + 9 + chunk.keyword.size());

    const uint32_t crc = compute_crc32(dst + 4, static_cast<size_t>(payload_size) + 4u);
    uint8_t* crc_dst = dst + 8 + static_cast<size_t>(payload_size);
    crc_dst[0] = static_cast<uint8_t>((crc >> 24) & 0xFFu);
    crc_dst[1] = static_cast<uint8_t>((crc >> 16) & 0xFFu);
    crc_dst[2] = static_cast<uint8_t>((crc >> 8) & 0xFFu);
    crc_dst[3] = static_cast<uint8_t>(crc & 0xFFu);
}

// Decoded RGBA image buffer owned safely in C++ memory.
struct RgbaImage {
    std::vector<uint8_t> pixels;
    int32_t width = 0;
    int32_t height = 0;
};

// downstream-limit(hardware): 100M pixels expands to ~381 MiB per RGBA buffer (~1.15-1.5 GiB peak across decoder, RgbaImage copy, and resize/encode buffers), keeping single-image native allocations below container/mobile RAM limits.
constexpr uint64_t kMaxDecodePixels = 100'000'000ull;
constexpr uint64_t kMaxDecodeRgbaBytes = kMaxDecodePixels * 4ull;

void validate_decode_dimensions(int32_t width, int32_t height) {
    if (width <= 0 || height <= 0) {
        throw ImageError("IMAGE_INVALID_DIMENSIONS", "Image dimensions must be positive");
    }
    const uint64_t pixels = static_cast<uint64_t>(width) * static_cast<uint64_t>(height);
    if (pixels > kMaxDecodePixels) {
        throw ImageError(
            "IMAGE_TOO_LARGE",
            "Image dimensions " + std::to_string(width) + "x" + std::to_string(height)
                + " (" + std::to_string(pixels) + " pixels) exceed maximum safe decode limit of "
                + std::to_string(kMaxDecodePixels) + " pixels");
    }
    const uint64_t rgba_bytes = pixels * 4ull;
    if (rgba_bytes > kMaxDecodeRgbaBytes || rgba_bytes > std::numeric_limits<size_t>::max()) {
        throw ImageError("IMAGE_TOO_LARGE", "Decoded RGBA image exceeds maximum allocation size");
    }
}

// Safely compute width * height * channels without 32-bit overflow.
size_t checked_pixel_bytes(int32_t width, int32_t height, size_t channels) {
    if (width <= 0 || height <= 0) {
        throw ImageError("IMAGE_INVALID_DIMENSIONS", "Image dimensions must be positive");
    }
    const uint64_t pixels = static_cast<uint64_t>(width) * static_cast<uint64_t>(height);
    if (pixels > std::numeric_limits<size_t>::max() / channels) {
        throw ImageError("IMAGE_TOO_LARGE", "Image dimensions overflow allocation size");
    }
    return static_cast<size_t>(pixels * channels);
}

RgbaImage decode_to_rgba(std::span<const uint8_t> data) {
    if (data.empty()) {
        throw ImageError("IMAGE_EMPTY", "Image buffer is empty");
    }
    if (data.size() > static_cast<size_t>(std::numeric_limits<int>::max())) {
        throw ImageError("IMAGE_TOO_LARGE", "Image buffer exceeds 2 GiB decoder limit");
    }

    if (has_webp_signature(data)) {
        int info_width = 0;
        int info_height = 0;
        if (WebPGetInfo(data.data(), data.size(), &info_width, &info_height) == 0
            || info_width <= 0 || info_height <= 0) {
            throw ImageError("IMAGE_DECODE_FAILED", "Failed to read WebP image header");
        }
        validate_decode_dimensions(info_width, info_height);

        int width = 0;
        int height = 0;
        uint8_t* decoded = WebPDecodeRGBA(data.data(), data.size(), &width, &height);
        if (decoded == nullptr || width <= 0 || height <= 0) {
            if (decoded != nullptr) {
                WebPFree(decoded);
            }
            throw ImageError("IMAGE_DECODE_FAILED", "Failed to decode WebP image");
        }
        std::unique_ptr<uint8_t, decltype(&WebPFree)> decoded_guard(decoded, &WebPFree);
        validate_decode_dimensions(width, height);
        const size_t total = checked_pixel_bytes(width, height, 4);
        RgbaImage out;
        out.width = width;
        out.height = height;
        out.pixels.assign(decoded, decoded + total);
        return out;
    }

    int info_width = 0;
    int info_height = 0;
    int info_channels = 0;
    if (stbi_info_from_memory(
            data.data(),
            static_cast<int>(data.size()),
            &info_width,
            &info_height,
            &info_channels) == 0) {
        const char* reason = stbi_failure_reason();
        throw ImageError(
            "IMAGE_DECODE_FAILED",
            std::string("Failed to decode image: ") + (reason != nullptr ? reason : "unsupported or corrupt format"));
    }
    validate_decode_dimensions(info_width, info_height);

    int width = 0;
    int height = 0;
    int channels = 0;
    unsigned char* decoded = stbi_load_from_memory(
        data.data(),
        static_cast<int>(data.size()),
        &width,
        &height,
        &channels,
        4);
    if (decoded == nullptr || width <= 0 || height <= 0) {
        const char* reason = stbi_failure_reason();
        throw ImageError(
            "IMAGE_DECODE_FAILED",
            std::string("Failed to decode image: ") + (reason != nullptr ? reason : "unsupported or corrupt format"));
    }
    std::unique_ptr<unsigned char, decltype(&stbi_image_free)> decoded_guard(decoded, &stbi_image_free);
    validate_decode_dimensions(width, height);
    const size_t total = checked_pixel_bytes(width, height, 4);
    RgbaImage out;
    out.width = width;
    out.height = height;
    out.pixels.assign(decoded, decoded + total);
    return out;
}

ImageProbeResult probe_png(std::span<const uint8_t> data) {
    if (data.size() < 24 || std::memcmp(data.data() + 12, "IHDR", 4) != 0) {
        throw ImageError("IMAGE_PROBE_FAILED", "Invalid PNG IHDR chunk");
    }
    const int32_t width = static_cast<int32_t>(read_be32(data.data() + 16));
    const int32_t height = static_cast<int32_t>(read_be32(data.data() + 20));
    if (width <= 0 || height <= 0) {
        throw ImageError("IMAGE_PROBE_FAILED", "Invalid PNG dimensions");
    }

    // Walk chunks before IDAT to detect APNG acTL cleanly (per APNG spec, acTL precedes IDAT).
    bool is_animated = false;
    size_t idx = 8;
    while (idx + 12 <= data.size()) {
        const uint32_t chunk_len = read_be32(data.data() + idx);
        const uint8_t* type = data.data() + idx + 4;
        if (std::memcmp(type, "acTL", 4) == 0) {
            is_animated = true;
            break;
        }
        if (std::memcmp(type, "IDAT", 4) == 0 || std::memcmp(type, "IEND", 4) == 0) {
            break;
        }
        if (chunk_len > data.size() - idx - 12) {
            break;
        }
        idx += static_cast<size_t>(chunk_len) + 12;
    }

    return ImageProbeResult{"png", width, height, is_animated};
}

ImageProbeResult probe_webp(std::span<const uint8_t> data) {
    WebPBitstreamFeatures features{};
    const VP8StatusCode status = WebPGetFeatures(data.data(), data.size(), &features);
    if (status != VP8_STATUS_OK || features.width <= 0 || features.height <= 0) {
        throw ImageError("IMAGE_PROBE_FAILED", "Failed to read WebP header features");
    }
    return ImageProbeResult{
        "webp",
        features.width,
        features.height,
        features.has_animation != 0,
    };
}

ImageProbeResult probe_gif(std::span<const uint8_t> data) {
    if (data.size() < 10) {
        throw ImageError("IMAGE_PROBE_FAILED", "Truncated GIF header");
    }
    const int32_t width = static_cast<int32_t>(read_le16(data.data() + 6));
    const int32_t height = static_cast<int32_t>(read_le16(data.data() + 8));
    if (width <= 0 || height <= 0) {
        throw ImageError("IMAGE_PROBE_FAILED", "Invalid GIF dimensions");
    }

    // Count GIF image descriptors (0x2C) skipping blocks accurately.
    int frame_count = 0;
    size_t pos = 13;
    if (pos <= data.size()) {
        const uint8_t packed = data[10];
        if ((packed & 0x80u) != 0) {
            const size_t gct_size = static_cast<size_t>(3u) << ((packed & 0x07u) + 1u);
            pos += gct_size;
        }
        while (pos < data.size()) {
            const uint8_t introducer = data[pos++];
            if (introducer == 0x3Bu) {
                break;  // Trailer
            } else if (introducer == 0x2Cu) {
                ++frame_count;
                if (frame_count > 1) {
                    break;
                }
                if (pos + 9 > data.size()) break;
                const uint8_t img_packed = data[pos + 8];
                pos += 9;
                if ((img_packed & 0x80u) != 0) {
                    pos += static_cast<size_t>(3u) << ((img_packed & 0x07u) + 1u);
                }
                if (pos >= data.size()) break;
                pos += 1;  // LZW min code size
                while (pos < data.size()) {
                    const uint8_t sub_len = data[pos++];
                    if (sub_len == 0) break;
                    pos += sub_len;
                }
            } else if (introducer == 0x21u) {
                if (pos >= data.size()) break;
                pos += 1;  // Extension label
                while (pos < data.size()) {
                    const uint8_t sub_len = data[pos++];
                    if (sub_len == 0) break;
                    pos += sub_len;
                }
            } else {
                break;
            }
        }
    }

    return ImageProbeResult{"gif", width, height, frame_count > 1};
}

ImageProbeResult probe_jpeg(std::span<const uint8_t> data) {
    size_t pos = 2;
    while (pos + 4 <= data.size()) {
        // Skip fill 0xFF bytes.
        while (pos < data.size() && data[pos] != 0xFF) {
            ++pos;
        }
        while (pos < data.size() && data[pos] == 0xFF) {
            ++pos;
        }
        if (pos >= data.size()) {
            break;
        }
        const uint8_t marker = data[pos++];
        if (marker == 0xD9 || marker == 0xDA) {
            break;  // EOI or SOS
        }
        if (marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
            continue;  // Standalone markers without length
        }
        if (pos + 2 > data.size()) {
            break;
        }
        const uint16_t seg_len = read_be16(data.data() + pos);
        if (seg_len < 2 || pos + seg_len > data.size()) {
            break;
        }
        const bool is_sof = (marker >= 0xC0 && marker <= 0xCF)
            && marker != 0xC4 && marker != 0xC8 && marker != 0xCC;
        if (is_sof && seg_len >= 7) {
            const int32_t height = static_cast<int32_t>(read_be16(data.data() + pos + 3));
            const int32_t width = static_cast<int32_t>(read_be16(data.data() + pos + 5));
            if (width > 0 && height > 0) {
                return ImageProbeResult{"jpeg", width, height, false};
            }
        }
        pos += seg_len;
    }
    throw ImageError("IMAGE_PROBE_FAILED", "Could not locate JPEG SOF frame header");
}

ImageProbeResult probe_bmp(std::span<const uint8_t> data) {
    const int32_t width = read_le32_signed(data.data() + 18);
    const int32_t height_raw = read_le32_signed(data.data() + 22);
    const int32_t height = height_raw < 0 ? -height_raw : height_raw;
    if (width <= 0 || height <= 0) {
        throw ImageError("IMAGE_PROBE_FAILED", "Invalid BMP dimensions");
    }
    return ImageProbeResult{"bmp", width, height, false};
}

void stbi_write_callback(void* context, void* data, int size) {
    if (size <= 0) return;
    auto* out = static_cast<std::vector<uint8_t>*>(context);
    const auto* bytes = static_cast<const uint8_t*>(data);
    out->insert(out->end(), bytes, bytes + static_cast<size_t>(size));
}

RgbaImage crop_rgba(const RgbaImage& src, int32_t x, int32_t y, int32_t w, int32_t h) {
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x >= src.width || y >= src.height) {
        throw ImageError("IMAGE_INVALID_CROP", "Crop region is empty or outside image bounds");
    }
    const int32_t clamped_w = std::min(w, src.width - x);
    const int32_t clamped_h = std::min(h, src.height - y);
    if (clamped_w <= 0 || clamped_h <= 0) {
        throw ImageError("IMAGE_INVALID_CROP", "Clamped crop region is empty");
    }
    RgbaImage dst;
    dst.width = clamped_w;
    dst.height = clamped_h;
    dst.pixels.resize(checked_pixel_bytes(clamped_w, clamped_h, 4));
    const size_t src_stride = static_cast<size_t>(src.width) * 4u;
    const size_t dst_stride = static_cast<size_t>(clamped_w) * 4u;
    for (int32_t row = 0; row < clamped_h; ++row) {
        const size_t src_offset = static_cast<size_t>(y + row) * src_stride + static_cast<size_t>(x) * 4u;
        const size_t dst_offset = static_cast<size_t>(row) * dst_stride;
        std::memcpy(dst.pixels.data() + dst_offset, src.pixels.data() + src_offset, dst_stride);
    }
    return dst;
}

RgbaImage resize_rgba_region(
    const uint8_t* src_pixels,
    int32_t src_w,
    int32_t src_h,
    int32_t src_stride_bytes,
    int32_t dst_w,
    int32_t dst_h) {
    if (dst_w <= 0 || dst_h <= 0) {
        throw ImageError("IMAGE_INVALID_RESIZE", "Target resize dimensions must be positive");
    }
    validate_decode_dimensions(dst_w, dst_h);
    RgbaImage dst;
    dst.width = dst_w;
    dst.height = dst_h;
    dst.pixels.resize(checked_pixel_bytes(dst_w, dst_h, 4));
    const unsigned char* ok = stbir_resize_uint8_linear(
        src_pixels,
        src_w,
        src_h,
        src_stride_bytes,
        dst.pixels.data(),
        dst_w,
        dst_h,
        dst_w * 4,
        STBIR_RGBA);
    if (ok == nullptr) {
        throw ImageError("IMAGE_RESIZE_FAILED", "Image resize operation failed");
    }
    return dst;
}

}  // namespace

bool is_valid_png(std::span<const uint8_t> data) noexcept {
    if (!has_png_signature(data)) {
        return false;
    }
    try {
        const auto chunks = parse_png_chunks(data);
        for (const auto& chunk : chunks) {
            if (std::memcmp(chunk.name, "IDAT", 4) == 0) {
                return true;
            }
        }
        return false;
    } catch (...) {
        return false;
    }
}

PngCardReadResult read_card_chunks(std::span<const uint8_t> png_bytes) {
    const auto chunks = parse_png_chunks(png_bytes);
    const uint8_t* bytes = png_bytes.data();

    const ParsedPngChunk* ccv3_chunk = nullptr;
    const ParsedPngChunk* chara_chunk = nullptr;
    bool has_any_text = false;

    for (const auto& chunk : chunks) {
        if (std::memcmp(chunk.name, "tEXt", 4) != 0) {
            continue;
        }
        has_any_text = true;
        const uint8_t* payload = bytes + chunk.data_offset;
        const void* nul = std::memchr(payload, 0, chunk.data_length);
        if (nul == nullptr) {
            continue;
        }
        const size_t key_len = static_cast<size_t>(static_cast<const uint8_t*>(nul) - payload);
        if (ccv3_chunk == nullptr && equals_ascii_ci(payload, key_len, "ccv3")) {
            ccv3_chunk = &chunk;
        } else if (chara_chunk == nullptr && equals_ascii_ci(payload, key_len, "chara")) {
            chara_chunk = &chunk;
        }
    }

    if (!has_any_text) {
        throw ImageError("PNG_NO_METADATA", "No PNG metadata.");
    }

    const ParsedPngChunk* selected = ccv3_chunk != nullptr ? ccv3_chunk : chara_chunk;
    if (selected == nullptr) {
        throw ImageError("PNG_NO_METADATA", "No PNG metadata.");
    }

    const uint8_t* payload = bytes + selected->data_offset;
    const void* nul = std::memchr(payload, 0, selected->data_length);
    if (nul == nullptr) {
        throw ImageError("PNG_INVALID_TEXT_CHUNK", "Invalid tEXt chunk: missing keyword separator");
    }
    const size_t sep = static_cast<size_t>(static_cast<const uint8_t*>(nul) - payload);
    const size_t text_offset = sep + 1;
    const size_t text_len = selected->data_length - text_offset;
    if (std::memchr(payload + text_offset, 0, text_len) != nullptr) {
        throw ImageError(
            "PNG_INVALID_TEXT_CHUNK",
            "Invalid NULL character found. 0x00 character is not permitted in tEXt content");
    }

    return PngCardReadResult{
        base64_decode(payload + text_offset, text_len),
        selected == ccv3_chunk ? "ccv3" : "chara",
    };
}

std::vector<uint8_t> write_card_png(
    std::span<const uint8_t> png_bytes,
    const std::vector<CardTextChunk>& new_chunks) {
    const auto chunks = parse_png_chunks(png_bytes);
    const uint8_t* bytes = png_bytes.data();

    size_t reserve_bytes = png_bytes.size() + 32;
    for (const auto& chunk : new_chunks) {
        reserve_bytes += chunk.keyword.size() + ((chunk.data.size() + 2) / 3) * 4 + 16;
    }

    std::vector<uint8_t> out;
    out.reserve(reserve_bytes);
    out.insert(out.end(), kPngSignature.begin(), kPngSignature.end());

    for (size_t i = 0; i < chunks.size(); ++i) {
        const auto& chunk = chunks[i];
        const bool is_iend = std::memcmp(chunk.name, "IEND", 4) == 0;
        if (is_iend) {
            for (const auto& text_chunk : new_chunks) {
                append_text_chunk(out, text_chunk);
            }
            // Emit canonical empty IEND chunk with precomputed IEEE CRC32 (0xAE426082).
            static constexpr std::array<uint8_t, 12> kIendChunk = {
                0x00, 0x00, 0x00, 0x00,
                'I', 'E', 'N', 'D',
                0xAE, 0x42, 0x60, 0x82,
            };
            out.insert(out.end(), kIendChunk.begin(), kIendChunk.end());
            break;
        }
        if (is_card_text_chunk(bytes, chunk)) {
            continue;
        }
        out.insert(out.end(), bytes + chunk.raw_offset, bytes + chunk.raw_offset + chunk.raw_length);
    }

    return out;
}

std::vector<uint8_t> strip_card_metadata(std::span<const uint8_t> png_bytes) {
    return write_card_png(png_bytes, {});
}

ImageProbeResult probe_image(std::span<const uint8_t> data) {
    if (has_png_signature(data)) {
        return probe_png(data);
    }
    if (has_webp_signature(data)) {
        return probe_webp(data);
    }
    if (has_gif_signature(data)) {
        return probe_gif(data);
    }
    if (has_jpeg_signature(data)) {
        return probe_jpeg(data);
    }
    if (has_bmp_signature(data)) {
        return probe_bmp(data);
    }
    throw ImageError("IMAGE_PROBE_FAILED", "Unrecognized or unsupported image header");
}

std::string average_color_hex(std::span<const uint8_t> data) {
    const RgbaImage img = decode_to_rgba(data);
    const uint64_t pixel_count = static_cast<uint64_t>(img.width) * static_cast<uint64_t>(img.height);
    if (pixel_count == 0) {
        return "#808080";
    }
    uint64_t sum_r = 0;
    uint64_t sum_g = 0;
    uint64_t sum_b = 0;
    const uint8_t* p = img.pixels.data();
    const size_t total_bytes = img.pixels.size();
    for (size_t i = 0; i + 3 < total_bytes; i += 4) {
        sum_r += p[i];
        sum_g += p[i + 1];
        sum_b += p[i + 2];
    }
    const unsigned r = static_cast<unsigned>((sum_r + pixel_count / 2) / pixel_count);
    const unsigned g = static_cast<unsigned>((sum_g + pixel_count / 2) / pixel_count);
    const unsigned b = static_cast<unsigned>((sum_b + pixel_count / 2) / pixel_count);
    char buf[8];
    std::snprintf(buf, sizeof(buf), "#%02x%02x%02x", r & 0xFFu, g & 0xFFu, b & 0xFFu);
    return std::string(buf, 7);
}

ProcessResult process_image(std::span<const uint8_t> input, const ProcessOptions& options) {
    RgbaImage img = decode_to_rgba(input);
    const int32_t source_width = img.width;
    const int32_t source_height = img.height;

    if (options.crop.enabled) {
        if (!std::isfinite(options.crop.x) || !std::isfinite(options.crop.y)
            || !std::isfinite(options.crop.width) || !std::isfinite(options.crop.height)) {
            throw ImageError("IMAGE_INVALID_CROP", "Crop coordinates must be finite numbers");
        }
        const int32_t rx = std::max(0, static_cast<int32_t>(std::floor(options.crop.x)));
        const int32_t ry = std::max(0, static_cast<int32_t>(std::floor(options.crop.y)));
        const int32_t rw = static_cast<int32_t>(std::lround(options.crop.width));
        const int32_t rh = static_cast<int32_t>(std::lround(options.crop.height));
        img = crop_rgba(img, rx, ry, rw, rh);
    }

    if (options.resize.enabled) {
        const int32_t target_w = options.resize.width;
        const int32_t target_h = options.resize.height;
        if (target_w <= 0 || target_h <= 0) {
            throw ImageError("IMAGE_INVALID_RESIZE", "Resize width and height must be positive integers");
        }

        if (options.resize.mode == ResizeMode::Exact) {
            if (img.width != target_w || img.height != target_h) {
                img = resize_rgba_region(
                    img.pixels.data(),
                    img.width,
                    img.height,
                    img.width * 4,
                    target_w,
                    target_h);
            }
        } else if (options.resize.mode == ResizeMode::Contain) {
            const double scale = std::min(
                static_cast<double>(target_w) / static_cast<double>(img.width),
                static_cast<double>(target_h) / static_cast<double>(img.height));
            const int32_t out_w = std::max(1, static_cast<int32_t>(std::lround(img.width * scale)));
            const int32_t out_h = std::max(1, static_cast<int32_t>(std::lround(img.height * scale)));
            if (img.width != out_w || img.height != out_h) {
                img = resize_rgba_region(
                    img.pixels.data(),
                    img.width,
                    img.height,
                    img.width * 4,
                    out_w,
                    out_h);
            }
        } else if (options.resize.mode == ResizeMode::Cover) {
            const double src_aspect = static_cast<double>(img.width) / static_cast<double>(img.height);
            const double dst_aspect = static_cast<double>(target_w) / static_cast<double>(target_h);
            int32_t crop_x = 0;
            int32_t crop_y = 0;
            int32_t crop_w = img.width;
            int32_t crop_h = img.height;

            if (src_aspect > dst_aspect) {
                crop_w = std::clamp(
                    static_cast<int32_t>(std::lround(static_cast<double>(img.height) * dst_aspect)),
                    1,
                    img.width);
                crop_x = (img.width - crop_w) / 2;
            } else if (src_aspect < dst_aspect) {
                crop_h = std::clamp(
                    static_cast<int32_t>(std::lround(static_cast<double>(img.width) / dst_aspect)),
                    1,
                    img.height);
                crop_y = (img.height - crop_h) / 2;
            }

            if (crop_x != 0 || crop_y != 0 || crop_w != img.width || crop_h != img.height
                || img.width != target_w || img.height != target_h) {
                const size_t src_stride = static_cast<size_t>(img.width) * 4u;
                const uint8_t* region_ptr = img.pixels.data()
                    + static_cast<size_t>(crop_y) * src_stride
                    + static_cast<size_t>(crop_x) * 4u;
                img = resize_rgba_region(
                    region_ptr,
                    crop_w,
                    crop_h,
                    static_cast<int32_t>(src_stride),
                    target_w,
                    target_h);
            }
        }
    }

    std::vector<uint8_t> encoded;
    std::string fmt_name;
    if (options.format == OutputFormat::Png) {
        fmt_name = "png";
        encoded.reserve(checked_pixel_bytes(img.width, img.height, 4) / 2 + 1024);
        const int ok = stbi_write_png_to_func(
            stbi_write_callback,
            &encoded,
            img.width,
            img.height,
            4,
            img.pixels.data(),
            img.width * 4);
        if (ok == 0 || encoded.empty()) {
            throw ImageError("IMAGE_ENCODE_FAILED", "Failed to encode PNG output");
        }
    } else if (options.format == OutputFormat::Webp) {
        fmt_name = "webp";
        // downstream-limit(protocol): WebP lossy encoder quality range is 1..100 per libwebp API specification.
        const int quality = std::clamp(options.quality, 1, 100);
        const size_t pixel_count = static_cast<size_t>(img.width) * static_cast<size_t>(img.height);
        const uint8_t* src = img.pixels.data();
        bool has_transparency = false;
        for (size_t i = 0; i < pixel_count; ++i) {
            if (src[i * 4 + 3] != 0xFFu) {
                has_transparency = true;
                break;
            }
        }

        uint8_t* raw_webp = nullptr;
        size_t webp_size = 0;
        if (has_transparency) {
            webp_size = WebPEncodeRGBA(
                src,
                img.width,
                img.height,
                img.width * 4,
                static_cast<float>(quality),
                &raw_webp);
        } else {
            const size_t rgb_bytes = checked_pixel_bytes(img.width, img.height, 3);
            std::vector<uint8_t> rgb(rgb_bytes);
            uint8_t* dst = rgb.data();
            for (size_t i = 0; i < pixel_count; ++i) {
                dst[i * 3] = src[i * 4];
                dst[i * 3 + 1] = src[i * 4 + 1];
                dst[i * 3 + 2] = src[i * 4 + 2];
            }
            webp_size = WebPEncodeRGB(
                rgb.data(),
                img.width,
                img.height,
                img.width * 3,
                static_cast<float>(quality),
                &raw_webp);
        }
        std::unique_ptr<uint8_t, decltype(&WebPFree)> webp_guard(raw_webp, &WebPFree);
        if (webp_size == 0 || raw_webp == nullptr) {
            throw ImageError("IMAGE_ENCODE_FAILED", "Failed to encode WebP output");
        }
        encoded.assign(raw_webp, raw_webp + webp_size);
    } else {
        fmt_name = "jpeg";
        // downstream-limit(protocol): JPEG encoder quality range is 1..100 per JFIF/JPEG spec.
        const int quality = std::clamp(options.quality, 1, 100);
        const size_t rgb_bytes = checked_pixel_bytes(img.width, img.height, 3);
        std::vector<uint8_t> rgb(rgb_bytes);
        const uint8_t* src = img.pixels.data();
        uint8_t* dst = rgb.data();
        const size_t pixel_count = static_cast<size_t>(img.width) * static_cast<size_t>(img.height);
        for (size_t i = 0; i < pixel_count; ++i) {
            dst[i * 3] = src[i * 4];
            dst[i * 3 + 1] = src[i * 4 + 1];
            dst[i * 3 + 2] = src[i * 4 + 2];
        }
        encoded.reserve(rgb_bytes / 4 + 1024);
        const int ok = stbi_write_jpg_to_func(
            stbi_write_callback,
            &encoded,
            img.width,
            img.height,
            3,
            rgb.data(),
            quality);
        if (ok == 0 || encoded.empty()) {
            throw ImageError("IMAGE_ENCODE_FAILED", "Failed to encode JPEG output");
        }
    }

    return ProcessResult{
        std::move(encoded),
        img.width,
        img.height,
        source_width,
        source_height,
        std::move(fmt_name),
    };
}

}  // namespace luker::native::image

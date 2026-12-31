#include "image_engine.hpp"
#include "luker_native/core_metadata.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <memory>

#if defined(__ARM_FEATURE_CRC32)
#include <arm_acle.h>
#endif

#define STBI_NO_STDIO
#define STBI_NO_PNG
#define STBI_NO_PSD
#define STBI_NO_TGA
#define STBI_NO_HDR
#define STBI_NO_PIC
#define STBI_NO_PNM
#include "stb_image.h"
#include "stb_image_resize2.h"
#include "stb_image_write.h"

#include "spng.h"
#include "zlib.h"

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

uint32_t read_le32(const uint8_t* p) noexcept {
    return static_cast<uint32_t>(p[0])
        | (static_cast<uint32_t>(p[1]) << 8)
        | (static_cast<uint32_t>(p[2]) << 16)
        | (static_cast<uint32_t>(p[3]) << 24);
}

int32_t read_le32_signed(const uint8_t* p) noexcept {
    const uint32_t u = read_le32(p);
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

        if (chunks.empty()) {
            if (chunk_len != 13) {
                throw ImageError("PNG_INVALID_IHDR", "Invalid PNG IHDR chunk length");
            }
            const uint32_t ihdr_w = read_be32(bytes + data_start);
            const uint32_t ihdr_h = read_be32(bytes + data_start + 4);
            if (ihdr_w == 0 || ihdr_h == 0 || ihdr_w > 0x7FFFFFFFu || ihdr_h > 0x7FFFFFFFu) {
                throw ImageError("PNG_INVALID_IHDR", "Invalid PNG IHDR dimensions");
            }
        }

        if (name_str == "IEND") {
            if (chunk_len != 0) {
                throw ImageError("PNG_INVALID_IEND", "Invalid non-empty PNG IEND chunk");
            }
            ended = true;
            chunk.raw_length = 12;
            chunks.push_back(chunk);
            break;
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

bool is_any_text_chunk(const char name[4]) noexcept {
    return std::memcmp(name, "tEXt", 4) == 0
        || std::memcmp(name, "zTXt", 4) == 0
        || std::memcmp(name, "iTXt", 4) == 0;
}

bool is_card_text_chunk(const uint8_t* bytes, const ParsedPngChunk& chunk) noexcept {
    if (!is_any_text_chunk(chunk.name)) {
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

// downstream-limit(storage): 64 MiB cap on inflated character card text chunk prevents compressed zTXt/iTXt bombs from exhausting process memory while accommodating multi-MB embedded-lorebook cards.
constexpr size_t kMaxCardTextInflateBytes = 64u * 1024u * 1024u;

std::vector<uint8_t> inflate_png_text_stream(const uint8_t* src, size_t src_len, size_t max_bytes) {
    z_stream strm{};
    strm.next_in = const_cast<Bytef*>(reinterpret_cast<const Bytef*>(src));
    strm.avail_in = 0;
    if (inflateInit(&strm) != Z_OK) {
        throw ImageError("PNG_INVALID_TEXT_CHUNK", "Failed to initialize zlib inflater for PNG text chunk");
    }
    struct ZGuard {
        z_stream* s;
        ~ZGuard() { inflateEnd(s); }
    } guard{&strm};

    std::vector<uint8_t> out;
    out.reserve(std::min<size_t>(max_bytes, std::max<size_t>(4096, src_len * 4)));
    std::array<uint8_t, 32768> buf{};
    size_t in_offset = 0;

    while (true) {
        if (strm.avail_in == 0 && in_offset < src_len) {
            const size_t chunk = std::min<size_t>(src_len - in_offset, 1u << 24);
            strm.next_in = const_cast<Bytef*>(reinterpret_cast<const Bytef*>(src + in_offset));
            strm.avail_in = static_cast<uInt>(chunk);
            in_offset += chunk;
        }
        strm.next_out = buf.data();
        strm.avail_out = static_cast<uInt>(buf.size());
        const int rc = inflate(&strm, Z_NO_FLUSH);
        const size_t produced = buf.size() - strm.avail_out;
        if (produced > 0) {
            if (produced > max_bytes - out.size()) {
                throw ImageError("PNG_CHUNK_TOO_LARGE", "Compressed PNG text chunk exceeds 64 MiB inflate limit");
            }
            out.insert(out.end(), buf.data(), buf.data() + produced);
        }
        if (rc == Z_STREAM_END) {
            break;
        }
        if (rc != Z_OK) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Corrupt compressed PNG text chunk stream");
        }
        if (strm.avail_in == 0 && in_offset >= src_len && produced == 0) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Truncated compressed PNG text chunk stream");
        }
    }
    return out;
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
// downstream-limit(hardware): 64 MiB ancillary chunk cache ceiling bounds compressed zTXt/iTXt/iCCP expansion inside libspng while permitting large embedded-lorebook PNGs.
constexpr size_t kMaxAncillaryCacheBytes = 64u * 1024u * 1024u;

uint64_t resolve_pixel_limit(uint64_t requested_max_pixels) noexcept {
    if (requested_max_pixels > 0 && requested_max_pixels < kMaxDecodePixels) {
        return requested_max_pixels;
    }
    return kMaxDecodePixels;
}

void validate_decode_dimensions(int32_t width, int32_t height, uint64_t max_pixels = kMaxDecodePixels) {
    if (width <= 0 || height <= 0) {
        throw ImageError("IMAGE_INVALID_DIMENSIONS", "Image dimensions must be positive");
    }
    const uint64_t limit = resolve_pixel_limit(max_pixels);
    const uint64_t pixels = static_cast<uint64_t>(width) * static_cast<uint64_t>(height);
    if (pixels > limit) {
        throw ImageError(
            "IMAGE_TOO_LARGE",
            "Image dimensions " + std::to_string(width) + "x" + std::to_string(height)
                + " (" + std::to_string(pixels) + " pixels) exceed maximum safe decode limit of "
                + std::to_string(limit) + " pixels");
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

// ---------------------------------------------------------------------------
// JPEG APP1 EXIF Orientation (1..8) parser & pixel transformer
// ---------------------------------------------------------------------------
int parse_exif_tiff_orientation(const uint8_t* tiff, size_t tiff_len) noexcept {
    if (tiff_len < 8) return 1;
    bool little_endian = false;
    if (tiff[0] == 'I' && tiff[1] == 'I') {
        little_endian = true;
    } else if (tiff[0] == 'M' && tiff[1] == 'M') {
        little_endian = false;
    } else {
        return 1;
    }

    auto rd16 = [&](size_t off) noexcept -> uint16_t {
        return little_endian ? read_le16(tiff + off) : read_be16(tiff + off);
    };
    auto rd32 = [&](size_t off) noexcept -> uint32_t {
        return little_endian ? read_le32(tiff + off) : read_be32(tiff + off);
    };

    if (rd16(2) != 42u) return 1;
    const uint32_t ifd0 = rd32(4);
    if (ifd0 > tiff_len || tiff_len - ifd0 < 2) return 1;

    const uint16_t count = rd16(ifd0);
    size_t pos = static_cast<size_t>(ifd0) + 2;
    for (uint16_t i = 0; i < count; ++i, pos += 12) {
        if (pos + 12 > tiff_len) break;
        const uint16_t tag = rd16(pos);
        const uint16_t type = rd16(pos + 2);
        const uint32_t val_count = rd32(pos + 4);
        if (tag == 0x0112u && type == 3u && val_count == 1u) {
            const uint16_t orient = rd16(pos + 8);
            if (orient >= 1u && orient <= 8u) {
                return static_cast<int>(orient);
            }
            return 1;
        }
    }
    return 1;
}

struct JpegHeaderInfo {
    int32_t width = 0;
    int32_t height = 0;
    int orientation = 1;
    bool found_sof = false;
};

JpegHeaderInfo scan_jpeg_headers(std::span<const uint8_t> data) noexcept {
    JpegHeaderInfo info;
    size_t pos = 2;
    while (pos + 4 <= data.size()) {
        while (pos < data.size() && data[pos] != 0xFF) ++pos;
        while (pos < data.size() && data[pos] == 0xFF) ++pos;
        if (pos >= data.size()) break;
        const uint8_t marker = data[pos++];
        if (marker == 0xD9 || marker == 0xDA) break;  // EOI or SOS
        if (marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
        if (pos + 2 > data.size()) break;
        const uint16_t seg_len = read_be16(data.data() + pos);
        if (seg_len < 2 || pos + seg_len > data.size()) break;

        if (marker == 0xE1 && seg_len >= 16) {
            const uint8_t* payload = data.data() + pos + 2;
            const size_t payload_len = static_cast<size_t>(seg_len) - 2;
            if (std::memcmp(payload, "Exif\0\0", 6) == 0 && info.orientation == 1) {
                info.orientation = parse_exif_tiff_orientation(payload + 6, payload_len - 6);
            }
        } else {
            const bool is_sof = (marker >= 0xC0 && marker <= 0xCF)
                && marker != 0xC4 && marker != 0xC8 && marker != 0xCC;
            if (is_sof && seg_len >= 7 && !info.found_sof) {
                const int32_t h = static_cast<int32_t>(read_be16(data.data() + pos + 3));
                const int32_t w = static_cast<int32_t>(read_be16(data.data() + pos + 5));
                if (w > 0 && h > 0) {
                    info.width = w;
                    info.height = h;
                    info.found_sof = true;
                }
            }
        }
        pos += seg_len;
    }
    return info;
}

RgbaImage apply_exif_orientation(RgbaImage&& src, int orientation) {
    if (orientation <= 1 || orientation > 8) {
        return std::move(src);
    }
    const int32_t w = src.width;
    const int32_t h = src.height;
    const bool swap_axes = (orientation >= 5);
    const int32_t dst_w = swap_axes ? h : w;
    const int32_t dst_h = swap_axes ? w : h;

    RgbaImage dst;
    dst.width = dst_w;
    dst.height = dst_h;
    dst.pixels.resize(checked_pixel_bytes(dst_w, dst_h, 4));

    const uint8_t* sp = src.pixels.data();
    uint8_t* dp = dst.pixels.data();
    for (int32_t y = 0; y < h; ++y) {
        for (int32_t x = 0; x < w; ++x) {
            int32_t dx = x;
            int32_t dy = y;
            switch (orientation) {
                case 2: dx = w - 1 - x; dy = y; break;
                case 3: dx = w - 1 - x; dy = h - 1 - y; break;
                case 4: dx = x; dy = h - 1 - y; break;
                case 5: dx = y; dy = x; break;
                case 6: dx = h - 1 - y; dy = x; break;
                case 7: dx = h - 1 - y; dy = w - 1 - x; break;
                case 8: dx = y; dy = w - 1 - x; break;
                default: break;
            }
            const size_t src_off = (static_cast<size_t>(y) * static_cast<size_t>(w) + static_cast<size_t>(x)) * 4u;
            const size_t dst_off = (static_cast<size_t>(dy) * static_cast<size_t>(dst_w) + static_cast<size_t>(dx)) * 4u;
            std::memcpy(dp + dst_off, sp + src_off, 4);
        }
    }
    return dst;
}

// ---------------------------------------------------------------------------
// libspng PNG decode & encode helpers
// ---------------------------------------------------------------------------
RgbaImage decode_png_to_rgba(std::span<const uint8_t> data, uint64_t max_pixels) {
    struct SpngGuard {
        spng_ctx* ctx = nullptr;
        ~SpngGuard() {
            if (ctx != nullptr) spng_ctx_free(ctx);
        }
    } guard{spng_ctx_new(0)};

    if (guard.ctx == nullptr) {
        throw ImageError("IMAGE_DECODE_FAILED", "Failed to allocate PNG decoder context");
    }

    if (spng_set_chunk_limits(guard.ctx, kMaxAncillaryCacheBytes, kMaxAncillaryCacheBytes) != 0) {
        throw ImageError("IMAGE_DECODE_FAILED", "Failed to configure PNG ancillary chunk limits");
    }

    int err = spng_set_png_buffer(guard.ctx, data.data(), data.size());
    if (err != 0) {
        throw ImageError("IMAGE_DECODE_FAILED", std::string("Failed to initialize PNG buffer: ") + spng_strerror(err));
    }

    spng_ihdr ihdr{};
    err = spng_get_ihdr(guard.ctx, &ihdr);
    if (err != 0) {
        if (err == SPNG_EUSER_WIDTH || err == SPNG_EUSER_HEIGHT || err == SPNG_ECHUNK_LIMITS) {
            throw ImageError("IMAGE_TOO_LARGE", std::string("PNG exceeds decode limit: ") + spng_strerror(err));
        }
        throw ImageError("IMAGE_DECODE_FAILED", std::string("Failed to read PNG IHDR: ") + spng_strerror(err));
    }
    if (ihdr.width == 0 || ihdr.height == 0) {
        throw ImageError("IMAGE_INVALID_DIMENSIONS", "Image dimensions must be positive");
    }
    if (ihdr.width > static_cast<uint32_t>(std::numeric_limits<int32_t>::max())
        || ihdr.height > static_cast<uint32_t>(std::numeric_limits<int32_t>::max())) {
        throw ImageError(
            "IMAGE_TOO_LARGE",
            "Image dimensions " + std::to_string(ihdr.width) + "x" + std::to_string(ihdr.height)
                + " exceed maximum safe decode limit");
    }

    const int32_t width = static_cast<int32_t>(ihdr.width);
    const int32_t height = static_cast<int32_t>(ihdr.height);
    validate_decode_dimensions(width, height, max_pixels);

    size_t out_size = 0;
    err = spng_decoded_image_size(guard.ctx, SPNG_FMT_RGBA8, &out_size);
    if (err != 0) {
        if (err == SPNG_ECHUNK_LIMITS) {
            throw ImageError("IMAGE_TOO_LARGE", std::string("PNG ancillary chunk exceeds decode limit: ") + spng_strerror(err));
        }
        throw ImageError("IMAGE_DECODE_FAILED", std::string("Failed to compute decoded PNG size: ") + spng_strerror(err));
    }
    const size_t expected_bytes = checked_pixel_bytes(width, height, 4);
    if (out_size != expected_bytes) {
        throw ImageError("IMAGE_DECODE_FAILED", "Decoded PNG byte size does not match RGBA dimensions");
    }

    RgbaImage out;
    out.width = width;
    out.height = height;
    out.pixels.resize(out_size);

    err = spng_decode_image(guard.ctx, out.pixels.data(), out.pixels.size(), SPNG_FMT_RGBA8, SPNG_DECODE_TRNS);
    if (err != 0) {
        if (err == SPNG_ECHUNK_LIMITS) {
            throw ImageError("IMAGE_TOO_LARGE", std::string("PNG ancillary chunk exceeds decode limit: ") + spng_strerror(err));
        }
        throw ImageError("IMAGE_DECODE_FAILED", std::string("Failed to decode PNG image: ") + spng_strerror(err));
    }
    return out;
}

std::vector<uint8_t> encode_rgba_to_png(const RgbaImage& img) {
    struct SpngGuard {
        spng_ctx* ctx = nullptr;
        ~SpngGuard() {
            if (ctx != nullptr) spng_ctx_free(ctx);
        }
    } guard{spng_ctx_new(SPNG_CTX_ENCODER)};

    if (guard.ctx == nullptr) {
        throw ImageError("IMAGE_ENCODE_FAILED", "Failed to allocate PNG encoder context");
    }

    int err = spng_set_option(guard.ctx, SPNG_ENCODE_TO_BUFFER, 1);
    if (err != 0) {
        throw ImageError("IMAGE_ENCODE_FAILED", std::string("Failed to configure PNG encoder buffer: ") + spng_strerror(err));
    }
    (void)spng_set_option(guard.ctx, SPNG_IMG_COMPRESSION_LEVEL, 6);

    const size_t pixel_count = static_cast<size_t>(img.width) * static_cast<size_t>(img.height);
    const uint8_t* src = img.pixels.data();
    bool has_transparency = false;
    for (size_t i = 0; i < pixel_count; ++i) {
        if (src[i * 4 + 3] != 0xFFu) {
            has_transparency = true;
            break;
        }
    }

    spng_ihdr ihdr{};
    ihdr.width = static_cast<uint32_t>(img.width);
    ihdr.height = static_cast<uint32_t>(img.height);
    ihdr.bit_depth = 8;
    ihdr.color_type = has_transparency ? SPNG_COLOR_TYPE_TRUECOLOR_ALPHA : SPNG_COLOR_TYPE_TRUECOLOR;
    err = spng_set_ihdr(guard.ctx, &ihdr);
    if (err != 0) {
        throw ImageError("IMAGE_ENCODE_FAILED", std::string("Failed to set PNG IHDR: ") + spng_strerror(err));
    }

    std::vector<uint8_t> rgb;
    const void* encode_ptr = src;
    size_t encode_len = img.pixels.size();
    if (!has_transparency) {
        rgb.resize(checked_pixel_bytes(img.width, img.height, 3));
        uint8_t* dst = rgb.data();
        for (size_t i = 0; i < pixel_count; ++i) {
            dst[i * 3] = src[i * 4];
            dst[i * 3 + 1] = src[i * 4 + 1];
            dst[i * 3 + 2] = src[i * 4 + 2];
        }
        encode_ptr = rgb.data();
        encode_len = rgb.size();
    }

    err = spng_encode_image(guard.ctx, encode_ptr, encode_len, SPNG_FMT_PNG, SPNG_ENCODE_FINALIZE);
    if (err != 0) {
        throw ImageError("IMAGE_ENCODE_FAILED", std::string("Failed to encode PNG output: ") + spng_strerror(err));
    }

    size_t png_size = 0;
    void* raw_png = spng_get_png_buffer(guard.ctx, &png_size, &err);
    std::unique_ptr<void, decltype(&std::free)> raw_guard(raw_png, &std::free);
    if (err != 0 || raw_png == nullptr || png_size == 0) {
        throw ImageError("IMAGE_ENCODE_FAILED", std::string("Failed to retrieve encoded PNG buffer: ") + spng_strerror(err));
    }

    const auto* bytes = static_cast<const uint8_t*>(raw_png);
    return std::vector<uint8_t>(bytes, bytes + png_size);
}

RgbaImage decode_to_rgba(std::span<const uint8_t> data, uint64_t max_pixels = 0) {
    if (data.empty()) {
        throw ImageError("IMAGE_EMPTY", "Image buffer is empty");
    }
    if (data.size() > static_cast<size_t>(std::numeric_limits<int>::max())) {
        throw ImageError("IMAGE_TOO_LARGE", "Image buffer exceeds 2 GiB decoder limit");
    }

    if (has_png_signature(data)) {
        return decode_png_to_rgba(data, max_pixels);
    }

    if (has_webp_signature(data)) {
        int info_width = 0;
        int info_height = 0;
        if (WebPGetInfo(data.data(), data.size(), &info_width, &info_height) == 0
            || info_width <= 0 || info_height <= 0) {
            throw ImageError("IMAGE_DECODE_FAILED", "Failed to read WebP image header");
        }
        validate_decode_dimensions(info_width, info_height, max_pixels);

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
        validate_decode_dimensions(width, height, max_pixels);
        const size_t total = checked_pixel_bytes(width, height, 4);
        RgbaImage out;
        out.width = width;
        out.height = height;
        out.pixels.assign(decoded, decoded + total);
        return out;
    }

    int jpeg_orientation = 1;
    if (has_jpeg_signature(data)) {
        const auto jpg_hdr = scan_jpeg_headers(data);
        if (jpg_hdr.found_sof) {
            validate_decode_dimensions(jpg_hdr.width, jpg_hdr.height, max_pixels);
        }
        jpeg_orientation = jpg_hdr.orientation;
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
    validate_decode_dimensions(info_width, info_height, max_pixels);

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
    validate_decode_dimensions(width, height, max_pixels);
    const size_t total = checked_pixel_bytes(width, height, 4);
    RgbaImage out;
    out.width = width;
    out.height = height;
    out.pixels.assign(decoded, decoded + total);
    if (jpeg_orientation > 1) {
        return apply_exif_orientation(std::move(out), jpeg_orientation);
    }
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
    const auto info = scan_jpeg_headers(data);
    if (!info.found_sof || info.width <= 0 || info.height <= 0) {
        throw ImageError("IMAGE_PROBE_FAILED", "Could not locate JPEG SOF frame header");
    }
    const bool swap_axes = (info.orientation >= 5 && info.orientation <= 8);
    return ImageProbeResult{
        "jpeg",
        swap_axes ? info.height : info.width,
        swap_axes ? info.width : info.height,
        false,
    };
}

ImageProbeResult probe_bmp(std::span<const uint8_t> data) {
    if (data.size() < 26) {
        throw ImageError("IMAGE_PROBE_FAILED", "Truncated BMP header");
    }
    const uint32_t dib_size = read_le32(data.data() + 14);
    int32_t width = 0;
    int32_t height = 0;
    if (dib_size == 12u) {
        width = static_cast<int32_t>(read_le16(data.data() + 18));
        height = static_cast<int32_t>(read_le16(data.data() + 20));
    } else if (dib_size >= 40u) {
        width = read_le32_signed(data.data() + 18);
        const int32_t height_raw = read_le32_signed(data.data() + 22);
        if (height_raw == std::numeric_limits<int32_t>::min()) {
            throw ImageError("IMAGE_PROBE_FAILED", "Invalid BMP dimensions");
        }
        height = height_raw < 0 ? -height_raw : height_raw;
    } else {
        throw ImageError("IMAGE_PROBE_FAILED", "Unsupported BMP DIB header");
    }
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
    int32_t dst_h,
    uint64_t max_pixels) {
    if (dst_w <= 0 || dst_h <= 0) {
        throw ImageError("IMAGE_INVALID_RESIZE", "Target resize dimensions must be positive");
    }
    validate_decode_dimensions(dst_w, dst_h, max_pixels);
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
        if (!is_any_text_chunk(chunk.name)) {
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
    const size_t payload_len = selected->data_length;
    const void* nul = std::memchr(payload, 0, payload_len);
    if (nul == nullptr) {
        throw ImageError("PNG_INVALID_TEXT_CHUNK", "Invalid PNG text chunk: missing keyword separator");
    }
    const size_t sep = static_cast<size_t>(static_cast<const uint8_t*>(nul) - payload);

    std::vector<uint8_t> inflated;
    const uint8_t* b64_ptr = nullptr;
    size_t b64_len = 0;

    if (std::memcmp(selected->name, "tEXt", 4) == 0) {
        const size_t text_offset = sep + 1;
        b64_ptr = payload + text_offset;
        b64_len = payload_len - text_offset;
    } else if (std::memcmp(selected->name, "zTXt", 4) == 0) {
        if (sep + 2 > payload_len) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Invalid zTXt chunk: missing compression method");
        }
        if (payload[sep + 1] != 0) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Unsupported zTXt compression method");
        }
        inflated = inflate_png_text_stream(payload + sep + 2, payload_len - (sep + 2), kMaxCardTextInflateBytes);
        b64_ptr = inflated.data();
        b64_len = inflated.size();
    } else {
        // iTXt: keyword\0<compression_flag><compression_method><language_tag>\0<translated_keyword>\0<text>
        if (sep + 5 > payload_len) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Truncated iTXt chunk header");
        }
        const uint8_t comp_flag = payload[sep + 1];
        const uint8_t comp_method = payload[sep + 2];
        if (comp_flag > 1 || (comp_flag == 1 && comp_method != 0)) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Invalid iTXt compression header");
        }
        const size_t lang_start = sep + 3;
        const void* lang_nul = std::memchr(payload + lang_start, 0, payload_len - lang_start);
        if (lang_nul == nullptr) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Invalid iTXt chunk: unterminated language tag");
        }
        const size_t trans_start = static_cast<size_t>(static_cast<const uint8_t*>(lang_nul) - payload) + 1;
        if (trans_start > payload_len) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Invalid iTXt chunk: missing translated keyword");
        }
        const void* trans_nul = std::memchr(payload + trans_start, 0, payload_len - trans_start);
        if (trans_nul == nullptr) {
            throw ImageError("PNG_INVALID_TEXT_CHUNK", "Invalid iTXt chunk: unterminated translated keyword");
        }
        const size_t text_offset = static_cast<size_t>(static_cast<const uint8_t*>(trans_nul) - payload) + 1;
        if (comp_flag == 1) {
            inflated = inflate_png_text_stream(payload + text_offset, payload_len - text_offset, kMaxCardTextInflateBytes);
            b64_ptr = inflated.data();
            b64_len = inflated.size();
        } else {
            b64_ptr = payload + text_offset;
            b64_len = payload_len - text_offset;
        }
    }

    if (b64_len > 0 && std::memchr(b64_ptr, 0, b64_len) != nullptr) {
        throw ImageError(
            "PNG_INVALID_TEXT_CHUNK",
            "Invalid NULL character found. 0x00 character is not permitted in text content");
    }

    return PngCardReadResult{
        base64_decode(b64_ptr, b64_len),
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

std::string average_color_hex(std::span<const uint8_t> data, uint64_t max_pixels) {
    const RgbaImage img = decode_to_rgba(data, max_pixels);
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
    RgbaImage img = decode_to_rgba(input, options.max_pixels);
    const int32_t source_width = img.width;
    const int32_t source_height = img.height;

    if (options.crop.enabled) {
        if (!std::isfinite(options.crop.x) || !std::isfinite(options.crop.y)
            || !std::isfinite(options.crop.width) || !std::isfinite(options.crop.height)) {
            throw ImageError("IMAGE_INVALID_CROP", "Crop coordinates must be finite numbers");
        }
        constexpr double kMaxCoord = 1.0e8;
        if (options.crop.x < -kMaxCoord || options.crop.x > kMaxCoord
            || options.crop.y < -kMaxCoord || options.crop.y > kMaxCoord
            || options.crop.width <= 0.0 || options.crop.width > kMaxCoord
            || options.crop.height <= 0.0 || options.crop.height > kMaxCoord) {
            throw ImageError("IMAGE_INVALID_CROP", "Crop coordinates out of valid bounds");
        }
        const int64_t x0 = static_cast<int64_t>(std::floor(options.crop.x));
        const int64_t y0 = static_cast<int64_t>(std::floor(options.crop.y));
        const int64_t w0 = std::llround(options.crop.width);
        const int64_t h0 = std::llround(options.crop.height);
        if (w0 <= 0 || h0 <= 0) {
            throw ImageError("IMAGE_INVALID_CROP", "Crop dimensions must be positive");
        }
        const int64_t cx0 = std::max<int64_t>(0, x0);
        const int64_t cy0 = std::max<int64_t>(0, y0);
        const int64_t cx1 = std::min<int64_t>(img.width, x0 + w0);
        const int64_t cy1 = std::min<int64_t>(img.height, y0 + h0);
        if (cx1 <= cx0 || cy1 <= cy0) {
            throw ImageError("IMAGE_INVALID_CROP", "Crop region is empty or outside image bounds");
        }
        img = crop_rgba(
            img,
            static_cast<int32_t>(cx0),
            static_cast<int32_t>(cy0),
            static_cast<int32_t>(cx1 - cx0),
            static_cast<int32_t>(cy1 - cy0));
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
                    target_h,
                    options.max_pixels);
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
                    out_h,
                    options.max_pixels);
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
                    target_h,
                    options.max_pixels);
            }
        }
    }

    std::vector<uint8_t> encoded;
    std::string fmt_name;
    if (options.format == OutputFormat::Png) {
        fmt_name = "png";
        encoded = encode_rgba_to_png(img);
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

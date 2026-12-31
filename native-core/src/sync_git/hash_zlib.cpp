#include "hash_zlib.hpp"
#include "luker_native/platform_fs.hpp"

#include <zlib.h>

#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <limits>
#include <stdexcept>

namespace luker::native::sync_git {

namespace {

inline uint32_t rotr32(uint32_t x, uint32_t n) noexcept {
    return (x >> n) | (x << (32u - n));
}

inline uint32_t rotl32(uint32_t x, uint32_t n) noexcept {
    return (x << n) | (x >> (32u - n));
}

inline uint32_t load_be32(const uint8_t* p) noexcept {
    return (static_cast<uint32_t>(p[0]) << 24)
        | (static_cast<uint32_t>(p[1]) << 16)
        | (static_cast<uint32_t>(p[2]) << 8)
        | static_cast<uint32_t>(p[3]);
}

inline void store_be32(uint8_t* p, uint32_t v) noexcept {
    p[0] = static_cast<uint8_t>((v >> 24) & 0xffu);
    p[1] = static_cast<uint8_t>((v >> 16) & 0xffu);
    p[2] = static_cast<uint8_t>((v >> 8) & 0xffu);
    p[3] = static_cast<uint8_t>(v & 0xffu);
}

inline void store_be64(uint8_t* p, uint64_t v) noexcept {
    for (int i = 0; i < 8; ++i) {
        p[i] = static_cast<uint8_t>((v >> (56 - i * 8)) & 0xffu);
    }
}

constexpr std::array<uint32_t, 64> kSha256K = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

struct ZStreamDeflateGuard {
    z_stream zs{};
    bool active = false;
    ~ZStreamDeflateGuard() {
        if (active) deflateEnd(&zs);
    }
};

struct ZStreamInflateGuard {
    z_stream zs{};
    bool active = false;
    ~ZStreamInflateGuard() {
        if (active) inflateEnd(&zs);
    }
};

std::vector<uint8_t> deflate_impl(std::span<const uint8_t> data, int level, int window_bits) {
    if (level < -1 || level > 9) {
        throw SyncGitError("ZLIB_INVALID_LEVEL", "Invalid compression level: expected -1..9");
    }
    ZStreamDeflateGuard guard;
    const int init_rc = deflateInit2(&guard.zs, level, Z_DEFLATED, window_bits, 8, Z_DEFAULT_STRATEGY);
    if (init_rc != Z_OK) {
        throw SyncGitError("ZLIB_ERROR", "deflateInit2 failed with code " + std::to_string(init_rc));
    }
    guard.active = true;

    std::vector<uint8_t> out;
    const size_t initial_cap = std::max<size_t>(64, data.size() / 2 + 64);
    out.resize(initial_cap);

    size_t in_offset = 0;
    size_t out_offset = 0;
    constexpr size_t kMaxChunk = static_cast<size_t>(std::numeric_limits<uInt>::max());

    while (true) {
        const size_t in_remaining = data.size() - in_offset;
        const bool is_last_input = in_remaining <= kMaxChunk;
        guard.zs.next_in = const_cast<Bytef*>(reinterpret_cast<const Bytef*>(data.data() + in_offset));
        guard.zs.avail_in = static_cast<uInt>(std::min(in_remaining, kMaxChunk));

        if (out_offset == out.size()) {
            out.resize(out.size() * 2);
        }
        const size_t out_avail = out.size() - out_offset;
        guard.zs.next_out = reinterpret_cast<Bytef*>(out.data() + out_offset);
        guard.zs.avail_out = static_cast<uInt>(std::min(out_avail, kMaxChunk));

        const uInt in_before = guard.zs.avail_in;
        const uInt out_before = guard.zs.avail_out;
        const int flush = is_last_input ? Z_FINISH : Z_NO_FLUSH;
        const int rc = deflate(&guard.zs, flush);

        in_offset += static_cast<size_t>(in_before - guard.zs.avail_in);
        out_offset += static_cast<size_t>(out_before - guard.zs.avail_out);

        if (rc == Z_STREAM_END) {
            break;
        }
        if (rc != Z_OK && rc != Z_BUF_ERROR) {
            throw SyncGitError("ZLIB_ERROR", "deflate failed with code " + std::to_string(rc));
        }
        if (guard.zs.avail_out == 0) {
            out.resize(out.size() * 2);
        }
    }

    out.resize(out_offset);
    return out;
}

std::vector<uint8_t> inflate_impl(
    std::span<const uint8_t> data,
    int window_bits,
    size_t* bytes_consumed_out,
    bool require_full_input,
    size_t max_output_bytes
) {
    if (data.empty()) {
        throw SyncGitError("ZLIB_ERROR", "Cannot inflate empty buffer");
    }
    ZStreamInflateGuard guard;
    const int init_rc = inflateInit2(&guard.zs, window_bits);
    if (init_rc != Z_OK) {
        throw SyncGitError("ZLIB_ERROR", "inflateInit2 failed with code " + std::to_string(init_rc));
    }
    guard.active = true;

    std::vector<uint8_t> out;
    const size_t initial_cap = std::min<size_t>(
        max_output_bytes + 1,
        std::max<size_t>(256, std::min<size_t>(data.size() * 4, 1024 * 1024))
    );
    out.resize(initial_cap);

    size_t in_offset = 0;
    size_t out_offset = 0;
    constexpr size_t kMaxChunk = static_cast<size_t>(std::numeric_limits<uInt>::max());

    while (true) {
        const size_t in_remaining = data.size() - in_offset;
        guard.zs.next_in = const_cast<Bytef*>(reinterpret_cast<const Bytef*>(data.data() + in_offset));
        guard.zs.avail_in = static_cast<uInt>(std::min(in_remaining, kMaxChunk));

        if (out_offset == out.size()) {
            if (out_offset > max_output_bytes) {
                throw SyncGitError("ZLIB_LIMIT_EXCEEDED", "Decompressed payload exceeds maximum allowed size");
            }
            const size_t max_cap = max_output_bytes + 1;
            const size_t grow = std::min<size_t>(max_cap - out.size(), std::max<size_t>(4096, out.size()));
            if (grow == 0) {
                throw SyncGitError("ZLIB_LIMIT_EXCEEDED", "Decompressed payload exceeds maximum allowed size");
            }
            out.resize(out.size() + grow);
        }
        const size_t out_avail = out.size() - out_offset;
        guard.zs.next_out = reinterpret_cast<Bytef*>(out.data() + out_offset);
        guard.zs.avail_out = static_cast<uInt>(std::min(out_avail, kMaxChunk));

        const uInt in_before = guard.zs.avail_in;
        const uInt out_before = guard.zs.avail_out;
        const int rc = inflate(&guard.zs, Z_NO_FLUSH);

        in_offset += static_cast<size_t>(in_before - guard.zs.avail_in);
        out_offset += static_cast<size_t>(out_before - guard.zs.avail_out);
        if (out_offset > max_output_bytes) {
            throw SyncGitError("ZLIB_LIMIT_EXCEEDED", "Decompressed payload exceeds maximum allowed size");
        }

        if (rc == Z_STREAM_END) {
            break;
        }
        if (rc == Z_OK) {
            continue;
        }
        if (rc == Z_BUF_ERROR) {
            if (guard.zs.avail_out == 0) {
                continue;
            }
            throw SyncGitError("ZLIB_ERROR", "Truncated compressed stream");
        }
        throw SyncGitError("ZLIB_ERROR", "inflate failed with code " + std::to_string(rc));
    }

    if (require_full_input && in_offset != data.size()) {
        throw SyncGitError("ZLIB_TRAILING_DATA", "Compressed stream contains trailing bytes");
    }
    if (bytes_consumed_out != nullptr) {
        *bytes_consumed_out = in_offset;
    }
    out.resize(out_offset);
    return out;
}

}  // namespace

// ---------------------------------------------------------------------------
// SHA-256
// ---------------------------------------------------------------------------

Sha256::Sha256() noexcept
    : state_{
          0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
          0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u,
      },
      total_bits_(0),
      buffer_{},
      buffer_len_(0) {}

void Sha256::transform_block(const uint8_t block[64]) noexcept {
    uint32_t w[64];
    for (int i = 0; i < 16; ++i) {
        w[i] = load_be32(block + i * 4);
    }
    for (int i = 16; i < 64; ++i) {
        const uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        const uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }

    uint32_t a = state_[0];
    uint32_t b = state_[1];
    uint32_t c = state_[2];
    uint32_t d = state_[3];
    uint32_t e = state_[4];
    uint32_t f = state_[5];
    uint32_t g = state_[6];
    uint32_t h = state_[7];

    for (int i = 0; i < 64; ++i) {
        const uint32_t s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        const uint32_t ch = (e & f) ^ ((~e) & g);
        const uint32_t temp1 = h + s1 + ch + kSha256K[static_cast<size_t>(i)] + w[i];
        const uint32_t s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        const uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        const uint32_t temp2 = s0 + maj;

        h = g;
        g = f;
        f = e;
        e = d + temp1;
        d = c;
        c = b;
        b = a;
        a = temp1 + temp2;
    }

    state_[0] += a;
    state_[1] += b;
    state_[2] += c;
    state_[3] += d;
    state_[4] += e;
    state_[5] += f;
    state_[6] += g;
    state_[7] += h;
}

void Sha256::update(const uint8_t* data, size_t len) noexcept {
    if (len == 0) return;
    total_bits_ += static_cast<uint64_t>(len) * 8u;
    size_t offset = 0;
    if (buffer_len_ > 0) {
        const size_t fill = std::min(64 - buffer_len_, len);
        std::memcpy(buffer_ + buffer_len_, data, fill);
        buffer_len_ += fill;
        offset += fill;
        if (buffer_len_ == 64) {
            transform_block(buffer_);
            buffer_len_ = 0;
        }
    }
    while (offset + 64 <= len) {
        transform_block(data + offset);
        offset += 64;
    }
    if (offset < len) {
        buffer_len_ = len - offset;
        std::memcpy(buffer_, data + offset, buffer_len_);
    }
}

std::array<uint8_t, 32> Sha256::final_bytes() noexcept {
    buffer_[buffer_len_++] = 0x80u;
    if (buffer_len_ > 56) {
        std::memset(buffer_ + buffer_len_, 0, 64 - buffer_len_);
        transform_block(buffer_);
        buffer_len_ = 0;
    }
    std::memset(buffer_ + buffer_len_, 0, 56 - buffer_len_);
    store_be64(buffer_ + 56, total_bits_);
    transform_block(buffer_);

    std::array<uint8_t, 32> out{};
    for (size_t i = 0; i < 8; ++i) {
        store_be32(out.data() + i * 4, state_[i]);
    }
    return out;
}

std::string Sha256::final_hex() noexcept {
    const auto digest = final_bytes();
    return bytes_to_hex(digest);
}

// ---------------------------------------------------------------------------
// SHA-1
// ---------------------------------------------------------------------------

Sha1::Sha1() noexcept
    : state_{0x67452301u, 0xefcdab89u, 0x98badcfeu, 0x10325476u, 0xc3d2e1f0u},
      total_bits_(0),
      buffer_{},
      buffer_len_(0) {}

void Sha1::transform_block(const uint8_t block[64]) noexcept {
    uint32_t w[80];
    for (int i = 0; i < 16; ++i) {
        w[i] = load_be32(block + i * 4);
    }
    for (int i = 16; i < 80; ++i) {
        w[i] = rotl32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }

    uint32_t a = state_[0];
    uint32_t b = state_[1];
    uint32_t c = state_[2];
    uint32_t d = state_[3];
    uint32_t e = state_[4];

    for (int i = 0; i < 80; ++i) {
        uint32_t f = 0;
        uint32_t k = 0;
        if (i < 20) {
            f = (b & c) | ((~b) & d);
            k = 0x5a827999u;
        } else if (i < 40) {
            f = b ^ c ^ d;
            k = 0x6ed9eba1u;
        } else if (i < 60) {
            f = (b & c) | (b & d) | (c & d);
            k = 0x8f1bbcdcu;
        } else {
            f = b ^ c ^ d;
            k = 0xca62c1d6u;
        }
        const uint32_t temp = rotl32(a, 5) + f + e + k + w[i];
        e = d;
        d = c;
        c = rotl32(b, 30);
        b = a;
        a = temp;
    }

    state_[0] += a;
    state_[1] += b;
    state_[2] += c;
    state_[3] += d;
    state_[4] += e;
}

void Sha1::update(const uint8_t* data, size_t len) noexcept {
    if (len == 0) return;
    total_bits_ += static_cast<uint64_t>(len) * 8u;
    size_t offset = 0;
    if (buffer_len_ > 0) {
        const size_t fill = std::min(64 - buffer_len_, len);
        std::memcpy(buffer_ + buffer_len_, data, fill);
        buffer_len_ += fill;
        offset += fill;
        if (buffer_len_ == 64) {
            transform_block(buffer_);
            buffer_len_ = 0;
        }
    }
    while (offset + 64 <= len) {
        transform_block(data + offset);
        offset += 64;
    }
    if (offset < len) {
        buffer_len_ = len - offset;
        std::memcpy(buffer_, data + offset, buffer_len_);
    }
}

std::array<uint8_t, 20> Sha1::final_bytes() noexcept {
    buffer_[buffer_len_++] = 0x80u;
    if (buffer_len_ > 56) {
        std::memset(buffer_ + buffer_len_, 0, 64 - buffer_len_);
        transform_block(buffer_);
        buffer_len_ = 0;
    }
    std::memset(buffer_ + buffer_len_, 0, 56 - buffer_len_);
    store_be64(buffer_ + 56, total_bits_);
    transform_block(buffer_);

    std::array<uint8_t, 20> out{};
    for (size_t i = 0; i < 5; ++i) {
        store_be32(out.data() + i * 4, state_[i]);
    }
    return out;
}

std::string Sha1::final_hex() noexcept {
    const auto digest = final_bytes();
    return bytes_to_hex(digest);
}

// ---------------------------------------------------------------------------
// Helpers & Zlib Wrappers
// ---------------------------------------------------------------------------

std::string bytes_to_hex(std::span<const uint8_t> bytes) {
    static constexpr char kHex[] = "0123456789abcdef";
    std::string out(bytes.size() * 2, '\0');
    for (size_t i = 0; i < bytes.size(); ++i) {
        out[i * 2] = kHex[(bytes[i] >> 4) & 0x0fu];
        out[i * 2 + 1] = kHex[bytes[i] & 0x0fu];
    }
    return out;
}

bool is_valid_oid_hex(std::string_view oid) noexcept {
    if (oid.size() != 40) return false;
    for (char ch : oid) {
        const bool is_digit = (ch >= '0' && ch <= '9');
        const bool is_hex_lower = (ch >= 'a' && ch <= 'f');
        if (!is_digit && !is_hex_lower) return false;
    }
    return true;
}

bool hex_to_bytes_20(std::string_view hex, std::array<uint8_t, 20>* out) noexcept {
    if (hex.size() != 40 || out == nullptr) return false;
    auto decode_nibble = [](char ch) -> int {
        if (ch >= '0' && ch <= '9') return ch - '0';
        if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
        if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
        return -1;
    };
    for (size_t i = 0; i < 20; ++i) {
        const int hi = decode_nibble(hex[i * 2]);
        const int lo = decode_nibble(hex[i * 2 + 1]);
        if (hi < 0 || lo < 0) return false;
        (*out)[i] = static_cast<uint8_t>((hi << 4) | lo);
    }
    return true;
}

std::array<uint8_t, 32> sha256_bytes(std::span<const uint8_t> data) noexcept {
    Sha256 h;
    h.update(data);
    return h.final_bytes();
}

std::string sha256_hex(std::span<const uint8_t> data) {
    return bytes_to_hex(sha256_bytes(data));
}

std::string sha256_file(const std::string& file_path) {
    std::FILE* fp = platform::fopen_utf8(file_path, "rb");
    if (fp == nullptr) {
        const int err = errno;
        const char* code = err == ENOENT ? "ENOENT" : (err == EACCES ? "EACCES" : "EIO");
        throw SyncGitError(code, "Failed to open file for SHA-256: " + file_path + ": " + std::strerror(err));
    }

    Sha256 hasher;
    std::array<uint8_t, 65536> buf{};
    while (true) {
        const size_t n = std::fread(buf.data(), 1, buf.size(), fp);
        if (n > 0) {
            hasher.update(buf.data(), n);
        }
        if (n < buf.size()) {
            if (std::ferror(fp)) {
                const int err = errno;
                std::fclose(fp);
                throw SyncGitError("EIO", "Failed while reading file for SHA-256: " + file_path + ": " + std::strerror(err));
            }
            break;
        }
    }
    std::fclose(fp);
    return hasher.final_hex();
}

std::array<uint8_t, 20> sha1_bytes(std::span<const uint8_t> data) noexcept {
    Sha1 h;
    h.update(data);
    return h.final_bytes();
}

std::string sha1_hex(std::span<const uint8_t> data) {
    return bytes_to_hex(sha1_bytes(data));
}

std::array<uint8_t, 20> git_object_oid_bytes(std::string_view type, std::span<const uint8_t> body) noexcept {
    Sha1 h;
    const std::string header = std::string(type) + " " + std::to_string(body.size());
    h.update(header);
    const uint8_t nul = 0;
    h.update(&nul, 1);
    h.update(body);
    return h.final_bytes();
}

std::string git_object_oid_hex(std::string_view type, std::span<const uint8_t> body) {
    return bytes_to_hex(git_object_oid_bytes(type, body));
}

uint32_t ieee_crc32(std::span<const uint8_t> data) noexcept {
    uLong crc = crc32(0L, Z_NULL, 0);
    size_t offset = 0;
    constexpr size_t kMaxChunk = static_cast<size_t>(std::numeric_limits<uInt>::max());
    while (offset < data.size()) {
        const uInt chunk = static_cast<uInt>(std::min(data.size() - offset, kMaxChunk));
        crc = crc32(crc, reinterpret_cast<const Bytef*>(data.data() + offset), chunk);
        offset += chunk;
    }
    return static_cast<uint32_t>(crc & 0xffffffffu);
}

std::vector<uint8_t> zlib_deflate(std::span<const uint8_t> data, int level) {
    return deflate_impl(data, level, 15);
}

std::vector<uint8_t> zlib_inflate(std::span<const uint8_t> data, size_t max_output_bytes) {
    return inflate_impl(data, 15, nullptr, false, max_output_bytes);
}

std::vector<uint8_t> zlib_inflate_exact(std::span<const uint8_t> data, size_t* bytes_consumed, size_t max_output_bytes) {
    return inflate_impl(data, 15, bytes_consumed, false, max_output_bytes);
}

std::vector<uint8_t> gzip_deflate(std::span<const uint8_t> data, int level) {
    return deflate_impl(data, level, 15 + 16);
}

std::vector<uint8_t> gzip_inflate(std::span<const uint8_t> data, size_t max_output_bytes) {
    return inflate_impl(data, 15 + 32, nullptr, true, max_output_bytes);
}

}  // namespace luker::native::sync_git

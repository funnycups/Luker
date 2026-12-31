#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace luker::native::sync_git {

struct SyncGitError : public std::runtime_error {
    std::string code;

    SyncGitError(std::string err_code, const std::string& message)
        : std::runtime_error(message), code(std::move(err_code)) {}
};

class Sha256 {
public:
    Sha256() noexcept;
    void update(const uint8_t* data, size_t len) noexcept;
    void update(std::span<const uint8_t> data) noexcept { update(data.data(), data.size()); }
    void update(std::string_view text) noexcept {
        update(reinterpret_cast<const uint8_t*>(text.data()), text.size());
    }
    std::array<uint8_t, 32> final_bytes() noexcept;
    std::string final_hex() noexcept;

private:
    void transform_block(const uint8_t block[64]) noexcept;

    uint32_t state_[8];
    uint64_t total_bits_;
    uint8_t buffer_[64];
    size_t buffer_len_;
};

class Sha1 {
public:
    Sha1() noexcept;
    void update(const uint8_t* data, size_t len) noexcept;
    void update(std::span<const uint8_t> data) noexcept { update(data.data(), data.size()); }
    void update(std::string_view text) noexcept {
        update(reinterpret_cast<const uint8_t*>(text.data()), text.size());
    }
    std::array<uint8_t, 20> final_bytes() noexcept;
    std::string final_hex() noexcept;

private:
    void transform_block(const uint8_t block[64]) noexcept;

    uint32_t state_[5];
    uint64_t total_bits_;
    uint8_t buffer_[64];
    size_t buffer_len_;
};

std::string bytes_to_hex(std::span<const uint8_t> bytes);
bool hex_to_bytes_20(std::string_view hex, std::array<uint8_t, 20>* out) noexcept;
bool is_valid_oid_hex(std::string_view oid) noexcept;

std::array<uint8_t, 32> sha256_bytes(std::span<const uint8_t> data) noexcept;
std::string sha256_hex(std::span<const uint8_t> data);
std::string sha256_file(const std::string& file_path);

std::array<uint8_t, 20> sha1_bytes(std::span<const uint8_t> data) noexcept;
std::string sha1_hex(std::span<const uint8_t> data);
std::array<uint8_t, 20> git_object_oid_bytes(std::string_view type, std::span<const uint8_t> body) noexcept;
std::string git_object_oid_hex(std::string_view type, std::span<const uint8_t> body);

uint32_t ieee_crc32(std::span<const uint8_t> data) noexcept;

// Upper bound for a single decompressed Git object in memory (512 MiB) to
// reject untrusted S3 pack/loose zlib and delta bombs before exhausting RAM.
inline constexpr size_t kMaxGitObjectBytes = 512ULL * 1024ULL * 1024ULL;

std::vector<uint8_t> zlib_deflate(std::span<const uint8_t> data, int level = -1);
std::vector<uint8_t> zlib_inflate(std::span<const uint8_t> data, size_t max_output_bytes = kMaxGitObjectBytes);
std::vector<uint8_t> zlib_inflate_exact(
    std::span<const uint8_t> data,
    size_t* bytes_consumed,
    size_t max_output_bytes = kMaxGitObjectBytes
);

std::vector<uint8_t> gzip_deflate(std::span<const uint8_t> data, int level = -1);
std::vector<uint8_t> gzip_inflate(std::span<const uint8_t> data, size_t max_output_bytes = kMaxGitObjectBytes);

}  // namespace luker::native::sync_git

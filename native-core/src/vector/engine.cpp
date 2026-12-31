#include "vector_engine.hpp"
#include "luker_native/core_metadata.hpp"
#include "luker_native/platform_fs.hpp"

#include "zlib.h"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <limits>
#include <new>
#include <unordered_set>
#include <utility>
#include <vector>

#if (defined(__aarch64__) || defined(_M_ARM64)) && !defined(_M_ARM64EC)
#include <arm_neon.h>
#elif (defined(__x86_64__) || defined(_M_X64)) && !defined(_M_ARM64EC)
#include <immintrin.h>
#if defined(_MSC_VER)
#include <intrin.h>
#else
#include <cpuid.h>
#endif
#endif

#if defined(_WIN32)
#include <malloc.h>
#endif

namespace luker::native::vector {

const char* VectorError::code_name() const noexcept {
    switch (code_) {
        case VectorErrorCode::kInvalidArg: return "LVEC_INVALID_ARG";
        case VectorErrorCode::kNotFound: return "LVEC_NOT_FOUND";
        case VectorErrorCode::kCorruptIndex: return "LVEC_CORRUPT";
        case VectorErrorCode::kDimensionMismatch: return "LVEC_DIM_MISMATCH";
        case VectorErrorCode::kIoError: return "LVEC_IO_ERROR";
    }
    return "LVEC_ERROR";
}

namespace {

constexpr uint8_t kMagic[4] = {'L', 'V', 'E', 'C'};
constexpr uint32_t kFormatVersion = 1;
constexpr size_t kHeaderSize = 64;
constexpr size_t kMetaEntrySize = 24;
constexpr size_t kStreamCrcChunkBytes = 64 * 1024;

inline uint32_t read_le32(const uint8_t* p) noexcept {
    return static_cast<uint32_t>(p[0])
        | (static_cast<uint32_t>(p[1]) << 8)
        | (static_cast<uint32_t>(p[2]) << 16)
        | (static_cast<uint32_t>(p[3]) << 24);
}

inline uint64_t read_le64(const uint8_t* p) noexcept {
    return static_cast<uint64_t>(read_le32(p))
        | (static_cast<uint64_t>(read_le32(p + 4)) << 32);
}

inline double read_f64(const uint8_t* p) noexcept {
    uint64_t bits = read_le64(p);
    double v = 0.0;
    std::memcpy(&v, &bits, sizeof(double));
    return v;
}

inline float read_f32(const uint8_t* p) noexcept {
    uint32_t bits = read_le32(p);
    float v = 0.0f;
    std::memcpy(&v, &bits, sizeof(float));
    return v;
}

inline void write_le32(uint8_t* p, uint32_t v) noexcept {
    p[0] = static_cast<uint8_t>(v & 0xFFu);
    p[1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
    p[2] = static_cast<uint8_t>((v >> 16) & 0xFFu);
    p[3] = static_cast<uint8_t>((v >> 24) & 0xFFu);
}

inline void write_le64(uint8_t* p, uint64_t v) noexcept {
    write_le32(p, static_cast<uint32_t>(v & 0xFFFFFFFFull));
    write_le32(p + 4, static_cast<uint32_t>((v >> 32) & 0xFFFFFFFFull));
}

inline void write_f64(uint8_t* p, double v) noexcept {
    uint64_t bits = 0;
    std::memcpy(&bits, &v, sizeof(double));
    write_le64(p, bits);
}

inline void write_f32(uint8_t* p, float v) noexcept {
    uint32_t bits = 0;
    std::memcpy(&bits, &v, sizeof(float));
    write_le32(p, bits);
}

inline uint64_t align64(uint64_t v) noexcept {
    return (v + 63ull) & ~63ull;
}

inline bool mul_u64_checked(uint64_t a, uint64_t b, uint64_t* out) noexcept {
    if (a != 0 && b > std::numeric_limits<uint64_t>::max() / a) return false;
    *out = a * b;
    return true;
}

inline bool add_u64_checked(uint64_t a, uint64_t b, uint64_t* out) noexcept {
    if (b > std::numeric_limits<uint64_t>::max() - a) return false;
    *out = a + b;
    return true;
}

inline uint32_t compute_crc(uint32_t seed, const uint8_t* data, size_t len) noexcept {
    uint32_t acc = seed;
    while (len > 0) {
        const uInt step = static_cast<uInt>(std::min<size_t>(len, 0x40000000u));
        acc = static_cast<uint32_t>(crc32(acc, data, step));
        data += step;
        len -= step;
    }
    return acc;
}

struct ScopedFile {
    std::FILE* fp = nullptr;
    ScopedFile() = default;
    explicit ScopedFile(std::FILE* f) : fp(f) {}
    ~ScopedFile() {
        if (fp != nullptr) std::fclose(fp);
    }
    ScopedFile(const ScopedFile&) = delete;
    ScopedFile& operator=(const ScopedFile&) = delete;
    ScopedFile(ScopedFile&& other) noexcept : fp(other.fp) {
        other.fp = nullptr;
    }
    ScopedFile& operator=(ScopedFile&& other) noexcept {
        if (this != &other) {
            if (fp != nullptr) std::fclose(fp);
            fp = other.fp;
            other.fp = nullptr;
        }
        return *this;
    }
};

ScopedFile open_index_for_read(const std::string& index_path, int64_t* out_size) {
    errno = 0;
    std::FILE* fp = platform::fopen_utf8(index_path, "rb");
    if (fp == nullptr) {
        const int err = errno;
        if (err == ENOENT) {
            throw VectorError(VectorErrorCode::kNotFound, "Vector index file not found: " + index_path);
        }
        throw VectorError(
            VectorErrorCode::kIoError,
            "Failed to open LVEC index file " + index_path + ": " + std::strerror(err));
    }
    ScopedFile fh{fp};
#if !defined(_WIN32)
    struct stat st {};
    if (::fstat(fileno(fh.fp), &st) != 0 || !S_ISREG(st.st_mode)) {
        throw VectorError(VectorErrorCode::kIoError, "LVEC index path is not a regular file: " + index_path);
    }
#endif
    const int64_t sz = platform::file_size_of_fp(fh.fp);
    if (sz < 0) {
        throw VectorError(VectorErrorCode::kIoError, "Failed to stat LVEC index file: " + index_path);
    }
    *out_size = sz;
    return fh;
}

struct ParsedHeader {
    uint32_t version = 0;
    uint32_t flags = 0;
    uint32_t dimension = 0;
    uint64_t count = 0;
    uint64_t norms_offset = 0;
    uint64_t meta_dir_offset = 0;
    uint64_t meta_blob_offset = 0;
    uint64_t meta_blob_size = 0;
    uint32_t payload_crc = 0;
    uint64_t file_size = 0;
};

ParsedHeader parse_and_validate_header(const uint8_t* hdr, uint64_t file_size, const std::string& path) {
    if (file_size < kHeaderSize) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC index truncated (<64 bytes): " + path);
    }
    if (std::memcmp(hdr, kMagic, 4) != 0) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "Invalid LVEC magic header: " + path);
    }
    const uint32_t stored_hcrc = read_le32(hdr + 60);
    const uint32_t actual_hcrc = compute_crc(0, hdr, 60);
    if (stored_hcrc != actual_hcrc) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC header CRC32 mismatch: " + path);
    }

    ParsedHeader h;
    h.version = read_le32(hdr + 4);
    h.flags = read_le32(hdr + 8);
    h.dimension = read_le32(hdr + 12);
    h.count = read_le64(hdr + 16);
    h.norms_offset = read_le64(hdr + 24);
    h.meta_dir_offset = read_le64(hdr + 32);
    h.meta_blob_offset = read_le64(hdr + 40);
    h.meta_blob_size = read_le64(hdr + 48);
    h.payload_crc = read_le32(hdr + 56);
    h.file_size = file_size;

    if (h.version != kFormatVersion) {
        throw VectorError(
            VectorErrorCode::kCorruptIndex,
            "Unsupported LVEC format version " + std::to_string(h.version) + ": " + path);
    }
    if (h.count > 0 && h.dimension == 0) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC non-empty index has zero dimension: " + path);
    }

    uint64_t total_floats = 0;
    uint64_t matrix_bytes = 0;
    uint64_t norms_bytes = 0;
    uint64_t meta_dir_bytes = 0;
    uint64_t matrix_end = 0;
    uint64_t norms_end = 0;
    uint64_t dir_end = 0;
    uint64_t blob_end = 0;
    if (!mul_u64_checked(h.count, h.dimension, &total_floats)
        || !mul_u64_checked(total_floats, sizeof(float), &matrix_bytes)
        || !add_u64_checked(kHeaderSize, matrix_bytes, &matrix_end)
        || !mul_u64_checked(h.count, sizeof(float), &norms_bytes)
        || !mul_u64_checked(h.count, kMetaEntrySize, &meta_dir_bytes)
        || h.norms_offset < matrix_end
        || (h.norms_offset & 63ull) != 0
        || !add_u64_checked(h.norms_offset, norms_bytes, &norms_end)
        || h.meta_dir_offset < norms_end
        || (h.meta_dir_offset & 63ull) != 0
        || !add_u64_checked(h.meta_dir_offset, meta_dir_bytes, &dir_end)
        || h.meta_blob_offset < dir_end
        || !add_u64_checked(h.meta_blob_offset, h.meta_blob_size, &blob_end)
        || blob_end != file_size) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC section layout is out of bounds: " + path);
    }
    return h;
}

void validate_meta_dir_entries(
    const uint8_t* meta_dir,
    size_t count,
    uint64_t meta_blob_size,
    const std::string& index_path) {
    for (size_t i = 0; i < count; ++i) {
        const uint8_t* rec = meta_dir + i * kMetaEntrySize;
        const double hval = read_f64(rec);
        if (!std::isfinite(hval)) {
            throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC metadata entry contains non-finite hash: " + index_path);
        }
        const uint64_t off = read_le64(rec + 8);
        const uint32_t len = read_le32(rec + 16);
        if (off > meta_blob_size || len > meta_blob_size - off) {
            throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC metadata entry offset out of bounds: " + index_path);
        }
    }
}

class AlignedFloatBuffer {
public:
    AlignedFloatBuffer() = default;
    ~AlignedFloatBuffer() { reset(); }
    AlignedFloatBuffer(const AlignedFloatBuffer&) = delete;
    AlignedFloatBuffer& operator=(const AlignedFloatBuffer&) = delete;
    AlignedFloatBuffer(AlignedFloatBuffer&& other) noexcept
        : data_(other.data_), size_(other.size_) {
        other.data_ = nullptr;
        other.size_ = 0;
    }
    AlignedFloatBuffer& operator=(AlignedFloatBuffer&& other) noexcept {
        if (this != &other) {
            reset();
            data_ = other.data_;
            size_ = other.size_;
            other.data_ = nullptr;
            other.size_ = 0;
        }
        return *this;
    }

    void resize(size_t count) {
        reset();
        if (count == 0) return;
        if (count > std::numeric_limits<size_t>::max() / sizeof(float)) {
            throw std::bad_alloc();
        }
        const size_t bytes = count * sizeof(float);
        void* ptr = nullptr;
#if defined(_WIN32)
        ptr = _aligned_malloc(bytes, 64);
        if (ptr == nullptr) throw std::bad_alloc();
#else
        if (posix_memalign(&ptr, 64, bytes) != 0 || ptr == nullptr) {
            throw std::bad_alloc();
        }
#endif
        data_ = static_cast<float*>(ptr);
        size_ = count;
    }

    void reset() noexcept {
        if (data_ != nullptr) {
#if defined(_WIN32)
            _aligned_free(data_);
#else
            std::free(data_);
#endif
            data_ = nullptr;
            size_ = 0;
        }
    }

    float* data() noexcept { return data_; }
    const float* data() const noexcept { return data_; }
    size_t size() const noexcept { return size_; }

private:
    float* data_ = nullptr;
    size_t size_ = 0;
};

struct LoadedIndex {
    ParsedHeader header;
    AlignedFloatBuffer matrix;
    AlignedFloatBuffer norms;
    std::vector<uint8_t> meta_dir;
    std::vector<uint8_t> meta_blob;
};

LoadedIndex load_full_index(const std::string& index_path) {
    int64_t sz = 0;
    ScopedFile fh = open_index_for_read(index_path, &sz);
    if (sz < static_cast<int64_t>(kHeaderSize)) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC index truncated: " + index_path);
    }
    if (static_cast<uint64_t>(sz) > std::numeric_limits<size_t>::max()) {
        throw VectorError(VectorErrorCode::kIoError, "LVEC index exceeds addressable memory: " + index_path);
    }

    std::vector<uint8_t> raw(static_cast<size_t>(sz));
    if (std::fread(raw.data(), 1, raw.size(), fh.fp) != raw.size() || std::ferror(fh.fp) != 0) {
        throw VectorError(VectorErrorCode::kIoError, "Failed to read LVEC index file: " + index_path);
    }

    LoadedIndex loaded;
    loaded.header = parse_and_validate_header(raw.data(), static_cast<uint64_t>(sz), index_path);

    const uint32_t actual_pcrc = compute_crc(0, raw.data() + kHeaderSize, raw.size() - kHeaderSize);
    if (actual_pcrc != loaded.header.payload_crc) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC payload CRC32 mismatch: " + index_path);
    }

    const size_t n = static_cast<size_t>(loaded.header.count);
    const size_t dim = static_cast<size_t>(loaded.header.dimension);
    const size_t total_floats = n * dim;
    loaded.matrix.resize(total_floats);
    const uint8_t* mat_bytes = raw.data() + kHeaderSize;
    for (size_t i = 0; i < total_floats; ++i) {
        const float val = read_f32(mat_bytes + i * sizeof(float));
        if (!std::isfinite(val)) {
            throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC matrix contains non-finite float: " + index_path);
        }
        loaded.matrix.data()[i] = val;
    }

    loaded.norms.resize(n);
    const uint8_t* norm_bytes = raw.data() + static_cast<size_t>(loaded.header.norms_offset);
    for (size_t i = 0; i < n; ++i) {
        const float inv = read_f32(norm_bytes + i * sizeof(float));
        if (!std::isfinite(inv) || inv < 0.0f) {
            throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC norms section contains invalid inverse norm: " + index_path);
        }
        loaded.norms.data()[i] = inv;
    }

    const size_t dir_bytes = n * kMetaEntrySize;
    const size_t dir_off = static_cast<size_t>(loaded.header.meta_dir_offset);
    loaded.meta_dir.assign(raw.data() + dir_off, raw.data() + dir_off + dir_bytes);
    validate_meta_dir_entries(loaded.meta_dir.data(), n, loaded.header.meta_blob_size, index_path);

    const size_t blob_off = static_cast<size_t>(loaded.header.meta_blob_offset);
    const size_t blob_bytes = static_cast<size_t>(loaded.header.meta_blob_size);
    loaded.meta_blob.assign(raw.data() + blob_off, raw.data() + blob_off + blob_bytes);

    return loaded;
}

float compute_inv_norm_f32(const float* v, size_t dim) noexcept {
    double sum_sq = 0.0;
    for (size_t i = 0; i < dim; ++i) {
        const double x = static_cast<double>(v[i]);
        sum_sq += x * x;
    }
    if (sum_sq <= 0.0 || !std::isfinite(sum_sq)) {
        return 0.0f;
    }
    const double inv = 1.0 / std::sqrt(sum_sq);
    return std::isfinite(inv) ? static_cast<float>(inv) : 0.0f;
}

struct StoredItem {
    double hash = 0.0;
    std::vector<float> vector;
    float inv_norm = 0.0f;
    std::string metadata_json;
};

IndexInfo write_lvec_atomic(
    const std::string& index_path,
    uint32_t dimension,
    const std::vector<StoredItem>& items) {
    const std::filesystem::path target_fs = platform::utf8_to_fs_path(index_path);
    const std::filesystem::path parent_fs = target_fs.parent_path();
    if (!parent_fs.empty()) {
        std::error_code ec;
        std::filesystem::create_directories(parent_fs, ec);
        if (ec) {
            throw VectorError(
                VectorErrorCode::kIoError,
                "Failed to create directory for LVEC index: " + index_path + " (" + ec.message() + ")");
        }
    }

    const uint64_t n = items.size();
    const uint32_t effective_dim = (n == 0) ? 0u : dimension;
    uint64_t total_floats = 0;
    uint64_t matrix_bytes = 0;
    if (!mul_u64_checked(n, effective_dim, &total_floats)
        || !mul_u64_checked(total_floats, sizeof(float), &matrix_bytes)) {
        throw VectorError(VectorErrorCode::kInvalidArg, "LVEC matrix byte size overflow");
    }

    const uint64_t norms_offset = align64(kHeaderSize + matrix_bytes);
    const uint64_t norms_bytes = n * sizeof(float);
    const uint64_t meta_dir_offset = align64(norms_offset + norms_bytes);
    const uint64_t meta_dir_bytes = n * kMetaEntrySize;
    const uint64_t meta_blob_offset = meta_dir_offset + meta_dir_bytes;

    uint64_t meta_blob_size = 0;
    for (const auto& item : items) {
        if (item.metadata_json.size() > std::numeric_limits<uint32_t>::max()) {
            throw VectorError(VectorErrorCode::kInvalidArg, "LVEC item metadata exceeds 4 GiB");
        }
        if (!add_u64_checked(meta_blob_size, item.metadata_json.size(), &meta_blob_size)) {
            throw VectorError(VectorErrorCode::kInvalidArg, "LVEC metadata blob size overflow");
        }
    }

    uint64_t total_size = 0;
    if (!add_u64_checked(meta_blob_offset, meta_blob_size, &total_size)
        || total_size > std::numeric_limits<size_t>::max()) {
        throw VectorError(VectorErrorCode::kInvalidArg, "LVEC file size overflow");
    }

    std::vector<uint8_t> buf(static_cast<size_t>(total_size), 0u);

    // 1. Write vector matrix (64-byte aligned at offset 64, explicit little-endian IEEE-754)
    uint8_t* mat_ptr = buf.data() + kHeaderSize;
    const size_t row_bytes = static_cast<size_t>(effective_dim) * sizeof(float);
    for (size_t i = 0; i < items.size(); ++i) {
        uint8_t* row_ptr = mat_ptr + i * row_bytes;
        for (size_t d = 0; d < static_cast<size_t>(effective_dim); ++d) {
            write_f32(row_ptr + d * sizeof(float), items[i].vector[d]);
        }
    }

    // 2. Write precomputed inverse L2 norms
    uint8_t* norm_ptr = buf.data() + static_cast<size_t>(norms_offset);
    for (size_t i = 0; i < items.size(); ++i) {
        write_f32(norm_ptr + i * sizeof(float), items[i].inv_norm);
    }

    // 3. Write metadata directory and JSON blob
    uint8_t* dir_ptr = buf.data() + static_cast<size_t>(meta_dir_offset);
    uint8_t* blob_ptr = buf.data() + static_cast<size_t>(meta_blob_offset);
    uint64_t cur_blob_off = 0;
    for (size_t i = 0; i < items.size(); ++i) {
        uint8_t* rec = dir_ptr + i * kMetaEntrySize;
        write_f64(rec, items[i].hash);
        write_le64(rec + 8, cur_blob_off);
        write_le32(rec + 16, static_cast<uint32_t>(items[i].metadata_json.size()));
        write_le32(rec + 20, 0u);
        if (!items[i].metadata_json.empty()) {
            std::memcpy(
                blob_ptr + static_cast<size_t>(cur_blob_off),
                items[i].metadata_json.data(),
                items[i].metadata_json.size());
            cur_blob_off += items[i].metadata_json.size();
        }
    }

    // 4. Write 64-byte header + payload CRC32 + header CRC32
    const uint32_t payload_crc = compute_crc(0, buf.data() + kHeaderSize, buf.size() - kHeaderSize);
    std::memcpy(buf.data(), kMagic, 4);
    write_le32(buf.data() + 4, kFormatVersion);
    write_le32(buf.data() + 8, 0u);
    write_le32(buf.data() + 12, effective_dim);
    write_le64(buf.data() + 16, n);
    write_le64(buf.data() + 24, norms_offset);
    write_le64(buf.data() + 32, meta_dir_offset);
    write_le64(buf.data() + 40, meta_blob_offset);
    write_le64(buf.data() + 48, meta_blob_size);
    write_le32(buf.data() + 56, payload_crc);
    const uint32_t header_crc = compute_crc(0, buf.data(), 60);
    write_le32(buf.data() + 60, header_crc);

    // 5. Durable atomic temp-file write + sync + rename
    std::string err_msg;
    if (!platform::write_file_atomic_utf8(index_path, buf, false, &err_msg)) {
        throw VectorError(
            VectorErrorCode::kIoError,
            err_msg.empty() ? ("Failed to commit LVEC file: " + index_path) : err_msg);
    }

    return IndexInfo{kFormatVersion, 0u, effective_dim, n, total_size};
}

// ---------------------------------------------------------------------------
// Cross-architecture SIMD dot product kernels
// ---------------------------------------------------------------------------
#if (defined(__aarch64__) || defined(_M_ARM64)) && !defined(_M_ARM64EC)
float dot_product_neon(const float* a, const float* b, size_t dim) noexcept {
    float32x4_t acc0 = vdupq_n_f32(0.0f);
    float32x4_t acc1 = vdupq_n_f32(0.0f);
    float32x4_t acc2 = vdupq_n_f32(0.0f);
    float32x4_t acc3 = vdupq_n_f32(0.0f);
    size_t i = 0;
    for (; i + 16 <= dim; i += 16) {
        acc0 = vfmaq_f32(acc0, vld1q_f32(a + i), vld1q_f32(b + i));
        acc1 = vfmaq_f32(acc1, vld1q_f32(a + i + 4), vld1q_f32(b + i + 4));
        acc2 = vfmaq_f32(acc2, vld1q_f32(a + i + 8), vld1q_f32(b + i + 8));
        acc3 = vfmaq_f32(acc3, vld1q_f32(a + i + 12), vld1q_f32(b + i + 12));
    }
    acc0 = vaddq_f32(vaddq_f32(acc0, acc1), vaddq_f32(acc2, acc3));
    for (; i + 4 <= dim; i += 4) {
        acc0 = vfmaq_f32(acc0, vld1q_f32(a + i), vld1q_f32(b + i));
    }
    float sum = vaddvq_f32(acc0);
    for (; i < dim; ++i) {
        sum += a[i] * b[i];
    }
    return sum;
}
#elif (defined(__x86_64__) || defined(_M_X64)) && !defined(_M_ARM64EC)
float dot_product_sse2(const float* a, const float* b, size_t dim) noexcept {
    __m128 acc0 = _mm_setzero_ps();
    __m128 acc1 = _mm_setzero_ps();
    __m128 acc2 = _mm_setzero_ps();
    __m128 acc3 = _mm_setzero_ps();
    size_t i = 0;
    for (; i + 16 <= dim; i += 16) {
        acc0 = _mm_add_ps(acc0, _mm_mul_ps(_mm_loadu_ps(a + i), _mm_loadu_ps(b + i)));
        acc1 = _mm_add_ps(acc1, _mm_mul_ps(_mm_loadu_ps(a + i + 4), _mm_loadu_ps(b + i + 4)));
        acc2 = _mm_add_ps(acc2, _mm_mul_ps(_mm_loadu_ps(a + i + 8), _mm_loadu_ps(b + i + 8)));
        acc3 = _mm_add_ps(acc3, _mm_mul_ps(_mm_loadu_ps(a + i + 12), _mm_loadu_ps(b + i + 12)));
    }
    acc0 = _mm_add_ps(_mm_add_ps(acc0, acc1), _mm_add_ps(acc2, acc3));
    for (; i + 4 <= dim; i += 4) {
        acc0 = _mm_add_ps(acc0, _mm_mul_ps(_mm_loadu_ps(a + i), _mm_loadu_ps(b + i)));
    }
    alignas(16) float lanes[4];
    _mm_store_ps(lanes, acc0);
    float sum = (lanes[0] + lanes[1]) + (lanes[2] + lanes[3]);
    for (; i < dim; ++i) {
        sum += a[i] * b[i];
    }
    return sum;
}

#if defined(__clang__) || defined(__GNUC__)
__attribute__((target("avx2,fma")))
#endif
float dot_product_avx2_fma(const float* a, const float* b, size_t dim) noexcept {
    __m256 acc0 = _mm256_setzero_ps();
    __m256 acc1 = _mm256_setzero_ps();
    size_t i = 0;
    for (; i + 16 <= dim; i += 16) {
        acc0 = _mm256_fmadd_ps(_mm256_loadu_ps(a + i), _mm256_loadu_ps(b + i), acc0);
        acc1 = _mm256_fmadd_ps(_mm256_loadu_ps(a + i + 8), _mm256_loadu_ps(b + i + 8), acc1);
    }
    acc0 = _mm256_add_ps(acc0, acc1);
    for (; i + 8 <= dim; i += 8) {
        acc0 = _mm256_fmadd_ps(_mm256_loadu_ps(a + i), _mm256_loadu_ps(b + i), acc0);
    }
    __m128 low = _mm256_castps256_ps128(acc0);
    __m128 high = _mm256_extractf128_ps(acc0, 1);
    __m128 sum128 = _mm_add_ps(low, high);
    alignas(16) float lanes[4];
    _mm_store_ps(lanes, sum128);
    float sum = (lanes[0] + lanes[1]) + (lanes[2] + lanes[3]);
    for (; i < dim; ++i) {
        sum += a[i] * b[i];
    }
    return sum;
}

bool cpu_supports_avx2_fma() noexcept {
#if defined(_MSC_VER)
    int info[4]{};
    __cpuid(info, 0);
    if (info[0] < 7) return false;
    __cpuid(info, 1);
    const bool has_osxsave = (info[2] & (1 << 27)) != 0;
    const bool has_avx = (info[2] & (1 << 28)) != 0;
    const bool has_fma = (info[2] & (1 << 12)) != 0;
    if (!has_osxsave || !has_avx || !has_fma) return false;
    const unsigned long long xcr0 = _xgetbv(0);
    if ((xcr0 & 0x6ull) != 0x6ull) return false;
    __cpuidex(info, 7, 0);
    return (info[1] & (1 << 5)) != 0;
#else
    unsigned int eax = 0, ebx = 0, ecx = 0, edx = 0;
    if (!__get_cpuid(0, &eax, &ebx, &ecx, &edx) || eax < 7) return false;
    if (!__get_cpuid(1, &eax, &ebx, &ecx, &edx)) return false;
    const bool has_osxsave = (ecx & (1u << 27)) != 0;
    const bool has_avx = (ecx & (1u << 28)) != 0;
    const bool has_fma = (ecx & (1u << 12)) != 0;
    if (!has_osxsave || !has_avx || !has_fma) return false;
    uint32_t xcr0_lo = 0, xcr0_hi = 0;
    __asm__ __volatile__("xgetbv" : "=a"(xcr0_lo), "=d"(xcr0_hi) : "c"(0));
    if ((xcr0_lo & 0x6u) != 0x6u) return false;
    if (!__get_cpuid_count(7, 0, &eax, &ebx, &ecx, &edx)) return false;
    return (ebx & (1u << 5)) != 0;
#endif
}

bool cached_avx2_fma() noexcept {
    static const bool kSupported = cpu_supports_avx2_fma();
    return kSupported;
}
#endif

}  // namespace

float dot_product_f32_scalar(const float* a, const float* b, size_t dim) noexcept {
    double s0 = 0.0, s1 = 0.0, s2 = 0.0, s3 = 0.0;
    size_t i = 0;
    for (; i + 4 <= dim; i += 4) {
        s0 += static_cast<double>(a[i]) * static_cast<double>(b[i]);
        s1 += static_cast<double>(a[i + 1]) * static_cast<double>(b[i + 1]);
        s2 += static_cast<double>(a[i + 2]) * static_cast<double>(b[i + 2]);
        s3 += static_cast<double>(a[i + 3]) * static_cast<double>(b[i + 3]);
    }
    double sum = (s0 + s1) + (s2 + s3);
    for (; i < dim; ++i) {
        sum += static_cast<double>(a[i]) * static_cast<double>(b[i]);
    }
    return static_cast<float>(sum);
}

float dot_product_f32(const float* a, const float* b, size_t dim) noexcept {
#if (defined(__aarch64__) || defined(_M_ARM64)) && !defined(_M_ARM64EC)
    return dot_product_neon(a, b, dim);
#elif (defined(__x86_64__) || defined(_M_X64)) && !defined(_M_ARM64EC)
    if (cached_avx2_fma()) {
        return dot_product_avx2_fma(a, b, dim);
    }
    return dot_product_sse2(a, b, dim);
#else
    return dot_product_f32_scalar(a, b, dim);
#endif
}

const char* active_simd_backend() noexcept {
#if (defined(__aarch64__) || defined(_M_ARM64)) && !defined(_M_ARM64EC)
    return "neon";
#elif (defined(__x86_64__) || defined(_M_X64)) && !defined(_M_ARM64EC)
    return cached_avx2_fma() ? "avx2-fma" : "sse2";
#else
    return "scalar";
#endif
}

void create_empty_index(const std::string& index_path) {
    std::vector<StoredItem> empty;
    (void)write_lvec_atomic(index_path, 0u, empty);
}

IndexInfo inspect_index(const std::string& index_path) {
    int64_t sz = 0;
    ScopedFile fh = open_index_for_read(index_path, &sz);
    if (sz < static_cast<int64_t>(kHeaderSize)) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC index truncated: " + index_path);
    }
    uint8_t hdr[kHeaderSize];
    if (std::fread(hdr, 1, kHeaderSize, fh.fp) != kHeaderSize || std::ferror(fh.fp) != 0) {
        throw VectorError(VectorErrorCode::kIoError, "Failed to read LVEC header: " + index_path);
    }
    const ParsedHeader h = parse_and_validate_header(hdr, static_cast<uint64_t>(sz), index_path);
    return IndexInfo{h.version, h.flags, h.dimension, h.count, h.file_size};
}

std::vector<double> list_hashes(const std::string& index_path) {
    int64_t sz = 0;
    ScopedFile fh = open_index_for_read(index_path, &sz);
    if (sz < static_cast<int64_t>(kHeaderSize)) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC index truncated: " + index_path);
    }

    uint8_t hdr[kHeaderSize];
    if (std::fread(hdr, 1, kHeaderSize, fh.fp) != kHeaderSize || std::ferror(fh.fp) != 0) {
        throw VectorError(VectorErrorCode::kIoError, "Failed to read LVEC header: " + index_path);
    }
    const ParsedHeader h = parse_and_validate_header(hdr, static_cast<uint64_t>(sz), index_path);

    // Stream payload CRC32 verification without allocating the vector matrix or metadata blob.
    std::array<uint8_t, kStreamCrcChunkBytes> chunk{};
    uint64_t remaining = static_cast<uint64_t>(sz) - kHeaderSize;
    uint32_t actual_pcrc = 0;
    while (remaining > 0) {
        const size_t step = static_cast<size_t>(std::min<uint64_t>(remaining, chunk.size()));
        if (std::fread(chunk.data(), 1, step, fh.fp) != step || std::ferror(fh.fp) != 0) {
            throw VectorError(VectorErrorCode::kIoError, "Failed reading LVEC payload: " + index_path);
        }
        actual_pcrc = compute_crc(actual_pcrc, chunk.data(), step);
        remaining -= step;
    }
    if (actual_pcrc != h.payload_crc) {
        throw VectorError(VectorErrorCode::kCorruptIndex, "LVEC payload CRC32 mismatch: " + index_path);
    }

    if (h.count == 0) {
        return {};
    }
    if (h.count > std::numeric_limits<size_t>::max() / kMetaEntrySize) {
        throw VectorError(VectorErrorCode::kIoError, "LVEC metadata directory exceeds addressable memory: " + index_path);
    }

    const size_t n = static_cast<size_t>(h.count);
    const size_t dir_bytes = n * kMetaEntrySize;
    if (!platform::fseek64_utf8(fh.fp, h.meta_dir_offset)) {
        throw VectorError(VectorErrorCode::kIoError, "Failed seeking to LVEC metadata directory: " + index_path);
    }
    std::vector<uint8_t> meta_dir(dir_bytes);
    if (std::fread(meta_dir.data(), 1, dir_bytes, fh.fp) != dir_bytes || std::ferror(fh.fp) != 0) {
        throw VectorError(VectorErrorCode::kIoError, "Failed reading LVEC metadata directory: " + index_path);
    }
    validate_meta_dir_entries(meta_dir.data(), n, h.meta_blob_size, index_path);

    std::vector<double> hashes;
    hashes.reserve(n);
    for (size_t i = 0; i < n; ++i) {
        hashes.push_back(read_f64(meta_dir.data() + i * kMetaEntrySize));
    }
    return hashes;
}

IndexInfo upsert_batch(
    const std::string& index_path,
    std::span<const VectorUpsertItem> items) {
    uint32_t dim = 0;
    std::vector<StoredItem> merged;

    try {
        const LoadedIndex existing = load_full_index(index_path);
        dim = existing.header.dimension;
        const size_t n = static_cast<size_t>(existing.header.count);
        merged.reserve(n + items.size());

        const float* mat = existing.matrix.data();
        const float* norms = existing.norms.data();
        const uint8_t* dir = existing.meta_dir.data();
        const char* blob = reinterpret_cast<const char*>(existing.meta_blob.data());

        for (size_t i = 0; i < n; ++i) {
            const uint8_t* rec = dir + i * kMetaEntrySize;
            StoredItem si;
            si.hash = read_f64(rec);
            si.inv_norm = norms[i];
            si.vector.assign(mat + i * dim, mat + (i + 1) * dim);
            const uint64_t off = read_le64(rec + 8);
            const uint32_t len = read_le32(rec + 16);
            si.metadata_json.assign(blob + static_cast<size_t>(off), len);
            merged.push_back(std::move(si));
        }
    } catch (const VectorError& ex) {
        if (ex.code() != VectorErrorCode::kNotFound) {
            throw;
        }
    }

    // Append all incoming items without deduplicating by hash: multi-chunk
    // documents and chat messages intentionally share one message-level hash
    // across all of their chunks.
    for (const auto& incoming : items) {
        if (!std::isfinite(incoming.hash)) {
            throw VectorError(VectorErrorCode::kInvalidArg, "Vector item hash must be a finite number");
        }
        if (incoming.vector.empty()) {
            throw VectorError(VectorErrorCode::kInvalidArg, "Cannot upsert empty vector into LVEC index");
        }
        if (incoming.vector.size() > std::numeric_limits<uint32_t>::max()) {
            throw VectorError(VectorErrorCode::kInvalidArg, "Vector dimension exceeds uint32 range");
        }
        const uint32_t in_dim = static_cast<uint32_t>(incoming.vector.size());
        if (dim == 0) {
            dim = in_dim;
        } else if (in_dim != dim) {
            throw VectorError(
                VectorErrorCode::kDimensionMismatch,
                "Vector dimension mismatch: index expects " + std::to_string(dim)
                    + ", got " + std::to_string(in_dim));
        }

        StoredItem si;
        si.hash = (incoming.hash == 0.0) ? 0.0 : incoming.hash;
        si.vector.resize(incoming.vector.size());
        for (size_t d = 0; d < incoming.vector.size(); ++d) {
            const float v = incoming.vector[d];
            if (!std::isfinite(v)) {
                throw VectorError(VectorErrorCode::kInvalidArg, "Vector contains non-finite float value");
            }
            si.vector[d] = v;
        }
        si.inv_norm = compute_inv_norm_f32(si.vector.data(), si.vector.size());
        si.metadata_json = incoming.metadata_json;
        merged.push_back(std::move(si));
    }

    return write_lvec_atomic(index_path, dim, merged);
}

DeleteResult delete_by_hashes(
    const std::string& index_path,
    std::span<const double> hashes) {
    for (double h : hashes) {
        if (!std::isfinite(h)) {
            throw VectorError(VectorErrorCode::kInvalidArg, "Delete hash must be a finite number");
        }
    }

    const LoadedIndex existing = load_full_index(index_path);
    if (hashes.empty()) {
        return DeleteResult{0, existing.header.count};
    }

    auto hash_key = [](double v) noexcept -> uint64_t {
        if (v == 0.0) v = 0.0;
        uint64_t bits = 0;
        std::memcpy(&bits, &v, sizeof(double));
        return bits;
    };

    std::unordered_set<uint64_t> drop_set;
    drop_set.reserve(hashes.size() * 2);
    for (double h : hashes) {
        drop_set.insert(hash_key(h));
    }

    const size_t n = static_cast<size_t>(existing.header.count);
    const uint32_t dim = existing.header.dimension;

    const float* mat = existing.matrix.data();
    const float* norms = existing.norms.data();
    const uint8_t* dir = existing.meta_dir.data();
    const char* blob = reinterpret_cast<const char*>(existing.meta_blob.data());

    std::vector<StoredItem> kept;
    kept.reserve(n);
    size_t deleted = 0;
    for (size_t i = 0; i < n; ++i) {
        const uint8_t* rec = dir + i * kMetaEntrySize;
        const double hval = read_f64(rec);
        if (drop_set.find(hash_key(hval)) != drop_set.end()) {
            deleted += 1;
            continue;
        }
        StoredItem si;
        si.hash = hval;
        si.inv_norm = norms[i];
        si.vector.assign(mat + i * dim, mat + (i + 1) * dim);
        const uint64_t off = read_le64(rec + 8);
        const uint32_t len = read_le32(rec + 16);
        si.metadata_json.assign(blob + static_cast<size_t>(off), len);
        kept.push_back(std::move(si));
    }

    if (deleted == 0) {
        return DeleteResult{0, existing.header.count};
    }

    const IndexInfo updated = write_lvec_atomic(index_path, dim, kept);
    return DeleteResult{deleted, updated.count};
}

namespace {

void scan_single_loaded_index(
    const LoadedIndex& idx,
    size_t collection_index,
    const float* q_norm,
    size_t q_dim,
    bool q_is_zero,
    const QueryOptions& options,
    std::vector<QueryHit>& out_hits) {
    if (idx.header.count == 0 || options.top_k == 0) {
        return;
    }
    if (idx.header.dimension != q_dim) {
        throw VectorError(
            VectorErrorCode::kDimensionMismatch,
            "Query vector dimension mismatch: index expects " + std::to_string(idx.header.dimension)
                + ", query has " + std::to_string(q_dim));
    }
    if (q_is_zero) {
        return;
    }

    const size_t n = static_cast<size_t>(idx.header.count);
    const float* mat = idx.matrix.data();
    const float* norms = idx.norms.data();
    const uint8_t* dir = idx.meta_dir.data();
    const char* blob = reinterpret_cast<const char*>(idx.meta_blob.data());

    struct ScoredRow {
        size_t row = 0;
        double score = 0.0;
    };
    std::vector<ScoredRow> scored;
    scored.reserve(n);

    for (size_t i = 0; i < n; ++i) {
        if (!(norms[i] > 0.0f) || !std::isfinite(norms[i])) {
            continue;
        }
        const float* row = mat + i * q_dim;
        const float dot = dot_product_f32(q_norm, row, q_dim);
        double score = static_cast<double>(dot) * static_cast<double>(norms[i]);
        if (!std::isfinite(score)) {
            double ddot = 0.0;
            for (size_t d = 0; d < q_dim; ++d) {
                ddot += static_cast<double>(q_norm[d]) * static_cast<double>(row[d]);
            }
            score = ddot * static_cast<double>(norms[i]);
            if (!std::isfinite(score)) {
                continue;
            }
        }
        if (score >= options.threshold) {
            scored.push_back(ScoredRow{i, score});
        }
    }

    if (scored.empty()) return;

    const size_t keep = std::min(scored.size(), options.top_k);
    if (keep < scored.size()) {
        std::nth_element(
            scored.begin(),
            scored.begin() + static_cast<std::ptrdiff_t>(keep),
            scored.end(),
            [](const ScoredRow& a, const ScoredRow& b) {
                if (a.score != b.score) return a.score > b.score;
                return a.row < b.row;
            });
        scored.resize(keep);
    }
    std::sort(scored.begin(), scored.end(), [](const ScoredRow& a, const ScoredRow& b) {
        if (a.score != b.score) return a.score > b.score;
        return a.row < b.row;
    });

    for (const auto& sr : scored) {
        const uint8_t* rec = dir + sr.row * kMetaEntrySize;
        const uint64_t off = read_le64(rec + 8);
        const uint32_t len = read_le32(rec + 16);
        QueryHit hit;
        hit.collection_index = collection_index;
        hit.row_index = sr.row;
        hit.score = sr.score;
        hit.hash = read_f64(rec);
        hit.metadata_json.assign(blob + static_cast<size_t>(off), len);
        if (options.include_vectors) {
            hit.vector.assign(mat + sr.row * q_dim, mat + (sr.row + 1) * q_dim);
        }
        out_hits.push_back(std::move(hit));
    }
}

void prepare_normalized_query(
    std::span<const float> query_vector,
    std::vector<float>* out_norm,
    bool* out_is_zero) {
    if (query_vector.empty()) {
        throw VectorError(VectorErrorCode::kInvalidArg, "Query vector cannot be empty");
    }
    out_norm->resize(query_vector.size());
    for (size_t i = 0; i < query_vector.size(); ++i) {
        const float v = query_vector[i];
        if (!std::isfinite(v)) {
            throw VectorError(VectorErrorCode::kInvalidArg, "Query vector contains non-finite float value");
        }
        (*out_norm)[i] = v;
    }
    const float inv = compute_inv_norm_f32(out_norm->data(), out_norm->size());
    if (inv == 0.0f) {
        *out_is_zero = true;
        std::fill(out_norm->begin(), out_norm->end(), 0.0f);
    } else {
        *out_is_zero = false;
        for (size_t i = 0; i < out_norm->size(); ++i) {
            const float scaled = (*out_norm)[i] * inv;
            (*out_norm)[i] = std::isfinite(scaled) ? scaled : 0.0f;
        }
    }
}

}  // namespace

std::vector<QueryHit> query_index(
    const std::string& index_path,
    std::span<const float> query_vector,
    const QueryOptions& options) {
    std::vector<float> q_norm;
    bool q_is_zero = false;
    prepare_normalized_query(query_vector, &q_norm, &q_is_zero);

    const LoadedIndex idx = load_full_index(index_path);
    std::vector<QueryHit> hits;
    scan_single_loaded_index(idx, 0, q_norm.data(), q_norm.size(), q_is_zero, options, hits);
    return hits;
}

std::vector<QueryHit> query_multi_indexes(
    std::span<const std::string> index_paths,
    std::span<const float> query_vector,
    const QueryOptions& options) {
    std::vector<float> q_norm;
    bool q_is_zero = false;
    prepare_normalized_query(query_vector, &q_norm, &q_is_zero);

    if (index_paths.empty() || options.top_k == 0) {
        return {};
    }

    std::vector<QueryHit> merged;
    for (size_t c = 0; c < index_paths.size(); ++c) {
        try {
            const LoadedIndex idx = load_full_index(index_paths[c]);
            scan_single_loaded_index(idx, c, q_norm.data(), q_norm.size(), q_is_zero, options, merged);
        } catch (const VectorError& ex) {
            if (ex.code() == VectorErrorCode::kNotFound) {
                continue;
            }
            throw;
        }
    }

    auto cmp_multi = [](const QueryHit& a, const QueryHit& b) {
        if (a.score != b.score) return a.score > b.score;
        if (a.collection_index != b.collection_index) return a.collection_index < b.collection_index;
        return a.row_index < b.row_index;
    };
    if (merged.size() > options.top_k) {
        std::nth_element(
            merged.begin(),
            merged.begin() + static_cast<std::ptrdiff_t>(options.top_k),
            merged.end(),
            cmp_multi);
        merged.resize(options.top_k);
    }
    std::sort(merged.begin(), merged.end(), cmp_multi);
    return merged;
}

}  // namespace luker::native::vector

namespace luker::native {

bool vector_engine_available() noexcept {
    return true;
}

}  // namespace luker::native

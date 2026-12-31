#pragma once

#include <cstddef>
#include <cstdint>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace luker::native::vector {

enum class VectorErrorCode {
    kInvalidArg,
    kNotFound,
    kCorruptIndex,
    kDimensionMismatch,
    kIoError,
};

class VectorError : public std::runtime_error {
public:
    VectorError(VectorErrorCode code, const std::string& msg)
        : std::runtime_error(msg), code_(code) {}

    VectorErrorCode code() const noexcept { return code_; }
    const char* code_name() const noexcept;

private:
    VectorErrorCode code_;
};

struct IndexInfo {
    uint32_t version = 1;
    uint32_t flags = 0;
    uint32_t dimension = 0;
    uint64_t count = 0;
    uint64_t file_size = 0;
};

struct VectorUpsertItem {
    double hash = 0.0;
    std::vector<float> vector;
    std::string metadata_json;
};

struct QueryOptions {
    size_t top_k = 10;
    double threshold = 0.0;
    bool include_vectors = false;
};

struct QueryHit {
    size_t collection_index = 0;
    size_t row_index = 0;
    double score = 0.0;
    double hash = 0.0;
    std::string metadata_json;
    std::vector<float> vector;
};

// Runtime-dispatched SIMD dot product (NEON / AVX2+FMA / SSE2 / scalar)
float dot_product_f32(const float* a, const float* b, size_t dim) noexcept;
float dot_product_f32_scalar(const float* a, const float* b, size_t dim) noexcept;
const char* active_simd_backend() noexcept;

void create_empty_index(const std::string& index_path);
IndexInfo inspect_index(const std::string& index_path);
std::vector<double> list_hashes(const std::string& index_path);

IndexInfo upsert_batch(
    const std::string& index_path,
    std::span<const VectorUpsertItem> items);

struct DeleteResult {
    size_t deleted = 0;
    uint64_t remaining = 0;
};

DeleteResult delete_by_hashes(
    const std::string& index_path,
    std::span<const double> hashes);

std::vector<QueryHit> query_index(
    const std::string& index_path,
    std::span<const float> query_vector,
    const QueryOptions& options = {});

std::vector<QueryHit> query_multi_indexes(
    std::span<const std::string> index_paths,
    std::span<const float> query_vector,
    const QueryOptions& options = {});

}  // namespace luker::native::vector

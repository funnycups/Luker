#include "luker_native/core_metadata.hpp"
#include "luker_native/platform_fs.hpp"
#include "test_harness.hpp"
#include "vector_engine.hpp"

#include <cmath>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <limits>
#include <string>
#include <vector>

namespace {

using namespace luker::native::vector;
namespace fs = std::filesystem;

struct TempDirGuard {
    fs::path dir;
    explicit TempDirGuard(const std::string& prefix) {
        dir = fs::temp_directory_path() / (prefix + "-" + std::to_string(luker::native::platform::current_process_id()));
        std::error_code ec;
        fs::remove_all(dir, ec);
        fs::create_directories(dir);
    }
    ~TempDirGuard() {
        std::error_code ec;
        fs::remove_all(dir, ec);
    }
};

}  // namespace

LUKER_TEST(vector_simd_dot_matches_scalar_across_dimensions) {
    LUKER_EXPECT_TRUE(luker::native::vector_engine_available());
    const std::vector<size_t> dims = {1, 2, 3, 4, 7, 8, 15, 16, 17, 31, 32, 33, 128, 384, 768, 1536, 3072};
    for (size_t d : dims) {
        std::vector<float> a(d);
        std::vector<float> b(d);
        for (size_t i = 0; i < d; ++i) {
            a[i] = std::sin(static_cast<float>(i + 1) * 0.13f);
            b[i] = std::cos(static_cast<float>(i + 1) * 0.27f);
        }
        const float simd = dot_product_f32(a.data(), b.data(), d);
        const float scalar = dot_product_f32_scalar(a.data(), b.data(), d);
        LUKER_EXPECT_TRUE(std::fabs(simd - scalar) < 1e-3f);
    }
}

LUKER_TEST(vector_lvec_crud_query_multi_zero_norm_and_corruption_detection) {
    TempDirGuard tmp("luker-vector-test");
    const std::string p1 = luker::native::platform::fs_path_to_utf8(tmp.dir / "col1" / "index.lvec");
    const std::string p2 = luker::native::platform::fs_path_to_utf8(tmp.dir / "col2" / "index.lvec");

    create_empty_index(p1);
    const auto empty_info = inspect_index(p1);
    LUKER_EXPECT_EQ(empty_info.count, static_cast<uint64_t>(0));
    LUKER_EXPECT_EQ(empty_info.dimension, static_cast<uint32_t>(0));
    LUKER_EXPECT_EQ(list_hashes(p1).size(), static_cast<size_t>(0));

    std::vector<VectorUpsertItem> batch1 = {
        {101.0, {1.0f, 0.0f, 0.0f, 0.0f}, R"({"hash":101,"text":"east"})"},
        {102.0, {0.0f, 1.0f, 0.0f, 0.0f}, R"({"hash":102,"text":"north"})"},
        {103.0, {0.0f, 0.0f, 0.0f, 0.0f}, R"({"hash":103,"text":"zero"})"},
        {104.0, {-1.0f, 0.0f, 0.0f, 0.0f}, R"({"hash":104,"text":"west"})"},
    };
    const auto info1 = upsert_batch(p1, batch1);
    LUKER_EXPECT_EQ(info1.count, static_cast<uint64_t>(4));
    LUKER_EXPECT_EQ(info1.dimension, static_cast<uint32_t>(4));

    // Appending duplicate hash 102 preserves multi-chunk entries sharing one message-level hash.
    std::vector<VectorUpsertItem> batch_chunk2 = {
        {102.0, {0.9f, 0.1f, 0.0f, 0.0f}, R"({"hash":102,"text":"mostly-east-chunk-2","index":1})"},
    };
    const auto info1b = upsert_batch(p1, batch_chunk2);
    LUKER_EXPECT_EQ(info1b.count, static_cast<uint64_t>(5));

    const auto hashes = list_hashes(p1);
    LUKER_EXPECT_EQ(hashes.size(), static_cast<size_t>(5));
    LUKER_EXPECT_EQ(hashes[0], 101.0);
    LUKER_EXPECT_EQ(hashes[1], 102.0);
    LUKER_EXPECT_EQ(hashes[2], 103.0);
    LUKER_EXPECT_EQ(hashes[3], 104.0);
    LUKER_EXPECT_EQ(hashes[4], 102.0);

    // Zero-norm stored vectors are excluded from cosine matches even with threshold = -1.0,
    // and zero-norm query vectors yield zero matches.
    const std::vector<float> q = {1.0f, 0.0f, 0.0f, 0.0f};
    QueryOptions all_opts;
    all_opts.top_k = 10;
    all_opts.threshold = -1.0;
    const auto all_hits = query_index(p1, q, all_opts);
    LUKER_EXPECT_EQ(all_hits.size(), static_cast<size_t>(4));
    for (const auto& h : all_hits) {
        LUKER_EXPECT_NE(h.hash, 103.0);
    }
    LUKER_EXPECT_EQ(all_hits.back().hash, 104.0);
    LUKER_EXPECT_TRUE(std::fabs(all_hits.back().score + 1.0) < 1e-5);

    const std::vector<float> zero_q = {0.0f, 0.0f, 0.0f, 0.0f};
    LUKER_EXPECT_EQ(query_index(p1, zero_q, all_opts).size(), static_cast<size_t>(0));

    // Non-finite hashes and non-finite vector elements reject with kInvalidArg.
    const float nan_f = std::numeric_limits<float>::quiet_NaN();
    const double nan_d = std::numeric_limits<double>::quiet_NaN();
    bool nan_vec_threw = false;
    try {
        std::vector<VectorUpsertItem> bad = {{105.0, {1.0f, nan_f, 0.0f, 0.0f}, "{}"}};
        (void)upsert_batch(p1, bad);
    } catch (const VectorError& ex) {
        nan_vec_threw = ex.code() == VectorErrorCode::kInvalidArg;
    }
    LUKER_EXPECT_TRUE(nan_vec_threw);

    bool nan_hash_threw = false;
    try {
        std::vector<VectorUpsertItem> bad = {{nan_d, {1.0f, 0.0f, 0.0f, 0.0f}, "{}"}};
        (void)upsert_batch(p1, bad);
    } catch (const VectorError& ex) {
        nan_hash_threw = ex.code() == VectorErrorCode::kInvalidArg;
    }
    LUKER_EXPECT_TRUE(nan_hash_threw);

    bool nan_query_threw = false;
    try {
        const std::vector<float> bad_q = {nan_f, 0.0f, 0.0f, 0.0f};
        (void)query_index(p1, bad_q, all_opts);
    } catch (const VectorError& ex) {
        nan_query_threw = ex.code() == VectorErrorCode::kInvalidArg;
    }
    LUKER_EXPECT_TRUE(nan_query_threw);

    // Query col1 with include_vectors=true
    QueryOptions qopts;
    qopts.top_k = 2;
    qopts.threshold = 0.5;
    qopts.include_vectors = true;
    const auto hits = query_index(p1, q, qopts);
    LUKER_EXPECT_EQ(hits.size(), static_cast<size_t>(2));
    LUKER_EXPECT_EQ(hits[0].hash, 101.0);
    LUKER_EXPECT_TRUE(std::fabs(hits[0].score - 1.0) < 1e-5);
    LUKER_EXPECT_EQ(hits[1].hash, 102.0);
    LUKER_EXPECT_EQ(hits[1].vector.size(), static_cast<size_t>(4));

    // Multi-collection query merges Top-K across p1 & p2 (and skips missing path via kNotFound)
    std::vector<VectorUpsertItem> batch2 = {
        {201.0, {0.99f, 0.01f, 0.0f, 0.0f}, R"({"hash":201,"text":"near-east"})"},
    };
    (void)upsert_batch(p2, batch2);
    const std::vector<std::string> multi_paths = {
        p1,
        luker::native::platform::fs_path_to_utf8(tmp.dir / "missing" / "index.lvec"),
        p2,
    };
    QueryOptions mopts;
    mopts.top_k = 2;
    mopts.threshold = 0.5;
    const auto mhits = query_multi_indexes(multi_paths, q, mopts);
    LUKER_EXPECT_EQ(mhits.size(), static_cast<size_t>(2));
    LUKER_EXPECT_EQ(mhits[0].collection_index, static_cast<size_t>(0));
    LUKER_EXPECT_EQ(mhits[0].hash, 101.0);
    LUKER_EXPECT_EQ(mhits[1].collection_index, static_cast<size_t>(2));
    LUKER_EXPECT_EQ(mhits[1].hash, 201.0);

    // Delete by hash removes ALL chunks matching a given hash.
    const std::vector<double> to_del = {102.0, 999.0};
    const auto del_res = delete_by_hashes(p1, to_del);
    LUKER_EXPECT_EQ(del_res.deleted, static_cast<size_t>(2));
    LUKER_EXPECT_EQ(del_res.remaining, static_cast<uint64_t>(3));

    // Dimension mismatch fails loudly
    bool dim_threw = false;
    try {
        std::vector<VectorUpsertItem> bad = {{106.0, {1.0f, 2.0f}, "{}"}};
        (void)upsert_batch(p1, bad);
    } catch (const VectorError& ex) {
        dim_threw = ex.code() == VectorErrorCode::kDimensionMismatch;
    }
    LUKER_EXPECT_TRUE(dim_threw);

    // Flip a byte in payload -> CRC32 corruption must be caught loudly by query, streaming list_hashes, and empty delete.
    {
        std::fstream fs_io(luker::native::platform::utf8_to_fs_path(p1), std::ios::in | std::ios::out | std::ios::binary);
        fs_io.seekg(64);
        char b = 0;
        fs_io.read(&b, 1);
        b ^= 0x5A;
        fs_io.seekp(64);
        fs_io.write(&b, 1);
    }
    bool corrupt_threw = false;
    try {
        (void)query_index(p1, q, qopts);
    } catch (const VectorError& ex) {
        corrupt_threw = ex.code() == VectorErrorCode::kCorruptIndex;
    }
    LUKER_EXPECT_TRUE(corrupt_threw);

    bool list_corrupt_threw = false;
    try {
        (void)list_hashes(p1);
    } catch (const VectorError& ex) {
        list_corrupt_threw = ex.code() == VectorErrorCode::kCorruptIndex;
    }
    LUKER_EXPECT_TRUE(list_corrupt_threw);

    bool empty_del_corrupt_threw = false;
    try {
        const std::vector<double> empty_hashes;
        (void)delete_by_hashes(p1, empty_hashes);
    } catch (const VectorError& ex) {
        empty_del_corrupt_threw = ex.code() == VectorErrorCode::kCorruptIndex;
    }
    LUKER_EXPECT_TRUE(empty_del_corrupt_threw);
}

int main() {
    return luker::test::run_all();
}

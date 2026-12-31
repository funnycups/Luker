#include "luker_native/core_metadata.hpp"
#include "test_harness.hpp"

#include <cstring>
#include <string>

LUKER_TEST(core_metadata_reports_valid_fields) {
    const auto meta = luker::native::get_core_metadata();
    LUKER_EXPECT_EQ(meta.abi_version, luker::native::kNativeAbiVersion);
    LUKER_EXPECT_TRUE(meta.version != nullptr && std::strlen(meta.version) > 0);
    LUKER_EXPECT_TRUE(meta.platform != nullptr && std::strlen(meta.platform) > 0);
    LUKER_EXPECT_TRUE(meta.arch != nullptr && std::strlen(meta.arch) > 0);
    LUKER_EXPECT_NE(std::string(meta.platform), std::string("unknown"));
    LUKER_EXPECT_NE(std::string(meta.arch), std::string("unknown"));
}

LUKER_TEST(capabilities_match_per_engine_probes) {
    const auto caps = luker::native::get_engine_capabilities();
    LUKER_EXPECT_EQ(caps.sqlite, luker::native::sqlite_engine_available());
    LUKER_EXPECT_EQ(caps.json, luker::native::json_engine_available());
    LUKER_EXPECT_EQ(caps.image, luker::native::image_engine_available());
    LUKER_EXPECT_EQ(caps.tokenizer, luker::native::tokenizer_engine_available());
    LUKER_EXPECT_EQ(caps.git, luker::native::git_engine_available());
    LUKER_EXPECT_EQ(caps.vector, luker::native::vector_engine_available());
    LUKER_EXPECT_TRUE(caps.vector);
}

int main() {
    return luker::test::run_all();
}

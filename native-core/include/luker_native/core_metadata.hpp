#pragma once

#include <cstdint>

namespace luker::native {

inline constexpr int32_t kNativeAbiVersion = 1;
inline constexpr const char* kNativeCoreVersion = "0.1.0";

struct Capabilities {
    bool sqlite = false;
    bool json = false;
    bool image = false;
    bool tokenizer = false;
    bool git = false;
    bool vector = false;
};

struct CoreMetadata {
    const char* version;
    int32_t abi_version;
    const char* platform;
    const char* arch;
};

CoreMetadata get_core_metadata() noexcept;
Capabilities get_engine_capabilities() noexcept;

bool sqlite_engine_available() noexcept;
bool json_engine_available() noexcept;
bool image_engine_available() noexcept;
bool tokenizer_engine_available() noexcept;
bool git_engine_available() noexcept;
bool vector_engine_available() noexcept;

}  // namespace luker::native

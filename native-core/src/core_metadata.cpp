#include "luker_native/core_metadata.hpp"

#if defined(__APPLE__)
#include <TargetConditionals.h>
#endif

namespace luker::native {

namespace {

constexpr const char* detect_platform() noexcept {
#if defined(__ANDROID__)
    return "android";
#elif defined(__APPLE__) && defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE
    return "ios";
#elif defined(__APPLE__)
    return "darwin";
#elif defined(__OHOS__)
    return "harmony";
#elif defined(__linux__)
    return "linux";
#elif defined(_WIN32)
    return "win32";
#else
    return "unknown";
#endif
}

constexpr const char* detect_arch() noexcept {
#if defined(__aarch64__) || defined(_M_ARM64)
    return "arm64";
#elif defined(__x86_64__) || defined(_M_X64)
    return "x64";
#elif defined(__arm__) || defined(_M_ARM)
    return "arm";
#else
    return "unknown";
#endif
}

}  // namespace

CoreMetadata get_core_metadata() noexcept {
    return CoreMetadata{
        kNativeCoreVersion,
        kNativeAbiVersion,
        detect_platform(),
        detect_arch(),
    };
}

Capabilities get_engine_capabilities() noexcept {
    return Capabilities{
        sqlite_engine_available(),
        json_engine_available(),
        image_engine_available(),
        tokenizer_engine_available(),
        git_engine_available(),
        vector_engine_available(),
    };
}

}  // namespace luker::native

#include "luker_native.h"
#include "luker_native/modules.hpp"
#include "luker_native/napi_helpers.hpp"

#include <mutex>

namespace {

napi_value napi_ping(napi_env env, napi_callback_info /* info */) {
    return luker::native::napi::make_string(env, "pong");
}

std::once_flag g_linked_register_once;

// Static storage is required because Node retains a pointer to the napi_module
// descriptor inside its internal linked-module list for the process lifetime.
napi_module g_luker_native_module = {
    NAPI_MODULE_VERSION,
    LUKER_NATIVE_MODULE_FLAG_LINKED,
    __FILE__,
    luker_native_init,
    LUKER_NATIVE_BINDING_NAME,
    nullptr,
    {nullptr, nullptr, nullptr, nullptr},
};

}  // namespace

extern "C" {

LUKER_NATIVE_API const char* luker_native_version(void) {
    return luker::native::get_core_metadata().version;
}

LUKER_NATIVE_API int32_t luker_native_abi_version(void) {
    return luker::native::get_core_metadata().abi_version;
}

LUKER_NATIVE_API napi_value luker_native_init(napi_env env, napi_value exports) {
    using namespace luker::native;
    const CoreMetadata meta = get_core_metadata();

    if (!napi::set_named(env, exports, "version", napi::make_string(env, meta.version))) return nullptr;
    if (!napi::set_named(env, exports, "abiVersion", napi::make_int32(env, meta.abi_version))) return nullptr;
    if (!napi::set_named(env, exports, "platform", napi::make_string(env, meta.platform))) return nullptr;
    if (!napi::set_named(env, exports, "arch", napi::make_string(env, meta.arch))) return nullptr;
    if (!napi::set_named_function(env, exports, "ping", napi_ping)) return nullptr;

    const bool sqlite_ok = register_sqlite_module(env, exports);
    const bool json_ok = register_json_module(env, exports);
    const bool image_ok = register_image_module(env, exports);
    const bool tokenizer_ok = register_tokenizer_module(env, exports);
    const bool git_ok = register_sync_git_module(env, exports);
    const bool vector_ok = register_vector_module(env, exports);

    bool exception_pending = false;
    if (napi_is_exception_pending(env, &exception_pending) == napi_ok && exception_pending) {
        return nullptr;
    }

    napi_value caps = napi::make_object(env);
    if (caps == nullptr) return nullptr;
    if (!napi::set_named(env, caps, "sqlite", napi::make_bool(env, sqlite_ok))) return nullptr;
    if (!napi::set_named(env, caps, "json", napi::make_bool(env, json_ok))) return nullptr;
    if (!napi::set_named(env, caps, "image", napi::make_bool(env, image_ok))) return nullptr;
    if (!napi::set_named(env, caps, "tokenizer", napi::make_bool(env, tokenizer_ok))) return nullptr;
    if (!napi::set_named(env, caps, "git", napi::make_bool(env, git_ok))) return nullptr;
    if (!napi::set_named(env, caps, "vector", napi::make_bool(env, vector_ok))) return nullptr;
    if (!napi::set_named(env, exports, "capabilities", caps)) return nullptr;

    return exports;
}

#if !defined(LUKER_NATIVE_BUILD_ADDON)
LUKER_NATIVE_API void luker_native_register_linked(void) {
    std::call_once(g_linked_register_once, []() {
        napi_module_register(&g_luker_native_module);
    });
}
#endif

}  // extern "C"

#if defined(LUKER_NATIVE_BUILD_ADDON)
NAPI_MODULE_INIT() {
    return luker_native_init(env, exports);
}
#endif

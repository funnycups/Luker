#ifndef LUKER_NATIVE_H_
#define LUKER_NATIVE_H_

#include <stdint.h>

#ifndef NAPI_VERSION
#define NAPI_VERSION 8
#endif

#include "node_api.h"

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32)
#define LUKER_NATIVE_API __declspec(dllexport)
#elif defined(__GNUC__) || defined(__clang__)
#define LUKER_NATIVE_API __attribute__((visibility("default")))
#else
#define LUKER_NATIVE_API
#endif

#define LUKER_NATIVE_ABI_VERSION 1
#define LUKER_NATIVE_BINDING_NAME "luker_native"
#define LUKER_NATIVE_MODULE_FLAG_LINKED 0x02u

/**
 * Pure C ABI entry point compatible with both `node::AddLinkedBinding` (iOS)
 * and `napi_module_register` with `NM_F_LINKED` (Android / HarmonyOS).
 */
LUKER_NATIVE_API napi_value luker_native_init(napi_env env, napi_value exports);

/**
 * Registers `luker_native` as a process-global linked N-API binding via
 * `napi_module_register` using `LUKER_NATIVE_MODULE_FLAG_LINKED`. Safe to call
 * multiple times; registration happens at most once per process.
 */
LUKER_NATIVE_API void luker_native_register_linked(void);

/**
 * Returns the static ASCII version string for the compiled native core.
 */
LUKER_NATIVE_API const char* luker_native_version(void);

/**
 * Returns the integer ABI contract version (`LUKER_NATIVE_ABI_VERSION`).
 */
LUKER_NATIVE_API int32_t luker_native_abi_version(void);

#ifdef __cplusplus
}
#endif

#endif  // LUKER_NATIVE_H_

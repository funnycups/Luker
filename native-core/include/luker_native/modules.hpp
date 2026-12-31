#pragma once

#include "luker_native.h"
#include "luker_native/core_metadata.hpp"

namespace luker::native {

// Per-engine N-API namespace registrars implemented in each module's N-API glue.
// Each returns true when the engine is active and exports were attached.
bool register_sqlite_module(napi_env env, napi_value root_exports);
bool register_json_module(napi_env env, napi_value root_exports);
bool register_image_module(napi_env env, napi_value root_exports);
bool register_tokenizer_module(napi_env env, napi_value root_exports);
bool register_sync_git_module(napi_env env, napi_value root_exports);
bool register_vector_module(napi_env env, napi_value root_exports);

}  // namespace luker::native

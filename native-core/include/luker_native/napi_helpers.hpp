#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>

#ifndef NAPI_VERSION
#define NAPI_VERSION 8
#endif
#include "node_api.h"

namespace luker::native::napi {

inline bool check_status(napi_env env, napi_status status, const char* context) {
    if (status == napi_ok) {
        return true;
    }
    bool pending = false;
    if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
        return false;
    }
    const napi_extended_error_info* info = nullptr;
    const char* message = context;
    if (napi_get_last_error_info(env, &info) == napi_ok && info != nullptr && info->error_message != nullptr) {
        message = info->error_message;
    }
    napi_throw_error(env, "LUKER_NATIVE_NAPI_ERROR", message);
    return false;
}

inline napi_value throw_error(napi_env env, const char* code, std::string_view message) {
    std::string owned(message);
    napi_throw_error(env, code, owned.c_str());
    return nullptr;
}

inline napi_value throw_type_error(napi_env env, const char* code, std::string_view message) {
    std::string owned(message);
    napi_throw_type_error(env, code, owned.c_str());
    return nullptr;
}

inline napi_value make_string(napi_env env, std::string_view value) {
    napi_value out = nullptr;
    if (!check_status(env, napi_create_string_utf8(env, value.data(), value.size(), &out), "napi_create_string_utf8")) {
        return nullptr;
    }
    return out;
}

inline napi_value make_bool(napi_env env, bool value) {
    napi_value out = nullptr;
    if (!check_status(env, napi_get_boolean(env, value, &out), "napi_get_boolean")) {
        return nullptr;
    }
    return out;
}

inline napi_value make_int32(napi_env env, int32_t value) {
    napi_value out = nullptr;
    if (!check_status(env, napi_create_int32(env, value, &out), "napi_create_int32")) {
        return nullptr;
    }
    return out;
}

inline napi_value make_object(napi_env env) {
    napi_value out = nullptr;
    if (!check_status(env, napi_create_object(env, &out), "napi_create_object")) {
        return nullptr;
    }
    return out;
}

inline bool set_named(napi_env env, napi_value obj, const char* name, napi_value value) {
    if (value == nullptr) {
        return false;
    }
    return check_status(env, napi_set_named_property(env, obj, name, value), "napi_set_named_property");
}

inline bool set_named_function(napi_env env, napi_value obj, const char* name, napi_callback cb, void* data = nullptr) {
    napi_value fn = nullptr;
    if (!check_status(env, napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, data, &fn), "napi_create_function")) {
        return false;
    }
    return set_named(env, obj, name, fn);
}

inline bool read_utf8(napi_env env, napi_value value, std::string* out) {
    size_t len = 0;
    if (!check_status(env, napi_get_value_string_utf8(env, value, nullptr, 0, &len), "napi_get_value_string_utf8(len)")) {
        return false;
    }
    out->assign(len, '\0');
    size_t copied = 0;
    if (!check_status(env, napi_get_value_string_utf8(env, value, out->data(), len + 1, &copied), "napi_get_value_string_utf8")) {
        return false;
    }
    out->resize(copied);
    return true;
}

}  // namespace luker::native::napi

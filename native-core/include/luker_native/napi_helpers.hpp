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

inline void adjust_external_memory(napi_env env, int64_t delta_bytes) noexcept {
    if (env != nullptr && delta_bytes != 0) {
        int64_t adjusted = 0;
        napi_adjust_external_memory(env, delta_bytes, &adjusted);
    }
}

inline bool wrap_typed(
    napi_env env,
    napi_value js_object,
    void* native_object,
    napi_finalize finalize_cb,
    const napi_type_tag& tag,
    int64_t external_bytes = 0) {
    if (!check_status(env, napi_type_tag_object(env, js_object, &tag), "napi_type_tag_object")) {
        return false;
    }
    if (!check_status(env, napi_wrap(env, js_object, native_object, finalize_cb, nullptr, nullptr), "napi_wrap")) {
        return false;
    }
    adjust_external_memory(env, external_bytes);
    return true;
}

template <typename T>
inline T* unwrap_typed(
    napi_env env,
    napi_value js_object,
    const napi_type_tag& tag,
    const char* expected_type_name) {
    if (js_object == nullptr) {
        throw_type_error(env, nullptr, std::string("Illegal invocation: expected ") + expected_type_name + " instance");
        return nullptr;
    }
    napi_valuetype vt = napi_undefined;
    if (napi_typeof(env, js_object, &vt) != napi_ok || (vt != napi_object && vt != napi_function)) {
        throw_type_error(env, nullptr, std::string("Illegal invocation: expected ") + expected_type_name + " instance");
        return nullptr;
    }
    bool matches = false;
    if (napi_check_object_type_tag(env, js_object, &tag, &matches) != napi_ok || !matches) {
        throw_type_error(env, nullptr, std::string("Illegal invocation: expected ") + expected_type_name + " instance");
        return nullptr;
    }
    void* raw = nullptr;
    if (!check_status(env, napi_unwrap(env, js_object, &raw), "napi_unwrap")) {
        return nullptr;
    }
    return static_cast<T*>(raw);
}

}  // namespace luker::native::napi

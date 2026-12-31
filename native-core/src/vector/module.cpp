#include "luker_native/modules.hpp"
#include "luker_native/napi_helpers.hpp"
#include "vector_engine.hpp"

#include <cmath>
#include <cstdint>
#include <cstring>
#include <exception>
#include <limits>
#include <string>
#include <utility>
#include <vector>

namespace luker::native {

namespace {

using namespace luker::native::vector;

napi_value make_vector_js_error(napi_env env, const char* code, std::string_view message) {
    napi_value msg_val = napi::make_string(env, message);
    napi_value code_val = napi::make_string(env, code);
    if (!msg_val || !code_val) return nullptr;
    napi_value err = nullptr;
    if (!napi::check_status(env, napi_create_error(env, code_val, msg_val, &err), "napi_create_error")) {
        return nullptr;
    }
    return err;
}

napi_value throw_vector_error(napi_env env, const VectorError& ex) {
    napi_value err = make_vector_js_error(env, ex.code_name(), ex.what());
    if (err) napi_throw(env, err);
    return nullptr;
}

bool read_required_string(napi_env env, napi_value val, const char* arg_name, std::string* out) {
    napi_valuetype vt = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &vt), "napi_typeof")) return false;
    if (vt != napi_string) {
        napi::throw_type_error(env, "LVEC_INVALID_ARG", std::string(arg_name) + " must be a string");
        return false;
    }
    return napi::read_utf8(env, val, out);
}

bool read_float_vector(napi_env env, napi_value val, std::vector<float>* out) {
    out->clear();
    bool is_ta = false;
    if (!napi::check_status(env, napi_is_typedarray(env, val, &is_ta), "napi_is_typedarray")) return false;
    if (is_ta) {
        napi_typedarray_type type;
        size_t length = 0;
        void* data = nullptr;
        napi_value ab = nullptr;
        size_t byte_offset = 0;
        if (!napi::check_status(
                env,
                napi_get_typedarray_info(env, val, &type, &length, &data, &ab, &byte_offset),
                "napi_get_typedarray_info")) {
            return false;
        }
        if (type == napi_float32_array) {
            out->resize(length);
            const auto* src = static_cast<const float*>(data);
            for (size_t i = 0; i < length; ++i) {
                if (!std::isfinite(src[i])) {
                    napi::throw_type_error(env, "LVEC_INVALID_ARG", "Vector contains non-finite float value");
                    return false;
                }
                (*out)[i] = src[i];
            }
            return true;
        }
        if (type == napi_float64_array) {
            out->resize(length);
            const auto* src = static_cast<const double*>(data);
            for (size_t i = 0; i < length; ++i) {
                const float f = static_cast<float>(src[i]);
                if (!std::isfinite(src[i]) || !std::isfinite(f)) {
                    napi::throw_type_error(env, "LVEC_INVALID_ARG", "Vector contains non-finite float value");
                    return false;
                }
                (*out)[i] = f;
            }
            return true;
        }
        napi::throw_type_error(env, "LVEC_INVALID_ARG", "Vector TypedArray must be Float32Array or Float64Array");
        return false;
    }

    bool is_arr = false;
    if (!napi::check_status(env, napi_is_array(env, val, &is_arr), "napi_is_array")) return false;
    if (!is_arr) {
        napi::throw_type_error(env, "LVEC_INVALID_ARG", "Vector must be Float32Array, Float64Array, or Array of numbers");
        return false;
    }
    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, val, &len), "napi_get_array_length")) return false;
    out->resize(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, val, i, &elem), "napi_get_element")) return false;
        napi_valuetype et = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, elem, &et), "napi_typeof")) return false;
        if (et != napi_number) {
            napi::throw_type_error(env, "LVEC_INVALID_ARG", "Vector elements must be finite numbers");
            return false;
        }
        double d = 0.0;
        if (!napi::check_status(env, napi_get_value_double(env, elem, &d), "napi_get_value_double")) return false;
        const float f = static_cast<float>(d);
        if (!std::isfinite(d) || !std::isfinite(f)) {
            napi::throw_type_error(env, "LVEC_INVALID_ARG", "Vector contains non-finite float value");
            return false;
        }
        (*out)[i] = f;
    }
    return true;
}

bool read_upsert_items(napi_env env, napi_value val, std::vector<VectorUpsertItem>* out) {
    out->clear();
    bool is_arr = false;
    if (!napi::check_status(env, napi_is_array(env, val, &is_arr), "napi_is_array")) return false;
    if (!is_arr) {
        napi::throw_type_error(env, "LVEC_INVALID_ARG", "items must be an Array");
        return false;
    }

    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, val, &len), "napi_get_array_length")) return false;
    out->reserve(len);

    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, val, i, &elem), "napi_get_element")) return false;
        napi_valuetype et = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, elem, &et), "napi_typeof")) return false;
        if (et != napi_object || elem == nullptr) {
            napi::throw_type_error(env, "LVEC_INVALID_ARG", "Each upsert item must be an object");
            return false;
        }

        napi_value hash_v = nullptr;
        napi_value vec_v = nullptr;
        napi_value meta_v = nullptr;
        if (!napi::check_status(env, napi_get_named_property(env, elem, "hash", &hash_v), "napi_get_named_property")
            || !napi::check_status(env, napi_get_named_property(env, elem, "vector", &vec_v), "napi_get_named_property")
            || !napi::check_status(env, napi_get_named_property(env, elem, "metadataJson", &meta_v), "napi_get_named_property")) {
            return false;
        }

        napi_valuetype ht = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, hash_v, &ht), "napi_typeof")) return false;
        if (ht != napi_number) {
            napi::throw_type_error(env, "LVEC_INVALID_ARG", "Item hash must be a finite number");
            return false;
        }

        VectorUpsertItem item;
        if (!napi::check_status(env, napi_get_value_double(env, hash_v, &item.hash), "napi_get_value_double")) return false;
        if (!std::isfinite(item.hash)) {
            napi::throw_type_error(env, "LVEC_INVALID_ARG", "Item hash must be a finite number");
            return false;
        }
        if (!read_float_vector(env, vec_v, &item.vector)) return false;
        if (item.vector.empty()) {
            napi::throw_type_error(env, "LVEC_INVALID_ARG", "Cannot upsert empty vector into LVEC index");
            return false;
        }
        if (!read_required_string(env, meta_v, "metadataJson", &item.metadata_json)) return false;
        out->push_back(std::move(item));
    }
    return true;
}

bool read_hash_list(napi_env env, napi_value val, std::vector<double>* out) {
    out->clear();
    bool is_arr = false;
    if (!napi::check_status(env, napi_is_array(env, val, &is_arr), "napi_is_array")) return false;
    if (!is_arr) {
        napi::throw_type_error(env, "LVEC_INVALID_ARG", "hashes must be an Array");
        return false;
    }

    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, val, &len), "napi_get_array_length")) return false;
    out->reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, val, i, &elem), "napi_get_element")) return false;
        napi_valuetype et = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, elem, &et), "napi_typeof")) return false;
        if (et != napi_number) {
            napi::throw_type_error(env, "LVEC_INVALID_ARG", "Hashes must be finite numbers");
            return false;
        }
        double d = 0.0;
        if (!napi::check_status(env, napi_get_value_double(env, elem, &d), "napi_get_value_double")) return false;
        if (!std::isfinite(d)) {
            napi::throw_type_error(env, "LVEC_INVALID_ARG", "Hashes must be finite numbers");
            return false;
        }
        out->push_back(d);
    }
    return true;
}

bool read_query_options(napi_env env, napi_value val, QueryOptions* out) {
    *out = QueryOptions{};
    if (val == nullptr) return true;
    napi_valuetype vt = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &vt), "napi_typeof")) return false;
    if (vt == napi_undefined || vt == napi_null) return true;
    if (vt != napi_object) {
        napi::throw_type_error(env, "LVEC_INVALID_ARG", "Query options must be an object");
        return false;
    }

    bool has = false;
    if (!napi::check_status(env, napi_has_named_property(env, val, "topK", &has), "napi_has_named_property")) return false;
    if (has) {
        napi_value v = nullptr;
        if (!napi::check_status(env, napi_get_named_property(env, val, "topK", &v), "napi_get_named_property")) return false;
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, v, &t), "napi_typeof")) return false;
        if (t != napi_undefined && t != napi_null) {
            if (t != napi_number) {
                napi::throw_type_error(env, "LVEC_INVALID_ARG", "topK must be a non-negative finite number");
                return false;
            }
            double d = 0.0;
            if (!napi::check_status(env, napi_get_value_double(env, v, &d), "napi_get_value_double")) return false;
            if (!std::isfinite(d) || d < 0.0) {
                napi::throw_type_error(env, "LVEC_INVALID_ARG", "topK must be a non-negative finite number");
                return false;
            }
            const double floored = std::floor(d);
            if (floored >= static_cast<double>(std::numeric_limits<size_t>::max())) {
                out->top_k = std::numeric_limits<size_t>::max();
            } else {
                out->top_k = static_cast<size_t>(floored);
            }
        }
    }

    has = false;
    if (!napi::check_status(env, napi_has_named_property(env, val, "threshold", &has), "napi_has_named_property")) return false;
    if (has) {
        napi_value v = nullptr;
        if (!napi::check_status(env, napi_get_named_property(env, val, "threshold", &v), "napi_get_named_property")) return false;
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, v, &t), "napi_typeof")) return false;
        if (t != napi_undefined && t != napi_null) {
            if (t != napi_number) {
                napi::throw_type_error(env, "LVEC_INVALID_ARG", "threshold must be a number");
                return false;
            }
            double d = 0.0;
            if (!napi::check_status(env, napi_get_value_double(env, v, &d), "napi_get_value_double")) return false;
            if (std::isnan(d)) {
                napi::throw_type_error(env, "LVEC_INVALID_ARG", "threshold cannot be NaN");
                return false;
            }
            out->threshold = d;
        }
    }

    has = false;
    if (!napi::check_status(env, napi_has_named_property(env, val, "includeVectors", &has), "napi_has_named_property")) return false;
    if (has) {
        napi_value v = nullptr;
        if (!napi::check_status(env, napi_get_named_property(env, val, "includeVectors", &v), "napi_get_named_property")) return false;
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, v, &t), "napi_typeof")) return false;
        if (t != napi_undefined && t != napi_null) {
            if (t != napi_boolean) {
                napi::throw_type_error(env, "LVEC_INVALID_ARG", "includeVectors must be a boolean");
                return false;
            }
            if (!napi::check_status(env, napi_get_value_bool(env, v, &out->include_vectors), "napi_get_value_bool")) return false;
        }
    }

    return true;
}

napi_value make_index_info_obj(napi_env env, const IndexInfo& info) {
    napi_value obj = napi::make_object(env);
    if (!obj) return nullptr;
    napi_value count_v = nullptr;
    napi_value fsize_v = nullptr;
    napi_value ver_v = nullptr;
    napi_value flags_v = nullptr;
    napi_value dim_v = nullptr;
    if (!napi::check_status(env, napi_create_uint32(env, info.version, &ver_v), "napi_create_uint32")
        || !napi::check_status(env, napi_create_uint32(env, info.flags, &flags_v), "napi_create_uint32")
        || !napi::check_status(env, napi_create_uint32(env, info.dimension, &dim_v), "napi_create_uint32")
        || !napi::check_status(env, napi_create_double(env, static_cast<double>(info.count), &count_v), "napi_create_double")
        || !napi::check_status(env, napi_create_double(env, static_cast<double>(info.file_size), &fsize_v), "napi_create_double")) {
        return nullptr;
    }
    if (!napi::set_named(env, obj, "version", ver_v)
        || !napi::set_named(env, obj, "flags", flags_v)
        || !napi::set_named(env, obj, "dimension", dim_v)
        || !napi::set_named(env, obj, "count", count_v)
        || !napi::set_named(env, obj, "fileSize", fsize_v)
        || !napi::set_named(env, obj, "simdBackend", napi::make_string(env, active_simd_backend()))) {
        return nullptr;
    }
    return obj;
}

napi_value make_delete_result_obj(napi_env env, const DeleteResult& res) {
    napi_value obj = napi::make_object(env);
    if (!obj) return nullptr;
    napi_value del_v = nullptr;
    napi_value rem_v = nullptr;
    if (!napi::check_status(env, napi_create_double(env, static_cast<double>(res.deleted), &del_v), "napi_create_double")
        || !napi::check_status(env, napi_create_double(env, static_cast<double>(res.remaining), &rem_v), "napi_create_double")
        || !napi::set_named(env, obj, "deleted", del_v)
        || !napi::set_named(env, obj, "remaining", rem_v)) {
        return nullptr;
    }
    return obj;
}

napi_value make_hashes_array(napi_env env, const std::vector<double>& hashes) {
    napi_value arr = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, hashes.size(), &arr), "napi_create_array")) {
        return nullptr;
    }
    for (size_t i = 0; i < hashes.size(); ++i) {
        napi_value hv = nullptr;
        if (!napi::check_status(env, napi_create_double(env, hashes[i], &hv), "napi_create_double")
            || !napi::check_status(env, napi_set_element(env, arr, static_cast<uint32_t>(i), hv), "napi_set_element")) {
            return nullptr;
        }
    }
    return arr;
}

napi_value make_hits_array(napi_env env, const std::vector<QueryHit>& hits, bool include_collection_index) {
    napi_value arr = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, hits.size(), &arr), "napi_create_array")) {
        return nullptr;
    }
    for (size_t i = 0; i < hits.size(); ++i) {
        const auto& hit = hits[i];
        napi_value obj = napi::make_object(env);
        if (!obj) return nullptr;
        napi_value score_v = nullptr;
        napi_value hash_v = nullptr;
        if (!napi::check_status(env, napi_create_double(env, hit.score, &score_v), "napi_create_double")
            || !napi::check_status(env, napi_create_double(env, hit.hash, &hash_v), "napi_create_double")) {
            return nullptr;
        }
        if (!napi::set_named(env, obj, "score", score_v)
            || !napi::set_named(env, obj, "hash", hash_v)
            || !napi::set_named(env, obj, "metadataJson", napi::make_string(env, hit.metadata_json))) {
            return nullptr;
        }
        if (include_collection_index) {
            napi_value cidx_v = nullptr;
            if (!napi::check_status(env, napi_create_double(env, static_cast<double>(hit.collection_index), &cidx_v), "napi_create_double")
                || !napi::set_named(env, obj, "collectionIndex", cidx_v)) {
                return nullptr;
            }
        }
        if (!hit.vector.empty()) {
            napi_value vec_arr = nullptr;
            if (!napi::check_status(env, napi_create_array_with_length(env, hit.vector.size(), &vec_arr), "napi_create_array")) {
                return nullptr;
            }
            for (size_t d = 0; d < hit.vector.size(); ++d) {
                napi_value fv = nullptr;
                if (!napi::check_status(env, napi_create_double(env, static_cast<double>(hit.vector[d]), &fv), "napi_create_double")
                    || !napi::check_status(env, napi_set_element(env, vec_arr, static_cast<uint32_t>(d), fv), "napi_set_element")) {
                    return nullptr;
                }
            }
            if (!napi::set_named(env, obj, "vector", vec_arr)) return nullptr;
        }
        if (!napi::check_status(env, napi_set_element(env, arr, static_cast<uint32_t>(i), obj), "napi_set_element")) {
            return nullptr;
        }
    }
    return arr;
}

template <typename WorkState>
struct AsyncWorkContext {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    WorkState state;
    bool ok = false;
    std::string error_code;
    std::string error_msg;
};

template <typename WorkState>
void exec_async_vector_task(napi_env /* env */, void* raw) {
    auto* ctx = static_cast<AsyncWorkContext<WorkState>*>(raw);
    try {
        ctx->state.run();
        ctx->ok = true;
    } catch (const VectorError& ex) {
        ctx->ok = false;
        ctx->error_code = ex.code_name();
        ctx->error_msg = ex.what();
    } catch (const std::exception& ex) {
        ctx->ok = false;
        ctx->error_code = "LVEC_ERROR";
        ctx->error_msg = ex.what();
    }
}

template <typename WorkState>
void complete_async_vector_task(napi_env env, napi_status status, void* raw) {
    auto* ctx = static_cast<AsyncWorkContext<WorkState>*>(raw);
    if (status == napi_cancelled) {
        napi_value err = make_vector_js_error(env, "LVEC_ABORTED", "Vector async operation cancelled");
        napi_reject_deferred(env, ctx->deferred, err);
    } else if (!ctx->ok) {
        napi_value err = make_vector_js_error(env, ctx->error_code.c_str(), ctx->error_msg);
        napi_reject_deferred(env, ctx->deferred, err);
    } else {
        napi_value out = ctx->state.to_napi(env);
        if (out != nullptr) {
            napi_resolve_deferred(env, ctx->deferred, out);
        } else {
            bool pending = false;
            napi_value exc = nullptr;
            if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
                napi_get_and_clear_last_exception(env, &exc);
            }
            if (exc == nullptr) {
                exc = make_vector_js_error(env, "LVEC_ERROR", "Failed to serialize vector async result");
            }
            napi_reject_deferred(env, ctx->deferred, exc);
        }
    }
    napi_delete_async_work(env, ctx->work);
    delete ctx;
}

template <typename WorkState>
napi_value queue_async_vector_task(napi_env env, const char* resource_name, WorkState&& state) {
    auto* ctx = new AsyncWorkContext<WorkState>();
    ctx->state = std::move(state);

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &ctx->deferred, &promise), "napi_create_promise")) {
        delete ctx;
        return nullptr;
    }
    napi_value res_name = napi::make_string(env, resource_name);
    if (!res_name || !napi::check_status(
            env,
            napi_create_async_work(
                env,
                nullptr,
                res_name,
                exec_async_vector_task<WorkState>,
                complete_async_vector_task<WorkState>,
                ctx,
                &ctx->work),
            "napi_create_async_work")) {
        delete ctx;
        return nullptr;
    }
    if (!napi::check_status(env, napi_queue_async_work(env, ctx->work), "napi_queue_async_work")) {
        napi_delete_async_work(env, ctx->work);
        delete ctx;
        return nullptr;
    }
    return promise;
}

// ---------------------------------------------------------------------------
// Synchronous N-API methods
// ---------------------------------------------------------------------------
napi_value vec_create_empty(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "createEmpty requires indexPath");
    std::string index_path;
    if (!read_required_string(env, args[0], "indexPath", &index_path)) return nullptr;
    try {
        create_empty_index(index_path);
    } catch (const VectorError& ex) {
        return throw_vector_error(env, ex);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LVEC_ERROR", ex.what());
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value vec_inspect(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "inspect requires indexPath");
    std::string index_path;
    if (!read_required_string(env, args[0], "indexPath", &index_path)) return nullptr;
    try {
        return make_index_info_obj(env, inspect_index(index_path));
    } catch (const VectorError& ex) {
        return throw_vector_error(env, ex);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LVEC_ERROR", ex.what());
    }
}

napi_value vec_list_hashes(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "listHashes requires indexPath");
    std::string index_path;
    if (!read_required_string(env, args[0], "indexPath", &index_path)) return nullptr;
    try {
        return make_hashes_array(env, list_hashes(index_path));
    } catch (const VectorError& ex) {
        return throw_vector_error(env, ex);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LVEC_ERROR", ex.what());
    }
}

napi_value vec_upsert_batch(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "upsertBatch requires (indexPath, items)");
    std::string index_path;
    if (!read_required_string(env, args[0], "indexPath", &index_path)) return nullptr;
    std::vector<VectorUpsertItem> items;
    if (!read_upsert_items(env, args[1], &items)) return nullptr;
    try {
        return make_index_info_obj(env, upsert_batch(index_path, items));
    } catch (const VectorError& ex) {
        return throw_vector_error(env, ex);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LVEC_ERROR", ex.what());
    }
}

napi_value vec_delete_by_hashes(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "deleteByHashes requires (indexPath, hashes)");
    std::string index_path;
    if (!read_required_string(env, args[0], "indexPath", &index_path)) return nullptr;
    std::vector<double> hashes;
    if (!read_hash_list(env, args[1], &hashes)) return nullptr;
    try {
        return make_delete_result_obj(env, delete_by_hashes(index_path, hashes));
    } catch (const VectorError& ex) {
        return throw_vector_error(env, ex);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LVEC_ERROR", ex.what());
    }
}

napi_value vec_query(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "query requires (indexPath, queryVector)");
    std::string index_path;
    if (!read_required_string(env, args[0], "indexPath", &index_path)) return nullptr;
    std::vector<float> qvec;
    if (!read_float_vector(env, args[1], &qvec)) return nullptr;
    QueryOptions opts;
    if (argc >= 3 && !read_query_options(env, args[2], &opts)) return nullptr;

    try {
        return make_hits_array(env, query_index(index_path, qvec, opts), false);
    } catch (const VectorError& ex) {
        return throw_vector_error(env, ex);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LVEC_ERROR", ex.what());
    }
}

// ---------------------------------------------------------------------------
// Asynchronous N-API worker methods
// ---------------------------------------------------------------------------
struct CreateEmptyTask {
    std::string index_path;
    void run() { create_empty_index(index_path); }
    napi_value to_napi(napi_env env) const {
        napi_value undef = nullptr;
        napi_get_undefined(env, &undef);
        return undef;
    }
};

struct InspectTask {
    std::string index_path;
    IndexInfo result;
    void run() { result = inspect_index(index_path); }
    napi_value to_napi(napi_env env) const { return make_index_info_obj(env, result); }
};

struct ListHashesTask {
    std::string index_path;
    std::vector<double> hashes;
    void run() { hashes = list_hashes(index_path); }
    napi_value to_napi(napi_env env) const { return make_hashes_array(env, hashes); }
};

struct UpsertBatchTask {
    std::string index_path;
    std::vector<VectorUpsertItem> items;
    IndexInfo result;
    void run() { result = upsert_batch(index_path, items); }
    napi_value to_napi(napi_env env) const { return make_index_info_obj(env, result); }
};

struct DeleteByHashesTask {
    std::string index_path;
    std::vector<double> hashes;
    DeleteResult result;
    void run() { result = delete_by_hashes(index_path, hashes); }
    napi_value to_napi(napi_env env) const { return make_delete_result_obj(env, result); }
};

struct QuerySingleTask {
    std::string index_path;
    std::vector<float> query_vector;
    QueryOptions options;
    std::vector<QueryHit> hits;
    void run() { hits = query_index(index_path, query_vector, options); }
    napi_value to_napi(napi_env env) const { return make_hits_array(env, hits, false); }
};

struct QueryMultiTask {
    std::vector<std::string> index_paths;
    std::vector<float> query_vector;
    QueryOptions options;
    std::vector<QueryHit> hits;
    void run() { hits = query_multi_indexes(index_paths, query_vector, options); }
    napi_value to_napi(napi_env env) const { return make_hits_array(env, hits, true); }
};

napi_value vec_create_empty_async(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "createEmptyAsync requires indexPath");
    CreateEmptyTask task;
    if (!read_required_string(env, args[0], "indexPath", &task.index_path)) return nullptr;
    return queue_async_vector_task(env, "luker_vector_create_empty", std::move(task));
}

napi_value vec_inspect_async(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "inspectAsync requires indexPath");
    InspectTask task;
    if (!read_required_string(env, args[0], "indexPath", &task.index_path)) return nullptr;
    return queue_async_vector_task(env, "luker_vector_inspect", std::move(task));
}

napi_value vec_list_hashes_async(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "listHashesAsync requires indexPath");
    ListHashesTask task;
    if (!read_required_string(env, args[0], "indexPath", &task.index_path)) return nullptr;
    return queue_async_vector_task(env, "luker_vector_list_hashes", std::move(task));
}

napi_value vec_upsert_batch_async(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "upsertBatchAsync requires (indexPath, items)");
    UpsertBatchTask task;
    if (!read_required_string(env, args[0], "indexPath", &task.index_path)) return nullptr;
    if (!read_upsert_items(env, args[1], &task.items)) return nullptr;
    return queue_async_vector_task(env, "luker_vector_upsert_batch", std::move(task));
}

napi_value vec_delete_by_hashes_async(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "deleteByHashesAsync requires (indexPath, hashes)");
    DeleteByHashesTask task;
    if (!read_required_string(env, args[0], "indexPath", &task.index_path)) return nullptr;
    if (!read_hash_list(env, args[1], &task.hashes)) return nullptr;
    return queue_async_vector_task(env, "luker_vector_delete_by_hashes", std::move(task));
}

napi_value vec_query_async(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "queryAsync requires (indexPath, queryVector)");
    QuerySingleTask task;
    if (!read_required_string(env, args[0], "indexPath", &task.index_path)) return nullptr;
    if (!read_float_vector(env, args[1], &task.query_vector)) return nullptr;
    if (task.query_vector.empty()) {
        return napi::throw_type_error(env, "LVEC_INVALID_ARG", "Query vector cannot be empty");
    }
    if (argc >= 3 && !read_query_options(env, args[2], &task.options)) return nullptr;
    return queue_async_vector_task(env, "luker_vector_query", std::move(task));
}

napi_value vec_query_multi_async(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "queryMultiAsync requires (indexPaths, queryVector)");

    bool is_arr = false;
    if (!napi::check_status(env, napi_is_array(env, args[0], &is_arr), "napi_is_array")) return nullptr;
    if (!is_arr) return napi::throw_type_error(env, "LVEC_INVALID_ARG", "indexPaths must be an Array of strings");

    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, args[0], &len), "napi_get_array_length")) return nullptr;
    QueryMultiTask task;
    task.index_paths.reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, args[0], i, &elem), "napi_get_element")) return nullptr;
        std::string p;
        if (!read_required_string(env, elem, "indexPath", &p)) return nullptr;
        task.index_paths.push_back(std::move(p));
    }

    if (!read_float_vector(env, args[1], &task.query_vector)) return nullptr;
    if (task.query_vector.empty()) {
        return napi::throw_type_error(env, "LVEC_INVALID_ARG", "Query vector cannot be empty");
    }
    if (argc >= 3 && !read_query_options(env, args[2], &task.options)) return nullptr;

    return queue_async_vector_task(env, "luker_vector_query_multi", std::move(task));
}

}  // namespace

bool register_vector_module(napi_env env, napi_value root_exports) {
    napi_value ns = napi::make_object(env);
    if (ns == nullptr) return false;
    if (!napi::set_named_function(env, ns, "createEmpty", vec_create_empty)) return false;
    if (!napi::set_named_function(env, ns, "createEmptyAsync", vec_create_empty_async)) return false;
    if (!napi::set_named_function(env, ns, "inspect", vec_inspect)) return false;
    if (!napi::set_named_function(env, ns, "inspectAsync", vec_inspect_async)) return false;
    if (!napi::set_named_function(env, ns, "listHashes", vec_list_hashes)) return false;
    if (!napi::set_named_function(env, ns, "listHashesAsync", vec_list_hashes_async)) return false;
    if (!napi::set_named_function(env, ns, "upsertBatch", vec_upsert_batch)) return false;
    if (!napi::set_named_function(env, ns, "upsertBatchAsync", vec_upsert_batch_async)) return false;
    if (!napi::set_named_function(env, ns, "deleteByHashes", vec_delete_by_hashes)) return false;
    if (!napi::set_named_function(env, ns, "deleteByHashesAsync", vec_delete_by_hashes_async)) return false;
    if (!napi::set_named_function(env, ns, "query", vec_query)) return false;
    if (!napi::set_named_function(env, ns, "queryAsync", vec_query_async)) return false;
    if (!napi::set_named_function(env, ns, "queryMultiAsync", vec_query_multi_async)) return false;
    if (!napi::set_named(env, ns, "simdBackend", napi::make_string(env, active_simd_backend()))) return false;
    if (!napi::set_named(env, root_exports, "vector", ns)) return false;
    return true;
}

}  // namespace luker::native

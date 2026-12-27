#include "luker_native/modules.hpp"
#include "luker_native/napi_helpers.hpp"

#include "git_odb.hpp"
#include "hash_zlib.hpp"
#include "s3_verify_engine.hpp"

#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace luker::native {

namespace {

using namespace luker::native::sync_git;

napi_value make_coded_error(napi_env env, const std::string& code, const std::string& message) {
    napi_value msg = nullptr;
    napi_value code_val = nullptr;
    napi_value err = nullptr;
    napi_create_string_utf8(env, message.data(), message.size(), &msg);
    if (!code.empty()) {
        napi_create_string_utf8(env, code.data(), code.size(), &code_val);
    }
    napi_create_error(env, code_val, msg, &err);
    return err;
}

napi_value throw_coded_error(napi_env env, const std::string& code, const std::string& message) {
    napi_value err = make_coded_error(env, code, message);
    if (err != nullptr) {
        napi_throw(env, err);
    }
    return nullptr;
}

bool read_bytes_view(napi_env env, napi_value val, std::span<const uint8_t>* out, std::string* utf8_storage = nullptr) {
    bool is_buf = false;
    if (napi_is_buffer(env, val, &is_buf) == napi_ok && is_buf) {
        void* data = nullptr;
        size_t len = 0;
        if (!napi::check_status(env, napi_get_buffer_info(env, val, &data, &len), "napi_get_buffer_info")) {
            return false;
        }
        *out = std::span<const uint8_t>(static_cast<const uint8_t*>(data), len);
        return true;
    }

    bool is_typed = false;
    if (napi_is_typedarray(env, val, &is_typed) == napi_ok && is_typed) {
        napi_typedarray_type type;
        size_t len = 0;
        void* data = nullptr;
        napi_value ab = nullptr;
        size_t byte_offset = 0;
        if (!napi::check_status(env, napi_get_typedarray_info(env, val, &type, &len, &data, &ab, &byte_offset),
                                "napi_get_typedarray_info")) {
            return false;
        }
        size_t elem_size = 1;
        switch (type) {
            case napi_int8_array:
            case napi_uint8_array:
            case napi_uint8_clamped_array: elem_size = 1; break;
            case napi_int16_array:
            case napi_uint16_array: elem_size = 2; break;
            case napi_int32_array:
            case napi_uint32_array:
            case napi_float32_array: elem_size = 4; break;
            case napi_float64_array:
            case napi_bigint64_array:
            case napi_biguint64_array: elem_size = 8; break;
        }
        *out = std::span<const uint8_t>(static_cast<const uint8_t*>(data), len * elem_size);
        return true;
    }

    bool is_ab = false;
    if (napi_is_arraybuffer(env, val, &is_ab) == napi_ok && is_ab) {
        void* data = nullptr;
        size_t len = 0;
        if (!napi::check_status(env, napi_get_arraybuffer_info(env, val, &data, &len), "napi_get_arraybuffer_info")) {
            return false;
        }
        *out = std::span<const uint8_t>(static_cast<const uint8_t*>(data), len);
        return true;
    }

    napi_valuetype vt = napi_undefined;
    if (utf8_storage != nullptr && napi_typeof(env, val, &vt) == napi_ok && vt == napi_string) {
        if (!napi::read_utf8(env, val, utf8_storage)) return false;
        *out = std::span<const uint8_t>(
            reinterpret_cast<const uint8_t*>(utf8_storage->data()),
            utf8_storage->size()
        );
        return true;
    }

    napi::throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected Buffer, Uint8Array, ArrayBuffer, or string");
    return false;
}

napi_value make_buffer_copy(napi_env env, std::span<const uint8_t> bytes) {
    napi_value out = nullptr;
    void* dst = nullptr;
    if (!napi::check_status(env, napi_create_buffer_copy(env, bytes.size(), bytes.data(), &dst, &out),
                            "napi_create_buffer_copy")) {
        return nullptr;
    }
    return out;
}

napi_value make_uint64_number(napi_env env, uint64_t val) {
    napi_value out = nullptr;
    if (!napi::check_status(env, napi_create_double(env, static_cast<double>(val), &out), "napi_create_double")) {
        return nullptr;
    }
    return out;
}

napi_value make_int64_number(napi_env env, int64_t val) {
    napi_value out = nullptr;
    if (!napi::check_status(env, napi_create_int64(env, val, &out), "napi_create_int64")) {
        return nullptr;
    }
    return out;
}

bool get_named_string(napi_env env, napi_value obj, const char* key, std::string* out, bool required = true) {
    bool has = false;
    if (!napi::check_status(env, napi_has_named_property(env, obj, key, &has), "napi_has_named_property")) {
        return false;
    }
    if (!has) {
        if (required) {
            napi::throw_type_error(env, "ERR_INVALID_ARG_TYPE", std::string("Missing required string property: ") + key);
            return false;
        }
        out->clear();
        return true;
    }
    napi_value val = nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, obj, key, &val), "napi_get_named_property")) {
        return false;
    }
    napi_valuetype vt = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &vt), "napi_typeof")) return false;
    if (vt == napi_undefined || vt == napi_null) {
        if (required) {
            napi::throw_type_error(env, "ERR_INVALID_ARG_TYPE", std::string("Expected string property: ") + key);
            return false;
        }
        out->clear();
        return true;
    }
    if (vt != napi_string) {
        napi::throw_type_error(env, "ERR_INVALID_ARG_TYPE", std::string("Expected string property: ") + key);
        return false;
    }
    return napi::read_utf8(env, val, out);
}

bool read_shadow_paths(napi_env env, napi_value paths_obj, S3ShadowPaths* out) {
    return get_named_string(env, paths_obj, "syncRoot", &out->sync_root)
        && get_named_string(env, paths_obj, "peerDir", &out->peer_dir)
        && get_named_string(env, paths_obj, "gitDir", &out->git_dir)
        && get_named_string(env, paths_obj, "workdir", &out->workdir);
}

bool read_known_objects(napi_env env, napi_value arr, std::vector<S3KnownObject>* out) {
    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, arr, &len), "napi_get_array_length")) return false;
    out->reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value row = nullptr;
        if (!napi::check_status(env, napi_get_element(env, arr, i, &row), "napi_get_element")) return false;
        napi_value v0 = nullptr;
        napi_value v1 = nullptr;
        napi_value v2 = nullptr;
        if (!napi::check_status(env, napi_get_element(env, row, 0, &v0), "napi_get_element(0)")) return false;
        if (!napi::check_status(env, napi_get_element(env, row, 1, &v1), "napi_get_element(1)")) return false;
        if (!napi::check_status(env, napi_get_element(env, row, 2, &v2), "napi_get_element(2)")) return false;
        S3KnownObject item;
        if (!napi::read_utf8(env, v0, &item.oid)) return false;
        if (!napi::read_utf8(env, v1, &item.pack_file)) return false;
        double offset_d = 0;
        if (!napi::check_status(env, napi_get_value_double(env, v2, &offset_d), "napi_get_value_double")) return false;
        item.offset = static_cast<uint64_t>(offset_d);
        out->push_back(std::move(item));
    }
    return true;
}

napi_value serialize_git_object(napi_env env, const std::optional<GitObject>& obj) {
    if (!obj.has_value()) {
        napi_value nul = nullptr;
        napi_get_null(env, &nul);
        return nul;
    }
    napi_value out = napi::make_object(env);
    if (out == nullptr) return nullptr;
    if (!napi::set_named(env, out, "type", napi::make_string(env, obj->type))) return nullptr;
    if (!napi::set_named(env, out, "body", make_buffer_copy(env, obj->body))) return nullptr;
    return out;
}

napi_value serialize_parsed_commit(napi_env env, const ParsedCommit& c) {
    napi_value obj = napi::make_object(env);
    if (obj == nullptr) return nullptr;
    if (!napi::set_named(env, obj, "oid", napi::make_string(env, c.oid))) return nullptr;
    if (!napi::set_named(env, obj, "tree", napi::make_string(env, c.tree))) return nullptr;
    if (!napi::set_named(env, obj, "authorName", napi::make_string(env, c.author_name))) return nullptr;
    if (!napi::set_named(env, obj, "authorEmail", napi::make_string(env, c.author_email))) return nullptr;
    if (!napi::set_named(env, obj, "authorTimestamp", make_int64_number(env, c.author_timestamp))) return nullptr;
    if (!napi::set_named(env, obj, "message", napi::make_string(env, c.message))) return nullptr;

    napi_value parents = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, c.parents.size(), &parents), "create parents")) {
        return nullptr;
    }
    for (size_t i = 0; i < c.parents.size(); ++i) {
        napi_set_element(env, parents, static_cast<uint32_t>(i), napi::make_string(env, c.parents[i]));
    }
    if (!napi::set_named(env, obj, "parents", parents)) return nullptr;
    return obj;
}

napi_value make_nullable_string(napi_env env, const std::optional<std::string>& s) {
    if (!s.has_value()) {
        napi_value nul = nullptr;
        napi_get_null(env, &nul);
        return nul;
    }
    return napi::make_string(env, *s);
}

napi_value make_oid_offset_array(napi_env env, const std::vector<std::pair<std::string, uint64_t>>& items) {
    napi_value arr = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, items.size(), &arr), "create objects array")) {
        return nullptr;
    }
    for (size_t i = 0; i < items.size(); ++i) {
        napi_value pair = nullptr;
        napi_create_array_with_length(env, 2, &pair);
        napi_set_element(env, pair, 0, napi::make_string(env, items[i].first));
        napi_set_element(env, pair, 1, make_uint64_number(env, items[i].second));
        napi_set_element(env, arr, static_cast<uint32_t>(i), pair);
    }
    return arr;
}

napi_value make_string_array(napi_env env, const std::vector<std::string>& items) {
    napi_value arr = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, items.size(), &arr), "create string array")) {
        return nullptr;
    }
    for (size_t i = 0; i < items.size(); ++i) {
        napi_set_element(env, arr, static_cast<uint32_t>(i), napi::make_string(env, items[i]));
    }
    return arr;
}

napi_value make_string_pair_array(napi_env env, const std::vector<std::pair<std::string, std::string>>& items) {
    napi_value arr = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, items.size(), &arr), "create pair array")) {
        return nullptr;
    }
    for (size_t i = 0; i < items.size(); ++i) {
        napi_value pair = nullptr;
        napi_create_array_with_length(env, 2, &pair);
        napi_set_element(env, pair, 0, napi::make_string(env, items[i].first));
        napi_set_element(env, pair, 1, napi::make_string(env, items[i].second));
        napi_set_element(env, arr, static_cast<uint32_t>(i), pair);
    }
    return arr;
}

// ---------------------------------------------------------------------------
// Sync N-API bindings: hashing & zlib
// ---------------------------------------------------------------------------

napi_value fn_sha256(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "sha256 expects 1 argument");

    std::span<const uint8_t> view;
    std::string storage;
    if (!read_bytes_view(env, argv[0], &view, &storage)) return nullptr;
    return napi::make_string(env, sha256_hex(view));
}

napi_value fn_sha256_file(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "sha256File expects 1 argument");

    std::string file_path;
    if (!napi::read_utf8(env, argv[0], &file_path)) return nullptr;
    try {
        return napi::make_string(env, sha256_file(file_path));
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    } catch (const std::exception& err) {
        return throw_coded_error(env, "EIO", err.what());
    }
}

napi_value fn_sha1(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "sha1 expects 1 argument");

    std::span<const uint8_t> view;
    std::string storage;
    if (!read_bytes_view(env, argv[0], &view, &storage)) return nullptr;
    return napi::make_string(env, sha1_hex(view));
}

napi_value fn_git_object_hash(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "gitObjectHash expects (type, buffer)");

    std::string type;
    if (!napi::read_utf8(env, argv[0], &type)) return nullptr;
    std::span<const uint8_t> view;
    std::string storage;
    if (!read_bytes_view(env, argv[1], &view, &storage)) return nullptr;
    return napi::make_string(env, git_object_oid_hex(type, view));
}

napi_value fn_zlib_deflate(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "zlibDeflate expects buffer");

    std::span<const uint8_t> view;
    std::string storage;
    if (!read_bytes_view(env, argv[0], &view, &storage)) return nullptr;
    int32_t level = -1;
    if (argc >= 2) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, argv[1], &vt);
        if (vt == napi_number) {
            napi_get_value_int32(env, argv[1], &level);
        }
    }
    try {
        const auto compressed = zlib_deflate(view, level);
        return make_buffer_copy(env, compressed);
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

napi_value fn_zlib_inflate(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "zlibInflate expects buffer");

    std::span<const uint8_t> view;
    if (!read_bytes_view(env, argv[0], &view)) return nullptr;
    try {
        const auto inflated = zlib_inflate(view);
        return make_buffer_copy(env, inflated);
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

napi_value fn_gzip_deflate(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "gzipDeflate expects buffer");

    std::span<const uint8_t> view;
    std::string storage;
    if (!read_bytes_view(env, argv[0], &view, &storage)) return nullptr;
    int32_t level = -1;
    if (argc >= 2) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, argv[1], &vt);
        if (vt == napi_number) {
            napi_get_value_int32(env, argv[1], &level);
        }
    }
    try {
        const auto compressed = gzip_deflate(view, level);
        return make_buffer_copy(env, compressed);
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

napi_value fn_gzip_inflate(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "gzipInflate expects buffer");

    std::span<const uint8_t> view;
    if (!read_bytes_view(env, argv[0], &view)) return nullptr;
    try {
        const auto inflated = gzip_inflate(view);
        return make_buffer_copy(env, inflated);
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

// ---------------------------------------------------------------------------
// Async: sha256FilesAsync
// ---------------------------------------------------------------------------

struct Sha256FilesWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::vector<std::string> paths;
    std::vector<std::string> hashes;
    std::string err_code;
    std::string err_msg;
};

napi_value fn_sha256_files_async(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "sha256FilesAsync expects string[]");

    bool is_arr = false;
    if (!napi::check_status(env, napi_is_array(env, argv[0], &is_arr), "napi_is_array") || !is_arr) {
        return napi::throw_type_error(env, "ERR_INVALID_ARG_TYPE", "sha256FilesAsync expects string[]");
    }

    auto work = std::make_unique<Sha256FilesWork>();
    uint32_t len = 0;
    napi_get_array_length(env, argv[0], &len);
    work->paths.reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        napi_get_element(env, argv[0], i, &elem);
        std::string p;
        if (!napi::read_utf8(env, elem, &p)) return nullptr;
        work->paths.push_back(std::move(p));
    }

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &work->deferred, &promise), "napi_create_promise")) {
        return nullptr;
    }

    napi_value resource_name = napi::make_string(env, "luker_native_sha256_files");
    Sha256FilesWork* raw = work.release();
    auto execute = [](napi_env /* env */, void* data) {
        auto* ctx = static_cast<Sha256FilesWork*>(data);
        try {
            ctx->hashes.reserve(ctx->paths.size());
            for (const auto& p : ctx->paths) {
                ctx->hashes.push_back(sha256_file(p));
            }
        } catch (const SyncGitError& err) {
            ctx->err_code = err.code;
            ctx->err_msg = err.what();
        } catch (const std::exception& err) {
            ctx->err_code = "EIO";
            ctx->err_msg = err.what();
        }
    };
    auto complete = [](napi_env env, napi_status status, void* data) {
        std::unique_ptr<Sha256FilesWork> ctx(static_cast<Sha256FilesWork*>(data));
        if (status != napi_ok) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, "ASYNC_CANCELLED", "Async work cancelled"));
        } else if (!ctx->err_msg.empty()) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, ctx->err_code, ctx->err_msg));
        } else {
            napi_resolve_deferred(env, ctx->deferred, make_string_array(env, ctx->hashes));
        }
        napi_delete_async_work(env, ctx->work);
    };

    if (!napi::check_status(env, napi_create_async_work(env, nullptr, resource_name, execute, complete, raw, &raw->work),
                            "napi_create_async_work")) {
        delete raw;
        return nullptr;
    }
    napi_queue_async_work(env, raw->work);
    return promise;
}

// ---------------------------------------------------------------------------
// Git ODB local read primitives
// ---------------------------------------------------------------------------

napi_value fn_read_loose_object(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "readLooseObject expects (gitDir, oid)");

    std::string git_dir;
    std::string oid;
    if (!napi::read_utf8(env, argv[0], &git_dir) || !napi::read_utf8(env, argv[1], &oid)) return nullptr;
    try {
        return serialize_git_object(env, read_loose_object(git_dir, oid));
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

napi_value fn_read_pack_object(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "readPackObject expects (gitDir, oid)");

    std::string git_dir;
    std::string oid;
    if (!napi::read_utf8(env, argv[0], &git_dir) || !napi::read_utf8(env, argv[1], &oid)) return nullptr;
    try {
        return serialize_git_object(env, read_pack_object(git_dir, oid));
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

napi_value fn_read_object(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "readObject expects (gitDir, oid)");

    std::string git_dir;
    std::string oid;
    if (!napi::read_utf8(env, argv[0], &git_dir) || !napi::read_utf8(env, argv[1], &oid)) return nullptr;
    try {
        return serialize_git_object(env, read_git_object(git_dir, oid));
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

napi_value fn_resolve_head(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "resolveHead expects (gitDir)");

    std::string path_arg;
    if (!napi::read_utf8(env, argv[0], &path_arg)) return nullptr;
    const auto res = resolve_head(path_arg);
    napi_value obj = napi::make_object(env);
    if (obj == nullptr) return nullptr;
    if (!napi::set_named(env, obj, "oid", make_nullable_string(env, res.oid))) return nullptr;
    if (!napi::set_named(env, obj, "ref", make_nullable_string(env, res.ref))) return nullptr;
    if (!napi::set_named(env, obj, "branch", make_nullable_string(env, res.branch))) return nullptr;
    if (!napi::set_named(env, obj, "detached", napi::make_bool(env, res.detached))) return nullptr;
    return obj;
}

napi_value fn_inspect_local_repo(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "inspectLocalRepo expects (repoDir)");

    std::string repo_dir;
    if (!napi::read_utf8(env, argv[0], &repo_dir)) return nullptr;
    try {
        const auto res = inspect_local_repo(repo_dir);
        napi_value obj = napi::make_object(env);
        if (obj == nullptr) return nullptr;
        if (!napi::set_named(env, obj, "isRepo", napi::make_bool(env, res.is_repo))) return nullptr;
        if (!napi::set_named(env, obj, "gitDir", make_nullable_string(env, res.git_dir))) return nullptr;
        if (!napi::set_named(env, obj, "headOid", make_nullable_string(env, res.head_oid))) return nullptr;
        if (!napi::set_named(env, obj, "ref", make_nullable_string(env, res.ref))) return nullptr;
        if (!napi::set_named(env, obj, "branch", make_nullable_string(env, res.branch))) return nullptr;
        if (!napi::set_named(env, obj, "detached", napi::make_bool(env, res.detached))) return nullptr;
        if (res.head_commit.has_value()) {
            if (!napi::set_named(env, obj, "commit", serialize_parsed_commit(env, *res.head_commit))) return nullptr;
        } else {
            napi_value nul = nullptr;
            napi_get_null(env, &nul);
            if (!napi::set_named(env, obj, "commit", nul)) return nullptr;
        }
        return obj;
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

napi_value fn_read_log(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "readLog expects (repoDir, maxCount?)");

    std::string repo_dir;
    if (!napi::read_utf8(env, argv[0], &repo_dir)) return nullptr;
    size_t max_count = 50;
    if (argc >= 2) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, argv[1], &vt);
        if (vt == napi_number) {
            int64_t raw = 50;
            napi_get_value_int64(env, argv[1], &raw);
            max_count = raw > 0 ? static_cast<size_t>(raw) : 0;
        }
    }
    try {
        const auto commits = read_commit_log(repo_dir, max_count);
        napi_value arr = nullptr;
        if (!napi::check_status(env, napi_create_array_with_length(env, commits.size(), &arr), "create log array")) {
            return nullptr;
        }
        for (size_t i = 0; i < commits.size(); ++i) {
            napi_set_element(env, arr, static_cast<uint32_t>(i), serialize_parsed_commit(env, commits[i]));
        }
        return arr;
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

// ---------------------------------------------------------------------------
// Async S3 verify & pack operations
// ---------------------------------------------------------------------------

struct InspectPacksWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    S3ShadowPaths paths;
    std::vector<S3KnownObject> known_objects;
    std::vector<S3PendingPackPair> pending_pairs;
    S3InspectPacksResult result;
    std::string err_code;
    std::string err_msg;
};

napi_value fn_verify_s3_inspect_packs_async(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "verifyS3InspectPacksAsync expects payload");

    auto work = std::make_unique<InspectPacksWork>();
    napi_value paths_val = nullptr;
    napi_value known_val = nullptr;
    napi_value pending_val = nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, argv[0], "paths", &paths_val), "get paths")) return nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, argv[0], "knownObjects", &known_val), "get knownObjects")) return nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, argv[0], "pendingPairs", &pending_val), "get pendingPairs")) return nullptr;

    if (!read_shadow_paths(env, paths_val, &work->paths)) return nullptr;
    if (!read_known_objects(env, known_val, &work->known_objects)) return nullptr;

    uint32_t pending_len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, pending_val, &pending_len), "pending length")) return nullptr;
    work->pending_pairs.reserve(pending_len);
    for (uint32_t i = 0; i < pending_len; ++i) {
        napi_value item = nullptr;
        napi_get_element(env, pending_val, i, &item);
        S3PendingPackPair pair;
        if (!get_named_string(env, item, "name", &pair.name)
            || !get_named_string(env, item, "packFile", &pair.pack_file)
            || !get_named_string(env, item, "indexFile", &pair.index_file)
            || !get_named_string(env, item, "packStatSig", &pair.pack_stat_sig, false)
            || !get_named_string(env, item, "indexStatSig", &pair.index_stat_sig, false)) {
            return nullptr;
        }
        work->pending_pairs.push_back(std::move(pair));
    }

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &work->deferred, &promise), "create promise")) return nullptr;

    napi_value resource_name = napi::make_string(env, "luker_native_s3_inspect_packs");
    InspectPacksWork* raw = work.release();
    auto execute = [](napi_env /* env */, void* data) {
        auto* ctx = static_cast<InspectPacksWork*>(data);
        try {
            ctx->result = s3_inspect_packs(ctx->paths, ctx->known_objects, ctx->pending_pairs);
        } catch (const SyncGitError& err) {
            ctx->err_code = err.code;
            ctx->err_msg = err.what();
        } catch (const std::exception& err) {
            ctx->err_code = "S3_PACK_INVALID";
            ctx->err_msg = err.what();
        }
    };
    auto complete = [](napi_env env, napi_status status, void* data) {
        std::unique_ptr<InspectPacksWork> ctx(static_cast<InspectPacksWork*>(data));
        if (status != napi_ok) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, "ASYNC_CANCELLED", "Async work cancelled"));
        } else if (!ctx->err_msg.empty()) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, ctx->err_code, ctx->err_msg));
        } else {
            napi_value out = napi::make_object(env);
            napi_value verified_arr = nullptr;
            napi_create_array_with_length(env, ctx->result.verified.size(), &verified_arr);
            for (size_t i = 0; i < ctx->result.verified.size(); ++i) {
                const auto& v = ctx->result.verified[i];
                napi_value entry = napi::make_object(env);
                napi::set_named(env, entry, "name", napi::make_string(env, v.name));
                napi::set_named(env, entry, "filename", napi::make_string(env, v.filename));
                napi::set_named(env, entry, "packFile", napi::make_string(env, v.pack_file));
                napi::set_named(env, entry, "indexFile", napi::make_string(env, v.index_file));
                napi::set_named(env, entry, "packStatSig", napi::make_string(env, v.pack_stat_sig));
                napi::set_named(env, entry, "indexStatSig", napi::make_string(env, v.index_stat_sig));
                napi::set_named(env, entry, "packSize", make_uint64_number(env, v.pack_size));
                napi::set_named(env, entry, "checksum", napi::make_string(env, v.checksum));
                napi::set_named(env, entry, "objects", make_oid_offset_array(env, v.objects));
                napi::set_named(env, entry, "externalPackDeps", make_string_array(env, v.external_pack_deps));
                napi::set_named(env, entry, "externalLooseDeps", make_string_pair_array(env, v.external_loose_deps));
                napi_set_element(env, verified_arr, static_cast<uint32_t>(i), entry);
            }

            napi_value failed_arr = nullptr;
            napi_create_array_with_length(env, ctx->result.failed.size(), &failed_arr);
            for (size_t i = 0; i < ctx->result.failed.size(); ++i) {
                const auto& f = ctx->result.failed[i];
                napi_value entry = napi::make_object(env);
                napi::set_named(env, entry, "name", napi::make_string(env, f.name));
                napi::set_named(env, entry, "indexFile", napi::make_string(env, f.index_file));
                napi::set_named(env, entry, "packFile", napi::make_string(env, f.pack_file));
                napi_value err_obj = napi::make_object(env);
                napi::set_named(env, err_obj, "name", napi::make_string(env, f.error_name));
                napi::set_named(env, err_obj, "message", napi::make_string(env, f.error_message));
                if (!f.error_code.empty()) {
                    napi::set_named(env, err_obj, "code", napi::make_string(env, f.error_code));
                }
                napi::set_named(env, entry, "error", err_obj);
                napi_set_element(env, failed_arr, static_cast<uint32_t>(i), entry);
            }

            napi::set_named(env, out, "verified", verified_arr);
            napi::set_named(env, out, "failed", failed_arr);
            napi_resolve_deferred(env, ctx->deferred, out);
        }
        napi_delete_async_work(env, ctx->work);
    };

    if (!napi::check_status(env, napi_create_async_work(env, nullptr, resource_name, execute, complete, raw, &raw->work),
                            "napi_create_async_work")) {
        delete raw;
        return nullptr;
    }
    napi_queue_async_work(env, raw->work);
    return promise;
}

struct VerifyClosuresWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::string git_dir;
    std::vector<std::string> oids;
    int64_t generation = 0;
    S3VerifyClosuresResult result;
    std::string err_code;
    std::string err_msg;
};

napi_value fn_verify_s3_closures_async(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "verifyS3ClosuresAsync expects payload");

    auto work = std::make_unique<VerifyClosuresWork>();
    if (!get_named_string(env, argv[0], "gitDir", &work->git_dir)) return nullptr;

    napi_value oids_val = nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, argv[0], "oids", &oids_val), "get oids")) return nullptr;
    uint32_t oids_len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, oids_val, &oids_len), "oids length")) return nullptr;
    work->oids.reserve(oids_len);
    for (uint32_t i = 0; i < oids_len; ++i) {
        napi_value elem = nullptr;
        napi_get_element(env, oids_val, i, &elem);
        std::string oid;
        if (!napi::read_utf8(env, elem, &oid)) return nullptr;
        work->oids.push_back(std::move(oid));
    }

    napi_value gen_val = nullptr;
    if (napi_get_named_property(env, argv[0], "generation", &gen_val) == napi_ok) {
        napi_valuetype vt = napi_undefined;
        napi_typeof(env, gen_val, &vt);
        if (vt == napi_number) {
            napi_get_value_int64(env, gen_val, &work->generation);
        }
    }

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &work->deferred, &promise), "create promise")) return nullptr;

    napi_value resource_name = napi::make_string(env, "luker_native_s3_verify_closures");
    VerifyClosuresWork* raw = work.release();
    auto execute = [](napi_env /* env */, void* data) {
        auto* ctx = static_cast<VerifyClosuresWork*>(data);
        try {
            ctx->result = s3_verify_closures(ctx->git_dir, ctx->oids, ctx->generation);
        } catch (const SyncGitError& err) {
            ctx->err_code = err.code;
            ctx->err_msg = err.what();
        } catch (const std::exception& err) {
            ctx->err_code = "S3_VERIFY_FAILED";
            ctx->err_msg = err.what();
        }
    };
    auto complete = [](napi_env env, napi_status status, void* data) {
        std::unique_ptr<VerifyClosuresWork> ctx(static_cast<VerifyClosuresWork*>(data));
        if (status != napi_ok) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, "ASYNC_CANCELLED", "Async work cancelled"));
        } else if (!ctx->err_msg.empty()) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, ctx->err_code, ctx->err_msg));
        } else {
            napi_value out = napi::make_object(env);
            napi::set_named(env, out, "ok", napi::make_bool(env, ctx->result.ok));
            if (ctx->result.ok) {
                napi::set_named(env, out, "newlyVerifiedCommits",
                                make_string_array(env, ctx->result.newly_verified_commits));
                napi::set_named(env, out, "newLooseStats",
                                make_string_pair_array(env, ctx->result.new_loose_stats));
            }
            napi_resolve_deferred(env, ctx->deferred, out);
        }
        napi_delete_async_work(env, ctx->work);
    };

    if (!napi::check_status(env, napi_create_async_work(env, nullptr, resource_name, execute, complete, raw, &raw->work),
                            "napi_create_async_work")) {
        delete raw;
        return nullptr;
    }
    napi_queue_async_work(env, raw->work);
    return promise;
}

struct PreparePackWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    S3ShadowPaths paths;
    std::string q_root;
    std::vector<uint8_t> pack_bytes;
    std::vector<S3KnownObject> known_objects;
    S3PreparePackResult result;
    std::string err_code;
    std::string err_msg;
};

napi_value fn_prepare_s3_pack_async(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "prepareS3PackAsync expects payload");

    auto work = std::make_unique<PreparePackWork>();
    napi_value paths_val = nullptr;
    napi_value pack_val = nullptr;
    napi_value known_val = nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, argv[0], "paths", &paths_val), "get paths")) return nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, argv[0], "pack", &pack_val), "get pack")) return nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, argv[0], "knownObjects", &known_val), "get knownObjects")) return nullptr;

    if (!read_shadow_paths(env, paths_val, &work->paths)) return nullptr;
    if (!get_named_string(env, argv[0], "qRoot", &work->q_root)) return nullptr;
    if (!read_known_objects(env, known_val, &work->known_objects)) return nullptr;

    std::span<const uint8_t> pack_view;
    if (!read_bytes_view(env, pack_val, &pack_view)) return nullptr;
    work->pack_bytes.assign(pack_view.begin(), pack_view.end());

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &work->deferred, &promise), "create promise")) return nullptr;

    napi_value resource_name = napi::make_string(env, "luker_native_s3_prepare_pack");
    PreparePackWork* raw = work.release();
    auto execute = [](napi_env /* env */, void* data) {
        auto* ctx = static_cast<PreparePackWork*>(data);
        try {
            ctx->result = s3_prepare_incoming_pack_bytes(
                ctx->paths,
                ctx->q_root,
                ctx->pack_bytes,
                ctx->known_objects
            );
        } catch (const SyncGitError& err) {
            ctx->err_code = err.code;
            ctx->err_msg = err.what();
        } catch (const std::exception& err) {
            ctx->err_code = "S3_PACK_INVALID";
            ctx->err_msg = err.what();
        }
    };
    auto complete = [](napi_env env, napi_status status, void* data) {
        std::unique_ptr<PreparePackWork> ctx(static_cast<PreparePackWork*>(data));
        if (status != napi_ok) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, "ASYNC_CANCELLED", "Async work cancelled"));
        } else if (!ctx->err_msg.empty()) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, ctx->err_code, ctx->err_msg));
        } else {
            napi_value out = napi::make_object(env);
            napi::set_named(env, out, "filename", napi::make_string(env, ctx->result.filename));
            napi::set_named(env, out, "checksum", napi::make_string(env, ctx->result.checksum));
            napi::set_named(env, out, "packSize", make_uint64_number(env, ctx->result.pack_size));
            napi::set_named(env, out, "objects", make_oid_offset_array(env, ctx->result.objects));
            napi::set_named(env, out, "externalPackDeps", make_string_array(env, ctx->result.external_pack_deps));
            napi::set_named(env, out, "externalLooseDeps",
                            make_string_pair_array(env, ctx->result.external_loose_deps));
            napi::set_named(env, out, "candidatePackPath",
                            napi::make_string(env, ctx->result.candidate_pack_path));
            napi::set_named(env, out, "candidateIndexPath",
                            napi::make_string(env, ctx->result.candidate_index_path));
            napi_resolve_deferred(env, ctx->deferred, out);
        }
        napi_delete_async_work(env, ctx->work);
    };

    if (!napi::check_status(env, napi_create_async_work(env, nullptr, resource_name, execute, complete, raw, &raw->work),
                            "napi_create_async_work")) {
        delete raw;
        return nullptr;
    }
    napi_queue_async_work(env, raw->work);
    return promise;
}

struct PackObjectsWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::string git_dir;
    std::string oid;
    std::string remote_oid;
    S3PackObjectsResult result;
    std::string err_code;
    std::string err_msg;
};

napi_value fn_pack_s3_objects_async(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "packS3ObjectsAsync expects payload");

    auto work = std::make_unique<PackObjectsWork>();
    if (!get_named_string(env, argv[0], "gitDir", &work->git_dir)) return nullptr;
    if (!get_named_string(env, argv[0], "oid", &work->oid)) return nullptr;
    if (!get_named_string(env, argv[0], "remoteOid", &work->remote_oid, false)) return nullptr;

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &work->deferred, &promise), "create promise")) return nullptr;

    napi_value resource_name = napi::make_string(env, "luker_native_s3_pack_objects");
    PackObjectsWork* raw = work.release();
    auto execute = [](napi_env /* env */, void* data) {
        auto* ctx = static_cast<PackObjectsWork*>(data);
        try {
            ctx->result = s3_pack_objects_for_s3(ctx->git_dir, ctx->oid, ctx->remote_oid);
        } catch (const SyncGitError& err) {
            ctx->err_code = err.code;
            ctx->err_msg = err.what();
        } catch (const std::exception& err) {
            ctx->err_code = "S3_PACK_FAILED";
            ctx->err_msg = err.what();
        }
    };
    auto complete = [](napi_env env, napi_status status, void* data) {
        std::unique_ptr<PackObjectsWork> ctx(static_cast<PackObjectsWork*>(data));
        if (status != napi_ok) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, "ASYNC_CANCELLED", "Async work cancelled"));
        } else if (!ctx->err_msg.empty()) {
            napi_reject_deferred(env, ctx->deferred, make_coded_error(env, ctx->err_code, ctx->err_msg));
        } else {
            napi_value out = napi::make_object(env);
            napi::set_named(env, out, "empty", napi::make_bool(env, ctx->result.empty));
            if (!ctx->result.empty) {
                napi::set_named(env, out, "packfile", make_buffer_copy(env, ctx->result.packfile));
            }
            napi_resolve_deferred(env, ctx->deferred, out);
        }
        napi_delete_async_work(env, ctx->work);
    };

    if (!napi::check_status(env, napi_create_async_work(env, nullptr, resource_name, execute, complete, raw, &raw->work),
                            "napi_create_async_work")) {
        delete raw;
        return nullptr;
    }
    napi_queue_async_work(env, raw->work);
    return promise;
}

napi_value fn_evict_s3_closure_cache(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 1) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "evictS3ClosureCache expects (gitDir)");

    std::string git_dir;
    if (!napi::read_utf8(env, argv[0], &git_dir)) return nullptr;
    s3_evict_closure_cache(git_dir);
    napi_value out = napi::make_object(env);
    napi::set_named(env, out, "ok", napi::make_bool(env, true));
    return out;
}

napi_value fn_assert_s3_safe_path(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "cb_info")) return nullptr;
    if (argc < 2) return napi::throw_type_error(env, "ERR_MISSING_ARGS", "assertS3SafePath expects (paths, target)");

    S3ShadowPaths paths;
    std::string target;
    if (!read_shadow_paths(env, argv[0], &paths) || !napi::read_utf8(env, argv[1], &target)) return nullptr;
    try {
        assert_s3_safe_path(paths, target);
        napi_value undef = nullptr;
        napi_get_undefined(env, &undef);
        return undef;
    } catch (const SyncGitError& err) {
        return throw_coded_error(env, err.code, err.what());
    }
}

}  // namespace

bool register_sync_git_module(napi_env env, napi_value root_exports) {
    napi_value git_ns = napi::make_object(env);
    if (git_ns == nullptr) return false;

    if (!napi::set_named_function(env, git_ns, "sha256", fn_sha256)) return false;
    if (!napi::set_named_function(env, git_ns, "sha256File", fn_sha256_file)) return false;
    if (!napi::set_named_function(env, git_ns, "sha256FilesAsync", fn_sha256_files_async)) return false;
    if (!napi::set_named_function(env, git_ns, "sha1", fn_sha1)) return false;
    if (!napi::set_named_function(env, git_ns, "gitObjectHash", fn_git_object_hash)) return false;
    if (!napi::set_named_function(env, git_ns, "zlibDeflate", fn_zlib_deflate)) return false;
    if (!napi::set_named_function(env, git_ns, "zlibInflate", fn_zlib_inflate)) return false;
    if (!napi::set_named_function(env, git_ns, "gzipDeflate", fn_gzip_deflate)) return false;
    if (!napi::set_named_function(env, git_ns, "gzipInflate", fn_gzip_inflate)) return false;

    if (!napi::set_named_function(env, git_ns, "readLooseObject", fn_read_loose_object)) return false;
    if (!napi::set_named_function(env, git_ns, "readPackObject", fn_read_pack_object)) return false;
    if (!napi::set_named_function(env, git_ns, "readObject", fn_read_object)) return false;
    if (!napi::set_named_function(env, git_ns, "resolveHead", fn_resolve_head)) return false;
    if (!napi::set_named_function(env, git_ns, "inspectLocalRepo", fn_inspect_local_repo)) return false;
    if (!napi::set_named_function(env, git_ns, "readLog", fn_read_log)) return false;

    if (!napi::set_named_function(env, git_ns, "verifyS3InspectPacksAsync", fn_verify_s3_inspect_packs_async)) return false;
    if (!napi::set_named_function(env, git_ns, "verifyS3ClosuresAsync", fn_verify_s3_closures_async)) return false;
    if (!napi::set_named_function(env, git_ns, "prepareS3PackAsync", fn_prepare_s3_pack_async)) return false;
    if (!napi::set_named_function(env, git_ns, "packS3ObjectsAsync", fn_pack_s3_objects_async)) return false;
    if (!napi::set_named_function(env, git_ns, "evictS3ClosureCache", fn_evict_s3_closure_cache)) return false;
    if (!napi::set_named_function(env, git_ns, "assertS3SafePath", fn_assert_s3_safe_path)) return false;

    if (!napi::set_named(env, root_exports, "git", git_ns)) return false;
    return git_engine_available();
}

}  // namespace luker::native

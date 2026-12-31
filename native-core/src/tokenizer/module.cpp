#include "luker_native/modules.hpp"
#include "luker_native/napi_helpers.hpp"
#include "bpe_engine.hpp"
#include "hf_bpe_engine.hpp"
#include "sentencepiece_engine.hpp"

#include <cstdint>
#include <cstring>
#include <exception>
#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace luker::native {

namespace {

using tokenizer::BpeEngine;
using tokenizer::HfBpeEngine;
using tokenizer::SentencePieceEngine;
using tokenizer::SpecialTokenPolicy;

constexpr napi_type_tag kBpeTokenizerTypeTag = {0x4c554b4552544f4bull, 0x4250455f454e4731ull};
constexpr napi_type_tag kSpTokenizerTypeTag = {0x4c554b4552544f4bull, 0x53504d5f454e4731ull};
constexpr napi_type_tag kHfBpeTokenizerTypeTag = {0x4c554b4552544f4bull, 0x4846425045454e47ull};

struct BpeHandle {
    std::shared_ptr<const BpeEngine> engine;
    int64_t accounted_bytes = 0;
};

struct HfBpeHandle {
    std::shared_ptr<const HfBpeEngine> engine;
    int64_t accounted_bytes = 0;
};

struct SpHandle {
    std::shared_ptr<const SentencePieceEngine> engine;
    int64_t accounted_bytes = 0;
};

template <typename HandleT>
void release_handle_engine(napi_env env, HandleT* handle) noexcept {
    if (handle == nullptr) return;
    handle->engine.reset();
    if (handle->accounted_bytes > 0) {
        napi::adjust_external_memory(env, -handle->accounted_bytes);
        handle->accounted_bytes = 0;
    }
}

void finalize_bpe_handle(napi_env env, void* data, void* /* hint */) {
    auto* handle = static_cast<BpeHandle*>(data);
    release_handle_engine(env, handle);
    delete handle;
}

void finalize_hf_bpe_handle(napi_env env, void* data, void* /* hint */) {
    auto* handle = static_cast<HfBpeHandle*>(data);
    release_handle_engine(env, handle);
    delete handle;
}

void finalize_sp_handle(napi_env env, void* data, void* /* hint */) {
    auto* handle = static_cast<SpHandle*>(data);
    release_handle_engine(env, handle);
    delete handle;
}

bool read_uint32_sequence(napi_env env, napi_value val, std::vector<uint32_t>* out) {
    out->clear();
    bool is_ta = false;
    if (!napi::check_status(env, napi_is_typedarray(env, val, &is_ta), "napi_is_typedarray")) {
        return false;
    }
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
        if (type == napi_uint32_array) {
            out->resize(length);
            if (length > 0) std::memcpy(out->data(), data, length * sizeof(uint32_t));
            return true;
        }
        if (type == napi_int32_array) {
            out->resize(length);
            const auto* src = static_cast<const int32_t*>(data);
            for (size_t i = 0; i < length; ++i) {
                if (src[i] < 0) {
                    napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "Token ID must be non-negative");
                    return false;
                }
                (*out)[i] = static_cast<uint32_t>(src[i]);
            }
            return true;
        }
    }

    bool is_arr = false;
    if (!napi::check_status(env, napi_is_array(env, val, &is_arr), "napi_is_array")) {
        return false;
    }
    if (!is_arr) {
        napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "Expected Uint32Array, Int32Array, or Array of token IDs");
        return false;
    }
    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, val, &len), "napi_get_array_length")) {
        return false;
    }
    out->resize(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, val, i, &elem), "napi_get_element")) {
            return false;
        }
        int64_t num = 0;
        if (!napi::check_status(env, napi_get_value_int64(env, elem, &num), "napi_get_value_int64")) {
            return false;
        }
        if (num < 0 || num > 0xFFFFFFFFll) {
            napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "Token ID out of uint32 range");
            return false;
        }
        (*out)[i] = static_cast<uint32_t>(num);
    }
    return true;
}

bool read_int32_sequence(napi_env env, napi_value val, std::vector<int32_t>* out) {
    out->clear();
    bool is_ta = false;
    if (!napi::check_status(env, napi_is_typedarray(env, val, &is_ta), "napi_is_typedarray")) {
        return false;
    }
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
        if (type == napi_int32_array) {
            out->resize(length);
            if (length > 0) std::memcpy(out->data(), data, length * sizeof(int32_t));
            return true;
        }
        if (type == napi_uint32_array) {
            out->resize(length);
            const auto* src = static_cast<const uint32_t*>(data);
            for (size_t i = 0; i < length; ++i) {
                if (src[i] > 0x7FFFFFFFu) {
                    napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "Token ID out of int32 range");
                    return false;
                }
                (*out)[i] = static_cast<int32_t>(src[i]);
            }
            return true;
        }
    }

    bool is_arr = false;
    if (!napi::check_status(env, napi_is_array(env, val, &is_arr), "napi_is_array")) {
        return false;
    }
    if (!is_arr) {
        napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "Expected Array or TypedArray of token IDs");
        return false;
    }
    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, val, &len), "napi_get_array_length")) {
        return false;
    }
    out->resize(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, val, i, &elem), "napi_get_element")) {
            return false;
        }
        int32_t num = 0;
        if (!napi::check_status(env, napi_get_value_int32(env, elem, &num), "napi_get_value_int32")) {
            return false;
        }
        (*out)[i] = num;
    }
    return true;
}

napi_value make_uint32_typedarray(napi_env env, const std::vector<uint32_t>& values) {
    void* buf_data = nullptr;
    napi_value ab = nullptr;
    const size_t byte_len = values.size() * sizeof(uint32_t);
    if (!napi::check_status(env, napi_create_arraybuffer(env, byte_len, &buf_data, &ab), "napi_create_arraybuffer")) {
        return nullptr;
    }
    if (byte_len > 0) {
        std::memcpy(buf_data, values.data(), byte_len);
    }
    napi_value ta = nullptr;
    if (!napi::check_status(
            env,
            napi_create_typedarray(env, napi_uint32_array, values.size(), ab, 0, &ta),
            "napi_create_typedarray")) {
        return nullptr;
    }
    return ta;
}

napi_value make_uint8_typedarray(napi_env env, const std::vector<uint8_t>& values) {
    void* buf_data = nullptr;
    napi_value ab = nullptr;
    const size_t byte_len = values.size();
    if (!napi::check_status(env, napi_create_arraybuffer(env, byte_len, &buf_data, &ab), "napi_create_arraybuffer")) {
        return nullptr;
    }
    if (byte_len > 0) {
        std::memcpy(buf_data, values.data(), byte_len);
    }
    napi_value ta = nullptr;
    if (!napi::check_status(
            env,
            napi_create_typedarray(env, napi_uint8_array, values.size(), ab, 0, &ta),
            "napi_create_typedarray")) {
        return nullptr;
    }
    return ta;
}

bool parse_special_arg(
    napi_env env,
    napi_value val,
    bool* is_all,
    std::unordered_set<std::string>* tokens_out) {
    *is_all = false;
    tokens_out->clear();
    if (val == nullptr) {
        return true;
    }
    napi_valuetype vt = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &vt), "napi_typeof")) {
        return false;
    }
    if (vt == napi_undefined || vt == napi_null) {
        return true;
    }
    if (vt == napi_string) {
        std::string s;
        if (!napi::read_utf8(env, val, &s)) return false;
        if (s == "all") {
            *is_all = true;
            return true;
        }
        napi::throw_type_error(
            env,
            "LUKER_TOKENIZER_INVALID_ARG",
            "Special token specification string must be 'all'");
        return false;
    }

    // Convert Array or Set (via Array.from) to string elements.
    bool is_arr = false;
    if (!napi::check_status(env, napi_is_array(env, val, &is_arr), "napi_is_array")) {
        return false;
    }
    napi_value arr_val = val;
    if (!is_arr) {
        napi_value global = nullptr;
        napi_value array_ctor = nullptr;
        napi_value array_from = nullptr;
        if (!napi::check_status(env, napi_get_global(env, &global), "napi_get_global") ||
            !napi::check_status(env, napi_get_named_property(env, global, "Array", &array_ctor), "get Array") ||
            !napi::check_status(env, napi_get_named_property(env, array_ctor, "from", &array_from), "get Array.from")) {
            return false;
        }
        napi_value args[1] = {val};
        if (!napi::check_status(env, napi_call_function(env, array_ctor, array_from, 1, args, &arr_val), "Array.from")) {
            return false;
        }
    }

    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, arr_val, &len), "napi_get_array_length")) {
        return false;
    }
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, arr_val, i, &elem), "napi_get_element")) {
            return false;
        }
        std::string s;
        if (!napi::read_utf8(env, elem, &s)) return false;
        tokens_out->insert(std::move(s));
    }
    return true;
}

BpeHandle* unwrap_bpe(napi_env env, napi_value this_arg) {
    auto* handle = napi::unwrap_typed<BpeHandle>(env, this_arg, kBpeTokenizerTypeTag, "BpeTokenizer");
    if (handle == nullptr) {
        return nullptr;
    }
    if (!handle->engine) {
        napi::throw_error(env, "LUKER_TOKENIZER_FREED", "BPE tokenizer instance has been freed");
        return nullptr;
    }
    return handle;
}

SpHandle* unwrap_sp(napi_env env, napi_value this_arg) {
    auto* handle = napi::unwrap_typed<SpHandle>(env, this_arg, kSpTokenizerTypeTag, "SentencePieceTokenizer");
    if (handle == nullptr) {
        return nullptr;
    }
    if (!handle->engine) {
        napi::throw_error(env, "LUKER_TOKENIZER_FREED", "SentencePiece tokenizer instance has been freed");
        return nullptr;
    }
    return handle;
}

// ---------------------------------------------------------------------------
// BPE Tokenizer N-API methods
// ---------------------------------------------------------------------------
napi_value bpe_encode_ordinary(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    BpeHandle* handle = unwrap_bpe(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "encode_ordinary requires a text string");
    }
    std::string text;
    if (!napi::read_utf8(env, args[0], &text)) return nullptr;
    try {
        const auto ids = handle->engine->encode_ordinary(text);
        return make_uint32_typedarray(env, ids);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value bpe_count_ordinary(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    BpeHandle* handle = unwrap_bpe(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "count_ordinary requires a text string");
    }
    std::string text;
    if (!napi::read_utf8(env, args[0], &text)) return nullptr;
    try {
        const size_t count = handle->engine->count_ordinary(text);
        napi_value out = nullptr;
        if (!napi::check_status(env, napi_create_int64(env, static_cast<int64_t>(count), &out), "napi_create_int64")) {
            return nullptr;
        }
        return out;
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value bpe_encode(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3] = {nullptr, nullptr, nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    BpeHandle* handle = unwrap_bpe(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "encode requires a text string");
    }
    std::string text;
    if (!napi::read_utf8(env, args[0], &text)) return nullptr;

    napi_valuetype t1 = napi_undefined;
    napi_valuetype t2 = napi_undefined;
    if (argc >= 2 && args[1] != nullptr) {
        if (!napi::check_status(env, napi_typeof(env, args[1], &t1), "napi_typeof(allowed)")) return nullptr;
    }
    if (argc >= 3 && args[2] != nullptr) {
        if (!napi::check_status(env, napi_typeof(env, args[2], &t2), "napi_typeof(disallowed)")) return nullptr;
    }

    // Match tiktoken: when neither allowedSpecial nor disallowedSpecial is supplied,
    // default allowed=[], disallowed='all' ONLY if caller explicitly invokes encode()
    // with tiktoken semantics; however adapter passes encode_ordinary when both undefined.
    // Match standard tiktoken.encode(text, allowed=[], disallowed='all') directly here!
    SpecialTokenPolicy policy;
    if (t1 != napi_undefined && t1 != napi_null) {
        if (!parse_special_arg(env, args[1], &policy.allow_all, &policy.allowed)) return nullptr;
    }
    if (t2 == napi_undefined) {
        policy.disallow_all = true;
    } else if (t2 != napi_null) {
        if (!parse_special_arg(env, args[2], &policy.disallow_all, &policy.disallowed)) return nullptr;
    }

    try {
        const auto ids = handle->engine->encode(text, policy);
        return make_uint32_typedarray(env, ids);
    } catch (const tokenizer::DisallowedSpecialTokenError& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_DISALLOWED_SPECIAL", ex.what());
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value bpe_decode(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    BpeHandle* handle = unwrap_bpe(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "decode requires a token sequence");
    }
    std::vector<uint32_t> tokens;
    if (!read_uint32_sequence(env, args[0], &tokens)) return nullptr;
    try {
        const auto bytes = handle->engine->decode(tokens.data(), tokens.size());
        return make_uint8_typedarray(env, bytes);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value bpe_free(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    size_t argc = 0;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* handle = napi::unwrap_typed<BpeHandle>(env, this_arg, kBpeTokenizerTypeTag, "BpeTokenizer");
    if (handle == nullptr) {
        return nullptr;
    }
    release_handle_engine(env, handle);
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value create_bpe_tokenizer(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4] = {nullptr, nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 4) {
        return napi::throw_type_error(
            env,
            "LUKER_TOKENIZER_INVALID_ARG",
            "createBpeTokenizer(encodingName, bpeRanks, specialTokens, patStr) requires 4 arguments");
    }

    std::string encoding_name;
    std::string bpe_ranks;
    std::string pat_str;
    if (!napi::read_utf8(env, args[0], &encoding_name)) return nullptr;
    if (!napi::read_utf8(env, args[1], &bpe_ranks)) return nullptr;
    if (!napi::read_utf8(env, args[3], &pat_str)) return nullptr;

    std::unordered_map<std::string, uint32_t> special_tokens;
    napi_valuetype st_type = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, args[2], &st_type), "napi_typeof(specialTokens)")) {
        return nullptr;
    }
    if (st_type == napi_object) {
        napi_value keys = nullptr;
        if (!napi::check_status(env, napi_get_property_names(env, args[2], &keys), "napi_get_property_names")) {
            return nullptr;
        }
        uint32_t klen = 0;
        if (!napi::check_status(env, napi_get_array_length(env, keys, &klen), "napi_get_array_length")) {
            return nullptr;
        }
        for (uint32_t i = 0; i < klen; ++i) {
            napi_value key_val = nullptr;
            napi_value num_val = nullptr;
            if (!napi::check_status(env, napi_get_element(env, keys, i, &key_val), "napi_get_element")) return nullptr;
            if (!napi::check_status(env, napi_get_property(env, args[2], key_val, &num_val), "napi_get_property")) return nullptr;
            std::string key;
            uint32_t id = 0;
            if (!napi::read_utf8(env, key_val, &key)) return nullptr;
            if (!napi::check_status(env, napi_get_value_uint32(env, num_val, &id), "napi_get_value_uint32")) return nullptr;
            special_tokens.emplace(std::move(key), id);
        }
    }

    std::shared_ptr<const BpeEngine> engine;
    try {
        if (!encoding_name.empty()) {
            engine = BpeEngine::get_or_create_cached(encoding_name, bpe_ranks, special_tokens, pat_str);
        } else {
            engine = BpeEngine::create(encoding_name, bpe_ranks, special_tokens, pat_str);
        }
    } catch (const tokenizer::UnsupportedTokenizerError& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_UNSUPPORTED", ex.what());
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_INIT_ERROR", ex.what());
    }

    napi_value obj = napi::make_object(env);
    if (!obj) return nullptr;
    const int64_t ext_bytes = static_cast<int64_t>(sizeof(BpeHandle))
        + (engine.use_count() == 1 ? static_cast<int64_t>(engine->estimated_memory_bytes()) : 0);
    auto* handle = new BpeHandle{std::move(engine), ext_bytes};
    if (!napi::wrap_typed(env, obj, handle, finalize_bpe_handle, kBpeTokenizerTypeTag, ext_bytes)) {
        delete handle;
        return nullptr;
    }
    if (!napi::set_named_function(env, obj, "encode", bpe_encode)) return nullptr;
    if (!napi::set_named_function(env, obj, "encode_ordinary", bpe_encode_ordinary)) return nullptr;
    if (!napi::set_named_function(env, obj, "count_ordinary", bpe_count_ordinary)) return nullptr;
    if (!napi::set_named_function(env, obj, "decode", bpe_decode)) return nullptr;
    if (!napi::set_named_function(env, obj, "free", bpe_free)) return nullptr;
    return obj;
}

// ---------------------------------------------------------------------------
// SentencePiece Tokenizer N-API methods
// ---------------------------------------------------------------------------
napi_value sp_encode_ids(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    SpHandle* handle = unwrap_sp(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "encodeIds requires a text string");
    }
    std::string text;
    if (!napi::read_utf8(env, args[0], &text)) return nullptr;
    try {
        const auto ids = handle->engine->encode_ids(text);
        napi_value arr = nullptr;
        if (!napi::check_status(env, napi_create_array_with_length(env, ids.size(), &arr), "napi_create_array_with_length")) {
            return nullptr;
        }
        for (size_t i = 0; i < ids.size(); ++i) {
            napi_value v = napi::make_int32(env, ids[i]);
            if (!v || !napi::check_status(env, napi_set_element(env, arr, static_cast<uint32_t>(i), v), "napi_set_element")) {
                return nullptr;
            }
        }
        return arr;
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value sp_encode_pieces(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    SpHandle* handle = unwrap_sp(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "encodePieces requires a text string");
    }
    std::string text;
    if (!napi::read_utf8(env, args[0], &text)) return nullptr;
    try {
        const auto pieces = handle->engine->encode_pieces(text);
        napi_value arr = nullptr;
        if (!napi::check_status(env, napi_create_array_with_length(env, pieces.size(), &arr), "napi_create_array_with_length")) {
            return nullptr;
        }
        for (size_t i = 0; i < pieces.size(); ++i) {
            napi_value v = napi::make_string(env, pieces[i]);
            if (!v || !napi::check_status(env, napi_set_element(env, arr, static_cast<uint32_t>(i), v), "napi_set_element")) {
                return nullptr;
            }
        }
        return arr;
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value sp_count_ids(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    SpHandle* handle = unwrap_sp(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "countIds requires a text string");
    }
    std::string text;
    if (!napi::read_utf8(env, args[0], &text)) return nullptr;
    try {
        const size_t count = handle->engine->count_ids(text);
        napi_value out = nullptr;
        if (!napi::check_status(env, napi_create_int64(env, static_cast<int64_t>(count), &out), "napi_create_int64")) {
            return nullptr;
        }
        return out;
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value sp_decode_ids(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    SpHandle* handle = unwrap_sp(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "decodeIds requires a token ID array");
    }
    std::vector<int32_t> ids;
    if (!read_int32_sequence(env, args[0], &ids)) return nullptr;
    try {
        const std::string text = handle->engine->decode_ids(ids.data(), ids.size());
        return napi::make_string(env, text);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value sp_free(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    size_t argc = 0;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* handle = napi::unwrap_typed<SpHandle>(env, this_arg, kSpTokenizerTypeTag, "SentencePieceTokenizer");
    if (handle == nullptr) {
        return nullptr;
    }
    release_handle_engine(env, handle);
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value create_sentencepiece_tokenizer(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(
            env,
            "LUKER_TOKENIZER_INVALID_ARG",
            "createSentencePieceTokenizer(modelPathOrBuffer) requires 1 argument");
    }

    napi_valuetype vt = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, args[0], &vt), "napi_typeof")) {
        return nullptr;
    }

    std::shared_ptr<const SentencePieceEngine> engine;
    try {
        if (vt == napi_string) {
            std::string model_path;
            if (!napi::read_utf8(env, args[0], &model_path)) return nullptr;
            engine = SentencePieceEngine::load_from_file(model_path);
        } else {
            bool is_buf = false;
            if (!napi::check_status(env, napi_is_buffer(env, args[0], &is_buf), "napi_is_buffer")) return nullptr;
            if (is_buf) {
                void* data = nullptr;
                size_t len = 0;
                if (!napi::check_status(env, napi_get_buffer_info(env, args[0], &data, &len), "napi_get_buffer_info")) {
                    return nullptr;
                }
                engine = SentencePieceEngine::load_from_bytes(static_cast<const uint8_t*>(data), len);
            } else {
                bool is_ta = false;
                if (!napi::check_status(env, napi_is_typedarray(env, args[0], &is_ta), "napi_is_typedarray")) {
                    return nullptr;
                }
                if (!is_ta) {
                    return napi::throw_type_error(
                        env,
                        "LUKER_TOKENIZER_INVALID_ARG",
                        "createSentencePieceTokenizer expects a file path string, Buffer, or Uint8Array");
                }
                napi_typedarray_type ta_type;
                size_t length = 0;
                void* data = nullptr;
                napi_value ab = nullptr;
                size_t byte_offset = 0;
                if (!napi::check_status(
                        env,
                        napi_get_typedarray_info(env, args[0], &ta_type, &length, &data, &ab, &byte_offset),
                        "napi_get_typedarray_info")) {
                    return nullptr;
                }
                if (ta_type != napi_uint8_array) {
                    return napi::throw_type_error(
                        env,
                        "LUKER_TOKENIZER_INVALID_ARG",
                        "createSentencePieceTokenizer typed array must be Uint8Array");
                }
                engine = SentencePieceEngine::load_from_bytes(static_cast<const uint8_t*>(data), length);
            }
        }
    } catch (const tokenizer::UnsupportedTokenizerError& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_UNSUPPORTED", ex.what());
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_INIT_ERROR", ex.what());
    }

    napi_value obj = napi::make_object(env);
    if (!obj) return nullptr;
    const int64_t ext_bytes = static_cast<int64_t>(sizeof(SpHandle))
        + (engine.use_count() == 1 ? static_cast<int64_t>(engine->estimated_memory_bytes()) : 0);
    auto* handle = new SpHandle{std::move(engine), ext_bytes};
    if (!napi::wrap_typed(env, obj, handle, finalize_sp_handle, kSpTokenizerTypeTag, ext_bytes)) {
        delete handle;
        return nullptr;
    }
    if (!napi::set_named_function(env, obj, "encodeIds", sp_encode_ids)) return nullptr;
    if (!napi::set_named_function(env, obj, "encodePieces", sp_encode_pieces)) return nullptr;
    if (!napi::set_named_function(env, obj, "countIds", sp_count_ids)) return nullptr;
    if (!napi::set_named_function(env, obj, "decodeIds", sp_decode_ids)) return nullptr;
    if (!napi::set_named_function(env, obj, "free", sp_free)) return nullptr;
    return obj;
}

// ---------------------------------------------------------------------------
// HuggingFace tokenizer.json BPE N-API bindings
// ---------------------------------------------------------------------------
HfBpeHandle* unwrap_hf_bpe_handle(napi_env env, napi_value this_arg) {
    auto* handle = napi::unwrap_typed<HfBpeHandle>(env, this_arg, kHfBpeTokenizerTypeTag, "HfBpeTokenizer");
    if (handle == nullptr) {
        return nullptr;
    }
    if (!handle->engine) {
        napi::throw_error(env, "LUKER_TOKENIZER_FREED", "HF BPE tokenizer instance has been freed");
        return nullptr;
    }
    return handle;
}

napi_value hf_encode(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* handle = unwrap_hf_bpe_handle(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "encode expects a string");
    }
    std::string text;
    if (!napi::read_utf8(env, args[0], &text)) return nullptr;

    std::vector<int32_t> ids;
    try {
        ids = handle->engine->encode(text);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }

    void* ab_data = nullptr;
    napi_value ab = nullptr;
    const size_t byte_len = ids.size() * sizeof(int32_t);
    if (!napi::check_status(env, napi_create_arraybuffer(env, byte_len, &ab_data, &ab), "napi_create_arraybuffer")) {
        return nullptr;
    }
    if (byte_len > 0) {
        std::memcpy(ab_data, ids.data(), byte_len);
    }
    napi_value ta = nullptr;
    if (!napi::check_status(
            env,
            napi_create_typedarray(env, napi_int32_array, ids.size(), ab, 0, &ta),
            "napi_create_typedarray")) {
        return nullptr;
    }
    return ta;
}

napi_value hf_count(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* handle = unwrap_hf_bpe_handle(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "count expects a string");
    }
    std::string text;
    if (!napi::read_utf8(env, args[0], &text)) return nullptr;
    try {
        const size_t total = handle->engine->count(text);
        napi_value out = nullptr;
        if (!napi::check_status(env, napi_create_int64(env, static_cast<int64_t>(total), &out), "napi_create_int64")) {
            return nullptr;
        }
        return out;
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value hf_decode(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* handle = unwrap_hf_bpe_handle(env, this_arg);
    if (!handle) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_TOKENIZER_INVALID_ARG", "decode expects token IDs");
    }
    std::vector<int32_t> ids;
    if (!read_int32_sequence(env, args[0], &ids)) return nullptr;
    try {
        const std::string decoded = handle->engine->decode(ids.data(), ids.size());
        return napi::make_string(env, decoded);
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_ERROR", ex.what());
    }
}

napi_value hf_free(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    size_t argc = 0;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* handle = napi::unwrap_typed<HfBpeHandle>(env, this_arg, kHfBpeTokenizerTypeTag, "HfBpeTokenizer");
    if (handle == nullptr) {
        return nullptr;
    }
    release_handle_engine(env, handle);
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value create_hf_bpe_tokenizer(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(
            env,
            "LUKER_TOKENIZER_INVALID_ARG",
            "createHfBpeTokenizer expects a file path string, Buffer, or Uint8Array");
    }

    napi_valuetype vt = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, args[0], &vt), "napi_typeof")) {
        return nullptr;
    }

    std::shared_ptr<const HfBpeEngine> engine;
    try {
        if (vt == napi_string) {
            std::string json_path;
            if (!napi::read_utf8(env, args[0], &json_path)) return nullptr;
            engine = HfBpeEngine::get_or_load_cached(json_path);
        } else {
            bool is_buf = false;
            if (!napi::check_status(env, napi_is_buffer(env, args[0], &is_buf), "napi_is_buffer")) return nullptr;
            if (is_buf) {
                void* data = nullptr;
                size_t len = 0;
                if (!napi::check_status(env, napi_get_buffer_info(env, args[0], &data, &len), "napi_get_buffer_info")) {
                    return nullptr;
                }
                engine = HfBpeEngine::load_from_bytes(static_cast<const uint8_t*>(data), len);
            } else {
                bool is_ta = false;
                if (!napi::check_status(env, napi_is_typedarray(env, args[0], &is_ta), "napi_is_typedarray")) {
                    return nullptr;
                }
                if (!is_ta) {
                    return napi::throw_type_error(
                        env,
                        "LUKER_TOKENIZER_INVALID_ARG",
                        "createHfBpeTokenizer expects a file path string, Buffer, or Uint8Array");
                }
                napi_typedarray_type ta_type;
                size_t length = 0;
                void* data = nullptr;
                napi_value ab = nullptr;
                size_t byte_offset = 0;
                if (!napi::check_status(
                        env,
                        napi_get_typedarray_info(env, args[0], &ta_type, &length, &data, &ab, &byte_offset),
                        "napi_get_typedarray_info")) {
                    return nullptr;
                }
                if (ta_type != napi_uint8_array) {
                    return napi::throw_type_error(
                        env,
                        "LUKER_TOKENIZER_INVALID_ARG",
                        "createHfBpeTokenizer typed array must be Uint8Array");
                }
                engine = HfBpeEngine::load_from_bytes(static_cast<const uint8_t*>(data), length);
            }
        }
    } catch (const tokenizer::UnsupportedTokenizerError& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_UNSUPPORTED", ex.what());
    } catch (const std::exception& ex) {
        return napi::throw_error(env, "LUKER_TOKENIZER_INIT_ERROR", ex.what());
    }

    napi_value obj = napi::make_object(env);
    if (!obj) return nullptr;
    const int64_t ext_bytes = static_cast<int64_t>(sizeof(HfBpeHandle))
        + (engine.use_count() == 1 ? static_cast<int64_t>(engine->estimated_memory_bytes()) : 0);
    auto* handle = new HfBpeHandle{std::move(engine), ext_bytes};
    if (!napi::wrap_typed(env, obj, handle, finalize_hf_bpe_handle, kHfBpeTokenizerTypeTag, ext_bytes)) {
        delete handle;
        return nullptr;
    }
    if (!napi::set_named_function(env, obj, "encode", hf_encode)) return nullptr;
    if (!napi::set_named_function(env, obj, "count", hf_count)) return nullptr;
    if (!napi::set_named_function(env, obj, "decode", hf_decode)) return nullptr;
    if (!napi::set_named_function(env, obj, "free", hf_free)) return nullptr;
    return obj;
}

}  // namespace

bool register_tokenizer_module(napi_env env, napi_value root_exports) {
    napi_value ns = napi::make_object(env);
    if (ns == nullptr) return false;
    if (!napi::set_named_function(env, ns, "createBpeTokenizer", create_bpe_tokenizer)) return false;
    if (!napi::set_named_function(env, ns, "createHfBpeTokenizer", create_hf_bpe_tokenizer)) return false;
    if (!napi::set_named_function(env, ns, "createSentencePieceTokenizer", create_sentencepiece_tokenizer)) return false;
    if (!napi::set_named(env, root_exports, "tokenizer", ns)) return false;
    return true;
}

}  // namespace luker::native

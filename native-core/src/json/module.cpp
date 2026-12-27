#include "jsonl_engine.hpp"
#include "luker_native/modules.hpp"
#include "luker_native/napi_helpers.hpp"

#include <cmath>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace luker::native {

namespace {

using namespace luker::native::json;

struct InputBytes {
    const char* data = nullptr;
    size_t len = 0;
    std::string owned;
};

bool read_buffer_or_string(napi_env env, napi_value value, InputBytes* out) {
    bool is_buffer = false;
    if (napi_is_buffer(env, value, &is_buffer) == napi_ok && is_buffer) {
        void* ptr = nullptr;
        size_t len = 0;
        if (!napi::check_status(env, napi_get_buffer_info(env, value, &ptr, &len), "napi_get_buffer_info")) {
            return false;
        }
        out->data = static_cast<const char*>(ptr);
        out->len = len;
        return true;
    }

    bool is_typedarray = false;
    if (napi_is_typedarray(env, value, &is_typedarray) == napi_ok && is_typedarray) {
        napi_typedarray_type type;
        size_t elem_count = 0;
        void* ptr = nullptr;
        if (!napi::check_status(
                env,
                napi_get_typedarray_info(env, value, &type, &elem_count, &ptr, nullptr, nullptr),
                "napi_get_typedarray_info")) {
            return false;
        }
        if (type != napi_uint8_array && type != napi_uint8_clamped_array && type != napi_int8_array) {
            napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "Expected a byte Uint8Array, Buffer, or string");
            return false;
        }
        out->data = static_cast<const char*>(ptr);
        out->len = elem_count;
        return true;
    }

    napi_valuetype vtype = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, value, &vtype), "napi_typeof")) {
        return false;
    }
    if (vtype == napi_string) {
        if (!napi::read_utf8(env, value, &out->owned)) {
            return false;
        }
        out->data = out->owned.data();
        out->len = out->owned.size();
        return true;
    }

    napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "Expected a Buffer, Uint8Array, or string");
    return false;
}

napi_value throw_jsonl_error(napi_env env, const JsonlError& err) {
    napi_value code_val = napi::make_string(env, jsonl_error_code_name(err.code));
    napi_value msg_val = napi::make_string(env, err.message.empty() ? "JSONL operation failed" : err.message);
    if (!code_val || !msg_val) {
        return nullptr;
    }
    napi_value error_obj = nullptr;
    if (!napi::check_status(env, napi_create_error(env, code_val, msg_val, &error_obj), "napi_create_error")) {
        return nullptr;
    }
    if (err.line > 0) {
        napi_value line_val = nullptr;
        if (napi_create_double(env, static_cast<double>(err.line), &line_val) == napi_ok) {
            napi_set_named_property(env, error_obj, "line", line_val);
        }
    }
    if (err.errno_value != 0) {
        napi_value errno_val = nullptr;
        if (napi_create_int32(env, err.errno_value, &errno_val) == napi_ok) {
            napi_set_named_property(env, error_obj, "errno", errno_val);
        }
    }
    napi_throw(env, error_obj);
    return nullptr;
}

napi_value make_size(napi_env env, size_t value) {
    napi_value out = nullptr;
    if (!napi::check_status(env, napi_create_double(env, static_cast<double>(value), &out), "napi_create_double")) {
        return nullptr;
    }
    return out;
}

napi_value make_int64_num(napi_env env, int64_t value) {
    napi_value out = nullptr;
    if (!napi::check_status(env, napi_create_double(env, static_cast<double>(value), &out), "napi_create_double")) {
        return nullptr;
    }
    return out;
}

napi_value make_string_array(napi_env env, const std::vector<std::string>& items) {
    napi_value arr = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, items.size(), &arr), "napi_create_array_with_length")) {
        return nullptr;
    }
    for (size_t i = 0; i < items.size(); ++i) {
        napi_value str = napi::make_string(env, items[i]);
        if (!str) return nullptr;
        if (!napi::check_status(env, napi_set_element(env, arr, static_cast<uint32_t>(i), str), "napi_set_element")) {
            return nullptr;
        }
    }
    return arr;
}

bool read_string_array(napi_env env, napi_value val, std::vector<std::string>* out) {
    out->clear();
    bool is_array = false;
    if (!napi::check_status(env, napi_is_array(env, val, &is_array), "napi_is_array") || !is_array) {
        napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "Expected an array of strings");
        return false;
    }
    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, val, &len), "napi_get_array_length")) {
        return false;
    }
    out->reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, val, i, &elem), "napi_get_element")) {
            return false;
        }
        napi_valuetype vtype = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, elem, &vtype), "napi_typeof") || vtype != napi_string) {
            napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "Array elements must be strings");
            return false;
        }
        std::string s;
        if (!napi::read_utf8(env, elem, &s)) {
            return false;
        }
        out->push_back(std::move(s));
    }
    return true;
}

bool read_seq_array(napi_env env, napi_value val, std::vector<size_t>* out) {
    out->clear();
    bool is_array = false;
    if (!napi::check_status(env, napi_is_array(env, val, &is_array), "napi_is_array") || !is_array) {
        napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "Expected an array of sequence indices");
        return false;
    }
    uint32_t len = 0;
    if (!napi::check_status(env, napi_get_array_length(env, val, &len), "napi_get_array_length")) {
        return false;
    }
    out->reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, val, i, &elem), "napi_get_element")) {
            return false;
        }
        napi_valuetype vtype = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, elem, &vtype), "napi_typeof")) {
            return false;
        }
        if (vtype != napi_number) {
            continue;
        }
        double num = 0;
        if (!napi::check_status(env, napi_get_value_double(env, elem, &num), "napi_get_value_double")) {
            return false;
        }
        if (std::isfinite(num) && num >= 0.0 && std::floor(num) == num) {
            out->push_back(static_cast<size_t>(num));
        }
    }
    return true;
}

bool read_optional_bool_prop(napi_env env, napi_value obj, const char* key, bool* out) {
    bool has = false;
    if (!napi::check_status(env, napi_has_named_property(env, obj, key, &has), "napi_has_named_property")) {
        return false;
    }
    if (!has) return true;
    napi_value prop = nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, obj, key, &prop), "napi_get_named_property")) {
        return false;
    }
    napi_valuetype t = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, prop, &t), "napi_typeof")) {
        return false;
    }
    if (t == napi_undefined || t == napi_null) return true;
    bool b = false;
    if (!napi::check_status(env, napi_coerce_to_bool(env, prop, &prop), "napi_coerce_to_bool") ||
        !napi::check_status(env, napi_get_value_bool(env, prop, &b), "napi_get_value_bool")) {
        return false;
    }
    *out = b;
    return true;
}

bool read_search_options(napi_env env, napi_value val, JsonlSearchOptions* out) {
    *out = JsonlSearchOptions{};
    if (!val) return true;
    napi_valuetype t = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &t), "napi_typeof")) {
        return false;
    }
    if (t == napi_undefined || t == napi_null) return true;
    if (t != napi_object) {
        napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "Search options must be an object");
        return false;
    }
    if (!read_optional_bool_prop(env, val, "includeSwipes", &out->include_swipes)) return false;
    if (!read_optional_bool_prop(env, val, "includeName", &out->include_name)) return false;
    if (!read_optional_bool_prop(env, val, "matchAllFragments", &out->match_all_fragments)) return false;

    bool has_fragments = false;
    if (!napi::check_status(env, napi_has_named_property(env, val, "fragments", &has_fragments), "napi_has_named_property")) {
        return false;
    }
    if (has_fragments) {
        napi_value frag_val = nullptr;
        if (!napi::check_status(env, napi_get_named_property(env, val, "fragments", &frag_val), "napi_get_named_property")) {
            return false;
        }
        napi_valuetype ft = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, frag_val, &ft), "napi_typeof")) {
            return false;
        }
        if (ft != napi_undefined && ft != napi_null) {
            if (!read_string_array(env, frag_val, &out->fragments)) {
                return false;
            }
        }
    }
    return true;
}

napi_value inspect_result_to_js(napi_env env, const JsonlInspectResult& res) {
    napi_value obj = napi::make_object(env);
    if (!obj) return nullptr;

    napi_value last_val = nullptr;
    if (res.has_last_message) {
        last_val = napi::make_string(env, res.last_message_json);
    } else if (!napi::check_status(env, napi_get_null(env, &last_val), "napi_get_null")) {
        return nullptr;
    }

    if (!napi::set_named(env, obj, "headerJson", napi::make_string(env, res.header_json))) return nullptr;
    if (!napi::set_named(env, obj, "messageCount", make_size(env, res.message_count))) return nullptr;
    if (!napi::set_named(env, obj, "lastMessageJson", last_val)) return nullptr;
    if (!napi::set_named(env, obj, "byteSize", make_size(env, res.byte_size))) return nullptr;
    if (!napi::set_named(env, obj, "firstLineBytes", make_size(env, res.first_line_bytes))) return nullptr;
    if (!napi::set_named(env, obj, "bodyBytes", make_size(env, res.body_bytes))) return nullptr;
    if (!napi::set_named(env, obj, "serializedBytes", make_size(env, res.serialized_bytes))) return nullptr;
    return obj;
}

napi_value seq_messages_to_js(napi_env env, const std::vector<JsonlSeqMessage>& items) {
    napi_value arr = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, items.size(), &arr), "napi_create_array_with_length")) {
        return nullptr;
    }
    for (size_t i = 0; i < items.size(); ++i) {
        napi_value item = napi::make_object(env);
        if (!item) return nullptr;
        if (!napi::set_named(env, item, "seq", make_size(env, items[i].seq))) return nullptr;
        if (!napi::set_named(env, item, "json", napi::make_string(env, items[i].json))) return nullptr;
        if (!napi::check_status(env, napi_set_element(env, arr, static_cast<uint32_t>(i), item), "napi_set_element")) {
            return nullptr;
        }
    }
    return arr;
}

napi_value search_result_to_js(napi_env env, const JsonlSearchResult& res) {
    napi_value obj = napi::make_object(env);
    if (!obj) return nullptr;

    napi_value last_mes_val = nullptr;
    napi_value last_date_val = nullptr;
    if (res.has_last_message) {
        last_mes_val = napi::make_string(env, res.last_message_mes);
        if (res.last_message_send_date_is_number) {
            if (!napi::check_status(env, napi_create_double(env, res.last_message_send_date_number, &last_date_val), "napi_create_double")) {
                return nullptr;
            }
        } else {
            last_date_val = napi::make_string(env, res.last_message_send_date);
        }
    } else {
        if (!napi::check_status(env, napi_get_null(env, &last_mes_val), "napi_get_null")) return nullptr;
        if (!napi::check_status(env, napi_get_null(env, &last_date_val), "napi_get_null")) return nullptr;
    }

    napi_value matches_arr = nullptr;
    if (!napi::check_status(env, napi_create_array_with_length(env, res.matches.size(), &matches_arr), "napi_create_array_with_length")) {
        return nullptr;
    }
    for (size_t i = 0; i < res.matches.size(); ++i) {
        const auto& m = res.matches[i];
        napi_value m_obj = napi::make_object(env);
        if (!m_obj) return nullptr;
        if (!napi::set_named(env, m_obj, "seq", make_size(env, m.seq))) return nullptr;
        if (!napi::set_named(env, m_obj, "mes", napi::make_string(env, m.mes))) return nullptr;
        if (!napi::set_named(env, m_obj, "name", napi::make_string(env, m.name))) return nullptr;
        if (!napi::set_named(env, m_obj, "sendDate", napi::make_string(env, m.send_date))) return nullptr;
        if (!napi::set_named(env, m_obj, "matchedField", napi::make_string(env, m.matched_field))) return nullptr;
        if (!napi::set_named(env, m_obj, "swipeIndex", make_int64_num(env, m.swipe_index))) return nullptr;
        if (!napi::check_status(env, napi_set_element(env, matches_arr, static_cast<uint32_t>(i), m_obj), "napi_set_element")) {
            return nullptr;
        }
    }

    if (!napi::set_named(env, obj, "filePath", napi::make_string(env, res.file_path))) return nullptr;
    if (!napi::set_named(env, obj, "messageCount", make_size(env, res.message_count))) return nullptr;
    if (!napi::set_named(env, obj, "byteSize", make_size(env, res.byte_size))) return nullptr;
    if (!napi::set_named(env, obj, "serializedBytes", make_size(env, res.serialized_bytes))) return nullptr;
    if (!napi::set_named(env, obj, "lastMessageMes", last_mes_val)) return nullptr;
    if (!napi::set_named(env, obj, "lastMessageSendDate", last_date_val)) return nullptr;
    if (!napi::set_named(env, obj, "allFragmentsMatched", napi::make_bool(env, res.all_fragments_matched))) return nullptr;
    if (!napi::set_named(env, obj, "completingSeq", make_int64_num(env, res.completing_seq))) return nullptr;
    if (!napi::set_named(env, obj, "completingMessage", napi::make_string(env, res.completing_message))) return nullptr;
    if (!napi::set_named(env, obj, "matches", matches_arr)) return nullptr;
    return obj;
}

napi_value napi_inspect_jsonl_file(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "inspectJsonlFile requires (filePath)");
    }
    std::string file_path;
    if (!napi::read_utf8(env, argv[0], &file_path)) {
        return nullptr;
    }
    JsonlInspectResult res;
    JsonlError err;
    if (!inspect_jsonl_file(file_path, &res, &err)) {
        return throw_jsonl_error(env, err);
    }
    return inspect_result_to_js(env, res);
}

napi_value napi_inspect_jsonl_buffer(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "inspectJsonlBuffer requires (input)");
    }
    InputBytes input;
    if (!read_buffer_or_string(env, argv[0], &input)) {
        return nullptr;
    }
    JsonlInspectResult res;
    JsonlError err;
    if (!inspect_jsonl_buffer(input.data, input.len, &res, &err)) {
        return throw_jsonl_error(env, err);
    }
    return inspect_result_to_js(env, res);
}

bool read_range_args(napi_env env, size_t argc, napi_value* argv, int64_t* from_seq, bool* has_count, int64_t* count) {
    *from_seq = 0;
    *has_count = false;
    *count = 0;

    if (argc >= 2) {
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, argv[1], &t), "napi_typeof")) return false;
        if (t != napi_undefined && t != napi_null) {
            if (t != napi_number) {
                napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "fromSeq must be a number");
                return false;
            }
            double val = 0;
            if (!napi::check_status(env, napi_get_value_double(env, argv[1], &val), "napi_get_value_double")) return false;
            if (!std::isfinite(val)) {
                napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "fromSeq must be finite");
                return false;
            }
            *from_seq = static_cast<int64_t>(std::trunc(val));
        }
    }

    if (argc >= 3) {
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, argv[2], &t), "napi_typeof")) return false;
        if (t != napi_undefined && t != napi_null) {
            if (t != napi_number) {
                napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "count must be a number");
                return false;
            }
            double val = 0;
            if (!napi::check_status(env, napi_get_value_double(env, argv[2], &val), "napi_get_value_double")) return false;
            if (!std::isfinite(val)) {
                napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "count must be finite");
                return false;
            }
            *has_count = true;
            *count = static_cast<int64_t>(std::trunc(val));
        }
    }
    return true;
}

napi_value napi_read_jsonl_range(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "readJsonlRange requires (filePath, fromSeq?, count?)");
    }
    std::string file_path;
    if (!napi::read_utf8(env, argv[0], &file_path)) {
        return nullptr;
    }
    int64_t from_seq = 0;
    bool has_count = false;
    int64_t count = 0;
    if (!read_range_args(env, argc, argv, &from_seq, &has_count, &count)) {
        return nullptr;
    }
    std::vector<std::string> lines;
    JsonlError err;
    if (!read_jsonl_range_file(file_path, from_seq, has_count, count, &lines, &err)) {
        return throw_jsonl_error(env, err);
    }
    return make_string_array(env, lines);
}

napi_value napi_read_jsonl_range_buffer(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "readJsonlRangeBuffer requires (input, fromSeq?, count?)");
    }
    InputBytes input;
    if (!read_buffer_or_string(env, argv[0], &input)) {
        return nullptr;
    }
    int64_t from_seq = 0;
    bool has_count = false;
    int64_t count = 0;
    if (!read_range_args(env, argc, argv, &from_seq, &has_count, &count)) {
        return nullptr;
    }
    std::vector<std::string> lines;
    JsonlError err;
    if (!read_jsonl_range_buffer(input.data, input.len, from_seq, has_count, count, &lines, &err)) {
        return throw_jsonl_error(env, err);
    }
    return make_string_array(env, lines);
}

napi_value napi_read_jsonl_by_seq(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 2) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "readJsonlBySeq requires (filePath, seqs)");
    }
    std::string file_path;
    if (!napi::read_utf8(env, argv[0], &file_path)) return nullptr;
    std::vector<size_t> seqs;
    if (!read_seq_array(env, argv[1], &seqs)) return nullptr;

    std::vector<JsonlSeqMessage> items;
    JsonlError err;
    if (!read_jsonl_by_seq_file(file_path, seqs, &items, &err)) {
        return throw_jsonl_error(env, err);
    }
    return seq_messages_to_js(env, items);
}

napi_value napi_read_jsonl_by_seq_buffer(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 2) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "readJsonlBySeqBuffer requires (input, seqs)");
    }
    InputBytes input;
    if (!read_buffer_or_string(env, argv[0], &input)) return nullptr;
    std::vector<size_t> seqs;
    if (!read_seq_array(env, argv[1], &seqs)) return nullptr;

    std::vector<JsonlSeqMessage> items;
    JsonlError err;
    if (!read_jsonl_by_seq_buffer(input.data, input.len, seqs, &items, &err)) {
        return throw_jsonl_error(env, err);
    }
    return seq_messages_to_js(env, items);
}

napi_value napi_find_gen_ids_buffer(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 3) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "findGenIdsBuffer requires (input, genIds, lukerGenIds)");
    }
    InputBytes input;
    if (!read_buffer_or_string(env, argv[0], &input)) return nullptr;
    std::vector<std::string> gen_ids;
    std::vector<std::string> luker_gen_ids;
    if (!read_string_array(env, argv[1], &gen_ids)) return nullptr;
    if (!read_string_array(env, argv[2], &luker_gen_ids)) return nullptr;

    JsonlGenIdMatchResult res;
    JsonlError err;
    if (!find_gen_ids_buffer(input.data, input.len, gen_ids, luker_gen_ids, &res, &err)) {
        return throw_jsonl_error(env, err);
    }
    napi_value out = napi::make_object(env);
    if (!out) return nullptr;
    if (!napi::set_named(env, out, "matchedGenIds", make_string_array(env, res.matched_gen_ids))) return nullptr;
    if (!napi::set_named(env, out, "matchedLukerGenIds", make_string_array(env, res.matched_luker_gen_ids))) return nullptr;
    return out;
}

napi_value napi_search_jsonl_file(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 2) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "searchJsonlFile requires (filePath, query, options?)");
    }
    std::string file_path;
    std::string query;
    if (!napi::read_utf8(env, argv[0], &file_path)) return nullptr;
    if (!napi::read_utf8(env, argv[1], &query)) return nullptr;
    JsonlSearchOptions opts;
    if (!read_search_options(env, argc >= 3 ? argv[2] : nullptr, &opts)) return nullptr;

    JsonlSearchResult res;
    JsonlError err;
    if (!search_jsonl_file(file_path, query, opts, &res, &err)) {
        return throw_jsonl_error(env, err);
    }
    return search_result_to_js(env, res);
}

napi_value napi_search_jsonl_buffer(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 2) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "searchJsonlBuffer requires (input, query, options?)");
    }
    InputBytes input;
    std::string query;
    if (!read_buffer_or_string(env, argv[0], &input)) return nullptr;
    if (!napi::read_utf8(env, argv[1], &query)) return nullptr;
    JsonlSearchOptions opts;
    if (!read_search_options(env, argc >= 3 ? argv[2] : nullptr, &opts)) return nullptr;

    JsonlSearchResult res;
    JsonlError err;
    if (!search_jsonl_buffer(input.data, input.len, query, opts, &res, &err)) {
        return throw_jsonl_error(env, err);
    }
    return search_result_to_js(env, res);
}

struct AsyncBatchSearchWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::vector<std::string> file_paths;
    std::string query;
    JsonlSearchOptions options;
    std::vector<JsonlBatchSearchEntry> entries;
    std::string fatal_error;
};

void async_batch_search_execute(napi_env /* env */, void* data) {
    auto* ctx = static_cast<AsyncBatchSearchWork*>(data);
    try {
        ctx->entries = search_jsonl_files(ctx->file_paths, ctx->query, ctx->options);
    } catch (const std::exception& ex) {
        ctx->fatal_error = ex.what();
    } catch (...) {
        ctx->fatal_error = "Unknown native exception during searchJsonlFilesAsync";
    }
}

void async_batch_search_complete(napi_env env, napi_status status, void* data) {
    std::unique_ptr<AsyncBatchSearchWork> ctx(static_cast<AsyncBatchSearchWork*>(data));
    if (ctx->work != nullptr) {
        napi_delete_async_work(env, ctx->work);
        ctx->work = nullptr;
    }

    if (status != napi_ok || !ctx->fatal_error.empty()) {
        const std::string msg = !ctx->fatal_error.empty()
            ? ctx->fatal_error
            : "searchJsonlFilesAsync worker failed";
        napi_value err_code = napi::make_string(env, "LUKER_JSONL_ASYNC_ERROR");
        napi_value err_msg = napi::make_string(env, msg);
        napi_value err_obj = nullptr;
        if (err_code && err_msg && napi_create_error(env, err_code, err_msg, &err_obj) == napi_ok) {
            napi_reject_deferred(env, ctx->deferred, err_obj);
        }
        return;
    }

    napi_value arr = nullptr;
    if (napi_create_array_with_length(env, ctx->entries.size(), &arr) != napi_ok) {
        return;
    }

    for (size_t i = 0; i < ctx->entries.size(); ++i) {
        const auto& e = ctx->entries[i];
        napi_value item = napi::make_object(env);
        if (!item) return;
        if (!napi::set_named(env, item, "ok", napi::make_bool(env, e.ok))) return;
        if (!napi::set_named(env, item, "filePath", napi::make_string(env, e.file_path))) return;
        if (e.ok) {
            napi_value res_val = search_result_to_js(env, e.result);
            if (!res_val) return;
            if (!napi::set_named(env, item, "result", res_val)) return;
        } else {
            if (!napi::set_named(env, item, "code", napi::make_string(env, jsonl_error_code_name(e.error.code)))) return;
            if (!napi::set_named(env, item, "error", napi::make_string(env, e.error.message))) return;
            if (!napi::set_named(env, item, "line", make_size(env, e.error.line))) return;
            if (!napi::set_named(env, item, "errno", napi::make_int32(env, e.error.errno_value))) return;
        }
        if (napi_set_element(env, arr, static_cast<uint32_t>(i), item) != napi_ok) {
            return;
        }
    }

    napi_resolve_deferred(env, ctx->deferred, arr);
}

napi_value napi_search_jsonl_files_async(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {nullptr, nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 2) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "searchJsonlFilesAsync requires (filePaths, query, options?)");
    }

    auto ctx = std::make_unique<AsyncBatchSearchWork>();
    if (!read_string_array(env, argv[0], &ctx->file_paths)) return nullptr;
    if (!napi::read_utf8(env, argv[1], &ctx->query)) return nullptr;
    if (!read_search_options(env, argc >= 3 ? argv[2] : nullptr, &ctx->options)) return nullptr;

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &ctx->deferred, &promise), "napi_create_promise")) {
        return nullptr;
    }

    napi_value work_name = napi::make_string(env, "luker_native::searchJsonlFilesAsync");
    if (!work_name) return nullptr;

    AsyncBatchSearchWork* raw_ctx = ctx.get();
    if (!napi::check_status(
            env,
            napi_create_async_work(
                env,
                nullptr,
                work_name,
                async_batch_search_execute,
                async_batch_search_complete,
                raw_ctx,
                &raw_ctx->work),
            "napi_create_async_work")) {
        return nullptr;
    }
    if (!napi::check_status(env, napi_queue_async_work(env, raw_ctx->work), "napi_queue_async_work")) {
        napi_delete_async_work(env, raw_ctx->work);
        raw_ctx->work = nullptr;
        return nullptr;
    }

    ctx.release();
    return promise;
}

napi_value napi_parse_jsonl_lines(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "parseJsonlLines requires (input, options?)");
    }
    InputBytes input;
    if (!read_buffer_or_string(env, argv[0], &input)) return nullptr;

    JsonlParseOptions opts;
    if (argc >= 2 && argv[1] != nullptr) {
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, argv[1], &t), "napi_typeof")) return nullptr;
        if (t != napi_undefined && t != napi_null) {
            if (t != napi_object) {
                return napi::throw_type_error(env, "LUKER_JSONL_INVALID_ARG", "parseJsonlLines options must be an object");
            }
            if (!read_optional_bool_prop(env, argv[1], "skipWhitespaceLines", &opts.skip_whitespace_lines)) return nullptr;
            if (!read_optional_bool_prop(env, argv[1], "requireHeaderObject", &opts.require_header_object)) return nullptr;
        }
    }

    std::vector<std::string> lines;
    JsonlError err;
    if (!parse_jsonl_lines(input.data, input.len, opts, &lines, &err)) {
        return throw_jsonl_error(env, err);
    }
    return make_string_array(env, lines);
}

}  // namespace

bool register_json_module(napi_env env, napi_value root_exports) {
    if (!json_engine_available()) {
        return false;
    }
    napi_value ns = napi::make_object(env);
    if (!ns) return false;

    if (!napi::set_named_function(env, ns, "inspectJsonlFile", napi_inspect_jsonl_file)) return false;
    if (!napi::set_named_function(env, ns, "inspectJsonlBuffer", napi_inspect_jsonl_buffer)) return false;
    if (!napi::set_named_function(env, ns, "readJsonlRange", napi_read_jsonl_range)) return false;
    if (!napi::set_named_function(env, ns, "readJsonlRangeBuffer", napi_read_jsonl_range_buffer)) return false;
    if (!napi::set_named_function(env, ns, "readJsonlBySeq", napi_read_jsonl_by_seq)) return false;
    if (!napi::set_named_function(env, ns, "readJsonlBySeqBuffer", napi_read_jsonl_by_seq_buffer)) return false;
    if (!napi::set_named_function(env, ns, "findGenIdsBuffer", napi_find_gen_ids_buffer)) return false;
    if (!napi::set_named_function(env, ns, "searchJsonlFile", napi_search_jsonl_file)) return false;
    if (!napi::set_named_function(env, ns, "searchJsonlBuffer", napi_search_jsonl_buffer)) return false;
    if (!napi::set_named_function(env, ns, "searchJsonlFilesAsync", napi_search_jsonl_files_async)) return false;
    if (!napi::set_named_function(env, ns, "parseJsonlLines", napi_parse_jsonl_lines)) return false;

    if (!napi::set_named(env, root_exports, "json", ns)) return false;
    return true;
}

}  // namespace luker::native

#include "sqlite_engine.hpp"
#include "luker_native/modules.hpp"
#include "luker_native/napi_helpers.hpp"

#include <cmath>
#include <cstdint>
#include <limits>
#include <memory>
#include <string>
#include <vector>

namespace luker::native {

namespace {

using namespace luker::native::sqlite;

struct SqliteEnvState {
    napi_ref statement_ctor_ref = nullptr;
    napi_ref database_ctor_ref = nullptr;
};

void cleanup_env_state(void* arg) {
    auto* state = static_cast<SqliteEnvState*>(arg);
    delete state;
}

napi_value make_js_sqlite_error(napi_env env, const SqliteError& err) {
    napi_value code = napi::make_string(env, err.code());
    napi_value msg = napi::make_string(env, err.what());
    napi_value err_obj = nullptr;
    if (code == nullptr || msg == nullptr) {
        return nullptr;
    }
    if (napi_create_error(env, code, msg, &err_obj) != napi_ok || err_obj == nullptr) {
        return nullptr;
    }
    napi::set_named(env, err_obj, "name", napi::make_string(env, "SqliteError"));
    napi::set_named(env, err_obj, "code", code);
    return err_obj;
}

napi_value throw_sqlite_error(napi_env env, const SqliteError& err) {
    napi_value err_obj = make_js_sqlite_error(env, err);
    if (err_obj != nullptr) {
        napi_throw(env, err_obj);
    }
    return nullptr;
}

napi_value throw_range_error(napi_env env, const std::string& message) {
    napi_throw_range_error(env, nullptr, message.c_str());
    return nullptr;
}

napi_value value_to_napi(napi_env env, const Value& val) {
    return std::visit(
        [env](const auto& item) -> napi_value {
            using T = std::decay_t<decltype(item)>;
            if constexpr (std::is_same_v<T, std::monostate>) {
                napi_value out = nullptr;
                napi_get_null(env, &out);
                return out;
            } else if constexpr (std::is_same_v<T, int64_t>) {
                napi_value out = nullptr;
                napi_create_int64(env, item, &out);
                return out;
            } else if constexpr (std::is_same_v<T, double>) {
                napi_value out = nullptr;
                napi_create_double(env, item, &out);
                return out;
            } else if constexpr (std::is_same_v<T, std::string>) {
                napi_value out = nullptr;
                napi_create_string_utf8(env, item.data(), item.size(), &out);
                return out;
            } else if constexpr (std::is_same_v<T, std::vector<uint8_t>>) {
                napi_value out = nullptr;
                void* copy = nullptr;
                napi_create_buffer_copy(
                    env,
                    item.size(),
                    item.empty() ? nullptr : item.data(),
                    &copy,
                    &out
                );
                return out;
            }
        },
        val
    );
}

bool is_binary_view(napi_env env, napi_value val) {
    bool is_buf = false;
    if (napi_is_buffer(env, val, &is_buf) == napi_ok && is_buf) return true;
    bool is_ta = false;
    if (napi_is_typedarray(env, val, &is_ta) == napi_ok && is_ta) return true;
    bool is_dv = false;
    if (napi_is_dataview(env, val, &is_dv) == napi_ok && is_dv) return true;
    return false;
}

bool bind_napi_value(napi_env env, Statement& stmt, int index_1based, napi_value val) {
    napi_valuetype type = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &type), "napi_typeof")) {
        return false;
    }

    try {
        switch (type) {
            case napi_undefined:
            case napi_null:
                stmt.bind_null(index_1based);
                return true;

            case napi_number: {
                double d = 0.0;
                if (!napi::check_status(env, napi_get_value_double(env, val, &d), "napi_get_value_double")) {
                    return false;
                }
                constexpr double kMaxSafeInt = 9007199254740991.0;
                if (std::isfinite(d) && d >= -kMaxSafeInt && d <= kMaxSafeInt && std::trunc(d) == d
                    && !(d == 0.0 && std::signbit(d))) {
                    stmt.bind_int64(index_1based, static_cast<int64_t>(d));
                } else {
                    stmt.bind_double(index_1based, d);
                }
                return true;
            }

            case napi_bigint: {
                int64_t v = 0;
                bool lossless = false;
                if (!napi::check_status(env, napi_get_value_bigint_int64(env, val, &v, &lossless), "napi_get_value_bigint_int64")) {
                    return false;
                }
                if (!lossless) {
                    throw_range_error(env, "BigInt value is out of signed 64-bit integer range for SQLite");
                    return false;
                }
                stmt.bind_int64(index_1based, v);
                return true;
            }

            case napi_string: {
                std::string str;
                if (!napi::read_utf8(env, val, &str)) {
                    return false;
                }
                stmt.bind_text(index_1based, str.data(), str.size());
                return true;
            }

            case napi_object: {
                bool is_buf = false;
                if (napi_is_buffer(env, val, &is_buf) == napi_ok && is_buf) {
                    void* data = nullptr;
                    size_t len = 0;
                    if (!napi::check_status(env, napi_get_buffer_info(env, val, &data, &len), "napi_get_buffer_info")) {
                        return false;
                    }
                    stmt.bind_blob(index_1based, data, len);
                    return true;
                }
                bool is_ta = false;
                if (napi_is_typedarray(env, val, &is_ta) == napi_ok && is_ta) {
                    napi_typedarray_type ta_type;
                    size_t length = 0;
                    void* data = nullptr;
                    napi_value ab = nullptr;
                    size_t byte_offset = 0;
                    if (!napi::check_status(env, napi_get_typedarray_info(env, val, &ta_type, &length, &data, &ab, &byte_offset), "napi_get_typedarray_info")) {
                        return false;
                    }
                    size_t elem_size = 1;
                    switch (ta_type) {
                        case napi_int16_array:
                        case napi_uint16_array: elem_size = 2; break;
                        case napi_int32_array:
                        case napi_uint32_array:
                        case napi_float32_array: elem_size = 4; break;
                        case napi_float64_array:
                        case napi_bigint64_array:
                        case napi_biguint64_array: elem_size = 8; break;
                        default: elem_size = 1; break;
                    }
                    stmt.bind_blob(index_1based, data, length * elem_size);
                    return true;
                }
                bool is_dv = false;
                if (napi_is_dataview(env, val, &is_dv) == napi_ok && is_dv) {
                    size_t byte_len = 0;
                    void* data = nullptr;
                    napi_value ab = nullptr;
                    size_t byte_offset = 0;
                    if (!napi::check_status(env, napi_get_dataview_info(env, val, &byte_len, &data, &ab, &byte_offset), "napi_get_dataview_info")) {
                        return false;
                    }
                    stmt.bind_blob(index_1based, data, byte_len);
                    return true;
                }
                napi::throw_type_error(env, nullptr, "SQLite3 can only bind numbers, strings, bigints, buffers, and null");
                return false;
            }

            default:
                napi::throw_type_error(env, nullptr, "SQLite3 can only bind numbers, strings, bigints, buffers, and null");
                return false;
        }
    } catch (const SqliteError& err) {
        throw_sqlite_error(env, err);
        return false;
    }
}

bool bind_parameters(napi_env env, Statement& stmt, size_t argc, const napi_value* argv) {
    stmt.reset();
    stmt.clear_bindings();

    const int param_count = stmt.bind_parameter_count();
    if (param_count == 0) {
        if (argc == 0) {
            return true;
        }
        // Check whether an empty array or empty object was supplied.
        std::vector<napi_value> positional;
        for (size_t i = 0; i < argc; ++i) {
            bool is_arr = false;
            if (napi_is_array(env, argv[i], &is_arr) == napi_ok && is_arr) {
                uint32_t len = 0;
                if (!napi::check_status(env, napi_get_array_length(env, argv[i], &len), "napi_get_array_length")) {
                    return false;
                }
                for (uint32_t j = 0; j < len; ++j) {
                    napi_value elem = nullptr;
                    if (!napi::check_status(env, napi_get_element(env, argv[i], j, &elem), "napi_get_element")) {
                        return false;
                    }
                    positional.push_back(elem);
                }
            } else {
                napi_valuetype t = napi_undefined;
                napi_typeof(env, argv[i], &t);
                if (t == napi_object && !is_binary_view(env, argv[i])) {
                    continue;
                }
                positional.push_back(argv[i]);
            }
        }
        if (!positional.empty()) {
            throw_range_error(env, "Too many parameter values were provided");
            return false;
        }
        return true;
    }

    std::vector<napi_value> positional;
    std::vector<napi_value> named_objects;
    positional.reserve(argc);

    for (size_t i = 0; i < argc; ++i) {
        napi_value arg = argv[i];
        bool is_arr = false;
        if (napi_is_array(env, arg, &is_arr) == napi_ok && is_arr) {
            uint32_t len = 0;
            if (!napi::check_status(env, napi_get_array_length(env, arg, &len), "napi_get_array_length")) {
                return false;
            }
            for (uint32_t j = 0; j < len; ++j) {
                napi_value elem = nullptr;
                if (!napi::check_status(env, napi_get_element(env, arg, j, &elem), "napi_get_element")) {
                    return false;
                }
                positional.push_back(elem);
            }
            continue;
        }

        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, arg, &t), "napi_typeof")) {
            return false;
        }
        if (t == napi_object && !is_binary_view(env, arg)) {
            named_objects.push_back(arg);
            continue;
        }
        positional.push_back(arg);
    }

    size_t anon_idx = 0;
    size_t max_positional_used = 0;
    for (int i = 1; i <= param_count; ++i) {
        const char* raw_name = stmt.bind_parameter_name(i);
        if (raw_name == nullptr) {
            if (anon_idx >= positional.size()) {
                throw_range_error(env, "Too few parameter values were provided");
                return false;
            }
            if (!bind_napi_value(env, stmt, i, positional[anon_idx])) {
                return false;
            }
            ++anon_idx;
            if (anon_idx > max_positional_used) {
                max_positional_used = anon_idx;
            }
            continue;
        }

        if (raw_name[0] == '?') {
            int numbered = 0;
            try {
                numbered = std::stoi(raw_name + 1);
            } catch (...) {
                numbered = 0;
            }
            if (numbered <= 0 || static_cast<size_t>(numbered) > positional.size()) {
                throw_range_error(env, "Too few parameter values were provided");
                return false;
            }
            if (!bind_napi_value(env, stmt, i, positional[static_cast<size_t>(numbered - 1)])) {
                return false;
            }
            if (static_cast<size_t>(numbered) > max_positional_used) {
                max_positional_used = static_cast<size_t>(numbered);
            }
            continue;
        }

        // Named parameter: `:name`, `@name`, or `$name`.
        const char* stripped = (raw_name[0] == ':' || raw_name[0] == '@' || raw_name[0] == '$')
            ? (raw_name + 1)
            : raw_name;
        bool found = false;
        napi_value bound_val = nullptr;
        for (napi_value obj : named_objects) {
            bool has_prop = false;
            if (napi_has_named_property(env, obj, stripped, &has_prop) == napi_ok && has_prop) {
                if (!napi::check_status(env, napi_get_named_property(env, obj, stripped, &bound_val), "napi_get_named_property")) {
                    return false;
                }
                found = true;
                break;
            }
            if (stripped != raw_name
                && napi_has_named_property(env, obj, raw_name, &has_prop) == napi_ok && has_prop) {
                if (!napi::check_status(env, napi_get_named_property(env, obj, raw_name, &bound_val), "napi_get_named_property")) {
                    return false;
                }
                found = true;
                break;
            }
        }
        if (!found) {
            throw_range_error(env, std::string("Missing named parameter \"") + stripped + "\"");
            return false;
        }
        if (!bind_napi_value(env, stmt, i, bound_val)) {
            return false;
        }
    }

    if (positional.size() > max_positional_used) {
        throw_range_error(env, "Too many parameter values were provided");
        return false;
    }

    return true;
}

napi_value build_row_object(
    napi_env env,
    const std::vector<napi_value>& col_keys,
    const std::vector<Value>& values,
    bool pluck
) {
    if (pluck) {
        if (values.empty()) {
            napi_value undef = nullptr;
            napi_get_undefined(env, &undef);
            return undef;
        }
        return value_to_napi(env, values[0]);
    }

    napi_value row = napi::make_object(env);
    if (row == nullptr) {
        return nullptr;
    }
    const size_t n = std::min(col_keys.size(), values.size());
    for (size_t i = 0; i < n; ++i) {
        napi_value cell = value_to_napi(env, values[i]);
        if (cell == nullptr) {
            return nullptr;
        }
        if (!napi::check_status(env, napi_set_property(env, row, col_keys[i], cell), "napi_set_property")) {
            return nullptr;
        }
    }
    return row;
}

bool make_column_keys(napi_env env, const Statement& stmt, std::vector<napi_value>* out_keys) {
    const auto names = stmt.column_names();
    out_keys->clear();
    out_keys->reserve(names.size());
    for (const auto& name : names) {
        napi_value key = napi::make_string(env, name);
        if (key == nullptr) {
            return false;
        }
        out_keys->push_back(key);
    }
    return true;
}

// ---------------------------------------------------------------------------
// Statement wrapper & Iterator
// ---------------------------------------------------------------------------

struct StatementWrapper {
    std::shared_ptr<Statement> stmt;
    bool pluck = false;
};

struct IteratorWrapper {
    std::shared_ptr<Statement> stmt;
    bool pluck = false;
    bool done = false;
    std::vector<std::string> cached_col_names;

    void finish() noexcept {
        if (!done) {
            done = true;
            if (stmt && stmt->is_open()) {
                stmt->reset();
                stmt->clear_bindings();
                stmt->set_busy(false);
            }
        }
    }

    ~IteratorWrapper() {
        finish();
    }
};

void finalize_statement(napi_env /* env */, void* native_obj, void* /* hint */) {
    delete static_cast<StatementWrapper*>(native_obj);
}

void finalize_iterator(napi_env /* env */, void* native_obj, void* /* hint */) {
    delete static_cast<IteratorWrapper*>(native_obj);
}

StatementWrapper* unwrap_statement(napi_env env, napi_value this_arg) {
    void* raw = nullptr;
    if (!napi::check_status(env, napi_unwrap(env, this_arg, &raw), "napi_unwrap(Statement)")) {
        return nullptr;
    }
    auto* wrap = static_cast<StatementWrapper*>(raw);
    if (wrap == nullptr || !wrap->stmt || !wrap->stmt->is_open()) {
        napi::throw_type_error(env, nullptr, "The database connection is not open");
        return nullptr;
    }
    return wrap;
}

napi_value statement_ctor(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, nullptr, "Statement cannot be constructed directly");
    }
    void* ext_ptr = nullptr;
    if (napi_get_value_external(env, args[0], &ext_ptr) != napi_ok || ext_ptr == nullptr) {
        return napi::throw_type_error(env, nullptr, "Statement cannot be constructed directly");
    }
    auto* wrap = static_cast<StatementWrapper*>(ext_ptr);
    if (!napi::check_status(env, napi_wrap(env, this_arg, wrap, finalize_statement, nullptr, nullptr), "napi_wrap(Statement)")) {
        delete wrap;
        return nullptr;
    }
    return this_arg;
}

napi_value statement_get_source(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    void* raw = nullptr;
    if (!napi::check_status(env, napi_unwrap(env, this_arg, &raw), "napi_unwrap")) {
        return nullptr;
    }
    auto* wrap = static_cast<StatementWrapper*>(raw);
    return napi::make_string(env, wrap && wrap->stmt ? wrap->stmt->source() : "");
}

napi_value statement_get_reader(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    void* raw = nullptr;
    if (!napi::check_status(env, napi_unwrap(env, this_arg, &raw), "napi_unwrap")) {
        return nullptr;
    }
    auto* wrap = static_cast<StatementWrapper*>(raw);
    return napi::make_bool(env, wrap && wrap->stmt && wrap->stmt->returns_data());
}

napi_value statement_get_readonly(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    void* raw = nullptr;
    if (!napi::check_status(env, napi_unwrap(env, this_arg, &raw), "napi_unwrap")) {
        return nullptr;
    }
    auto* wrap = static_cast<StatementWrapper*>(raw);
    return napi::make_bool(env, wrap && wrap->stmt && wrap->stmt->is_readonly());
}

napi_value statement_get_busy(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    void* raw = nullptr;
    if (!napi::check_status(env, napi_unwrap(env, this_arg, &raw), "napi_unwrap")) {
        return nullptr;
    }
    auto* wrap = static_cast<StatementWrapper*>(raw);
    return napi::make_bool(env, wrap && wrap->stmt && wrap->stmt->is_busy());
}

napi_value statement_pluck(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_statement(env, this_arg);
    if (wrap == nullptr) return nullptr;

    bool toggle = true;
    if (argc >= 1) {
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, args[0], &t), "napi_typeof")) {
            return nullptr;
        }
        if (t != napi_undefined) {
            if (t != napi_boolean) {
                return napi::throw_type_error(env, nullptr, "Expected first argument to be a boolean");
            }
            if (!napi::check_status(env, napi_get_value_bool(env, args[0], &toggle), "napi_get_value_bool")) {
                return nullptr;
            }
        }
    }
    wrap->pluck = toggle;
    return this_arg;
}

bool read_cb_args(napi_env env, napi_callback_info info, napi_value* this_arg, std::vector<napi_value>* out_args) {
    size_t argc = 0;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, nullptr, this_arg, nullptr), "napi_get_cb_info(len)")) {
        return false;
    }
    out_args->resize(argc);
    if (argc > 0) {
        if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, out_args->data(), this_arg, nullptr), "napi_get_cb_info")) {
            return false;
        }
    }
    return true;
}

napi_value statement_run(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    std::vector<napi_value> args;
    if (!read_cb_args(env, info, &this_arg, &args)) {
        return nullptr;
    }
    auto* wrap = unwrap_statement(env, this_arg);
    if (wrap == nullptr) return nullptr;
    if (wrap->stmt->is_busy()) {
        return napi::throw_type_error(env, nullptr, "This statement is busy executing a query");
    }

    if (!bind_parameters(env, *wrap->stmt, args.size(), args.data())) {
        wrap->stmt->reset();
        wrap->stmt->clear_bindings();
        return nullptr;
    }

    try {
        const RunResult res = wrap->stmt->run();
        napi_value out = napi::make_object(env);
        if (out == nullptr) return nullptr;
        napi_value changes_val = nullptr;
        napi_value rowid_val = nullptr;
        napi_create_int64(env, res.changes, &changes_val);
        napi_create_int64(env, res.last_insert_rowid, &rowid_val);
        if (!napi::set_named(env, out, "changes", changes_val)) return nullptr;
        if (!napi::set_named(env, out, "lastInsertRowid", rowid_val)) return nullptr;
        return out;
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    }
}

napi_value statement_get(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    std::vector<napi_value> args;
    if (!read_cb_args(env, info, &this_arg, &args)) {
        return nullptr;
    }
    auto* wrap = unwrap_statement(env, this_arg);
    if (wrap == nullptr) return nullptr;
    if (wrap->stmt->is_busy()) {
        return napi::throw_type_error(env, nullptr, "This statement is busy executing a query");
    }

    struct ResetGuard {
        Statement* s;
        ~ResetGuard() {
            if (s->is_open()) {
                s->reset();
                s->clear_bindings();
            }
        }
    } guard{wrap->stmt.get()};

    if (!bind_parameters(env, *wrap->stmt, args.size(), args.data())) {
        return nullptr;
    }

    try {
        std::vector<Value> values;
        if (!wrap->stmt->step_row(values)) {
            napi_value undef = nullptr;
            napi_get_undefined(env, &undef);
            return undef;
        }
        std::vector<napi_value> keys;
        if (!wrap->pluck && !make_column_keys(env, *wrap->stmt, &keys)) {
            return nullptr;
        }
        return build_row_object(env, keys, values, wrap->pluck);
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    }
}

napi_value statement_all(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    std::vector<napi_value> args;
    if (!read_cb_args(env, info, &this_arg, &args)) {
        return nullptr;
    }
    auto* wrap = unwrap_statement(env, this_arg);
    if (wrap == nullptr) return nullptr;
    if (wrap->stmt->is_busy()) {
        return napi::throw_type_error(env, nullptr, "This statement is busy executing a query");
    }

    struct ResetGuard {
        Statement* s;
        ~ResetGuard() {
            if (s->is_open()) {
                s->reset();
                s->clear_bindings();
            }
        }
    } guard{wrap->stmt.get()};

    if (!bind_parameters(env, *wrap->stmt, args.size(), args.data())) {
        return nullptr;
    }

    napi_value rows_array = nullptr;
    if (!napi::check_status(env, napi_create_array(env, &rows_array), "napi_create_array")) {
        return nullptr;
    }

    try {
        std::vector<napi_value> keys;
        std::vector<Value> values;
        uint32_t idx = 0;
        while (wrap->stmt->step_row(values)) {
            if (!wrap->pluck && keys.empty()) {
                if (!make_column_keys(env, *wrap->stmt, &keys)) {
                    return nullptr;
                }
            }
            napi_value row_val = build_row_object(env, keys, values, wrap->pluck);
            if (row_val == nullptr) {
                return nullptr;
            }
            if (!napi::check_status(env, napi_set_element(env, rows_array, idx++, row_val), "napi_set_element")) {
                return nullptr;
            }
        }
        return rows_array;
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    }
}

napi_value make_iter_result(napi_env env, napi_value value, bool done) {
    napi_value obj = napi::make_object(env);
    if (obj == nullptr) return nullptr;
    if (value == nullptr) {
        napi_get_undefined(env, &value);
    }
    if (!napi::set_named(env, obj, "value", value)) return nullptr;
    if (!napi::set_named(env, obj, "done", napi::make_bool(env, done))) return nullptr;
    return obj;
}

napi_value iterator_next(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    void* raw = nullptr;
    if (!napi::check_status(env, napi_unwrap(env, this_arg, &raw), "napi_unwrap(Iterator)")) {
        return nullptr;
    }
    auto* iter = static_cast<IteratorWrapper*>(raw);
    if (iter == nullptr || iter->done) {
        return make_iter_result(env, nullptr, true);
    }
    if (!iter->stmt || !iter->stmt->is_open()) {
        iter->finish();
        return napi::throw_type_error(env, nullptr, "The database connection is not open");
    }

    try {
        std::vector<Value> values;
        if (!iter->stmt->step_row(values)) {
            iter->finish();
            return make_iter_result(env, nullptr, true);
        }
        std::vector<napi_value> keys;
        if (!iter->pluck) {
            if (iter->cached_col_names.empty()) {
                iter->cached_col_names = iter->stmt->column_names();
            }
            keys.reserve(iter->cached_col_names.size());
            for (const auto& name : iter->cached_col_names) {
                napi_value key = napi::make_string(env, name);
                if (key == nullptr) {
                    iter->finish();
                    return nullptr;
                }
                keys.push_back(key);
            }
        }
        napi_value row_val = build_row_object(env, keys, values, iter->pluck);
        if (row_val == nullptr) {
            iter->finish();
            return nullptr;
        }
        return make_iter_result(env, row_val, false);
    } catch (const SqliteError& err) {
        iter->finish();
        return throw_sqlite_error(env, err);
    }
}

napi_value iterator_return(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    void* raw = nullptr;
    if (napi_unwrap(env, this_arg, &raw) == napi_ok && raw != nullptr) {
        static_cast<IteratorWrapper*>(raw)->finish();
    }
    return make_iter_result(env, nullptr, true);
}

napi_value iterator_self(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    return this_arg;
}

napi_value statement_iterate(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    std::vector<napi_value> args;
    if (!read_cb_args(env, info, &this_arg, &args)) {
        return nullptr;
    }
    auto* wrap = unwrap_statement(env, this_arg);
    if (wrap == nullptr) return nullptr;
    if (wrap->stmt->is_busy()) {
        return napi::throw_type_error(env, nullptr, "This statement is busy executing a query");
    }

    if (!bind_parameters(env, *wrap->stmt, args.size(), args.data())) {
        wrap->stmt->reset();
        wrap->stmt->clear_bindings();
        return nullptr;
    }

    napi_value iter_obj = napi::make_object(env);
    if (iter_obj == nullptr) {
        wrap->stmt->reset();
        wrap->stmt->clear_bindings();
        return nullptr;
    }

    auto* iter = new IteratorWrapper{wrap->stmt, wrap->pluck, false, {}};
    if (!napi::check_status(env, napi_wrap(env, iter_obj, iter, finalize_iterator, nullptr, nullptr), "napi_wrap(Iterator)")) {
        delete iter;
        return nullptr;
    }
    wrap->stmt->set_busy(true);

    if (!napi::set_named_function(env, iter_obj, "next", iterator_next)) {
        iter->finish();
        return nullptr;
    }
    if (!napi::set_named_function(env, iter_obj, "return", iterator_return)) {
        iter->finish();
        return nullptr;
    }

    // Attach `[Symbol.iterator]() { return this; }`.
    napi_value global = nullptr;
    napi_value symbol_ctor = nullptr;
    napi_value iterator_sym = nullptr;
    napi_value self_fn = nullptr;
    if (!napi::check_status(env, napi_get_global(env, &global), "napi_get_global")
        || !napi::check_status(env, napi_get_named_property(env, global, "Symbol", &symbol_ctor), "Symbol")
        || !napi::check_status(env, napi_get_named_property(env, symbol_ctor, "iterator", &iterator_sym), "Symbol.iterator")
        || !napi::check_status(env, napi_create_function(env, "[Symbol.iterator]", NAPI_AUTO_LENGTH, iterator_self, nullptr, &self_fn), "iterator_self")
        || !napi::check_status(env, napi_set_property(env, iter_obj, iterator_sym, self_fn), "set Symbol.iterator")) {
        iter->finish();
        return nullptr;
    }

    return iter_obj;
}

// ---------------------------------------------------------------------------
// Database wrapper
// ---------------------------------------------------------------------------

struct DatabaseWrapper {
    std::unique_ptr<Database> db;
    uint64_t savepoint_seq = 0;
};

void finalize_database(napi_env /* env */, void* native_obj, void* /* hint */) {
    delete static_cast<DatabaseWrapper*>(native_obj);
}

DatabaseWrapper* unwrap_database_raw(napi_env env, napi_value this_arg) {
    void* raw = nullptr;
    if (!napi::check_status(env, napi_unwrap(env, this_arg, &raw), "napi_unwrap(Database)")) {
        return nullptr;
    }
    return static_cast<DatabaseWrapper*>(raw);
}

DatabaseWrapper* unwrap_database_open(napi_env env, napi_value this_arg) {
    auto* wrap = unwrap_database_raw(env, this_arg);
    if (wrap == nullptr || !wrap->db || !wrap->db->is_open()) {
        napi::throw_type_error(env, nullptr, "The database connection is not open");
        return nullptr;
    }
    return wrap;
}

bool read_optional_bool(napi_env env, napi_value obj, const char* key, bool* out) {
    bool has = false;
    if (!napi::check_status(env, napi_has_named_property(env, obj, key, &has), "napi_has_named_property")) {
        return false;
    }
    if (!has) return true;
    napi_value val = nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, obj, key, &val), "napi_get_named_property")) {
        return false;
    }
    napi_valuetype t = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &t), "napi_typeof")) {
        return false;
    }
    if (t == napi_undefined) return true;
    if (t != napi_boolean) {
        napi::throw_type_error(env, nullptr, std::string("Expected option \"") + key + "\" to be a boolean");
        return false;
    }
    return napi::check_status(env, napi_get_value_bool(env, val, out), "napi_get_value_bool");
}

napi_value database_ctor(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }

    std::string filename = ":memory:";
    if (argc >= 1) {
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, args[0], &t), "napi_typeof")) {
            return nullptr;
        }
        if (t == napi_string) {
            if (!napi::read_utf8(env, args[0], &filename)) {
                return nullptr;
            }
        } else if (t != napi_undefined) {
            return napi::throw_type_error(env, nullptr, "Expected first argument to be a filename string");
        }
    }

    OpenOptions options{};
    if (argc >= 2) {
        napi_valuetype t = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, args[1], &t), "napi_typeof")) {
            return nullptr;
        }
        if (t == napi_object) {
            if (!read_optional_bool(env, args[1], "readonly", &options.readonly)) return nullptr;
            if (!read_optional_bool(env, args[1], "fileMustExist", &options.file_must_exist)) return nullptr;

            bool has_timeout = false;
            if (!napi::check_status(env, napi_has_named_property(env, args[1], "timeout", &has_timeout), "has timeout")) {
                return nullptr;
            }
            if (has_timeout) {
                napi_value tv = nullptr;
                if (!napi::check_status(env, napi_get_named_property(env, args[1], "timeout", &tv), "get timeout")) {
                    return nullptr;
                }
                napi_valuetype tt = napi_undefined;
                if (!napi::check_status(env, napi_typeof(env, tv, &tt), "typeof timeout")) {
                    return nullptr;
                }
                if (tt != napi_undefined) {
                    if (tt != napi_number) {
                        return napi::throw_type_error(env, nullptr, "Expected the \"timeout\" option to be a positive integer");
                    }
                    double td = 0;
                    if (!napi::check_status(env, napi_get_value_double(env, tv, &td), "get_value_double(timeout)")) {
                        return nullptr;
                    }
                    if (!std::isfinite(td) || std::trunc(td) != td || td < 0.0) {
                        return napi::throw_type_error(env, nullptr, "Expected the \"timeout\" option to be a positive integer");
                    }
                    if (td > static_cast<double>(std::numeric_limits<int>::max())) {
                        return throw_range_error(env, "Option \"timeout\" cannot be greater than 2147483647");
                    }
                    options.timeout_ms = static_cast<int>(td);
                }
            }
        } else if (t != napi_undefined && t != napi_null) {
            return napi::throw_type_error(env, nullptr, "Expected second argument to be an options object");
        }
    }

    try {
        auto* wrap = new DatabaseWrapper{std::make_unique<Database>(std::move(filename), options), 0};
        if (!napi::check_status(env, napi_wrap(env, this_arg, wrap, finalize_database, nullptr, nullptr), "napi_wrap(Database)")) {
            delete wrap;
            return nullptr;
        }
        return this_arg;
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    }
}

napi_value database_get_open(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_raw(env, this_arg);
    return napi::make_bool(env, wrap != nullptr && wrap->db && wrap->db->is_open());
}

napi_value database_get_in_transaction(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_raw(env, this_arg);
    return napi::make_bool(env, wrap != nullptr && wrap->db && wrap->db->in_transaction());
}

napi_value database_get_readonly(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_raw(env, this_arg);
    return napi::make_bool(env, wrap != nullptr && wrap->db && wrap->db->is_readonly());
}

napi_value database_get_memory(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_raw(env, this_arg);
    return napi::make_bool(env, wrap != nullptr && wrap->db && wrap->db->is_memory());
}

napi_value database_get_name(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_raw(env, this_arg);
    return napi::make_string(env, wrap && wrap->db ? wrap->db->name() : "");
}

napi_value database_prepare(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    void* data = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, &data), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_open(env, this_arg);
    if (wrap == nullptr) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a SQL string");
    }
    napi_valuetype t = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, args[0], &t), "napi_typeof")) {
        return nullptr;
    }
    if (t != napi_string) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a SQL string");
    }
    std::string sql;
    if (!napi::read_utf8(env, args[0], &sql)) {
        return nullptr;
    }

    auto* env_state = static_cast<SqliteEnvState*>(data);
    napi_value stmt_ctor = nullptr;
    if (!napi::check_status(env, napi_get_reference_value(env, env_state->statement_ctor_ref, &stmt_ctor), "get Statement ctor")) {
        return nullptr;
    }

    try {
        auto stmt = wrap->db->prepare(sql);
        auto* stmt_wrap = new StatementWrapper{std::move(stmt), false};
        napi_value ext = nullptr;
        if (!napi::check_status(env, napi_create_external(env, stmt_wrap, nullptr, nullptr, &ext), "napi_create_external")) {
            delete stmt_wrap;
            return nullptr;
        }
        napi_value instance = nullptr;
        if (!napi::check_status(env, napi_new_instance(env, stmt_ctor, 1, &ext, &instance), "napi_new_instance(Statement)")) {
            return nullptr;
        }
        return instance;
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    } catch (const std::invalid_argument& err) {
        return throw_range_error(env, err.what());
    }
}

napi_value database_exec(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_open(env, this_arg);
    if (wrap == nullptr) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a SQL string");
    }
    napi_valuetype t = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, args[0], &t), "napi_typeof")) {
        return nullptr;
    }
    if (t != napi_string) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a SQL string");
    }
    std::string sql;
    if (!napi::read_utf8(env, args[0], &sql)) {
        return nullptr;
    }

    try {
        wrap->db->exec(sql);
        return this_arg;
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    }
}

napi_value database_pragma(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_open(env, this_arg);
    if (wrap == nullptr) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a string");
    }
    napi_valuetype t0 = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, args[0], &t0), "napi_typeof")) {
        return nullptr;
    }
    if (t0 != napi_string) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a string");
    }
    std::string source;
    if (!napi::read_utf8(env, args[0], &source)) {
        return nullptr;
    }

    bool simple = false;
    if (argc >= 2) {
        napi_valuetype t1 = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, args[1], &t1), "napi_typeof")) {
            return nullptr;
        }
        if (t1 == napi_object) {
            if (!read_optional_bool(env, args[1], "simple", &simple)) {
                return nullptr;
            }
        } else if (t1 != napi_undefined && t1 != napi_null) {
            return napi::throw_type_error(env, nullptr, "Expected second argument to be an options object");
        }
    }

    try {
        auto stmt = wrap->db->prepare("PRAGMA " + source);
        if (simple) {
            std::vector<Value> values;
            if (!stmt->step_row(values) || values.empty()) {
                napi_value undef = nullptr;
                napi_get_undefined(env, &undef);
                return undef;
            }
            return value_to_napi(env, values[0]);
        }

        napi_value rows_array = nullptr;
        if (!napi::check_status(env, napi_create_array(env, &rows_array), "napi_create_array")) {
            return nullptr;
        }
        std::vector<napi_value> keys;
        std::vector<Value> values;
        uint32_t idx = 0;
        while (stmt->step_row(values)) {
            if (keys.empty() && !make_column_keys(env, *stmt, &keys)) {
                return nullptr;
            }
            napi_value row_val = build_row_object(env, keys, values, false);
            if (row_val == nullptr) return nullptr;
            if (!napi::check_status(env, napi_set_element(env, rows_array, idx++, row_val), "napi_set_element")) {
                return nullptr;
            }
        }
        return rows_array;
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    } catch (const std::invalid_argument& err) {
        return throw_range_error(env, err.what());
    }
}

napi_value database_close(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_raw(env, this_arg);
    if (wrap == nullptr || !wrap->db) {
        return this_arg;
    }
    try {
        wrap->db->close();
        return this_arg;
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    }
}

// ---------------------------------------------------------------------------
// db.transaction(fn) with .default / .deferred / .immediate / .exclusive
// ---------------------------------------------------------------------------

enum class TxMode {
    Default,
    Deferred,
    Immediate,
    Exclusive,
};

struct TxClosureData {
    napi_ref db_ref = nullptr;
    napi_ref fn_ref = nullptr;
    TxMode mode = TxMode::Default;
};

void finalize_tx_closure(napi_env env, void* data, void* /* hint */) {
    auto* closure = static_cast<TxClosureData*>(data);
    if (closure != nullptr) {
        if (closure->db_ref != nullptr) {
            napi_delete_reference(env, closure->db_ref);
        }
        if (closure->fn_ref != nullptr) {
            napi_delete_reference(env, closure->fn_ref);
        }
        delete closure;
    }
}

const char* begin_sql_for(TxMode mode) noexcept {
    switch (mode) {
        case TxMode::Deferred: return "BEGIN DEFERRED";
        case TxMode::Immediate: return "BEGIN IMMEDIATE";
        case TxMode::Exclusive: return "BEGIN EXCLUSIVE";
        case TxMode::Default:
        default:
            return "BEGIN";
    }
}

napi_value invoke_transaction(napi_env env, napi_callback_info info) {
    size_t argc = 0;
    napi_value this_arg = nullptr;
    void* raw_data = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, nullptr, &this_arg, &raw_data), "napi_get_cb_info(len)")) {
        return nullptr;
    }
    std::vector<napi_value> args(argc);
    if (argc > 0) {
        if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args.data(), &this_arg, &raw_data), "napi_get_cb_info")) {
            return nullptr;
        }
    }

    auto* closure = static_cast<TxClosureData*>(raw_data);
    napi_value db_val = nullptr;
    napi_value fn_val = nullptr;
    if (!napi::check_status(env, napi_get_reference_value(env, closure->db_ref, &db_val), "get db ref")
        || !napi::check_status(env, napi_get_reference_value(env, closure->fn_ref, &fn_val), "get fn ref")) {
        return nullptr;
    }
    auto* db_wrap = unwrap_database_open(env, db_val);
    if (db_wrap == nullptr) return nullptr;

    const bool nested = db_wrap->db->in_transaction();
    std::string sp_name;
    try {
        if (nested) {
            db_wrap->savepoint_seq += 1;
            sp_name = "_luker_sp_" + std::to_string(db_wrap->savepoint_seq);
            db_wrap->db->exec("SAVEPOINT " + sp_name);
        } else {
            db_wrap->db->exec(begin_sql_for(closure->mode));
        }
    } catch (const SqliteError& err) {
        return throw_sqlite_error(env, err);
    }

    napi_value result = nullptr;
    const napi_status call_status = napi_call_function(
        env,
        this_arg,
        fn_val,
        args.size(),
        args.empty() ? nullptr : args.data(),
        &result
    );

    if (call_status != napi_ok) {
        napi_value pending_exc = nullptr;
        bool has_exc = false;
        if (napi_is_exception_pending(env, &has_exc) == napi_ok && has_exc) {
            napi_get_and_clear_last_exception(env, &pending_exc);
        }
        try {
            if (db_wrap->db && db_wrap->db->is_open() && db_wrap->db->in_transaction()) {
                if (nested) {
                    db_wrap->db->exec("ROLLBACK TO SAVEPOINT " + sp_name);
                    db_wrap->db->exec("RELEASE SAVEPOINT " + sp_name);
                } else {
                    db_wrap->db->exec("ROLLBACK");
                }
            }
        } catch (...) {
            // Preserve the user callback's original exception.
        }
        if (pending_exc != nullptr) {
            napi_throw(env, pending_exc);
        }
        return nullptr;
    }

    try {
        if (db_wrap->db && db_wrap->db->is_open() && db_wrap->db->in_transaction()) {
            if (nested) {
                db_wrap->db->exec("RELEASE SAVEPOINT " + sp_name);
            } else {
                db_wrap->db->exec("COMMIT");
            }
        }
        return result;
    } catch (const SqliteError& err) {
        try {
            if (db_wrap->db && db_wrap->db->is_open() && db_wrap->db->in_transaction()) {
                if (nested) {
                    db_wrap->db->exec("ROLLBACK TO SAVEPOINT " + sp_name);
                    db_wrap->db->exec("RELEASE SAVEPOINT " + sp_name);
                } else {
                    db_wrap->db->exec("ROLLBACK");
                }
            }
        } catch (...) {
        }
        return throw_sqlite_error(env, err);
    }
}

napi_value create_tx_variant(napi_env env, napi_value db_val, napi_value fn_val, TxMode mode) {
    auto* data = new TxClosureData{};
    data->mode = mode;
    if (!napi::check_status(env, napi_create_reference(env, db_val, 1, &data->db_ref), "ref db")
        || !napi::check_status(env, napi_create_reference(env, fn_val, 1, &data->fn_ref), "ref fn")) {
        finalize_tx_closure(env, data, nullptr);
        return nullptr;
    }

    napi_value wrapped = nullptr;
    if (!napi::check_status(env, napi_create_function(env, "sqliteTransaction", NAPI_AUTO_LENGTH, invoke_transaction, data, &wrapped), "create tx fn")) {
        finalize_tx_closure(env, data, nullptr);
        return nullptr;
    }
    if (!napi::check_status(env, napi_add_finalizer(env, wrapped, data, finalize_tx_closure, nullptr, nullptr), "add tx finalizer")) {
        finalize_tx_closure(env, data, nullptr);
        return nullptr;
    }
    return wrapped;
}

napi_value database_transaction(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (unwrap_database_open(env, this_arg) == nullptr) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a function");
    }
    napi_valuetype t = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, args[0], &t), "napi_typeof")) {
        return nullptr;
    }
    if (t != napi_function) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a function");
    }

    napi_value fn_default = create_tx_variant(env, this_arg, args[0], TxMode::Default);
    napi_value fn_deferred = create_tx_variant(env, this_arg, args[0], TxMode::Deferred);
    napi_value fn_immediate = create_tx_variant(env, this_arg, args[0], TxMode::Immediate);
    napi_value fn_exclusive = create_tx_variant(env, this_arg, args[0], TxMode::Exclusive);
    if (!fn_default || !fn_deferred || !fn_immediate || !fn_exclusive) {
        return nullptr;
    }

    napi_value variants[4] = {fn_default, fn_deferred, fn_immediate, fn_exclusive};
    for (napi_value variant : variants) {
        napi_property_descriptor props[] = {
            {"default", nullptr, nullptr, nullptr, nullptr, fn_default, napi_default, nullptr},
            {"deferred", nullptr, nullptr, nullptr, nullptr, fn_deferred, napi_default, nullptr},
            {"immediate", nullptr, nullptr, nullptr, nullptr, fn_immediate, napi_default, nullptr},
            {"exclusive", nullptr, nullptr, nullptr, nullptr, fn_exclusive, napi_default, nullptr},
            {"database", nullptr, nullptr, nullptr, nullptr, this_arg, napi_enumerable, nullptr},
        };
        if (!napi::check_status(env, napi_define_properties(env, variant, 5, props), "define tx props")) {
            return nullptr;
        }
    }

    return fn_default;
}

// ---------------------------------------------------------------------------
// Async db.backup(destPath, options?) on libuv worker thread
// ---------------------------------------------------------------------------

struct BackupAsyncWork {
    std::shared_ptr<DatabaseState> db_state;
    std::string dest_path;
    int pages_per_step = 100;
    napi_deferred deferred = nullptr;
    napi_async_work work = nullptr;
    BackupResult result{};
    bool ok = false;
    int error_rc = 0;
    std::string error_code;
    std::string error_message;
};

void backup_execute(napi_env /* env */, void* data) {
    auto* job = static_cast<BackupAsyncWork*>(data);
    try {
        job->result = backup_database_state(job->db_state, job->dest_path, job->pages_per_step);
        job->ok = true;
    } catch (const SqliteError& err) {
        job->ok = false;
        job->error_rc = err.rc();
        job->error_code = err.code();
        job->error_message = err.what();
    } catch (const std::exception& err) {
        job->ok = false;
        job->error_rc = 1;
        job->error_code = "SQLITE_ERROR";
        job->error_message = err.what();
    }
}

void backup_complete(napi_env env, napi_status status, void* data) {
    auto* job = static_cast<BackupAsyncWork*>(data);
    if (status == napi_ok && job->ok) {
        napi_value out = napi::make_object(env);
        if (out != nullptr) {
            napi::set_named(env, out, "totalPages", napi::make_int32(env, job->result.total_pages));
            napi::set_named(env, out, "remainingPages", napi::make_int32(env, job->result.remaining_pages));
            napi_resolve_deferred(env, job->deferred, out);
        }
    } else {
        SqliteError err(
            job->error_rc,
            job->error_code.empty() ? "SQLITE_ERROR" : job->error_code,
            job->error_message.empty() ? "SQLite backup failed" : job->error_message
        );
        napi_value js_err = make_js_sqlite_error(env, err);
        napi_reject_deferred(env, job->deferred, js_err);
    }

    if (job->work != nullptr) {
        napi_delete_async_work(env, job->work);
    }
    delete job;
}

napi_value database_backup(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    napi_value this_arg = nullptr;
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, &this_arg, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    auto* wrap = unwrap_database_open(env, this_arg);
    if (wrap == nullptr) return nullptr;
    if (argc < 1) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a destination filename string");
    }
    napi_valuetype t0 = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, args[0], &t0), "napi_typeof")) {
        return nullptr;
    }
    if (t0 != napi_string) {
        return napi::throw_type_error(env, nullptr, "Expected first argument to be a destination filename string");
    }
    std::string dest_path;
    if (!napi::read_utf8(env, args[0], &dest_path) || dest_path.empty()) {
        if (!dest_path.empty()) return nullptr;
        return napi::throw_type_error(env, nullptr, "Backup destination filename cannot be empty");
    }

    int pages_per_step = 100;
    if (argc >= 2) {
        napi_valuetype t1 = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, args[1], &t1), "napi_typeof")) {
            return nullptr;
        }
        if (t1 == napi_object) {
            bool has_pages = false;
            if (napi_has_named_property(env, args[1], "pages", &has_pages) == napi_ok && has_pages) {
                napi_value pv = nullptr;
                if (napi_get_named_property(env, args[1], "pages", &pv) == napi_ok) {
                    int32_t pages = 100;
                    if (napi_get_value_int32(env, pv, &pages) == napi_ok && pages > 0) {
                        pages_per_step = pages;
                    }
                }
            }
        } else if (t1 != napi_undefined && t1 != napi_null) {
            return napi::throw_type_error(env, nullptr, "Expected second argument to be an options object");
        }
    }

    auto* job = new BackupAsyncWork{};
    job->db_state = wrap->db->state();
    job->dest_path = std::move(dest_path);
    job->pages_per_step = pages_per_step;

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &job->deferred, &promise), "napi_create_promise")) {
        delete job;
        return nullptr;
    }

    napi_value resource_name = napi::make_string(env, "luker_native:sqlite:backup");
    if (resource_name == nullptr
        || !napi::check_status(env, napi_create_async_work(env, nullptr, resource_name, backup_execute, backup_complete, job, &job->work), "napi_create_async_work")
        || !napi::check_status(env, napi_queue_async_work(env, job->work), "napi_queue_async_work")) {
        if (job->work != nullptr) {
            napi_delete_async_work(env, job->work);
        }
        delete job;
        return nullptr;
    }

    return promise;
}

}  // namespace

bool register_sqlite_module(napi_env env, napi_value root_exports) {
    auto* env_state = new SqliteEnvState{};

    const auto getter_attrs = static_cast<napi_property_attributes>(napi_enumerable | napi_configurable);
    napi_property_descriptor stmt_props[] = {
        {"source", nullptr, nullptr, statement_get_source, nullptr, nullptr, getter_attrs, nullptr},
        {"reader", nullptr, nullptr, statement_get_reader, nullptr, nullptr, getter_attrs, nullptr},
        {"readonly", nullptr, nullptr, statement_get_readonly, nullptr, nullptr, getter_attrs, nullptr},
        {"busy", nullptr, nullptr, statement_get_busy, nullptr, nullptr, getter_attrs, nullptr},
        {"run", nullptr, statement_run, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"get", nullptr, statement_get, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"all", nullptr, statement_all, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"iterate", nullptr, statement_iterate, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"pluck", nullptr, statement_pluck, nullptr, nullptr, nullptr, napi_default_method, nullptr},
    };

    napi_value stmt_ctor = nullptr;
    if (!napi::check_status(env, napi_define_class(env, "Statement", NAPI_AUTO_LENGTH, statement_ctor, nullptr, sizeof(stmt_props) / sizeof(stmt_props[0]), stmt_props, &stmt_ctor), "define Statement")) {
        delete env_state;
        return false;
    }
    if (!napi::check_status(env, napi_create_reference(env, stmt_ctor, 1, &env_state->statement_ctor_ref), "ref Statement")) {
        delete env_state;
        return false;
    }

    napi_property_descriptor db_props[] = {
        {"open", nullptr, nullptr, database_get_open, nullptr, nullptr, getter_attrs, nullptr},
        {"inTransaction", nullptr, nullptr, database_get_in_transaction, nullptr, nullptr, getter_attrs, nullptr},
        {"readonly", nullptr, nullptr, database_get_readonly, nullptr, nullptr, getter_attrs, nullptr},
        {"memory", nullptr, nullptr, database_get_memory, nullptr, nullptr, getter_attrs, nullptr},
        {"name", nullptr, nullptr, database_get_name, nullptr, nullptr, getter_attrs, nullptr},
        {"prepare", nullptr, database_prepare, nullptr, nullptr, nullptr, napi_default_method, env_state},
        {"pragma", nullptr, database_pragma, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"exec", nullptr, database_exec, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"transaction", nullptr, database_transaction, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"backup", nullptr, database_backup, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"close", nullptr, database_close, nullptr, nullptr, nullptr, napi_default_method, nullptr},
    };

    napi_value db_ctor = nullptr;
    if (!napi::check_status(env, napi_define_class(env, "Database", NAPI_AUTO_LENGTH, database_ctor, nullptr, sizeof(db_props) / sizeof(db_props[0]), db_props, &db_ctor), "define Database")) {
        napi_delete_reference(env, env_state->statement_ctor_ref);
        delete env_state;
        return false;
    }
    if (!napi::check_status(env, napi_create_reference(env, db_ctor, 1, &env_state->database_ctor_ref), "ref Database")) {
        napi_delete_reference(env, env_state->statement_ctor_ref);
        delete env_state;
        return false;
    }

    napi_add_env_cleanup_hook(env, cleanup_env_state, env_state);

    napi_value sqlite_ns = napi::make_object(env);
    if (sqlite_ns == nullptr) return false;
    if (!napi::set_named(env, sqlite_ns, "Database", db_ctor)) return false;
    if (!napi::set_named(env, sqlite_ns, "sqliteVersion", napi::make_string(env, library_version()))) return false;
    if (!napi::set_named(env, root_exports, "sqlite", sqlite_ns)) return false;

    return sqlite_engine_available();
}

}  // namespace luker::native

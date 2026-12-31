#include "image_engine.hpp"
#include "luker_native/modules.hpp"
#include "luker_native/napi_helpers.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <limits>
#include <memory>
#include <span>
#include <string>
#include <vector>

namespace luker::native {

namespace {

bool extract_buffer_span(napi_env env, napi_value value, std::span<const uint8_t>* out) {
    bool is_buffer = false;
    if (napi_is_buffer(env, value, &is_buffer) == napi_ok && is_buffer) {
        void* data = nullptr;
        size_t len = 0;
        if (!napi::check_status(env, napi_get_buffer_info(env, value, &data, &len), "napi_get_buffer_info")) {
            return false;
        }
        *out = std::span<const uint8_t>(static_cast<const uint8_t*>(data), len);
        return true;
    }

    bool is_typedarray = false;
    if (napi_is_typedarray(env, value, &is_typedarray) == napi_ok && is_typedarray) {
        napi_typedarray_type type;
        size_t length = 0;
        void* data = nullptr;
        napi_value arraybuffer = nullptr;
        size_t byte_offset = 0;
        if (!napi::check_status(
                env,
                napi_get_typedarray_info(env, value, &type, &length, &data, &arraybuffer, &byte_offset),
                "napi_get_typedarray_info")) {
            return false;
        }
        if (type != napi_uint8_array && type != napi_uint8_clamped_array) {
            napi::throw_type_error(env, "IMAGE_INVALID_BUFFER", "Expected Buffer or Uint8Array");
            return false;
        }
        *out = std::span<const uint8_t>(static_cast<const uint8_t*>(data), length);
        return true;
    }

    napi::throw_type_error(env, "IMAGE_INVALID_BUFFER", "Expected Buffer or Uint8Array");
    return false;
}

void finalize_owned_vector(napi_env /* env */, void* /* data */, void* hint) {
    delete static_cast<std::vector<uint8_t>*>(hint);
}

napi_value make_buffer_owned(napi_env env, std::vector<uint8_t>&& bytes) {
    if (bytes.empty()) {
        void* out_data = nullptr;
        napi_value result = nullptr;
        if (!napi::check_status(env, napi_create_buffer(env, 0, &out_data, &result), "napi_create_buffer")) {
            return nullptr;
        }
        return result;
    }
    auto holder = std::make_unique<std::vector<uint8_t>>(std::move(bytes));
    napi_value result = nullptr;
    const napi_status ext_status = napi_create_external_buffer(
        env,
        holder->size(),
        holder->data(),
        finalize_owned_vector,
        holder.get(),
        &result);
    if (ext_status == napi_ok) {
        holder.release();
        return result;
    }
    // Runtimes with V8 external-buffer restrictions (e.g. caged heap) require a managed copy.
    void* out_data = nullptr;
    if (!napi::check_status(
            env,
            napi_create_buffer_copy(env, holder->size(), holder->data(), &out_data, &result),
            "napi_create_buffer_copy")) {
        return nullptr;
    }
    return result;
}

napi_value create_error_value(napi_env env, const char* code, const std::string& message) {
    napi_value code_val = nullptr;
    napi_value msg_val = nullptr;
    napi_value err_val = nullptr;
    if (napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_val) != napi_ok) return nullptr;
    if (napi_create_string_utf8(env, message.data(), message.size(), &msg_val) != napi_ok) return nullptr;
    if (napi_create_error(env, code_val, msg_val, &err_val) != napi_ok) return nullptr;
    return err_val;
}

bool get_optional_property(napi_env env, napi_value obj, const char* key, napi_value* out, bool* present) {
    *present = false;
    *out = nullptr;
    bool has = false;
    if (!napi::check_status(env, napi_has_named_property(env, obj, key, &has), "napi_has_named_property")) {
        return false;
    }
    if (!has) {
        return true;
    }
    napi_value val = nullptr;
    if (!napi::check_status(env, napi_get_named_property(env, obj, key, &val), "napi_get_named_property")) {
        return false;
    }
    napi_valuetype type = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &type), "napi_typeof")) {
        return false;
    }
    if (type == napi_undefined || type == napi_null) {
        return true;
    }
    *out = val;
    *present = true;
    return true;
}

bool parse_number_prop(napi_env env, napi_value obj, const char* key, double* out) {
    napi_value val = nullptr;
    bool present = false;
    if (!get_optional_property(env, obj, key, &val, &present)) return false;
    if (!present) {
        napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", std::string("Missing numeric option: ") + key);
        return false;
    }
    napi_valuetype type = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, val, &type), "napi_typeof")) return false;
    if (type != napi_number) {
        napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", std::string("Expected number for option: ") + key);
        return false;
    }
    if (!napi::check_status(env, napi_get_value_double(env, val, out), "napi_get_value_double")) {
        return false;
    }
    if (!std::isfinite(*out)) {
        napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", std::string("Option must be a finite number: ") + key);
        return false;
    }
    return true;
}

bool parse_int32_prop(napi_env env, napi_value obj, const char* key, int32_t* out) {
    double v = 0.0;
    if (!parse_number_prop(env, obj, key, &v)) return false;
    if (v < static_cast<double>(std::numeric_limits<int32_t>::min())
        || v > static_cast<double>(std::numeric_limits<int32_t>::max())) {
        napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", std::string("Integer option out of range: ") + key);
        return false;
    }
    *out = static_cast<int32_t>(std::lround(v));
    return true;
}

bool parse_optional_max_pixels(napi_env env, napi_value opts_val, uint64_t* out_max_pixels) {
    *out_max_pixels = 0;
    if (opts_val == nullptr) return true;
    napi_valuetype type = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, opts_val, &type), "napi_typeof")) return false;
    if (type == napi_undefined || type == napi_null) return true;
    if (type != napi_object) {
        napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", "options must be an object");
        return false;
    }
    napi_value mp_val = nullptr;
    bool has_mp = false;
    if (!get_optional_property(env, opts_val, "maxPixels", &mp_val, &has_mp)) return false;
    if (!has_mp) return true;
    napi_valuetype mpt = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, mp_val, &mpt), "napi_typeof")) return false;
    if (mpt != napi_number) {
        napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", "options.maxPixels must be a positive finite number");
        return false;
    }
    double mp = 0.0;
    if (!napi::check_status(env, napi_get_value_double(env, mp_val, &mp), "napi_get_value_double")) return false;
    if (!std::isfinite(mp) || mp <= 0.0 || mp > 4503599627370495.0) {
        napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", "options.maxPixels must be a positive finite number");
        return false;
    }
    *out_max_pixels = static_cast<uint64_t>(std::floor(mp));
    return true;
}

bool parse_process_options(napi_env env, napi_value opts_val, image::ProcessOptions* out) {
    *out = image::ProcessOptions{};
    if (opts_val == nullptr) {
        return true;
    }
    napi_valuetype type = napi_undefined;
    if (!napi::check_status(env, napi_typeof(env, opts_val, &type), "napi_typeof")) return false;
    if (type == napi_undefined || type == napi_null) {
        return true;
    }
    if (type != napi_object) {
        napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", "options must be an object");
        return false;
    }

    napi_value crop_val = nullptr;
    bool has_crop = false;
    if (!get_optional_property(env, opts_val, "crop", &crop_val, &has_crop)) return false;
    if (has_crop) {
        napi_valuetype ct = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, crop_val, &ct), "napi_typeof")) return false;
        if (ct != napi_object) {
            napi::throw_type_error(env, "IMAGE_INVALID_CROP", "options.crop must be an object");
            return false;
        }
        out->crop.enabled = true;
        if (!parse_number_prop(env, crop_val, "x", &out->crop.x)) return false;
        if (!parse_number_prop(env, crop_val, "y", &out->crop.y)) return false;
        if (!parse_number_prop(env, crop_val, "width", &out->crop.width)) return false;
        if (!parse_number_prop(env, crop_val, "height", &out->crop.height)) return false;
    }

    napi_value resize_val = nullptr;
    bool has_resize = false;
    if (!get_optional_property(env, opts_val, "resize", &resize_val, &has_resize)) return false;
    if (has_resize) {
        napi_valuetype rt = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, resize_val, &rt), "napi_typeof")) return false;
        if (rt != napi_object) {
            napi::throw_type_error(env, "IMAGE_INVALID_RESIZE", "options.resize must be an object");
            return false;
        }
        out->resize.enabled = true;
        if (!parse_int32_prop(env, resize_val, "width", &out->resize.width)) return false;
        if (!parse_int32_prop(env, resize_val, "height", &out->resize.height)) return false;

        napi_value mode_val = nullptr;
        bool has_mode = false;
        if (!get_optional_property(env, resize_val, "mode", &mode_val, &has_mode)) return false;
        if (has_mode) {
            std::string mode;
            if (!napi::read_utf8(env, mode_val, &mode)) return false;
            if (mode == "exact") {
                out->resize.mode = image::ResizeMode::Exact;
            } else if (mode == "contain") {
                out->resize.mode = image::ResizeMode::Contain;
            } else if (mode == "cover") {
                out->resize.mode = image::ResizeMode::Cover;
            } else {
                napi::throw_type_error(env, "IMAGE_INVALID_RESIZE", "Unsupported resize mode: " + mode);
                return false;
            }
        }
    }

    napi_value format_val = nullptr;
    bool has_format = false;
    if (!get_optional_property(env, opts_val, "format", &format_val, &has_format)) return false;
    if (has_format) {
        std::string fmt;
        if (!napi::read_utf8(env, format_val, &fmt)) return false;
        if (fmt == "png") {
            out->format = image::OutputFormat::Png;
        } else if (fmt == "jpeg" || fmt == "jpg") {
            out->format = image::OutputFormat::Jpeg;
        } else if (fmt == "webp") {
            out->format = image::OutputFormat::Webp;
        } else {
            napi::throw_type_error(env, "IMAGE_INVALID_FORMAT", "Unsupported output format: " + fmt);
            return false;
        }
    }

    napi_value quality_val = nullptr;
    bool has_quality = false;
    if (!get_optional_property(env, opts_val, "quality", &quality_val, &has_quality)) return false;
    if (has_quality) {
        napi_valuetype qt = napi_undefined;
        if (!napi::check_status(env, napi_typeof(env, quality_val, &qt), "napi_typeof")) return false;
        if (qt != napi_number) {
            napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", "options.quality must be a finite number");
            return false;
        }
        double q = 95.0;
        if (!napi::check_status(env, napi_get_value_double(env, quality_val, &q), "napi_get_value_double")) {
            return false;
        }
        if (!std::isfinite(q)) {
            napi::throw_type_error(env, "IMAGE_INVALID_OPTIONS", "options.quality must be a finite number");
            return false;
        }
        const double clamped = std::clamp(q, -1000000.0, 1000000.0);
        out->quality = static_cast<int32_t>(std::lround(clamped));
    }

    if (!parse_optional_max_pixels(env, opts_val, &out->max_pixels)) {
        return false;
    }

    return true;
}

napi_value build_process_result_object(napi_env env, image::ProcessResult&& res) {
    napi_value obj = napi::make_object(env);
    if (obj == nullptr) return nullptr;
    if (!napi::set_named(env, obj, "buffer", make_buffer_owned(env, std::move(res.buffer)))) return nullptr;
    if (!napi::set_named(env, obj, "width", napi::make_int32(env, res.width))) return nullptr;
    if (!napi::set_named(env, obj, "height", napi::make_int32(env, res.height))) return nullptr;
    if (!napi::set_named(env, obj, "sourceWidth", napi::make_int32(env, res.source_width))) return nullptr;
    if (!napi::set_named(env, obj, "sourceHeight", napi::make_int32(env, res.source_height))) return nullptr;
    if (!napi::set_named(env, obj, "format", napi::make_string(env, res.format))) return nullptr;
    return obj;
}

napi_value napi_is_valid_png(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::make_bool(env, false);
    }
    bool is_buf = false;
    bool is_ta = false;
    if ((napi_is_buffer(env, args[0], &is_buf) != napi_ok || !is_buf)
        && (napi_is_typedarray(env, args[0], &is_ta) != napi_ok || !is_ta)) {
        return napi::make_bool(env, false);
    }
    std::span<const uint8_t> data;
    if (!extract_buffer_span(env, args[0], &data)) return nullptr;
    return napi::make_bool(env, image::is_valid_png(data));
}

napi_value napi_read_card_chunks(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "readCardChunks requires a PNG Buffer");
    }
    std::span<const uint8_t> data;
    if (!extract_buffer_span(env, args[0], &data)) return nullptr;

    try {
        const auto res = image::read_card_chunks(data);
        napi_value obj = napi::make_object(env);
        if (obj == nullptr) return nullptr;
        if (!napi::set_named(env, obj, "data", napi::make_string(env, res.data))) return nullptr;
        if (!napi::set_named(env, obj, "keyword", napi::make_string(env, res.keyword))) return nullptr;
        return obj;
    } catch (const image::ImageError& err) {
        return napi::throw_error(env, err.code().c_str(), err.what());
    } catch (const std::exception& err) {
        return napi::throw_error(env, "IMAGE_ERROR", err.what());
    }
}

napi_value napi_write_card_png(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 2) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "writeCardPng requires (pngBuffer, textChunks)");
    }
    std::span<const uint8_t> png_data;
    if (!extract_buffer_span(env, args[0], &png_data)) return nullptr;

    bool is_array = false;
    if (!napi::check_status(env, napi_is_array(env, args[1], &is_array), "napi_is_array") || !is_array) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "textChunks must be an array");
    }
    uint32_t count = 0;
    if (!napi::check_status(env, napi_get_array_length(env, args[1], &count), "napi_get_array_length")) {
        return nullptr;
    }

    std::vector<image::CardTextChunk> chunks;
    chunks.reserve(count);
    for (uint32_t i = 0; i < count; ++i) {
        napi_value elem = nullptr;
        if (!napi::check_status(env, napi_get_element(env, args[1], i, &elem), "napi_get_element")) {
            return nullptr;
        }
        napi_value kw_val = nullptr;
        napi_value data_val = nullptr;
        if (!napi::check_status(env, napi_get_named_property(env, elem, "keyword", &kw_val), "get keyword")) {
            return nullptr;
        }
        if (!napi::check_status(env, napi_get_named_property(env, elem, "data", &data_val), "get data")) {
            return nullptr;
        }
        image::CardTextChunk item;
        if (!napi::read_utf8(env, kw_val, &item.keyword)) return nullptr;
        if (!napi::read_utf8(env, data_val, &item.data)) return nullptr;
        chunks.push_back(std::move(item));
    }

    try {
        auto encoded = image::write_card_png(png_data, chunks);
        return make_buffer_owned(env, std::move(encoded));
    } catch (const image::ImageError& err) {
        return napi::throw_error(env, err.code().c_str(), err.what());
    } catch (const std::exception& err) {
        return napi::throw_error(env, "IMAGE_ERROR", err.what());
    }
}

napi_value napi_strip_card_metadata(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "stripCardMetadata requires a PNG Buffer");
    }
    std::span<const uint8_t> png_data;
    if (!extract_buffer_span(env, args[0], &png_data)) return nullptr;

    try {
        auto stripped = image::strip_card_metadata(png_data);
        return make_buffer_owned(env, std::move(stripped));
    } catch (const image::ImageError& err) {
        return napi::throw_error(env, err.code().c_str(), err.what());
    } catch (const std::exception& err) {
        return napi::throw_error(env, "IMAGE_ERROR", err.what());
    }
}

napi_value napi_probe_image(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "probeImage requires an image Buffer");
    }
    std::span<const uint8_t> data;
    if (!extract_buffer_span(env, args[0], &data)) return nullptr;

    try {
        const auto res = image::probe_image(data);
        napi_value obj = napi::make_object(env);
        if (obj == nullptr) return nullptr;
        if (!napi::set_named(env, obj, "format", napi::make_string(env, res.format))) return nullptr;
        if (!napi::set_named(env, obj, "width", napi::make_int32(env, res.width))) return nullptr;
        if (!napi::set_named(env, obj, "height", napi::make_int32(env, res.height))) return nullptr;
        if (!napi::set_named(env, obj, "isAnimated", napi::make_bool(env, res.is_animated))) return nullptr;
        return obj;
    } catch (const image::ImageError& err) {
        return napi::throw_error(env, err.code().c_str(), err.what());
    } catch (const std::exception& err) {
        return napi::throw_error(env, "IMAGE_ERROR", err.what());
    }
}

napi_value napi_average_color_hex(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "averageColorHex requires an image Buffer");
    }
    std::span<const uint8_t> data;
    if (!extract_buffer_span(env, args[0], &data)) return nullptr;

    uint64_t max_pixels = 0;
    if (!parse_optional_max_pixels(env, argc >= 2 ? args[1] : nullptr, &max_pixels)) {
        return nullptr;
    }

    try {
        const auto hex = image::average_color_hex(data, max_pixels);
        return napi::make_string(env, hex);
    } catch (const image::ImageError& err) {
        return napi::throw_error(env, err.code().c_str(), err.what());
    } catch (const std::exception& err) {
        return napi::throw_error(env, "IMAGE_ERROR", err.what());
    }
}

struct AsyncAvgColorJob {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    napi_ref input_ref = nullptr;
    std::span<const uint8_t> input_span;
    uint64_t max_pixels = 0;
    std::string hex;
    std::string error_code;
    std::string error_message;
    bool ok = false;
};

void execute_avg_color_async(napi_env /* env */, void* raw) {
    auto* job = static_cast<AsyncAvgColorJob*>(raw);
    try {
        job->hex = image::average_color_hex(job->input_span, job->max_pixels);
        job->ok = true;
    } catch (const image::ImageError& err) {
        job->error_code = err.code();
        job->error_message = err.what();
    } catch (const std::exception& err) {
        job->error_code = "IMAGE_ERROR";
        job->error_message = err.what();
    } catch (...) {
        job->error_code = "IMAGE_ERROR";
        job->error_message = "Unknown native image average color error";
    }
}

void complete_avg_color_async(napi_env env, napi_status status, void* raw) {
    std::unique_ptr<AsyncAvgColorJob> job(static_cast<AsyncAvgColorJob*>(raw));
    if (job->input_ref != nullptr) {
        napi_delete_reference(env, job->input_ref);
        job->input_ref = nullptr;
    }
    if (status == napi_cancelled) {
        napi_value err = create_error_value(env, "IMAGE_CANCELLED", "Async average color job cancelled");
        napi_reject_deferred(env, job->deferred, err);
    } else if (job->ok) {
        napi_value out = napi::make_string(env, job->hex);
        if (out != nullptr) {
            napi_resolve_deferred(env, job->deferred, out);
        } else {
            napi_value err = create_error_value(env, "IMAGE_ERROR", "Failed to construct hex string");
            napi_reject_deferred(env, job->deferred, err);
        }
    } else {
        napi_value err = create_error_value(
            env,
            job->error_code.empty() ? "IMAGE_ERROR" : job->error_code.c_str(),
            job->error_message.empty() ? "Average color calculation failed" : job->error_message);
        napi_reject_deferred(env, job->deferred, err);
    }
    napi_delete_async_work(env, job->work);
}

napi_value napi_average_color_hex_async(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "averageColorHexAsync requires an image Buffer");
    }
    std::span<const uint8_t> data;
    if (!extract_buffer_span(env, args[0], &data)) return nullptr;

    uint64_t max_pixels = 0;
    if (!parse_optional_max_pixels(env, argc >= 2 ? args[1] : nullptr, &max_pixels)) {
        return nullptr;
    }

    auto job = std::make_unique<AsyncAvgColorJob>();
    job->input_span = data;
    job->max_pixels = max_pixels;
    if (!napi::check_status(env, napi_create_reference(env, args[0], 1, &job->input_ref), "napi_create_reference")) {
        return nullptr;
    }

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &job->deferred, &promise), "napi_create_promise")) {
        napi_delete_reference(env, job->input_ref);
        return nullptr;
    }

    napi_value resource_name = napi::make_string(env, "luker.native.image.averageColorHexAsync");
    if (resource_name == nullptr) {
        napi_delete_reference(env, job->input_ref);
        return nullptr;
    }

    if (!napi::check_status(
            env,
            napi_create_async_work(
                env,
                nullptr,
                resource_name,
                execute_avg_color_async,
                complete_avg_color_async,
                job.get(),
                &job->work),
            "napi_create_async_work")) {
        napi_delete_reference(env, job->input_ref);
        return nullptr;
    }

    if (!napi::check_status(env, napi_queue_async_work(env, job->work), "napi_queue_async_work")) {
        napi_delete_async_work(env, job->work);
        napi_delete_reference(env, job->input_ref);
        return nullptr;
    }

    job.release();
    return promise;
}

napi_value napi_process_image(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "processImage requires an image Buffer");
    }
    std::span<const uint8_t> data;
    if (!extract_buffer_span(env, args[0], &data)) return nullptr;

    image::ProcessOptions opts;
    if (!parse_process_options(env, argc >= 2 ? args[1] : nullptr, &opts)) {
        return nullptr;
    }

    try {
        auto res = image::process_image(data, opts);
        return build_process_result_object(env, std::move(res));
    } catch (const image::ImageError& err) {
        return napi::throw_error(env, err.code().c_str(), err.what());
    } catch (const std::exception& err) {
        return napi::throw_error(env, "IMAGE_ERROR", err.what());
    }
}

struct AsyncProcessJob {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    napi_ref input_ref = nullptr;
    std::span<const uint8_t> input_span;
    image::ProcessOptions options;
    image::ProcessResult result;
    std::string error_code;
    std::string error_message;
    bool ok = false;
};

void execute_process_async(napi_env /* env */, void* raw) {
    auto* job = static_cast<AsyncProcessJob*>(raw);
    try {
        job->result = image::process_image(job->input_span, job->options);
        job->ok = true;
    } catch (const image::ImageError& err) {
        job->error_code = err.code();
        job->error_message = err.what();
    } catch (const std::exception& err) {
        job->error_code = "IMAGE_ERROR";
        job->error_message = err.what();
    } catch (...) {
        job->error_code = "IMAGE_ERROR";
        job->error_message = "Unknown native image processing error";
    }
}

void complete_process_async(napi_env env, napi_status status, void* raw) {
    std::unique_ptr<AsyncProcessJob> job(static_cast<AsyncProcessJob*>(raw));
    if (job->input_ref != nullptr) {
        napi_delete_reference(env, job->input_ref);
        job->input_ref = nullptr;
    }
    if (status == napi_cancelled) {
        napi_value err = create_error_value(env, "IMAGE_CANCELLED", "Async image job cancelled");
        napi_reject_deferred(env, job->deferred, err);
    } else if (job->ok) {
        napi_value out = build_process_result_object(env, std::move(job->result));
        if (out != nullptr) {
            napi_resolve_deferred(env, job->deferred, out);
        } else {
            napi_value err = create_error_value(env, "IMAGE_ERROR", "Failed to construct image result object");
            napi_reject_deferred(env, job->deferred, err);
        }
    } else {
        napi_value err = create_error_value(
            env,
            job->error_code.empty() ? "IMAGE_ERROR" : job->error_code.c_str(),
            job->error_message.empty() ? "Image processing failed" : job->error_message);
        napi_reject_deferred(env, job->deferred, err);
    }
    napi_delete_async_work(env, job->work);
}

napi_value napi_process_image_async(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (!napi::check_status(env, napi_get_cb_info(env, info, &argc, args, nullptr, nullptr), "napi_get_cb_info")) {
        return nullptr;
    }
    if (argc < 1) {
        return napi::throw_type_error(env, "IMAGE_INVALID_ARGS", "processImageAsync requires an image Buffer");
    }
    std::span<const uint8_t> data;
    if (!extract_buffer_span(env, args[0], &data)) return nullptr;

    image::ProcessOptions opts;
    if (!parse_process_options(env, argc >= 2 ? args[1] : nullptr, &opts)) {
        return nullptr;
    }

    auto job = std::make_unique<AsyncProcessJob>();
    job->input_span = data;
    job->options = opts;
    if (!napi::check_status(env, napi_create_reference(env, args[0], 1, &job->input_ref), "napi_create_reference")) {
        return nullptr;
    }

    napi_value promise = nullptr;
    if (!napi::check_status(env, napi_create_promise(env, &job->deferred, &promise), "napi_create_promise")) {
        napi_delete_reference(env, job->input_ref);
        return nullptr;
    }

    napi_value resource_name = napi::make_string(env, "luker.native.image.processImageAsync");
    if (resource_name == nullptr) {
        napi_delete_reference(env, job->input_ref);
        return nullptr;
    }

    if (!napi::check_status(
            env,
            napi_create_async_work(
                env,
                nullptr,
                resource_name,
                execute_process_async,
                complete_process_async,
                job.get(),
                &job->work),
            "napi_create_async_work")) {
        napi_delete_reference(env, job->input_ref);
        return nullptr;
    }

    if (!napi::check_status(env, napi_queue_async_work(env, job->work), "napi_queue_async_work")) {
        napi_delete_async_work(env, job->work);
        napi_delete_reference(env, job->input_ref);
        return nullptr;
    }

    job.release();
    return promise;
}

}  // namespace

bool register_image_module(napi_env env, napi_value root_exports) {
    napi_value ns = napi::make_object(env);
    if (ns == nullptr) return false;

    if (!napi::set_named_function(env, ns, "isValidPng", napi_is_valid_png)) return false;
    if (!napi::set_named_function(env, ns, "readCardChunks", napi_read_card_chunks)) return false;
    if (!napi::set_named_function(env, ns, "writeCardPng", napi_write_card_png)) return false;
    if (!napi::set_named_function(env, ns, "stripCardMetadata", napi_strip_card_metadata)) return false;
    if (!napi::set_named_function(env, ns, "probeImage", napi_probe_image)) return false;
    if (!napi::set_named_function(env, ns, "averageColorHex", napi_average_color_hex)) return false;
    if (!napi::set_named_function(env, ns, "averageColorHexAsync", napi_average_color_hex_async)) return false;
    if (!napi::set_named_function(env, ns, "processImage", napi_process_image)) return false;
    if (!napi::set_named_function(env, ns, "processImageAsync", napi_process_image_async)) return false;

    if (!napi::set_named(env, root_exports, "image", ns)) return false;
    return true;
}

}  // namespace luker::native

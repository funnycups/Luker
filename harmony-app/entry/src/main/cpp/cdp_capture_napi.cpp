// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

#include "cdp_capture_napi.h"

#include <atomic>
#include <memory>
#include <mutex>
#include <new>
#include <string>
#include <utility>

#include "cdp_capture_core.h"

namespace {

struct ListenerSlot {
    napi_env env = nullptr;
    napi_threadsafe_function tsfn = nullptr;
    std::atomic<bool> cancelled{false};
};

struct ListenerRegistry {
    std::mutex mutex;
    std::shared_ptr<ListenerSlot> current;
};

ListenerRegistry& listenerRegistry() {
    static ListenerRegistry registry;
    return registry;
}

luker::cdp::CaptureManager& captureManager() {
    // Construct listenerRegistry() before CaptureManager so registry outlives
    // ~CaptureManager() joining reader_thread_ during process teardown.
    (void)listenerRegistry();
    static luker::cdp::CaptureManager instance;
    return instance;
}

void envCleanupHook(void* arg) {
    auto* target = static_cast<ListenerSlot*>(arg);
    std::shared_ptr<ListenerSlot> to_release;
    {
        ListenerRegistry& reg = listenerRegistry();
        std::lock_guard<std::mutex> lock(reg.mutex);
        if (reg.current && reg.current.get() == target) {
            reg.current->cancelled.store(true, std::memory_order_release);
            to_release = std::move(reg.current);
        }
    }
    if (to_release && to_release->tsfn != nullptr) {
        napi_release_threadsafe_function(to_release->tsfn, napi_tsfn_abort);
    }
}

void tsfnFinalize(napi_env /*env*/, void* finalize_data, void* /*finalize_hint*/) {
    std::unique_ptr<std::shared_ptr<ListenerSlot>> holder(
        static_cast<std::shared_ptr<ListenerSlot>*>(finalize_data));
    if (!holder) {
        return;
    }
    ListenerRegistry& reg = listenerRegistry();
    std::lock_guard<std::mutex> lock(reg.mutex);
    if (*holder) {
        (*holder)->tsfn = nullptr;
        if (reg.current.get() == (*holder).get()) {
            reg.current.reset();
        }
    }
}

void tsfnCallJs(napi_env env, napi_value js_callback, void* context, void* data) {
    std::unique_ptr<std::string> path_ptr(static_cast<std::string*>(data));
    if (env == nullptr || js_callback == nullptr || context == nullptr) {
        return;
    }
    auto* slot = static_cast<ListenerSlot*>(context);
    if (slot->cancelled.load(std::memory_order_acquire)) {
        return;
    }
    napi_value undefined_val = nullptr;
    if (napi_get_undefined(env, &undefined_val) != napi_ok) {
        return;
    }
    const char* str = path_ptr ? path_ptr->c_str() : "";
    const size_t len = path_ptr ? path_ptr->size() : 0;
    napi_value arg = nullptr;
    if (napi_create_string_utf8(env, str, len, &arg) != napi_ok) {
        return;
    }
    napi_call_function(env, undefined_val, js_callback, 1, &arg, nullptr);
}

void dispatchTraceStateListener(const std::string& saved_path) {
    ListenerRegistry& reg = listenerRegistry();
    std::lock_guard<std::mutex> lock(reg.mutex);
    if (!reg.current || reg.current->cancelled.load(std::memory_order_acquire) ||
        reg.current->tsfn == nullptr) {
        return;
    }
    auto* payload = new (std::nothrow) std::string(saved_path);
    if (payload == nullptr) {
        return;
    }
    napi_status status = napi_call_threadsafe_function(
        reg.current->tsfn, payload, napi_tsfn_nonblocking);
    if (status != napi_ok) {
        delete payload;
    }
}

void releaseOldSlot(napi_env env, const std::shared_ptr<ListenerSlot>& old_slot) {
    if (!old_slot) {
        return;
    }
    if (old_slot->env == env) {
        napi_remove_env_cleanup_hook(env, envCleanupHook, old_slot.get());
    }
    if (old_slot->tsfn != nullptr) {
        napi_release_threadsafe_function(old_slot->tsfn, napi_tsfn_release);
    }
}

napi_value createError(napi_env env, const std::string& msg) {
    napi_value err_msg = nullptr;
    napi_create_string_utf8(env, msg.c_str(), msg.size(), &err_msg);
    napi_value err = nullptr;
    napi_create_error(env, nullptr, err_msg, &err);
    return err;
}

napi_value rejectedPromise(napi_env env, const std::string& msg) {
    napi_value promise = nullptr;
    napi_deferred deferred = nullptr;
    if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
        return nullptr;
    }
    napi_reject_deferred(env, deferred, createError(env, msg));
    return promise;
}

bool readUtf8Arg(napi_env env, napi_value val, std::string* out) {
    napi_valuetype type = napi_undefined;
    if (napi_typeof(env, val, &type) != napi_ok || type != napi_string) {
        return false;
    }
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) {
        return false;
    }
    out->assign(len, '\0');
    if (len > 0) {
        size_t copied = 0;
        if (napi_get_value_string_utf8(env, val, out->data(), len + 1, &copied) != napi_ok) {
            return false;
        }
        out->resize(copied);
    }
    return true;
}

bool readCaptureArgs(napi_env env,
                     napi_callback_info info,
                     std::string* target_path_out,
                     std::string* allowed_origin_out,
                     std::string* error_out) {
    size_t argc = 2;
    napi_value args[2] = {nullptr, nullptr};
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 2) {
        *error_out = "cdp-capture: expected targetPath and allowedOrigin arguments";
        return false;
    }
    if (!readUtf8Arg(env, args[0], target_path_out) || target_path_out->empty()) {
        *error_out = "cdp-capture: targetPath must be a non-empty string";
        return false;
    }
    if (!readUtf8Arg(env, args[1], allowed_origin_out)) {
        *error_out = "cdp-capture: allowedOrigin must be a string";
        return false;
    }
    return true;
}

struct AsyncStringWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    bool ok = false;
    std::string result;
    std::string error;

    virtual ~AsyncStringWork() = default;
    virtual void execute() = 0;
    virtual void onNotExecuted() {}
};

void executeAsyncStringWork(napi_env /*env*/, void* data) {
    auto* work = static_cast<AsyncStringWork*>(data);
    work->execute();
}

void completeAsyncStringWork(napi_env env, napi_status status, void* data) {
    std::unique_ptr<AsyncStringWork> work(static_cast<AsyncStringWork*>(data));
    if (work->work != nullptr) {
        napi_delete_async_work(env, work->work);
        work->work = nullptr;
    }
    if (status != napi_ok) {
        work->onNotExecuted();
        const std::string msg = !work->error.empty()
            ? work->error
            : "cdp-capture: async work cancelled";
        napi_reject_deferred(env, work->deferred, createError(env, msg));
        return;
    }
    if (!work->ok) {
        const std::string msg = !work->error.empty()
            ? work->error
            : "cdp-capture: operation failed";
        napi_reject_deferred(env, work->deferred, createError(env, msg));
        return;
    }
    napi_value res_val = nullptr;
    if (napi_create_string_utf8(env, work->result.c_str(), work->result.size(), &res_val) != napi_ok) {
        napi_reject_deferred(env, work->deferred,
                             createError(env, "cdp-capture: failed to create result string"));
        return;
    }
    napi_resolve_deferred(env, work->deferred, res_val);
}

napi_value queueAsyncStringWork(napi_env env,
                                const char* resource_label,
                                std::unique_ptr<AsyncStringWork> work) {
    napi_value promise = nullptr;
    napi_deferred deferred = nullptr;
    if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
        work->onNotExecuted();
        return nullptr;
    }
    work->deferred = deferred;

    napi_value resource_name = nullptr;
    if (napi_create_string_utf8(env, resource_label, NAPI_AUTO_LENGTH, &resource_name) != napi_ok) {
        work->onNotExecuted();
        napi_reject_deferred(env, deferred,
                             createError(env, "cdp-capture: failed to create async resource name"));
        return promise;
    }

    napi_async_work async_work = nullptr;
    if (napi_create_async_work(env,
                               nullptr,
                               resource_name,
                               executeAsyncStringWork,
                               completeAsyncStringWork,
                               work.get(),
                               &async_work) != napi_ok) {
        work->onNotExecuted();
        napi_reject_deferred(env, deferred,
                             createError(env, "cdp-capture: napi_create_async_work failed"));
        return promise;
    }
    work->work = async_work;

    if (napi_queue_async_work(env, async_work) != napi_ok) {
        napi_delete_async_work(env, async_work);
        work->work = nullptr;
        work->onNotExecuted();
        napi_reject_deferred(env, deferred,
                             createError(env, "cdp-capture: napi_queue_async_work failed"));
        return promise;
    }

    work.release();
    return promise;
}

struct HeapSnapshotWork final : AsyncStringWork {
    std::string target_path;
    std::string allowed_origin;

    HeapSnapshotWork(std::string path, std::string origin)
        : target_path(std::move(path)), allowed_origin(std::move(origin)) {}

    void execute() override {
        ok = captureManager().captureHeapSnapshot(
            luker::cdp::defaultWebViewSocketSpec(), allowed_origin, target_path, &error);
        if (ok) {
            result = target_path;
        }
    }

    void onNotExecuted() override {
        captureManager().endHeapCapture();
    }
};

struct StartTraceWork final : AsyncStringWork {
    std::shared_ptr<luker::cdp::CaptureManager::PendingStart> attempt;
    std::string target_path;
    std::string allowed_origin;

    StartTraceWork(std::shared_ptr<luker::cdp::CaptureManager::PendingStart> att,
                   std::string path,
                   std::string origin)
        : attempt(std::move(att)), target_path(std::move(path)), allowed_origin(std::move(origin)) {}

    void execute() override {
        bool cancelled = false;
        ok = captureManager().runTraceStart(
            attempt,
            luker::cdp::defaultWebViewSocketSpec(),
            allowed_origin,
            target_path,
            &cancelled,
            &error);
        if (ok) {
            result = cancelled ? std::string() : target_path;
        }
    }

    void onNotExecuted() override {
        captureManager().cancelPendingTraceStart(attempt);
    }
};

struct StopTraceWork final : AsyncStringWork {
    void execute() override {
        ok = captureManager().stopTrace(&result, &error);
    }
};

struct FinalizeTraceWork final : AsyncStringWork {
    void execute() override {
        result = captureManager().finalizeTrace();
        ok = true;
    }
};

napi_value CaptureHeapSnapshot(napi_env env, napi_callback_info info) {
    std::string target_path;
    std::string allowed_origin;
    std::string arg_error;
    if (!readCaptureArgs(env, info, &target_path, &allowed_origin, &arg_error)) {
        return rejectedPromise(env, arg_error);
    }
    if (!captureManager().tryBeginHeapCapture()) {
        return rejectedPromise(env, "cdp-capture: heap snapshot already in progress");
    }
    auto work = std::make_unique<HeapSnapshotWork>(std::move(target_path), std::move(allowed_origin));
    return queueAsyncStringWork(env, "luker.cdp.captureHeapSnapshot", std::move(work));
}

napi_value StartPerformanceTrace(napi_env env, napi_callback_info info) {
    std::string target_path;
    std::string allowed_origin;
    std::string arg_error;
    if (!readCaptureArgs(env, info, &target_path, &allowed_origin, &arg_error)) {
        return rejectedPromise(env, arg_error);
    }
    auto attempt = captureManager().claimTraceStart();
    if (!attempt) {
        return rejectedPromise(env, "cdp-capture: a trace is already recording");
    }
    auto work = std::make_unique<StartTraceWork>(
        std::move(attempt), std::move(target_path), std::move(allowed_origin));
    return queueAsyncStringWork(env, "luker.cdp.startPerformanceTrace", std::move(work));
}

napi_value StopPerformanceTrace(napi_env env, napi_callback_info /*info*/) {
    auto work = std::make_unique<StopTraceWork>();
    return queueAsyncStringWork(env, "luker.cdp.stopPerformanceTrace", std::move(work));
}

napi_value FinalizePerformanceTrace(napi_env env, napi_callback_info /*info*/) {
    auto work = std::make_unique<FinalizeTraceWork>();
    return queueAsyncStringWork(env, "luker.cdp.finalizePerformanceTrace", std::move(work));
}

napi_value IsPerformanceTraceRecording(napi_env env, napi_callback_info /*info*/) {
    napi_value result = nullptr;
    napi_get_boolean(env, captureManager().isTraceRecording(), &result);
    return result;
}

napi_value SetTraceStateListener(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = {nullptr};
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);

    napi_value undefined_val = nullptr;
    napi_get_undefined(env, &undefined_val);

    napi_valuetype arg_type = napi_undefined;
    if (argc >= 1 && args[0] != nullptr) {
        if (napi_typeof(env, args[0], &arg_type) != napi_ok) {
            napi_throw_type_error(env, nullptr, "setTraceStateListener: invalid callback argument");
            return undefined_val;
        }
    }

    if (argc == 0 || arg_type == napi_null || arg_type == napi_undefined) {
        std::shared_ptr<ListenerSlot> old_slot;
        {
            ListenerRegistry& reg = listenerRegistry();
            std::lock_guard<std::mutex> lock(reg.mutex);
            old_slot = std::move(reg.current);
            if (old_slot) {
                old_slot->cancelled.store(true, std::memory_order_release);
            }
        }
        captureManager().setOnUnexpectedFinalize(nullptr);
        releaseOldSlot(env, old_slot);
        return undefined_val;
    }

    if (arg_type != napi_function) {
        napi_throw_type_error(env, nullptr, "setTraceStateListener expects a function or null");
        return undefined_val;
    }

    auto new_slot = std::make_shared<ListenerSlot>();
    new_slot->env = env;

    napi_value resource_name = nullptr;
    if (napi_create_string_utf8(env, "luker.cdp.trace_state", NAPI_AUTO_LENGTH, &resource_name) != napi_ok) {
        napi_throw_error(env, nullptr, "setTraceStateListener: failed to create resource name");
        return undefined_val;
    }

    auto* finalize_holder = new std::shared_ptr<ListenerSlot>(new_slot);
    if (napi_create_threadsafe_function(env,
                                        args[0],
                                        nullptr,
                                        resource_name,
                                        0,
                                        1,
                                        finalize_holder,
                                        tsfnFinalize,
                                        new_slot.get(),
                                        tsfnCallJs,
                                        &new_slot->tsfn) != napi_ok) {
        delete finalize_holder;
        napi_throw_error(env, nullptr, "setTraceStateListener: napi_create_threadsafe_function failed");
        return undefined_val;
    }

    if (napi_add_env_cleanup_hook(env, envCleanupHook, new_slot.get()) != napi_ok) {
        napi_release_threadsafe_function(new_slot->tsfn, napi_tsfn_abort);
        napi_throw_error(env, nullptr, "setTraceStateListener: napi_add_env_cleanup_hook failed");
        return undefined_val;
    }

    std::shared_ptr<ListenerSlot> old_slot;
    {
        ListenerRegistry& reg = listenerRegistry();
        std::lock_guard<std::mutex> lock(reg.mutex);
        old_slot = std::move(reg.current);
        if (old_slot) {
            old_slot->cancelled.store(true, std::memory_order_release);
        }
        reg.current = std::move(new_slot);
    }

    captureManager().setOnUnexpectedFinalize(dispatchTraceStateListener);
    releaseOldSlot(env, old_slot);
    return undefined_val;
}

}  // namespace

extern "C" void registerCdpCaptureExports(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"captureHeapSnapshot", nullptr, CaptureHeapSnapshot, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"startPerformanceTrace", nullptr, StartPerformanceTrace, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stopPerformanceTrace", nullptr, StopPerformanceTrace, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"finalizePerformanceTrace", nullptr, FinalizePerformanceTrace, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"isPerformanceTraceRecording", nullptr, IsPerformanceTraceRecording, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"setTraceStateListener", nullptr, SetTraceStateListener, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
}

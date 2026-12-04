// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

#ifndef LUKER_CDP_CAPTURE_CORE_H
#define LUKER_CDP_CAPTURE_CORE_H

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace luker::cdp {

// Maximum assembled WebSocket message size (16 MiB) matching the cross-platform
// capture limit so large heap snapshot chunks stream cleanly without unbounded allocation.
constexpr size_t kCaptureMaxMessageBytes = 16 * 1024 * 1024;

// Number of newest trace artifacts retained on disk inside the capture directory.
constexpr size_t kRetainedTraceLimit = 2;

// Bounded wait (ms) for trailing Tracing.dataCollected / Tracing.tracingComplete
// during finalizeTrace() on page navigation or target loss.
constexpr int kFinalizeWaitTimeoutMs = 2000;

extern const char* const kTraceCategories;

struct SocketSpec {
    bool abstract_ns;
    std::string name;
};

SocketSpec defaultWebViewSocketSpec();

std::string originOf(std::string_view raw);

struct PageTarget {
    std::string id;
    std::string url;
    std::string ws_path;
};

bool selectPageTarget(std::string_view targets_json,
                      std::string_view allowed_origin,
                      PageTarget* out);

std::string selectBrowserWsPath(std::string_view version_json);

struct DataCollectedSlice {
    size_t start_offset;
    size_t length;
    size_t event_count;
};

bool extractDataCollectedEventsSlice(const uint8_t* data,
                                     size_t size,
                                     DataCollectedSlice* out);

class CaptureManager {
public:
    struct PendingStart;

    CaptureManager();
    ~CaptureManager();

    CaptureManager(const CaptureManager&) = delete;
    CaptureManager& operator=(const CaptureManager&) = delete;
    CaptureManager(CaptureManager&&) = delete;
    CaptureManager& operator=(CaptureManager&&) = delete;

    bool tryBeginHeapCapture();
    void endHeapCapture();

    bool captureHeapSnapshot(const SocketSpec& spec,
                             std::string_view allowed_origin,
                             const std::string& target_path,
                             std::string* error_out);

    // Synchronous per-attempt admission slot so callers can reserve a start
    // on the main thread before dispatching async work.
    std::shared_ptr<PendingStart> claimTraceStart();
    void cancelPendingTraceStart(const std::shared_ptr<PendingStart>& attempt = nullptr);

    // Returns true when tracing started (*cancelled_out == false) or when
    // cooperatively cancelled (*cancelled_out == true, target deleted).
    // Returns false only on genuine error (populating error_out).
    bool runTraceStart(const std::shared_ptr<PendingStart>& attempt,
                       const SocketSpec& spec,
                       std::string_view allowed_origin,
                       const std::string& target_path,
                       bool* cancelled_out,
                       std::string* error_out);

    bool startTrace(const SocketSpec& spec,
                    std::string_view allowed_origin,
                    const std::string& target_path,
                    bool* cancelled_out,
                    std::string* error_out);

    // Stops an active recording or cooperatively cancels an in-flight start
    // (setting *saved_path_out = "" and returning true).
    bool stopTrace(std::string* saved_path_out, std::string* error_out);

    // Joins any in-flight finalization (or triggers bounded-wait finalization)
    // and returns the sealed path, or "" if cancelled or zero events captured.
    std::string finalizeTrace();

    bool isTraceRecording() const;

    void setOnUnexpectedFinalize(std::function<void(const std::string& saved_path)> cb);

private:
    struct TraceSession;

    void readerLoop(const std::shared_ptr<TraceSession>& session);
    std::string sealAndCleanupSession(const std::shared_ptr<TraceSession>& session,
                                      bool keep_when_empty,
                                      std::string* error_out);
    void collectJoinableThreadsLocked(std::vector<std::thread>* to_join);
    void joinThreads(std::vector<std::thread>& threads);

    std::atomic<bool> heap_in_flight_{false};
    std::mutex heap_op_mutex_;

    mutable std::mutex trace_mutex_;
    std::shared_ptr<PendingStart> pending_start_;
    std::shared_ptr<TraceSession> active_session_;
    std::thread reader_thread_;
    std::vector<std::thread> retired_threads_;
    std::function<void(const std::string& saved_path)> on_unexpected_finalize_;
    bool destroying_{false};
};

}  // namespace luker::cdp

#endif  // LUKER_CDP_CAPTURE_CORE_H

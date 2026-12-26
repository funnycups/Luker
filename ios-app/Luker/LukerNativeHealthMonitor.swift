// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Tracks OS memory-pressure notifications, WKWebView content-process exits,
/// and the foreground crash-loop circuit breaker exposed through `LukerIOS`.
final class LukerNativeHealthMonitor {
    enum RecoveryDecision: Equatable {
        case autoReload
        case fallbackNativeAlert
    }

    static let shared = LukerNativeHealthMonitor()

    static let platform = "ios"
    /// Algorithmic sliding window defining when repeated foreground WebContent
    /// terminations trip the crash-loop circuit breaker.
    static let crashLoopWindowMs: Int64 = 60_000
    /// Algorithmic threshold: second foreground WebContent termination within
    /// `crashLoopWindowMs` falls back to the native recovery alert.
    static let crashLoopThreshold = 2
    /// downstream-limit(hardware): bounds the in-process memory-pressure ring
    /// to the latest 32 OS memory callbacks to avoid unbounded retained payloads.
    static let pressureEventRingCapacity = 32

    private static let crashLoopWindow: TimeInterval = TimeInterval(crashLoopWindowMs) / 1000.0

    private let lock = NSLock()
    private let memoryMetricsProvider: () -> [String: Any]
    private let notificationCenter: NotificationCenter
    private var memoryWarningObserver: NSObjectProtocol?
    private var memoryPressureSource: DispatchSourceMemoryPressure?
    private var onHealthEvent: (([String: Any]) -> Void)?
    private var recentPressureEvents: [[String: Any]] = []
    private var recentForegroundCrashTimestamps: [Date] = []
    private var pendingRendererExit: [String: Any]?
    private var lastRendererExit: [String: Any]?

    init(
        memoryMetricsProvider: @escaping () -> [String: Any] = LukerNativeHealthMonitor.defaultMemoryMetricsProvider,
        notificationCenter: NotificationCenter = .default
    ) {
        self.memoryMetricsProvider = memoryMetricsProvider
        self.notificationCenter = notificationCenter
    }

    deinit {
        stop()
    }

    func start(onHealthEvent: (([String: Any]) -> Void)? = nil) {
        stop()

        #if canImport(UIKit)
        let observer = notificationCenter.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.recordMemoryPressure(severity: "critical", reason: "didReceiveMemoryWarning")
        }
        #endif

        let source = DispatchSource.makeMemoryPressureSource(
            eventMask: [.warning, .critical],
            queue: .main
        )
        source.setEventHandler { [weak self, weak source] in
            guard let self, let source else { return }
            let data = source.data
            if data.contains(.critical) {
                self.recordMemoryPressure(severity: "critical", reason: "memoryPressureCritical")
            } else if data.contains(.warning) {
                self.recordMemoryPressure(severity: "warning", reason: "memoryPressureWarning")
            }
        }

        let previousObserver: NSObjectProtocol?
        let previousSource: DispatchSourceMemoryPressure?
        lock.lock()
        self.onHealthEvent = onHealthEvent
        previousObserver = memoryWarningObserver
        #if canImport(UIKit)
        memoryWarningObserver = observer
        #else
        memoryWarningObserver = nil
        #endif
        previousSource = memoryPressureSource
        memoryPressureSource = source
        lock.unlock()

        if let previousObserver {
            notificationCenter.removeObserver(previousObserver)
        }
        if let previousSource {
            previousSource.cancel()
        }
        source.resume()
    }

    func stop() {
        let observerToRemove: NSObjectProtocol?
        let sourceToCancel: DispatchSourceMemoryPressure?
        lock.lock()
        observerToRemove = memoryWarningObserver
        memoryWarningObserver = nil
        sourceToCancel = memoryPressureSource
        memoryPressureSource = nil
        onHealthEvent = nil
        lock.unlock()

        if let observerToRemove {
            notificationCenter.removeObserver(observerToRemove)
        }
        if let sourceToCancel {
            sourceToCancel.cancel()
        }
    }

    @discardableResult
    func recordMemoryPressure(
        severity: String,
        reason: String,
        now: Date = Date()
    ) -> [String: Any] {
        let metrics = memoryMetricsProvider()
        let (processMemory, systemMemory) = Self.splitMemoryMetrics(metrics)
        let event: [String: Any] = [
            "platform": Self.platform,
            "kind": "memory_pressure",
            "severity": severity,
            "reason": reason,
            "timestamp": Self.epochMilliseconds(from: now),
            "shouldPrompt": severity == "critical",
            "processMemory": processMemory,
            "systemMemory": systemMemory,
            "previousCrash": NSNull(),
        ]

        let callback: (([String: Any]) -> Void)?
        lock.lock()
        if recentPressureEvents.count >= Self.pressureEventRingCapacity {
            recentPressureEvents.removeFirst(recentPressureEvents.count - Self.pressureEventRingCapacity + 1)
        }
        recentPressureEvents.append(event)
        callback = onHealthEvent
        lock.unlock()

        if let callback {
            if Thread.isMainThread {
                callback(event)
            } else {
                DispatchQueue.main.async {
                    callback(event)
                }
            }
        }
        return event
    }

    func recordWebContentTermination(
        url: String?,
        wasActive: Bool,
        now: Date = Date()
    ) -> RecoveryDecision {
        let metrics = memoryMetricsProvider()
        let (processMemory, systemMemory) = Self.splitMemoryMetrics(metrics)

        lock.lock()
        let decision: RecoveryDecision
        if wasActive {
            pruneExpiredForegroundCrashes(relativeTo: now)
            recentForegroundCrashTimestamps.append(now)
            decision = recentForegroundCrashTimestamps.count >= Self.crashLoopThreshold
                ? .fallbackNativeAlert
                : .autoReload
        } else {
            decision = .autoReload
        }

        let crashLoopDetected = decision == .fallbackNativeAlert
        let payload: [String: Any] = [
            "platform": Self.platform,
            "kind": "renderer_recovered",
            "severity": wasActive ? "critical" : "warning",
            "reason": "web_content_terminated",
            "timestamp": Self.epochMilliseconds(from: now),
            "shouldPrompt": wasActive,
            "crashLoopDetected": crashLoopDetected,
            "processMemory": processMemory,
            "systemMemory": systemMemory,
            "previousCrash": [
                "url": (url as Any?) ?? NSNull(),
                "wasActive": wasActive,
                "crashLoopDetected": crashLoopDetected,
            ],
        ]

        // Preserve an unconsumed foreground crash notice if iOS reclaims
        // WebContent in the background before the page calls consume.
        let existingPendingPrompts = (pendingRendererExit?["shouldPrompt"] as? Bool) == true
        if wasActive || !existingPendingPrompts {
            pendingRendererExit = payload
        }
        lastRendererExit = payload
        lock.unlock()

        return decision
    }

    func consumePendingRendererExit() -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        let pending = pendingRendererExit
        pendingRendererExit = nil
        return pending
    }

    func currentHealthSnapshot() -> [String: Any] {
        let metrics = memoryMetricsProvider()
        lock.lock()
        let pressureCopy = recentPressureEvents
        let exitSource = pendingRendererExit ?? lastRendererExit
        lock.unlock()

        return [
            "platform": Self.platform,
            "current": metrics,
            "recentPressureEvents": pressureCopy,
            "pendingOrLastRendererExit": (exitSource as Any?) ?? NSNull(),
            "cdpMetricsSeries": [[String: Any]](),
        ]
    }

    private func pruneExpiredForegroundCrashes(relativeTo now: Date) {
        recentForegroundCrashTimestamps.removeAll { timestamp in
            now.timeIntervalSince(timestamp) > Self.crashLoopWindow
        }
    }

    private static func epochMilliseconds(from date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1000).rounded())
    }

    private static func splitMemoryMetrics(_ metrics: [String: Any]) -> (processMemory: [String: Any], systemMemory: Any) {
        var processMemory: [String: Any] = [:]
        for key in ["physFootprintBytes", "residentBytes", "osProcAvailableBytes"] {
            if let value = metrics[key] {
                processMemory[key] = value
            }
        }
        let systemMemory: Any
        if let physicalMemoryBytes = metrics["physicalMemoryBytes"] {
            systemMemory = ["physicalMemoryBytes": physicalMemoryBytes]
        } else {
            systemMemory = NSNull()
        }
        return (processMemory, systemMemory)
    }

    private static func defaultMemoryMetricsProvider() -> [String: Any] {
        #if canImport(UIKit)
        return LukerDiagnosticsExporter.collectProcessMemoryMetrics()
        #else
        return ["physicalMemoryBytes": ProcessInfo.processInfo.physicalMemory]
        #endif
    }
}

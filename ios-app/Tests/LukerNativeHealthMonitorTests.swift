// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import XCTest

final class LukerNativeHealthMonitorTests: XCTestCase {
    private let baseTime = Date(timeIntervalSince1970: 1_700_000_000)

    private func makeMockMetrics(
        physFootprint: UInt64 = 120_000_000,
        resident: UInt64 = 180_000_000,
        osProcAvailable: UInt64 = 512_000_000,
        physicalMemory: UInt64 = 4_000_000_000
    ) -> [String: Any] {
        [
            "physFootprintBytes": physFootprint,
            "residentBytes": resident,
            "osProcAvailableBytes": osProcAvailable,
            "physicalMemoryBytes": physicalMemory,
        ]
    }

    func testBackgroundTerminationsAutoReloadSilentlyAndNeverTripForegroundBreaker() {
        let monitor = LukerNativeHealthMonitor(memoryMetricsProvider: { self.makeMockMetrics() })

        for offset in [0.0, 5.0, 10.0, 20.0] {
            let decision = monitor.recordWebContentTermination(
                url: "http://127.0.0.1:8000/",
                wasActive: false,
                now: baseTime.addingTimeInterval(offset)
            )
            XCTAssertEqual(decision, .autoReload)
        }

        let consumed = monitor.consumePendingRendererExit()
        XCTAssertNotNil(consumed)
        XCTAssertEqual(consumed?["platform"] as? String, "ios")
        XCTAssertEqual(consumed?["kind"] as? String, "renderer_recovered")
        XCTAssertEqual(consumed?["severity"] as? String, "warning")
        XCTAssertEqual(consumed?["reason"] as? String, "web_content_terminated")
        XCTAssertEqual(consumed?["shouldPrompt"] as? Bool, false)
        XCTAssertEqual(consumed?["crashLoopDetected"] as? Bool, false)
        XCTAssertEqual(consumed?["timestamp"] as? Int64, Int64((baseTime.addingTimeInterval(20.0).timeIntervalSince1970 * 1000).rounded()))

        let previousCrash = consumed?["previousCrash"] as? [String: Any]
        XCTAssertEqual(previousCrash?["url"] as? String, "http://127.0.0.1:8000/")
        XCTAssertEqual(previousCrash?["wasActive"] as? Bool, false)
        XCTAssertEqual(previousCrash?["crashLoopDetected"] as? Bool, false)

        // Repeated background terminations must not prime the foreground crash-loop window.
        let firstForeground = monitor.recordWebContentTermination(
            url: "http://127.0.0.1:8000/",
            wasActive: true,
            now: baseTime.addingTimeInterval(25.0)
        )
        XCTAssertEqual(firstForeground, .autoReload)
        let pendingForeground = monitor.consumePendingRendererExit()
        XCTAssertEqual(pendingForeground?["shouldPrompt"] as? Bool, true)
        XCTAssertEqual(pendingForeground?["crashLoopDetected"] as? Bool, false)
        XCTAssertNil(monitor.consumePendingRendererExit())
    }

    func testForegroundTerminationAutoReloadsOnceThenTripsAndResetsAfterWindow() {
        let monitor = LukerNativeHealthMonitor(memoryMetricsProvider: { self.makeMockMetrics() })

        let first = monitor.recordWebContentTermination(
            url: "http://127.0.0.1:8000/chat",
            wasActive: true,
            now: baseTime
        )
        XCTAssertEqual(first, .autoReload)

        let pending = monitor.consumePendingRendererExit()
        XCTAssertNotNil(pending)
        XCTAssertEqual(pending?["platform"] as? String, "ios")
        XCTAssertEqual(pending?["kind"] as? String, "renderer_recovered")
        XCTAssertEqual(pending?["severity"] as? String, "critical")
        XCTAssertEqual(pending?["reason"] as? String, "web_content_terminated")
        XCTAssertEqual(pending?["shouldPrompt"] as? Bool, true)
        XCTAssertEqual(pending?["crashLoopDetected"] as? Bool, false)
        XCTAssertEqual(pending?["timestamp"] as? Int64, Int64((baseTime.timeIntervalSince1970 * 1000).rounded()))
        let processMemory = pending?["processMemory"] as? [String: Any]
        XCTAssertEqual(processMemory?["physFootprintBytes"] as? UInt64, 120_000_000)
        XCTAssertEqual(processMemory?["residentBytes"] as? UInt64, 180_000_000)
        XCTAssertEqual(processMemory?["osProcAvailableBytes"] as? UInt64, 512_000_000)
        let systemMemory = pending?["systemMemory"] as? [String: Any]
        XCTAssertEqual(systemMemory?["physicalMemoryBytes"] as? UInt64, 4_000_000_000)
        XCTAssertNil(monitor.consumePendingRendererExit())

        let second = monitor.recordWebContentTermination(
            url: "http://127.0.0.1:8000/chat",
            wasActive: true,
            now: baseTime.addingTimeInterval(60.0)
        )
        XCTAssertEqual(second, .fallbackNativeAlert)
        let secondPending = monitor.consumePendingRendererExit()
        XCTAssertEqual(secondPending?["shouldPrompt"] as? Bool, true)
        XCTAssertEqual(secondPending?["crashLoopDetected"] as? Bool, true)
        let secondPrev = secondPending?["previousCrash"] as? [String: Any]
        XCTAssertEqual(secondPrev?["crashLoopDetected"] as? Bool, true)
        XCTAssertEqual(secondPrev?["wasActive"] as? Bool, true)

        // Past the 60 s window from the prior exits, the breaker resets to auto-reload.
        let afterWindow = monitor.recordWebContentTermination(
            url: "http://127.0.0.1:8000/chat",
            wasActive: true,
            now: baseTime.addingTimeInterval(120.001)
        )
        XCTAssertEqual(afterWindow, .autoReload)
        let afterWindowPending = monitor.consumePendingRendererExit()
        XCTAssertEqual(afterWindowPending?["crashLoopDetected"] as? Bool, false)
    }

    func testBackgroundReclamationPreservesUnconsumedForegroundCrashPendingExit() {
        let monitor = LukerNativeHealthMonitor(memoryMetricsProvider: { self.makeMockMetrics() })

        XCTAssertEqual(
            monitor.recordWebContentTermination(url: "http://127.0.0.1:8000/fg", wasActive: true, now: baseTime),
            .autoReload
        )
        XCTAssertEqual(
            monitor.recordWebContentTermination(url: "http://127.0.0.1:8000/bg", wasActive: false, now: baseTime.addingTimeInterval(3.0)),
            .autoReload
        )

        let consumed = monitor.consumePendingRendererExit()
        XCTAssertEqual(consumed?["shouldPrompt"] as? Bool, true)
        XCTAssertEqual(consumed?["severity"] as? String, "critical")
        let previousCrash = consumed?["previousCrash"] as? [String: Any]
        XCTAssertEqual(previousCrash?["url"] as? String, "http://127.0.0.1:8000/fg")
        XCTAssertEqual(previousCrash?["wasActive"] as? Bool, true)
        XCTAssertNil(monitor.consumePendingRendererExit())
    }

    func testMemoryPressureRecordsWarningAndCriticalAndNotifiesObserver() {
        let monitor = LukerNativeHealthMonitor(memoryMetricsProvider: { self.makeMockMetrics() })
        var received: [[String: Any]] = []
        monitor.start { payload in
            received.append(payload)
        }
        defer { monitor.stop() }

        monitor.recordMemoryPressure(severity: "warning", reason: "memoryPressureWarning", now: baseTime)
        monitor.recordMemoryPressure(
            severity: "critical",
            reason: "didReceiveMemoryWarning",
            now: baseTime.addingTimeInterval(2.0)
        )

        XCTAssertEqual(received.count, 2)
        XCTAssertEqual(received[0]["platform"] as? String, "ios")
        XCTAssertEqual(received[0]["kind"] as? String, "memory_pressure")
        XCTAssertEqual(received[0]["severity"] as? String, "warning")
        XCTAssertEqual(received[0]["reason"] as? String, "memoryPressureWarning")
        XCTAssertEqual(received[0]["shouldPrompt"] as? Bool, false)
        XCTAssertTrue(received[0]["previousCrash"] is NSNull)

        XCTAssertEqual(received[1]["platform"] as? String, "ios")
        XCTAssertEqual(received[1]["kind"] as? String, "memory_pressure")
        XCTAssertEqual(received[1]["severity"] as? String, "critical")
        XCTAssertEqual(received[1]["reason"] as? String, "didReceiveMemoryWarning")
        XCTAssertEqual(received[1]["shouldPrompt"] as? Bool, true)
        XCTAssertTrue(received[1]["previousCrash"] is NSNull)
        let processMemory = received[1]["processMemory"] as? [String: Any]
        XCTAssertEqual(processMemory?["physFootprintBytes"] as? UInt64, 120_000_000)
        let systemMemory = received[1]["systemMemory"] as? [String: Any]
        XCTAssertEqual(systemMemory?["physicalMemoryBytes"] as? UInt64, 4_000_000_000)

        let snapshot = monitor.currentHealthSnapshot()
        XCTAssertEqual(snapshot["platform"] as? String, "ios")
        let current = snapshot["current"] as? [String: Any]
        XCTAssertEqual(current?["physFootprintBytes"] as? UInt64, 120_000_000)
        XCTAssertEqual(current?["residentBytes"] as? UInt64, 180_000_000)
        XCTAssertEqual(current?["osProcAvailableBytes"] as? UInt64, 512_000_000)
        XCTAssertEqual(current?["physicalMemoryBytes"] as? UInt64, 4_000_000_000)
        let events = snapshot["recentPressureEvents"] as? [[String: Any]]
        XCTAssertEqual(events?.count, 2)
        XCTAssertTrue(snapshot["pendingOrLastRendererExit"] is NSNull)
        let cdpSeries = snapshot["cdpMetricsSeries"] as? [Any]
        XCTAssertEqual(cdpSeries?.count, 0)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(snapshot))
    }

    func testSnapshotRetainsLastRendererExitAfterConsumeAndBoundsPressureRing() {
        let monitor = LukerNativeHealthMonitor(memoryMetricsProvider: { self.makeMockMetrics() })

        for i in 0..<(LukerNativeHealthMonitor.pressureEventRingCapacity + 5) {
            monitor.recordMemoryPressure(
                severity: "warning",
                reason: "memoryPressureWarning",
                now: baseTime.addingTimeInterval(Double(i))
            )
        }

        _ = monitor.recordWebContentTermination(url: "http://127.0.0.1:8000/a", wasActive: true, now: baseTime.addingTimeInterval(50.0))
        XCTAssertNotNil(monitor.consumePendingRendererExit())
        XCTAssertNil(monitor.consumePendingRendererExit())

        let snapshot = monitor.currentHealthSnapshot()
        let events = snapshot["recentPressureEvents"] as? [[String: Any]]
        XCTAssertEqual(events?.count, LukerNativeHealthMonitor.pressureEventRingCapacity)
        XCTAssertEqual(events?.first?["timestamp"] as? Int64, Int64((baseTime.addingTimeInterval(5.0).timeIntervalSince1970 * 1000).rounded()))
        let lastExit = snapshot["pendingOrLastRendererExit"] as? [String: Any]
        XCTAssertEqual(lastExit?["kind"] as? String, "renderer_recovered")
        XCTAssertEqual(lastExit?["shouldPrompt"] as? Bool, true)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(snapshot))
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import XCTest

final class LukerForegroundRecoveryTests: XCTestCase {
    func testRecoversInPlaceWithoutReloadingPageWhenNodeRebindsOnResume() {
        var resumeNotifications = 0
        var probeCalls = 0
        var serverListening = false
        var outcomes: [LukerForegroundRecovery.Outcome] = []

        let coordinator = LukerForegroundRecovery(
            maxProbeAttempts: 5,
            probeInterval: 0.05,
            notifyHostDidResume: {
                resumeNotifications += 1
                return true
            },
            isServerReady: {
                probeCalls += 1
                // Simulate Node completing its in-place socket rebind on the 2nd probe.
                if probeCalls >= 2 {
                    serverListening = true
                }
                return serverListening
            },
            isNodeRunning: { true },
            sleep: { _ in },
            runAsync: { work in work() },
            deliverOnMain: { work in work() }
        )

        coordinator.trigger(reloadPageWhenReady: false) { outcome in
            outcomes.append(outcome)
        }

        XCTAssertEqual(resumeNotifications, 1)
        XCTAssertEqual(probeCalls, 2)
        XCTAssertEqual(outcomes, [.recoveredInPlace(reloadedPage: false)])
    }

    func testReloadsPageOnlyAfterServerBecomesReadyWhenBackgroundWebContentTerminated() {
        var probeCalls = 0
        var readyAtReload = false
        var outcomes: [LukerForegroundRecovery.Outcome] = []

        let coordinator = LukerForegroundRecovery(
            maxProbeAttempts: 4,
            probeInterval: 0.05,
            notifyHostDidResume: { true },
            isServerReady: {
                probeCalls += 1
                return probeCalls >= 2
            },
            isNodeRunning: { true },
            sleep: { _ in },
            runAsync: { work in work() },
            deliverOnMain: { work in work() }
        )

        coordinator.trigger(reloadPageWhenReady: true) { outcome in
            readyAtReload = (probeCalls >= 2)
            outcomes.append(outcome)
        }

        XCTAssertTrue(readyAtReload)
        XCTAssertEqual(outcomes, [.recoveredInPlace(reloadedPage: true)])
    }

    func testRestartsRuntimeImmediatelyWhenNodeThreadExited() {
        var probeCalls = 0
        var sleepCalls = 0
        var outcomes: [LukerForegroundRecovery.Outcome] = []

        let coordinator = LukerForegroundRecovery(
            maxProbeAttempts: 6,
            probeInterval: 0.05,
            notifyHostDidResume: { false },
            isServerReady: {
                probeCalls += 1
                return false
            },
            isNodeRunning: { false },
            sleep: { _ in sleepCalls += 1 },
            runAsync: { work in work() },
            deliverOnMain: { work in work() }
        )

        coordinator.trigger(reloadPageWhenReady: false) { outcome in
            outcomes.append(outcome)
        }

        XCTAssertEqual(probeCalls, 1, "Dead Node thread must fail fast without polling all attempts")
        XCTAssertEqual(sleepCalls, 0)
        XCTAssertEqual(outcomes, [.restartedRuntime])
    }

    func testCoalescesOverlappingWillEnterForegroundAndDidBecomeActiveTriggers() {
        var queuedWork: [() -> Void] = []
        var resumeNotifications = 0
        var outcomes: [LukerForegroundRecovery.Outcome] = []

        let coordinator = LukerForegroundRecovery(
            maxProbeAttempts: 3,
            probeInterval: 0.05,
            notifyHostDidResume: {
                resumeNotifications += 1
                return true
            },
            isServerReady: { true },
            isNodeRunning: { true },
            sleep: { _ in },
            runAsync: { work in queuedWork.append(work) },
            deliverOnMain: { work in work() }
        )

        // First call from sceneWillEnterForeground (no page reload), followed
        // immediately by a second call requesting page reload while in flight.
        coordinator.trigger(reloadPageWhenReady: false) { outcomes.append($0) }
        coordinator.trigger(reloadPageWhenReady: true) { outcomes.append($0) }

        XCTAssertEqual(queuedWork.count, 1, "Concurrent foreground callbacks must share a single probe run")
        XCTAssertEqual(resumeNotifications, 1)

        guard queuedWork.count == 1 else { return }
        queuedWork[0]()

        XCTAssertEqual(outcomes, [.recoveredInPlace(reloadedPage: true)])
    }
}

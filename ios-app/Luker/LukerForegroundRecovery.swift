// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation

/// Coordinates foreground verification and lossless listener recovery for the
/// embedded iOS Node runtime after background suspension.
final class LukerForegroundRecovery {
    enum Outcome: Equatable {
        case recoveredInPlace(reloadedPage: Bool)
        case restartedRuntime
    }

    private let lock = NSLock()
    /// Bounds the post-wakeup scheduling window while libuv drains the host
    /// resume pipe and rebinds any closed loopback listener in place before
    /// escalating to a full embedded runtime restart. `ECONNREFUSED` on
    /// `127.0.0.1` returns in <1 ms, so `8 * 0.15s` (~1.2s) stays well within
    /// the iOS foreground scene responsiveness window.
    private let maxProbeAttempts: Int
    private let probeInterval: TimeInterval
    private let notifyHostDidResume: () -> Bool
    private let isServerReady: () -> Bool
    private let isNodeRunning: () -> Bool
    private let sleep: (TimeInterval) -> Void
    private let runAsync: (@escaping () -> Void) -> Void
    private let deliverOnMain: (@escaping () -> Void) -> Void

    private var generation: UInt64 = 0
    private var inFlight = false
    private var pendingReloadPage = false
    private var activeOutcomeHandler: ((Outcome) -> Void)?

    init(
        maxProbeAttempts: Int = 8,
        probeInterval: TimeInterval = 0.15,
        notifyHostDidResume: @escaping () -> Bool,
        isServerReady: @escaping () -> Bool,
        isNodeRunning: @escaping () -> Bool,
        sleep: @escaping (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        runAsync: @escaping (@escaping () -> Void) -> Void = { work in
            DispatchQueue.global(qos: .userInitiated).async(execute: work)
        },
        deliverOnMain: @escaping (@escaping () -> Void) -> Void = { work in
            if Thread.isMainThread {
                work()
            } else {
                DispatchQueue.main.async(execute: work)
            }
        }
    ) {
        self.maxProbeAttempts = max(1, maxProbeAttempts)
        self.probeInterval = max(0, probeInterval)
        self.notifyHostDidResume = notifyHostDidResume
        self.isServerReady = isServerReady
        self.isNodeRunning = isNodeRunning
        self.sleep = sleep
        self.runAsync = runAsync
        self.deliverOnMain = deliverOnMain
    }

    func cancel() {
        lock.lock()
        generation &+= 1
        inFlight = false
        pendingReloadPage = false
        activeOutcomeHandler = nil
        lock.unlock()
    }

    func trigger(
        reloadPageWhenReady: Bool,
        onOutcome: @escaping (Outcome) -> Void
    ) {
        let runGeneration: UInt64
        lock.lock()
        if inFlight {
            pendingReloadPage = pendingReloadPage || reloadPageWhenReady
            activeOutcomeHandler = onOutcome
            lock.unlock()
            return
        }
        generation &+= 1
        runGeneration = generation
        inFlight = true
        pendingReloadPage = reloadPageWhenReady
        activeOutcomeHandler = onOutcome
        lock.unlock()

        _ = notifyHostDidResume()

        runAsync { [weak self] in
            self?.runProbeLoop(runGeneration: runGeneration)
        }
    }

    private func runProbeLoop(runGeneration: UInt64) {
        for attempt in 0..<maxProbeAttempts {
            if !isGenerationCurrent(runGeneration) {
                return
            }
            if isServerReady() {
                complete(runGeneration: runGeneration, recoveredInPlace: true)
                return
            }
            if !isNodeRunning() {
                break
            }
            if attempt + 1 < maxProbeAttempts {
                sleep(probeInterval)
            }
        }
        complete(runGeneration: runGeneration, recoveredInPlace: false)
    }

    private func isGenerationCurrent(_ runGeneration: UInt64) -> Bool {
        lock.lock()
        let current = inFlight && generation == runGeneration
        lock.unlock()
        return current
    }

    private func complete(runGeneration: UInt64, recoveredInPlace: Bool) {
        lock.lock()
        guard inFlight, generation == runGeneration else {
            lock.unlock()
            return
        }
        let shouldReload = pendingReloadPage
        let handler = activeOutcomeHandler
        inFlight = false
        pendingReloadPage = false
        activeOutcomeHandler = nil
        lock.unlock()

        guard let handler else { return }
        let outcome: Outcome = recoveredInPlace
            ? .recoveredInPlace(reloadedPage: shouldReload)
            : .restartedRuntime
        deliverOnMain {
            handler(outcome)
        }
    }
}

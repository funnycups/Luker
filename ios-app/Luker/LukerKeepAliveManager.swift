// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import UIKit
import WebKit

/// Generation-scoped background keep-alive and Live Activity coordinator.
///
/// While a generation round is active (including multi-stage gaps across
/// database recall -> web search -> tool/non-streaming reply), Luker holds:
/// 1. Dual-process non-intrusive silent audio keep-alive:
///    - Host UIProcess (`LukerSilentAudioKeepAlive`: `AVAudioSession` `.playback`
///      with `[.mixWithOthers]`, 30s 8 kHz buffer + 12m safety circuit breaker);
///    - WebKit `WebContent` child process (`window.__lukerIOSWebKeepAlive`: pure
///      8 kHz WebAudio `AudioContext` without HTML `<audio>` or `mediaSession`)
///      so iOS `RunningBoard` never freezes JavaScript timers/promises between
///      multi-round search/tool hops while never hijacking Lock Screen lyrics.
/// 2. Short-term `UIApplication.beginBackgroundTask` bridge across foreground
///    to background transitions.
/// 3. Custom `LukerLiveActivityController` Dynamic Island & Lock Screen
///    stopwatch (`ActivityKit`), avoiding competing system-level continued
///    task banners that flash failure on background expiration.
final class LukerKeepAliveManager {
    static let shared = LukerKeepAliveManager()

    /// Multi-stage chained generations (database recall -> search -> tool
    /// reply) can pause for several seconds between sub-requests while prompts
    /// assemble or non-streaming tool calls settle. Hold the audio lease and
    /// Dynamic Island stopwatch across a 22-second grace window unless the
    /// user explicitly taps Stop or switches chats.
    static let multiStageGraceInterval: TimeInterval = 22
    private static let backgroundWebPulseInterval: TimeInterval = 18.0

    private weak var attachedWebView: WKWebView?
    private var explicitGenerationActive = false
    private var statusDrivenActive = false
    private var isInMultiStageGrace = false
    private var completionWorkItem: DispatchWorkItem?
    private var backgroundPulseTimer: Timer?
    private var legacyBackgroundTask: UIBackgroundTaskIdentifier = .invalid

    private init() {
        LukerSilentAudioKeepAlive.shared.onSafetyTimeout = { [weak self] in
            self?.handleSafetyTimeout()
        }
    }

    private var generationActive: Bool {
        explicitGenerationActive || statusDrivenActive
    }

    func attachWebView(_ webView: WKWebView) {
        assert(Thread.isMainThread)
        attachedWebView = webView
    }

    func setGenerationActive(_ active: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let wasHolding = self.generationActive || self.isInMultiStageGrace || LukerSilentAudioKeepAlive.shared.isRunning
            self.explicitGenerationActive = active
            if active {
                self.activateLease(isFreshRound: !wasHolding)
                LukerLiveActivityController.shared.handleLegacyGenerationStarted()
            } else if !self.generationActive {
                LukerLiveActivityController.shared.recordSubstageCandidateCompletion()
                self.scheduleMultiStageGraceCompletion()
            }
        }
    }

    func updateGenerationStatus(_ payload: LukerGenerationStatusPayload) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            switch payload.status {
            case "generating":
                let wasHolding = self.generationActive || self.isInMultiStageGrace || LukerSilentAudioKeepAlive.shared.isRunning
                self.statusDrivenActive = true
                self.activateLease(isFreshRound: !wasHolding)
                LukerLiveActivityController.shared.handleStatusUpdate(payload)

            case "done":
                self.statusDrivenActive = false
                if self.generationActive {
                    LukerLiveActivityController.shared.recordSubstageCandidateCompletion(payload)
                } else if payload.graceElapsed {
                    self.releaseAllLeasesAndTimers()
                    LukerLiveActivityController.shared.handleStatusUpdate(payload)
                    LukerDebugTrail.shared.append(
                        category: "native",
                        text: "generation lease released after web multi-stage grace"
                    )
                } else {
                    LukerLiveActivityController.shared.recordSubstageCandidateCompletion(payload)
                    self.scheduleMultiStageGraceCompletion()
                }

            case "stopped":
                self.releaseAllLeasesAndTimers()
                LukerLiveActivityController.shared.handleStatusUpdate(payload)
                LukerDebugTrail.shared.append(category: "native", text: "generation lease stopped by user")

            case "idle":
                self.releaseAllLeasesAndTimers()
                LukerLiveActivityController.shared.handleStatusUpdate(payload)
                LukerDebugTrail.shared.append(category: "native", text: "generation lease reset to idle")

            case "error", "failed":
                // Sub-stage or non-streaming tool transitions can emit transient
                // error signals before fallback/retry or next-stage continuation.
                // Never show a failure banner; observe across the grace window.
                self.statusDrivenActive = false
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "transient generation error status filtered; holding multi-stage grace"
                )
                if !self.generationActive, self.hasActiveLease() || self.isInMultiStageGrace {
                    LukerLiveActivityController.shared.recordSubstageCandidateCompletion()
                    self.scheduleMultiStageGraceCompletion()
                }

            default:
                break
            }
        }
    }

    /// Renews the short-term UIKit background task bridge and ensures the
    /// `WebContent` WebAudio context + host `.mixWithOthers` session stay intact.
    func handleAppDidEnterBackground() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.generationActive || self.isInMultiStageGrace else { return }
            self.beginLegacyBackgroundTask()
            LukerSilentAudioKeepAlive.shared.reassertMixWithOthersIfNeeded()
            self.syncWebContentKeepAlive(active: true, pulseOnly: false)
            self.startBackgroundWebPulseTimerIfNeeded()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
                guard let self, self.generationActive || self.isInMultiStageGrace else { return }
                LukerSilentAudioKeepAlive.shared.reassertMixWithOthersIfNeeded()
            }
        }
    }

    /// Invoked when `WebContent` starts/resumes its WebAudio graph so the host
    /// immediately restores `.playback + [.mixWithOthers]` if WebKit touched `AVAudioSession`.
    func handleWebAudioStateChanged() {
        DispatchQueue.main.async {
            LukerSilentAudioKeepAlive.shared.reassertMixWithOthersIfNeeded()
        }
    }

    /// Stops the background-only WebContent pulse timer once back in foreground.
    func handleAppDidBecomeActive() {
        DispatchQueue.main.async { [weak self] in
            self?.stopBackgroundWebPulseTimer()
        }
    }

    /// Immediately releases audio, background task, and Live Activity if the
    /// WebView content process terminates unexpectedly.
    func forceResetForProcessTermination() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.releaseAllLeasesAndTimers(notifyWebContent: false)
            LukerLiveActivityController.shared.forceDismissImmediately()
            LukerDebugTrail.shared.append(
                category: "native",
                text: "generation lease force-reset after web process termination"
            )
        }
    }

    // MARK: - Lease Lifecycle

    private func activateLease(isFreshRound: Bool) {
        assert(Thread.isMainThread)
        cancelScheduledCompletion()
        isInMultiStageGrace = false
        LukerSilentAudioKeepAlive.shared.start(resetSafetyTimer: isFreshRound)
        beginLegacyBackgroundTask()
        syncWebContentKeepAlive(active: true, pulseOnly: false)
        if UIApplication.shared.applicationState != .active {
            startBackgroundWebPulseTimerIfNeeded()
        }
    }

    private func releaseAllLeasesAndTimers(notifyWebContent: Bool = true) {
        assert(Thread.isMainThread)
        cancelScheduledCompletion()
        stopBackgroundWebPulseTimer()
        explicitGenerationActive = false
        statusDrivenActive = false
        isInMultiStageGrace = false
        if notifyWebContent {
            syncWebContentKeepAlive(active: false, pulseOnly: false)
        }
        endLegacyBackgroundTask()
        LukerSilentAudioKeepAlive.shared.stop()
    }

    private func syncWebContentKeepAlive(active: Bool, pulseOnly: Bool) {
        guard let webView = attachedWebView else { return }
        if active {
            webView.setAllMediaPlaybackSuspended(false, completionHandler: nil)
            let script = pulseOnly
                ? "window.__lukerIOSWebKeepAlive && window.__lukerIOSWebKeepAlive.pulse();"
                : "window.__lukerIOSWebKeepAlive && window.__lukerIOSWebKeepAlive.setActive(true);"
            webView.evaluateJavaScript(script, completionHandler: nil)
        } else {
            webView.evaluateJavaScript(
                "window.__lukerIOSWebKeepAlive && window.__lukerIOSWebKeepAlive.setActive(false);",
                completionHandler: nil
            )
        }
    }

    private func startBackgroundWebPulseTimerIfNeeded() {
        guard backgroundPulseTimer == nil else { return }
        let timer = Timer(timeInterval: Self.backgroundWebPulseInterval, repeats: true) { [weak self] _ in
            guard let self else { return }
            guard UIApplication.shared.applicationState != .active,
                  self.generationActive || self.isInMultiStageGrace else {
                self.stopBackgroundWebPulseTimer()
                return
            }
            LukerSilentAudioKeepAlive.shared.reassertMixWithOthersIfNeeded()
            self.syncWebContentKeepAlive(active: true, pulseOnly: true)
        }
        RunLoop.main.add(timer, forMode: .common)
        backgroundPulseTimer = timer
    }

    private func stopBackgroundWebPulseTimer() {
        backgroundPulseTimer?.invalidate()
        backgroundPulseTimer = nil
    }

    private func handleSafetyTimeout() {
        assert(Thread.isMainThread)
        releaseAllLeasesAndTimers()
        LukerLiveActivityController.shared.forceDismissImmediately()
        LukerDebugTrail.shared.append(category: "native", text: "generation lease released by 12m safety fuse")
    }

    private func beginLegacyBackgroundTask() {
        guard legacyBackgroundTask == .invalid else { return }
        legacyBackgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Luker generation") { [weak self] in
            DispatchQueue.main.async {
                guard let self else { return }
                self.endLegacyBackgroundTask()
                LukerDebugTrail.shared.append(category: "native", text: "legacy background task expired")
            }
        }
        if legacyBackgroundTask != .invalid {
            LukerDebugTrail.shared.append(category: "native", text: "legacy background task started")
        }
    }

    private func endLegacyBackgroundTask() {
        guard legacyBackgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(legacyBackgroundTask)
        legacyBackgroundTask = .invalid
        LukerDebugTrail.shared.append(category: "native", text: "legacy background task ended")
    }

    private func scheduleMultiStageGraceCompletion() {
        cancelScheduledCompletion()
        guard hasActiveLease() else {
            isInMultiStageGrace = false
            syncWebContentKeepAlive(active: false, pulseOnly: false)
            stopBackgroundWebPulseTimer()
            LukerLiveActivityController.shared.commitDeferredCompletion()
            return
        }
        isInMultiStageGrace = true
        let item = DispatchWorkItem { [weak self] in
            self?.completeNow()
        }
        completionWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.multiStageGraceInterval, execute: item)
    }

    private func cancelScheduledCompletion() {
        completionWorkItem?.cancel()
        completionWorkItem = nil
    }

    private func completeNow() {
        completionWorkItem = nil
        guard !generationActive else { return }
        releaseAllLeasesAndTimers()
        LukerLiveActivityController.shared.commitDeferredCompletion()
        LukerDebugTrail.shared.append(category: "native", text: "generation lease released after multi-stage grace")
    }

    private func hasActiveLease() -> Bool {
        LukerSilentAudioKeepAlive.shared.isRunning || legacyBackgroundTask != .invalid
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import UIKit

/// Generation-scoped background keep-alive and Live Activity coordinator.
///
/// While a generation round is active (including multi-stage gaps across
/// database recall -> web search -> tool/non-streaming reply), Luker holds:
/// 1. Non-intrusive silent audio keep-alive (`AVAudioSession` `.playback` with
///    `[.mixWithOthers]`, 30s 8 kHz buffer + 12m safety circuit breaker) so
///    multi-round generations survive lock screen suspension without pausing,
///    ducking, or replacing music apps' Now Playing cards.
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

    private var explicitGenerationActive = false
    private var statusDrivenActive = false
    private var isInMultiStageGrace = false
    private var completionWorkItem: DispatchWorkItem?
    private var legacyBackgroundTask: UIBackgroundTaskIdentifier = .invalid

    private init() {
        LukerSilentAudioKeepAlive.shared.onSafetyTimeout = { [weak self] in
            self?.handleSafetyTimeout()
        }
    }

    private var generationActive: Bool {
        explicitGenerationActive || statusDrivenActive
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
                    self.cancelScheduledCompletion()
                    self.isInMultiStageGrace = false
                    self.endLegacyBackgroundTask()
                    LukerSilentAudioKeepAlive.shared.stop()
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
                self.cancelScheduledCompletion()
                self.explicitGenerationActive = false
                self.statusDrivenActive = false
                self.isInMultiStageGrace = false
                self.endLegacyBackgroundTask()
                LukerSilentAudioKeepAlive.shared.stop()
                LukerLiveActivityController.shared.handleStatusUpdate(payload)
                LukerDebugTrail.shared.append(category: "native", text: "generation lease stopped by user")

            case "idle":
                self.cancelScheduledCompletion()
                self.explicitGenerationActive = false
                self.statusDrivenActive = false
                self.isInMultiStageGrace = false
                self.endLegacyBackgroundTask()
                LukerSilentAudioKeepAlive.shared.stop()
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

    /// Renews the short-term UIKit background task bridge when entering background
    /// while a generation or multi-stage transition is in progress.
    func handleAppDidEnterBackground() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.generationActive || self.isInMultiStageGrace else { return }
            self.beginLegacyBackgroundTask()
        }
    }

    /// Immediately releases audio, background task, and Live Activity if the
    /// WebView content process terminates unexpectedly.
    func forceResetForProcessTermination() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.cancelScheduledCompletion()
            self.explicitGenerationActive = false
            self.statusDrivenActive = false
            self.isInMultiStageGrace = false
            self.endLegacyBackgroundTask()
            LukerSilentAudioKeepAlive.shared.stop()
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
    }

    private func handleSafetyTimeout() {
        assert(Thread.isMainThread)
        cancelScheduledCompletion()
        explicitGenerationActive = false
        statusDrivenActive = false
        isInMultiStageGrace = false
        endLegacyBackgroundTask()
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
        isInMultiStageGrace = false
        endLegacyBackgroundTask()
        LukerSilentAudioKeepAlive.shared.stop()
        LukerLiveActivityController.shared.commitDeferredCompletion()
        LukerDebugTrail.shared.append(category: "native", text: "generation lease released after multi-stage grace")
    }

    private func hasActiveLease() -> Bool {
        LukerSilentAudioKeepAlive.shared.isRunning || legacyBackgroundTask != .invalid
    }
}

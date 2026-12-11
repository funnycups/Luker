// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import UIKit
import WebKit

/// Coordinates generation-scoped background keep-alive across the native shell,
/// WebContent, and Live Activity.
///
/// The frontend drives both `LukerIOS.setGenerationActive` (activity-guard lease
/// with its own 10s debounce window) and `LukerIOS.updateGenerationStatus`
/// (Live Activity state transitions). Native holds a non-intrusive
/// `.playback` + `[.mixWithOthers]` silent audio loop, a short transition
/// `beginBackgroundTask`, and lightweight `WebContent` audio while active.
/// Legacy remote endpoints that only invoke `setGenerationActive` keep a short
/// 3s completion transition and render a default "Luker" Live Activity timer.
final class LukerKeepAliveManager {
    static let shared = LukerKeepAliveManager()

    /// Legacy fallback window for remote servers that only call `setGenerationActive`
    /// without `updateGenerationStatus`. Never stacked on top of the frontend's
    /// 10s guard debounce once `updateGenerationStatus` is in use.
    private static let legacyCompletionGrace: TimeInterval = 3

    private let silentAudio = LukerSilentAudioKeepAlive()
    private let liveActivity = LukerLiveActivityController.shared
    private weak var webView: WKWebView?

    private var explicitLeaseActive = false
    private var statusActive = false
    private var hasExplicitStatusProtocol = false
    private var legacyDeactivateWorkItem: DispatchWorkItem?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    private init() {}

    func attachWebView(_ webView: WKWebView) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.webView = webView
            if self.isKeepAliveActive {
                self.setWebKeepAliveActive(true)
            }
        }
    }

    func setGenerationActive(_ active: Bool) {
        DispatchQueue.main.async { [weak self] in
            self?.applyGenerationActive(active)
        }
    }

    func updateGenerationStatus(_ payload: [String: Any]) {
        DispatchQueue.main.async { [weak self] in
            self?.applyGenerationStatus(payload)
        }
    }

    func handleWebAudioStateChanged() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.isKeepAliveActive {
                self.silentAudio.reassertMixWithOthersIfNeeded()
            }
        }
    }

    func handleAppDidEnterBackground() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.isKeepAliveActive else { return }
            self.beginShortBackgroundTask()
            self.silentAudio.reassertMixWithOthersIfNeeded()
            self.setWebKeepAliveActive(true)
        }
    }

    func handleAppDidBecomeActive() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.isKeepAliveActive {
                self.silentAudio.reassertMixWithOthersIfNeeded()
            } else {
                self.silentAudio.stop()
                self.endShortBackgroundTask()
            }
        }
    }

    func forceResetForProcessTermination() {
        if Thread.isMainThread {
            performResetForProcessTermination()
            return
        }
        DispatchQueue.main.async { [weak self] in
            self?.performResetForProcessTermination()
        }
    }

    private func performResetForProcessTermination() {
        cancelLegacyDeactivation()
        explicitLeaseActive = false
        statusActive = false
        hasExplicitStatusProtocol = false
        deactivateKeepAliveNow()
        liveActivity.endImmediatelyForReset()
    }

    // MARK: - State machine (main queue)

    private var isKeepAliveActive: Bool {
        explicitLeaseActive || statusActive
    }

    private func applyGenerationActive(_ active: Bool) {
        if active {
            cancelLegacyDeactivation()
            explicitLeaseActive = true
            ensureKeepAliveRunning()
            if !hasExplicitStatusProtocol {
                liveActivity.setLegacyGenerationActive(true)
            }
            return
        }

        explicitLeaseActive = false
        if hasExplicitStatusProtocol {
            if !statusActive {
                deactivateKeepAliveNow()
            }
            return
        }
        scheduleLegacyDeactivation()
    }

    private func applyGenerationStatus(_ payload: [String: Any]) {
        hasExplicitStatusProtocol = true
        let rawStatus = (payload["status"] as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()

        liveActivity.updateGenerationStatus(payload)

        switch rawStatus {
        case "generating":
            cancelLegacyDeactivation()
            statusActive = true
            ensureKeepAliveRunning()

        case "done":
            statusActive = false
            if !explicitLeaseActive {
                deactivateKeepAliveNow()
            }

        case "idle", "stopped", "failed":
            cancelLegacyDeactivation()
            explicitLeaseActive = false
            statusActive = false
            deactivateKeepAliveNow()

        default:
            break
        }
    }

    private func ensureKeepAliveRunning() {
        beginShortBackgroundTask()
        silentAudio.start()
        setWebKeepAliveActive(true)
    }

    private func deactivateKeepAliveNow() {
        silentAudio.stop()
        setWebKeepAliveActive(false)
        endShortBackgroundTask()
        LukerDebugTrail.shared.append(category: "native", text: "generation keep-alive released")
    }

    private func scheduleLegacyDeactivation() {
        cancelLegacyDeactivation()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.legacyDeactivateWorkItem = nil
            guard !self.explicitLeaseActive, !self.statusActive else { return }
            self.liveActivity.setLegacyGenerationActive(false)
            self.deactivateKeepAliveNow()
        }
        legacyDeactivateWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.legacyCompletionGrace, execute: item)
    }

    private func cancelLegacyDeactivation() {
        legacyDeactivateWorkItem?.cancel()
        legacyDeactivateWorkItem = nil
    }

    private func setWebKeepAliveActive(_ active: Bool) {
        guard let webView else { return }
        if active {
            webView.setAllMediaPlaybackSuspended(false)
            webView.evaluateJavaScript("window.__lukerIOSWebKeepAlive?.start?.()", completionHandler: nil)
        } else {
            webView.evaluateJavaScript("window.__lukerIOSWebKeepAlive?.stop?.()", completionHandler: nil)
        }
    }

    private func beginShortBackgroundTask() {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Luker generation") { [weak self] in
            DispatchQueue.main.async {
                guard let self else { return }
                self.endShortBackgroundTask()
                LukerDebugTrail.shared.append(category: "native", text: "short background assertion expired")
            }
        }
        LukerDebugTrail.shared.append(category: "native", text: "short background assertion started")
    }

    private func endShortBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
        LukerDebugTrail.shared.append(category: "native", text: "short background assertion ended")
    }
}

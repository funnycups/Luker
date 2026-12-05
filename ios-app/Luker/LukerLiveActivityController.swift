// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import ActivityKit
import Foundation

struct LukerGenerationStatusPayload {
    let status: String
    let characterName: String?
    let charCount: Int?
    let previewText: String?
    let startedAt: TimeInterval?
    let graceElapsed: Bool

    static func fromBridgeDictionary(_ body: [String: Any]) -> LukerGenerationStatusPayload {
        let status = (body["status"] as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let characterName = (body["characterName"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let charCount: Int? = {
            if let intVal = body["charCount"] as? Int {
                return max(0, intVal)
            }
            if let doubleVal = body["charCount"] as? Double, doubleVal.isFinite {
                return max(0, Int(doubleVal))
            }
            if let numVal = body["charCount"] as? NSNumber {
                return max(0, numVal.intValue)
            }
            return nil
        }()
        let previewText = body["previewText"] as? String
        let startedAt: TimeInterval? = {
            if let doubleVal = body["startedAt"] as? Double, doubleVal.isFinite, doubleVal > 0 {
                return doubleVal
            }
            if let intVal = body["startedAt"] as? Int, intVal > 0 {
                return TimeInterval(intVal)
            }
            if let numVal = body["startedAt"] as? NSNumber, numVal.doubleValue.isFinite, numVal.doubleValue > 0 {
                return numVal.doubleValue
            }
            return nil
        }()
        let graceElapsed = (body["graceElapsed"] as? Bool) ?? false
        return LukerGenerationStatusPayload(
            status: status,
            characterName: characterName,
            charCount: charCount,
            previewText: previewText,
            startedAt: startedAt,
            graceElapsed: graceElapsed
        )
    }
}

/// Coordinates the Dynamic Island & Lock Screen Live Activity lifecycle.
///
/// Key guarantees:
/// 1. **Legacy compatibility**: if a remote server only calls the legacy
///    `window.LukerIOS.setGenerationActive(true)` API without calling
///    `updateGenerationStatus`, the Live Activity immediately launches with
///    default metadata (`"Luker"` / `"正在生成回复"`) and a native stopwatch.
/// 2. **Multi-stage stopwatch continuity**: across chained rounds (database
///    recall -> web search -> tool/non-streaming reply), `sessionStartDate`
///    stays anchored to the start of the outer round and never resets between
///    sub-requests.
/// 3. **Streaming throttle**: rapid `updateGenerationStatus` updates are
///    coalesced on a trailing 0.75s window while initial starts, character
///    changes, and terminal (`done` / `stopped` / `idle`) transitions flush
///    immediately.
/// 4. **Personal sideload resilience**: if a user strips App Extensions when
///    signing with AltStore/SideStore/Sideloadly, `Activity.request` errors are
///    caught and logged once, silently falling back to audio + background-task
///    keep-alive.
final class LukerLiveActivityController {
    static let shared = LukerLiveActivityController()

    private static let updateThrottleInterval: TimeInterval = 0.75
    private static let completedBannerDisplayDuration: TimeInterval = 3.5
    private static let maxCharacterNameLength = 48
    private static let maxPreviewLength = 140

    private var currentActivityBox: Any?
    private var sessionStartDate: Date?
    private var pendingCompletionDate: Date?
    private var currentCharacterName: String = "Luker"
    private var currentCharCount: Int = 0
    private var currentPreviewText: String = ""
    private var currentPhaseRaw: String = "idle"

    private var lastActivityPushDate: Date = .distantPast
    private var throttleWorkItem: DispatchWorkItem?
    private var dismissWorkItem: DispatchWorkItem?
    private var loggedRequestFailure = false

    private init() {}

    /// Retries starting a Live Activity when the scene enters foregroundActive
    /// if an earlier `Activity.request` failed transiently due to visibility.
    func retryActiveGenerationIfNeeded() {
        assert(Thread.isMainThread)
        guard #available(iOS 16.2, *) else { return }
        guard currentPhaseRaw == "generating", currentActivityBox == nil else { return }
        flushGeneratingStateNow()
    }

    /// Cleans up any orphaned Live Activities left behind by a previous process termination.
    func cleanupOrphanedActivities() {
        guard #available(iOS 16.2, *) else { return }
        let orphans = Activity<LukerGenerationActivityAttributes>.activities
        guard !orphans.isEmpty else { return }
        Task {
            for activity in orphans {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }
        LukerDebugTrail.shared.append(
            category: "native",
            text: "liveActivity cleaned up \(orphans.count) orphaned activities on launch"
        )
    }

    /// Invoked immediately on the main thread when `setGenerationActive(true)` is called.
    func handleLegacyGenerationStarted() {
        assert(Thread.isMainThread)
        guard #available(iOS 16.2, *) else { return }

        cancelScheduledDismiss()
        pendingCompletionDate = nil
        if currentPhaseRaw != "generating" {
            // Always start a fresh stopwatch when launching from idle or from a
            // previous round's 3.5s `done`/`stopped` banner window.
            sessionStartDate = Date()
            if currentCharacterName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                currentCharacterName = "Luker"
            }
            currentCharCount = 0
            currentPreviewText = ""
            currentPhaseRaw = "generating"
            pushCurrentStateToActivity(immediate: true)
        } else if currentActivityBox == nil {
            pushCurrentStateToActivity(immediate: true)
        }
    }

    /// Records candidate completion metadata when a sub-stage finishes while
    /// keeping the Dynamic Island stopwatch running uninterrupted during the
    /// multi-stage grace window.
    func recordSubstageCandidateCompletion(_ payload: LukerGenerationStatusPayload? = nil) {
        assert(Thread.isMainThread)
        pendingCompletionDate = Date()
        if let payload {
            applyTerminalPayloadFields(payload, preserveExistingStartDate: true)
        }
        guard #available(iOS 16.2, *) else { return }
        if currentPhaseRaw == "generating" {
            pushCurrentStateToActivity(immediate: false)
        }
    }

    /// Commits the final `.done` transition once the multi-stage grace window
    /// expires with no follow-up generation activity.
    func commitDeferredCompletion() {
        assert(Thread.isMainThread)
        guard currentPhaseRaw == "generating" else {
            resetSessionMetadata()
            return
        }
        guard #available(iOS 16.2, *) else {
            currentPhaseRaw = "idle"
            resetSessionMetadata()
            return
        }
        transitionToTerminal(phase: .done, completedAt: pendingCompletionDate)
    }

    /// Immediately ends any active Live Activity (e.g. WebContent crash or safety circuit breaker).
    func forceDismissImmediately() {
        assert(Thread.isMainThread)
        cancelThrottle()
        cancelScheduledDismiss()
        currentPhaseRaw = "idle"
        if #available(iOS 16.2, *) {
            endCurrentActivityImmediately()
        }
        resetSessionMetadata()
    }

    /// Invoked on the main thread when `window.LukerIOS.updateGenerationStatus(payload)` arrives.
    func handleStatusUpdate(_ payload: LukerGenerationStatusPayload) {
        assert(Thread.isMainThread)

        switch payload.status {
        case "generating":
            cancelScheduledDismiss()
            pendingCompletionDate = nil
            let wasGenerating = (currentPhaseRaw == "generating")
            let previousName = currentCharacterName

            if let rawName = payload.characterName, !rawName.isEmpty {
                currentCharacterName = Self.sanitizeCharacterName(rawName)
            } else if !wasGenerating {
                currentCharacterName = "Luker"
            }

            if let count = payload.charCount {
                if !wasGenerating || count > 0 || currentCharCount == 0 {
                    currentCharCount = max(0, count)
                }
            } else if !wasGenerating {
                currentCharCount = 0
            }

            if let preview = payload.previewText {
                let cleaned = Self.sanitizePreviewTail(preview)
                if !wasGenerating || !cleaned.isEmpty || currentPreviewText.isEmpty {
                    currentPreviewText = cleaned
                }
            } else if !wasGenerating {
                currentPreviewText = ""
            }

            if let startedAt = payload.startedAt {
                let normalized = Self.normalizeStartDate(startedAt)
                if wasGenerating, let existingStart = sessionStartDate {
                    // Never reset the stopwatch forward when a multi-stage
                    // follow-up request starts with a newer timestamp.
                    sessionStartDate = min(existingStart, normalized)
                } else {
                    sessionStartDate = normalized
                }
            } else if sessionStartDate == nil || !wasGenerating {
                sessionStartDate = Date()
            }

            currentPhaseRaw = "generating"

            guard #available(iOS 16.2, *) else { return }
            let nameChanged = (currentCharacterName != previousName)
            let needsImmediate = !wasGenerating || nameChanged || currentActivityBox == nil
            pushCurrentStateToActivity(immediate: needsImmediate)

        case "done":
            applyTerminalPayloadFields(payload, preserveExistingStartDate: true)
            guard #available(iOS 16.2, *) else {
                resetSessionMetadata()
                return
            }
            transitionToTerminal(phase: .done, completedAt: pendingCompletionDate)

        case "stopped":
            pendingCompletionDate = nil
            applyTerminalPayloadFields(payload, preserveExistingStartDate: true)
            guard #available(iOS 16.2, *) else {
                resetSessionMetadata()
                return
            }
            transitionToTerminal(phase: .stopped, completedAt: nil)

        case "idle":
            forceDismissImmediately()
            currentCharacterName = "Luker"

        default:
            // Transient or non-streaming `error` / unknown intermediate states
            // are intentionally ignored so Dynamic Island never flashes failure.
            break
        }
    }

    private func applyTerminalPayloadFields(
        _ payload: LukerGenerationStatusPayload,
        preserveExistingStartDate: Bool
    ) {
        if let rawName = payload.characterName, !rawName.isEmpty {
            currentCharacterName = Self.sanitizeCharacterName(rawName)
        }
        if let count = payload.charCount, count > 0 || currentCharCount == 0 {
            currentCharCount = max(0, count)
        }
        if let preview = payload.previewText {
            let cleaned = Self.sanitizePreviewTail(preview)
            if !cleaned.isEmpty || payload.status == "idle" {
                currentPreviewText = cleaned
            }
        }
        if let startedAt = payload.startedAt {
            let normalized = Self.normalizeStartDate(startedAt)
            if preserveExistingStartDate, let existing = sessionStartDate {
                sessionStartDate = min(existing, normalized)
            } else {
                sessionStartDate = normalized
            }
        }
    }

    private func resetSessionMetadata() {
        sessionStartDate = nil
        pendingCompletionDate = nil
        currentCharCount = 0
        currentPreviewText = ""
    }

    // MARK: - ActivityKit (iOS 16.2+)

    @available(iOS 16.2, *)
    private func buildContentState(
        phase: LukerGenerationActivityAttributes.Phase,
        completedAt: Date? = nil
    ) -> LukerGenerationActivityAttributes.ContentState {
        let start = sessionStartDate ?? Date()
        let endReference = completedAt ?? Date()
        let completedSeconds: Int? = (phase == .generating)
            ? nil
            : max(0, Int(endReference.timeIntervalSince(start)))
        return LukerGenerationActivityAttributes.ContentState(
            phase: phase,
            characterName: currentCharacterName,
            charCount: currentCharCount,
            previewText: currentPreviewText,
            timerStartDate: start,
            completedElapsedSeconds: completedSeconds
        )
    }

    @available(iOS 16.2, *)
    private func pushCurrentStateToActivity(immediate: Bool) {
        if immediate {
            cancelThrottle()
            flushGeneratingStateNow()
            return
        }

        let elapsed = Date().timeIntervalSince(lastActivityPushDate)
        if elapsed >= Self.updateThrottleInterval {
            cancelThrottle()
            flushGeneratingStateNow()
            return
        }

        guard throttleWorkItem == nil else { return }
        let remaining = max(0.05, Self.updateThrottleInterval - elapsed)
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.throttleWorkItem = nil
            guard self.currentPhaseRaw == "generating" else { return }
            self.flushGeneratingStateNow()
        }
        throttleWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: item)
    }

    @available(iOS 16.2, *)
    private func flushGeneratingStateNow() {
        let state = buildContentState(phase: .generating)
        lastActivityPushDate = Date()

        if let existing = currentActivityBox as? Activity<LukerGenerationActivityAttributes>,
           existing.activityState == .active {
            let content = ActivityContent(state: state, staleDate: nil)
            Task {
                await existing.update(content)
            }
            return
        }

        currentActivityBox = nil
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            if !loggedRequestFailure {
                loggedRequestFailure = true
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "liveActivity skipped: disabled in system settings"
                )
            }
            return
        }

        do {
            let attributes = LukerGenerationActivityAttributes(sessionId: UUID().uuidString)
            let content = ActivityContent(state: state, staleDate: nil)
            let activity = try Activity<LukerGenerationActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
            currentActivityBox = activity
            LukerDebugTrail.shared.append(
                category: "native",
                text: "liveActivity started id=\(activity.id) char=\(state.displayCharacterName)"
            )
        } catch {
            // Gracefully tolerate personal Apple ID sideloads where the Widget
            // Extension (.appex) was removed during signing.
            if !loggedRequestFailure {
                loggedRequestFailure = true
                NSLog(
                    "[LukerLiveActivity] Activity.request failed (falling back to silent audio keep-alive): %@",
                    String(describing: error)
                )
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "liveActivity unavailable, falling back to silent audio keep-alive: \(error)"
                )
            }
        }
    }

    @available(iOS 16.2, *)
    private func transitionToTerminal(
        phase: LukerGenerationActivityAttributes.Phase,
        completedAt: Date?
    ) {
        cancelThrottle()
        cancelScheduledDismiss()
        currentPhaseRaw = phase.rawValue

        guard let activity = currentActivityBox as? Activity<LukerGenerationActivityAttributes> else {
            resetSessionMetadata()
            return
        }

        let finalState = buildContentState(phase: phase, completedAt: completedAt)
        let finalContent = ActivityContent(state: finalState, staleDate: nil)
        lastActivityPushDate = Date()

        Task {
            await activity.update(finalContent)
        }

        let dismissItem = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.dismissWorkItem = nil
            guard self.currentPhaseRaw != "generating" else { return }
            self.endCurrentActivityImmediately(finalContent: finalContent)
            self.currentPhaseRaw = "idle"
            self.resetSessionMetadata()
        }
        dismissWorkItem = dismissItem
        DispatchQueue.main.asyncAfter(
            deadline: .now() + Self.completedBannerDisplayDuration,
            execute: dismissItem
        )
    }

    @available(iOS 16.2, *)
    private func endCurrentActivityImmediately(
        finalContent: ActivityContent<LukerGenerationActivityAttributes.ContentState>? = nil
    ) {
        guard let activity = currentActivityBox as? Activity<LukerGenerationActivityAttributes> else {
            return
        }
        currentActivityBox = nil
        Task {
            await activity.end(finalContent, dismissalPolicy: .immediate)
        }
        LukerDebugTrail.shared.append(category: "native", text: "liveActivity ended id=\(activity.id)")
    }

    private func cancelThrottle() {
        throttleWorkItem?.cancel()
        throttleWorkItem = nil
    }

    private func cancelScheduledDismiss() {
        dismissWorkItem?.cancel()
        dismissWorkItem = nil
    }

    // MARK: - Formatting & Sanitization

    private static func normalizeStartDate(_ raw: TimeInterval) -> Date {
        let seconds = raw > 100_000_000_000 ? (raw / 1000.0) : raw
        let now = Date()
        let earliest = now.addingTimeInterval(-86_400)
        let candidate = Date(timeIntervalSince1970: seconds)
        return min(now, max(earliest, candidate))
    }

    private static func sanitizeCharacterName(_ raw: String) -> String {
        let collapsed = raw
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard !collapsed.isEmpty else { return "Luker" }
        if collapsed.count <= maxCharacterNameLength {
            return collapsed
        }
        return String(collapsed.prefix(maxCharacterNameLength))
    }

    private static func sanitizePreviewTail(_ raw: String) -> String {
        let collapsed = raw
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard !collapsed.isEmpty else { return "" }
        if collapsed.count <= maxPreviewLength {
            return collapsed
        }
        return "…" + String(collapsed.suffix(maxPreviewLength - 1))
    }
}

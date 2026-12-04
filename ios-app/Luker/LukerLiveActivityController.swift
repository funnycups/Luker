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
        return LukerGenerationStatusPayload(
            status: status,
            characterName: characterName,
            charCount: charCount,
            previewText: previewText,
            startedAt: startedAt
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
/// 2. **Streaming throttle**: rapid `updateGenerationStatus` updates are
///    coalesced on a trailing 0.75s window while initial starts, character
///    changes, and terminal (`done` / `stopped` / `idle`) transitions flush
///    immediately.
/// 3. **Personal sideload resilience**: if a user strips App Extensions when
///    signing with AltStore/SideStore/Sideloadly, `Activity.request` errors are
///    caught and logged once, silently falling back to audio + BGTask keep-alive.
final class LukerLiveActivityController {
    static let shared = LukerLiveActivityController()

    private static let updateThrottleInterval: TimeInterval = 0.75
    private static let completedBannerDisplayDuration: TimeInterval = 3.5
    private static let maxCharacterNameLength = 48
    private static let maxPreviewLength = 140

    private var currentActivityBox: Any?
    private var sessionStartDate: Date?
    private var currentCharacterName: String = "Luker"
    private var currentCharCount: Int = 0
    private var currentPreviewText: String = ""
    private var currentPhaseRaw: String = "idle"

    private var lastActivityPushDate: Date = .distantPast
    private var throttleWorkItem: DispatchWorkItem?
    private var dismissWorkItem: DispatchWorkItem?
    private var loggedRequestFailure = false

    private init() {}

    var activeCharacterTitle: String {
        let trimmed = currentCharacterName.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? NSLocalizedString("keepalive_task_title", comment: "") : trimmed
    }

    var activeSubtitle: String {
        if currentCharCount > 0 {
            return String(
                format: NSLocalizedString("keepalive_task_subtitle_with_count", comment: ""),
                currentCharCount
            )
        }
        return NSLocalizedString("keepalive_task_subtitle", comment: "")
    }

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

    /// Invoked immediately on the main thread when `setGenerationActive(_:)` is called.
    func handleLegacyGenerationActive(_ active: Bool) {
        assert(Thread.isMainThread)
        guard #available(iOS 16.2, *) else { return }

        if active {
            cancelScheduledDismiss()
            if currentPhaseRaw != "generating" {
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
        } else {
            // Only synthesize a `.done` transition if the page never sent an
            // explicit `done` / `stopped` / `idle` update (e.g. an un-updated
            // remote server driving only `setGenerationActive`).
            if currentPhaseRaw == "generating" {
                transitionToTerminal(phase: .done)
            }
        }
    }

    /// Invoked on the main thread when `window.LukerIOS.updateGenerationStatus(payload)` arrives.
    func handleStatusUpdate(_ payload: LukerGenerationStatusPayload) {
        assert(Thread.isMainThread)

        switch payload.status {
        case "generating":
            cancelScheduledDismiss()
            let wasGenerating = (currentPhaseRaw == "generating")
            let previousName = currentCharacterName

            if let rawName = payload.characterName, !rawName.isEmpty {
                currentCharacterName = Self.sanitizeCharacterName(rawName)
            } else if !wasGenerating {
                currentCharacterName = "Luker"
            }

            if let count = payload.charCount {
                currentCharCount = max(0, count)
            } else if !wasGenerating {
                currentCharCount = 0
            }

            if let preview = payload.previewText {
                currentPreviewText = Self.sanitizePreviewTail(preview)
            } else if !wasGenerating {
                currentPreviewText = ""
            }

            if let startedAt = payload.startedAt {
                sessionStartDate = Self.normalizeStartDate(startedAt)
            } else if sessionStartDate == nil || !wasGenerating {
                sessionStartDate = Date()
            }

            currentPhaseRaw = "generating"

            guard #available(iOS 16.2, *) else { return }
            let nameChanged = (currentCharacterName != previousName)
            let needsImmediate = !wasGenerating || nameChanged || currentActivityBox == nil
            pushCurrentStateToActivity(immediate: needsImmediate)

        case "done":
            applyTerminalPayloadFields(payload)
            guard #available(iOS 16.2, *) else {
                resetSessionMetadata()
                return
            }
            transitionToTerminal(phase: .done)

        case "stopped":
            applyTerminalPayloadFields(payload)
            guard #available(iOS 16.2, *) else {
                resetSessionMetadata()
                return
            }
            transitionToTerminal(phase: .stopped)

        case "idle":
            cancelThrottle()
            cancelScheduledDismiss()
            currentPhaseRaw = "idle"
            currentCharacterName = "Luker"
            if #available(iOS 16.2, *) {
                endCurrentActivityImmediately()
            }
            resetSessionMetadata()

        default:
            break
        }
    }

    private func applyTerminalPayloadFields(_ payload: LukerGenerationStatusPayload) {
        if let rawName = payload.characterName, !rawName.isEmpty {
            currentCharacterName = Self.sanitizeCharacterName(rawName)
        }
        if let count = payload.charCount {
            currentCharCount = max(0, count)
        }
        if let preview = payload.previewText {
            let cleaned = Self.sanitizePreviewTail(preview)
            if !cleaned.isEmpty || payload.status == "idle" {
                currentPreviewText = cleaned
            }
        }
        if let startedAt = payload.startedAt {
            sessionStartDate = Self.normalizeStartDate(startedAt)
        }
    }

    private func resetSessionMetadata() {
        sessionStartDate = nil
        currentCharCount = 0
        currentPreviewText = ""
    }

    // MARK: - ActivityKit (iOS 16.2+)

    @available(iOS 16.2, *)
    private func buildContentState(phase: LukerGenerationActivityAttributes.Phase) -> LukerGenerationActivityAttributes.ContentState {
        let start = sessionStartDate ?? Date()
        let completedSeconds: Int? = (phase == .generating)
            ? nil
            : max(0, Int(Date().timeIntervalSince(start)))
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
                    "[LukerLiveActivity] Activity.request failed (falling back to audio + BGTask keep-alive): %@",
                    String(describing: error)
                )
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "liveActivity unavailable, falling back to audio+bgTask: \(error)"
                )
            }
        }
    }

    @available(iOS 16.2, *)
    private func transitionToTerminal(phase: LukerGenerationActivityAttributes.Phase) {
        cancelThrottle()
        cancelScheduledDismiss()
        currentPhaseRaw = phase.rawValue

        guard let activity = currentActivityBox as? Activity<LukerGenerationActivityAttributes> else {
            resetSessionMetadata()
            return
        }

        let finalState = buildContentState(phase: phase)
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

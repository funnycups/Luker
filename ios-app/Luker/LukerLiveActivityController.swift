// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import ActivityKit
import Foundation
import UIKit

/// Manages the single ActivityKit Live Activity lifecycle through a serialized
/// async Task chain so rapid status transitions never reorder `update`/`end`.
final class LukerLiveActivityController {
    static let shared = LukerLiveActivityController()

    /// ActivityKit `ContentState` has a hard 4 KB serialized payload ceiling and
    /// Dynamic Island / Lock Screen titles truncate beyond ~60 characters.
    private static let maxCharacterNameLength = 60
    /// Keeps serialized `ContentState` well below ActivityKit's 4 KB IPC payload
    /// limit while supplying enough tail text for the 2-line preview region.
    private static let maxPreviewLength = 240
    /// Let the system dismiss completed/stopped/failed banners automatically
    /// after 3.5s even if the app is suspended right after releasing keep-alive.
    private static let terminalBannerDuration: TimeInterval = 3.5

    private var currentActivity: Activity<LukerGenerationActivityAttributes>?
    private var serializedTask: Task<Void, Never>?
    private var hasReceivedExplicitStatus = false
    private var latestCharacterName = "Luker"
    private var latestCharCount = 0
    private var latestPreviewText = ""
    private var latestTimerStartDate = Date()

    private init() {}

    func cleanupOrphanedActivities() {
        enqueueOnMain { [self] in
            let existing = Activity<LukerGenerationActivityAttributes>.activities
            guard !existing.isEmpty else { return }
            for activity in existing {
                await endActivitySafely(activity, content: nil, dismissalPolicy: .immediate)
            }
            currentActivity = nil
            hasReceivedExplicitStatus = false
            LukerDebugTrail.shared.append(category: "native", text: "cleaned up \(existing.count) orphaned live activities")
        }
    }

    func handleAppDidBecomeActive() {
        enqueueOnMain { [self] in
            let existing = Activity<LukerGenerationActivityAttributes>.activities
            if currentActivity == nil, !existing.isEmpty {
                for activity in existing {
                    await endActivitySafely(activity, content: nil, dismissalPolicy: .immediate)
                }
            }
        }
    }

    func setLegacyGenerationActive(_ active: Bool) {
        enqueueOnMain { [self] in
            if active {
                guard currentActivity == nil, !hasReceivedExplicitStatus else { return }
                await startOrUpdateGenerating(
                    characterName: "Luker",
                    charCount: 0,
                    previewText: "",
                    startedAtMs: 0
                )
            } else {
                guard !hasReceivedExplicitStatus, let activity = currentActivity else { return }
                await finishActivity(
                    activity: activity,
                    terminalState: .done,
                    characterName: latestCharacterName,
                    charCount: latestCharCount,
                    previewText: latestPreviewText,
                    startedAtMs: 0
                )
            }
        }
    }

    func updateGenerationStatus(_ payload: [String: Any]) {
        let rawStatus = (payload["status"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let rawName = payload["characterName"] as? String ?? ""
        let rawCharCount = (payload["charCount"] as? NSNumber)?.intValue ?? 0
        let rawPreview = payload["previewText"] as? String ?? ""
        let rawStartedAtMs = (payload["startedAt"] as? NSNumber)?.doubleValue ?? 0

        enqueueOnMain { [self] in
            switch rawStatus {
            case "generating":
                hasReceivedExplicitStatus = true
                await startOrUpdateGenerating(
                    characterName: rawName,
                    charCount: rawCharCount,
                    previewText: rawPreview,
                    startedAtMs: rawStartedAtMs
                )

            case "done":
                hasReceivedExplicitStatus = true
                if let activity = currentActivity {
                    await finishActivity(
                        activity: activity,
                        terminalState: .done,
                        characterName: rawName.isEmpty ? latestCharacterName : rawName,
                        charCount: rawCharCount > 0 ? rawCharCount : latestCharCount,
                        previewText: rawPreview.isEmpty ? latestPreviewText : rawPreview,
                        startedAtMs: rawStartedAtMs
                    )
                }
                hasReceivedExplicitStatus = false

            case "stopped":
                hasReceivedExplicitStatus = true
                if let activity = currentActivity {
                    await finishActivity(
                        activity: activity,
                        terminalState: .stopped,
                        characterName: rawName.isEmpty ? latestCharacterName : rawName,
                        charCount: rawCharCount > 0 ? rawCharCount : latestCharCount,
                        previewText: rawPreview.isEmpty ? latestPreviewText : rawPreview,
                        startedAtMs: rawStartedAtMs
                    )
                }
                hasReceivedExplicitStatus = false

            case "failed":
                hasReceivedExplicitStatus = true
                if let activity = currentActivity {
                    await finishActivity(
                        activity: activity,
                        terminalState: .failed,
                        characterName: rawName.isEmpty ? latestCharacterName : rawName,
                        charCount: rawCharCount > 0 ? rawCharCount : latestCharCount,
                        previewText: rawPreview.isEmpty ? latestPreviewText : rawPreview,
                        startedAtMs: rawStartedAtMs
                    )
                }
                hasReceivedExplicitStatus = false

            case "idle":
                hasReceivedExplicitStatus = false
                await endCurrentImmediately()

            default:
                break
            }
        }
    }

    func endImmediatelyForReset() {
        enqueueOnMain { [self] in
            hasReceivedExplicitStatus = false
            await endCurrentImmediately()
        }
    }

    // MARK: - Serialized execution

    private func enqueueOnMain(_ operation: @escaping @MainActor () async -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let previous = self.serializedTask
            self.serializedTask = Task { @MainActor in
                await previous?.value
                await operation()
            }
        }
    }

    @MainActor
    private func startOrUpdateGenerating(
        characterName: String,
        charCount: Int,
        previewText: String,
        startedAtMs: Double
    ) async {
        let clampedName = Self.clampCharacterName(characterName)
        let clampedPreview = Self.clampPreviewText(previewText)
        let safeCharCount = max(0, charCount)

        let startDate: Date
        if startedAtMs > 0 {
            startDate = Date(timeIntervalSince1970: startedAtMs / 1000.0)
        } else if currentActivity != nil {
            startDate = latestTimerStartDate
        } else {
            startDate = Date()
        }

        latestCharacterName = clampedName
        latestCharCount = safeCharCount
        latestPreviewText = clampedPreview
        latestTimerStartDate = startDate

        let contentState = LukerGenerationActivityAttributes.ContentState(
            state: .generating,
            characterName: clampedName,
            charCount: safeCharCount,
            previewText: clampedPreview,
            timerStartDate: startDate,
            completedElapsedSeconds: nil
        )
        let content = ActivityContent(state: contentState, staleDate: nil)

        if let activity = currentActivity, activity.activityState == .active {
            await activity.update(content)
            return
        }

        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            currentActivity = nil
            return
        }

        // End any stale activities from previous turns before creating a fresh one.
        for stale in Activity<LukerGenerationActivityAttributes>.activities {
            await endActivitySafely(stale, content: nil, dismissalPolicy: .immediate)
        }

        do {
            let attributes = LukerGenerationActivityAttributes(sessionId: UUID().uuidString)
            let activity = try Activity.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
            currentActivity = activity
            LukerDebugTrail.shared.append(category: "native", text: "live activity started id=\(activity.id)")
        } catch {
            currentActivity = nil
            LukerDebugTrail.shared.append(category: "native", text: "live activity request failed: \(error)")
        }
    }

    @MainActor
    private func finishActivity(
        activity: Activity<LukerGenerationActivityAttributes>,
        terminalState: LukerGenerationActivityAttributes.ActivityState,
        characterName: String,
        charCount: Int,
        previewText: String,
        startedAtMs: Double
    ) async {
        let clampedName = Self.clampCharacterName(characterName)
        let clampedPreview = Self.clampPreviewText(previewText)
        let safeCharCount = max(0, charCount)
        let startDate = startedAtMs > 0
            ? Date(timeIntervalSince1970: startedAtMs / 1000.0)
            : latestTimerStartDate
        let elapsedSeconds = max(0, Int(Date().timeIntervalSince(startDate)))

        let contentState = LukerGenerationActivityAttributes.ContentState(
            state: terminalState,
            characterName: clampedName,
            charCount: safeCharCount,
            previewText: clampedPreview,
            timerStartDate: startDate,
            completedElapsedSeconds: elapsedSeconds
        )
        let finalContent = ActivityContent(state: contentState, staleDate: nil)
        let dismissalDate = Date().addingTimeInterval(Self.terminalBannerDuration)

        currentActivity = nil
        latestCharacterName = "Luker"
        latestCharCount = 0
        latestPreviewText = ""

        await endActivitySafely(
            activity,
            content: finalContent,
            dismissalPolicy: .after(dismissalDate)
        )
        LukerDebugTrail.shared.append(
            category: "native",
            text: "live activity ended state=\(terminalState.rawValue) elapsed=\(elapsedSeconds)s"
        )
    }

    @MainActor
    private func endCurrentImmediately() async {
        let tracked = currentActivity
        currentActivity = nil
        latestCharacterName = "Luker"
        latestCharCount = 0
        latestPreviewText = ""

        if let tracked {
            await endActivitySafely(tracked, content: nil, dismissalPolicy: .immediate)
        }
        for leftover in Activity<LukerGenerationActivityAttributes>.activities {
            if leftover.id != tracked?.id {
                await endActivitySafely(leftover, content: nil, dismissalPolicy: .immediate)
            }
        }
    }

    /// Holds a brief background assertion until ActivityKit confirms the `end`
    /// IPC returned, preventing RunningBoard from suspending before dismissal
    /// is queued.
    @MainActor
    private func endActivitySafely(
        _ activity: Activity<LukerGenerationActivityAttributes>,
        content: ActivityContent<LukerGenerationActivityAttributes.ContentState>?,
        dismissalPolicy: ActivityUIDismissalPolicy
    ) async {
        var bgTask: UIBackgroundTaskIdentifier = .invalid
        bgTask = UIApplication.shared.beginBackgroundTask(withName: "LukerLiveActivityEnd") {
            if bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(bgTask)
                bgTask = .invalid
            }
        }
        defer {
            if bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(bgTask)
                bgTask = .invalid
            }
        }

        await activity.end(content, dismissalPolicy: dismissalPolicy)
    }

    // MARK: - Formatting

    private static func clampCharacterName(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Luker" }
        guard trimmed.count > maxCharacterNameLength else { return trimmed }
        return String(trimmed.prefix(maxCharacterNameLength - 1)) + "…"
    }

    private static func clampPreviewText(_ raw: String) -> String {
        let collapsed = raw
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard collapsed.count > maxPreviewLength else { return collapsed }
        return "…" + String(collapsed.suffix(maxPreviewLength - 1))
    }
}

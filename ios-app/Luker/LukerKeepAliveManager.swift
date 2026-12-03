// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import BackgroundTasks
import UIKit

/// Generation-scoped dual-layer background keep-alive and Live Activity coordinator.
///
/// While a generation is active, Luker holds:
/// 1. System background task (`BGContinuedProcessingTask` on iOS 26+ with dynamic
///    `Bundle.main.bundleIdentifier` prefix so personal re-signing with a custom
///    Bundle ID continues to match `Info.plist`, plus a short-term
///    `beginBackgroundTask` bridge).
/// 2. Non-intrusive silent audio keep-alive (`AVAudioSession` `.playback` with
///    `[.mixWithOthers]`) so long multi-round generations never freeze on lock
///    screen while never pausing, ducking, or replacing music apps' lyrics cards.
/// 3. Dynamic Island & Lock Screen Live Activity stopwatch (`ActivityKit`), which
///    works immediately even when a remote server only invokes the legacy
///    `setGenerationActive(true)` bridge, and gracefully degrades if App
///    Extensions were stripped during personal sideloading.
final class LukerKeepAliveManager {
    static let shared = LukerKeepAliveManager()

    /// Dynamically resolves `<bundleIdentifier>.continuedProcessingTask` so
    /// personal Apple ID sideloaders that rewrite `PRODUCT_BUNDLE_IDENTIFIER`
    /// always match `$(PRODUCT_BUNDLE_IDENTIFIER).continuedProcessingTask.*` in `Info.plist`.
    static var continuedTaskIdentifierBase: String {
        let bundleId = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefix = (bundleId?.isEmpty == false) ? bundleId! : "com.luker.app"
        return "\(prefix).continuedProcessingTask"
    }

    /// Chained generations (tool loops, multi-agent rounds) can land back to
    /// back. Wait out a short gap before releasing the lease so the next
    /// `true` can renew it instead of tearing it down.
    private static let completionGrace: TimeInterval = 3

    private var explicitGenerationActive = false
    private var statusDrivenActive = false
    private var completionWorkItem: DispatchWorkItem?

    private var legacyBackgroundTask: UIBackgroundTaskIdentifier = .invalid

    private var continuedTask: Any?
    private var continuedTaskIdentifier: String?
    private var isContinuedTaskPendingAdoption = false

    private init() {}

    private var generationActive: Bool {
        explicitGenerationActive || statusDrivenActive
    }

    func setGenerationActive(_ active: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.explicitGenerationActive = active
            if !active {
                self.statusDrivenActive = false
            }
            self.syncKeepAliveState(triggeredByLegacyCall: true, legacyActiveValue: active)
        }
    }

    func updateGenerationStatus(_ payload: LukerGenerationStatusPayload) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            LukerLiveActivityController.shared.handleStatusUpdate(payload)
            switch payload.status {
            case "generating":
                self.statusDrivenActive = true
            case "done", "stopped", "idle":
                self.statusDrivenActive = false
            default:
                break
            }
            self.syncKeepAliveState(triggeredByLegacyCall: false, legacyActiveValue: false)
        }
    }

    private func syncKeepAliveState(triggeredByLegacyCall: Bool, legacyActiveValue: Bool) {
        assert(Thread.isMainThread)

        if generationActive {
            cancelScheduledCompletion()
            LukerSilentAudioKeepAlive.shared.start()
            beginLegacyBackgroundTask()

            if #available(iOS 26.0, *) {
                if let task = continuedTask as? BGContinuedProcessingTask {
                    task.progress.completedUnitCount = 0
                    task.updateTitle(
                        LukerLiveActivityController.shared.activeCharacterTitle,
                        subtitle: LukerLiveActivityController.shared.activeSubtitle
                    )
                } else if !isContinuedTaskPendingAdoption {
                    submitContinuedTask()
                }
            }

            if triggeredByLegacyCall, legacyActiveValue {
                LukerLiveActivityController.shared.handleLegacyGenerationActive(true)
            }
        } else {
            scheduleCompletion()
        }
    }

    // MARK: - iOS 26+ continued processing

    @available(iOS 26.0, *)
    private func submitContinuedTask() {
        guard continuedTask == nil, !isContinuedTaskPendingAdoption else { return }

        let identifier = "\(Self.continuedTaskIdentifierBase).\(UUID().uuidString)"
        let request = BGContinuedProcessingTaskRequest(
            identifier: identifier,
            title: LukerLiveActivityController.shared.activeCharacterTitle,
            subtitle: LukerLiveActivityController.shared.activeSubtitle
        )
        request.strategy = .queue

        let registered = BGTaskScheduler.shared.register(
            forTaskWithIdentifier: identifier,
            using: nil
        ) { [weak self] task in
            guard let continued = task as? BGContinuedProcessingTask else {
                task.setTaskCompleted(success: false)
                return
            }
            DispatchQueue.main.async {
                self?.adoptContinuedTask(continued, identifier: identifier)
            }
        }

        guard registered else {
            NSLog("[LukerKeepAlive] Continued task identifier was rejected by the scheduler: %@", identifier)
            LukerDebugTrail.shared.append(category: "native", text: "continuedTask register failed identifier=\(identifier)")
            return
        }

        do {
            try BGTaskScheduler.shared.submit(request)
            continuedTaskIdentifier = identifier
            isContinuedTaskPendingAdoption = true
            LukerDebugTrail.shared.append(category: "native", text: "continuedTask submitted \(identifier)")
        } catch {
            isContinuedTaskPendingAdoption = false
            continuedTaskIdentifier = nil
            NSLog("[LukerKeepAlive] Failed to submit continued task: %@", String(describing: error))
            LukerDebugTrail.shared.append(category: "native", text: "continuedTask submit failed: \(error)")
        }
    }

    @available(iOS 26.0, *)
    private func adoptContinuedTask(_ task: BGContinuedProcessingTask, identifier: String) {
        guard generationActive, continuedTaskIdentifier == identifier else {
            if continuedTaskIdentifier == identifier {
                continuedTaskIdentifier = nil
                isContinuedTaskPendingAdoption = false
            }
            task.setTaskCompleted(success: true)
            LukerDebugTrail.shared.append(category: "native", text: "continuedTask completed immediately after late adoption \(identifier)")
            return
        }

        isContinuedTaskPendingAdoption = false
        continuedTask = task
        continuedTaskIdentifier = identifier
        task.progress.totalUnitCount = 1
        task.progress.completedUnitCount = 0
        task.expirationHandler = { [weak self] in
            DispatchQueue.main.async {
                guard let self else { return }
                if self.continuedTaskIdentifier == identifier {
                    self.continuedTask = nil
                    self.continuedTaskIdentifier = nil
                    self.isContinuedTaskPendingAdoption = false
                }
                task.setTaskCompleted(success: false)
                LukerDebugTrail.shared.append(category: "native", text: "continuedTask expired \(identifier)")
            }
        }

        task.updateTitle(
            LukerLiveActivityController.shared.activeCharacterTitle,
            subtitle: LukerLiveActivityController.shared.activeSubtitle
        )
    }

    @available(iOS 26.0, *)
    private func completeOrCancelContinuedTask(success: Bool) {
        if let task = continuedTask as? BGContinuedProcessingTask {
            continuedTask = nil
            continuedTaskIdentifier = nil
            isContinuedTaskPendingAdoption = false
            task.setTaskCompleted(success: success)
            return
        }

        if let pendingIdentifier = continuedTaskIdentifier {
            continuedTaskIdentifier = nil
            isContinuedTaskPendingAdoption = false
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: pendingIdentifier)
            LukerDebugTrail.shared.append(
                category: "native",
                text: "continuedTask cancelled before adoption \(pendingIdentifier)"
            )
        }
    }

    // MARK: - Short-term UIApplication background task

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

    // MARK: - Completion

    private func scheduleCompletion() {
        cancelScheduledCompletion()
        guard hasActiveLease() else {
            LukerLiveActivityController.shared.handleLegacyGenerationActive(false)
            return
        }
        let item = DispatchWorkItem { [weak self] in
            self?.completeNow()
        }
        completionWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.completionGrace, execute: item)
    }

    private func cancelScheduledCompletion() {
        completionWorkItem?.cancel()
        completionWorkItem = nil
    }

    private func completeNow() {
        completionWorkItem = nil
        guard !generationActive else { return }
        if #available(iOS 26.0, *) {
            completeOrCancelContinuedTask(success: true)
        }
        endLegacyBackgroundTask()
        LukerSilentAudioKeepAlive.shared.stop()
        LukerLiveActivityController.shared.handleLegacyGenerationActive(false)
        LukerDebugTrail.shared.append(category: "native", text: "generation lease released")
    }

    private func hasActiveLease() -> Bool {
        if LukerSilentAudioKeepAlive.shared.isRunning {
            return true
        }
        if legacyBackgroundTask != .invalid {
            return true
        }
        if #available(iOS 26.0, *) {
            if continuedTask != nil || isContinuedTaskPendingAdoption || continuedTaskIdentifier != nil {
                return true
            }
        }
        return false
    }
}

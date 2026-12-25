// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import XCTest

final class LukerModalTransitionPolicyTests: XCTestCase {
    private func readyHostSnapshot() -> LukerModalHostSnapshot {
        LukerModalHostSnapshot(
            hasWindow: true,
            isBeingPresented: false,
            isBeingDismissed: false,
            hasTransitionCoordinator: false,
            hasPresentedModal: false,
            presentedModalIsBeingDismissed: false,
            presentedModalHasCoordinator: false,
            presentedModalIsClosingPopup: false,
            isAttachedToPresenter: true
        )
    }

    func testHostReadinessReturnsOccupiedForSteadyModalOrClosingHostWithoutAborting() {
        XCTAssertTrue(LukerModalTransitionPolicy.isPopupUsableHost(isBeingDismissed: false, isClosing: false))
        XCTAssertFalse(LukerModalTransitionPolicy.isPopupUsableHost(isBeingDismissed: true, isClosing: false))
        XCTAssertFalse(LukerModalTransitionPolicy.isPopupUsableHost(isBeingDismissed: false, isClosing: true))

        // A closing popup reports `.occupied` (no longer usable as a presentation host).
        XCTAssertEqual(
            LukerModalTransitionPolicy.evaluateHostReadiness(
                target: readyHostSnapshot(),
                root: readyHostSnapshot(),
                isPendingManagedPopup: false,
                isTargetClosing: true
            ),
            .occupied
        )

        // A host displaying another steady modal reports `.occupied` so queued modals wait
        // in FIFO order instead of aborting.
        var busyHost = readyHostSnapshot()
        busyHost.hasPresentedModal = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.evaluateHostReadiness(
                target: busyHost,
                root: busyHost,
                isPendingManagedPopup: false,
                isTargetClosing: false
            ),
            .occupied
        )

        // An unwindowed host (before viewDidAppear) also reports `.occupied`.
        var unwindowedHost = readyHostSnapshot()
        unwindowedHost.hasWindow = false
        XCTAssertEqual(
            LukerModalTransitionPolicy.evaluateHostReadiness(
                target: unwindowedHost,
                root: unwindowedHost,
                isPendingManagedPopup: false,
                isTargetClosing: false
            ),
            .occupied
        )
    }

    func testHostReadinessTracksMultiStepTransitionsUntilReadyWithoutHardRetryCap() {
        // Step 1: Root is finishing presentation of closing Popup 1 while Popup 2 awaits attachment.
        var rootStep1 = readyHostSnapshot()
        rootStep1.hasPresentedModal = true
        rootStep1.presentedModalIsClosingPopup = true
        rootStep1.presentedModalIsBeingDismissed = false
        rootStep1.presentedModalHasCoordinator = true

        var pendingPopup = readyHostSnapshot()
        pendingPopup.hasWindow = false
        pendingPopup.isAttachedToPresenter = false

        XCTAssertEqual(
            LukerModalTransitionPolicy.evaluateHostReadiness(
                target: pendingPopup,
                root: rootStep1,
                isPendingManagedPopup: true,
                isTargetClosing: false
            ),
            .waitingForTransition(.rootPopupAttachment(usePresentedCoordinator: true, useRootCoordinator: false))
        )

        // Step 2: Closing popup enters dismissal on root.
        var rootStep2 = rootStep1
        rootStep2.presentedModalIsBeingDismissed = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.evaluateHostReadiness(
                target: rootStep2,
                root: rootStep2,
                isPendingManagedPopup: false,
                isTargetClosing: false
            ),
            .waitingForTransition(.presentedDismissal(useCoordinator: true, hopMainQueueAfterCoordinator: false))
        )

        // Step 3: Pending-dismissal orphaned alert defers until dismissal completes.
        var hostWithPendingDismissal = readyHostSnapshot()
        hostWithPendingDismissal.hasPresentedModal = true
        hostWithPendingDismissal.presentedModalIsPendingDismissal = true
        hostWithPendingDismissal.presentedModalHasCoordinator = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.evaluateHostReadiness(
                target: hostWithPendingDismissal,
                root: hostWithPendingDismissal,
                isPendingManagedPopup: false,
                isTargetClosing: false
            ),
            .waitingForTransition(.presentedDismissal(useCoordinator: true, hopMainQueueAfterCoordinator: true))
        )

        // Step 4+: Arbitrary chain of host transitions (presentation, rotation, resize) keeps
        // waiting cleanly and transitions to `.readyNow` once settled.
        var rotatingHost = readyHostSnapshot()
        rotatingHost.hasTransitionCoordinator = true
        for _ in 0..<8 {
            XCTAssertEqual(
                LukerModalTransitionPolicy.evaluateHostReadiness(
                    target: rotatingHost,
                    root: readyHostSnapshot(),
                    isPendingManagedPopup: false,
                    isTargetClosing: false
                ),
                .waitingForTransition(.hostTransition(useCoordinator: true))
            )
        }

        XCTAssertEqual(
            LukerModalTransitionPolicy.evaluateHostReadiness(
                target: readyHostSnapshot(),
                root: readyHostSnapshot(),
                isPendingManagedPopup: false,
                isTargetClosing: false
            ),
            .readyNow
        )

        // An active unrelated steady modal on root keeps pending popup attachment `.occupied`.
        var rootWithSteadyModal = readyHostSnapshot()
        rootWithSteadyModal.hasPresentedModal = true
        rootWithSteadyModal.presentedModalHasCoordinator = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.evaluateHostReadiness(
                target: pendingPopup,
                root: rootWithSteadyModal,
                isPendingManagedPopup: true,
                isTargetClosing: false
            ),
            .occupied
        )
    }

    func testBackgroundDownloadCompletionWhileAnotherModalIsActiveKeepsFileAndPresentsAfterDismissal() throws {
        let queue = LukerModalPresentationQueue()
        let runDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("luker-modal-queue-download-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: runDir, withIntermediateDirectories: true)
        let downloadedFile = runDir.appendingPathComponent("backup.zip", isDirectory: false)
        try Data("archive-payload".utf8).write(to: downloadedFile)
        defer { try? FileManager.default.removeItem(at: runDir) }

        var events: [String] = []
        var finishActiveModal: (() -> Void)?
        var finishDownloadModal: (() -> Void)?
        var cleanupCount = 0

        let cleanupFile = {
            cleanupCount += 1
            try? FileManager.default.removeItem(at: runDir)
        }

        // 1. An existing modal (e.g. endpoint settings) is already on screen.
        queue.enqueue(LukerModalTask(
            category: .appModal,
            present: { complete in
                events.append("present:settings")
                finishActiveModal = complete
                return true
            }
        ))
        XCTAssertTrue(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertEqual(events, ["present:settings"])

        // 2. While the settings modal is active, a background download finishes.
        queue.enqueue(LukerModalTask(
            category: .download,
            present: { complete in
                events.append("present:download:\(FileManager.default.fileExists(atPath: downloadedFile.path))")
                finishDownloadModal = {
                    cleanupFile()
                    complete()
                }
                return true
            },
            onCancel: {
                events.append("cancel:download")
                cleanupFile()
            }
        ))

        // Attempting to drain while busy must keep the download queued and NEVER delete the file.
        XCTAssertFalse(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertEqual(queue.pendingCount, 1)
        XCTAssertEqual(cleanupCount, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: downloadedFile.path))

        // Even an unrelated page navigation reset cancelling web JS dialogs must leave downloads untouched.
        queue.cancelTasks { task in
            if case .jsDialog = task.category { return true }
            return false
        }
        XCTAssertEqual(queue.pendingCount, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: downloadedFile.path))

        // 3. Once the settings modal dismisses, the queued download alert presents in FIFO order
        // with the downloaded file still intact on disk.
        var completedCallbackCount = 0
        finishActiveModal?()
        XCTAssertTrue(queue.tryStartNext(
            canPresentOnRoot: true,
            canPresentOnActiveHost: true,
            onTaskCompleted: { completedCallbackCount += 1 }
        ))
        XCTAssertEqual(events, ["present:settings", "present:download:true"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: downloadedFile.path))

        // 4. Only when the user dismisses the download alert/share sheet is the file cleaned up.
        finishDownloadModal?()
        XCTAssertEqual(cleanupCount, 1)
        XCTAssertEqual(completedCallbackCount, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: downloadedFile.path))
        XCTAssertTrue(queue.isEmpty)
    }

    func testJSConfirmQueuesWhileAnotherModalIsActiveInsteadOfSilentlyReturningFalse() {
        let queue = LukerModalPresentationQueue()
        var finishFirstModal: (() -> Void)?
        var confirmResults: [Bool] = []
        var finishConfirm: ((Bool) -> Void)?

        // Existing modal holds the screen.
        queue.enqueue(LukerModalTask(
            category: .appModal,
            present: { complete in
                finishFirstModal = complete
                return true
            }
        ))
        XCTAssertTrue(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))

        // Page triggers window.confirm() while the first modal is still visible.
        var completeSlot: (() -> Void)?
        let confirmCompletion = LukerJSDialogCompletion<Bool>(
            cancelValue: false,
            handler: { confirmResults.append($0) },
            onUserDismissed: { completeSlot?() }
        )
        queue.enqueue(LukerModalTask(
            category: .jsDialog(scopeID: "main-webview"),
            present: { complete in
                completeSlot = complete
                finishConfirm = { accepted in
                    confirmCompletion.complete(accepted)
                }
                return true
            },
            onCancel: {
                confirmCompletion.cancel()
            }
        ))

        // Confirm must NOT be silently cancelled to `false` while the first modal is active.
        XCTAssertFalse(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertTrue(confirmResults.isEmpty)
        XCTAssertFalse(confirmCompletion.isCompleted)
        XCTAssertEqual(queue.pendingCount, 1)

        // First modal closes -> confirm dequeues and user accepts -> WebKit receives `true`.
        finishFirstModal?()
        var confirmSlotDone = false
        XCTAssertTrue(queue.tryStartNext(
            canPresentOnRoot: true,
            canPresentOnActiveHost: true,
            onTaskCompleted: { confirmSlotDone = true }
        ))
        XCTAssertTrue(confirmResults.isEmpty)

        finishConfirm?(true)
        XCTAssertEqual(confirmResults, [true])
        XCTAssertTrue(confirmSlotDone)
        XCTAssertTrue(queue.isEmpty)
    }

    func testScopedResetCancelsOnlyMatchingWebViewDialogsWhilePreservingDownloadsAndOtherScopes() {
        let queue = LukerModalPresentationQueue()
        var events: [String] = []
        var finishActivePopupDialog: (() -> Void)?

        // Active dialog belongs to popup webview scope.
        queue.enqueue(LukerModalTask(
            category: .jsDialog(scopeID: "popup-webview"),
            present: { complete in
                events.append("present:popup-js")
                finishActivePopupDialog = complete
                return true
            },
            onCancel: { events.append("cancel:popup-js") },
            onDismissActive: { events.append("dismiss:popup-js") }
        ))
        // Queued main webview JS dialog.
        queue.enqueue(LukerModalTask(
            category: .jsDialog(scopeID: "main-webview"),
            present: { complete in
                events.append("present:main-js")
                complete()
                return true
            },
            onCancel: { events.append("cancel:main-js") }
        ))
        // Queued download completion alert.
        queue.enqueue(LukerModalTask(
            category: .download,
            present: { complete in
                events.append("present:download")
                complete()
                return true
            },
            onCancel: { events.append("cancel:download") }
        ))

        XCTAssertTrue(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertEqual(events, ["present:popup-js"])

        // Popup closes: only popup-webview scope is cancelled.
        queue.cancelTasks { $0.category == .jsDialog(scopeID: "popup-webview") }
        XCTAssertEqual(events, ["present:popup-js", "dismiss:popup-js", "cancel:popup-js"])
        XCTAssertFalse(queue.hasActiveTask)
        // Late callback from old popup presentation must be ignored.
        finishActivePopupDialog?()

        // Remaining tasks execute in strict FIFO order: main-js then download.
        XCTAssertTrue(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertTrue(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertEqual(events, [
            "present:popup-js",
            "dismiss:popup-js",
            "cancel:popup-js",
            "present:main-js",
            "present:download",
        ])
        XCTAssertTrue(queue.isEmpty)
    }

    func testRootOnlyModalsYieldWhilePopupIsActiveAndDeduplicateAndRehostPreservesOrder() {
        let queue = LukerModalPresentationQueue()
        var events: [String] = []
        var activeCompleter: (() -> Void)?

        // Root-only endpoint settings queued twice -> second enqueue deduplicated.
        XCTAssertTrue(queue.enqueue(LukerModalTask(
            category: .appModal,
            deduplicationKey: "endpoint-settings",
            requiresRootHost: true,
            present: { complete in
                events.append("present:endpoint")
                activeCompleter = complete
                return true
            }
        )))
        XCTAssertFalse(queue.enqueue(LukerModalTask(
            category: .appModal,
            deduplicationKey: "endpoint-settings",
            requiresRootHost: true,
            present: { _ in
                events.append("present:duplicate-endpoint")
                return true
            }
        )))

        // Main JS dialog can present on the active popup host while root-only modal waits.
        let mainDialogID = UUID()
        queue.enqueue(LukerModalTask(
            id: mainDialogID,
            category: .jsDialog(scopeID: "main"),
            requiresRootHost: false,
            present: { complete in
                events.append("present:main-js")
                activeCompleter = complete
                return true
            },
            onDismissActive: {
                events.append("dismiss-for-rehost:main-js")
            }
        ))

        // Popup is active: `canPresentOnRoot == false`, `canPresentOnActiveHost == true`.
        XCTAssertTrue(queue.tryStartNext(canPresentOnRoot: false, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertEqual(events, ["present:main-js"])

        // Popup closes while main-js is hosted on it -> requeue to front so it re-presents on root
        // before endpoint settings, and stale completer from the dismissed popup alert is ignored.
        let stalePopupCompleter = activeCompleter
        XCTAssertTrue(queue.requeueActiveTaskToFront { $0.id == mainDialogID })
        stalePopupCompleter?()
        XCTAssertEqual(events, ["present:main-js", "dismiss-for-rehost:main-js"])

        // Now root is free: main-js re-presents first, then endpoint settings presents once.
        XCTAssertTrue(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertEqual(events, ["present:main-js", "dismiss-for-rehost:main-js", "present:main-js"])
        activeCompleter?()

        XCTAssertTrue(queue.tryStartNext(canPresentOnRoot: true, canPresentOnActiveHost: true, onTaskCompleted: {}))
        XCTAssertEqual(events, [
            "present:main-js",
            "dismiss-for-rehost:main-js",
            "present:main-js",
            "present:endpoint",
        ])
        activeCompleter?()
        XCTAssertTrue(queue.isEmpty)
    }

    func testPopupTeardownRequeuesHostOwnedHttpAuthChallengeAndCancelsPopupOwnedChallenge() {
        // Popup's own auth challenge must be cancelled when that popup closes.
        XCTAssertEqual(
            LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: true,
                isOwnedByClosingPopup: true,
                isHostedOnClosingPopup: true
            ),
            .cancelChallenge
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: true,
                isOwnedByClosingPopup: true,
                isHostedOnClosingPopup: false
            ),
            .cancelChallenge
        )

        // A main-WebView or WKDownload challenge whose alert happened to be presented
        // on the popup must be re-queued onto ViewController on normal popup close,
        // and cancelled directly without requeuing during full reset teardown.
        XCTAssertEqual(
            LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: false,
                isOwnedByClosingPopup: false,
                isHostedOnClosingPopup: true
            ),
            .requeueOnNextHost
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: false,
                isOwnedByClosingPopup: false,
                isHostedOnClosingPopup: true,
                isPopupClosing: true,
                preserveHostChallenges: false
            ),
            .cancelChallenge
        )

        // Challenges neither owned by nor hosted on the closing popup stay untouched.
        XCTAssertEqual(
            LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: false,
                isOwnedByClosingPopup: false,
                isHostedOnClosingPopup: false
            ),
            .keepActive
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: true,
                isOwnedByClosingPopup: false,
                isHostedOnClosingPopup: false
            ),
            .keepActive
        )
    }

    func testMainFrameProvisionalNavigationKeepsActivePopupUntilDocumentCommitsOrLeavesReadyState() {
        XCTAssertFalse(LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didStartProvisional))
        XCTAssertTrue(LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didCommitDocument))
        XCTAssertTrue(LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .enteredNonReadyBootState))
    }

    func testReusingManagedPopupPreservesHostModalsAndReusesPendingAttachmentPopup() {
        XCTAssertTrue(
            LukerModalTransitionPolicy.canReuseManagedPopupHost(
                isCurrentManagedPopup: true,
                isPresentedOnRoot: true,
                isPendingAttachment: false,
                isBeingDismissed: false,
                isClosing: false
            )
        )
        XCTAssertTrue(
            LukerModalTransitionPolicy.canReuseManagedPopupHost(
                isCurrentManagedPopup: true,
                isPresentedOnRoot: false,
                isPendingAttachment: true,
                isBeingDismissed: false,
                isClosing: false
            )
        )
        XCTAssertFalse(
            LukerModalTransitionPolicy.canReuseManagedPopupHost(
                isCurrentManagedPopup: true,
                isPresentedOnRoot: true,
                isPendingAttachment: false,
                isBeingDismissed: false,
                isClosing: true
            )
        )
        XCTAssertFalse(
            LukerModalTransitionPolicy.canReuseManagedPopupHost(
                isCurrentManagedPopup: true,
                isPresentedOnRoot: false,
                isPendingAttachment: true,
                isBeingDismissed: true,
                isClosing: false
            )
        )

        XCTAssertTrue(
            LukerModalTransitionPolicy.shouldDismissPresentedModalOnPopupWebViewReplacement(
                isPopupOwnedModal: true
            )
        )
        XCTAssertFalse(
            LukerModalTransitionPolicy.shouldDismissPresentedModalOnPopupWebViewReplacement(
                isPopupOwnedModal: false
            )
        )

        XCTAssertEqual(
            LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: true,
                isOwnedByClosingPopup: true,
                isHostedOnClosingPopup: true,
                isPopupClosing: false
            ),
            .cancelChallenge
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: false,
                isOwnedByClosingPopup: false,
                isHostedOnClosingPopup: true,
                isPopupClosing: false
            ),
            .keepActive
        )

        XCTAssertEqual(
            LukerModalTransitionPolicy.mainJSDialogDisposition(
                isHostedOnPopup: true,
                isPopupClosing: false,
                preserveHostDialogs: true
            ),
            .keepOnPopup
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.mainJSDialogDisposition(
                isHostedOnPopup: true,
                isPopupClosing: true,
                preserveHostDialogs: true
            ),
            .rehostOnActiveHost
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.mainJSDialogDisposition(
                isHostedOnPopup: true,
                isPopupClosing: true,
                preserveHostDialogs: false
            ),
            .cancelDialog
        )
    }

    func testOrphanedModalDismissalWaitsForPresentationAndExistingDismissalAndSkipsOnClosingHost() {
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: true,
                isModalBeingPresented: true,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false
            ),
            .waitForPresentationToFinish(useCoordinator: false, hopMainQueueAfterCoordinator: false)
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: true,
                isModalBeingPresented: true,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: true,
                hostHasTransitionCoordinator: true
            ),
            .waitForPresentationToFinish(useCoordinator: true, hopMainQueueAfterCoordinator: true)
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: true,
                isModalBeingPresented: false,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false
            ),
            .dismissNow
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: true,
                isModalPresentedOnHost: true,
                isModalBeingPresented: false,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false
            ),
            .skip
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: true,
                isModalBeingPresented: false,
                isModalBeingDismissed: true,
                modalHasTransitionCoordinator: true,
                hostHasTransitionCoordinator: false
            ),
            .waitForExistingDismissal(useCoordinator: true, hopMainQueueAfterCoordinator: true)
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: false,
                isModalBeingPresented: true,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: true,
                hostHasTransitionCoordinator: false
            ),
            .skip
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: false,
                isModalBeingPresented: false,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false,
                hasObservedAttachmentOnHost: true
            ),
            .completeAlreadyDismissed
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: true,
                isModalPresentedOnHost: false,
                isModalBeingPresented: false,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false,
                hasObservedAttachmentOnHost: true
            ),
            .skip
        )
    }

    func testJSDialogCompletionSeparatesTrackingCleanupFromUserDismissalResumption() {
        var userEvents: [String] = []
        let userCompletion = LukerJSDialogCompletion<Bool>(
            cancelValue: false,
            handler: { value in
                userEvents.append("handler:\(value)")
            },
            onCleanup: {
                userEvents.append("cleanup")
            },
            onUserDismissed: {
                userEvents.append("resumed")
            }
        )
        userCompletion.complete(true)
        userCompletion.cancel()
        XCTAssertEqual(userEvents, ["cleanup", "handler:true", "resumed"])

        var cancelEvents: [String] = []
        let cancelledCompletion = LukerJSDialogCompletion<String?>(
            cancelValue: nil,
            handler: { value in
                cancelEvents.append("handler:\(value ?? "nil")")
            },
            onCleanup: {
                cancelEvents.append("cleanup")
            },
            onUserDismissed: {
                cancelEvents.append("resumed")
            }
        )
        cancelledCompletion.cancel()
        cancelledCompletion.complete("ignored")
        XCTAssertEqual(cancelEvents, ["cleanup", "handler:nil"])

        var deinitEvents: [String] = []
        do {
            _ = LukerJSDialogCompletion<Bool>(
                cancelValue: false,
                handler: { value in
                    deinitEvents.append("handler:\(value)")
                },
                onCleanup: {
                    deinitEvents.append("cleanup")
                },
                onUserDismissed: {
                    deinitEvents.append("resumed")
                }
            )
        }
        XCTAssertEqual(deinitEvents, ["handler:false", "cleanup"])
    }

    func testActiveHostHttpAuthSessionSurvivesAlertDeallocationDuringPopupDismissal() {
        class TestHost {}
        final class TestPopup: TestHost {}
        final class TestAlert {
            var actions: [() -> Void] = []
        }

        let rootHost = TestHost()
        let popupHost = TestPopup()
        let queue = LukerHttpAuthChallengeQueue<TestHost, TestPopup, TestAlert>()

        var outcomes: [URLSession.AuthChallengeDisposition] = []
        queue.enqueue(LukerHttpAuthChallengeSession(
            key: "example.com:443:main",
            host: "example.com",
            port: 443,
            realm: "main",
            prefill: nil,
            presenter: popupHost,
            popupOwner: nil
        ) { disposition, _ in
            outcomes.append(disposition)
        })

        do {
            guard let (activated, presentationID) = queue.activateNext(on: popupHost) else {
                return XCTFail("Expected queued host HTTP auth challenge to activate on popup")
            }
            let alert = TestAlert()
            alert.actions.append {
                guard activated.presentationID == presentationID else { return }
                _ = activated.resolve(.cancelAuthenticationChallenge)
            }
            activated.presentedAlert = alert
        }
        XCTAssertTrue(outcomes.isEmpty, "Popup alert teardown must not cancel a host-owned auth challenge")

        let plan = queue.preparePopupTeardown(
            forPopup: popupHost,
            isPopupClosing: true,
            preserveHostChallenges: true
        )
        XCTAssertTrue(plan.sessionsToCancel.isEmpty)
        XCTAssertTrue(plan.shouldPresentNext)

        guard let (rehosted, rehostedPresentationID) = queue.activateNext(on: rootHost) else {
            return XCTFail("Expected host HTTP auth challenge to be requeued for root host")
        }
        XCTAssertNil(rehosted.presenter)
        XCTAssertTrue(rehosted.presentedHost === rootHost)
        XCTAssertEqual(rehosted.presentationID, rehostedPresentationID)
        XCTAssertTrue(rehosted.resolve(.useCredential))
        queue.clearActive(id: rehosted.id)
        XCTAssertFalse(queue.hasActiveSession)
        XCTAssertEqual(outcomes, [.useCredential])

        var teardownOutcomes: [URLSession.AuthChallengeDisposition] = []
        do {
            let transientQueue = LukerHttpAuthChallengeQueue<TestHost, TestPopup, TestAlert>()
            transientQueue.enqueue(LukerHttpAuthChallengeSession(
                key: "example.com:443:teardown",
                host: "example.com",
                port: 443,
                realm: "teardown",
                prefill: nil,
                presenter: rootHost,
                popupOwner: nil
            ) { disposition, _ in
                teardownOutcomes.append(disposition)
            })
            _ = transientQueue.activateNext(on: rootHost)
        }
        XCTAssertEqual(teardownOutcomes, [.cancelAuthenticationChallenge])
    }

    func testHostInitiatedPopupDismissalIsolatesTeardownFlagsAndDefersInlineResumption() {
        class TestHost {}
        final class TestPopup: TestHost {
            var onClosed: (() -> Void)?
            func closeSynchronously() {
                onClosed?()
            }
        }
        final class TestAlert {}

        let rootHost = TestHost()
        let popup = TestPopup()
        let coordinator = LukerManagedPopupCoordinator<TestPopup>()
        let authQueue = LukerHttpAuthChallengeQueue<TestHost, TestPopup, TestAlert>()

        var events: [String] = []
        var authOutcomes: [URLSession.AuthChallengeDisposition] = []
        authQueue.enqueue(LukerHttpAuthChallengeSession(
            key: "example.com:443:reset",
            host: "example.com",
            port: 443,
            realm: "reset",
            prefill: nil,
            presenter: popup,
            popupOwner: nil
        ) { disposition, _ in
            authOutcomes.append(disposition)
            events.append("authResolved:\(disposition.rawValue)")
        })
        _ = authQueue.activateNext(on: popup)

        let handlers = LukerPopupTeardownHandlers<TestPopup>(
            closePopup: { target, _ in
                events.append("closePopup")
                target.closeSynchronously()
            },
            handleMainJSDialogs: { _, preserve in
                events.append("jsDialogs:preserve=\(preserve)")
            },
            cancelHttpAuthChallenges: { target, preserve, presentNextImmediately in
                events.append("authTeardown:preserve=\(preserve):presentNext=\(presentNextImmediately)")
                let plan = authQueue.preparePopupTeardown(
                    forPopup: target,
                    isPopupClosing: true,
                    preserveHostChallenges: preserve
                )
                for item in plan.sessionsToCancel {
                    item.resolve(.cancelAuthenticationChallenge)
                }
                if presentNextImmediately, plan.shouldPresentNext {
                    _ = authQueue.activateNext(on: rootHost)
                    events.append("rehostedAuthPresentedOnRoot")
                }
            },
            resumeDeferredDialogsInline: {
                events.append("resumeInline")
            },
            resumeDeferredDialogsDeferred: {
                events.append("resumeDeferred")
            }
        )
        popup.onClosed = {
            coordinator.handlePopupClosed(popup, handlers: handlers)
        }
        coordinator.activePopup = popup

        coordinator.dismissActivePopup(
            animated: false,
            preserveHostDialogs: false,
            preserveHostHttpAuth: false,
            handlers: handlers
        )

        XCTAssertNil(coordinator.activePopup)
        XCTAssertFalse(authQueue.hasActiveSession)
        XCTAssertNil(authQueue.peekNext())
        XCTAssertEqual(authOutcomes, [.cancelAuthenticationChallenge])
        XCTAssertEqual(
            events,
            [
                "closePopup",
                "resumeDeferred",
                "jsDialogs:preserve=false",
                "authTeardown:preserve=false:presentNext=false",
                "authResolved:\(URLSession.AuthChallengeDisposition.cancelAuthenticationChallenge.rawValue)",
            ]
        )

        events.removeAll()
        let selfClosingPopup = TestPopup()
        selfClosingPopup.onClosed = {
            coordinator.handlePopupClosed(selfClosingPopup, handlers: handlers)
        }
        coordinator.activePopup = selfClosingPopup
        selfClosingPopup.closeSynchronously()

        XCTAssertNil(coordinator.activePopup)
        XCTAssertEqual(
            events,
            [
                "jsDialogs:preserve=true",
                "authTeardown:preserve=true:presentNext=true",
                "resumeInline",
            ]
        )

        events.removeAll()
        let asyncPopup = TestPopup()
        var asyncHandlers = handlers
        asyncHandlers.closePopup = { _, _ in
            events.append("closePopupDeferred")
        }
        coordinator.activePopup = asyncPopup
        coordinator.dismissActivePopup(
            animated: false,
            preserveHostDialogs: false,
            preserveHostHttpAuth: true,
            handlers: asyncHandlers
        )
        coordinator.handlePopupClosed(asyncPopup, handlers: asyncHandlers)
        XCTAssertEqual(
            events,
            [
                "closePopupDeferred",
                "jsDialogs:preserve=false",
                "authTeardown:preserve=true:presentNext=false",
                "resumeDeferred",
            ]
        )
    }
}

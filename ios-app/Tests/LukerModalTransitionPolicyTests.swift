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

    func testClosingPopupIsRejectedAsPresentationOrReuseHostBeforeDismissalStarts() {
        XCTAssertTrue(LukerModalTransitionPolicy.isPopupUsableHost(isBeingDismissed: false, isClosing: false))
        XCTAssertFalse(LukerModalTransitionPolicy.isPopupUsableHost(isBeingDismissed: true, isClosing: false))
        XCTAssertFalse(LukerModalTransitionPolicy.isPopupUsableHost(isBeingDismissed: false, isClosing: true))

        // A popup that called closePopup() must abort popup-owned modal presentation
        // even if its view still has a window and dismissal has not started yet.
        let closingPopup = readyHostSnapshot()
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: closingPopup,
                root: readyHostSnapshot(),
                isPendingManagedPopup: false,
                isTargetClosing: true,
                remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals
            ),
            .abort
        )
    }

    func testRootWaitsForClosingPopupThatHasNotYetEnteredIsBeingDismissed() {
        // Popup 1 called window.close() while still finishing its presentation animation:
        // root.presentedViewController is Popup 1 (`presentedModalIsClosingPopup == true`),
        // `presentedModalIsBeingDismissed` is still false, and coordinator is active.
        var root = readyHostSnapshot()
        root.hasPresentedModal = true
        root.presentedModalIsBeingDismissed = false
        root.presentedModalHasCoordinator = true
        root.presentedModalIsClosingPopup = true

        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: root,
                root: root,
                isPendingManagedPopup: false,
                isTargetClosing: false,
                remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals
            ),
            .waitForPresentedDismissal(useCoordinator: true, hopMainQueueAfterCoordinator: true)
        )

        // Next step: Popup 1 enters actual UIKit dismissal (`isBeingDismissed == true`).
        root.presentedModalIsBeingDismissed = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: root,
                root: root,
                isPendingManagedPopup: false,
                isTargetClosing: false,
                remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals - 1
            ),
            .waitForPresentedDismissal(useCoordinator: true, hopMainQueueAfterCoordinator: false)
        )
    }

    func testFourStepTransitionChainReachesPresentationWithoutPrematureAbort() {
        // Step 1 (4 -> 3): Root is finishing presentation of closing Popup 1 while Popup 2 is pending.
        var rootStep1 = readyHostSnapshot()
        rootStep1.hasPresentedModal = true
        rootStep1.presentedModalIsClosingPopup = true
        rootStep1.presentedModalIsBeingDismissed = false
        rootStep1.presentedModalHasCoordinator = true

        var pendingPopup = readyHostSnapshot()
        pendingPopup.hasWindow = false
        pendingPopup.isAttachedToPresenter = false

        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: pendingPopup,
                root: rootStep1,
                isPendingManagedPopup: true,
                isTargetClosing: false,
                remainingDeferrals: 4
            ),
            .waitForRootPopupAttachment(usePresentedCoordinator: true, useRootCoordinator: false)
        )

        // Step 2 (3 -> 2): Popup 1 is now dismissing on root; Popup 2 is still awaiting attachment.
        var rootStep2 = rootStep1
        rootStep2.presentedModalIsBeingDismissed = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: pendingPopup,
                root: rootStep2,
                isPendingManagedPopup: true,
                isTargetClosing: false,
                remainingDeferrals: 3
            ),
            .waitForRootPopupAttachment(usePresentedCoordinator: true, useRootCoordinator: false)
        )

        // Step 3 (2 -> 1): Popup 2 is now attached and animating onto screen (`isBeingPresented == true`).
        var presentingPopup = readyHostSnapshot()
        presentingPopup.isBeingPresented = true
        presentingPopup.hasTransitionCoordinator = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: presentingPopup,
                root: readyHostSnapshot(),
                isPendingManagedPopup: false,
                isTargetClosing: false,
                remainingDeferrals: 2
            ),
            .waitForHostTransition(useCoordinator: true)
        )

        // Step 4 (1 -> 0): Device rotation / Split View resize coordinator runs before settling.
        var rotatingPopup = readyHostSnapshot()
        rotatingPopup.hasTransitionCoordinator = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: rotatingPopup,
                root: readyHostSnapshot(),
                isPendingManagedPopup: false,
                isTargetClosing: false,
                remainingDeferrals: 1
            ),
            .waitForHostTransition(useCoordinator: true)
        )

        // Settled (0 remaining): Target host can now present immediately, whereas an unsettled
        // coordinator-less pending host aborts instead of spinning main-queue retries forever.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: readyHostSnapshot(),
                root: readyHostSnapshot(),
                isPendingManagedPopup: false,
                isTargetClosing: false,
                remainingDeferrals: 0
            ),
            .presentNow
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: pendingPopup,
                root: readyHostSnapshot(),
                isPendingManagedPopup: true,
                isTargetClosing: false,
                remainingDeferrals: 1
            ),
            .waitForRootPopupAttachment(usePresentedCoordinator: false, useRootCoordinator: false)
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: pendingPopup,
                root: readyHostSnapshot(),
                isPendingManagedPopup: true,
                isTargetClosing: false,
                remainingDeferrals: 0
            ),
            .abort
        )
    }

    func testActiveUnrelatedModalOnRootAbortsPendingPopupAttachmentInsteadOfUsingStaleCoordinator() {
        var rootWithActiveModal = readyHostSnapshot()
        rootWithActiveModal.hasPresentedModal = true
        rootWithActiveModal.presentedModalIsBeingDismissed = false
        rootWithActiveModal.presentedModalIsClosingPopup = false
        rootWithActiveModal.presentedModalHasCoordinator = true

        var pendingPopup = readyHostSnapshot()
        pendingPopup.hasWindow = false
        pendingPopup.isAttachedToPresenter = false

        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: pendingPopup,
                root: rootWithActiveModal,
                isPendingManagedPopup: true,
                isTargetClosing: false,
                remainingDeferrals: 2
            ),
            .abort
        )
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

    func testMainFrameProvisionalDownloadKeepsActivePopupUntilDocumentCommitsOrLeavesReadyState() {
        XCTAssertFalse(LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didStartProvisional))
        XCTAssertFalse(LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didBecomeDownload))
        XCTAssertTrue(LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didCommitDocument))
        XCTAssertTrue(LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .enteredNonReadyBootState))
    }

    func testPendingDismissalChildModalDefersPresentationInsteadOfAborting() {
        var hostWithPendingDismissalAlert = readyHostSnapshot()
        hostWithPendingDismissalAlert.hasPresentedModal = true
        hostWithPendingDismissalAlert.presentedModalIsBeingDismissed = false
        hostWithPendingDismissalAlert.presentedModalIsClosingPopup = false
        hostWithPendingDismissalAlert.presentedModalIsPendingDismissal = true
        hostWithPendingDismissalAlert.presentedModalHasCoordinator = true

        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: hostWithPendingDismissalAlert,
                root: hostWithPendingDismissalAlert,
                isPendingManagedPopup: false,
                isTargetClosing: false,
                remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals
            ),
            .waitForPresentedDismissal(useCoordinator: true, hopMainQueueAfterCoordinator: true)
        )

        var pendingPopup = readyHostSnapshot()
        pendingPopup.hasWindow = false
        pendingPopup.isAttachedToPresenter = false
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideModalPresentationStep(
                target: pendingPopup,
                root: hostWithPendingDismissalAlert,
                isPendingManagedPopup: true,
                isTargetClosing: false,
                remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals
            ),
            .waitForRootPopupAttachment(usePresentedCoordinator: true, useRootCoordinator: false)
        )
    }

    func testDeferredDialogResumeWaitsForDismissingPopupBeforeResumingOnSettledRoot() {
        // During viewDidDisappear / coordinator teardown, UIKit can still report the
        // dismissing popup as root.presentedViewController; deferred dialogs must wait
        // for detachment rather than dropping the resume trigger.
        var rootDuringPopupDismissal = readyHostSnapshot()
        rootDuringPopupDismissal.hasPresentedModal = true
        rootDuringPopupDismissal.presentedModalIsBeingDismissed = true
        rootDuringPopupDismissal.presentedModalIsClosingPopup = true
        rootDuringPopupDismissal.presentedModalHasCoordinator = true

        XCTAssertEqual(
            LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
                hasActiveManagedPopup: false,
                root: rootDuringPopupDismissal
            ),
            .waitForPresentedDismissal(useCoordinator: true, hopMainQueueAfterCoordinator: true)
        )

        // Once root detaches the dismissed popup, deferred dialogs resume immediately.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
                hasActiveManagedPopup: false,
                root: readyHostSnapshot()
            ),
            .resumeNow
        )

        // If a replacement popup or a newly rehosted active alert owns presentation,
        // deferred dialogs stay parked until that modal closes.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
                hasActiveManagedPopup: true,
                root: readyHostSnapshot()
            ),
            .skip
        )

        var rootWithActiveRehostedAlert = readyHostSnapshot()
        rootWithActiveRehostedAlert.hasPresentedModal = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
                hasActiveManagedPopup: false,
                root: rootWithActiveRehostedAlert
            ),
            .skip
        )

        // If the root host is rotating / resizing or detached from a window when popup teardown
        // finishes, deferred dialogs wait for the host transition or skip instead of presenting
        // mid-transition.
        var rotatingRoot = readyHostSnapshot()
        rotatingRoot.hasTransitionCoordinator = true
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
                hasActiveManagedPopup: false,
                root: rotatingRoot
            ),
            .waitForHostTransition(useCoordinator: true)
        )

        var unwindowedRoot = readyHostSnapshot()
        unwindowedRoot.hasWindow = false
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
                hasActiveManagedPopup: false,
                root: unwindowedRoot
            ),
            .skip
        )

        XCTAssertEqual(
            LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
                hasActiveManagedPopup: false,
                root: rotatingRoot,
                remainingDeferrals: 0
            ),
            .skip
        )
    }

    func testReusingManagedPopupPreservesHostModalsAndReusesPendingAttachmentPopup() {
        // Both already-presented and pending-attachment usable popups are reused in place,
        // while closing or dismissing popups are never reused.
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

        // Replacing a popup's WKWebView dismisses popup-owned alerts (popup JS / nav failure)
        // but keeps host-owned alerts and share sheets presented on the reused popup.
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

        // Replacing a popup's WKWebView cancels popup-owned HTTP auth challenges while keeping
        // main-WebView or WKDownload HTTP auth dialogs active in place on the reused popup.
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

        // Main-WebView JS dialogs stay on the reused popup during WKWebView replacement,
        // rehost onto the next active host when the popup closes normally, and cancel on reset.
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

    func testOrphanedModalDismissalWaitsForPresentationAndExistingDismissalAndAbortsOnClosingHost() {
        // Coordinator-less presentation start hops main queue first, then attaches to coordinator
        // once presentation animation starts, and dismisses only after transitions clear.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: true,
                isModalBeingPresented: true,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false,
                remainingDeferrals: 4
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
                hostHasTransitionCoordinator: true,
                remainingDeferrals: 3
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
                hostHasTransitionCoordinator: false,
                remainingDeferrals: 2
            ),
            .dismissNow
        )

        // If the host popup starts closing while waiting for the child alert's presentation
        // to finish, child dismissal aborts so parent dismissal tears down the stack cleanly.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: true,
                isModalPresentedOnHost: true,
                isModalBeingPresented: false,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false,
                remainingDeferrals: 2
            ),
            .abort
        )

        // An alert already dismissing when programmatic cancellation fires awaits completion
        // instead of dropping post-dismissal dialog resumption or double-dismissing.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: true,
                isModalBeingPresented: false,
                isModalBeingDismissed: true,
                modalHasTransitionCoordinator: true,
                hostHasTransitionCoordinator: false,
                remainingDeferrals: 4
            ),
            .waitForExistingDismissal(useCoordinator: true, hopMainQueueAfterCoordinator: true)
        )

        // Exhausting deferrals while still mid-presentation aborts cleanly instead of calling
        // UIKit dismiss during an active presentation transition.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: true,
                isModalBeingPresented: true,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false,
                remainingDeferrals: 0
            ),
            .abort
        )
        // A modal not attached as host.presentedViewController on initial check aborts even if mid-presentation elsewhere.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: false,
                isModalBeingPresented: true,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: true,
                hostHasTransitionCoordinator: false,
                remainingDeferrals: 4
            ),
            .abort
        )

        // Once attachment on the host was observed, a modal that finishes dismissing and
        // detaches (or deallocates under ARC) during the transition hop must still complete
        // post-dismissal resumption unless the host itself is closing or dismissing.
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: false,
                isHostClosing: false,
                isModalPresentedOnHost: false,
                isModalBeingPresented: false,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false,
                remainingDeferrals: 3,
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
                remainingDeferrals: 3,
                hasObservedAttachmentOnHost: true
            ),
            .abort
        )
        XCTAssertEqual(
            LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
                isHostBeingDismissed: true,
                isHostClosing: false,
                isModalPresentedOnHost: false,
                isModalBeingPresented: false,
                isModalBeingDismissed: false,
                modalHasTransitionCoordinator: false,
                hostHasTransitionCoordinator: false,
                remainingDeferrals: 3,
                hasObservedAttachmentOnHost: true
            ),
            .abort
        )
    }

    func testJSDialogCompletionSeparatesTrackingCleanupFromUserDismissalResumption() {
        // User action completion cleans up tracking, resolves WebKit's handler first, and then
        // resumes deferred modals once.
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

        // Programmatic cancellation (teardown or .abort suppression) cleans up tracking and
        // resolves WebKit's handler with cancelValue, without firing post-dismissal resumption.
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

        // Deallocation fallback resolves WebKit's handler and cleans up tracking without
        // firing post-dismissal resumption.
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

        // Present the host-owned challenge on the active popup; only the alert's action
        // closures hold external references to the session while presented.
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
        // `alert` has now deallocated, mirroring UIKit tearing down the popup's presented
        // UIAlertController during animated popup dismissal before `onClosed` runs.
        XCTAssertTrue(outcomes.isEmpty, "Popup alert teardown must not cancel a host-owned auth challenge")

        let plan = queue.preparePopupTeardown(
            forPopup: popupHost,
            isPopupClosing: true,
            preserveHostChallenges: true
        )
        XCTAssertTrue(plan.sessionsToCancel.isEmpty)
        XCTAssertTrue(plan.shouldPresentNext)

        // Re-activate on the root host and submit credentials cleanly.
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

        // Dropping an unresolved queue on controller teardown still cancels WebKit's handler.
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

        // Full reset dismissal (preserveHostDialogs: false, preserveHostHttpAuth: false)
        // when popup.closePopup completes synchronously must cancel the popup-hosted
        // challenge directly without requeuing/re-presenting via onClosed, and must defer
        // root dialog resumption so caller recovery alerts are not preempted inline.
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

        // Popup-initiated self-close still performs default preserve-and-resume handoff inline.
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

        // Deferred UIKit dismissal completion after host-initiated teardown must also skip
        // duplicate preserve=true handoffs and only trigger deferred root resumption.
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

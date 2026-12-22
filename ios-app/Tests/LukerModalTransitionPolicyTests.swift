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

        // Settled (0 remaining): Target host can now present immediately.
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
}

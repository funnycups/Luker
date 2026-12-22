// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
#if canImport(UIKit)
import UIKit
#endif

struct LukerModalHostSnapshot: Equatable {
    var hasWindow: Bool
    var isBeingPresented: Bool
    var isBeingDismissed: Bool
    var hasTransitionCoordinator: Bool
    var hasPresentedModal: Bool
    var presentedModalIsBeingDismissed: Bool
    var presentedModalHasCoordinator: Bool
    var presentedModalIsClosingPopup: Bool
    var isAttachedToPresenter: Bool

    var canPresentImmediately: Bool {
        hasWindow
            && !isBeingPresented
            && !isBeingDismissed
            && !hasTransitionCoordinator
            && !hasPresentedModal
            && isAttachedToPresenter
    }
}

enum LukerModalTransitionStep: Equatable {
    case presentNow
    case waitForPresentedDismissal(useCoordinator: Bool, hopMainQueueAfterCoordinator: Bool)
    case waitForHostTransition(useCoordinator: Bool)
    case waitForRootPopupAttachment(usePresentedCoordinator: Bool, useRootCoordinator: Bool)
    case abort
}

enum LukerPopupCloseAuthDisposition: Equatable {
    case keepActive
    case cancelChallenge
    case requeueOnNextHost
}

enum LukerMainFrameNavigationPopupEvent: Equatable {
    case didStartProvisional
    case didBecomeDownload
    case didCommitDocument
    case enteredNonReadyBootState
}

enum LukerModalTransitionPolicy {
    /// Bounds retries to the 4 discrete UIKit transition steps in the worst-case
    /// modal handoff chain: a closing popup finishes its in-flight presentation,
    /// dismisses from the root controller, a replacement popup presents, and the
    /// target alert or share sheet presents on the settled host.
    static let maxTransitionDeferrals = 4

    static func isPopupUsableHost(isBeingDismissed: Bool, isClosing: Bool) -> Bool {
        !isBeingDismissed && !isClosing
    }

    static func activeAuthDispositionOnPopupTeardown(
        belongsToPopup: Bool,
        isOwnedByClosingPopup: Bool,
        isHostedOnClosingPopup: Bool
    ) -> LukerPopupCloseAuthDisposition {
        if belongsToPopup && isOwnedByClosingPopup {
            return .cancelChallenge
        }
        if !belongsToPopup && isHostedOnClosingPopup {
            return .requeueOnNextHost
        }
        return .keepActive
    }

    static func shouldDismissPopup(onMainFrameEvent event: LukerMainFrameNavigationPopupEvent) -> Bool {
        switch event {
        case .didStartProvisional, .didBecomeDownload:
            return false
        case .didCommitDocument, .enteredNonReadyBootState:
            return true
        }
    }

    static func decideModalPresentationStep(
        target: LukerModalHostSnapshot,
        root: LukerModalHostSnapshot,
        isPendingManagedPopup: Bool,
        isTargetClosing: Bool,
        remainingDeferrals: Int
    ) -> LukerModalTransitionStep {
        if isTargetClosing || target.isBeingDismissed {
            return .abort
        }
        if target.canPresentImmediately {
            return .presentNow
        }
        guard remainingDeferrals > 0 else {
            return .abort
        }
        if target.hasPresentedModal {
            if target.presentedModalIsBeingDismissed || target.presentedModalIsClosingPopup {
                return .waitForPresentedDismissal(
                    useCoordinator: target.presentedModalHasCoordinator,
                    hopMainQueueAfterCoordinator: !target.presentedModalIsBeingDismissed
                )
            }
            return .abort
        }
        if target.isBeingPresented || target.hasTransitionCoordinator {
            return .waitForHostTransition(useCoordinator: target.hasTransitionCoordinator)
        }
        if !target.isAttachedToPresenter && isPendingManagedPopup {
            if root.hasPresentedModal && !root.presentedModalIsBeingDismissed && !root.presentedModalIsClosingPopup {
                return .abort
            }
            let usePresented = root.hasPresentedModal
                && (root.presentedModalIsBeingDismissed || root.presentedModalIsClosingPopup)
                && root.presentedModalHasCoordinator
            let useRoot = !usePresented && root.hasTransitionCoordinator
            return .waitForRootPopupAttachment(
                usePresentedCoordinator: usePresented,
                useRootCoordinator: useRoot
            )
        }
        return .abort
    }
}

#if canImport(UIKit)
extension UIViewController {
    func lukerModalHostSnapshot(
        isRootHost: Bool,
        isClosingPopup: (UIViewController) -> Bool
    ) -> LukerModalHostSnapshot {
        let presented = presentedViewController
        return LukerModalHostSnapshot(
            hasWindow: viewIfLoaded?.window != nil,
            isBeingPresented: isBeingPresented,
            isBeingDismissed: isBeingDismissed,
            hasTransitionCoordinator: transitionCoordinator != nil,
            hasPresentedModal: presented != nil,
            presentedModalIsBeingDismissed: presented?.isBeingDismissed ?? false,
            presentedModalHasCoordinator: presented?.transitionCoordinator != nil,
            presentedModalIsClosingPopup: presented.map(isClosingPopup) ?? false,
            isAttachedToPresenter: isRootHost || presentingViewController != nil
        )
    }

    static func lukerRunAfterTransition(
        on coordinator: UIViewControllerTransitionCoordinator?,
        hopMainQueueAfterCoordinator: Bool = false,
        _ action: @escaping () -> Void
    ) {
        if let coordinator {
            let queued = coordinator.animate(alongsideTransition: nil) { _ in
                if hopMainQueueAfterCoordinator {
                    DispatchQueue.main.async(execute: action)
                } else {
                    action()
                }
            }
            if queued {
                return
            }
        }
        DispatchQueue.main.async(execute: action)
    }
}
#endif

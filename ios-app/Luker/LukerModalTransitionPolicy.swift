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
    var presentedModalIsPendingDismissal: Bool = false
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

enum LukerDeferredDialogResumeStep: Equatable {
    case resumeNow
    case waitForPresentedDismissal(useCoordinator: Bool, hopMainQueueAfterCoordinator: Bool)
    case waitForHostTransition(useCoordinator: Bool)
    case skip
}

enum LukerPopupCloseAuthDisposition: Equatable {
    case keepActive
    case cancelChallenge
    case requeueOnNextHost
}

enum LukerPopupJSDialogDisposition: Equatable {
    case keepOnPopup
    case rehostOnActiveHost
    case cancelDialog
}

enum LukerOrphanedModalDismissalStep: Equatable {
    case dismissNow
    case waitForPresentationToFinish(useCoordinator: Bool, hopMainQueueAfterCoordinator: Bool)
    case waitForExistingDismissal(useCoordinator: Bool, hopMainQueueAfterCoordinator: Bool)
    case abort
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

    static func canReuseManagedPopupHost(
        isCurrentManagedPopup: Bool,
        isPresentedOnRoot: Bool,
        isPendingAttachment: Bool,
        isBeingDismissed: Bool,
        isClosing: Bool
    ) -> Bool {
        isCurrentManagedPopup
            && (isPresentedOnRoot || isPendingAttachment)
            && isPopupUsableHost(isBeingDismissed: isBeingDismissed, isClosing: isClosing)
    }

    static func shouldDismissPresentedModalOnPopupWebViewReplacement(
        isPopupOwnedModal: Bool
    ) -> Bool {
        isPopupOwnedModal
    }

    static func decideOrphanedModalDismissalStep(
        isHostBeingDismissed: Bool,
        isHostClosing: Bool,
        isModalPresentedOnHost: Bool,
        isModalBeingPresented: Bool,
        isModalBeingDismissed: Bool,
        modalHasTransitionCoordinator: Bool,
        hostHasTransitionCoordinator: Bool,
        remainingDeferrals: Int
    ) -> LukerOrphanedModalDismissalStep {
        if isHostBeingDismissed || isHostClosing || !isModalPresentedOnHost {
            return .abort
        }
        let hasCoordinator = modalHasTransitionCoordinator || hostHasTransitionCoordinator
        if isModalBeingDismissed {
            guard remainingDeferrals > 0 else {
                return .abort
            }
            return .waitForExistingDismissal(
                useCoordinator: hasCoordinator,
                hopMainQueueAfterCoordinator: hasCoordinator
            )
        }
        if isModalBeingPresented || hasCoordinator {
            guard remainingDeferrals > 0 else {
                return .abort
            }
            return .waitForPresentationToFinish(
                useCoordinator: hasCoordinator,
                hopMainQueueAfterCoordinator: hasCoordinator
            )
        }
        return .dismissNow
    }

    static func mainJSDialogDisposition(
        isHostedOnPopup: Bool,
        isPopupClosing: Bool,
        preserveHostDialogs: Bool
    ) -> LukerPopupJSDialogDisposition {
        guard isHostedOnPopup, isPopupClosing else {
            return .keepOnPopup
        }
        return preserveHostDialogs ? .rehostOnActiveHost : .cancelDialog
    }

    static func activeAuthDispositionOnPopupTeardown(
        belongsToPopup: Bool,
        isOwnedByClosingPopup: Bool,
        isHostedOnClosingPopup: Bool,
        isPopupClosing: Bool = true
    ) -> LukerPopupCloseAuthDisposition {
        if belongsToPopup && isOwnedByClosingPopup {
            return .cancelChallenge
        }
        if isPopupClosing && !belongsToPopup && isHostedOnClosingPopup {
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

    static func decideDeferredDialogResumeStep(
        hasActiveManagedPopup: Bool,
        root: LukerModalHostSnapshot,
        remainingDeferrals: Int = maxTransitionDeferrals
    ) -> LukerDeferredDialogResumeStep {
        guard !hasActiveManagedPopup,
              root.hasWindow,
              !root.isBeingDismissed,
              root.isAttachedToPresenter else {
            return .skip
        }
        if root.canPresentImmediately {
            return .resumeNow
        }
        guard remainingDeferrals > 0 else {
            return .skip
        }
        if root.hasPresentedModal {
            if root.presentedModalIsBeingDismissed
                || root.presentedModalIsClosingPopup
                || root.presentedModalIsPendingDismissal {
                return .waitForPresentedDismissal(
                    useCoordinator: root.presentedModalHasCoordinator,
                    hopMainQueueAfterCoordinator: true
                )
            }
            return .skip
        }
        if root.isBeingPresented || root.hasTransitionCoordinator {
            return .waitForHostTransition(useCoordinator: root.hasTransitionCoordinator)
        }
        return .skip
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
            if target.presentedModalIsBeingDismissed
                || target.presentedModalIsClosingPopup
                || target.presentedModalIsPendingDismissal {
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
            let rootModalIsClosing = root.presentedModalIsBeingDismissed
                || root.presentedModalIsClosingPopup
                || root.presentedModalIsPendingDismissal
            if root.hasPresentedModal && !rootModalIsClosing {
                return .abort
            }
            let usePresented = root.hasPresentedModal
                && rootModalIsClosing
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
    private static let modalsPendingDismissal = NSHashTable<UIViewController>.weakObjects()

    static func isLukerModalPendingDismissal(_ controller: UIViewController) -> Bool {
        modalsPendingDismissal.contains(controller)
    }

    var lukerActiveModalTransitionCoordinator: UIViewControllerTransitionCoordinator? {
        transitionCoordinator ?? presentedViewController?.transitionCoordinator
    }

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
            presentedModalHasCoordinator: presented?.lukerActiveModalTransitionCoordinator != nil,
            presentedModalIsClosingPopup: presented.map(isClosingPopup) ?? false,
            presentedModalIsPendingDismissal: presented.map(Self.isLukerModalPendingDismissal) ?? false,
            isAttachedToPresenter: isRootHost || presentingViewController != nil
        )
    }

    static func lukerDismissModalWhenReady(
        _ modal: UIViewController?,
        on host: UIViewController?,
        isHostClosing: @escaping () -> Bool = { false },
        remainingDeferrals: Int = LukerModalTransitionPolicy.maxTransitionDeferrals,
        onDismissed: (() -> Void)? = nil
    ) {
        guard let modal, let host else {
            if let modal {
                modalsPendingDismissal.remove(modal)
            }
            return
        }
        let step = LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
            isHostBeingDismissed: host.isBeingDismissed,
            isHostClosing: isHostClosing(),
            isModalPresentedOnHost: host.presentedViewController === modal,
            isModalBeingPresented: modal.isBeingPresented,
            isModalBeingDismissed: modal.isBeingDismissed,
            modalHasTransitionCoordinator: modal.transitionCoordinator != nil,
            hostHasTransitionCoordinator: host.transitionCoordinator != nil,
            remainingDeferrals: remainingDeferrals
        )
        switch step {
        case .dismissNow:
            modalsPendingDismissal.add(modal)
            modal.dismiss(animated: false) { [weak host, weak modal] in
                if let modal {
                    modalsPendingDismissal.remove(modal)
                }
                guard let host, !host.isBeingDismissed, !isHostClosing() else { return }
                onDismissed?()
            }
        case .waitForPresentationToFinish(let useCoordinator, let hopMainQueue):
            modalsPendingDismissal.add(modal)
            let coordinator = useCoordinator
                ? (modal.transitionCoordinator ?? host.transitionCoordinator)
                : nil
            lukerRunAfterTransition(
                on: coordinator,
                hopMainQueueAfterCoordinator: hopMainQueue
            ) { [weak host, weak modal] in
                lukerDismissModalWhenReady(
                    modal,
                    on: host,
                    isHostClosing: isHostClosing,
                    remainingDeferrals: remainingDeferrals - 1,
                    onDismissed: onDismissed
                )
            }
        case .waitForExistingDismissal(let useCoordinator, let hopMainQueue):
            modalsPendingDismissal.add(modal)
            let coordinator = useCoordinator
                ? (modal.transitionCoordinator ?? host.transitionCoordinator)
                : nil
            lukerRunAfterTransition(
                on: coordinator,
                hopMainQueueAfterCoordinator: hopMainQueue
            ) { [weak host, weak modal] in
                guard let host, let modal else {
                    if let modal {
                        modalsPendingDismissal.remove(modal)
                    }
                    return
                }
                if host.presentedViewController === modal {
                    lukerDismissModalWhenReady(
                        modal,
                        on: host,
                        isHostClosing: isHostClosing,
                        remainingDeferrals: remainingDeferrals - 1,
                        onDismissed: onDismissed
                    )
                    return
                }
                modalsPendingDismissal.remove(modal)
                guard !host.isBeingDismissed, !isHostClosing() else { return }
                onDismissed?()
            }
        case .abort:
            modalsPendingDismissal.remove(modal)
        }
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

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
    case completeAlreadyDismissed
    case abort
}

enum LukerMainFrameNavigationPopupEvent: Equatable {
    case didStartProvisional
    case didBecomeDownload
    case didCommitDocument
    case enteredNonReadyBootState
}

final class LukerJSDialogCompletion<Value> {
    private var handler: ((Value) -> Void)?
    private let cancelValue: Value
    private var onCleanup: (() -> Void)?
    private var onUserDismissed: (() -> Void)?

    var isCompleted: Bool {
        handler == nil
    }

    init(
        cancelValue: Value,
        handler: @escaping (Value) -> Void,
        onCleanup: @escaping () -> Void = {},
        onUserDismissed: @escaping () -> Void = {}
    ) {
        self.cancelValue = cancelValue
        self.handler = handler
        self.onCleanup = onCleanup
        self.onUserDismissed = onUserDismissed
    }

    func complete(_ value: Value) {
        guard let handler = self.handler else { return }
        self.handler = nil
        let cleanup = self.onCleanup
        let notifyDismissed = self.onUserDismissed
        self.onCleanup = nil
        self.onUserDismissed = nil
        cleanup?()
        handler(value)
        notifyDismissed?()
    }

    func cancel() {
        guard let handler = self.handler else { return }
        self.handler = nil
        let cleanup = self.onCleanup
        self.onCleanup = nil
        self.onUserDismissed = nil
        cleanup?()
        handler(cancelValue)
    }

    deinit {
        guard let handler = self.handler else { return }
        self.handler = nil
        let cleanup = self.onCleanup
        self.onCleanup = nil
        self.onUserDismissed = nil
        handler(cancelValue)
        if let cleanup {
            if Thread.isMainThread {
                cleanup()
            } else {
                DispatchQueue.main.async(execute: cleanup)
            }
        }
    }
}

final class LukerHttpAuthChallengeSession<Host: AnyObject, Popup: AnyObject, Alert: AnyObject> {
    let id = UUID()
    let key: String
    let host: String
    let port: Int
    let realm: String
    let prefill: LukerHttpAuthCredentials?
    let belongsToPopup: Bool
    weak var presenter: Host?
    weak var popupOwner: Popup?
    weak var presentedHost: Host?
    weak var presentedAlert: Alert?
    var presentationID: UUID?
    private var completionHandler: ((URLSession.AuthChallengeDisposition, URLCredential?) -> Void)?

    var isResolved: Bool {
        completionHandler == nil
    }

    init(
        key: String,
        host: String,
        port: Int,
        realm: String,
        prefill: LukerHttpAuthCredentials?,
        presenter: Host?,
        popupOwner: Popup?,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        self.key = key
        self.host = host
        self.port = port
        self.realm = realm
        self.prefill = prefill
        self.belongsToPopup = (popupOwner != nil)
        self.presenter = presenter
        self.popupOwner = popupOwner
        self.completionHandler = completionHandler
    }

    func clearPresentation() {
        presentationID = nil
        presentedAlert = nil
        presentedHost = nil
    }

    @discardableResult
    func resolve(
        _ disposition: URLSession.AuthChallengeDisposition,
        credential: URLCredential? = nil
    ) -> Bool {
        guard let handler = completionHandler else { return false }
        completionHandler = nil
        clearPresentation()
        handler(disposition, credential)
        return true
    }

    deinit {
        guard let handler = completionHandler else { return }
        completionHandler = nil
        handler(.cancelAuthenticationChallenge, nil)
    }
}

struct LukerHttpAuthPopupTeardownPlan<Host: AnyObject, Popup: AnyObject, Alert: AnyObject> {
    var orphanedAlert: Alert?
    var orphanedHost: Host?
    var shouldDismissOrphanedAlert: Bool
    var sessionsToCancel: [LukerHttpAuthChallengeSession<Host, Popup, Alert>]
    var shouldPresentNext: Bool
}

struct LukerHttpAuthDrainPlan<Host: AnyObject, Popup: AnyObject, Alert: AnyObject> {
    var orphanedAlert: Alert?
    var orphanedHost: Host?
    var sessionsToCancel: [LukerHttpAuthChallengeSession<Host, Popup, Alert>]
}

final class LukerHttpAuthChallengeQueue<Host: AnyObject, Popup: AnyObject, Alert: AnyObject> {
    typealias Session = LukerHttpAuthChallengeSession<Host, Popup, Alert>

    private var pending: [Session] = []
    private var activeSession: Session?

    var hasActiveSession: Bool {
        if let active = activeSession, !active.isResolved {
            return true
        }
        activeSession = nil
        return false
    }

    func enqueue(_ session: Session) {
        pending.append(session)
    }

    func pruneStalePopupChallenges(isUsablePopup: (Popup) -> Bool) {
        var validPending: [Session] = []
        var stalePopupChallenges: [Session] = []
        for item in pending where !item.isResolved {
            if item.belongsToPopup {
                guard let owner = item.popupOwner, isUsablePopup(owner) else {
                    stalePopupChallenges.append(item)
                    continue
                }
            }
            validPending.append(item)
        }
        pending = validPending
        for stale in stalePopupChallenges {
            stale.resolve(.cancelAuthenticationChallenge)
        }
    }

    func peekNext() -> Session? {
        pending.first(where: { !$0.isResolved })
    }

    func activateNext(on host: Host) -> (session: Session, presentationID: UUID)? {
        guard !hasActiveSession else { return nil }
        while let first = pending.first, first.isResolved {
            pending.removeFirst()
        }
        guard !pending.isEmpty else { return nil }
        let next = pending.removeFirst()
        let presentationID = UUID()
        next.presentationID = presentationID
        next.presentedHost = host
        activeSession = next
        return (next, presentationID)
    }

    func clearActive(id: UUID) {
        guard activeSession?.id == id else { return }
        activeSession = nil
    }

    func resolveQueued(key: String, credential: URLCredential) {
        var remaining: [Session] = []
        var matching: [Session] = []
        for item in pending where !item.isResolved {
            if item.key == key {
                matching.append(item)
            } else {
                remaining.append(item)
            }
        }
        pending = remaining
        for item in matching {
            item.resolve(.useCredential, credential: credential)
        }
    }

    func cancelQueued(key: String) {
        var remaining: [Session] = []
        var matching: [Session] = []
        for item in pending where !item.isResolved {
            if item.key == key {
                matching.append(item)
            } else {
                remaining.append(item)
            }
        }
        pending = remaining
        for item in matching {
            item.resolve(.cancelAuthenticationChallenge)
        }
    }

    func preparePopupTeardown(
        forPopup popup: Popup,
        isPopupClosing: Bool = true,
        preserveHostChallenges: Bool = true
    ) -> LukerHttpAuthPopupTeardownPlan<Host, Popup, Alert> {
        var needsNextDialogPresentation = false
        var orphanedAlert: Alert?
        var orphanedHost: Host?
        var shouldDismissOrphanedAlert = false
        var sessionsToCancel: [Session] = []

        if let active = activeSession, !active.isResolved {
            let disposition = LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: active.belongsToPopup,
                isOwnedByClosingPopup: active.popupOwner.map { $0 as AnyObject === popup as AnyObject } ?? false,
                isHostedOnClosingPopup: active.presentedHost.map { $0 as AnyObject === popup as AnyObject } ?? false,
                isPopupClosing: isPopupClosing,
                preserveHostChallenges: preserveHostChallenges
            )
            switch disposition {
            case .keepActive:
                break
            case .cancelChallenge:
                orphanedAlert = active.presentedAlert
                orphanedHost = active.presentedHost
                shouldDismissOrphanedAlert = true
                active.clearPresentation()
                activeSession = nil
                needsNextDialogPresentation = true
                sessionsToCancel.append(active)
            case .requeueOnNextHost:
                orphanedAlert = active.presentedAlert
                orphanedHost = active.presentedHost
                shouldDismissOrphanedAlert = true
                active.clearPresentation()
                if let presenter = active.presenter, presenter as AnyObject === popup as AnyObject {
                    active.presenter = nil
                }
                activeSession = nil
                needsNextDialogPresentation = true
                pending.insert(active, at: 0)
            }
        } else if activeSession?.isResolved == true {
            activeSession = nil
        }

        var remaining: [Session] = []
        for item in pending where !item.isResolved {
            let isOwnedByPopup = item.belongsToPopup
                && (item.popupOwner.map { $0 as AnyObject === popup as AnyObject } ?? false)
            if isOwnedByPopup {
                sessionsToCancel.append(item)
            } else {
                if isPopupClosing,
                   let presenter = item.presenter,
                   presenter as AnyObject === popup as AnyObject {
                    item.presenter = nil
                }
                remaining.append(item)
            }
        }
        pending = remaining

        let shouldPresentNext = preserveHostChallenges
            && needsNextDialogPresentation
            && !pending.isEmpty
        return LukerHttpAuthPopupTeardownPlan(
            orphanedAlert: orphanedAlert,
            orphanedHost: orphanedHost,
            shouldDismissOrphanedAlert: shouldDismissOrphanedAlert,
            sessionsToCancel: sessionsToCancel,
            shouldPresentNext: shouldPresentNext
        )
    }

    func drainAll() -> LukerHttpAuthDrainPlan<Host, Popup, Alert> {
        let active = activeSession
        let alert = active?.presentedAlert
        let host = active?.presentedHost
        active?.clearPresentation()
        activeSession = nil

        let queued = pending.filter { !$0.isResolved }
        pending.removeAll()

        var sessionsToCancel: [Session] = []
        if let active, !active.isResolved {
            sessionsToCancel.append(active)
        }
        sessionsToCancel.append(contentsOf: queued)
        return LukerHttpAuthDrainPlan(
            orphanedAlert: alert,
            orphanedHost: host,
            sessionsToCancel: sessionsToCancel
        )
    }
}

struct LukerPopupTeardownHandlers<Popup: AnyObject> {
    var closePopup: (_ popup: Popup, _ animated: Bool) -> Void
    var handleMainJSDialogs: (_ popup: Popup, _ preserveHostDialogs: Bool) -> Void
    var cancelHttpAuthChallenges: (
        _ popup: Popup,
        _ preserveHostChallenges: Bool,
        _ presentNextImmediately: Bool
    ) -> Void
    var resumeDeferredDialogsInline: () -> Void
    var resumeDeferredDialogsDeferred: () -> Void
}

final class LukerManagedPopupCoordinator<Popup: AnyObject> {
    var activePopup: Popup?
    private let hostClaimedPopups = NSHashTable<AnyObject>.weakObjects()

    func dismissActivePopup(
        animated: Bool,
        preserveHostDialogs: Bool = true,
        preserveHostHttpAuth: Bool = true,
        handlers: LukerPopupTeardownHandlers<Popup>
    ) {
        guard let popup = activePopup else { return }
        activePopup = nil
        hostClaimedPopups.add(popup)
        handlers.closePopup(popup, animated)
        handlers.handleMainJSDialogs(popup, preserveHostDialogs)
        handlers.cancelHttpAuthChallenges(popup, preserveHostHttpAuth, false)
    }

    func handlePopupClosed(
        _ popup: Popup?,
        handlers: LukerPopupTeardownHandlers<Popup>
    ) {
        guard let popup else {
            handlers.resumeDeferredDialogsInline()
            return
        }
        if hostClaimedPopups.contains(popup) {
            hostClaimedPopups.remove(popup)
            handlers.resumeDeferredDialogsDeferred()
            return
        }
        if let current = activePopup, current === popup {
            activePopup = nil
        }
        handlers.handleMainJSDialogs(popup, true)
        handlers.cancelHttpAuthChallenges(popup, true, true)
        handlers.resumeDeferredDialogsInline()
    }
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
        remainingDeferrals: Int,
        hasObservedAttachmentOnHost: Bool = false
    ) -> LukerOrphanedModalDismissalStep {
        if isHostBeingDismissed || isHostClosing {
            return .abort
        }
        if !isModalPresentedOnHost {
            return hasObservedAttachmentOnHost ? .completeAlreadyDismissed : .abort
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
        isPopupClosing: Bool = true,
        preserveHostChallenges: Bool = true
    ) -> LukerPopupCloseAuthDisposition {
        if belongsToPopup && isOwnedByClosingPopup {
            return .cancelChallenge
        }
        if isPopupClosing && !belongsToPopup && isHostedOnClosingPopup {
            return preserveHostChallenges ? .requeueOnNextHost : .cancelChallenge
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
        var current: UIViewController? = self
        var visited = Set<ObjectIdentifier>()
        while let controller = current, visited.insert(ObjectIdentifier(controller)).inserted {
            if let coordinator = controller.transitionCoordinator {
                return coordinator
            }
            current = controller.presentedViewController
        }
        return nil
    }

    var lukerIsBeingPresentedInModalChain: Bool {
        var current: UIViewController? = self
        var visited = Set<ObjectIdentifier>()
        while let controller = current, visited.insert(ObjectIdentifier(controller)).inserted {
            if controller.isBeingPresented {
                return true
            }
            current = controller.presentedViewController
        }
        return false
    }

    var lukerIsBeingDismissedInModalChain: Bool {
        var current: UIViewController? = self
        var visited = Set<ObjectIdentifier>()
        while let controller = current, visited.insert(ObjectIdentifier(controller)).inserted {
            if controller.isBeingDismissed {
                return true
            }
            current = controller.presentedViewController
        }
        return false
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
        hasObservedAttachmentOnHost: Bool = false,
        onDismissed: (() -> Void)? = nil
    ) {
        guard let host else {
            if let modal {
                modalsPendingDismissal.remove(modal)
            }
            return
        }
        let step = LukerModalTransitionPolicy.decideOrphanedModalDismissalStep(
            isHostBeingDismissed: host.isBeingDismissed,
            isHostClosing: isHostClosing(),
            isModalPresentedOnHost: modal != nil && host.presentedViewController === modal,
            isModalBeingPresented: modal?.lukerIsBeingPresentedInModalChain ?? false,
            isModalBeingDismissed: modal?.lukerIsBeingDismissedInModalChain ?? false,
            modalHasTransitionCoordinator: modal?.lukerActiveModalTransitionCoordinator != nil,
            hostHasTransitionCoordinator: host.transitionCoordinator != nil,
            remainingDeferrals: remainingDeferrals,
            hasObservedAttachmentOnHost: hasObservedAttachmentOnHost
        )
        switch step {
        case .dismissNow:
            guard let modal else { return }
            modalsPendingDismissal.add(modal)
            host.dismiss(animated: false) { [weak host, weak modal] in
                if let modal {
                    modalsPendingDismissal.remove(modal)
                }
                guard let host, !host.isBeingDismissed, !isHostClosing() else { return }
                onDismissed?()
            }
        case .waitForPresentationToFinish(let useCoordinator, let hopMainQueue),
             .waitForExistingDismissal(let useCoordinator, let hopMainQueue):
            guard let modal else { return }
            modalsPendingDismissal.add(modal)
            let coordinator = useCoordinator
                ? (modal.lukerActiveModalTransitionCoordinator ?? host.transitionCoordinator)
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
                    hasObservedAttachmentOnHost: true,
                    onDismissed: onDismissed
                )
            }
        case .completeAlreadyDismissed:
            if let modal {
                modalsPendingDismissal.remove(modal)
            }
            onDismissed?()
        case .abort:
            if let modal {
                modalsPendingDismissal.remove(modal)
            }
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

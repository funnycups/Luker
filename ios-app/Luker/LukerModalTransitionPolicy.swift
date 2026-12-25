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

enum LukerModalTransitionWaitTarget: Equatable {
    case presentedDismissal(useCoordinator: Bool, hopMainQueueAfterCoordinator: Bool)
    case hostTransition(useCoordinator: Bool)
    case rootPopupAttachment(usePresentedCoordinator: Bool, useRootCoordinator: Bool)
}

enum LukerModalHostReadiness: Equatable {
    /// Host is attached, windowed, idle, and has no presented modal.
    case readyNow
    /// Host is currently in a transient UIKit transition (presenting, dismissing,
    /// rotating, or waiting for a closing popup / pending dismissal to finish).
    case waitingForTransition(LukerModalTransitionWaitTarget)
    /// Host currently displays another steady modal or is not yet attached/windowed;
    /// queued tasks remain in FIFO order until dismissal or appearance wakes the queue.
    case occupied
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
    case skip
}

enum LukerMainFrameNavigationPopupEvent: Equatable {
    case didStartProvisional
    case didCommitDocument
    case enteredNonReadyBootState
}

enum LukerModalTaskCategory: Equatable {
    /// Downloaded file alerts and share sheets. Own isolated temp directories and are
    /// never cancelled because another modal is active or the page navigates.
    case download
    /// WebView JS alert / confirm / prompt scoped to a specific WebView or page lifecycle.
    /// Queued while busy; cancelled only on explicit page reset or WebView teardown.
    case jsDialog(scopeID: AnyHashable)
    /// App-level alerts and sheets (endpoint settings, crash reports, diagnostics, errors).
    case appModal
    /// HTTP authentication prompt backed by `LukerHttpAuthChallengeQueue`.
    case httpAuth
}

struct LukerModalTask {
    let id: UUID
    let category: LukerModalTaskCategory
    /// Prevents duplicate enqueueing when an identical singleton modal (such as endpoint
    /// settings or an HTTP auth trigger) is already queued or active.
    let deduplicationKey: String?
    /// Requires presenting directly on the root controller rather than on top of an in-app popup.
    let requiresRootHost: Bool
    /// Evaluated immediately before presenting; returning false cancels the stale task.
    let isStillValid: () -> Bool
    /// Presents the modal on the current host. Must call `complete()` once the modal dismisses.
    /// Returns `true` when presentation started and holds the serial slot, or `false` if nothing
    /// was presented and the queue should immediately inspect the next item.
    let present: (_ complete: @escaping () -> Void) -> Bool
    /// Invoked only on explicit invalidation/reset/teardown, never because another modal is busy.
    let onCancel: () -> Void
    /// Optional hook to dismiss an already-presented UIKit modal when the active task is
    /// cancelled or rehosted externally (for example when its host popup closes).
    let onDismissActive: (() -> Void)?

    init(
        id: UUID = UUID(),
        category: LukerModalTaskCategory,
        deduplicationKey: String? = nil,
        requiresRootHost: Bool = false,
        isStillValid: @escaping () -> Bool = { true },
        present: @escaping (_ complete: @escaping () -> Void) -> Bool,
        onCancel: @escaping () -> Void = {},
        onDismissActive: (() -> Void)? = nil
    ) {
        self.id = id
        self.category = category
        self.deduplicationKey = deduplicationKey
        self.requiresRootHost = requiresRootHost
        self.isStillValid = isStillValid
        self.present = present
        self.onCancel = onCancel
        self.onDismissActive = onDismissActive
    }
}

/// Serial FIFO scheduler for native iOS modals (downloads, JS dialogs, HTTP auth,
/// endpoint settings, crash reports, and alerts). Guarantees at most one active
/// modal at a time without dropping queued tasks or deleting downloaded files
/// while another modal is on screen.
final class LukerModalPresentationQueue {
    private var pending: [LukerModalTask] = []
    private var activeTask: LukerModalTask?
    private var activePresentationID: UUID?

    var hasActiveTask: Bool {
        activeTask != nil
    }

    var activeTaskID: UUID? {
        activeTask?.id
    }

    var activeCategory: LukerModalTaskCategory? {
        activeTask?.category
    }

    var pendingCount: Int {
        pending.count
    }

    var isEmpty: Bool {
        activeTask == nil && pending.isEmpty
    }

    var hasNonRootOnlyPendingTask: Bool {
        pending.contains { !$0.requiresRootHost }
    }

    var hasRootOnlyPendingTask: Bool {
        pending.contains { $0.requiresRootHost }
    }

    @discardableResult
    func enqueue(_ task: LukerModalTask) -> Bool {
        if let key = task.deduplicationKey {
            if activeTask?.deduplicationKey == key
                || pending.contains(where: { $0.deduplicationKey == key }) {
                return false
            }
        }
        pending.append(task)
        return true
    }

    func enqueueFront(_ task: LukerModalTask) {
        if let key = task.deduplicationKey {
            pending.removeAll { $0.deduplicationKey == key }
        }
        pending.insert(task, at: 0)
    }

    /// Starts the first eligible FIFO task when the serial slot is idle and the
    /// required host is ready. Returns `true` if a task started presenting.
    @discardableResult
    func tryStartNext(
        canPresentOnRoot: Bool,
        canPresentOnActiveHost: Bool,
        onTaskCompleted: @escaping () -> Void
    ) -> Bool {
        guard activeTask == nil else { return false }

        while let index = pending.firstIndex(where: { task in
            task.requiresRootHost ? canPresentOnRoot : canPresentOnActiveHost
        }) {
            let task = pending.remove(at: index)
            guard task.isStillValid() else {
                task.onCancel()
                continue
            }

            let presentationID = UUID()
            activeTask = task
            activePresentationID = presentationID

            let complete: () -> Void = { [weak self] in
                guard let self, self.activePresentationID == presentationID else { return }
                self.activeTask = nil
                self.activePresentationID = nil
                onTaskCompleted()
            }

            if task.present(complete) {
                return true
            }

            if activePresentationID == presentationID {
                activeTask = nil
                activePresentationID = nil
            }
        }

        return false
    }

    /// Moves the currently active task back to the front of the FIFO queue (for
    /// example when its hosting popup closes cleanly and the dialog must rehost
    /// onto the root controller).
    @discardableResult
    func requeueActiveTaskToFront(matching predicate: (LukerModalTask) -> Bool) -> Bool {
        guard let active = activeTask, predicate(active) else { return false }
        activeTask = nil
        activePresentationID = nil
        active.onDismissActive?()
        pending.insert(active, at: 0)
        return true
    }

    /// Releases the active serial slot if the active task matches `predicate`
    /// without invoking `onCancel` (used when an externally managed challenge
    /// such as HTTP auth tears down or requeues its own active prompt).
    @discardableResult
    func releaseActiveTask(matching predicate: (LukerModalTask) -> Bool) -> Bool {
        guard let active = activeTask, predicate(active) else { return false }
        activeTask = nil
        activePresentationID = nil
        return true
    }

    /// Explicitly cancels matching queued and/or active tasks (e.g. stale WebView
    /// JS dialogs on page navigation or popup teardown) while leaving unrelated
    /// tasks such as completed downloads intact.
    func cancelTasks(matching predicate: (LukerModalTask) -> Bool) {
        var toCancel: [LukerModalTask] = []
        var kept: [LukerModalTask] = []
        for task in pending {
            if predicate(task) {
                toCancel.append(task)
            } else {
                kept.append(task)
            }
        }
        pending = kept

        if let active = activeTask, predicate(active) {
            activeTask = nil
            activePresentationID = nil
            active.onDismissActive?()
            toCancel.append(active)
        }

        for task in toCancel {
            task.onCancel()
        }
    }

    /// Explicitly cancels every queued and active task during full controller teardown.
    func cancelAll() {
        let active = activeTask
        activeTask = nil
        activePresentationID = nil
        let queued = pending
        pending.removeAll()
        active?.onDismissActive?()
        active?.onCancel()
        for task in queued {
            task.onCancel()
        }
    }

    deinit {
        cancelAll()
    }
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
        hasObservedAttachmentOnHost: Bool = false
    ) -> LukerOrphanedModalDismissalStep {
        if isHostBeingDismissed || isHostClosing {
            return .skip
        }
        if !isModalPresentedOnHost {
            return hasObservedAttachmentOnHost ? .completeAlreadyDismissed : .skip
        }
        let hasCoordinator = modalHasTransitionCoordinator || hostHasTransitionCoordinator
        if isModalBeingDismissed {
            return .waitForExistingDismissal(
                useCoordinator: hasCoordinator,
                hopMainQueueAfterCoordinator: hasCoordinator
            )
        }
        if isModalBeingPresented || hasCoordinator {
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
        case .didStartProvisional:
            return false
        case .didCommitDocument, .enteredNonReadyBootState:
            return true
        }
    }

    /// Evaluates whether a host controller can present a native modal immediately,
    /// is mid-transition (so callers should attach to the coordinator and re-check),
    /// or is occupied/unattached (so tasks stay safely queued in FIFO order).
    static func evaluateHostReadiness(
        target: LukerModalHostSnapshot,
        root: LukerModalHostSnapshot,
        isPendingManagedPopup: Bool,
        isTargetClosing: Bool
    ) -> LukerModalHostReadiness {
        if isTargetClosing || target.isBeingDismissed {
            return .occupied
        }
        if target.canPresentImmediately {
            return .readyNow
        }
        if target.hasPresentedModal {
            if target.presentedModalIsBeingDismissed
                || target.presentedModalIsClosingPopup
                || target.presentedModalIsPendingDismissal {
                return .waitingForTransition(.presentedDismissal(
                    useCoordinator: target.presentedModalHasCoordinator,
                    hopMainQueueAfterCoordinator: !target.presentedModalIsBeingDismissed
                ))
            }
            return .occupied
        }
        if target.isBeingPresented || target.hasTransitionCoordinator {
            return .waitingForTransition(.hostTransition(
                useCoordinator: target.hasTransitionCoordinator
            ))
        }
        if !target.isAttachedToPresenter && isPendingManagedPopup {
            let rootModalIsClosing = root.presentedModalIsBeingDismissed
                || root.presentedModalIsClosingPopup
                || root.presentedModalIsPendingDismissal
            if root.hasPresentedModal && !rootModalIsClosing {
                return .occupied
            }
            let usePresented = root.hasPresentedModal
                && rootModalIsClosing
                && root.presentedModalHasCoordinator
            let useRoot = !usePresented && root.hasTransitionCoordinator
            return .waitingForTransition(.rootPopupAttachment(
                usePresentedCoordinator: usePresented,
                useRootCoordinator: useRoot
            ))
        }
        return .occupied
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
                    hasObservedAttachmentOnHost: true,
                    onDismissed: onDismissed
                )
            }
        case .completeAlreadyDismissed:
            if let modal {
                modalsPendingDismissal.remove(modal)
            }
            onDismissed?()
        case .skip:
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

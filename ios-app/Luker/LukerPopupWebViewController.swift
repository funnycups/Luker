// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import UIKit
import WebKit

/// Hosts a page-initiated new window (`window.open` / `target="_blank"`) in a
/// dedicated in-app modal dialog so the main Luker WebView, any embedded
/// iframes, and the `window.opener` communication channel stay alive.
///
/// Navigation inside the popup is intentionally not re-routed to the system
/// browser so multi-step OAuth and SSO redirect chains complete in place.
final class LukerPopupWebViewController: UIViewController {
    private static let backdropColor = UIColor.black.withAlphaComponent(0.58)
    private static let cardBackgroundColor = UIColor(
        red: 30.0 / 255.0,
        green: 31.0 / 255.0,
        blue: 36.0 / 255.0,
        alpha: 1.0
    )
    private static let headerBackgroundColor = UIColor(
        red: 35.0 / 255.0,
        green: 40.0 / 255.0,
        blue: 48.0 / 255.0,
        alpha: 1.0
    )
    private static let urlTextColor = UIColor(
        red: 199.0 / 255.0,
        green: 203.0 / 255.0,
        blue: 214.0 / 255.0,
        alpha: 1.0
    )
    private static let controlTintColor = UIColor(
        red: 242.0 / 255.0,
        green: 243.0 / 255.0,
        blue: 247.0 / 255.0,
        alpha: 1.0
    )

    private static let webKitErrorDomain = "WebKitErrorDomain"
    private static let frameLoadInterruptedByPolicyChange = 102

    private final class PopupJSDialogCompletion<Value> {
        private var handler: ((Value) -> Void)?
        private let cancelValue: Value
        private var onFinish: (() -> Void)?

        var isCompleted: Bool {
            handler == nil
        }

        init(
            cancelValue: Value,
            handler: @escaping (Value) -> Void,
            onFinish: @escaping () -> Void
        ) {
            self.cancelValue = cancelValue
            self.handler = handler
            self.onFinish = onFinish
        }

        func complete(_ value: Value) {
            guard let handler = self.handler else { return }
            self.handler = nil
            let finish = self.onFinish
            self.onFinish = nil
            finish?()
            handler(value)
        }

        func cancel() {
            complete(cancelValue)
        }

        deinit {
            guard let handler = self.handler else { return }
            self.handler = nil
            let finish = self.onFinish
            self.onFinish = nil
            handler(cancelValue)
            if let finish {
                if Thread.isMainThread {
                    finish()
                } else {
                    DispatchQueue.main.async(execute: finish)
                }
            }
        }
    }

    private var popupWebView: WKWebView?
    private var initialURL: URL?
    private weak var hostRootController: UIViewController?
    private var observations: [NSKeyValueObservation] = []
    private let popupOwnedAlerts = NSHashTable<UIAlertController>.weakObjects()
    private var pendingJSDialogCancel: (() -> Void)?
    private var pendingJSDialogID: UUID?
    private(set) var isClosing = false
    private var hasRequestedImmediateClose = false
    private var didNotifyClosed = false

    private let onHttpAuthChallenge: (
        URLAuthenticationChallenge,
        UIViewController,
        @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) -> Void
    private let onDownload: (WKDownload) -> Void
    private let onModalDismissed: () -> Void
    private let onClosed: () -> Void

    private var hairlineWidth: CGFloat {
        1.0 / max(traitCollection.displayScale, 1.0)
    }

    private var headerSeparatorHeightConstraint: NSLayoutConstraint?

    private let cardView: UIView = {
        let view = UIView()
        view.translatesAutoresizingMaskIntoConstraints = false
        view.backgroundColor = LukerPopupWebViewController.cardBackgroundColor
        view.layer.cornerRadius = 14
        view.layer.cornerCurve = .continuous
        view.layer.borderColor = UIColor.white.withAlphaComponent(0.12).cgColor
        view.clipsToBounds = true
        return view
    }()

    private let headerView: UIView = {
        let view = UIView()
        view.translatesAutoresizingMaskIntoConstraints = false
        view.backgroundColor = LukerPopupWebViewController.headerBackgroundColor
        return view
    }()

    private let headerSeparator: UIView = {
        let view = UIView()
        view.translatesAutoresizingMaskIntoConstraints = false
        view.backgroundColor = UIColor.white.withAlphaComponent(0.08)
        return view
    }()

    private let progressView: UIProgressView = {
        let view = UIProgressView(progressViewStyle: .bar)
        view.translatesAutoresizingMaskIntoConstraints = false
        view.trackTintColor = .clear
        view.progressTintColor = .systemBlue
        view.isHidden = true
        return view
    }()

    private let headerStack: UIStackView = {
        let stack = UIStackView()
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .horizontal
        stack.alignment = .center
        stack.spacing = 6
        return stack
    }()

    private let backButton: UIButton = {
        let button = UIButton(type: .system)
        button.translatesAutoresizingMaskIntoConstraints = false
        let config = UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)
        button.setImage(UIImage(systemName: "chevron.backward", withConfiguration: config), for: .normal)
        button.tintColor = LukerPopupWebViewController.controlTintColor
        button.accessibilityLabel = NSLocalizedString("back", comment: "")
        button.isHidden = true
        return button
    }()

    private let urlLabel: UILabel = {
        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.font = .systemFont(ofSize: 12, weight: .regular)
        label.textColor = LukerPopupWebViewController.urlTextColor
        label.lineBreakMode = .byTruncatingTail
        label.numberOfLines = 1
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        label.setContentHuggingPriority(.defaultLow, for: .horizontal)
        return label
    }()

    private let closeButton: UIButton = {
        let button = UIButton(type: .system)
        button.translatesAutoresizingMaskIntoConstraints = false
        button.setTitle("×", for: .normal)
        button.titleLabel?.font = .systemFont(ofSize: 22, weight: .regular)
        button.setTitleColor(LukerPopupWebViewController.controlTintColor, for: .normal)
        button.accessibilityLabel = NSLocalizedString("close", comment: "")
        return button
    }()

    private let webContainer: UIView = {
        let view = UIView()
        view.translatesAutoresizingMaskIntoConstraints = false
        view.backgroundColor = LukerPopupWebViewController.cardBackgroundColor
        return view
    }()

    init(
        webView: WKWebView,
        initialURL: URL?,
        hostRootController: UIViewController? = nil,
        onHttpAuthChallenge: @escaping (
            URLAuthenticationChallenge,
            UIViewController,
            @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) -> Void,
        onDownload: @escaping (WKDownload) -> Void,
        onModalDismissed: @escaping () -> Void = {},
        onClosed: @escaping () -> Void
    ) {
        self.popupWebView = webView
        self.initialURL = initialURL
        self.hostRootController = hostRootController
        self.onHttpAuthChallenge = onHttpAuthChallenge
        self.onDownload = onDownload
        self.onModalDismissed = onModalDismissed
        self.onClosed = onClosed
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .overFullScreen
        modalTransitionStyle = .crossDissolve
        modalPresentationCapturesStatusBarAppearance = false
        attachDelegatesAndObservers(to: webView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        tearDownWebView()
    }

    override var keyCommands: [UIKeyCommand]? {
        let escape = UIKeyCommand(
            title: NSLocalizedString("close", comment: ""),
            action: #selector(handleCloseTap),
            input: UIKeyCommand.inputEscape,
            modifierFlags: []
        )
        let cmdW = UIKeyCommand(
            title: NSLocalizedString("close", comment: ""),
            action: #selector(handleCloseTap),
            input: "w",
            modifierFlags: [.command]
        )
        return [escape, cmdW]
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.backdropColor

        backButton.addTarget(self, action: #selector(handleBackTap), for: .touchUpInside)
        closeButton.addTarget(self, action: #selector(handleCloseTap), for: .touchUpInside)

        headerStack.addArrangedSubview(backButton)
        headerStack.addArrangedSubview(urlLabel)
        headerStack.addArrangedSubview(closeButton)

        headerView.addSubview(headerStack)
        headerView.addSubview(headerSeparator)
        headerView.addSubview(progressView)

        cardView.addSubview(headerView)
        cardView.addSubview(webContainer)
        view.addSubview(cardView)

        let preferredWidth = cardView.widthAnchor.constraint(
            equalTo: view.safeAreaLayoutGuide.widthAnchor,
            multiplier: 0.92
        )
        preferredWidth.priority = .defaultHigh

        let preferredHeight = cardView.heightAnchor.constraint(
            equalTo: view.safeAreaLayoutGuide.heightAnchor,
            multiplier: 0.84
        )
        preferredHeight.priority = .defaultHigh

        let centerY = cardView.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor)
        centerY.priority = .defaultLow

        let trailingBound = cardView.trailingAnchor.constraint(
            lessThanOrEqualTo: view.safeAreaLayoutGuide.trailingAnchor,
            constant: -12
        )
        trailingBound.priority = UILayoutPriority(999)

        let bottomKeyboardBound = cardView.bottomAnchor.constraint(
            lessThanOrEqualTo: view.keyboardLayoutGuide.topAnchor,
            constant: -12
        )
        bottomKeyboardBound.priority = UILayoutPriority(999)

        cardView.layer.borderWidth = hairlineWidth
        let separatorHeight = headerSeparator.heightAnchor.constraint(equalToConstant: hairlineWidth)
        headerSeparatorHeightConstraint = separatorHeight

        NSLayoutConstraint.activate([
            cardView.centerXAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerXAnchor),
            centerY,
            cardView.leadingAnchor.constraint(greaterThanOrEqualTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 12),
            trailingBound,
            cardView.topAnchor.constraint(greaterThanOrEqualTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            bottomKeyboardBound,
            preferredWidth,
            preferredHeight,
            cardView.widthAnchor.constraint(lessThanOrEqualToConstant: 720),
            cardView.heightAnchor.constraint(lessThanOrEqualToConstant: 820),

            headerView.leadingAnchor.constraint(equalTo: cardView.leadingAnchor),
            headerView.trailingAnchor.constraint(equalTo: cardView.trailingAnchor),
            headerView.topAnchor.constraint(equalTo: cardView.topAnchor),
            headerView.heightAnchor.constraint(equalToConstant: 44),

            headerStack.leadingAnchor.constraint(equalTo: headerView.leadingAnchor, constant: 12),
            headerStack.trailingAnchor.constraint(equalTo: headerView.trailingAnchor, constant: 0),
            headerStack.topAnchor.constraint(equalTo: headerView.topAnchor),
            headerStack.bottomAnchor.constraint(equalTo: headerView.bottomAnchor),

            backButton.widthAnchor.constraint(equalToConstant: 36),
            backButton.heightAnchor.constraint(equalToConstant: 44),
            closeButton.widthAnchor.constraint(equalToConstant: 44),
            closeButton.heightAnchor.constraint(equalToConstant: 44),

            headerSeparator.leadingAnchor.constraint(equalTo: headerView.leadingAnchor),
            headerSeparator.trailingAnchor.constraint(equalTo: headerView.trailingAnchor),
            headerSeparator.bottomAnchor.constraint(equalTo: headerView.bottomAnchor),
            separatorHeight,

            progressView.leadingAnchor.constraint(equalTo: headerView.leadingAnchor),
            progressView.trailingAnchor.constraint(equalTo: headerView.trailingAnchor),
            progressView.bottomAnchor.constraint(equalTo: headerView.bottomAnchor),
            progressView.heightAnchor.constraint(equalToConstant: 2),

            webContainer.leadingAnchor.constraint(equalTo: cardView.leadingAnchor),
            webContainer.trailingAnchor.constraint(equalTo: cardView.trailingAnchor),
            webContainer.topAnchor.constraint(equalTo: headerView.bottomAnchor),
            webContainer.bottomAnchor.constraint(equalTo: cardView.bottomAnchor),
        ])

        if let popupWebView {
            mountWebView(popupWebView)
            updateDisplayedURL(effectiveDisplayURL(for: popupWebView))
            updateNavigationControls(for: popupWebView)
            updateProgress(for: popupWebView)
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let hairline = hairlineWidth
        cardView.layer.borderWidth = hairline
        headerSeparatorHeightConstraint?.constant = hairline
        reanchorPresentedPopover(for: view.bounds.size)
    }

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: { [weak self] _ in
            self?.reanchorPresentedPopover(for: size)
        })
    }

    private func reanchorPresentedPopover(for targetSize: CGSize) {
        guard let popover = presentedViewController?.popoverPresentationController,
              popover.sourceView === view else {
            return
        }
        popover.sourceRect = CGRect(x: targetSize.width * 0.5, y: targetSize.height * 0.5, width: 1, height: 1)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || presentingViewController == nil {
            isClosing = true
            tearDownWebView()
            if presentingViewController == nil && hostRootController?.presentedViewController !== self {
                notifyClosedIfNeeded()
            } else {
                Self.lukerRunAfterTransition(
                    on: transitionCoordinator,
                    hopMainQueueAfterCoordinator: true
                ) { [weak self] in
                    guard let self, self.presentingViewController == nil else { return }
                    self.notifyClosedIfNeeded()
                }
            }
        }
    }

    private func dismissOrphanedPresentedModalIfNeeded() {
        guard let presented = presentedViewController else { return }
        let isPopupOwned = (presented as? UIAlertController).map { popupOwnedAlerts.contains($0) } ?? false
        guard LukerModalTransitionPolicy.shouldDismissPresentedModalOnPopupWebViewReplacement(
            isPopupOwnedModal: isPopupOwned
        ) else {
            return
        }
        Self.lukerDismissModalWhenReady(presented, on: self, isHostClosing: isClosing) { [weak self] in
            guard let self, !self.isClosing, self.popupWebView != nil else { return }
            self.onModalDismissed()
        }
    }

    func replaceWebView(_ newWebView: WKWebView, initialURL: URL?) {
        guard !isClosing, !isBeingDismissed else { return }
        tearDownWebView()
        dismissOrphanedPresentedModalIfNeeded()
        self.popupWebView = newWebView
        self.initialURL = initialURL
        attachDelegatesAndObservers(to: newWebView)
        if isViewLoaded {
            mountWebView(newWebView)
            updateDisplayedURL(effectiveDisplayURL(for: newWebView))
            updateNavigationControls(for: newWebView)
            updateProgress(for: newWebView)
        }
    }

    func closePopup(animated: Bool) {
        if !animated {
            hasRequestedImmediateClose = true
        }
        let shouldAnimate = animated && !hasRequestedImmediateClose
        isClosing = true
        tearDownWebView()
        if isBeingDismissed {
            if let coordinator = transitionCoordinator {
                let queued = coordinator.animate(alongsideTransition: nil) { [weak self] context in
                    guard !context.isCancelled else { return }
                    DispatchQueue.main.async { [weak self] in
                        self?.notifyClosedIfNeeded()
                    }
                }
                if !queued {
                    DispatchQueue.main.async { [weak self] in
                        self?.notifyClosedIfNeeded()
                    }
                }
            } else {
                DispatchQueue.main.async { [weak self] in
                    self?.notifyClosedIfNeeded()
                }
            }
            return
        }
        if isBeingPresented {
            Self.lukerRunAfterTransition(on: transitionCoordinator) { [weak self] in
                self?.closePopup(animated: shouldAnimate)
            }
            return
        }
        if let activeCoordinator = presentedViewController?.transitionCoordinator
            ?? transitionCoordinator
            ?? presentingViewController?.transitionCoordinator {
            Self.lukerRunAfterTransition(on: activeCoordinator) { [weak self] in
                self?.closePopup(animated: shouldAnimate)
            }
            return
        }
        if let child = presentedViewController, (child.isBeingPresented || child.isBeingDismissed) {
            DispatchQueue.main.async { [weak self] in
                self?.closePopup(animated: shouldAnimate)
            }
            return
        }
        let completion: () -> Void = { [weak self] in
            guard let self else { return }
            if self.presentingViewController != nil && !self.isBeingDismissed {
                self.closePopup(animated: false)
            } else {
                self.notifyClosedIfNeeded()
            }
        }
        if let presenting = presentingViewController, presenting.presentedViewController === self {
            presenting.dismiss(animated: shouldAnimate, completion: completion)
        } else if presentingViewController != nil {
            dismiss(animated: shouldAnimate, completion: completion)
        } else {
            notifyClosedIfNeeded()
        }
    }

    private func attachDelegatesAndObservers(to webView: WKWebView) {
        webView.navigationDelegate = self
        webView.uiDelegate = self
        observations = [
            webView.observe(\.url, options: [.new]) { [weak self] view, _ in
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.popupWebView === view else { return }
                    self.updateDisplayedURL(self.effectiveDisplayURL(for: view))
                }
            },
            webView.observe(\.canGoBack, options: [.new]) { [weak self] view, _ in
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.popupWebView === view else { return }
                    self.updateNavigationControls(for: view)
                }
            },
            webView.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.popupWebView === view else { return }
                    self.updateProgress(for: view)
                }
            },
            webView.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.popupWebView === view else { return }
                    self.updateProgress(for: view)
                }
            },
        ]
    }

    private func mountWebView(_ webView: WKWebView) {
        webView.translatesAutoresizingMaskIntoConstraints = false
        webContainer.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: webContainer.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: webContainer.trailingAnchor),
            webView.topAnchor.constraint(equalTo: webContainer.topAnchor),
            webView.bottomAnchor.constraint(equalTo: webContainer.bottomAnchor),
        ])
    }

    private func tearDownWebView() {
        if let cancelJSDialog = pendingJSDialogCancel {
            pendingJSDialogCancel = nil
            pendingJSDialogID = nil
            cancelJSDialog()
        }
        observations.removeAll()
        guard let webView = popupWebView else { return }
        popupWebView = nil
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.stopLoading()
        webView.removeFromSuperview()
    }

    fileprivate func popupModalPresentationStep(remainingDeferrals: Int) -> LukerModalTransitionStep {
        let targetSnapshot = lukerModalHostSnapshot(isRootHost: false) { modal in
            (modal as? LukerPopupWebViewController)?.isClosing ?? false
        }
        let rootController = presentingViewController ?? hostRootController
        let rootSnapshot = rootController?.lukerModalHostSnapshot(isRootHost: true) { modal in
            (modal as? LukerPopupWebViewController)?.isClosing ?? false
        } ?? targetSnapshot
        let isPendingAttachment = !isClosing
            && presentingViewController == nil
            && rootController != nil
        return LukerModalTransitionPolicy.decideModalPresentationStep(
            target: targetSnapshot,
            root: rootSnapshot,
            isPendingManagedPopup: isPendingAttachment,
            isTargetClosing: isClosing || isBeingDismissed,
            remainingDeferrals: remainingDeferrals
        )
    }

    fileprivate func scheduleAfterPopupModalTransitionStep(
        _ step: LukerModalTransitionStep,
        _ retry: @escaping () -> Void
    ) {
        switch step {
        case .waitForPresentedDismissal(let useCoordinator, let hopMainQueue):
            let coordinator = useCoordinator ? presentedViewController?.transitionCoordinator : nil
            Self.lukerRunAfterTransition(
                on: coordinator,
                hopMainQueueAfterCoordinator: hopMainQueue,
                retry
            )
        case .waitForHostTransition(let useCoordinator):
            let coordinator = useCoordinator ? transitionCoordinator : nil
            Self.lukerRunAfterTransition(on: coordinator, retry)
        case .waitForRootPopupAttachment(let usePresentedCoordinator, let useRootCoordinator):
            let rootController = presentingViewController ?? hostRootController
            let coordinator: UIViewControllerTransitionCoordinator?
            if usePresentedCoordinator {
                coordinator = rootController?.presentedViewController?.transitionCoordinator
            } else if useRootCoordinator {
                coordinator = rootController?.transitionCoordinator
            } else {
                coordinator = nil
            }
            Self.lukerRunAfterTransition(
                on: coordinator,
                hopMainQueueAfterCoordinator: coordinator != nil,
                retry
            )
        case .presentNow, .abort:
            break
        }
    }

    private func notifyClosedIfNeeded() {
        guard !didNotifyClosed else { return }
        didNotifyClosed = true
        onClosed()
    }

    private func effectiveDisplayURL(for webView: WKWebView) -> URL? {
        if let current = webView.url, current.absoluteString != "about:blank" {
            return current
        }
        return initialURL ?? webView.url
    }

    private func updateDisplayedURL(_ url: URL?) {
        guard isViewLoaded else { return }
        let raw = url?.absoluteString ?? ""
        urlLabel.text = (raw == "about:blank") ? "" : raw
    }

    private func updateNavigationControls(for webView: WKWebView) {
        guard isViewLoaded else { return }
        backButton.isHidden = !webView.canGoBack
    }

    private func updateProgress(for webView: WKWebView) {
        guard isViewLoaded else { return }
        let progress = Float(webView.estimatedProgress)
        let shouldShow = webView.isLoading && progress < 1.0
        progressView.isHidden = !shouldShow
        progressView.setProgress(shouldShow ? max(progress, 0.05) : 0, animated: shouldShow)
    }

    @objc private func handleBackTap() {
        popupWebView?.goBack()
    }

    @objc private func handleCloseTap() {
        closePopup(animated: true)
    }
}

// MARK: - WKNavigationDelegate

extension LukerPopupWebViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        preferences: WKWebpagePreferences,
        decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download, preferences)
            return
        }
        decisionHandler(.allow, preferences)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if LukerDownloadPolicy.shouldDownloadNavigationResponse(
            response: navigationResponse.response,
            canShowMIMEType: navigationResponse.canShowMIMEType
        ) {
            decisionHandler(.download)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        onDownload(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        onDownload(download)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        updateDisplayedURL(effectiveDisplayURL(for: webView))
        updateProgress(for: webView)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if let committed = webView.url, committed.absoluteString != "about:blank" {
            initialURL = nil
        }
        updateDisplayedURL(effectiveDisplayURL(for: webView))
        updateNavigationControls(for: webView)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        updateDisplayedURL(effectiveDisplayURL(for: webView))
        updateNavigationControls(for: webView)
        updateProgress(for: webView)
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        updateDisplayedURL(effectiveDisplayURL(for: webView))
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handlePopupNavigationFailure(error, in: webView, stage: "committed")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handlePopupNavigationFailure(error, in: webView, stage: "provisional")
    }

    private func handlePopupNavigationFailure(_ error: Error, in webView: WKWebView, stage: String) {
        updateDisplayedURL(effectiveDisplayURL(for: webView))
        updateNavigationControls(for: webView)
        updateProgress(for: webView)

        let nsError = error as NSError
        if nsError.code == NSURLErrorCancelled {
            return
        }
        if nsError.domain == Self.webKitErrorDomain,
           nsError.code == Self.frameLoadInterruptedByPolicyChange {
            return
        }

        let failedURL = (error as? URLError)?.failingURL?.absoluteString
            ?? (nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL)?.absoluteString
            ?? (nsError.userInfo[NSURLErrorFailingURLStringErrorKey] as? String)
            ?? webView.url?.absoluteString
            ?? initialURL?.absoluteString
            ?? "<none>"
        LukerDebugTrail.shared.append(
            category: "native",
            text: "popup \(stage) navigation failed url=\(failedURL) error=\(error)"
        )

        let reason = error.localizedDescription.isEmpty
            ? "\(nsError.domain) (\(nsError.code))"
            : error.localizedDescription
        let message = String(
            format: NSLocalizedString("navigation_failed_with_reason", comment: ""),
            reason
        )
        presentNavigationFailureAlert(for: webView, message: message)
    }

    private func presentNavigationFailureAlert(
        for webView: WKWebView,
        message: String,
        remainingDeferrals: Int = LukerModalTransitionPolicy.maxTransitionDeferrals
    ) {
        guard !isClosing, popupWebView === webView else { return }
        let step = popupModalPresentationStep(remainingDeferrals: remainingDeferrals)
        switch step {
        case .presentNow:
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: NSLocalizedString("close", comment: ""), style: .default) { [weak self] _ in
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.isClosing, self.popupWebView != nil else { return }
                    self.onModalDismissed()
                }
            })
            popupOwnedAlerts.add(alert)
            present(alert, animated: true)
        case .waitForPresentedDismissal, .waitForHostTransition, .waitForRootPopupAttachment:
            scheduleAfterPopupModalTransitionStep(step) { [weak self, weak webView] in
                guard let self, let webView else { return }
                self.presentNavigationFailureAlert(
                    for: webView,
                    message: message,
                    remainingDeferrals: remainingDeferrals - 1
                )
            }
        case .abort:
            LukerDebugTrail.shared.append(
                category: "native",
                text: "popup navigation failure alert suppressed message=\(message)"
            )
        }
    }

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        onHttpAuthChallenge(challenge, self, completionHandler)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let url = webView.url?.absoluteString ?? "<none>"
        LukerDebugTrail.shared.append(category: "native", text: "popup web content process terminated url=\(url)")
        closePopup(animated: true)
    }
}

// MARK: - WKUIDelegate

extension LukerPopupWebViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Keep nested new-window requests inside the active popup instead of
        // stacking modal web views on top of each other.
        if let scheme = navigationAction.request.url?.scheme?.lowercased(),
           scheme == "http" || scheme == "https" {
            webView.load(navigationAction.request)
        }
        return nil
    }

    func webViewDidClose(_ webView: WKWebView) {
        closePopup(animated: true)
    }

    @available(iOS 15.0, *)
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.deny)
    }

    private func presentJavaScriptDialog<Value>(
        in webView: WKWebView,
        cancelValue: Value,
        buildAlert: @escaping (PopupJSDialogCompletion<Value>) -> UIAlertController,
        completionHandler: @escaping (Value) -> Void
    ) {
        let dialogID = UUID()
        let completion = PopupJSDialogCompletion(
            cancelValue: cancelValue,
            handler: completionHandler,
            onFinish: { [weak self] in
                guard let self else { return }
                if self.pendingJSDialogID == dialogID {
                    self.pendingJSDialogCancel = nil
                    self.pendingJSDialogID = nil
                }
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.isClosing, self.popupWebView != nil else { return }
                    self.onModalDismissed()
                }
            }
        )

        attemptPopupJSDialogPresentation(
            for: webView,
            dialogID: dialogID,
            completion: completion,
            buildAlert: buildAlert,
            remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals,
            isDeferredRetry: false
        )
    }

    private func attemptPopupJSDialogPresentation<Value>(
        for webView: WKWebView,
        dialogID: UUID,
        completion: PopupJSDialogCompletion<Value>,
        buildAlert: @escaping (PopupJSDialogCompletion<Value>) -> UIAlertController,
        remainingDeferrals: Int,
        isDeferredRetry: Bool
    ) {
        guard !completion.isCompleted else { return }
        if isDeferredRetry, pendingJSDialogID != dialogID {
            completion.cancel()
            return
        }
        guard !isClosing, popupWebView === webView else {
            completion.cancel()
            return
        }

        let step = popupModalPresentationStep(remainingDeferrals: remainingDeferrals)
        switch step {
        case .presentNow:
            if pendingJSDialogID != dialogID, let previousCancel = pendingJSDialogCancel {
                pendingJSDialogCancel = nil
                pendingJSDialogID = nil
                previousCancel()
            }
            pendingJSDialogID = dialogID
            pendingJSDialogCancel = { [weak completion] in
                completion?.cancel()
            }
            let alert = buildAlert(completion)
            popupOwnedAlerts.add(alert)
            present(alert, animated: true)

        case .waitForPresentedDismissal, .waitForHostTransition, .waitForRootPopupAttachment:
            if pendingJSDialogID != dialogID, let previousCancel = pendingJSDialogCancel {
                pendingJSDialogCancel = nil
                pendingJSDialogID = nil
                previousCancel()
            }
            pendingJSDialogID = dialogID
            pendingJSDialogCancel = { [weak completion] in
                completion?.cancel()
            }
            scheduleAfterPopupModalTransitionStep(step) { [weak self, weak webView] in
                guard let self, let webView else {
                    completion.cancel()
                    return
                }
                self.attemptPopupJSDialogPresentation(
                    for: webView,
                    dialogID: dialogID,
                    completion: completion,
                    buildAlert: buildAlert,
                    remainingDeferrals: remainingDeferrals - 1,
                    isDeferredRetry: true
                )
            }

        case .abort:
            completion.cancel()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        presentJavaScriptDialog(
            in: webView,
            cancelValue: (),
            buildAlert: { [weak self] completion in
                let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: NSLocalizedString("close", comment: ""), style: .default) { _ in
                    self?.pendingJSDialogCancel = nil
                    self?.pendingJSDialogID = nil
                    completion.complete(())
                })
                return alert
            },
            completionHandler: completionHandler
        )
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        presentJavaScriptDialog(
            in: webView,
            cancelValue: false,
            buildAlert: { [weak self] completion in
                let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: NSLocalizedString("ok", comment: ""), style: .default) { _ in
                    self?.pendingJSDialogCancel = nil
                    self?.pendingJSDialogID = nil
                    completion.complete(true)
                })
                alert.addAction(UIAlertAction(title: NSLocalizedString("cancel", comment: ""), style: .cancel) { _ in
                    self?.pendingJSDialogCancel = nil
                    self?.pendingJSDialogID = nil
                    completion.complete(false)
                })
                return alert
            },
            completionHandler: completionHandler
        )
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        presentJavaScriptDialog(
            in: webView,
            cancelValue: nil,
            buildAlert: { [weak self] completion in
                let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
                alert.addTextField { textField in
                    textField.text = defaultText
                }
                alert.addAction(UIAlertAction(title: NSLocalizedString("ok", comment: ""), style: .default) { [weak alert] _ in
                    self?.pendingJSDialogCancel = nil
                    self?.pendingJSDialogID = nil
                    completion.complete(alert?.textFields?.first?.text)
                })
                alert.addAction(UIAlertAction(title: NSLocalizedString("cancel", comment: ""), style: .cancel) { _ in
                    self?.pendingJSDialogCancel = nil
                    self?.pendingJSDialogID = nil
                    completion.complete(nil)
                })
                return alert
            },
            completionHandler: completionHandler
        )
    }
}

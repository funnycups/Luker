// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import UIKit
import WebKit

final class ViewController: UIViewController {
    private enum BootState {
        case needsEndpointSetup
        case startingRuntime
        case waitingForServer
        case failed(reason: String)
        case navigationFailed(reason: String, url: URL?)
        case ready
    }

    private static let serverReadyTimeout: TimeInterval = 90
    private static let serverReadyPollInterval: TimeInterval = 0.5
    /// Matches the critical `body { background-color: rgb(36, 36, 37); }` in
    /// `public/index.html` so top/bottom safe areas never flash bright white
    /// before the web document reports its active theme palette.
    private static let defaultWebCanvasColor = UIColor(
        red: 36.0 / 255.0,
        green: 36.0 / 255.0,
        blue: 37.0 / 255.0,
        alpha: 1.0
    )

    private let runtime = LukerRuntimeManager.shared
    private let bridge = LukerBridge()
    private let runtimeQueue = DispatchQueue(label: "com.luker.app.runtime-lifecycle")
    private var webView: WKWebView?
    private var webViewBottomConstraint: NSLayoutConstraint?
    private var statusBarStyle: UIStatusBarStyle = .default
    private let bottomSafeAreaBackdrop: UIView = {
        let view = UIView()
        view.translatesAutoresizingMaskIntoConstraints = false
        view.backgroundColor = .systemBackground
        return view
    }()
    private var isViewAppeared = false
    private var didAutoPresentInitialLiteSetup = false
    private var currentBootState: BootState = .startingRuntime

    private var isUnconfiguredLite: Bool {
        LukerBuildFlavor.isLite && !LukerEndpointConfig.shared.selection.hasConfiguredRemoteEndpoint
    }
    private struct ActiveJSDialogSession {
        let attemptID: UUID
        weak var host: UIViewController?
        weak var alert: UIAlertController?
        let cancel: () -> Void
        let rehost: () -> Void
    }

    private final class DownloadTempCleanupToken {
        private var fileURL: URL?

        init(fileURL: URL) {
            self.fileURL = fileURL
        }

        func cleanupNow() {
            guard let url = fileURL else { return }
            fileURL = nil
            LukerDownloadPolicy.cleanupDownloadDirectory(forFileURL: url)
        }

        deinit {
            cleanupNow()
        }
    }

    private final class JSDialogCompletion<Value> {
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

    private var bootGeneration = 0
    private var navigationFailureAlertShown = false
    private var popupViewController: LukerPopupWebViewController?
    private var activeMainJSDialogs: [UUID: ActiveJSDialogSession] = [:]

    // MARK: - HTTP authentication state

    private final class HttpAuthChallengeSession {
        let id = UUID()
        let key: String
        let host: String
        let port: Int
        let realm: String
        let prefill: LukerHttpAuthCredentials?
        let belongsToPopup: Bool
        weak var presenter: UIViewController?
        weak var popupOwner: LukerPopupWebViewController?
        weak var presentedHost: UIViewController?
        weak var presentedAlert: UIAlertController?
        var presentationID: UUID?
        private var completionHandler: ((URLSession.AuthChallengeDisposition, URLCredential?) -> Void)?
        var onImplicitCancel: (() -> Void)?

        var isResolved: Bool {
            completionHandler == nil
        }

        init(
            key: String,
            host: String,
            port: Int,
            realm: String,
            prefill: LukerHttpAuthCredentials?,
            presenter: UIViewController?,
            popupOwner: LukerPopupWebViewController?,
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

        @discardableResult
        func resolve(
            _ disposition: URLSession.AuthChallengeDisposition,
            credential: URLCredential? = nil
        ) -> Bool {
            guard let handler = completionHandler else { return false }
            completionHandler = nil
            onImplicitCancel = nil
            handler(disposition, credential)
            return true
        }

        deinit {
            guard let handler = completionHandler else { return }
            completionHandler = nil
            let notify = onImplicitCancel
            onImplicitCancel = nil
            handler(.cancelAuthenticationChallenge, nil)
            if let notify {
                if Thread.isMainThread {
                    notify()
                } else {
                    DispatchQueue.main.async(execute: notify)
                }
            }
        }
    }

    private static let httpAuthMethods: Set<String> = [
        NSURLAuthenticationMethodHTTPBasic,
        NSURLAuthenticationMethodHTTPDigest,
    ]
    private static let httpAuthDialogRetryInterval: TimeInterval = 0.5

    private var recentHttpAuthAttempts: [String: LukerHttpAuthCredentials] = [:]
    private var pendingHttpAuthChallenges: [HttpAuthChallengeSession] = []
    private weak var activeHttpAuthSession: HttpAuthChallengeSession?
    private var activeHttpAuthSessionID: UUID?
    private var httpAuthDialogVisible = false
    private var httpAuthRetryScheduled = false
    private var httpAuthWaitingOnTransition = false
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]
    private let handledFailedDownloads = NSHashTable<WKDownload>.weakObjects()
    private var safeModeTripped = false
    private var safeModeBanner: UIView?
    private var pendingCrashShown = false
    private var pendingCrashRetryCount = 0
    private var isExportingDiagnostics = false
    private var runtimePrepareTask: UIBackgroundTaskIdentifier = .invalid
    private var isViewTransitioning = false
    private var viewportSyncWorkItem: DispatchWorkItem?
    private var lastSyncedViewportSignature = ""
    private var needsReloadAfterBackgroundTermination = false
    private var needsForegroundRuntimeCheck = false
    private lazy var foregroundRecovery = LukerForegroundRecovery(
        notifyHostDidResume: { [weak self] in
            self?.runtime.notifyHostDidResume() ?? false
        },
        isServerReady: { [weak self] in
            self?.runtime.isServerReady() ?? false
        },
        isNodeRunning: { [weak self] in
            self?.runtime.isNodeRunning ?? false
        }
    )
    #if DEBUG
    private var didHandleLaunchEndpointArgument = false
    #endif

    private let statusStack: UIStackView = {
        let stack = UIStackView()
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        return stack
    }()

    private let spinner = UIActivityIndicatorView(style: .large)

    private let statusLabel: UILabel = {
        let label = UILabel()
        label.textAlignment = .center
        label.numberOfLines = 0
        label.font = .preferredFont(forTextStyle: .body)
        return label
    }()

    private let diagnosticsTextView: UITextView = {
        let textView = UITextView()
        textView.isEditable = false
        textView.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        textView.layer.borderColor = UIColor.separator.cgColor
        textView.layer.borderWidth = 1
        textView.layer.cornerRadius = 8
        return textView
    }()

    private let failureButtonsStack = UIStackView()
    private let setupEndpointButton: UIButton = {
        var config = UIButton.Configuration.filled()
        config.cornerStyle = .medium
        config.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 20, bottom: 10, trailing: 20)
        let button = UIButton(configuration: config)
        button.isHidden = true
        return button
    }()

    // MARK: - Lifecycle

    override func viewDidLoad() {
        super.viewDidLoad()
        LukerDownloadPolicy.sweepStaleDownloadsOnStartup()
        view.backgroundColor = .systemBackground
        bridge.presenter = self
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleOpenEndpointSettingsNotification),
            name: LukerDeepLinkRouter.openEndpointSettings,
            object: nil
        )
        configureConstraints()
        setBootState(.startingRuntime)
        startRuntime()
    }

    deinit {
        foregroundRecovery.cancel()
        viewportSyncWorkItem?.cancel()
        NotificationCenter.default.removeObserver(self)
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        statusBarStyle
    }

    #if compiler(>=6.4)
    @available(iOS 27.1, *)
    override var preferredVerticalBarBehavior: UIVerticalBarBehavior {
        .disabled
    }
    #endif

    override var keyCommands: [UIKeyCommand]? {
        let title = NSLocalizedString(
            LukerBuildFlavor.isLite ? "endpoint_lite_dialog_title" : "endpoint_dialog_title",
            comment: ""
        )
        let cmdShiftE = UIKeyCommand(
            title: title,
            action: #selector(showEndpointSettings),
            input: "e",
            modifierFlags: [.command, .shift]
        )
        let cmdComma = UIKeyCommand(
            title: title,
            action: #selector(showEndpointSettings),
            input: ",",
            modifierFlags: [.command]
        )
        return [cmdShiftE, cmdComma]
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        isViewAppeared = true
        #if DEBUG
        if !didHandleLaunchEndpointArgument,
           ProcessInfo.processInfo.arguments.contains("-LukerOpenEndpoint") {
            didHandleLaunchEndpointArgument = true
            presentEndpointSettings()
        }
        #endif
        schedulePendingEndpointSettingsIfReady()
        if case .needsEndpointSetup = currentBootState,
           !didAutoPresentInitialLiteSetup,
           presentedViewController == nil {
            didAutoPresentInitialLiteSetup = true
            presentEndpointSettings()
        }
        // Do not wait for the WebView: a crash loop that never reaches the
        // home page must still show the previous run's report and export path.
        showPendingCrashIfNeeded()
        presentNextHttpAuthDialog()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        isViewAppeared = false
    }

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        isViewTransitioning = true
        coordinator.animate(alongsideTransition: { [weak self] _ in
            guard let self else { return }
            self.reanchorPresentedPopover(for: size)
            self.updateWebViewBottomInset()
            self.view.layoutIfNeeded()
        }, completion: { [weak self] _ in
            guard let self else { return }
            self.isViewTransitioning = false
            self.scheduleViewportGeometrySync(force: true)
        })
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        updateWebViewBottomInset()
        guard !isViewTransitioning else { return }
        scheduleViewportGeometrySync(force: false)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateWebViewBottomInset()
        guard !isViewTransitioning else { return }
        reanchorPresentedPopover(for: view.bounds.size)
        scheduleViewportGeometrySync(force: false)
    }

    private func updateWebViewBottomInset() {
        let effectiveInset = LukerSafeAreaLayout.effectiveBottomInset(for: view.safeAreaInsets.bottom)
        if webViewBottomConstraint?.constant != -effectiveInset {
            webViewBottomConstraint?.constant = -effectiveInset
        }
    }

    private func scheduleViewportGeometrySync(force: Bool) {
        viewportSyncWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self, let webView = self.webView, !webView.isHidden else { return }
            let bounds = self.view.bounds.integral
            let insets = self.view.safeAreaInsets
            let sig = "\(Int(bounds.width))x\(Int(bounds.height))|\(Int(insets.top)),\(Int(insets.left)),\(Int(insets.bottom)),\(Int(insets.right))"
            if !force, sig == self.lastSyncedViewportSignature {
                return
            }
            self.lastSyncedViewportSignature = sig
            self.bridge.notifyViewportGeometryChanged(in: webView)
        }
        viewportSyncWorkItem = item
        // Coalesce consecutive Split View / fold-unfold layout passes before notifying WebKit.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06, execute: item)
    }

    private func reanchorPresentedPopover(for targetSize: CGSize) {
        if let popover = presentedViewController?.popoverPresentationController,
           popover.sourceView === view {
            popover.sourceRect = CGRect(
                x: targetSize.width * 0.5,
                y: targetSize.height * 0.5,
                width: 1,
                height: 1
            )
        }
    }

    func handleSceneWillEnterForeground() {
        needsForegroundRuntimeCheck = true
        handleForegroundResume()
    }

    func handleSceneDidBecomeActive() {
        schedulePendingEndpointSettingsIfReady()
        handleForegroundResume()
    }

    private func handleForegroundResume() {
        guard !isUnconfiguredLite else {
            needsReloadAfterBackgroundTermination = false
            needsForegroundRuntimeCheck = false
            return
        }
        let shouldReload = needsReloadAfterBackgroundTermination
        let shouldCheckRuntime = needsForegroundRuntimeCheck || shouldReload
        needsReloadAfterBackgroundTermination = false
        needsForegroundRuntimeCheck = false

        if !runtime.usesLocalRuntime {
            if shouldReload {
                loadCurrentEndpoint()
            } else if let webView, !webView.isHidden {
                bridge.setWebBackgroundState(false, in: webView)
            }
            return
        }

        if !shouldReload, let webView, !webView.isHidden {
            bridge.setWebBackgroundState(false, in: webView)
        }

        guard shouldCheckRuntime else { return }

        switch currentBootState {
        case .ready, .navigationFailed:
            recoverLocalRuntimeOnForeground(reloadPageWhenReady: shouldReload)
        case .startingRuntime, .waitingForServer, .needsEndpointSetup, .failed:
            break
        }
    }

    private func recoverLocalRuntimeOnForeground(reloadPageWhenReady: Bool) {
        let generation = bootGeneration
        foregroundRecovery.trigger(reloadPageWhenReady: reloadPageWhenReady) { [weak self] outcome in
            guard let self, generation == self.bootGeneration else { return }
            switch outcome {
            case .recoveredInPlace(let reloadedPage):
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "foreground runtime check ok reloadedPage=\(reloadedPage)"
                )
                if reloadedPage {
                    self.loadCurrentEndpoint()
                } else if case .navigationFailed = self.currentBootState {
                    self.loadCurrentEndpoint()
                } else if let webView = self.webView, !webView.isHidden {
                    self.bridge.setWebBackgroundState(false, in: webView)
                    webView.evaluateJavaScript(
                        "if (window.__lukerDelivery && !window.__lukerDelivery.isConnected()) { window.__lukerDelivery.forceReconnect('ios-foreground-ready'); }",
                        completionHandler: nil
                    )
                }
            case .restartedRuntime:
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "local server unreachable on foreground; restarting runtime"
                )
                self.setBootState(.startingRuntime)
                self.runtimeQueue.async { [weak self] in
                    self?.runtime.stopIfNeeded()
                    DispatchQueue.main.async { [weak self] in
                        guard let self, generation == self.bootGeneration else { return }
                        self.startRuntime(armWatchdog: false)
                    }
                }
            }
        }
    }

    func handleSceneDidEnterBackground() {
        if runtime.usesLocalRuntime {
            needsForegroundRuntimeCheck = true
        }
        guard !isUnconfiguredLite, let webView, !webView.isHidden else { return }
        bridge.setWebBackgroundState(true, in: webView)
    }

    private func configureConstraints() {
        statusStack.addArrangedSubview(spinner)
        statusStack.addArrangedSubview(statusLabel)
        statusStack.addArrangedSubview(diagnosticsTextView)
        diagnosticsTextView.isHidden = true

        setupEndpointButton.setTitle(NSLocalizedString("endpoint_configure_button", comment: ""), for: .normal)
        setupEndpointButton.addTarget(self, action: #selector(showEndpointSettings), for: .touchUpInside)
        statusStack.addArrangedSubview(setupEndpointButton)

        failureButtonsStack.axis = .horizontal
        failureButtonsStack.spacing = 16
        failureButtonsStack.alignment = .center
        let retryButton = UIButton(type: .system)
        retryButton.setTitle(NSLocalizedString("retry", comment: ""), for: .normal)
        retryButton.addTarget(self, action: #selector(retryFromFailure), for: .touchUpInside)
        let endpointButton = UIButton(type: .system)
        endpointButton.setTitle(NSLocalizedString("endpoint_settings", comment: ""), for: .normal)
        endpointButton.addTarget(self, action: #selector(showEndpointSettings), for: .touchUpInside)
        let diagnosticsButton = UIButton(type: .system)
        diagnosticsButton.setTitle(NSLocalizedString("diagnostics_export_bundle_short", comment: ""), for: .normal)
        diagnosticsButton.addTarget(self, action: #selector(shareDiagnostics), for: .touchUpInside)
        failureButtonsStack.addArrangedSubview(retryButton)
        failureButtonsStack.addArrangedSubview(endpointButton)
        failureButtonsStack.addArrangedSubview(diagnosticsButton)
        failureButtonsStack.isHidden = true
        statusStack.addArrangedSubview(failureButtonsStack)

        view.addSubview(statusStack)
        let preferredDiagWidth = diagnosticsTextView.widthAnchor.constraint(
            equalTo: view.safeAreaLayoutGuide.widthAnchor,
            multiplier: 0.88
        )
        preferredDiagWidth.priority = .defaultHigh
        let preferredDiagHeight = diagnosticsTextView.heightAnchor.constraint(
            equalTo: view.safeAreaLayoutGuide.heightAnchor,
            multiplier: 0.42
        )
        preferredDiagHeight.priority = .defaultHigh
        NSLayoutConstraint.activate([
            statusStack.centerXAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerXAnchor),
            statusStack.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
            statusStack.leadingAnchor.constraint(greaterThanOrEqualTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            view.safeAreaLayoutGuide.trailingAnchor.constraint(greaterThanOrEqualTo: statusStack.trailingAnchor, constant: 24),
            statusLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 520),
            preferredDiagWidth,
            preferredDiagHeight,
            diagnosticsTextView.widthAnchor.constraint(lessThanOrEqualToConstant: 640),
            diagnosticsTextView.heightAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.heightAnchor, multiplier: 0.5),
        ])
    }

    // MARK: - Boot flow

    private func startRuntime(armWatchdog: Bool = true) {
        foregroundRecovery.cancel()
        bootGeneration += 1
        let generation = bootGeneration

        if isUnconfiguredLite {
            LukerDebugTrail.shared.append(
                category: "native",
                text: "lite build awaiting initial endpoint configuration"
            )
            setBootState(.needsEndpointSetup)
            return
        }

        if !runtime.usesLocalRuntime {
            LukerDebugTrail.shared.append(
                category: "native",
                text: "custom endpoint mode url=\(runtime.serverURL.absoluteString)"
            )
            // A custom endpoint has no local service to wait for. Load it in the
            // web view and let the navigation callbacks report an unreachable
            // host through the failure page and alert.
            setBootState(.ready)
            return
        }

        guard !LukerBuildFlavor.isLite else { return }

        // Migrate pre-Files `Application Support/luker-data` into `Documents/`
        // before arming the boot watchdog or starting Node so `.luker-safe-mode.json`
        // never prematurely populates an empty `Documents/` directory.
        UIApplication.shared.isIdleTimerDisabled = true
        beginRuntimePrepareTask()
        runtimeQueue.async { [weak self] in
            guard let self else { return }
            let hadLegacyData = self.runtime.hasLegacyApplicationSupportData
            if hadLegacyData {
                DispatchQueue.main.async { [weak self] in
                    guard let self, generation == self.bootGeneration else { return }
                    guard case .startingRuntime = self.currentBootState else { return }
                    self.statusLabel.text = NSLocalizedString("migrating_data_directory", comment: "")
                }
            }

            do {
                _ = try self.runtime.migrateLegacyDataIfNeeded()
            } catch {
                let reason = error.localizedDescription.isEmpty
                    ? String(describing: error)
                    : error.localizedDescription
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "pre-watchdog legacy data migration failed: \(error)"
                )
                DispatchQueue.main.async { [weak self] in
                    guard let self, generation == self.bootGeneration else { return }
                    self.setBootState(.failed(reason: reason))
                }
                return
            }

            DispatchQueue.main.async { [weak self] in
                guard let self, generation == self.bootGeneration else { return }
                if hadLegacyData, case .startingRuntime = self.currentBootState {
                    self.statusLabel.text = NSLocalizedString("loading_runtime", comment: "")
                }
                if armWatchdog {
                    let watchdog = LukerBootWatchdog.shared.detectAndArm(dataRoot: self.runtime.dataRootURL)
                    self.safeModeTripped = watchdog.tripped
                    LukerDebugTrail.shared.append(
                        category: "native",
                        text: "boot watchdog armed tripped=\(watchdog.tripped) streak=\(watchdog.failedStreak)"
                    )
                }
                self.startLocalRuntimeAndWait(generation: generation)
            }
        }
    }

    private func startLocalRuntimeAndWait(generation: Int) {
        // Preparing the bundled service tree can take a while on the first
        // launch after an update. Keep the screen awake and hold a background
        // lease so auto-lock or a brief app switch does not terminate the copy.
        UIApplication.shared.isIdleTimerDisabled = true
        beginRuntimePrepareTask()
        runtimeQueue.async { [weak self] in
            let result = self?.runtime.startIfNeeded { copied, total in
                guard total > 0 else { return }
                let percent = min(100, Int((Double(copied) / Double(total)) * 100))
                DispatchQueue.main.async { [weak self] in
                    guard let self, generation == self.bootGeneration else { return }
                    guard case .startingRuntime = self.currentBootState else { return }
                    self.statusLabel.text = String(
                        format: NSLocalizedString("loading_runtime_progress", comment: ""),
                        percent
                    )
                }
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                guard generation == self.bootGeneration else { return }
                self.endRuntimePrepareTask()
                guard let result else { return }
                if result.ok {
                    LukerDebugTrail.shared.append(category: "native", text: "runtime start ok; waiting for server")
                    self.setBootState(.waitingForServer)
                    self.waitForServer(generation: generation)
                } else {
                    let reason = result.error ?? NSLocalizedString("runtime_failure_reason_unknown_error", comment: "")
                    LukerDebugTrail.shared.append(category: "native", text: "runtime start failed: \(reason)")
                    self.setBootState(.failed(reason: reason))
                }
            }
        }
    }

    private func beginRuntimePrepareTask() {
        guard runtimePrepareTask == .invalid else { return }
        runtimePrepareTask = UIApplication.shared.beginBackgroundTask(withName: "Luker runtime prepare") { [weak self] in
            DispatchQueue.main.async {
                self?.endRuntimePrepareTask()
            }
        }
    }

    private func endRuntimePrepareTask() {
        guard runtimePrepareTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(runtimePrepareTask)
        runtimePrepareTask = .invalid
    }

    private func waitForServer(generation: Int) {
        let deadline = Date().addingTimeInterval(Self.serverReadyTimeout)
        let startedAt = Date()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while Date() < deadline {
                guard let self else { return }
                if self.runtime.isServerReady() {
                    DispatchQueue.main.async { [weak self] in
                        guard let self, generation == self.bootGeneration else { return }
                        LukerDebugTrail.shared.append(
                            category: "native",
                            text: "server ready after \(String(format: "%.1f", Date().timeIntervalSince(startedAt)))s"
                        )
                        LukerBootWatchdog.shared.markBootSucceeded()
                        self.setBootState(.ready)
                        if self.safeModeTripped {
                            self.showSafeModeBanner()
                        }
                    }
                    return
                }
                // A local Node process that has already exited will never make
                // the port ready; report it instead of waiting out the deadline.
                if Date().timeIntervalSince(startedAt) > 2, !self.runtime.isNodeRunning {
                    let detail = self.runtime.collectDiagnostics()
                    LukerDebugTrail.shared.append(
                        category: "native",
                        text: "node exited before the server was ready\n\(detail)"
                    )
                    DispatchQueue.main.async { [weak self] in
                        guard let self, generation == self.bootGeneration else { return }
                        self.setBootState(.failed(
                            reason: NSLocalizedString("runtime_failure_reason_node_exited", comment: "")
                        ))
                    }
                    return
                }
                Thread.sleep(forTimeInterval: Self.serverReadyPollInterval)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self, generation == self.bootGeneration else { return }
                LukerDebugTrail.shared.append(category: "native", text: "server ready timeout")
                self.setBootState(.failed(reason: NSLocalizedString("loading_failed_timeout", comment: "")))
            }
        }
    }

    private func setBootState(_ state: BootState) {
        currentBootState = state
        switch state {
        case .needsEndpointSetup, .ready, .failed, .navigationFailed:
            UIApplication.shared.isIdleTimerDisabled = false
            endRuntimePrepareTask()
        case .startingRuntime, .waitingForServer:
            break
        }
        if case .ready = state {
            applyDefaultWebCanvasColor()
        } else {
            if LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .enteredNonReadyBootState) {
                dismissPopupWindow(animated: false, preserveHostDialogs: false)
                cancelMainJSDialogs()
            }
            resetSystemBarsAppearance()
        }
        switch state {
        case .needsEndpointSetup:
            spinner.stopAnimating()
            statusLabel.text = NSLocalizedString("endpoint_lite_setup_message", comment: "")
            diagnosticsTextView.isHidden = true
            failureButtonsStack.isHidden = true
            setupEndpointButton.isHidden = false
            webView?.isHidden = true
            statusStack.isHidden = false
        case .startingRuntime:
            spinner.startAnimating()
            statusLabel.text = NSLocalizedString("loading_runtime", comment: "")
            diagnosticsTextView.isHidden = true
            failureButtonsStack.isHidden = true
            setupEndpointButton.isHidden = true
            webView?.isHidden = true
            statusStack.isHidden = false
        case .waitingForServer:
            spinner.startAnimating()
            statusLabel.text = NSLocalizedString("loading_webview", comment: "")
            diagnosticsTextView.isHidden = true
            failureButtonsStack.isHidden = true
            setupEndpointButton.isHidden = true
            webView?.isHidden = true
            statusStack.isHidden = false
        case .failed(let reason):
            spinner.stopAnimating()
            statusLabel.text = String(
                format: NSLocalizedString("loading_failed_with_reason", comment: ""),
                reason
            )
            diagnosticsTextView.text = runtime.collectDiagnostics()
            diagnosticsTextView.isHidden = false
            failureButtonsStack.isHidden = false
            setupEndpointButton.isHidden = true
            webView?.isHidden = true
            statusStack.isHidden = false
        case .navigationFailed(let reason, _):
            spinner.stopAnimating()
            statusLabel.text = String(
                format: NSLocalizedString("navigation_failed_with_reason", comment: ""),
                reason
            )
            diagnosticsTextView.text = runtime.collectDiagnostics()
            diagnosticsTextView.isHidden = false
            failureButtonsStack.isHidden = false
            setupEndpointButton.isHidden = true
            webView?.isHidden = true
            statusStack.isHidden = false
        case .ready:
            spinner.stopAnimating()
            setupEndpointButton.isHidden = true
            statusStack.isHidden = true
            webView?.isHidden = false
            LukerDebugTrail.shared.append(category: "native", text: "interface ready")
            loadCurrentEndpoint()
            showPendingCrashIfNeeded()
        }
    }

    @objc private func retryBoot() {
        setBootState(.startingRuntime)
        startRuntime()
    }

    @objc private func retryFromFailure() {
        if case .navigationFailed = currentBootState {
            loadCurrentEndpoint()
        } else {
            retryBoot()
        }
    }

    @objc private func showEndpointSettings() {
        presentEndpointSettings()
    }

    @objc private func shareDiagnostics() {
        exportDiagnosticsBundle()
    }

    // MARK: - Web view

    private func loadCurrentEndpoint() {
        dismissPopupWindow(animated: false, preserveHostDialogs: false)
        cancelMainJSDialogs()
        guard !isUnconfiguredLite else {
            clearWebViewForEndpointSetup()
            setBootState(.needsEndpointSetup)
            return
        }
        statusStack.isHidden = true
        if let webView {
            webView.isHidden = false
            webView.load(URLRequest(url: runtime.serverURL))
        } else {
            installWebView()
        }
    }

    func reloadWebView() {
        dismissPopupWindow(animated: false, preserveHostDialogs: false)
        cancelMainJSDialogs()
        guard !isUnconfiguredLite else {
            clearWebViewForEndpointSetup()
            setBootState(.needsEndpointSetup)
            return
        }
        if let webView {
            webView.reload()
        } else {
            loadCurrentEndpoint()
        }
    }

    private func clearWebViewForEndpointSetup() {
        dismissPopupWindow(animated: false, preserveHostDialogs: false)
        cancelMainJSDialogs()
        cancelAllHttpAuthSessions()
        needsReloadAfterBackgroundTermination = false
        guard let webView else { return }
        webView.stopLoading()
        if webView.url?.absoluteString != "about:blank" {
            webView.load(URLRequest(url: URL(string: "about:blank")!))
        }
    }

    private func installWebView() {
        guard webView == nil, !isUnconfiguredLite else { return }
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        // Keep `javaScriptCanOpenWindowsAutomatically` at its default (`false`)
        // so user-triggered `window.open` reaches `WKUIDelegate` while scripts
        // cannot open unsolicited popups, matching Android and HarmonyOS.
        if #available(iOS 17.0, *) {
            configuration.preferences.inactiveSchedulingPolicy = .none
        }
        bridge.presenter = self
        bridge.install(into: configuration.userContentController)
        let webView = WKWebView(frame: .zero, configuration: configuration)
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        // Keep the web layer clear of the top cutout/status bar and Home
        // Indicator so custom CSS themes and third-party overlays never overlap
        // system chrome, while trimming excess portrait bottom safe area above
        // the Home Indicator so web theme padding does not double-stack.
        webView.underPageBackgroundColor = Self.defaultWebCanvasColor
        view.backgroundColor = Self.defaultWebCanvasColor
        bottomSafeAreaBackdrop.backgroundColor = Self.defaultWebCanvasColor
        view.addSubview(bottomSafeAreaBackdrop)
        view.addSubview(webView)
        let initialBottomInset = LukerSafeAreaLayout.effectiveBottomInset(for: view.safeAreaInsets.bottom)
        let webViewBottom = webView.bottomAnchor.constraint(
            equalTo: view.bottomAnchor,
            constant: -initialBottomInset
        )
        self.webViewBottomConstraint = webViewBottom
        NSLayoutConstraint.activate([
            bottomSafeAreaBackdrop.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            bottomSafeAreaBackdrop.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            bottomSafeAreaBackdrop.topAnchor.constraint(equalTo: webView.bottomAnchor),
            bottomSafeAreaBackdrop.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            webView.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webViewBottom,
        ])
        self.webView = webView
        LukerKeepAliveManager.shared.attachWebView(webView)
        webView.load(URLRequest(url: runtime.serverURL))
    }

    private func applyDefaultWebCanvasColor() {
        view.backgroundColor = Self.defaultWebCanvasColor
        bottomSafeAreaBackdrop.backgroundColor = Self.defaultWebCanvasColor
        webView?.underPageBackgroundColor = Self.defaultWebCanvasColor
        statusBarStyle = .lightContent
        setNeedsStatusBarAppearanceUpdate()
    }

    func applySystemBarsColor(top: UIColor, bottom: UIColor) {
        view.backgroundColor = top
        bottomSafeAreaBackdrop.backgroundColor = bottom
        webView?.underPageBackgroundColor = bottom
        var red: CGFloat = 0
        var green: CGFloat = 0
        var blue: CGFloat = 0
        var alpha: CGFloat = 0
        if top.getRed(&red, green: &green, blue: &blue, alpha: &alpha) {
            let luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue
            statusBarStyle = luma > 0.6 ? .darkContent : .lightContent
        } else {
            statusBarStyle = .default
        }
        setNeedsStatusBarAppearanceUpdate()
    }

    private func resetSystemBarsAppearance() {
        view.backgroundColor = .systemBackground
        bottomSafeAreaBackdrop.backgroundColor = .systemBackground
        webView?.underPageBackgroundColor = .systemBackground
        statusBarStyle = .default
        setNeedsStatusBarAppearanceUpdate()
    }

    // MARK: - Diagnostics UI

    func exportDiagnosticsBundle() {
        guard !isExportingDiagnostics else { return }
        isExportingDiagnostics = true
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            do {
                let zip = try LukerDiagnosticsCenter.shared.export()
                DispatchQueue.main.async {
                    self.isExportingDiagnostics = false
                    self.presentShareSheet(for: zip)
                }
            } catch {
                LukerDebugTrail.shared.append(category: "native", text: "diagnostics export failed: \(error)")
                DispatchQueue.main.async {
                    self.isExportingDiagnostics = false
                    self.showAlert(
                        title: NSLocalizedString("diagnostics_export_failed_title", comment: ""),
                        message: String(
                            format: NSLocalizedString("diagnostics_export_failed", comment: ""),
                            error.localizedDescription
                        )
                    )
                }
            }
        }
    }

    private func resumeDeferredDialogsAfterModalDismissal() {
        schedulePendingEndpointSettingsIfReady()
        showPendingCrashIfNeeded()
        presentNextHttpAuthDialog()
    }

    private func resumeDeferredDialogsWhenRootSettles(
        remainingDeferrals: Int = LukerModalTransitionPolicy.maxTransitionDeferrals
    ) {
        let step = LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
            hasActiveManagedPopup: popupViewController != nil,
            root: modalHostSnapshot(for: self),
            remainingDeferrals: remainingDeferrals
        )
        switch step {
        case .resumeNow:
            resumeDeferredDialogsAfterModalDismissal()
        case .waitForPresentedDismissal(let useCoordinator, let hopMainQueue):
            let coordinator = useCoordinator ? presentedViewController?.lukerActiveModalTransitionCoordinator : nil
            Self.lukerRunAfterTransition(
                on: coordinator,
                hopMainQueueAfterCoordinator: hopMainQueue
            ) { [weak self] in
                self?.resumeDeferredDialogsWhenRootSettles(remainingDeferrals: remainingDeferrals - 1)
            }
        case .waitForHostTransition(let useCoordinator):
            let coordinator = useCoordinator ? transitionCoordinator : nil
            Self.lukerRunAfterTransition(
                on: coordinator,
                hopMainQueueAfterCoordinator: coordinator != nil
            ) { [weak self] in
                self?.resumeDeferredDialogsWhenRootSettles(remainingDeferrals: remainingDeferrals - 1)
            }
        case .skip:
            break
        }
    }

    /// Presents a modal controller once any in-flight UIKit modal transition
    /// settles. `remainingDeferrals` bounds retries to `LukerModalTransitionPolicy.maxTransitionDeferrals`.
    private func presentModalWhenReady(
        preferredHost: UIViewController? = nil,
        remainingDeferrals: Int = LukerModalTransitionPolicy.maxTransitionDeferrals,
        suppressedDebugMessage: String,
        onSkipped: (() -> Void)? = nil,
        buildController: @escaping (UIViewController) -> UIViewController
    ) {
        let host = resolveModalPresentationHost(preferred: preferredHost)
        let step = modalPresentationStep(for: host, remainingDeferrals: remainingDeferrals)
        switch step {
        case .presentNow:
            let modal = buildController(host)
            host.present(modal, animated: true)
        case .waitForPresentedDismissal, .waitForHostTransition, .waitForRootPopupAttachment:
            scheduleAfterModalTransitionStep(step, targetHost: host) { [weak self, weak preferredHost] in
                guard let self else {
                    onSkipped?()
                    return
                }
                self.presentModalWhenReady(
                    preferredHost: preferredHost,
                    remainingDeferrals: remainingDeferrals - 1,
                    suppressedDebugMessage: suppressedDebugMessage,
                    onSkipped: onSkipped,
                    buildController: buildController
                )
            }
        case .abort:
            LukerDebugTrail.shared.append(category: "native", text: suppressedDebugMessage)
            onSkipped?()
        }
    }

    private func presentShareSheet(
        for url: URL,
        from presenter: UIViewController? = nil,
        cleanupToken: DownloadTempCleanupToken? = nil
    ) {
        let token = cleanupToken ?? (
            LukerDownloadPolicy.managedDownloadRunDirectory(forFileURL: url) != nil
                ? DownloadTempCleanupToken(fileURL: url)
                : nil
        )
        presentModalWhenReady(
            preferredHost: presenter,
            suppressedDebugMessage: "share sheet suppressed: modal presentation unavailable file=\(url.lastPathComponent)",
            onSkipped: {
                token?.cleanupNow()
            },
            buildController: { [weak self] host in
                let activity = UIActivityViewController(activityItems: [url], applicationActivities: nil)
                activity.completionWithItemsHandler = { [weak self] _, _, _, _ in
                    token?.cleanupNow()
                    self?.resumeDeferredDialogsAfterModalDismissal()
                }
                if let popover = activity.popoverPresentationController {
                    popover.sourceView = host.view
                    popover.permittedArrowDirections = []
                    popover.sourceRect = CGRect(
                        x: host.view.bounds.midX,
                        y: host.view.bounds.midY,
                        width: 1,
                        height: 1
                    )
                }
                return activity
            }
        )
    }

    private func showPendingCrashIfNeeded() {
        guard !pendingCrashShown else { return }
        guard view.window != nil else { return }
        guard canPresentModal(on: self), popupViewController == nil else {
            guard pendingCrashRetryCount < 20 else { return }
            pendingCrashRetryCount += 1
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                self?.showPendingCrashIfNeeded()
            }
            return
        }
        guard let crash = LukerDiagnosticsCenter.shared.takePendingCrash() else { return }
        pendingCrashShown = true
        let summary = String(crash.report.prefix(4000))
        let message = """
        \(NSLocalizedString("crash_report_dialog_intro", comment: ""))

        \(summary)
        """
        presentReportAlert(
            title: NSLocalizedString("crash_report_dialog_title", comment: ""),
            message: message
        )
    }

    private func presentReportAlert(title: String, message: String) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(
            title: NSLocalizedString("diagnostics_export_bundle", comment: ""),
            style: .default
        ) { [weak self] _ in
            self?.exportDiagnosticsBundle()
        })
        alert.addAction(UIAlertAction(
            title: NSLocalizedString("crash_dialog_close", comment: ""),
            style: .cancel
        ) { [weak self] _ in
            self?.resumeDeferredDialogsAfterModalDismissal()
        })
        alert.preferredAction = alert.actions.first
        present(alert, animated: true)
    }

    private func showAlert(title: String?, message: String?) {
        presentModalWhenReady(
            suppressedDebugMessage: "alert suppressed title=\(title ?? "") message=\(message ?? "")",
            onSkipped: { [weak self] in
                self?.resumeDeferredDialogsWhenRootSettles()
            },
            buildController: { [weak self] _ in
                let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: NSLocalizedString("close", comment: ""), style: .default) { [weak self] _ in
                    self?.resumeDeferredDialogsAfterModalDismissal()
                })
                return alert
            }
        )
    }

    private func showSafeModeBanner() {
        guard safeModeBanner == nil else { return }
        let label = UILabel()
        label.numberOfLines = 0
        label.font = .preferredFont(forTextStyle: .footnote)
        label.textColor = .label
        label.text = NSLocalizedString("safe_mode_tripped_toast", comment: "")
        label.backgroundColor = .secondarySystemBackground
        label.layer.cornerRadius = 10
        label.layer.masksToBounds = true
        label.textAlignment = .natural
        label.translatesAutoresizingMaskIntoConstraints = false

        let container = UIView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(label)
        view.addSubview(container)
        NSLayoutConstraint.activate([
            container.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            container.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
            container.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            label.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 12),
            label.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -12),
            label.topAnchor.constraint(equalTo: container.topAnchor, constant: 10),
            label.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -10),
        ])
        container.isUserInteractionEnabled = false
        safeModeBanner = container
        container.alpha = 0
        UIView.animate(withDuration: 0.25) {
            container.alpha = 1
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self, let banner = self.safeModeBanner else { return }
            UIView.animate(withDuration: 0.25, animations: {
                banner.alpha = 0
            }, completion: { _ in
                banner.removeFromSuperview()
                self.safeModeBanner = nil
            })
        }
    }

    // MARK: - Endpoint settings

    @objc private func handleOpenEndpointSettingsNotification() {
        schedulePendingEndpointSettingsIfReady()
    }

    private func presentPendingEndpointSettingsIfReady() {
        guard isViewAppeared,
              canPresentModal(on: self),
              popupViewController == nil else {
            return
        }
        guard LukerDeepLinkRouter.shared.consumePendingEndpointSettings() else {
            return
        }
        presentEndpointSettings()
    }

    private func schedulePendingEndpointSettingsIfReady(
        remainingDeferrals: Int = LukerModalTransitionPolicy.maxTransitionDeferrals
    ) {
        guard LukerDeepLinkRouter.shared.pendingEndpointSettings else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  LukerDeepLinkRouter.shared.pendingEndpointSettings,
                  self.isViewAppeared else {
                return
            }
            let step = LukerModalTransitionPolicy.decideDeferredDialogResumeStep(
                hasActiveManagedPopup: self.popupViewController != nil,
                root: self.modalHostSnapshot(for: self),
                remainingDeferrals: remainingDeferrals
            )
            switch step {
            case .resumeNow:
                self.presentPendingEndpointSettingsIfReady()
            case .waitForPresentedDismissal(let useCoordinator, let hopMainQueue):
                let coordinator = useCoordinator ? self.presentedViewController?.lukerActiveModalTransitionCoordinator : nil
                Self.lukerRunAfterTransition(
                    on: coordinator,
                    hopMainQueueAfterCoordinator: hopMainQueue
                ) { [weak self] in
                    self?.schedulePendingEndpointSettingsIfReady(remainingDeferrals: remainingDeferrals - 1)
                }
            case .waitForHostTransition(let useCoordinator):
                let coordinator = useCoordinator ? self.transitionCoordinator : nil
                Self.lukerRunAfterTransition(
                    on: coordinator,
                    hopMainQueueAfterCoordinator: coordinator != nil
                ) { [weak self] in
                    self?.schedulePendingEndpointSettingsIfReady(remainingDeferrals: remainingDeferrals - 1)
                }
            case .skip:
                break
            }
        }
    }

    func presentEndpointSettings() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.presentEndpointSettings()
            }
            return
        }
        guard isViewAppeared, viewIfLoaded?.window != nil else {
            LukerDeepLinkRouter.shared.markPendingEndpointSettings()
            return
        }
        guard canPresentModal(on: self), popupViewController == nil else {
            LukerDeepLinkRouter.shared.markPendingEndpointSettings()
            schedulePendingEndpointSettingsIfReady()
            return
        }
        _ = LukerDeepLinkRouter.shared.consumePendingEndpointSettings()
        let selection = LukerEndpointConfig.shared.selection
        let isLite = LukerBuildFlavor.isLite
        let alert = UIAlertController(
            title: NSLocalizedString(
                isLite ? "endpoint_lite_dialog_title" : "endpoint_dialog_title",
                comment: ""
            ),
            message: NSLocalizedString(
                isLite ? "endpoint_lite_dialog_message" : "endpoint_dialog_message",
                comment: ""
            ),
            preferredStyle: .alert
        )
        alert.addTextField { field in
            field.placeholder = NSLocalizedString("endpoint_dialog_hint", comment: "")
            field.text = selection.customBaseURL?.absoluteString
            field.keyboardType = .URL
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.clearButtonMode = .whileEditing
        }
        alert.addAction(UIAlertAction(
            title: NSLocalizedString("endpoint_dialog_save", comment: ""),
            style: .default
        ) { [weak self, weak alert] _ in
            let value = alert?.textFields?.first?.text ?? ""
            do {
                _ = try LukerEndpointConfig.shared.save(value)
                self?.applyEndpointChange()
            } catch {
                self?.showAlert(
                    title: NSLocalizedString("endpoint_invalid_url", comment: ""),
                    message: nil
                )
            }
        })
        if isLite {
            if selection.hasConfiguredRemoteEndpoint {
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("endpoint_lite_dialog_clear", comment: ""),
                    style: .destructive
                ) { [weak self] _ in
                    LukerEndpointConfig.shared.reset()
                    self?.applyEndpointChange()
                })
            }
        } else {
            alert.addAction(UIAlertAction(
                title: NSLocalizedString("endpoint_dialog_reset", comment: ""),
                style: .destructive
            ) { [weak self] _ in
                LukerEndpointConfig.shared.reset()
                self?.applyEndpointChange()
            })
        }
        alert.addAction(UIAlertAction(
            title: NSLocalizedString("cancel", comment: ""),
            style: .cancel
        ) { [weak self] _ in
            self?.resumeDeferredDialogsAfterModalDismissal()
        })
        present(alert, animated: true)
    }

    private func refreshEndpointShortcutSubtitle() {
        let bundleId = Bundle.main.bundleIdentifier
            ?? (LukerBuildFlavor.isLite ? "com.luker.app.lite" : "com.luker.app")
        let endpointShortcut = UIApplicationShortcutItem(
            type: bundleId + LukerDeepLinkRouter.endpointShortcutTypeSuffix,
            localizedTitle: NSLocalizedString("endpoint_shortcut_title", comment: ""),
            localizedSubtitle: LukerEndpointConfig.shared.selection.customBaseURL?.host,
            icon: UIApplicationShortcutIcon(systemImageName: "network")
        )
        UIApplication.shared.shortcutItems = [endpointShortcut]
    }

    // MARK: - In-app popup window

    private var activePresentationHost: UIViewController {
        if let popup = popupViewController,
           LukerModalTransitionPolicy.isPopupUsableHost(
               isBeingDismissed: popup.isBeingDismissed,
               isClosing: popup.isClosing
           ) {
            return popup
        }
        return self
    }

    private func canPresentModal(on host: UIViewController) -> Bool {
        modalHostSnapshot(for: host).canPresentImmediately
    }

    private func modalHostSnapshot(for host: UIViewController) -> LukerModalHostSnapshot {
        host.lukerModalHostSnapshot(isRootHost: host === self) { modal in
            (modal as? LukerPopupWebViewController)?.isClosing ?? false
        }
    }

    private func modalPresentationStep(
        for host: UIViewController,
        remainingDeferrals: Int
    ) -> LukerModalTransitionStep {
        let targetSnapshot = modalHostSnapshot(for: host)
        let rootSnapshot = (host === self) ? targetSnapshot : modalHostSnapshot(for: self)
        let isPendingPopup = (host !== self)
            && (host === popupViewController)
            && (host.presentingViewController == nil)
        let isTargetClosing = (host as? LukerPopupWebViewController)?.isClosing ?? false
        return LukerModalTransitionPolicy.decideModalPresentationStep(
            target: targetSnapshot,
            root: rootSnapshot,
            isPendingManagedPopup: isPendingPopup,
            isTargetClosing: isTargetClosing,
            remainingDeferrals: remainingDeferrals
        )
    }

    private func scheduleAfterModalTransitionStep(
        _ step: LukerModalTransitionStep,
        targetHost: UIViewController,
        _ retry: @escaping () -> Void
    ) {
        switch step {
        case .waitForPresentedDismissal(let useCoordinator, let hopMainQueue):
            let coordinator = useCoordinator ? targetHost.presentedViewController?.lukerActiveModalTransitionCoordinator : nil
            Self.lukerRunAfterTransition(
                on: coordinator,
                hopMainQueueAfterCoordinator: hopMainQueue,
                retry
            )
        case .waitForHostTransition(let useCoordinator):
            let coordinator = useCoordinator ? targetHost.transitionCoordinator : nil
            Self.lukerRunAfterTransition(
                on: coordinator,
                hopMainQueueAfterCoordinator: coordinator != nil,
                retry
            )
        case .waitForRootPopupAttachment(let usePresentedCoordinator, let useRootCoordinator):
            let coordinator: UIViewControllerTransitionCoordinator?
            if usePresentedCoordinator {
                coordinator = presentedViewController?.lukerActiveModalTransitionCoordinator
            } else if useRootCoordinator {
                coordinator = transitionCoordinator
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

    private func resolveModalPresentationHost(preferred presenter: UIViewController? = nil) -> UIViewController {
        if let presenter,
           presenter !== self,
           !presenter.isBeingDismissed {
            if let popup = presenter as? LukerPopupWebViewController {
                if popup === popupViewController,
                   LukerModalTransitionPolicy.isPopupUsableHost(
                       isBeingDismissed: popup.isBeingDismissed,
                       isClosing: popup.isClosing
                   ) {
                    return popup
                }
                return activePresentationHost
            }
            if presenter.viewIfLoaded?.window != nil,
               presenter.presentingViewController != nil {
                return presenter
            }
        }
        return activePresentationHost
    }

    private func dismissOrphanedAlert(
        _ alert: UIAlertController?,
        on host: UIViewController?,
        isHostClosing: Bool = false
    ) {
        Self.lukerDismissModalWhenReady(
            alert,
            on: host,
            isHostClosing: { [weak host] in
                isHostClosing || ((host as? LukerPopupWebViewController)?.isClosing ?? false)
            },
            onDismissed: { [weak self, weak host] in
                guard let self else { return }
                if let popup = host as? LukerPopupWebViewController {
                    guard !popup.isClosing, self.popupViewController === popup else { return }
                    self.resumeDeferredDialogsAfterModalDismissal()
                } else {
                    self.resumeDeferredDialogsWhenRootSettles()
                }
            }
        )
    }

    private func cancelMainJSDialogs(
        hostedBy host: UIViewController? = nil,
        isHostClosing: Bool = false
    ) {
        let entries = activeMainJSDialogs
        for (id, session) in entries {
            if let host {
                guard session.host === host else { continue }
            }
            activeMainJSDialogs.removeValue(forKey: id)
            dismissOrphanedAlert(session.alert, on: session.host, isHostClosing: isHostClosing)
            session.cancel()
        }
    }

    private func handleMainJSDialogs(
        forPopup popup: LukerPopupWebViewController,
        isPopupClosing: Bool,
        preserveHostDialogs: Bool
    ) {
        let entries = activeMainJSDialogs
        for (id, session) in entries {
            let disposition = LukerModalTransitionPolicy.mainJSDialogDisposition(
                isHostedOnPopup: session.host === popup,
                isPopupClosing: isPopupClosing,
                preserveHostDialogs: preserveHostDialogs
            )
            switch disposition {
            case .keepOnPopup:
                break
            case .rehostOnActiveHost:
                activeMainJSDialogs.removeValue(forKey: id)
                dismissOrphanedAlert(session.alert, on: session.host, isHostClosing: isPopupClosing)
                session.rehost()
            case .cancelDialog:
                activeMainJSDialogs.removeValue(forKey: id)
                dismissOrphanedAlert(session.alert, on: session.host, isHostClosing: isPopupClosing)
                session.cancel()
            }
        }
    }

    private func presentPopupWebView(_ popupWebView: WKWebView, initialURL: URL?) -> Bool {
        if let existing = popupViewController,
           LukerModalTransitionPolicy.canReuseManagedPopupHost(
               isCurrentManagedPopup: true,
               isPresentedOnRoot: presentedViewController === existing,
               isPendingAttachment: existing.presentingViewController == nil,
               isBeingDismissed: existing.isBeingDismissed,
               isClosing: existing.isClosing
           ) {
            existing.replaceWebView(popupWebView, initialURL: initialURL)
            handleMainJSDialogs(
                forPopup: existing,
                isPopupClosing: false,
                preserveHostDialogs: true
            )
            cancelHttpAuthChallenges(forPopup: existing, isPopupClosing: false)
            return true
        }

        weak var createdController: LukerPopupWebViewController?
        let controller = LukerPopupWebViewController(
            webView: popupWebView,
            initialURL: initialURL,
            hostRootController: self,
            onHttpAuthChallenge: { [weak self] challenge, presenter, completionHandler in
                guard let self else {
                    completionHandler(.cancelAuthenticationChallenge, nil)
                    return
                }
                self.handleHttpAuthChallenge(
                    challenge,
                    presenter: presenter,
                    popupOwner: presenter as? LukerPopupWebViewController,
                    completionHandler: completionHandler
                )
            },
            onDownload: { [weak self] download in
                download.delegate = self
            },
            onModalDismissed: { [weak self] in
                self?.resumeDeferredDialogsAfterModalDismissal()
            },
            onClosed: { [weak self] in
                guard let self else { return }
                if let createdController {
                    if self.popupViewController === createdController {
                        self.popupViewController = nil
                    }
                    self.handleMainJSDialogs(
                        forPopup: createdController,
                        isPopupClosing: true,
                        preserveHostDialogs: true
                    )
                    self.cancelHttpAuthChallenges(forPopup: createdController, isPopupClosing: true)
                }
                self.resumeDeferredDialogsWhenRootSettles()
            }
        )
        createdController = controller
        controller.loadViewIfNeeded()

        let initialStep = modalPresentationStep(
            for: self,
            remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals
        )
        switch initialStep {
        case .presentNow:
            popupViewController = controller
            present(controller, animated: true) { [weak self] in
                self?.presentNextHttpAuthDialog()
            }
            return true

        case .waitForPresentedDismissal, .waitForHostTransition, .waitForRootPopupAttachment:
            let previousPending = (popupViewController !== presentedViewController) ? popupViewController : nil
            popupViewController = controller
            previousPending?.closePopup(animated: false)
            scheduleAfterModalTransitionStep(initialStep, targetHost: self) { [weak self] in
                guard let self else {
                    controller.closePopup(animated: false)
                    return
                }
                self.attemptDeferredPopupPresentation(
                    controller,
                    remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals - 1
                )
            }
            return true

        case .abort:
            let reason = presentedViewController != nil
                ? "popup presentation skipped: another modal is active"
                : "popup presentation skipped: host cannot present modal"
            LukerDebugTrail.shared.append(category: "native", text: reason)
            controller.closePopup(animated: false)
            return false
        }
    }

    private func attemptDeferredPopupPresentation(
        _ controller: LukerPopupWebViewController,
        remainingDeferrals: Int
    ) {
        guard popupViewController === controller, !controller.isClosing else {
            controller.closePopup(animated: false)
            return
        }
        let step = modalPresentationStep(for: self, remainingDeferrals: remainingDeferrals)
        switch step {
        case .presentNow:
            present(controller, animated: true) { [weak self] in
                self?.presentNextHttpAuthDialog()
            }
        case .waitForPresentedDismissal, .waitForHostTransition, .waitForRootPopupAttachment:
            scheduleAfterModalTransitionStep(step, targetHost: self) { [weak self] in
                guard let self else {
                    controller.closePopup(animated: false)
                    return
                }
                self.attemptDeferredPopupPresentation(
                    controller,
                    remainingDeferrals: remainingDeferrals - 1
                )
            }
        case .abort:
            if popupViewController === controller {
                popupViewController = nil
            }
            LukerDebugTrail.shared.append(
                category: "native",
                text: "popup deferred presentation aborted: host unavailable"
            )
            controller.closePopup(animated: false)
        }
    }

    private func dismissPopupWindow(animated: Bool, preserveHostDialogs: Bool = true) {
        guard let popup = popupViewController else { return }
        popupViewController = nil
        if !preserveHostDialogs {
            handleMainJSDialogs(
                forPopup: popup,
                isPopupClosing: true,
                preserveHostDialogs: false
            )
        }
        popup.closePopup(animated: animated)
        if preserveHostDialogs {
            handleMainJSDialogs(
                forPopup: popup,
                isPopupClosing: true,
                preserveHostDialogs: true
            )
        }
        cancelHttpAuthChallenges(forPopup: popup, isPopupClosing: true)
    }

    func applyEndpointChange() {
        dismissPopupWindow(animated: false, preserveHostDialogs: false)
        cancelMainJSDialogs()
        cancelAllHttpAuthSessions()
        refreshEndpointShortcutSubtitle()
        LukerKeepAliveManager.shared.forceResetForProcessTermination()
        if isUnconfiguredLite {
            UIApplication.shared.isIdleTimerDisabled = false
            endRuntimePrepareTask()
            bootGeneration += 1
            clearWebViewForEndpointSetup()
            setBootState(.needsEndpointSetup)
            return
        }
        let usesLocal = runtime.usesLocalRuntime
        if usesLocal {
            setBootState(.startingRuntime)
            // The watchdog covers cold boots. An in-app switch must not arm it,
            // or a later relaunch within the window trips safe mode.
            startRuntime(armWatchdog: false)
            return
        }
        // A custom endpoint has no local preparation to keep awake.
        foregroundRecovery.cancel()
        UIApplication.shared.isIdleTimerDisabled = false
        endRuntimePrepareTask()
        bootGeneration += 1
        let generation = bootGeneration
        if LukerBuildFlavor.isLite || !runtime.isNodeRunning {
            needsReloadAfterBackgroundTermination = false
            setBootState(.ready)
            return
        }
        setBootState(.waitingForServer)
        runtimeQueue.async { [weak self] in
            self?.runtime.stopIfNeeded()
            DispatchQueue.main.async { [weak self] in
                guard let self, generation == self.bootGeneration else { return }
                self.needsReloadAfterBackgroundTermination = false
                self.setBootState(.ready)
            }
        }
    }

    // MARK: - HTTP authentication

    /// Answers an HTTP authentication challenge. Initial challenges
    /// (`previousFailureCount == 0`) reuse stored credentials silently;
    /// server rejections (`previousFailureCount > 0`) clear the store and
    /// prompt with the last attempted or stored pair prefilled.
    private func handleHttpAuthChallenge(
        _ challenge: URLAuthenticationChallenge,
        presenter: UIViewController? = nil,
        popupOwner: LukerPopupWebViewController? = nil,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let space = challenge.protectionSpace
        guard Self.httpAuthMethods.contains(space.authenticationMethod) else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        let host = space.host.trimmingCharacters(in: .whitespacesAndNewlines)
        let realm = (space.realm ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !host.isEmpty else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        let key = LukerHttpAuthStore.storageKey(host: host, port: space.port, realm: realm)
        let stored = LukerHttpAuthStore.shared.load(host: host, port: space.port, realm: realm)
        let lastAttempted = recentHttpAuthAttempts[key]
        let failedCredentials: LukerHttpAuthCredentials?
        if challenge.previousFailureCount > 0,
           let proposed = challenge.proposedCredential,
           proposed.hasPassword,
           let user = proposed.user,
           let password = proposed.password {
            failedCredentials = LukerHttpAuthCredentials(username: user, password: password)
        } else {
            failedCredentials = nil
        }

        switch LukerHttpAuthPolicy.decide(
            previousFailureCount: challenge.previousFailureCount,
            stored: stored,
            lastAttempted: lastAttempted,
            failedCredentials: failedCredentials
        ) {
        case .useStoredCredentials(let credentials):
            recentHttpAuthAttempts[key] = credentials
            LukerDebugTrail.shared.append(
                category: "native",
                text: "http auth using stored credentials host=\(host) port=\(space.port) realm=\(realm)"
            )
            completionHandler(
                .useCredential,
                URLCredential(user: credentials.username, password: credentials.password, persistence: .none)
            )
            return

        case .promptUser(let prefill, let clearStoredCredentials):
            if clearStoredCredentials {
                LukerHttpAuthStore.shared.clear(host: host, port: space.port, realm: realm)
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "http auth stored credentials rejected host=\(host) port=\(space.port) realm=\(realm)"
                )
            }
            pendingHttpAuthChallenges.append(HttpAuthChallengeSession(
                key: key,
                host: host,
                port: space.port,
                realm: realm,
                prefill: prefill,
                presenter: presenter,
                popupOwner: popupOwner,
                completionHandler: completionHandler
            ))
            presentNextHttpAuthDialog()
        }
    }

    private func presentNextHttpAuthDialog() {
        var validPending: [HttpAuthChallengeSession] = []
        var stalePopupChallenges: [HttpAuthChallengeSession] = []
        for item in pendingHttpAuthChallenges where !item.isResolved {
            if item.belongsToPopup {
                guard let owner = item.popupOwner,
                      owner === popupViewController,
                      LukerModalTransitionPolicy.isPopupUsableHost(
                          isBeingDismissed: owner.isBeingDismissed,
                          isClosing: owner.isClosing
                      ) else {
                    stalePopupChallenges.append(item)
                    continue
                }
            }
            validPending.append(item)
        }
        pendingHttpAuthChallenges = validPending
        for stale in stalePopupChallenges {
            stale.resolve(.cancelAuthenticationChallenge)
        }

        guard !httpAuthDialogVisible, let next = pendingHttpAuthChallenges.first else { return }
        let hostPresenter = resolveModalPresentationHost(preferred: next.presenter)
        let step = modalPresentationStep(for: hostPresenter, remainingDeferrals: 1)
        switch step {
        case .presentNow:
            break
        case .waitForPresentedDismissal, .waitForHostTransition, .waitForRootPopupAttachment:
            guard !httpAuthWaitingOnTransition else { return }
            httpAuthWaitingOnTransition = true
            scheduleAfterModalTransitionStep(step, targetHost: hostPresenter) { [weak self] in
                guard let self else { return }
                self.httpAuthWaitingOnTransition = false
                self.presentNextHttpAuthDialog()
            }
            return
        case .abort:
            guard !httpAuthRetryScheduled else { return }
            httpAuthRetryScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.httpAuthDialogRetryInterval) { [weak self] in
                guard let self else { return }
                self.httpAuthRetryScheduled = false
                self.presentNextHttpAuthDialog()
            }
            return
        }

        let pending = pendingHttpAuthChallenges.removeFirst()
        let sessionID = pending.id
        let presentationID = UUID()
        pending.presentationID = presentationID
        pending.presentedHost = hostPresenter
        activeHttpAuthSession = pending
        activeHttpAuthSessionID = sessionID
        httpAuthDialogVisible = true
        pending.onImplicitCancel = { [weak self] in
            guard let self, self.activeHttpAuthSessionID == sessionID else { return }
            self.activeHttpAuthSession = nil
            self.activeHttpAuthSessionID = nil
            self.httpAuthDialogVisible = false
            self.resumeDeferredDialogsAfterModalDismissal()
        }

        var lines = [NSLocalizedString("http_auth_dialog_message", comment: "")]
        lines.append(String(
            format: NSLocalizedString("http_auth_dialog_host", comment: ""),
            "\(pending.host):\(pending.port)"
        ))
        if !pending.realm.isEmpty {
            lines.append(String(
                format: NSLocalizedString("http_auth_dialog_realm", comment: ""),
                pending.realm
            ))
        }

        let alert = UIAlertController(
            title: NSLocalizedString("http_auth_dialog_title", comment: ""),
            message: lines.joined(separator: "\n\n"),
            preferredStyle: .alert
        )
        alert.addTextField { field in
            field.placeholder = NSLocalizedString("http_auth_dialog_username_hint", comment: "")
            field.text = pending.prefill?.username ?? ""
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
        }
        alert.addTextField { field in
            field.placeholder = NSLocalizedString("http_auth_dialog_password_hint", comment: "")
            field.text = pending.prefill?.password ?? ""
            field.isSecureTextEntry = true
        }
        alert.addAction(UIAlertAction(
            title: NSLocalizedString("http_auth_dialog_login", comment: ""),
            style: .default
        ) { [weak self, weak alert] _ in
            guard pending.presentationID == presentationID else { return }
            let credentials = LukerHttpAuthCredentials(
                username: alert?.textFields?.first?.text ?? "",
                password: alert?.textFields?.last?.text ?? ""
            )
            let credential = URLCredential(
                user: credentials.username,
                password: credentials.password,
                persistence: .none
            )
            guard pending.resolve(.useCredential, credential: credential) else { return }
            guard let self else { return }
            if self.activeHttpAuthSessionID == sessionID {
                self.activeHttpAuthSession = nil
                self.activeHttpAuthSessionID = nil
                self.httpAuthDialogVisible = false
            }
            LukerHttpAuthStore.shared.save(
                host: pending.host,
                port: pending.port,
                realm: pending.realm,
                credentials: credentials
            )
            self.recentHttpAuthAttempts[pending.key] = credentials
            LukerDebugTrail.shared.append(
                category: "native",
                text: "http auth credentials submitted host=\(pending.host) port=\(pending.port) realm=\(pending.realm)"
            )
            self.resolveQueuedHttpAuthChallenges(key: pending.key, credentials: credentials)
            self.resumeDeferredDialogsAfterModalDismissal()
        })
        alert.addAction(UIAlertAction(
            title: NSLocalizedString("cancel", comment: ""),
            style: .cancel
        ) { [weak self] _ in
            guard pending.presentationID == presentationID else { return }
            guard pending.resolve(.cancelAuthenticationChallenge) else { return }
            guard let self else { return }
            if self.activeHttpAuthSessionID == sessionID {
                self.activeHttpAuthSession = nil
                self.activeHttpAuthSessionID = nil
                self.httpAuthDialogVisible = false
            }
            self.cancelQueuedHttpAuthChallenges(key: pending.key)
            LukerDebugTrail.shared.append(
                category: "native",
                text: "http auth cancelled by the user host=\(pending.host) port=\(pending.port) realm=\(pending.realm)"
            )
            self.resumeDeferredDialogsAfterModalDismissal()
        })
        pending.presentedAlert = alert
        hostPresenter.present(alert, animated: true)
    }

    private func resolveQueuedHttpAuthChallenges(key: String, credentials: LukerHttpAuthCredentials) {
        let credential = URLCredential(
            user: credentials.username,
            password: credentials.password,
            persistence: .none
        )
        var remaining: [HttpAuthChallengeSession] = []
        var matching: [HttpAuthChallengeSession] = []
        for item in pendingHttpAuthChallenges where !item.isResolved {
            if item.key == key {
                matching.append(item)
            } else {
                remaining.append(item)
            }
        }
        pendingHttpAuthChallenges = remaining
        for item in matching {
            item.resolve(.useCredential, credential: credential)
        }
    }

    private func cancelQueuedHttpAuthChallenges(key: String) {
        var remaining: [HttpAuthChallengeSession] = []
        var matching: [HttpAuthChallengeSession] = []
        for item in pendingHttpAuthChallenges where !item.isResolved {
            if item.key == key {
                matching.append(item)
            } else {
                remaining.append(item)
            }
        }
        pendingHttpAuthChallenges = remaining
        for item in matching {
            item.resolve(.cancelAuthenticationChallenge)
        }
    }

    private func cancelPendingHttpAuthChallenges() {
        let pending = pendingHttpAuthChallenges
        pendingHttpAuthChallenges.removeAll()
        for item in pending {
            item.resolve(.cancelAuthenticationChallenge)
        }
    }

    private func cancelHttpAuthChallenges(
        forPopup popup: LukerPopupWebViewController,
        isPopupClosing: Bool = true
    ) {
        var needsNextDialogPresentation = false
        var activeToCancel: HttpAuthChallengeSession?
        if let active = activeHttpAuthSession, !active.isResolved {
            let disposition = LukerModalTransitionPolicy.activeAuthDispositionOnPopupTeardown(
                belongsToPopup: active.belongsToPopup,
                isOwnedByClosingPopup: active.popupOwner === popup,
                isHostedOnClosingPopup: active.presentedHost === popup,
                isPopupClosing: isPopupClosing
            )
            switch disposition {
            case .keepActive:
                break
            case .cancelChallenge:
                let alert = active.presentedAlert
                let host = active.presentedHost
                active.onImplicitCancel = nil
                active.presentationID = nil
                active.presentedAlert = nil
                active.presentedHost = nil
                activeHttpAuthSession = nil
                activeHttpAuthSessionID = nil
                httpAuthDialogVisible = false
                needsNextDialogPresentation = true
                activeToCancel = active
                dismissOrphanedAlert(alert, on: host, isHostClosing: isPopupClosing)
            case .requeueOnNextHost:
                let alert = active.presentedAlert
                let host = active.presentedHost
                active.onImplicitCancel = nil
                active.presentationID = nil
                active.presentedAlert = nil
                active.presentedHost = nil
                if active.presenter === popup {
                    active.presenter = nil
                }
                activeHttpAuthSession = nil
                activeHttpAuthSessionID = nil
                httpAuthDialogVisible = false
                needsNextDialogPresentation = true
                pendingHttpAuthChallenges.insert(active, at: 0)
                dismissOrphanedAlert(alert, on: host, isHostClosing: isPopupClosing)
            }
        }
        var remaining: [HttpAuthChallengeSession] = []
        var pendingToCancel: [HttpAuthChallengeSession] = []
        for item in pendingHttpAuthChallenges where !item.isResolved {
            if item.belongsToPopup && item.popupOwner === popup {
                pendingToCancel.append(item)
            } else {
                if isPopupClosing, item.presenter === popup {
                    item.presenter = nil
                }
                remaining.append(item)
            }
        }
        pendingHttpAuthChallenges = remaining
        activeToCancel?.resolve(.cancelAuthenticationChallenge)
        for item in pendingToCancel {
            item.resolve(.cancelAuthenticationChallenge)
        }
        if needsNextDialogPresentation, !pendingHttpAuthChallenges.isEmpty {
            presentNextHttpAuthDialog()
        }
    }

    private func cancelAllHttpAuthSessions() {
        let active = activeHttpAuthSession
        let alert = active?.presentedAlert
        let host = active?.presentedHost
        active?.onImplicitCancel = nil
        active?.presentationID = nil
        active?.presentedAlert = nil
        active?.presentedHost = nil
        activeHttpAuthSession = nil
        activeHttpAuthSessionID = nil
        httpAuthDialogVisible = false

        dismissOrphanedAlert(alert, on: host)
        active?.resolve(.cancelAuthenticationChallenge)
        cancelPendingHttpAuthChallenges()
    }

    // MARK: - Navigation failure

    /// WebKit's legacy `WebKitErrorFrameLoadInterruptedByPolicyChange`. A
    /// navigation cancelled from `decidePolicyFor navigationResponse` reports
    /// `WebKitErrorDomain` code 102 instead of `NSURLErrorCancelled`.
    private static let webKitErrorDomain = "WebKitErrorDomain"
    private static let frameLoadInterruptedByPolicyChange = 102

    private func handleNavigationFailure(_ error: Error, url: URL?) {
        if case .needsEndpointSetup = currentBootState {
            return
        }
        guard !isUnconfiguredLite else {
            clearWebViewForEndpointSetup()
            setBootState(.needsEndpointSetup)
            return
        }
        let nsError = error as NSError
        if nsError.code == NSURLErrorCancelled {
            return
        }
        if nsError.domain == Self.webKitErrorDomain, nsError.code == Self.frameLoadInterruptedByPolicyChange {
            return
        }
        // A provisional failure has no committed web view URL; the endpoint
        // being loaded is the URL the alert and the failure page describe.
        let failureURL = url ?? runtime.serverURL
        setBootState(.navigationFailed(reason: error.localizedDescription, url: failureURL))
        presentNavigationFailureAlert(url: failureURL)
    }

    private func presentNavigationFailureAlert(url: URL?) {
        guard !runtime.usesLocalRuntime, !isUnconfiguredLite else { return }
        guard !navigationFailureAlertShown else { return }
        navigationFailureAlertShown = true
        presentModalWhenReady(
            preferredHost: self,
            suppressedDebugMessage: "endpoint failure alert suppressed: modal presentation unavailable",
            onSkipped: { [weak self] in
                self?.navigationFailureAlertShown = false
            },
            buildController: { [weak self] _ in
                let alert = UIAlertController(
                    title: NSLocalizedString("endpoint_failure_title", comment: ""),
                    message: String(
                        format: NSLocalizedString("endpoint_failure_message", comment: ""),
                        url?.absoluteString ?? ""
                    ),
                    preferredStyle: .alert
                )
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("endpoint_failure_switch", comment: ""),
                    style: .default
                ) { [weak self] _ in
                    DispatchQueue.main.async { [weak self] in
                        self?.presentEndpointSettings()
                    }
                })
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("endpoint_failure_retry", comment: ""),
                    style: .default
                ) { [weak self] _ in
                    self?.loadCurrentEndpoint()
                    self?.schedulePendingEndpointSettingsIfReady()
                })
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("endpoint_failure_cancel", comment: ""),
                    style: .cancel
                ) { [weak self] _ in
                    self?.resumeDeferredDialogsAfterModalDismissal()
                })
                return alert
            }
        )
    }
}

// MARK: - WKNavigationDelegate

extension ViewController: WKNavigationDelegate {
    /// Mirrors the Android external link policy: a top-level `http` or `https`
    /// navigation to another origin goes to the system browser; subframes and
    /// every non-network scheme stay inside the app.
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

        // New-window requests (`target="_blank"`, `<form target="_blank">`,
        // `window.open`) are routed once in `WKUIDelegate.webView(_:createWebViewWith:for:windowFeatures:)`.
        if navigationAction.targetFrame == nil {
            decisionHandler(.allow, preferences)
            return
        }

        // A subframe belongs to the page that hosts it. Inline frames routinely
        // navigate to `about:srcdoc`, `about:blank` and `blob:` URLs, none of
        // which can leave the app.
        if let targetFrame = navigationAction.targetFrame, !targetFrame.isMainFrame {
            decisionHandler(.allow, preferences)
            return
        }

        let url = navigationAction.request.url
        let route = LukerExternalLinkPolicy.routeTopLevelNavigation(
            url: url,
            currentURL: webView.url,
            appOrigin: LukerExternalLinkPolicy.origin(of: runtime.serverURL),
            openExternally: LukerExternalLinkSettings.shared.openExternally
        )

        switch route {
        case .inApp, .popup:
            decisionHandler(.allow, preferences)
        case .systemBrowser:
            if let url {
                UIApplication.shared.open(url)
            }
            decisionHandler(.cancel, preferences)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if navigationResponse.isForMainFrame,
           let response = navigationResponse.response as? HTTPURLResponse,
           response.statusCode == 404 || (500...599).contains(response.statusCode) {
            decisionHandler(.cancel)
            let url = navigationResponse.response.url
            setBootState(.navigationFailed(reason: "HTTP \(response.statusCode)", url: url))
            presentNavigationFailureAlert(url: url)
            return
        }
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
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        dismissPopupWindow(animated: false, preserveHostDialogs: false)
        cancelMainJSDialogs()
        cancelAllHttpAuthSessions()
        LukerKeepAliveManager.shared.forceResetForProcessTermination()
        if case .needsEndpointSetup = currentBootState {
            clearWebViewForEndpointSetup()
            return
        }
        if isUnconfiguredLite {
            clearWebViewForEndpointSetup()
            setBootState(.needsEndpointSetup)
            return
        }
        let url = webView.url?.absoluteString
        let crash = LukerDiagnosticsCenter.shared.recordWebViewCrash(url: url, didCrash: false)

        // Recover cleanly when iOS reclaims WebContent in the background or
        // while a modal sheet is open instead of stranding an invisible alert.
        if UIApplication.shared.applicationState != .active {
            needsReloadAfterBackgroundTermination = true
            return
        }

        let message = """
        \(NSLocalizedString("webview_crash_dialog_intro", comment: ""))

        \(String(crash.report.prefix(2000)))
        """
        presentModalWhenReady(
            preferredHost: self,
            suppressedDebugMessage: "webview crash alert suppressed: modal presentation unavailable",
            onSkipped: { [weak self] in
                self?.loadCurrentEndpoint()
                self?.resumeDeferredDialogsWhenRootSettles()
            },
            buildController: { [weak self] _ in
                let alert = UIAlertController(
                    title: NSLocalizedString("webview_crash_dialog_title", comment: ""),
                    message: message,
                    preferredStyle: .alert
                )
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("diagnostics_export_bundle", comment: ""),
                    style: .default
                ) { [weak self] _ in
                    guard let self else { return }
                    self.loadCurrentEndpoint()
                    self.exportDiagnosticsBundle()
                })
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("crash_dialog_close", comment: ""),
                    style: .cancel
                ) { [weak self] _ in
                    self?.loadCurrentEndpoint()
                    self?.resumeDeferredDialogsAfterModalDismissal()
                })
                alert.preferredAction = alert.actions.first
                return alert
            }
        )
    }

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        handleHttpAuthChallenge(challenge, completionHandler: completionHandler)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didStartProvisional) {
            dismissPopupWindow(animated: false, preserveHostDialogs: false)
        }
        navigationFailureAlertShown = false
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didCommitDocument) {
            dismissPopupWindow(animated: false, preserveHostDialogs: false)
            cancelMainJSDialogs()
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if case .needsEndpointSetup = currentBootState {
            return
        }
        navigationFailureAlertShown = false
        LukerDebugTrail.shared.append(category: "native", text: "navigation finished url=\(webView.url?.absoluteString ?? "<none>")")
        if case .navigationFailed = currentBootState {
            statusStack.isHidden = true
            webView.isHidden = false
            currentBootState = .ready
            applyDefaultWebCanvasColor()
            showPendingCrashIfNeeded()
            if safeModeTripped {
                showSafeModeBanner()
            }
        } else if case .waitingForServer = currentBootState {
            currentBootState = .ready
        }
        #if DEBUG
        LukerDebugSmoke.runCrashTestIfRequested()
        LukerDebugSmoke.runExceptionTestIfRequested()
        LukerDebugSmoke.runIfRequested(webView: webView)
        #endif
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        LukerDebugTrail.shared.append(category: "native", text: "navigation failed url=\(webView.url?.absoluteString ?? "<none>") error=\(error)")
        handleNavigationFailure(error, url: webView.url)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsError = error as NSError
        let failingURL = (error as? URLError)?.failingURL
            ?? (nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL)
            ?? (nsError.userInfo[NSURLErrorFailingURLStringErrorKey] as? String).flatMap(URL.init(string:))
            ?? webView.url
        LukerDebugTrail.shared.append(
            category: "native",
            text: "provisional navigation failed url=\(failingURL?.absoluteString ?? "<none>") error=\(error)"
        )
        handleNavigationFailure(error, url: failingURL)
    }
}

// MARK: - LukerBridgePresenter

extension ViewController: LukerBridgePresenter {}

// MARK: - WKDownloadDelegate

extension ViewController: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        handleHttpAuthChallenge(
            challenge,
            presenter: activePresentationHost,
            completionHandler: completionHandler
        )
    }

    private func markDownloadFailureHandled(_ download: WKDownload) {
        handledFailedDownloads.add(download)
    }

    private func consumeDownloadFailureHandled(_ download: WKDownload) -> Bool {
        guard handledFailedDownloads.contains(download) else { return false }
        handledFailedDownloads.remove(download)
        return true
    }

    private func presentDownloadFailureAlert(preferredHost: UIViewController?) {
        presentModalWhenReady(
            preferredHost: preferredHost,
            suppressedDebugMessage: "download failure alert suppressed: modal presentation unavailable",
            buildController: { [weak self] _ in
                let alert = UIAlertController(
                    title: nil,
                    message: NSLocalizedString("download_failed", comment: ""),
                    preferredStyle: .alert
                )
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("close", comment: ""),
                    style: .cancel
                ) { [weak self] _ in
                    self?.resumeDeferredDialogsAfterModalDismissal()
                })
                return alert
            }
        )
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let preferredHost = activePresentationHost
        if !LukerDownloadPolicy.shouldAcceptDownloadResponse(response) {
            markDownloadFailureHandled(download)
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? -1
            let urlText = response.url?.absoluteString ?? "<none>"
            LukerDebugTrail.shared.append(
                category: "native",
                text: "download rejected status=\(statusCode) url=\(urlText)"
            )
            completionHandler(nil)
            presentDownloadFailureAlert(preferredHost: preferredHost)
            return
        }
        let filename = LukerDownloadPolicy.sanitizeSuggestedFilename(
            suggestedFilename,
            fallback: NSLocalizedString("download_saved_fallback_name", comment: "")
        )
        let runDirectory = LukerDownloadPolicy.makeDownloadRunDirectory()
        do {
            try FileManager.default.createDirectory(at: runDirectory, withIntermediateDirectories: true)
        } catch {
            markDownloadFailureHandled(download)
            LukerDebugTrail.shared.append(
                category: "native",
                text: "download destination directory creation failed error=\(error)"
            )
            completionHandler(nil)
            presentDownloadFailureAlert(preferredHost: preferredHost)
            return
        }
        let destination = runDirectory.appendingPathComponent(filename, isDirectory: false)
        downloadDestinations[ObjectIdentifier(download)] = destination
        LukerDebugTrail.shared.append(
            category: "native",
            text: "download started file=\(filename)"
        )
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let fileURL = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let cleanupToken = DownloadTempCleanupToken(fileURL: fileURL)
        LukerDebugTrail.shared.append(
            category: "native",
            text: "download finished file=\(fileURL.lastPathComponent)"
        )
        presentModalWhenReady(
            preferredHost: activePresentationHost,
            suppressedDebugMessage: "download completion alert suppressed: modal presentation unavailable file=\(fileURL.lastPathComponent)",
            onSkipped: {
                cleanupToken.cleanupNow()
            },
            buildController: { [weak self] host in
                let alert = UIAlertController(
                    title: nil,
                    message: String(format: NSLocalizedString("download_saved", comment: ""), fileURL.lastPathComponent),
                    preferredStyle: .alert
                )
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("download_share", comment: ""),
                    style: .default
                ) { [weak self, weak host] _ in
                    guard let self else {
                        cleanupToken.cleanupNow()
                        return
                    }
                    self.presentShareSheet(for: fileURL, from: host, cleanupToken: cleanupToken)
                })
                alert.addAction(UIAlertAction(
                    title: NSLocalizedString("close", comment: ""),
                    style: .cancel
                ) { [weak self] _ in
                    cleanupToken.cleanupNow()
                    self?.resumeDeferredDialogsAfterModalDismissal()
                })
                return alert
            }
        )
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let fileURL = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) {
            LukerDownloadPolicy.cleanupDownloadDirectory(forFileURL: fileURL)
        }
        LukerDebugTrail.shared.append(
            category: "native",
            text: "download failed error=\(error)"
        )
        if consumeDownloadFailureHandled(download) {
            return
        }
        presentDownloadFailureAlert(preferredHost: activePresentationHost)
    }
}

// MARK: - WKUIDelegate

extension ViewController: WKUIDelegate {
    /// Routes page-initiated new windows (`window.open`, `target="_blank"`,
    /// `<form target="_blank">`) identically to Android and HarmonyOS:
    /// feature-bearing popups and POST requests always open in a dedicated
    /// in-app dialog; other requests obey the external-link toggle and still
    /// use an in-app dialog when kept in the app so the main WebView and
    /// `window.opener` survive intact.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        let url = navigationAction.request.url
        let route = LukerExternalLinkPolicy.routeNewWindow(
            url: url,
            hasWindowFeatures: LukerExternalLinkPolicy.hasWindowFeatures(windowFeatures),
            isPostRequest: LukerExternalLinkPolicy.isPostNavigationRequest(navigationAction.request),
            appOrigin: LukerExternalLinkPolicy.origin(of: runtime.serverURL),
            openExternally: LukerExternalLinkSettings.shared.openExternally
        )

        switch route {
        case .systemBrowser:
            if let url {
                UIApplication.shared.open(url)
            }
            return nil
        case .popup, .inApp:
            // Isolate external popups from the app's native JS bridge while
            // keeping WebKit's shared process/session configuration so
            // `window.opener`, `postMessage`, cookies, and `window.close()`
            // keep working.
            configuration.userContentController = WKUserContentController()
            configuration.allowsInlineMediaPlayback = true
            configuration.ignoresViewportScaleLimits = true

            let popupWebView = WKWebView(frame: .zero, configuration: configuration)
            if #available(iOS 16.4, *) {
                popupWebView.isInspectable = true
            }
            popupWebView.allowsBackForwardNavigationGestures = true
            guard presentPopupWebView(popupWebView, initialURL: url) else {
                return nil
            }
            return popupWebView
        }
    }

    @available(iOS 15.0, *)
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        let activeEndpointURL = LukerEndpointConfig.shared.selection.reportedBaseURLString.isEmpty
            ? nil
            : runtime.serverURL
        let frameOrigin = frame.securityOrigin
        let allowed = LukerMediaPermissionPolicy.shouldAllowCameraCapture(
            isMainFrame: frame.isMainFrame,
            topLevelURL: webView.url,
            originHost: origin.host,
            originPort: origin.port,
            originScheme: origin.protocol,
            frameOriginHost: frameOrigin.host,
            frameOriginPort: frameOrigin.port,
            frameOriginScheme: frameOrigin.protocol,
            activeEndpointURL: activeEndpointURL
        )
        guard allowed else {
            decisionHandler(.deny)
            return
        }
        decisionHandler(type == .camera ? .grant : .prompt)
    }

    /// JS alert()/confirm()/prompt() land here; show them natively so the web
    /// UI can use the same dialogs it uses on Android.
    private func presentMainJavaScriptDialog<Value>(
        in webView: WKWebView,
        cancelValue: Value,
        buildAlert: @escaping (JSDialogCompletion<Value>) -> UIAlertController,
        completionHandler: @escaping (Value) -> Void
    ) {
        let dialogID = UUID()
        let completion = JSDialogCompletion(
            cancelValue: cancelValue,
            handler: completionHandler,
            onFinish: { [weak self] in
                guard let self else { return }
                self.activeMainJSDialogs.removeValue(forKey: dialogID)
                self.resumeDeferredDialogsAfterModalDismissal()
            }
        )

        attemptMainJSDialogPresentation(
            for: webView,
            dialogID: dialogID,
            completion: completion,
            buildAlert: buildAlert,
            remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals,
            isDeferredRetry: false
        )
    }

    private func attemptMainJSDialogPresentation<Value>(
        for webView: WKWebView,
        dialogID: UUID,
        attemptID: UUID = UUID(),
        completion: JSDialogCompletion<Value>,
        buildAlert: @escaping (JSDialogCompletion<Value>) -> UIAlertController,
        remainingDeferrals: Int,
        isDeferredRetry: Bool
    ) {
        guard !completion.isCompleted else { return }
        if isDeferredRetry {
            guard activeMainJSDialogs[dialogID]?.attemptID == attemptID else {
                return
            }
            activeMainJSDialogs.removeValue(forKey: dialogID)
        }
        guard self.webView === webView else {
            completion.cancel()
            return
        }

        let rehostAction: () -> Void = { [weak self, weak webView] in
            guard let self, let webView else {
                completion.cancel()
                return
            }
            self.attemptMainJSDialogPresentation(
                for: webView,
                dialogID: dialogID,
                completion: completion,
                buildAlert: buildAlert,
                remainingDeferrals: LukerModalTransitionPolicy.maxTransitionDeferrals,
                isDeferredRetry: false
            )
        }

        let host = activePresentationHost
        let step = modalPresentationStep(for: host, remainingDeferrals: remainingDeferrals)
        switch step {
        case .presentNow:
            let alert = buildAlert(completion)
            activeMainJSDialogs[dialogID] = ActiveJSDialogSession(
                attemptID: attemptID,
                host: host,
                alert: alert,
                cancel: { [weak completion] in
                    completion?.cancel()
                },
                rehost: rehostAction
            )
            host.present(alert, animated: true)

        case .waitForPresentedDismissal, .waitForHostTransition, .waitForRootPopupAttachment:
            activeMainJSDialogs[dialogID] = ActiveJSDialogSession(
                attemptID: attemptID,
                host: host,
                cancel: { [weak completion] in
                    completion?.cancel()
                },
                rehost: rehostAction
            )
            scheduleAfterModalTransitionStep(step, targetHost: host) { [weak self, weak webView] in
                guard let self, let webView else {
                    completion.cancel()
                    return
                }
                self.attemptMainJSDialogPresentation(
                    for: webView,
                    dialogID: dialogID,
                    attemptID: attemptID,
                    completion: completion,
                    buildAlert: buildAlert,
                    remainingDeferrals: remainingDeferrals - 1,
                    isDeferredRetry: true
                )
            }

        case .abort:
            LukerDebugTrail.shared.append(
                category: "native",
                text: "js dialog suppressed: modal presentation unavailable"
            )
            completion.cancel()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        presentMainJavaScriptDialog(
            in: webView,
            cancelValue: (),
            buildAlert: { completion in
                let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: NSLocalizedString("close", comment: ""), style: .default) { _ in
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
        presentMainJavaScriptDialog(
            in: webView,
            cancelValue: false,
            buildAlert: { completion in
                let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: NSLocalizedString("ok", comment: ""), style: .default) { _ in
                    completion.complete(true)
                })
                alert.addAction(UIAlertAction(title: NSLocalizedString("cancel", comment: ""), style: .cancel) { _ in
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
        presentMainJavaScriptDialog(
            in: webView,
            cancelValue: nil,
            buildAlert: { completion in
                let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
                alert.addTextField { textField in
                    textField.text = defaultText
                }
                alert.addAction(UIAlertAction(title: NSLocalizedString("ok", comment: ""), style: .default) { [weak alert] _ in
                    completion.complete(alert?.textFields?.first?.text)
                })
                alert.addAction(UIAlertAction(title: NSLocalizedString("cancel", comment: ""), style: .cancel) { _ in
                    completion.complete(nil)
                })
                return alert
            },
            completionHandler: completionHandler
        )
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import UIKit
import WebKit

protocol LukerBridgePresenter: AnyObject {
    func presentEndpointSettings()
    func exportDiagnosticsBundle()
    func reloadWebView()
    func applyEndpointChange()
    func applySystemBarsColor(top: UIColor, bottom: UIColor)
}

private final class WeakBridgeScriptMessageHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var target: LukerBridge?

    init(target: LukerBridge) {
        self.target = target
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard let target else {
            replyHandler(nil, "bridge released")
            return
        }
        target.handleBridgeScriptMessage(message, replyHandler: replyHandler)
    }
}

private final class WeakConsoleScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: LukerBridge?

    init(target: LukerBridge) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.handleConsoleScriptMessage(message)
    }
}

/// Installs `window.LukerIOS`, the console capture hook, and minimal
/// background WebAudio keep-alive hooks into the WebView.
final class LukerBridge: NSObject {
    static let bridgeHandlerName = "lukerBridge"
    static let consoleHandlerName = "lukerConsole"

    weak var presenter: LukerBridgePresenter?

    func install(into userContentController: WKUserContentController) {
        userContentController.addScriptMessageHandler(
            WeakBridgeScriptMessageHandler(target: self),
            contentWorld: .page,
            name: Self.bridgeHandlerName
        )
        userContentController.add(
            WeakConsoleScriptMessageHandler(target: self),
            name: Self.consoleHandlerName
        )
        userContentController.addUserScript(WKUserScript(
            source: Self.bridgeScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        userContentController.addUserScript(WKUserScript(
            source: Self.webKeepAliveScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        userContentController.addUserScript(WKUserScript(
            source: Self.viewportSyncScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        userContentController.addUserScript(WKUserScript(
            source: Self.consoleScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
    }

    /// Dispatches a standard window resize event after multi-size viewport or
    /// safe-area geometry changes settle without altering page CSS rules.
    func notifyViewportGeometryChanged(in webView: WKWebView?) {
        guard let webView else { return }
        webView.evaluateJavaScript(
            "window.__lukerIOSViewportChanged && window.__lukerIOSViewportChanged();",
            completionHandler: nil
        )
    }

    /// Dispatches a native memory-pressure or health payload onto `window` as
    /// `luker:native-health` using JSON serialization.
    func notifyNativeHealth(_ payload: [String: Any], in webView: WKWebView?) {
        guard let webView else { return }
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let json = String(data: data, encoding: .utf8) else {
            LukerDebugTrail.shared.append(category: "native", text: "notifyNativeHealth skipped invalid JSON payload")
            return
        }
        let js = "window.dispatchEvent(new CustomEvent('luker:native-health', { detail: \(json) }));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func setWebBackgroundState(_ inBackground: Bool, in webView: WKWebView?) {
        guard let webView else { return }
        let flag = inBackground ? "true" : "false"
        let js = """
        (function() {
            const root = document.documentElement;
            if (root) {
                root.classList.toggle('luker-ios-background', \(flag));
            }
            if (typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                document.dispatchEvent(new CustomEvent('luker:backgroundchange', { detail: { inBackground: \(flag) } }));
            }
            const ka = window.__lukerIOSWebKeepAlive;
            if (ka) {
                if (\(flag)) {
                    if (typeof ka.onBackground === 'function') ka.onBackground();
                } else {
                    if (typeof ka.onForeground === 'function') ka.onForeground();
                }
            }
        })();
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - Message entrypoints

    fileprivate func handleBridgeScriptMessage(
        _ message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame else {
            replyHandler(nil, "unauthorized frame")
            return
        }
        guard !LukerEndpointConfig.shared.selection.reportedBaseURLString.isEmpty else {
            replyHandler(nil, "unauthorized origin")
            return
        }
        let activeEndpointURL = LukerRuntimeManager.shared.serverURL
        let origin = message.frameInfo.securityOrigin
        let allowed = LukerMediaPermissionPolicy.shouldAllowPrivilegedBridge(
            originHost: origin.host,
            port: origin.port,
            scheme: origin.protocol,
            activeEndpointURL: activeEndpointURL
        )
        guard allowed else {
            replyHandler(nil, "unauthorized origin")
            return
        }
        guard message.name == Self.bridgeHandlerName,
              let body = message.body as? [String: Any] else {
            replyHandler(nil, "invalid message")
            return
        }
        handleBridge(body, reply: replyHandler)
    }

    fileprivate func handleConsoleScriptMessage(_ message: WKScriptMessage) {
        guard message.name == Self.consoleHandlerName else { return }
        let body = message.body as? [String: Any] ?? [:]
        let level = body["level"] as? String ?? "LOG"
        let text = body["text"] as? String ?? ""
        let source = body["source"] as? String ?? ""
        LukerDebugTrail.shared.append(category: "webconsole", text: "\(level) \(source) \(text)")
    }

    // MARK: - Bridge

    private func handleBridge(_ body: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let method = body["method"] as? String else {
            reply(nil, "missing method")
            return
        }

        switch method {
        case "setGenerationActive":
            LukerKeepAliveManager.shared.setGenerationActive(body["active"] as? Bool ?? false)
            reply(nil, nil)

        case "updateGenerationStatus":
            LukerKeepAliveManager.shared.updateGenerationStatus(body)
            reply(nil, nil)

        case "reassertAudioMix":
            LukerKeepAliveManager.shared.handleWebAudioStateChanged()
            reply(nil, nil)

        case "notifyMessageFinished":
            let title = body["title"] as? String ?? "Luker"
            let text = body["body"] as? String ?? ""
            LukerNotificationManager.shared.notifyReplyReady(title: title, body: text)
            reply(nil, nil)

        case "requestNotificationPermission":
            LukerNotificationManager.shared.requestAuthorization { granted in
                reply(granted, nil)
            }

        case "getEndpoint":
            let selection = LukerEndpointConfig.shared.selection
            reply([
                "baseUrl": selection.reportedBaseURLString,
                "usesLocalRuntime": selection.usesLocalRuntime,
                "isLiteBuild": LukerBuildFlavor.isLite,
            ], nil)

        #if DEBUG
        case "setEndpoint":
            do {
                let saved = try LukerEndpointConfig.shared.save(body["value"] as? String)
                DispatchQueue.main.async { [weak self] in
                    self?.presenter?.applyEndpointChange()
                }
                reply([
                    "ok": true,
                    "baseUrl": (saved?.absoluteString as Any?) ?? NSNull(),
                    "restartRequired": false,
                ], nil)
            } catch {
                reply([
                    "ok": false,
                    "error": error.localizedDescription,
                ], nil)
            }
        #endif

        case "openEndpointSettings":
            DispatchQueue.main.async { [weak self] in
                if let presenter = self?.presenter {
                    presenter.presentEndpointSettings()
                } else {
                    LukerDeepLinkRouter.shared.requestEndpointSettings()
                }
            }
            reply(nil, nil)

        case "getDataDirectory":
            let runtime = LukerRuntimeManager.shared
            guard !LukerBuildFlavor.isLite, runtime.usesLocalRuntime else {
                reply([
                    "usesLocalRuntime": false,
                    "isLiteBuild": LukerBuildFlavor.isLite,
                    "canChoose": false,
                    "canOpen": false,
                ], nil)
                return
            }
            let path = runtime.dataRootURL.path
            Self.resolveDataDirectoryDisplayPath { displayPath in
                reply([
                    "path": path,
                    "displayPath": displayPath,
                    "usesLocalRuntime": true,
                    "isLiteBuild": false,
                    "canChoose": false,
                    "canOpen": true,
                ], nil)
            }

        case "openDataDirectory":
            let runtime = LukerRuntimeManager.shared
            guard !LukerBuildFlavor.isLite,
                  runtime.usesLocalRuntime,
                  let sharedURL = LukerDataDirectoryMigration.sharedDocumentsURL(for: runtime.dataRootURL) else {
                reply([
                    "ok": false,
                    "error": NSLocalizedString("data_directory_open_failed", comment: ""),
                ], nil)
                return
            }
            DispatchQueue.main.async {
                UIApplication.shared.open(sharedURL, options: [:]) { success in
                    if success {
                        reply(["ok": true], nil)
                    } else {
                        reply([
                            "ok": false,
                            "error": NSLocalizedString("data_directory_open_failed", comment: ""),
                        ], nil)
                    }
                }
            }

        case "reloadWebView":
            DispatchQueue.main.async { [weak self] in
                self?.presenter?.reloadWebView()
            }
            reply(nil, nil)

        case "pushDebugTrail":
            let category = body["category"] as? String ?? "web"
            let text = body["text"] as? String ?? ""
            // Bounded to 8000 characters to match LukerDebugTrail's per-line diagnostics cap.
            LukerDebugTrail.shared.append(category: category, text: String(text.prefix(8000)))
            reply(nil, nil)

        case "writeStartupDiagnostics":
            let json = body["json"] as? String ?? ""
            LukerStartupDiagnostics.shared.write(json)
            reply(nil, nil)

        case "exportDiagnosticsBundle":
            DispatchQueue.main.async { [weak self] in
                self?.presenter?.exportDiagnosticsBundle()
            }
            reply(nil, nil)

        case "getNativeHealthSnapshot":
            reply(LukerNativeHealthMonitor.shared.currentHealthSnapshot(), nil)

        case "consumePendingRendererExit":
            if let pending = LukerNativeHealthMonitor.shared.consumePendingRendererExit() {
                reply(pending, nil)
            } else {
                reply(NSNull(), nil)
            }

        case "setSystemBarsColor":
            guard let rawTop = (body["topColor"] as? String) ?? (body["color"] as? String),
                  let topColor = Self.color(fromCSS: rawTop) else {
                reply(nil, "invalid color")
                return
            }
            let bottomColor: UIColor
            if let rawBottom = body["bottomColor"] as? String, !rawBottom.isEmpty {
                guard let parsedBottom = Self.color(fromCSS: rawBottom) else {
                    reply(nil, "invalid bottom color")
                    return
                }
                bottomColor = parsedBottom
            } else {
                bottomColor = topColor
            }
            presenter?.applySystemBarsColor(top: topColor, bottom: bottomColor)
            reply(nil, nil)

        case "setOpenExternalLinksInBrowser":
            LukerExternalLinkSettings.shared.openExternally = body["enabled"] as? Bool ?? true
            reply(nil, nil)

        case "openExternalUrl":
            guard let raw = body["url"] as? String else {
                reply(false, "invalid url")
                return
            }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty,
                  let url = URL(string: trimmed),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  let host = url.host,
                  !host.isEmpty else {
                reply(false, "invalid url")
                return
            }
            DispatchQueue.main.async {
                UIApplication.shared.open(url)
            }
            reply(true, nil)

        default:
            reply(nil, "unknown method: \(method)")
        }
    }

    private static func resolveDataDirectoryDisplayPath(completion: @escaping (String) -> Void) {
        let build: () -> String = {
            let key = UIDevice.current.userInterfaceIdiom == .pad
                ? "data_directory_display_ipad"
                : "data_directory_display_iphone"
            return NSLocalizedString(key, comment: "")
        }
        if Thread.isMainThread {
            completion(build())
        } else {
            DispatchQueue.main.async {
                completion(build())
            }
        }
    }

    private static func color(fromCSS value: String) -> UIColor? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        if trimmed.hasPrefix("#") {
            let hex = String(trimmed.dropFirst())
            guard let raw = UInt64(hex, radix: 16) else { return nil }
            switch hex.count {
            case 3:
                return UIColor(
                    red: CGFloat((raw >> 8) & 0xF) / 15,
                    green: CGFloat((raw >> 4) & 0xF) / 15,
                    blue: CGFloat(raw & 0xF) / 15,
                    alpha: 1
                )
            case 6:
                return UIColor(
                    red: CGFloat((raw >> 16) & 0xFF) / 255,
                    green: CGFloat((raw >> 8) & 0xFF) / 255,
                    blue: CGFloat(raw & 0xFF) / 255,
                    alpha: 1
                )
            case 8:
                return UIColor(
                    red: CGFloat((raw >> 24) & 0xFF) / 255,
                    green: CGFloat((raw >> 16) & 0xFF) / 255,
                    blue: CGFloat((raw >> 8) & 0xFF) / 255,
                    alpha: 1
                )
            default:
                return nil
            }
        }

        guard let open = trimmed.firstIndex(of: "("),
              let close = trimmed.lastIndex(of: ")") else {
            return nil
        }
        let name = trimmed[..<open].trimmingCharacters(in: .whitespaces)
        guard name == "rgb" || name == "rgba" else { return nil }
        let body = trimmed[trimmed.index(after: open)..<close]
        let parts = body.split(whereSeparator: { $0 == "," || $0 == "/" || $0 == " " })
            .map { String($0).trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard parts.count >= 3 else { return nil }

        func channel(_ raw: String) -> CGFloat? {
            if raw.hasSuffix("%") {
                guard let percent = Double(raw.dropLast()) else { return nil }
                return CGFloat(percent / 100)
            }
            guard let value = Double(raw) else { return nil }
            return CGFloat(value / 255)
        }

        guard let red = channel(parts[0]),
              let green = channel(parts[1]),
              let blue = channel(parts[2]) else {
            return nil
        }
        return UIColor(red: red, green: green, blue: blue, alpha: 1)
    }

    // MARK: - Scripts

    #if DEBUG
    private static let debugBridgeMethodsScript = """
            setEndpoint(value) {
                return handler.postMessage({ method: 'setEndpoint', value: String(value == null ? '' : value) });
            },

    """
    #else
    private static let debugBridgeMethodsScript = ""
    #endif

    private static let bridgeScript = """
    (function() {
        if (window.LukerIOS) return;
        const handler = window.webkit.messageHandlers.\(bridgeHandlerName);
        if (!handler) return;
        const post = (payload) => handler.postMessage(payload);
        const isLite = \(LukerBuildFlavor.isLite ? "true" : "false");
        window.LukerIOS = {
            isLiteBuild: isLite,
            setGenerationActive(active) {
                post({ method: 'setGenerationActive', active: !!active });
            },
            updateGenerationStatus(payload) {
                const data = payload && typeof payload === 'object' ? payload : {};
                const rawCount = Number(data.charCount);
                const rawStartedAt = Number(data.startedAt);
                post({
                    method: 'updateGenerationStatus',
                    status: String(data.status == null ? 'idle' : data.status),
                    characterName: String(data.characterName == null ? '' : data.characterName),
                    charCount: Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0,
                    previewText: String(data.previewText == null ? '' : data.previewText),
                    startedAt: Number.isFinite(rawStartedAt) ? rawStartedAt : 0,
                });
            },
            reassertAudioMix() {
                post({ method: 'reassertAudioMix' });
            },
            setSystemBarsColor(topColor, bottomColor) {
                const top = String(topColor == null ? '' : topColor);
                const bottom = bottomColor == null ? top : String(bottomColor);
                post({ method: 'setSystemBarsColor', topColor: top, bottomColor: bottom });
            },
            setOpenExternalLinksInBrowser(enabled) {
                post({ method: 'setOpenExternalLinksInBrowser', enabled: !!enabled });
            },
            openExternalUrl(url) {
                return handler.postMessage({ method: 'openExternalUrl', url: String(url == null ? '' : url) });
            },
            notifyMessageFinished(title, body) {
                post({
                    method: 'notifyMessageFinished',
                    title: String(title == null ? '' : title),
                    body: String(body == null ? '' : body),
                });
            },
            requestNotificationPermission() {
                return handler.postMessage({ method: 'requestNotificationPermission' });
            },
            getEndpoint() {
                return handler.postMessage({ method: 'getEndpoint' });
            },
    \(debugBridgeMethodsScript)        openEndpointSettings() {
                post({ method: 'openEndpointSettings' });
            },
            getDataDirectory() {
                return handler.postMessage({ method: 'getDataDirectory' });
            },
            openDataDirectory() {
                return handler.postMessage({ method: 'openDataDirectory' });
            },
            reloadWebView() {
                post({ method: 'reloadWebView' });
            },
            pushDebugTrail(category, text) {
                post({
                    method: 'pushDebugTrail',
                    category: String(category == null ? '' : category),
                    text: String(text == null ? '' : text),
                });
            },
            writeStartupDiagnostics(json) {
                post({
                    method: 'writeStartupDiagnostics',
                    json: String(json == null ? '' : json),
                });
            },
            exportDiagnosticsBundle() {
                post({ method: 'exportDiagnosticsBundle' });
            },
            getNativeHealthSnapshot() {
                return handler.postMessage({ method: 'getNativeHealthSnapshot' });
            },
            consumePendingRendererExit() {
                return handler.postMessage({ method: 'consumePendingRendererExit' });
            },
        };
    })();
    """

    private static let webKeepAliveScript = """
    (function() {
        if (window.__lukerIOSWebKeepAlive) return;
        const STYLE_ID = 'luker-ios-background-style';
        function ensureStyle() {
            if (document.getElementById(STYLE_ID)) return;
            const parent = document.head || document.documentElement;
            if (!parent) return;
            const style = document.createElement('style');
            style.id = STYLE_ID;
            style.textContent = [
                'html.luker-ios-background *, html.luker-ios-background *::before, html.luker-ios-background *::after {',
                '  animation-play-state: paused !important;',
                '  transition-duration: 0s !important;',
                '}',
                'html.luker-ios-background * {',
                '  backdrop-filter: none !important;',
                '  -webkit-backdrop-filter: none !important;',
                '}'
            ].join('\\n');
            parent.appendChild(style);
        }
        if (document.head || document.documentElement) {
            ensureStyle();
        } else {
            document.addEventListener('DOMContentLoaded', ensureStyle, { once: true });
        }

        let active = false;
        let inBackground = false;
        let audioCtx = null;
        let gainNode = null;
        let sourceNode = null;

        function notifyHostMix() {
            try {
                if (window.LukerIOS && typeof window.LukerIOS.reassertAudioMix === 'function') {
                    window.LukerIOS.reassertAudioMix();
                }
            } catch (_) {}
        }

        function ensureAudioGraph() {
            if (audioCtx) return audioCtx;
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (typeof Ctx !== 'function') return null;
            try {
                try {
                    audioCtx = new Ctx({ sampleRate: 8000 });
                } catch (_) {
                    audioCtx = new Ctx();
                }
                gainNode = audioCtx.createGain();
                gainNode.gain.value = 0;
                if (typeof audioCtx.createConstantSource === 'function') {
                    sourceNode = audioCtx.createConstantSource();
                    sourceNode.offset.value = 0;
                } else {
                    sourceNode = audioCtx.createOscillator();
                    sourceNode.frequency.value = 1;
                }
                sourceNode.connect(gainNode);
                gainNode.connect(audioCtx.destination);
                sourceNode.start();
                audioCtx.onstatechange = function() {
                    if (active && audioCtx && audioCtx.state === 'suspended') {
                        audioCtx.resume().then(notifyHostMix).catch(function() {});
                    }
                };
                return audioCtx;
            } catch (_) {
                return null;
            }
        }

        function activateAudio() {
            const ctx = ensureAudioGraph();
            if (!ctx) return;
            if (ctx.state === 'suspended') {
                ctx.resume().then(notifyHostMix).catch(function() {});
            } else {
                notifyHostMix();
            }
        }

        function suspendAudio() {
            if (audioCtx && audioCtx.state === 'running') {
                audioCtx.suspend().then(notifyHostMix).catch(function() {});
            }
        }

        window.__lukerIOSWebKeepAlive = {
            start() {
                active = true;
                activateAudio();
            },
            stop() {
                active = false;
                suspendAudio();
            },
            onBackground() {
                inBackground = true;
                ensureStyle();
                if (active) {
                    activateAudio();
                }
            },
            onForeground() {
                inBackground = false;
                if (!active) {
                    suspendAudio();
                }
            },
            isActive() {
                return active;
            },
            isInBackground() {
                return inBackground;
            }
        };
    })();
    """

    private static let viewportSyncScript = """
    (function() {
        if (window.__lukerIOSViewportChanged) return;
        window.__lukerIOSViewportChanged = function() {
            try {
                window.dispatchEvent(new Event('resize'));
            } catch (_) {}
        };
    })();
    """

    private static let consoleScript = """
    (function() {
        if (window.__lukerConsoleInstalled) return;
        window.__lukerConsoleInstalled = true;
        const handler = window.webkit.messageHandlers.\(consoleHandlerName);
        if (!handler) return;
        // Bounded to match LukerDebugTrail's 8000-char line limit and prevent UI stalls on large objects.
        const lineCharBound = 8000;
        const depthBound = 3;
        const collectionItemBound = 24;

        const formatValue = (value, depth, seen) => {
            if (value === null) return 'null';
            const type = typeof value;
            if (type === 'undefined') return 'undefined';
            if (type === 'string') return value;
            if (type === 'number' || type === 'boolean' || type === 'bigint') return String(value);
            if (type === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
            if (type === 'symbol') return String(value);
            if (value instanceof Error) return value.stack || value.message || String(value);
            if (depth >= depthBound) return '[Object]';
            if (seen.has(value)) return '[Circular]';
            seen.add(value);
            try {
                if (Array.isArray(value)) {
                    const limit = Math.min(value.length, collectionItemBound);
                    const parts = [];
                    for (let i = 0; i < limit; i++) {
                        parts.push(formatValue(value[i], depth + 1, seen));
                    }
                    if (value.length > limit) parts.push('…(' + (value.length - limit) + ' more)');
                    return '[' + parts.join(', ') + ']';
                }
                if (typeof Element !== 'undefined' && value instanceof Element) {
                    return '<' + value.tagName.toLowerCase() + (value.id ? '#' + value.id : '') + '>';
                }
                const keys = Object.keys(value);
                const limit = Math.min(keys.length, collectionItemBound);
                const entries = [];
                for (let i = 0; i < limit; i++) {
                    const key = keys[i];
                    entries.push(key + ': ' + formatValue(value[key], depth + 1, seen));
                }
                if (keys.length > limit) entries.push('…(' + (keys.length - limit) + ' more keys)');
                return '{' + entries.join(', ') + '}';
            } catch (_) {
                return String(value);
            } finally {
                seen.delete(value);
            }
        };

        const describe = (value) => {
            if (typeof value === 'string') {
                return value.length > lineCharBound ? value.slice(0, lineCharBound) : value;
            }
            return formatValue(value, 0, new WeakSet());
        };

        const post = (level, values) => {
            try {
                let text = '';
                for (let i = 0; i < values.length; i++) {
                    const part = describe(values[i]);
                    text = i === 0 ? part : (text + ' ' + part);
                    if (text.length > lineCharBound) {
                        text = text.slice(0, lineCharBound) + '…[truncated]';
                        break;
                    }
                }
                handler.postMessage({ level, text, source: location.href });
            } catch (_) {
                // A broken console must never break the page.
            }
        };
        ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
            const original = console[level];
            console[level] = function(...args) {
                post(level.toUpperCase(), args);
                return original.apply(this, args);
            };
        });
        window.addEventListener('error', (event) => {
            if (!event || !event.message) return;
            post('ERROR', [event.message + ' @ ' + (event.filename || '<unknown>') + ':' + (event.lineno || 0) + ':' + (event.colno || 0)]);
        }, true);
        window.addEventListener('unhandledrejection', (event) => {
            const reason = event && event.reason;
            post('UNHANDLED_REJECTION', [reason instanceof Error ? (reason.stack || reason.message) : String(reason)]);
        });
    })();
    """
}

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

/// Installs `window.LukerIOS`, safe-area/fold-resize coordination, background
/// thermal throttling, multi-stage generation keep-alive sync, and the console
/// capture hook into the WebView.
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
            source: Self.viewportSyncScript,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
        userContentController.addUserScript(WKUserScript(
            source: Self.generationAutoSyncScript,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
        userContentController.addUserScript(WKUserScript(
            source: Self.consoleScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
    }

    /// Notifies the loaded document after an iPhone Duo fold/unfold, Split View
    /// resize, or rotation transition settles so viewport-dependent panels and
    /// safe-area bar colors stay in sync without reloading the page.
    func notifyViewportGeometryChanged(in webView: WKWebView) {
        webView.evaluateJavaScript(
            "window.__lukerIOSViewportChanged && window.__lukerIOSViewportChanged();",
            completionHandler: nil
        )
    }

    /// Toggles WebView CSS animation / backdrop-filter throttling on scene
    /// background transitions so active background keep-alive never burns GPU/CPU.
    func setWebBackgroundState(_ isBackground: Bool, in webView: WKWebView) {
        let literal = isBackground ? "true" : "false"
        webView.evaluateJavaScript(
            "window.__lukerIOSAppSetBackground && window.__lukerIOSAppSetBackground(\(literal));",
            completionHandler: nil
        )
    }

    /// Restores foreground rendering and reconciles any suspended/multi-stage
    /// generation state when the scene becomes active again.
    func handleAppDidBecomeActive(in webView: WKWebView) {
        webView.evaluateJavaScript(
            """
            if (window.__lukerIOSAppSetBackground) window.__lukerIOSAppSetBackground(false);
            if (window.__lukerIOSReconcileGeneration) window.__lukerIOSReconcileGeneration();
            """,
            completionHandler: nil
        )
    }

    // MARK: - Bridge

    fileprivate func handleBridge(_ body: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let method = body["method"] as? String else {
            reply(nil, "missing method")
            return
        }

        switch method {
        case "setGenerationActive":
            LukerKeepAliveManager.shared.setGenerationActive(body["active"] as? Bool ?? false)
            reply(nil, nil)

        case "updateGenerationStatus":
            let payload = LukerGenerationStatusPayload.fromBridgeDictionary(body)
            LukerKeepAliveManager.shared.updateGenerationStatus(payload)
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

        case "openEndpointSettings":
            DispatchQueue.main.async { [weak self] in
                if let presenter = self?.presenter {
                    presenter.presentEndpointSettings()
                } else {
                    LukerDeepLinkRouter.shared.requestEndpointSettings()
                }
            }
            reply(nil, nil)

        case "reloadWebView":
            DispatchQueue.main.async { [weak self] in
                self?.presenter?.reloadWebView()
            }
            reply(nil, nil)

        case "pushDebugTrail":
            let category = body["category"] as? String ?? "web"
            let text = body["text"] as? String ?? ""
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

    private static let bridgeScript = """
    (function() {
        if (window.LukerIOS) return;
        const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(bridgeHandlerName);
        if (!handler) return;
        const post = (payload) => handler.postMessage(payload);
        const isLite = \(LukerBuildFlavor.isLite ? "true" : "false");

        // Lightweight in-flight tracker for multi-stage AI pipelines (database
        // recall -> web search -> tool/non-streaming reply over fetch or
        // /api/ws-delivery). Installed at document-start before modules cache
        // window.fetch or window.WebSocket.
        const STALE_ENTRY_MS = 12 * 60 * 1000;
        const GEN_PATH_RE = /^\\/api\\/(?:backends\\/|chat-completions\\/|textgen\\/|openai\\/|anthropic\\/|google\\/|plugins\\/|searxng|search|vectors\\/|worldinfo\\/|sd\\/|tts\\/|translate\\/|extra\\/|luker-dispatch)/i;
        const META_SKIP_RE = /\\/(?:ping|health|status|models|list|settings|get|voices|samplers|upscalers)(?:$|[/?#])/i;
        const activeFetches = new Map();
        const activeWsRequests = new Map();
        const trackerListeners = new Set();
        let nextFetchSeq = 1;

        const notifyTracker = () => {
            trackerListeners.forEach((fn) => {
                try { fn(); } catch (_) {}
            });
        };

        const pruneStaleTrackerEntries = () => {
            const cutoff = Date.now() - STALE_ENTRY_MS;
            for (const [k, ts] of activeFetches) {
                if (ts < cutoff) activeFetches.delete(k);
            }
            for (const [k, info] of activeWsRequests) {
                if (info.ts < cutoff) activeWsRequests.delete(k);
            }
        };

        const shouldTrackFetch = (input, init) => {
            try {
                const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
                const rawUrl = typeof input === 'string'
                    ? input
                    : (input && typeof input.url === 'string' ? input.url : String(input || ''));
                if (!rawUrl) return false;
                const parsed = new URL(rawUrl, location.origin);
                if (parsed.origin !== location.origin) return false;
                if (!GEN_PATH_RE.test(parsed.pathname)) return false;
                if (META_SKIP_RE.test(parsed.pathname)) return false;
                return true;
            } catch (_) {
                return false;
            }
        };

        if (typeof window.fetch === 'function') {
            const nativeFetch = window.fetch;
            window.fetch = function(input, init) {
                if (!shouldTrackFetch(input, init)) {
                    return nativeFetch.apply(this, arguments);
                }
                const id = nextFetchSeq++;
                activeFetches.set(id, Date.now());
                notifyTracker();
                let p;
                try {
                    p = nativeFetch.apply(this, arguments);
                } catch (err) {
                    activeFetches.delete(id);
                    notifyTracker();
                    throw err;
                }
                if (p && typeof p.finally === 'function') {
                    return p.finally(() => {
                        if (activeFetches.delete(id)) {
                            notifyTracker();
                        }
                    });
                }
                activeFetches.delete(id);
                return p;
            };
        }

        if (typeof window.WebSocket === 'function' && typeof Proxy === 'function') {
            const NativeWS = window.WebSocket;
            window.WebSocket = new Proxy(NativeWS, {
                construct(Target, args, newTarget) {
                    const ws = Reflect.construct(Target, args, newTarget);
                    try {
                        const rawUrl = String(args && args[0] != null ? args[0] : '');
                        if (rawUrl.indexOf('/api/ws-delivery') !== -1) {
                            const ownedIds = new Set();
                            ws.addEventListener('message', (ev) => {
                                const data = ev && ev.data;
                                if (typeof data !== 'string' || data.indexOf('"request_id"') === -1) return;
                                try {
                                    const frame = JSON.parse(data);
                                    const reqId = frame && typeof frame.request_id === 'string' ? frame.request_id : '';
                                    if (!reqId) return;
                                    const t = frame.type;
                                    if (t === 'head' || t === 'chunk' || t === 'meta') {
                                        const isNew = !activeWsRequests.has(reqId);
                                        ownedIds.add(reqId);
                                        activeWsRequests.set(reqId, { ts: Date.now(), ws });
                                        if (isNew) notifyTracker();
                                    } else if (t === 'end' || t === 'error' || t === 'abort') {
                                        ownedIds.delete(reqId);
                                        if (activeWsRequests.delete(reqId)) {
                                            notifyTracker();
                                        }
                                    }
                                } catch (_) {}
                            });
                            const clearSocketIds = () => {
                                if (!ownedIds.size) return;
                                let removed = false;
                                ownedIds.forEach((reqId) => {
                                    const cur = activeWsRequests.get(reqId);
                                    if (cur && cur.ws === ws) {
                                        activeWsRequests.delete(reqId);
                                        removed = true;
                                    }
                                });
                                ownedIds.clear();
                                if (removed) notifyTracker();
                            };
                            ws.addEventListener('close', clearSocketIds);
                            ws.addEventListener('error', clearSocketIds);
                        }
                    } catch (_) {}
                    return ws;
                },
            });
        }

        window.__lukerIOSActivityTracker = {
            hasInFlightWork() {
                pruneStaleTrackerEntries();
                return activeFetches.size > 0 || activeWsRequests.size > 0;
            },
            subscribe(fn) {
                if (typeof fn !== 'function') return () => {};
                trackerListeners.add(fn);
                return () => trackerListeners.delete(fn);
            },
        };

        let deferredPageDonePayload = null;
        let deferredSetGenerationInactive = false;

        // WebContent-process keep-alive: on iOS, native AVAudioPlayer only keeps
        // the host UIProcess alive while RunningBoard / WebKit ProcessThrottler
        // still suspends the separate `com.apple.WebKit.WebContent` XPC process
        // ~10-25s after backgrounding unless WebContent itself is actively
        // rendering ambient audio. Uses `navigator.audioSession.type = 'ambient'`
        // without `navigator.mediaSession` so other music apps never pause, never
        // duck, and keep full ownership of Lock Screen Now Playing / lyrics.
        const MAX_WEB_KEEPALIVE_MS = 12 * 60 * 1000;
        let webKeepAliveActive = false;
        let webWavBlobUrl = null;
        let webAudioEl = null;
        let webAudioCtx = null;
        let webSafetyTimer = null;

        const setAmbientWebAudioSession = () => {
            if (typeof navigator !== 'undefined' && navigator.audioSession) {
                try {
                    if (navigator.audioSession.type !== 'ambient') {
                        navigator.audioSession.type = 'ambient';
                    }
                } catch (_) {}
            }
        };

        const getSilentWavBlobUrl = () => {
            if (webWavBlobUrl) return webWavBlobUrl;
            try {
                const sampleRate = 8000;
                const seconds = 30;
                const numSamples = sampleRate * seconds;
                const dataSize = numSamples * 2;
                const buf = new ArrayBuffer(44 + dataSize);
                const v = new DataView(buf);
                const writeStr = (off, s) => {
                    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
                };
                writeStr(0, 'RIFF');
                v.setUint32(4, 36 + dataSize, true);
                writeStr(8, 'WAVE');
                writeStr(12, 'fmt ');
                v.setUint32(16, 16, true);
                v.setUint16(20, 1, true);
                v.setUint16(22, 1, true);
                v.setUint32(24, sampleRate, true);
                v.setUint32(28, sampleRate * 2, true);
                v.setUint16(32, 2, true);
                v.setUint16(34, 16, true);
                writeStr(36, 'data');
                v.setUint32(40, dataSize, true);
                // +/-1 LSB alternating samples * 0.01 gain => -130 dBFS (inaudible
                // below hardware quantization floor, yet non-zero so WebCore's
                // silent-stream detector maintains the media playback assertion).
                for (let i = 0; i < numSamples; i++) {
                    v.setInt16(44 + i * 2, (i & 1) ? -1 : 1, true);
                }
                if (typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
                    webWavBlobUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
                }
            } catch (_) {}
            return webWavBlobUrl;
        };

        const armWebKeepAliveSafetyTimer = () => {
            if (webSafetyTimer) clearTimeout(webSafetyTimer);
            webSafetyTimer = setTimeout(() => {
                webSafetyTimer = null;
                if (window.__lukerIOSWebKeepAlive) {
                    window.__lukerIOSWebKeepAlive.setActive(false);
                }
            }, MAX_WEB_KEEPALIVE_MS);
        };

        const pulseWebKeepAlive = () => {
            if (!webKeepAliveActive) return;
            setAmbientWebAudioSession();
            try {
                const Ctx = window.AudioContext || window.webkitAudioContext;
                if (typeof Ctx === 'function') {
                    if (!webAudioCtx) {
                        try {
                            webAudioCtx = new Ctx({ sampleRate: 8000, latencyHint: 'playback' });
                        } catch (_) {
                            webAudioCtx = new Ctx();
                        }
                        const gain = webAudioCtx.createGain();
                        gain.gain.value = 0.0001;
                        gain.connect(webAudioCtx.destination);
                        if (typeof webAudioCtx.createConstantSource === 'function') {
                            const src = webAudioCtx.createConstantSource();
                            src.offset.value = 0.0001;
                            src.connect(gain);
                            src.start();
                        } else {
                            const osc = webAudioCtx.createOscillator();
                            osc.frequency.value = 1;
                            osc.connect(gain);
                            osc.start();
                        }
                    }
                    if (webAudioCtx && webAudioCtx.state === 'suspended') {
                        webAudioCtx.resume().catch(() => {});
                    }
                }
            } catch (_) {}
            try {
                if (typeof Audio === 'function') {
                    if (!webAudioEl) {
                        const url = getSilentWavBlobUrl();
                        if (url) {
                            const el = new Audio(url);
                            el.loop = true;
                            el.playsInline = true;
                            el.preload = 'auto';
                            el.volume = 0.01;
                            el.addEventListener('pause', () => {
                                if (webKeepAliveActive && webAudioEl && webAudioEl.paused) {
                                    setTimeout(() => {
                                        if (webKeepAliveActive && webAudioEl && webAudioEl.paused) {
                                            setAmbientWebAudioSession();
                                            webAudioEl.play().catch(() => {});
                                        }
                                    }, 250);
                                }
                            });
                            webAudioEl = el;
                        }
                    }
                    if (webAudioEl && webAudioEl.paused) {
                        webAudioEl.play().catch(() => {});
                    }
                }
            } catch (_) {}
        };

        window.__lukerIOSWebKeepAlive = {
            isActive() {
                return webKeepAliveActive;
            },
            setActive(active) {
                const next = !!active;
                if (next) {
                    if (!webKeepAliveActive) {
                        webKeepAliveActive = true;
                        armWebKeepAliveSafetyTimer();
                    }
                    pulseWebKeepAlive();
                } else {
                    webKeepAliveActive = false;
                    if (webSafetyTimer) {
                        clearTimeout(webSafetyTimer);
                        webSafetyTimer = null;
                    }
                    if (webAudioEl && !webAudioEl.paused) {
                        try { webAudioEl.pause(); } catch (_) {}
                    }
                    if (webAudioCtx && webAudioCtx.state === 'running' && typeof webAudioCtx.suspend === 'function') {
                        try { webAudioCtx.suspend().catch(() => {}); } catch (_) {}
                    }
                }
            },
            pulse: pulseWebKeepAlive,
        };

        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            const unlockIfActive = () => {
                if (webKeepAliveActive) pulseWebKeepAlive();
            };
            document.addEventListener('pointerdown', unlockIfActive, { capture: true, passive: true });
            document.addEventListener('keydown', unlockIfActive, { capture: true, passive: true });
        }

        // Prevent `await new Promise(requestAnimationFrame)` callers (e.g. world-info
        // UI refresh during search-tools lorebook commits) from hanging indefinitely
        // while the page is hidden during an active background generation.
        if (typeof window.requestAnimationFrame === 'function' && typeof window.cancelAnimationFrame === 'function') {
            const nativeRAF = window.requestAnimationFrame;
            const nativeCAF = window.cancelAnimationFrame;
            const bgRafTimers = new Map();
            let bgRafNextId = 900000000;
            window.requestAnimationFrame = function(callback) {
                if (typeof callback === 'function'
                    && webKeepAliveActive
                    && (window.__lukerIOSNativeInBackground === true || (typeof document !== 'undefined' && document.hidden === true))) {
                    const id = ++bgRafNextId;
                    const timer = setTimeout(() => {
                        bgRafTimers.delete(id);
                        const ts = (typeof performance !== 'undefined' && typeof performance.now === 'function')
                            ? performance.now()
                            : Date.now();
                        callback(ts);
                    }, 100);
                    bgRafTimers.set(id, timer);
                    return id;
                }
                return nativeRAF.call(this, callback);
            };
            window.cancelAnimationFrame = function(id) {
                if (bgRafTimers.has(id)) {
                    clearTimeout(bgRafTimers.get(id));
                    bgRafTimers.delete(id);
                    return;
                }
                return nativeCAF.call(this, id);
            };
        }

        const rawPostGenerationStatus = (payload) => {
            if (!payload || typeof payload !== 'object') return;
            const st = String(payload.status == null ? '' : payload.status).trim().toLowerCase();
            if (st === 'generating') {
                window.__lukerIOSWebKeepAlive.setActive(true);
            } else if (st === 'stopped' || st === 'idle' || (st === 'done' && payload.graceElapsed === true)) {
                window.__lukerIOSWebKeepAlive.setActive(false);
            }
            post({
                method: 'updateGenerationStatus',
                status: String(payload.status == null ? '' : payload.status),
                characterName: payload.characterName == null ? null : String(payload.characterName),
                charCount: typeof payload.charCount === 'number' && Number.isFinite(payload.charCount)
                    ? Math.max(0, Math.floor(payload.charCount))
                    : null,
                previewText: payload.previewText == null ? null : String(payload.previewText).slice(-240),
                startedAt: typeof payload.startedAt === 'number' && Number.isFinite(payload.startedAt)
                    ? payload.startedAt
                    : null,
                graceElapsed: payload.graceElapsed === true,
            });
        };

        window.__lukerIOSActivityTracker.subscribe(() => {
            if (!window.__lukerIOSActivityTracker.hasInFlightWork()) {
                if (deferredSetGenerationInactive) {
                    deferredSetGenerationInactive = false;
                    post({ method: 'setGenerationActive', active: false });
                }
                if (deferredPageDonePayload) {
                    const pending = deferredPageDonePayload;
                    deferredPageDonePayload = null;
                    rawPostGenerationStatus(pending);
                }
            }
        });

        window.__lukerIOSAutoPostGenerationStatus = function(payload) {
            if (window.__lukerIOSPageDrivesStatus) return;
            rawPostGenerationStatus(payload);
        };

        window.LukerIOS = {
            isLiteBuild: isLite,
            setGenerationActive(active) {
                if (active) {
                    deferredSetGenerationInactive = false;
                    window.__lukerIOSWebKeepAlive.setActive(true);
                    post({ method: 'setGenerationActive', active: true });
                    return;
                }
                if (window.__lukerIOSActivityTracker.hasInFlightWork()) {
                    deferredSetGenerationInactive = true;
                    return;
                }
                deferredSetGenerationInactive = false;
                post({ method: 'setGenerationActive', active: false });
            },
            updateGenerationStatus(payload) {
                window.__lukerIOSPageDrivesStatus = true;
                if (!payload || typeof payload !== 'object') return;
                const st = String(payload.status == null ? '' : payload.status).trim().toLowerCase();
                if (st === 'generating' || st === 'stopped' || st === 'idle') {
                    deferredPageDonePayload = null;
                    deferredSetGenerationInactive = false;
                    rawPostGenerationStatus(payload);
                    return;
                }
                if (st === 'error' || st === 'failed') {
                    // Filter transient sub-stage errors while multi-stage requests continue.
                    if (window.__lukerIOSActivityTracker.hasInFlightWork()) {
                        rawPostGenerationStatus({ ...payload, status: 'generating' });
                    } else {
                        rawPostGenerationStatus(payload);
                    }
                    return;
                }
                if (st === 'done' && window.__lukerIOSActivityTracker.hasInFlightWork()) {
                    // Keep stopwatch & audio lease alive while follow-up tool/ws requests finish.
                    deferredPageDonePayload = { ...payload, status: 'done' };
                    rawPostGenerationStatus({ ...payload, status: 'generating' });
                    return;
                }
                deferredPageDonePayload = null;
                rawPostGenerationStatus(payload);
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
            setEndpoint(value) {
                return handler.postMessage({ method: 'setEndpoint', value: String(value == null ? '' : value) });
            },
            openEndpointSettings() {
                post({ method: 'openEndpointSettings' });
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
        };
    })();
    """

    /// Keeps `html.luker-ios-app`, top/bottom backdrop colors, and background
    /// animation/compositor power throttling in sync across iPhone Duo
    /// fold/unfold transitions and scene backgrounding.
    private static let viewportSyncScript = """
    (function() {
        if (window.__lukerIOSViewportSyncInstalled) return;
        window.__lukerIOSViewportSyncInstalled = true;

        const root = document.documentElement;
        if (root) {
            root.classList.add('luker-ios-app');
        }
        if (document.head && !document.getElementById('luker-ios-native-viewport-style')) {
            const style = document.createElement('style');
            style.id = 'luker-ios-native-viewport-style';
            style.textContent = [
                'html.luker-ios-app, html.luker-ios-app body { width: 100% !important; max-width: 100% !important; height: 100dvh !important; margin: 0 !important; padding: 0 !important; overflow: hidden; }',
                'html.luker-ios-app #top-bar { top: 0 !important; left: 0 !important; right: 0 !important; width: 100% !important; max-width: 100% !important; box-sizing: border-box; }',
                'html.luker-ios-app #sheld { box-sizing: border-box; width: 100% !important; max-width: 100% !important; padding-left: 0 !important; padding-right: 0 !important; }',
                'html.luker-ios-background *, html.luker-ios-background *::before, html.luker-ios-background *::after { animation-play-state: paused !important; }',
                'html.luker-ios-background #bg1, html.luker-ios-background #bg_custom, html.luker-ios-background #sheld, html.luker-ios-background #top-bar, html.luker-ios-background #form_sheld, html.luker-ios-background .mes { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }',
            ].join('\\n');
            document.head.appendChild(style);
        }

        let nativeInBackground = false;
        const isCurrentlyBackgrounded = () => nativeInBackground || document.hidden === true;

        const parseRgba = (cssColor) => {
            const match = String(cssColor || '').match(/^rgba?\\(\\s*([0-9.]+)\\s*,\\s*([0-9.]+)\\s*,\\s*([0-9.]+)(?:\\s*,\\s*([0-9.]+))?\\s*\\)$/i);
            if (!match) return null;
            return {
                r: Number(match[1]),
                g: Number(match[2]),
                b: Number(match[3]),
                a: match[4] === undefined ? 1 : Number(match[4]),
            };
        };

        const sampleComposite = (selectors) => {
            const layers = [];
            for (const selector of selectors) {
                const el = typeof selector === 'string' ? document.querySelector(selector) : selector;
                if (!el) continue;
                const cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden') continue;
                const parsed = parseRgba(cs.backgroundColor);
                if (!parsed || parsed.a <= 0) continue;
                layers.push(parsed);
            }
            if (!layers.length) return null;
            let acc = { r: layers[0].r, g: layers[0].g, b: layers[0].b };
            for (let i = 1; i < layers.length; i++) {
                const layer = layers[i];
                const a = Math.min(1, Math.max(0, layer.a));
                acc = {
                    r: layer.r * a + acc.r * (1 - a),
                    g: layer.g * a + acc.g * (1 - a),
                    b: layer.b * a + acc.b * (1 - a),
                };
            }
            return `rgb(${Math.round(acc.r)}, ${Math.round(acc.g)}, ${Math.round(acc.b)})`;
        };

        let lastPair = '';
        let rafPending = false;
        const syncBars = () => {
            rafPending = false;
            if (isCurrentlyBackgrounded()) return;
            if (!window.LukerIOS || typeof window.LukerIOS.setSystemBarsColor !== 'function') return;
            if (!document.body) return;
            const base = [document.documentElement, document.body, '#bg1'];
            const topVisible = ['#top-bar', '#top-settings-holder'].some((sel) => {
                const el = document.querySelector(sel);
                if (!el) return false;
                const cs = getComputedStyle(el);
                return cs.display !== 'none' && cs.visibility !== 'hidden';
            });
            const topSelectors = topVisible
                ? [...base, '#top-bar', '#top-settings-holder']
                : [...base, '#sheld', '#chat'];
            const bottomSelectors = [...base, '#sheld', '#form_sheld', '#send_form'];
            const top = sampleComposite(topSelectors);
            const bottom = sampleComposite(bottomSelectors) || top;
            if (!top) return;
            const pair = `${top}|${bottom || top}`;
            if (pair === lastPair) return;
            lastPair = pair;
            try {
                window.LukerIOS.setSystemBarsColor(top, bottom || top);
            } catch (_) {}
        };

        const scheduleSync = () => {
            if (rafPending || isCurrentlyBackgrounded()) return;
            rafPending = true;
            requestAnimationFrame(syncBars);
        };

        const applyBackgroundClass = () => {
            const docEl = document.documentElement;
            if (!docEl) return;
            if (isCurrentlyBackgrounded()) {
                docEl.classList.add('luker-ios-background');
            } else {
                docEl.classList.remove('luker-ios-background');
                scheduleSync();
            }
        };

        window.__lukerIOSAppSetBackground = function(inBg) {
            nativeInBackground = !!inBg;
            window.__lukerIOSNativeInBackground = nativeInBackground;
            applyBackgroundClass();
        };

        document.addEventListener('visibilitychange', applyBackgroundClass, { passive: true });
        applyBackgroundClass();

        window.__lukerIOSViewportChanged = function() {
            if (document.documentElement) {
                document.documentElement.classList.add('luker-ios-app');
            }
            lastPair = '';
            if (isCurrentlyBackgrounded()) return;
            try {
                window.dispatchEvent(new Event('resize'));
            } catch (_) {}
            scheduleSync();
        };

        window.addEventListener('resize', scheduleSync, { passive: true });
        window.addEventListener('load', scheduleSync, { once: true });
        scheduleSync();
    })();
    """

    /// Automatically bridges SillyTavern/Luker multi-stage generation lifecycles
    /// (database recall -> web search -> tool/non-streaming reply) to the native
    /// Live Activity & silent audio keep-alive coordinator with a 22-second
    /// inter-stage grace window.
    private static let generationAutoSyncScript = """
    (function() {
        if (window.__lukerIOSAutoGenSyncInstalled) return;
        window.__lukerIOSAutoGenSyncInstalled = true;

        const THROTTLE_MS = 750;
        const MULTI_STAGE_GRACE_MS = 22000;
        const AUTO_SEED_KEY = 'luker_ios_keepalive_auto_seeded_v1';
        const USER_DISABLED_KEY = 'luker_ios_keepalive_user_disabled_v1';

        let active = false;
        let inGrace = false;
        let graceStartedAt = 0;
        let graceTimer = null;
        let stopped = false;
        let roundStartedAt = 0;
        let charName = '';
        let rawText = '';
        let lastPushAt = 0;
        let throttleTimer = null;
        let userOptedOut = false;

        try {
            userOptedOut = localStorage.getItem(USER_DISABLED_KEY) === '1';
        } catch (_) {}

        const tracker = window.__lukerIOSActivityTracker || {
            hasInFlightWork: () => false,
            subscribe: () => () => {},
        };

        const syncCheckboxDom = (checked) => {
            const box = document.getElementById('luker_mobile_keep_alive');
            if (box && box.checked !== checked) {
                box.checked = checked;
            }
        };

        const isKeepAliveEnabledInContext = () => {
            if (userOptedOut) return false;
            try {
                const ctx = window.SillyTavern && typeof window.SillyTavern.getContext === 'function'
                    ? window.SillyTavern.getContext()
                    : null;
                const pu = ctx && ctx.powerUserSettings;
                if (pu && typeof pu.luker_mobile_keep_alive_ios_enabled === 'boolean') {
                    return pu.luker_mobile_keep_alive_ios_enabled;
                }
            } catch (_) {}
            return true;
        };

        const clearThrottle = () => {
            if (throttleTimer) {
                clearTimeout(throttleTimer);
                throttleTimer = null;
            }
        };

        let inFlightPollTimer = null;

        const clearInFlightPoll = () => {
            if (inFlightPollTimer) {
                clearTimeout(inFlightPollTimer);
                inFlightPollTimer = null;
            }
        };

        const clearGraceTimer = () => {
            clearInFlightPoll();
            if (graceTimer) {
                clearTimeout(graceTimer);
                graceTimer = null;
            }
            inGrace = false;
            graceStartedAt = 0;
        };

        document.addEventListener('change', (ev) => {
            const target = ev && ev.target;
            if (target && target.id === 'luker_mobile_keep_alive') {
                userOptedOut = !target.checked;
                try {
                    localStorage.setItem(AUTO_SEED_KEY, '1');
                    localStorage.setItem(USER_DISABLED_KEY, userOptedOut ? '1' : '0');
                } catch (_) {}
                if (userOptedOut && (active || inGrace)) {
                    clearGraceTimer();
                    active = false;
                    roundStartedAt = 0;
                    pushNow('idle', false);
                }
            }
        }, true);

        // Immediate stop detection when the user explicitly taps #mes_stop.
        document.addEventListener('click', (ev) => {
            const target = ev && ev.target;
            if (!target || typeof target.closest !== 'function') return;
            if (target.closest('#mes_stop')) {
                stopped = true;
                clearGraceTimer();
                if (active) {
                    active = false;
                    pushNow('stopped', false);
                    roundStartedAt = 0;
                }
            }
        }, true);

        const isStopButtonVisible = () => {
            const btn = document.getElementById('mes_stop');
            if (!btn) return false;
            const cs = getComputedStyle(btn);
            return cs.display !== 'none' && cs.visibility !== 'hidden' && btn.offsetParent !== null;
        };

        const hasActiveActivityPill = () => {
            const pill = document.getElementById('luker_activity_pill') || document.querySelector('[data-luker-activity-active="true"]');
            if (!pill) return false;
            const cs = getComputedStyle(pill);
            return cs.display !== 'none' && cs.visibility !== 'hidden';
        };

        const hasAnyInFlightSignal = () => {
            return isStopButtonVisible() || tracker.hasInFlightWork() || hasActiveActivityPill();
        };

        const cleanMetrics = (input) => {
            let s = String(input || '');
            if (!s) return { charCount: 0, previewText: '' };
            s = s.replace(/<think\\b[^>]*>[\\s\\S]*?(?:<\\/think>|$)/gi, ' ');
            s = s.replace(/<thinking\\b[^>]*>[\\s\\S]*?(?:<\\/thinking>|$)/gi, ' ');
            s = s.replace(/<reasoning\\b[^>]*>[\\s\\S]*?(?:<\\/reasoning>|$)/gi, ' ');
            s = s.replace(/<style\\b[^>]*>[\\s\\S]*?<\\/style>/gi, ' ');
            s = s.replace(/<script\\b[^>]*>[\\s\\S]*?<\\/script>/gi, ' ');
            s = s.replace(/<[^>]+>/g, ' ');
            s = s.replace(/```+/g, ' ');
            const collapsed = s.replace(/\\s+/g, ' ').trim();
            if (!collapsed) return { charCount: 0, previewText: '' };
            const chars = Array.from(collapsed);
            const charCount = chars.length;
            const previewText = charCount <= 140 ? collapsed : ('…' + chars.slice(-139).join(''));
            return { charCount, previewText };
        };

        const resolveCharacterName = (overrideName) => {
            if (overrideName && String(overrideName).trim()) return String(overrideName).trim();
            try {
                const ctx = window.SillyTavern && typeof window.SillyTavern.getContext === 'function'
                    ? window.SillyTavern.getContext()
                    : null;
                if (ctx) {
                    const ch = ctx.characters && ctx.characterId !== undefined
                        ? ctx.characters[ctx.characterId]
                        : null;
                    if (ch && ch.name) return String(ch.name);
                    if (ctx.name2) return String(ctx.name2);
                }
            } catch (_) {}
            const domName = document.querySelector('.mes:not([is_user="true"]) .ch_name .name_text, .mes:not([is_user="true"]) .name_text');
            if (domName && domName.textContent && domName.textContent.trim()) {
                return domName.textContent.trim();
            }
            return 'Luker';
        };

        const captureLatestAssistantReply = () => {
            try {
                const st = window.SillyTavern;
                const ctx = st && typeof st.getContext === 'function' ? st.getContext() : null;
                if (ctx && Array.isArray(ctx.chat) && ctx.chat.length > 0) {
                    const last = ctx.chat[ctx.chat.length - 1];
                    if (last && !last.is_user && !last.is_system) {
                        if (last.name) charName = resolveCharacterName(last.name);
                        if (typeof last.mes === 'string' && last.mes.trim()) {
                            rawText = last.mes;
                            return;
                        }
                    }
                }
            } catch (_) {}
            const nodes = document.querySelectorAll('#chat .mes:not([is_user="true"]):not([is_system="true"]) .mes_text');
            if (nodes.length > 0) {
                const lastNode = nodes[nodes.length - 1];
                if (lastNode && lastNode.textContent && lastNode.textContent.trim()) {
                    rawText = lastNode.textContent;
                }
            }
        };

        const pushNow = (status, graceElapsed) => {
            clearThrottle();
            if (window.__lukerIOSPageDrivesStatus) return;
            if (!isKeepAliveEnabledInContext() && status !== 'idle') return;
            if (typeof window.__lukerIOSAutoPostGenerationStatus !== 'function') return;
            const metrics = status === 'idle' ? { charCount: 0, previewText: '' } : cleanMetrics(rawText);
            lastPushAt = Date.now();
            window.__lukerIOSAutoPostGenerationStatus({
                status,
                characterName: charName || resolveCharacterName(),
                charCount: metrics.charCount,
                previewText: metrics.previewText,
                startedAt: status === 'idle' ? 0 : (roundStartedAt || Date.now()),
                graceElapsed: !!graceElapsed,
            });
        };

        const pushThrottledGenerating = () => {
            if (window.__lukerIOSPageDrivesStatus || !isKeepAliveEnabledInContext()) return;
            const elapsed = Date.now() - lastPushAt;
            if (elapsed >= THROTTLE_MS) {
                pushNow('generating', false);
                return;
            }
            if (!throttleTimer) {
                throttleTimer = setTimeout(() => {
                    throttleTimer = null;
                    if (active || inGrace) pushNow('generating', false);
                }, Math.max(50, THROTTLE_MS - elapsed));
            }
        };

        const enterOrContinueGenerating = (preserveText) => {
            clearGraceTimer();
            stopped = false;
            if (!roundStartedAt) {
                roundStartedAt = Date.now();
            }
            if (!preserveText && !active) {
                rawText = '';
            }
            active = true;
            charName = charName || resolveCharacterName();
            pushNow('generating', false);
        };

        const armInFlightSignalPoll = () => {
            if (inFlightPollTimer) return;
            inFlightPollTimer = setTimeout(() => {
                inFlightPollTimer = null;
                if (stopped || (!active && !inGrace)) return;
                if (hasAnyInFlightSignal()) {
                    pushThrottledGenerating();
                    armInFlightSignalPoll();
                } else {
                    captureLatestAssistantReply();
                    scheduleMultiStageGrace(MULTI_STAGE_GRACE_MS);
                }
            }, 1500);
        };

        const scheduleMultiStageGrace = (waitMs) => {
            if (stopped) {
                clearGraceTimer();
                active = false;
                pushNow('stopped', false);
                roundStartedAt = 0;
                return;
            }
            if (hasAnyInFlightSignal()) {
                // Sub-request event ended, but another fetch / ws-delivery stream,
                // activity pill, or #mes_stop is still active; stay in generating
                // state and poll until all DOM/network signals clear.
                active = true;
                clearGraceTimer();
                pushThrottledGenerating();
                armInFlightSignalPoll();
                return;
            }
            active = false;
            inGrace = true;
            if (!graceStartedAt) {
                graceStartedAt = Date.now();
            }
            if (graceTimer) {
                clearTimeout(graceTimer);
            }
            // Keep native stopwatch & silent audio alive during the 22s bridge.
            pushThrottledGenerating();
            const delay = typeof waitMs === 'number' ? Math.max(50, waitMs) : MULTI_STAGE_GRACE_MS;
            graceTimer = setTimeout(() => {
                graceTimer = null;
                if (stopped) {
                    inGrace = false;
                    graceStartedAt = 0;
                    roundStartedAt = 0;
                    pushNow('stopped', false);
                    return;
                }
                if (active || hasAnyInFlightSignal()) {
                    enterOrContinueGenerating(true);
                    return;
                }
                inGrace = false;
                graceStartedAt = 0;
                captureLatestAssistantReply();
                pushNow('done', true);
                roundStartedAt = 0;
            }, delay);
        };

        tracker.subscribe(() => {
            if (window.__lukerIOSPageDrivesStatus || !isKeepAliveEnabledInContext()) return;
            if (tracker.hasInFlightWork()) {
                if (active || inGrace) {
                    enterOrContinueGenerating(true);
                }
            } else if (active && !isStopButtonVisible()) {
                captureLatestAssistantReply();
                scheduleMultiStageGrace(MULTI_STAGE_GRACE_MS);
            }
        });

        let hookedContext = false;
        let attempts = 0;
        const tryHookContext = () => {
            if (hookedContext) return;
            attempts += 1;
            const st = window.SillyTavern;
            if (!st || typeof st.getContext !== 'function') {
                if (attempts < 120) setTimeout(tryHookContext, 500);
                return;
            }
            let ctx = null;
            try {
                ctx = st.getContext();
            } catch (_) {}
            const ev = ctx && ctx.eventSource;
            const et = ctx && (ctx.eventTypes || ctx.event_types);
            if (!ev || typeof ev.on !== 'function' || !et) {
                if (attempts < 120) setTimeout(tryHookContext, 500);
                return;
            }
            hookedContext = true;

            try {
                if (!userOptedOut && localStorage.getItem(AUTO_SEED_KEY) !== '1') {
                    if (ctx.powerUserSettings && typeof ctx.powerUserSettings.luker_mobile_keep_alive_ios_enabled === 'boolean') {
                        if (ctx.powerUserSettings.luker_mobile_keep_alive_ios_enabled === false) {
                            ctx.powerUserSettings.luker_mobile_keep_alive_ios_enabled = true;
                            syncCheckboxDom(true);
                            if (typeof ctx.saveSettingsDebounced === 'function') {
                                ctx.saveSettingsDebounced();
                            } else if (typeof ctx.saveSettings === 'function') {
                                ctx.saveSettings();
                            }
                        }
                        localStorage.setItem(AUTO_SEED_KEY, '1');
                    }
                }
            } catch (_) {}

            const beginGen = (type) => {
                if (type === 'quiet' && !active && !inGrace) return;
                const continuingMultiStage = active || inGrace;
                charName = resolveCharacterName();
                enterOrContinueGenerating(continuingMultiStage);
            };

            if (et.GENERATION_STARTED) ev.on(et.GENERATION_STARTED, beginGen);
            if (et.GENERATION_AFTER_COMMANDS) {
                ev.on(et.GENERATION_AFTER_COMMANDS, (type) => {
                    if (type !== 'quiet' || active || inGrace) beginGen(type);
                });
            }
            if (et.STREAM_TOKEN_RECEIVED) {
                ev.on(et.STREAM_TOKEN_RECEIVED, (text) => {
                    rawText = String(text || '');
                    if (!active) {
                        charName = resolveCharacterName();
                        enterOrContinueGenerating(true);
                    } else {
                        pushThrottledGenerating();
                    }
                });
            }
            if (et.MESSAGE_RECEIVED) {
                ev.on(et.MESSAGE_RECEIVED, (messageId) => {
                    if (stopped) return;
                    try {
                        const latestCtx = st.getContext();
                        const msg = latestCtx && Array.isArray(latestCtx.chat) ? latestCtx.chat[messageId] : null;
                        if (msg && msg.is_user) return;
                        if (msg) {
                            charName = resolveCharacterName(msg.name);
                            if (msg.mes) rawText = String(msg.mes);
                        }
                    } catch (_) {}
                    if (active || inGrace || hasAnyInFlightSignal()) {
                        scheduleMultiStageGrace(MULTI_STAGE_GRACE_MS);
                    }
                });
            }
            if (et.CHARACTER_MESSAGE_RENDERED) {
                ev.on(et.CHARACTER_MESSAGE_RENDERED, () => {
                    if (stopped) return;
                    if (active || inGrace) {
                        captureLatestAssistantReply();
                        pushThrottledGenerating();
                    }
                });
            }
            if (et.IMPERSONATE_READY) {
                ev.on(et.IMPERSONATE_READY, (text) => {
                    stopped = false;
                    rawText = String(text || rawText || '');
                    charName = resolveCharacterName();
                    scheduleMultiStageGrace(MULTI_STAGE_GRACE_MS);
                });
            }
            if (et.GENERATION_STOPPED) {
                ev.on(et.GENERATION_STOPPED, () => {
                    stopped = true;
                    clearGraceTimer();
                    active = false;
                    charName = charName || resolveCharacterName();
                    pushNow('stopped', false);
                    roundStartedAt = 0;
                });
            }
            if (et.GENERATION_ENDED) {
                ev.on(et.GENERATION_ENDED, () => {
                    if (stopped) {
                        clearGraceTimer();
                        active = false;
                        pushNow('stopped', false);
                        roundStartedAt = 0;
                        return;
                    }
                    if (!active && !inGrace) return;
                    captureLatestAssistantReply();
                    scheduleMultiStageGrace(MULTI_STAGE_GRACE_MS);
                });
            }
            if (et.CHAT_CHANGED) {
                ev.on(et.CHAT_CHANGED, () => {
                    clearGraceTimer();
                    active = false;
                    stopped = false;
                    rawText = '';
                    roundStartedAt = 0;
                    pushNow('idle', false);
                });
            }
        };
        tryHookContext();

        // DOM fallback on #mes_stop visibility for custom extensions or older builds.
        const attachStopObserver = () => {
            const btn = document.getElementById('mes_stop');
            if (!btn || typeof MutationObserver !== 'function') return;
            const obs = new MutationObserver(() => {
                if (window.__lukerIOSPageDrivesStatus || !isKeepAliveEnabledInContext()) return;
                const vis = isStopButtonVisible();
                if (vis && !active) {
                    setTimeout(() => {
                        if (!active && isStopButtonVisible() && !window.__lukerIOSPageDrivesStatus) {
                            charName = resolveCharacterName();
                            enterOrContinueGenerating(inGrace);
                        }
                    }, 150);
                } else if (!vis && active) {
                    setTimeout(() => {
                        if (active && !isStopButtonVisible() && !window.__lukerIOSPageDrivesStatus) {
                            captureLatestAssistantReply();
                            scheduleMultiStageGrace(MULTI_STAGE_GRACE_MS);
                        }
                    }, 260);
                }
            });
            obs.observe(btn, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
        };
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', attachStopObserver, { once: true });
        } else {
            attachStopObserver();
        }

        // Foreground reconciliation invoked from SceneDelegate.sceneDidBecomeActive.
        window.__lukerIOSReconcileGeneration = function() {
            if (!isKeepAliveEnabledInContext()) return;
            if (hasAnyInFlightSignal()) {
                captureLatestAssistantReply();
                if (window.__lukerIOSPageDrivesStatus && window.LukerIOS) {
                    const metrics = cleanMetrics(rawText);
                    window.LukerIOS.updateGenerationStatus({
                        status: 'generating',
                        characterName: charName || resolveCharacterName(),
                        charCount: metrics.charCount,
                        previewText: metrics.previewText,
                        startedAt: roundStartedAt || Date.now(),
                    });
                } else {
                    enterOrContinueGenerating(true);
                }
                return;
            }
            if (inGrace) {
                const elapsed = Date.now() - (graceStartedAt || Date.now());
                captureLatestAssistantReply();
                if (elapsed >= MULTI_STAGE_GRACE_MS) {
                    clearGraceTimer();
                    active = false;
                    pushNow('done', true);
                    roundStartedAt = 0;
                } else {
                    scheduleMultiStageGrace(MULTI_STAGE_GRACE_MS - elapsed);
                }
            }
        };
    })();
    """

    private static let consoleScript = """
    (function() {
        if (window.__lukerConsoleInstalled) return;
        window.__lukerConsoleInstalled = true;
        const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(consoleHandlerName);
        if (!handler) return;
        const isSubframe = window !== window.top;

        // Bounded serializer so logging huge chat arrays or world-info objects
        // never triggers multi-megabyte JSON.stringify spikes on the main thread.
        const describeBounded = (value, depth) => {
            if (value === null || value === undefined) return String(value);
            const t = typeof value;
            if (t === 'string') return value.length > 2000 ? value.slice(0, 2000) + '…' : value;
            if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') return String(value);
            if (t === 'function') return `[Function ${value.name || 'anonymous'}]`;
            if (value instanceof Error) return value.stack || value.message || String(value);
            if (depth >= 2) {
                return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
            }
            try {
                if (Array.isArray(value)) {
                    const limit = Math.min(value.length, 12);
                    const items = [];
                    for (let i = 0; i < limit; i++) {
                        items.push(describeBounded(value[i], depth + 1));
                    }
                    if (value.length > limit) items.push(`…+${value.length - limit} more`);
                    return '[' + items.join(', ') + ']';
                }
                const keys = Object.keys(value);
                const limit = Math.min(keys.length, 16);
                const pairs = [];
                for (let i = 0; i < limit; i++) {
                    const k = keys[i];
                    pairs.push(k + ':' + describeBounded(value[k], depth + 1));
                }
                if (keys.length > limit) pairs.push(`…+${keys.length - limit} keys`);
                return '{' + pairs.join(', ') + '}';
            } catch (_) {
                return '[Object]';
            }
        };

        const post = (level, values) => {
            try {
                let text = values.map((v) => describeBounded(v, 0)).join(' ');
                if (text.length > 4000) text = text.slice(0, 4000) + '…[truncated]';
                handler.postMessage({ level, text, source: location.href });
            } catch (_) {
                // A broken console must never break the page.
            }
        };
        ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
            const original = console[level];
            const upper = level.toUpperCase();
            console[level] = function(...args) {
                if (!isSubframe || level === 'warn' || level === 'error') {
                    post(upper, args);
                }
                return original.apply(this, args);
            };
        });
        window.addEventListener('error', (event) => {
            if (!event || !event.message) return;
            post('ERROR', [event.message + ' @ ' + (event.filename || '<unknown>') + ':' + (event.lineno || 0) + ':' + (event.colno || 0)]);
        }, true);
        window.addEventListener('unhandledrejection', (event) => {
            const reason = event && event.reason;
            post('UNHANDLED_REJECTION', [reason instanceof Error ? (reason.stack || reason.message) : describeBounded(reason, 0)]);
        });
    })();
    """
}

// MARK: - Weak Script Message Proxies (prevents WKUserContentController retain cycles)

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
        guard message.frameInfo.isMainFrame else {
            replyHandler(nil, "subframe bridge access denied")
            return
        }
        guard message.name == LukerBridge.bridgeHandlerName,
              let body = message.body as? [String: Any],
              let target else {
            replyHandler(nil, "invalid message")
            return
        }
        target.handleBridge(body, reply: replyHandler)
    }
}

private final class WeakConsoleScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: LukerBridge?

    init(target: LukerBridge) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard target != nil, message.name == LukerBridge.consoleHandlerName else { return }
        let body = message.body as? [String: Any] ?? [:]
        let level = body["level"] as? String ?? "LOG"
        let text = body["text"] as? String ?? ""
        let source = body["source"] as? String ?? ""
        LukerDebugTrail.shared.append(category: "webconsole", text: "\(level) \(source) \(text)")
    }
}

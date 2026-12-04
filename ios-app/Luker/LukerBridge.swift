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

/// Installs `window.LukerIOS`, safe-area/fold-resize coordination, and the
/// console capture hook into the WebView.
final class LukerBridge: NSObject {
    static let bridgeHandlerName = "lukerBridge"
    static let consoleHandlerName = "lukerConsole"

    weak var presenter: LukerBridgePresenter?

    func install(into userContentController: WKUserContentController) {
        userContentController.addScriptMessageHandler(
            self,
            contentWorld: .page,
            name: Self.bridgeHandlerName
        )
        userContentController.add(self, name: Self.consoleHandlerName)
        userContentController.addUserScript(WKUserScript(
            source: Self.bridgeScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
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
        const handler = window.webkit.messageHandlers.\(bridgeHandlerName);
        if (!handler) return;
        const post = (payload) => handler.postMessage(payload);
        const isLite = \(LukerBuildFlavor.isLite ? "true" : "false");
        const postGenerationStatus = (payload) => {
            if (!payload || typeof payload !== 'object') return;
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
            });
        };
        window.__lukerIOSAutoPostGenerationStatus = function(payload) {
            if (window.__lukerIOSPageDrivesStatus) return;
            postGenerationStatus(payload);
        };
        window.LukerIOS = {
            isLiteBuild: isLite,
            setGenerationActive(active) {
                post({ method: 'setGenerationActive', active: !!active });
            },
            updateGenerationStatus(payload) {
                window.__lukerIOSPageDrivesStatus = true;
                postGenerationStatus(payload);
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

    /// Keeps `html.luker-ios-app` and top/bottom safe-area backdrop colors in
    /// sync across iPhone Duo fold/unfold breakpoint transitions and when
    /// connected to older remote Luker servers.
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
            ].join('\\n');
            document.head.appendChild(style);
        }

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
            if (rafPending) return;
            rafPending = true;
            requestAnimationFrame(syncBars);
        };

        window.__lukerIOSViewportChanged = function() {
            if (document.documentElement) {
                document.documentElement.classList.add('luker-ios-app');
            }
            lastPair = '';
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

    /// Automatically bridges SillyTavern/Luker generation lifecycle events to
    /// the native Live Activity & silent audio keep-alive coordinator even when
    /// connected to older remote servers (e.g. upstream `release`) or when the
    /// legacy web keep-alive checkbox was left at its historical `false` default.
    private static let generationAutoSyncScript = """
    (function() {
        if (window.__lukerIOSAutoGenSyncInstalled) return;
        window.__lukerIOSAutoGenSyncInstalled = true;

        const THROTTLE_MS = 750;
        const AUTO_SEED_KEY = 'luker_ios_keepalive_auto_seeded_v1';
        const USER_DISABLED_KEY = 'luker_ios_keepalive_user_disabled_v1';
        let active = false;
        let stopped = false;
        let startedAt = 0;
        let charName = '';
        let rawText = '';
        let lastPushAt = 0;
        let throttleTimer = null;
        let userOptedOut = false;
        try {
            userOptedOut = localStorage.getItem(USER_DISABLED_KEY) === '1';
        } catch (_) {}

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

        document.addEventListener('change', (ev) => {
            const target = ev && ev.target;
            if (target && target.id === 'luker_mobile_keep_alive') {
                userOptedOut = !target.checked;
                try {
                    localStorage.setItem(AUTO_SEED_KEY, '1');
                    localStorage.setItem(USER_DISABLED_KEY, userOptedOut ? '1' : '0');
                } catch (_) {}
                if (userOptedOut && active) {
                    active = false;
                    pushNow('idle');
                }
            }
        }, true);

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

        const clearThrottle = () => {
            if (throttleTimer) {
                clearTimeout(throttleTimer);
                throttleTimer = null;
            }
        };

        const pushNow = (status) => {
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
                startedAt: status === 'idle' ? 0 : (startedAt || Date.now()),
            });
        };

        const pushThrottledGenerating = () => {
            if (window.__lukerIOSPageDrivesStatus || !isKeepAliveEnabledInContext()) return;
            const elapsed = Date.now() - lastPushAt;
            if (elapsed >= THROTTLE_MS) {
                pushNow('generating');
                return;
            }
            if (!throttleTimer) {
                throttleTimer = setTimeout(() => {
                    throttleTimer = null;
                    if (active) pushNow('generating');
                }, Math.max(50, THROTTLE_MS - elapsed));
            }
        };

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
                if (type === 'quiet') return;
                stopped = false;
                active = true;
                startedAt = Date.now();
                charName = resolveCharacterName();
                rawText = '';
                pushNow('generating');
            };

            if (et.GENERATION_STARTED) ev.on(et.GENERATION_STARTED, beginGen);
            if (et.GENERATION_AFTER_COMMANDS) {
                ev.on(et.GENERATION_AFTER_COMMANDS, (type) => {
                    if (!active && type !== 'quiet') beginGen(type);
                });
            }
            if (et.STREAM_TOKEN_RECEIVED) {
                ev.on(et.STREAM_TOKEN_RECEIVED, (text) => {
                    rawText = String(text || '');
                    if (!active) {
                        stopped = false;
                        active = true;
                        startedAt = startedAt || Date.now();
                        charName = resolveCharacterName();
                        pushNow('generating');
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
                    active = false;
                    pushNow('done');
                });
            }
            if (et.IMPERSONATE_READY) {
                ev.on(et.IMPERSONATE_READY, (text) => {
                    stopped = false;
                    rawText = String(text || rawText || '');
                    charName = resolveCharacterName();
                    active = false;
                    pushNow('done');
                });
            }
            if (et.GENERATION_STOPPED) {
                ev.on(et.GENERATION_STOPPED, () => {
                    stopped = true;
                    active = false;
                    charName = charName || resolveCharacterName();
                    pushNow('stopped');
                });
            }
            if (et.GENERATION_ENDED) {
                ev.on(et.GENERATION_ENDED, () => {
                    if (!active) return;
                    active = false;
                    pushNow(stopped ? 'stopped' : 'done');
                });
            }
            if (et.CHAT_CHANGED) {
                ev.on(et.CHAT_CHANGED, () => {
                    active = false;
                    stopped = false;
                    rawText = '';
                    startedAt = 0;
                    pushNow('idle');
                });
            }
        };
        tryHookContext();

        // DOM fallback on #mes_stop visibility for custom extensions or older builds
        const isStopButtonVisible = () => {
            const btn = document.getElementById('mes_stop');
            if (!btn) return false;
            const cs = getComputedStyle(btn);
            return cs.display !== 'none' && cs.visibility !== 'hidden' && btn.offsetParent !== null;
        };
        const attachStopObserver = () => {
            const btn = document.getElementById('mes_stop');
            if (!btn || typeof MutationObserver !== 'function') return;
            const obs = new MutationObserver(() => {
                if (window.__lukerIOSPageDrivesStatus || !isKeepAliveEnabledInContext()) return;
                const vis = isStopButtonVisible();
                if (vis && !active) {
                    setTimeout(() => {
                        if (!active && isStopButtonVisible() && !window.__lukerIOSPageDrivesStatus) {
                            stopped = false;
                            active = true;
                            startedAt = Date.now();
                            charName = resolveCharacterName();
                            rawText = '';
                            pushNow('generating');
                        }
                    }, 180);
                } else if (!vis && active) {
                    setTimeout(() => {
                        if (active && !isStopButtonVisible() && !window.__lukerIOSPageDrivesStatus) {
                            const lastMes = Array.from(document.querySelectorAll('#chat .mes:not([is_user="true"]) .mes_text')).pop();
                            if (lastMes && lastMes.textContent) rawText = lastMes.textContent;
                            active = false;
                            pushNow(stopped ? 'stopped' : 'done');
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
    })();
    """

    private static let consoleScript = """
    (function() {
        if (window.__lukerConsoleInstalled) return;
        window.__lukerConsoleInstalled = true;
        const handler = window.webkit.messageHandlers.\(consoleHandlerName);
        if (!handler) return;
        const describe = (value) => {
            if (typeof value === 'string') return value;
            if (value instanceof Error) return value.stack || value.message || String(value);
            try {
                return JSON.stringify(value);
            } catch (_) {
                return String(value);
            }
        };
        const post = (level, values) => {
            try {
                let text = values.map(describe).join(' ');
                if (text.length > 8000) text = text.slice(0, 8000) + '…[truncated]';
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

// MARK: - WKScriptMessageHandlerWithReply

extension LukerBridge: WKScriptMessageHandlerWithReply {
    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.name == Self.bridgeHandlerName,
              let body = message.body as? [String: Any] else {
            replyHandler(nil, "invalid message")
            return
        }
        handleBridge(body, reply: replyHandler)
    }
}

// MARK: - Console handler

extension LukerBridge: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.consoleHandlerName else { return }
        let body = message.body as? [String: Any] ?? [:]
        let level = body["level"] as? String ?? "LOG"
        let text = body["text"] as? String ?? ""
        let source = body["source"] as? String ?? ""
        LukerDebugTrail.shared.append(category: "webconsole", text: "\(level) \(source) \(text)")
    }
}

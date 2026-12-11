// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation

enum LukerEndpointError: LocalizedError {
    case invalidURL

    var errorDescription: String? {
        NSLocalizedString("endpoint_invalid_url", comment: "")
    }
}

struct LukerEndpointSelection {
    let customBaseURL: URL?

    var hasConfiguredRemoteEndpoint: Bool {
        customBaseURL != nil
    }

    var usesLocalRuntime: Bool {
        if LukerBuildFlavor.isLite {
            return false
        }
        return customBaseURL == nil
    }

    var baseURL: URL {
        customBaseURL ?? LukerRuntimeManager.shared.localServerURL
    }

    /// String representation reported to `window.LukerIOS.getEndpoint()`.
    /// Returns an empty string on an unconfigured Lite build rather than a
    /// non-existent loopback URL.
    var reportedBaseURLString: String {
        if LukerBuildFlavor.isLite, customBaseURL == nil {
            return ""
        }
        return baseURL.absoluteString
    }
}

/// Persisted endpoint switch shared by the in-app endpoint dialog, the
/// `window.LukerIOS` WebView bridge, Home Screen quick actions, and the
/// `luker://endpoint` / `luker-lite://endpoint` deep links.
final class LukerEndpointConfig {
    static let shared = LukerEndpointConfig()

    private static let storageKey = "luker_custom_base_url"

    private let defaults: UserDefaults
    private let reportLock = NSLock()
    private var reportedInvalidStoredValue = false

    private init() {
        defaults = .standard
    }

    var selection: LukerEndpointSelection {
        guard let raw = defaults.string(forKey: Self.storageKey) else {
            return LukerEndpointSelection(customBaseURL: nil)
        }
        guard let url = normalize(raw) else {
            reportLock.lock()
            let shouldReport = !reportedInvalidStoredValue
            reportedInvalidStoredValue = true
            reportLock.unlock()
            if shouldReport {
                let fallbackNote = LukerBuildFlavor.isLite
                    ? "awaiting remote endpoint setup"
                    : "using the local runtime"
                NSLog("[LukerEndpoint] Stored endpoint is invalid; %@: %@", fallbackNote, raw)
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "stored endpoint is invalid; \(fallbackNote): \(raw)"
                )
            }
            return LukerEndpointSelection(customBaseURL: nil)
        }
        return LukerEndpointSelection(customBaseURL: url)
    }

    /// Accepts an absolute http(s) origin with an optional port. Rejects
    /// paths, queries, fragments, userinfo, percent-encoded hosts, and
    /// whitespace, mirroring `normalizeCustomBaseUrl` in the HarmonyOS shell.
    func normalize(_ raw: String?) -> URL? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        guard !trimmed.contains("\\"), trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
            return nil
        }
        guard let components = URLComponents(string: trimmed) else { return nil }
        guard let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        guard let host = components.host, !host.isEmpty else { return nil }
        guard !(components.percentEncodedHost ?? "").contains("%") else { return nil }
        guard host.contains(where: { $0 != "." && $0 != "-" }) else { return nil }
        guard components.user == nil, components.password == nil else { return nil }
        guard components.query == nil, components.fragment == nil else { return nil }
        guard components.path.isEmpty || components.path == "/" else { return nil }
        if let port = components.port, !(1...65535).contains(port) {
            return nil
        }
        var normalized = components
        normalized.scheme = scheme
        normalized.host = host.lowercased()
        normalized.path = ""
        guard let url = normalized.url else { return nil }
        var value = url.absoluteString
        while value.hasSuffix("/") {
            value.removeLast()
        }
        return URL(string: value)
    }

    func save(_ raw: String?) throws -> URL? {
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty {
            if LukerBuildFlavor.isLite {
                throw LukerEndpointError.invalidURL
            }
            reset()
            return nil
        }
        guard let url = normalize(trimmed) else {
            throw LukerEndpointError.invalidURL
        }
        defaults.set(url.absoluteString, forKey: Self.storageKey)
        return url
    }

    func reset() {
        defaults.removeObject(forKey: Self.storageKey)
    }
}

/// Routes the `luker://` and `luker-lite://` deep links and Home Screen quick
/// actions. `.../endpoint` opens the endpoint editor; other paths simply
/// foreground the active scene without reloading the WebView.
final class LukerDeepLinkRouter {
    static let shared = LukerDeepLinkRouter()
    static let openEndpointSettings = Notification.Name("LukerOpenEndpointSettings")
    static let endpointShortcutTypeSuffix = ".shortcut.endpoint"

    private let lock = NSLock()
    private var pendingEndpointSettingsFlag = false

    private init() {}

    var pendingEndpointSettings: Bool {
        lock.lock()
        defer { lock.unlock() }
        return pendingEndpointSettingsFlag
    }

    @discardableResult
    func handle(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "luker" || scheme == "luker-lite" else {
            return false
        }
        switch url.host?.lowercased() ?? "" {
        case "endpoint":
            requestEndpointSettings()
            return true
        case "chat", "open", "":
            return true
        default:
            return false
        }
    }

    func markPendingEndpointSettings() {
        lock.lock()
        pendingEndpointSettingsFlag = true
        lock.unlock()
    }

    func requestEndpointSettings() {
        markPendingEndpointSettings()
        if Thread.isMainThread {
            NotificationCenter.default.post(name: Self.openEndpointSettings, object: nil)
        } else {
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: Self.openEndpointSettings, object: nil)
            }
        }
    }

    func consumePendingEndpointSettings() -> Bool {
        lock.lock()
        defer {
            pendingEndpointSettingsFlag = false
            lock.unlock()
        }
        return pendingEndpointSettingsFlag
    }
}

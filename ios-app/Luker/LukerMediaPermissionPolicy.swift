// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation

enum LukerMediaPermissionPolicy {
    /// Returns true only when `originHost`/`port`/`scheme` match the scheme,
    /// host, and effective port of an `http`/`https` `activeEndpointURL`.
    static func shouldAllowCameraCapture(
        originHost: String?,
        port: Int?,
        scheme: String?,
        activeEndpointURL: URL?
    ) -> Bool {
        guard let originScheme = normalizedHttpScheme(scheme),
              let originHost = normalizedHost(originHost),
              let normalizedOriginPort = normalizedPort(port, scheme: originScheme),
              let activeEndpointURL,
              let activeScheme = normalizedHttpScheme(activeEndpointURL.scheme),
              let activeHost = normalizedHost(activeEndpointURL.host),
              let normalizedActivePort = normalizedPort(activeEndpointURL.port, scheme: activeScheme) else {
            return false
        }

        return originScheme == activeScheme
            && originHost == activeHost
            && normalizedOriginPort == normalizedActivePort
    }

    /// Returns true when the calling main-frame origin matches `activeEndpointURL`
    /// or represents a same-hostname default-port `http -> https` TLS upgrade.
    /// Never permits `https -> http` downgrades or cross-port matches.
    static func shouldAllowPrivilegedBridge(
        originHost: String?,
        port: Int?,
        scheme: String?,
        activeEndpointURL: URL?
    ) -> Bool {
        if shouldAllowCameraCapture(
            originHost: originHost,
            port: port,
            scheme: scheme,
            activeEndpointURL: activeEndpointURL
        ) {
            return true
        }
        guard let originScheme = normalizedHttpScheme(scheme),
              originScheme == "https",
              let originHost = normalizedHost(originHost),
              let normalizedOriginPort = normalizedPort(port, scheme: originScheme),
              normalizedOriginPort == nil,
              let activeEndpointURL,
              let activeScheme = normalizedHttpScheme(activeEndpointURL.scheme),
              activeScheme == "http",
              let activeHost = normalizedHost(activeEndpointURL.host),
              let normalizedActivePort = normalizedPort(activeEndpointURL.port, scheme: activeScheme),
              normalizedActivePort == nil else {
            return false
        }
        return originHost == activeHost
    }

    /// Returns true only when the request originates from the main frame and the
    /// top-level document URL, delegate origin, and initiating frame origin all
    /// match `activeEndpointURL`.
    static func shouldAllowCameraCapture(
        isMainFrame: Bool,
        topLevelURL: URL?,
        originHost: String?,
        originPort: Int?,
        originScheme: String?,
        frameOriginHost: String?,
        frameOriginPort: Int?,
        frameOriginScheme: String?,
        activeEndpointURL: URL?
    ) -> Bool {
        guard isMainFrame, let topLevelURL else {
            return false
        }
        return shouldAllowCameraCapture(
            originHost: topLevelURL.host,
            port: topLevelURL.port,
            scheme: topLevelURL.scheme,
            activeEndpointURL: activeEndpointURL
        ) && shouldAllowCameraCapture(
            originHost: originHost,
            port: originPort,
            scheme: originScheme,
            activeEndpointURL: activeEndpointURL
        ) && shouldAllowCameraCapture(
            originHost: frameOriginHost,
            port: frameOriginPort,
            scheme: frameOriginScheme,
            activeEndpointURL: activeEndpointURL
        )
    }

    private static func normalizedHttpScheme(_ raw: String?) -> String? {
        guard let scheme = raw?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        return scheme
    }

    private static func normalizedHost(_ raw: String?) -> String? {
        guard let trimmed = raw?.lowercased(), !trimmed.isEmpty else {
            return nil
        }
        if trimmed.hasPrefix("["), trimmed.hasSuffix("]"), trimmed.count > 2 {
            return String(trimmed.dropFirst().dropLast())
        }
        return trimmed
    }

    /// Normalizes omitted, zero (`WKSecurityOrigin.port`), and scheme default
    /// ports to `nil`. Rejects out-of-range ports.
    private static func normalizedPort(_ raw: Int?, scheme: String) -> Int?? {
        guard let raw else {
            return .some(nil)
        }
        if raw < 0 || raw > 65535 {
            return nil
        }
        if raw == 0
            || (scheme == "http" && raw == 80)
            || (scheme == "https" && raw == 443) {
            return .some(nil)
        }
        return .some(raw)
    }
}

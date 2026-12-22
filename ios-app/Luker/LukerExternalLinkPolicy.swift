// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
#if canImport(WebKit)
import WebKit
#endif

enum LukerLinkRoute: Equatable {
    case inApp
    case systemBrowser
    case popup
}

/// Process-wide copy of the "open external links in the system browser"
/// preference. The page pushes it through the bridge after loading; the
/// navigation and UI delegates read it on every request.
final class LukerExternalLinkSettings {
    static let shared = LukerExternalLinkSettings()

    var openExternally = true

    private init() {}
}

/// Decides where a navigation or new-window request is handled.
///
/// Only `http` and `https` URLs whose origin differs from the app origin can
/// leave the app. Every other scheme (`blob:`, `data:`, `about:`, `file:`) —
/// and everything without an authority — stays in the app. A page that is
/// itself outside the app origin is a session the app admitted on purpose — a
/// server redirect into a sign-in page, for instance — and the page's own
/// navigations, form posts included, belong to that session. They stay in the
/// WebView regardless of the target and of the toggle, because the app page is
/// already off screen and the system browser would break the flow mid-way. An
/// empty or unknown current URL counts as the app page.
enum LukerExternalLinkPolicy {
    /// The lowercased `scheme://host[:port]` part of `url`, with the scheme
    /// default port dropped. Returns an empty string when the URL has no
    /// scheme or no authority.
    static func origin(of url: URL?) -> String {
        guard let url,
              let scheme = url.scheme?.lowercased(),
              let rawHost = url.host?.lowercased(),
              !rawHost.isEmpty else {
            return ""
        }
        let host = (rawHost.contains(":") && !rawHost.hasPrefix("["))
            ? "[\(rawHost)]"
            : rawHost
        let usesDefaultPort = (scheme == "http" && url.port == 80)
            || (scheme == "https" && url.port == 443)
        if let port = url.port, !usesDefaultPort {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    static func isExternal(_ url: URL?, appOrigin: String) -> Bool {
        guard let scheme = url?.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return false
        }
        let origin = origin(of: url)
        return !origin.isEmpty && origin != appOrigin
    }

    static func hasWindowFeatures(
        x: NSNumber?,
        y: NSNumber?,
        width: NSNumber?,
        height: NSNumber?,
        menuBarVisibility: NSNumber?,
        statusBarVisibility: NSNumber?,
        toolbarsVisibility: NSNumber?,
        allowsResizing: NSNumber?
    ) -> Bool {
        x != nil
            || y != nil
            || width != nil
            || height != nil
            || menuBarVisibility != nil
            || statusBarVisibility != nil
            || toolbarsVisibility != nil
            || allowsResizing != nil
    }

    #if canImport(WebKit)
    static func hasWindowFeatures(_ features: WKWindowFeatures) -> Bool {
        hasWindowFeatures(
            x: features.x,
            y: features.y,
            width: features.width,
            height: features.height,
            menuBarVisibility: features.menuBarVisibility,
            statusBarVisibility: features.statusBarVisibility,
            toolbarsVisibility: features.toolbarsVisibility,
            allowsResizing: features.allowsResizing
        )
    }
    #endif

    /// A form post that opens a new window carries its body in the request;
    /// the system browser only receives a URL, so handing it over would drop
    /// the body and break the session.
    static func isPostNavigationRequest(_ request: URLRequest) -> Bool {
        if request.httpMethod?.uppercased() == "POST" {
            return true
        }
        return request.httpBody != nil || request.httpBodyStream != nil
    }

    /// Routes a main-frame navigation. `currentURL` is the URL the main frame is
    /// on right before this request; a frame that is already outside the app
    /// origin keeps the request in the app so an admitted redirect session
    /// survives. `routeNewWindow` deliberately takes no current URL: a new
    /// window starts from the page that opened it and is not part of that
    /// session.
    static func routeTopLevelNavigation(
        url: URL?,
        currentURL: URL?,
        appOrigin: String,
        openExternally: Bool
    ) -> LukerLinkRoute {
        let currentOrigin = origin(of: currentURL)
        if !currentOrigin.isEmpty && currentOrigin != appOrigin {
            return .inApp
        }
        guard isExternal(url, appOrigin: appOrigin) else {
            return .inApp
        }
        return openExternally ? .systemBrowser : .inApp
    }

    /// Routes a page-initiated new-window request (`window.open`, `target="_blank"`,
    /// or `<form target="_blank">`). Requests carrying explicit window features or
    /// a POST body always stay in an in-app popup regardless of the external-link
    /// toggle; other requests follow the top-level external-link rule and still
    /// open in an in-app popup when kept in the app.
    static func routeNewWindow(
        url: URL?,
        hasWindowFeatures: Bool,
        isPostRequest: Bool = false,
        appOrigin: String,
        openExternally: Bool
    ) -> LukerLinkRoute {
        if hasWindowFeatures || isPostRequest {
            return .popup
        }
        return routeTopLevelNavigation(
            url: url,
            currentURL: nil,
            appOrigin: appOrigin,
            openExternally: openExternally
        )
    }
}

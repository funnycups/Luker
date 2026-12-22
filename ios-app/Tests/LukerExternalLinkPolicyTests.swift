// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import WebKit
import XCTest

final class LukerExternalLinkPolicyTests: XCTestCase {
    private let appOrigin = "http://127.0.0.1:8000"

    func testOriginNormalizesCaseDefaultPortsAndIpv6() {
        XCTAssertEqual(LukerExternalLinkPolicy.origin(of: URL(string: "HTTPS://Example.COM:443/path")), "https://example.com")
        XCTAssertEqual(LukerExternalLinkPolicy.origin(of: URL(string: "http://example.com:80/a")), "http://example.com")
        XCTAssertEqual(LukerExternalLinkPolicy.origin(of: URL(string: "http://127.0.0.1:8000/chat")), "http://127.0.0.1:8000")
        XCTAssertEqual(LukerExternalLinkPolicy.origin(of: URL(string: "http://[::1]:8000/chat")), "http://[::1]:8000")
        XCTAssertEqual(LukerExternalLinkPolicy.origin(of: URL(string: "https://[::1]:443/chat")), "https://[::1]")
        XCTAssertEqual(LukerExternalLinkPolicy.origin(of: URL(string: "about:blank")), "")
        XCTAssertEqual(LukerExternalLinkPolicy.origin(of: nil), "")
    }

    func testTopLevelNavigationRoutesExternalLinksByToggle() {
        let external = URL(string: "https://example.com/x")
        let current = URL(string: "\(appOrigin)/")

        XCTAssertEqual(
            LukerExternalLinkPolicy.routeTopLevelNavigation(
                url: external,
                currentURL: current,
                appOrigin: appOrigin,
                openExternally: true
            ),
            .systemBrowser
        )
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeTopLevelNavigation(
                url: external,
                currentURL: current,
                appOrigin: appOrigin,
                openExternally: false
            ),
            .inApp
        )
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeTopLevelNavigation(
                url: URL(string: "\(appOrigin)/chat"),
                currentURL: current,
                appOrigin: appOrigin,
                openExternally: true
            ),
            .inApp
        )
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeTopLevelNavigation(
                url: URL(string: "http://127.0.0.1:8001/"),
                currentURL: current,
                appOrigin: appOrigin,
                openExternally: true
            ),
            .systemBrowser
        )
    }

    func testNonHttpSchemesStayInApp() {
        let current = URL(string: "\(appOrigin)/")
        for raw in [
            "about:blank",
            "blob:\(appOrigin)/0f1e",
            "data:text/html,hello",
            "file:///tmp/x.html",
        ] {
            XCTAssertEqual(
                LukerExternalLinkPolicy.routeTopLevelNavigation(
                    url: URL(string: raw),
                    currentURL: current,
                    appOrigin: appOrigin,
                    openExternally: true
                ),
                .inApp,
                raw
            )
            XCTAssertEqual(
                LukerExternalLinkPolicy.routeNewWindow(
                    url: URL(string: raw),
                    hasWindowFeatures: false,
                    appOrigin: appOrigin,
                    openExternally: true
                ),
                .inApp,
                raw
            )
        }
    }

    func testExternalCurrentPageKeepsItsOwnNavigationsInApp() {
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeTopLevelNavigation(
                url: URL(string: "https://example.com/session"),
                currentURL: URL(string: "https://example.com/signin"),
                appOrigin: appOrigin,
                openExternally: true
            ),
            .inApp
        )
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeTopLevelNavigation(
                url: URL(string: "https://other.example/y"),
                currentURL: URL(string: "https://example.com/x"),
                appOrigin: appOrigin,
                openExternally: true
            ),
            .inApp
        )
    }

    func testEmptyOrUnknownCurrentPageCountsAsAppPage() {
        let external = URL(string: "https://example.com/a")
        for current in [URL(string: "\(appOrigin)/"), URL(string: "about:blank"), nil] {
            XCTAssertEqual(
                LukerExternalLinkPolicy.routeTopLevelNavigation(
                    url: external,
                    currentURL: current,
                    appOrigin: appOrigin,
                    openExternally: true
                ),
                .systemBrowser
            )
        }
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeTopLevelNavigation(
                url: external,
                currentURL: URL(string: "about:blank"),
                appOrigin: appOrigin,
                openExternally: false
            ),
            .inApp
        )
    }

    func testFeaturePopupStaysInAppRegardlessOfToggle() {
        let authURL = URL(string: "https://example.com/auth")
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeNewWindow(
                url: authURL,
                hasWindowFeatures: true,
                appOrigin: appOrigin,
                openExternally: true
            ),
            .popup
        )
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeNewWindow(
                url: authURL,
                hasWindowFeatures: true,
                appOrigin: appOrigin,
                openExternally: false
            ),
            .popup
        )
    }

    func testPostFormNewWindowStaysInAppRegardlessOfToggle() {
        let postURL = URL(string: "https://example.com/submit")
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeNewWindow(
                url: postURL,
                hasWindowFeatures: false,
                isPostRequest: true,
                appOrigin: appOrigin,
                openExternally: true
            ),
            .popup
        )

        var postRequest = URLRequest(url: postURL!)
        postRequest.httpMethod = "POST"
        XCTAssertTrue(LukerExternalLinkPolicy.isPostNavigationRequest(postRequest))

        let getRequest = URLRequest(url: postURL!)
        XCTAssertFalse(LukerExternalLinkPolicy.isPostNavigationRequest(getRequest))
    }

    func testFeaturelessNewWindowFollowsTopLevelRule() {
        let external = URL(string: "https://example.com/x")
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeNewWindow(
                url: external,
                hasWindowFeatures: false,
                appOrigin: appOrigin,
                openExternally: true
            ),
            .systemBrowser
        )
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeNewWindow(
                url: external,
                hasWindowFeatures: false,
                appOrigin: appOrigin,
                openExternally: false
            ),
            .inApp
        )
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeNewWindow(
                url: URL(string: "\(appOrigin)/auth"),
                hasWindowFeatures: false,
                appOrigin: appOrigin,
                openExternally: true
            ),
            .inApp
        )
    }

    func testConfiguredRemoteEndpointActsAsAppOrigin() {
        let configured = LukerExternalLinkPolicy.origin(of: URL(string: "https://chat.example.net:8443/luker"))
        XCTAssertEqual(configured, "https://chat.example.net:8443")
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeNewWindow(
                url: URL(string: "https://chat.example.net:8443/auth"),
                hasWindowFeatures: false,
                appOrigin: configured,
                openExternally: true
            ),
            .inApp
        )
        XCTAssertEqual(
            LukerExternalLinkPolicy.routeNewWindow(
                url: URL(string: "https://example.com/auth"),
                hasWindowFeatures: false,
                appOrigin: configured,
                openExternally: true
            ),
            .systemBrowser
        )
    }

    func testHasWindowFeaturesDetectsAnyExplicitFeatureAttribute() {
        XCTAssertFalse(LukerExternalLinkPolicy.hasWindowFeatures(
            x: nil,
            y: nil,
            width: nil,
            height: nil,
            menuBarVisibility: nil,
            statusBarVisibility: nil,
            toolbarsVisibility: nil,
            allowsResizing: nil
        ))
        XCTAssertTrue(LukerExternalLinkPolicy.hasWindowFeatures(
            x: nil,
            y: nil,
            width: 500,
            height: 600,
            menuBarVisibility: nil,
            statusBarVisibility: nil,
            toolbarsVisibility: nil,
            allowsResizing: nil
        ))
        XCTAssertTrue(LukerExternalLinkPolicy.hasWindowFeatures(
            x: nil,
            y: nil,
            width: nil,
            height: nil,
            menuBarVisibility: nil,
            statusBarVisibility: nil,
            toolbarsVisibility: false,
            allowsResizing: nil
        ))
    }

    func testRealWebKitWindowFeaturesAndIframeOAuthPopupFlow() {
        final class OfflinePopupNavigationDelegate: NSObject, WKNavigationDelegate {
            func webView(
                _ webView: WKWebView,
                decidePolicyFor navigationAction: WKNavigationAction,
                decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
            ) {
                let scheme = navigationAction.request.url?.scheme?.lowercased() ?? ""
                decisionHandler(scheme == "about" ? .allow : .cancel)
            }

            func webView(
                _ webView: WKWebView,
                decidePolicyFor navigationResponse: WKNavigationResponse,
                decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
            ) {
                let scheme = navigationResponse.response.url?.scheme?.lowercased() ?? ""
                decisionHandler(scheme == "about" ? .allow : .cancel)
            }

            func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
                let scheme = webView.url?.scheme?.lowercased() ?? ""
                if !scheme.isEmpty && scheme != "about" {
                    webView.stopLoading()
                }
            }
        }

        final class HostDelegate: NSObject, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
            let appOrigin: String
            let popupNavigationDelegate = OfflinePopupNavigationDelegate()
            var openExternally: Bool
            var observedRoutes: [(String, LukerLinkRoute)] = []
            var openedExternally: [String] = []
            var popups: [WKWebView] = []
            var didClosePopup = false
            var receivedMessage: String?
            var onReady: (() -> Void)?
            var onMessage: (() -> Void)?
            var onClose: (() -> Void)?
            var onSystemBrowser: (() -> Void)?
            var onPopupCreated: (() -> Void)?

            init(appOrigin: String, openExternally: Bool) {
                self.appOrigin = appOrigin
                self.openExternally = openExternally
            }

            func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
                if let body = message.body as? String, body == "ready" {
                    onReady?()
                    return
                }
                receivedMessage = message.body as? String
                onMessage?()
            }

            func webView(
                _ webView: WKWebView,
                decidePolicyFor navigationAction: WKNavigationAction,
                decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
            ) {
                if navigationAction.targetFrame == nil {
                    decisionHandler(.allow)
                    return
                }
                if let targetFrame = navigationAction.targetFrame, !targetFrame.isMainFrame {
                    decisionHandler(.allow)
                    return
                }
                let url = navigationAction.request.url
                let route = LukerExternalLinkPolicy.routeTopLevelNavigation(
                    url: url,
                    currentURL: webView.url,
                    appOrigin: appOrigin,
                    openExternally: openExternally
                )
                if route == .systemBrowser {
                    if let url {
                        openedExternally.append(url.absoluteString)
                    }
                    onSystemBrowser?()
                    decisionHandler(.cancel)
                    return
                }
                decisionHandler(.allow)
            }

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
                    appOrigin: appOrigin,
                    openExternally: openExternally
                )
                observedRoutes.append((url?.absoluteString ?? "", route))
                if route == .systemBrowser {
                    if let url {
                        openedExternally.append(url.absoluteString)
                    }
                    onSystemBrowser?()
                    return nil
                }
                configuration.userContentController = WKUserContentController()
                let popup = WKWebView(frame: NSRect(x: 0, y: 0, width: 320, height: 320), configuration: configuration)
                popup.uiDelegate = self
                popup.navigationDelegate = popupNavigationDelegate
                popups.append(popup)
                onPopupCreated?()
                return popup
            }

            func webViewDidClose(_ webView: WKWebView) {
                didClosePopup = true
                onClose?()
            }
        }

        let ucc = WKUserContentController()
        let config = WKWebViewConfiguration()
        config.userContentController = ucc
        let mainWebView = WKWebView(frame: NSRect(x: 0, y: 0, width: 400, height: 400), configuration: config)
        let delegate = HostDelegate(appOrigin: appOrigin, openExternally: false)
        ucc.add(delegate, name: "testBridge")
        ucc.addUserScript(WKUserScript(
            source: "window.__parentBridgeInstalled = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
        mainWebView.uiDelegate = delegate
        mainWebView.navigationDelegate = delegate

        let iframeHtml = """
        <!doctype html><html><body>
        <script>
        window.addEventListener('message', (e) => {
          window.parent.postMessage(JSON.stringify(e.data), '*');
        });
        window.__startOAuth = () => {
          const popup = window.open('about:blank', '_blank');
          if (!popup) return false;
          popup.document.write('<script>window.opener.postMessage({token:"ok",leaked:!!window.__parentBridgeInstalled},"*");window.close();<\\/script>');
          return true;
        };
        </script>
        </body></html>
        """
        let escapedIframe = iframeHtml
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "\n", with: " ")
        let mainHtml = """
        <!doctype html><html><body>
        <a id="blankExtLink" href="https://example.com/anchor" target="_blank">anchor</a>
        <a id="sameWinExtLink" href="https://example.com/same-window">same</a>
        <form id="postPopupForm" method="post" target="_blank" action="https://example.com/form-post">
          <input name="state" value="abc">
          <button id="postPopupSubmit" type="submit">post</button>
        </form>
        <iframe id="embed" srcdoc="\(escapedIframe)"></iframe>
        <script>
        window.addEventListener('message', (e) => {
          window.webkit.messageHandlers.testBridge.postMessage(e.data);
        });
        window.addEventListener('load', () => {
          window.webkit.messageHandlers.testBridge.postMessage('ready');
        });
        </script>
        </body></html>
        """

        let loadExp = expectation(description: "main page loaded")
        delegate.onReady = {
            delegate.onReady = nil
            loadExp.fulfill()
        }
        mainWebView.loadHTMLString(mainHtml, baseURL: URL(string: "\(appOrigin)/"))
        wait(for: [loadExp], timeout: 5.0)

        // 1. Toggle OFF: iframe window.open(url, "_blank") opens in popup without replacing main WebView,
        // delivers OAuth payload via window.opener without leaking parent bridge, and closes via window.close().
        let messageExp = expectation(description: "iframe received OAuth postMessage")
        let closeExp = expectation(description: "popup closed via window.close")
        delegate.onMessage = { messageExp.fulfill() }
        delegate.onClose = { closeExp.fulfill() }

        let openExp = expectation(description: "iframe window.open returned handle")
        mainWebView.evaluateJavaScript("document.getElementById('embed').contentWindow.__startOAuth()") { result, error in
            XCTAssertNil(error)
            XCTAssertEqual(result as? Bool, true)
            openExp.fulfill()
        }
        wait(for: [openExp, messageExp, closeExp], timeout: 5.0)

        XCTAssertEqual(mainWebView.url?.absoluteString, "\(appOrigin)/")
        XCTAssertEqual(delegate.receivedMessage, "{\"token\":\"ok\",\"leaked\":false}")
        XCTAssertTrue(delegate.didClosePopup)

        // 2. Toggle OFF: <a target="_blank"> external link opens in an in-app popup instead of replacing main WebView.
        let anchorInAppExp = expectation(description: "target=_blank opened in popup when toggle is off")
        delegate.onPopupCreated = { anchorInAppExp.fulfill() }
        mainWebView.evaluateJavaScript("document.getElementById('blankExtLink').click()") { _, _ in }
        wait(for: [anchorInAppExp], timeout: 5.0)
        delegate.onPopupCreated = nil
        XCTAssertEqual(delegate.observedRoutes.last?.0, "https://example.com/anchor")
        XCTAssertEqual(delegate.observedRoutes.last?.1, .inApp)
        XCTAssertEqual(mainWebView.url?.absoluteString, "\(appOrigin)/")

        // 3. Toggle ON: feature-bearing OAuth popup still routes to .popup, while featureless external link routes to .systemBrowser.
        delegate.openExternally = true
        let featureExp = expectation(description: "feature popup routed to .popup")
        mainWebView.evaluateJavaScript("window.open('https://example.com/oauth', 'oauth-win', 'width=480,height=640') != null") { result, error in
            XCTAssertNil(error)
            XCTAssertEqual(result as? Bool, true)
            featureExp.fulfill()
        }
        wait(for: [featureExp], timeout: 5.0)
        XCTAssertEqual(delegate.observedRoutes.last?.0, "https://example.com/oauth")
        XCTAssertEqual(delegate.observedRoutes.last?.1, .popup)

        // 4. Toggle ON: POST form targeting _blank stays in an in-app popup so the POST body is not dropped.
        let postPopupExp = expectation(description: "POST target=_blank routed to .popup")
        delegate.onPopupCreated = { postPopupExp.fulfill() }
        mainWebView.evaluateJavaScript("document.getElementById('postPopupSubmit').click()") { _, _ in }
        wait(for: [postPopupExp], timeout: 5.0)
        delegate.onPopupCreated = nil
        XCTAssertEqual(delegate.observedRoutes.last?.0, "https://example.com/form-post")
        XCTAssertEqual(delegate.observedRoutes.last?.1, .popup)
        XCTAssertEqual(mainWebView.url?.absoluteString, "\(appOrigin)/")

        // 5. Toggle ON: featureless external window.open and <a target="_blank"> go to the system browser without altering main WebView.
        let browserExp = expectation(description: "featureless external window.open routed to .systemBrowser")
        delegate.onSystemBrowser = { browserExp.fulfill() }
        mainWebView.evaluateJavaScript("window.open('https://example.com/docs', '_blank', 'noopener,noreferrer')") { _, _ in }
        wait(for: [browserExp], timeout: 5.0)

        let anchorBrowserExp = expectation(description: "target=_blank routed to .systemBrowser when toggle is on")
        delegate.onSystemBrowser = { anchorBrowserExp.fulfill() }
        mainWebView.evaluateJavaScript("document.getElementById('blankExtLink').click()") { _, _ in }
        wait(for: [anchorBrowserExp], timeout: 5.0)

        // 6. Toggle ON: ordinary same-window external navigation still goes to the system browser.
        let sameWinBrowserExp = expectation(description: "same-window external link routed to .systemBrowser")
        delegate.onSystemBrowser = { sameWinBrowserExp.fulfill() }
        mainWebView.evaluateJavaScript("document.getElementById('sameWinExtLink').click()") { _, _ in }
        wait(for: [sameWinBrowserExp], timeout: 5.0)
        delegate.onSystemBrowser = nil

        XCTAssertEqual(delegate.openedExternally, [
            "https://example.com/docs",
            "https://example.com/anchor",
            "https://example.com/same-window",
        ])
        XCTAssertEqual(mainWebView.url?.absoluteString, "\(appOrigin)/")
    }
}

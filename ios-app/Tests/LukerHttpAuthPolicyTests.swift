// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Darwin
import Foundation
import WebKit
import XCTest

final class LukerHttpAuthPolicyTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "com.luker.tests.httpauth.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() {
        if let suiteName {
            defaults?.removePersistentDomain(forName: suiteName)
        }
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    func testInitialChallengeReusesStoredCredentialsAcrossMultipleDownloadsAndPopups() {
        let stored = LukerHttpAuthCredentials(username: "alice", password: "secret")

        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 0,
                stored: stored,
                lastAttempted: nil
            ),
            .useStoredCredentials(stored)
        )

        // Subsequent SPA WKDownload / popup initial challenges (previousFailureCount == 0)
        // must continue reusing stored credentials even when recentHttpAuthAttempts matches.
        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 0,
                stored: stored,
                lastAttempted: stored
            ),
            .useStoredCredentials(stored)
        )
    }

    func testInitialChallengeWithoutStoredCredentialsPromptsWithoutClearingStore() {
        let lastAttempted = LukerHttpAuthCredentials(username: "bob", password: "old")

        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 0,
                stored: nil,
                lastAttempted: nil
            ),
            .promptUser(prefill: nil, clearStoredCredentials: false)
        )
        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 0,
                stored: nil,
                lastAttempted: lastAttempted
            ),
            .promptUser(prefill: lastAttempted, clearStoredCredentials: false)
        )
    }

    func testRejectedChallengeClearsStoredCredentialsAndPrefillsLastAttemptOrStored() {
        let stored = LukerHttpAuthCredentials(username: "alice", password: "wrong")
        let updatedAttempt = LukerHttpAuthCredentials(username: "alice", password: "wrong-2")

        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 1,
                stored: stored,
                lastAttempted: stored
            ),
            .promptUser(prefill: stored, clearStoredCredentials: true)
        )
        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 1,
                stored: stored,
                lastAttempted: nil
            ),
            .promptUser(prefill: stored, clearStoredCredentials: true)
        )
        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 2,
                stored: nil,
                lastAttempted: updatedAttempt
            ),
            .promptUser(prefill: updatedAttempt, clearStoredCredentials: false)
        )
    }

    func testStaleConcurrentFailureReusesUpdatedStoredCredentialsInsteadOfClearingStore() {
        let stale = LukerHttpAuthCredentials(username: "alice", password: "expired")
        let updated = LukerHttpAuthCredentials(username: "alice", password: "rotated")

        // Connection B failed with `stale` after Connection A already updated the store to `updated`.
        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 1,
                stored: updated,
                lastAttempted: updated,
                failedCredentials: stale
            ),
            .useStoredCredentials(updated)
        )

        // If `updated` itself is later rejected on the retry (`failedCredentials == updated`),
        // the policy clears the store and prompts with `updated` prefilled.
        XCTAssertEqual(
            LukerHttpAuthPolicy.decide(
                previousFailureCount: 2,
                stored: updated,
                lastAttempted: updated,
                failedCredentials: updated
            ),
            .promptUser(prefill: updated, clearStoredCredentials: true)
        )
    }

    func testRealWebKitConcurrentStaleChallengePreservesRotatedStoredCredentials() throws {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        XCTAssertEqual(bindRes, 0)
        XCTAssertEqual(Darwin.listen(fd, 8), 0)
        defer { Darwin.close(fd) }

        var bound = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &bound) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &len)
            }
        }
        let port = Int(UInt16(bigEndian: bound.sin_port))
        let validHeader = "Authorization: Basic \(Data("alice:rotated".utf8).base64EncodedString())"

        DispatchQueue.global(qos: .userInitiated).async {
            while true {
                let client = Darwin.accept(fd, nil, nil)
                if client < 0 { break }
                DispatchQueue.global(qos: .userInitiated).async {
                    var noSigPipe: Int32 = 1
                    setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
                    defer {
                        _ = Darwin.shutdown(client, SHUT_WR)
                        Darwin.close(client)
                    }
                    var reqData = Data()
                    var buf = [UInt8](repeating: 0, count: 4096)
                    while reqData.range(of: Data("\r\n\r\n".utf8)) == nil && reqData.count < 16384 {
                        let n = Darwin.read(client, &buf, buf.count)
                        if n <= 0 { return }
                        reqData.append(buf, count: n)
                    }
                    let req = String(decoding: reqData, as: UTF8.self)
                    let resp: String
                    if req.contains(validHeader) {
                        resp = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                    } else {
                        resp = "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"Luker\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    _ = resp.withCString { Darwin.write(client, $0, strlen($0)) }
                }
            }
        }

        let store = LukerHttpAuthStore(defaults: defaults)
        let stale = LukerHttpAuthCredentials(username: "alice", password: "expired")
        let rotated = LukerHttpAuthCredentials(username: "alice", password: "rotated")
        store.save(host: "127.0.0.1", port: port, realm: "Luker", credentials: stale)

        final class ConcurrentAuthCoordinator: NSObject, WKNavigationDelegate {
            let store: LukerHttpAuthStore
            let rotated: LukerHttpAuthCredentials
            var recentAttempts: [String: LukerHttpAuthCredentials] = [:]
            var promptCount = 0
            var heldStaleRejection: (() -> Void)?
            var onFirstStaleRejectionHeld: (() -> Void)?
            var onFinishedCount = 0
            var onAllFinished: (() -> Void)?
            var holdNextFailure = true

            init(store: LukerHttpAuthStore, rotated: LukerHttpAuthCredentials) {
                self.store = store
                self.rotated = rotated
            }

            func webView(
                _ webView: WKWebView,
                didReceive challenge: URLAuthenticationChallenge,
                completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
            ) {
                let space = challenge.protectionSpace
                let host = space.host
                let realm = space.realm ?? ""
                let key = LukerHttpAuthStore.storageKey(host: host, port: space.port, realm: realm)

                // Simulate Connection B sending stale credentials while Connection A rotates them:
                // hold Connection B's previousFailureCount == 1 callback until Connection A has saved `rotated`.
                if challenge.previousFailureCount == 1, holdNextFailure {
                    holdNextFailure = false
                    heldStaleRejection = { [weak self] in
                        self?.resolveChallenge(challenge, host: host, port: space.port, realm: realm, key: key, completionHandler: completionHandler)
                    }
                    onFirstStaleRejectionHeld?()
                    return
                }

                resolveChallenge(challenge, host: host, port: space.port, realm: realm, key: key, completionHandler: completionHandler)
            }

            private func resolveChallenge(
                _ challenge: URLAuthenticationChallenge,
                host: String,
                port: Int,
                realm: String,
                key: String,
                completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
            ) {
                let failed: LukerHttpAuthCredentials?
                if challenge.previousFailureCount > 0,
                   let proposed = challenge.proposedCredential,
                   proposed.hasPassword,
                   let user = proposed.user,
                   let password = proposed.password {
                    failed = LukerHttpAuthCredentials(username: user, password: password)
                } else {
                    failed = nil
                }

                let action = LukerHttpAuthPolicy.decide(
                    previousFailureCount: challenge.previousFailureCount,
                    stored: store.load(host: host, port: port, realm: realm),
                    lastAttempted: recentAttempts[key],
                    failedCredentials: failed
                )
                switch action {
                case .useStoredCredentials(let creds):
                    recentAttempts[key] = creds
                    completionHandler(
                        .useCredential,
                        URLCredential(user: creds.username, password: creds.password, persistence: .none)
                    )
                case .promptUser(_, let clearStored):
                    if clearStored {
                        store.clear(host: host, port: port, realm: realm)
                    }
                    promptCount += 1
                    store.save(host: host, port: port, realm: realm, credentials: rotated)
                    recentAttempts[key] = rotated
                    completionHandler(
                        .useCredential,
                        URLCredential(user: rotated.username, password: rotated.password, persistence: .none)
                    )
                }
            }

            func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
                onFinishedCount += 1
                if onFinishedCount == 1 {
                    let releaseHeld = heldStaleRejection
                    heldStaleRejection = nil
                    releaseHeld?()
                } else if onFinishedCount == 2 {
                    onAllFinished?()
                }
            }
        }

        let coordinator = ConcurrentAuthCoordinator(store: store, rotated: rotated)
        let configA = WKWebViewConfiguration()
        configA.websiteDataStore = .nonPersistent()
        let configB = WKWebViewConfiguration()
        configB.websiteDataStore = .nonPersistent()
        let webViewA = WKWebView(frame: .zero, configuration: configA)
        let webViewB = WKWebView(frame: .zero, configuration: configB)
        webViewA.navigationDelegate = coordinator
        webViewB.navigationDelegate = coordinator

        let url = URL(string: "http://127.0.0.1:\(port)/")!
        let heldExp = expectation(description: "first stale 401 held")
        let allDoneExp = expectation(description: "both webViews authenticated")
        coordinator.onFirstStaleRejectionHeld = {
            heldExp.fulfill()
        }
        coordinator.onAllFinished = {
            allDoneExp.fulfill()
        }

        webViewB.load(URLRequest(url: url))
        wait(for: [heldExp], timeout: 5.0)

        // Now webViewA hits stale 401, prompts once, rotates stored credentials to `rotated`,
        // and releases webViewB's held stale 401 upon finishing.
        webViewA.load(URLRequest(url: url))

        wait(for: [allDoneExp], timeout: 5.0)
        XCTAssertEqual(coordinator.promptCount, 1)
        XCTAssertEqual(store.load(host: "127.0.0.1", port: port, realm: "Luker"), rotated)
    }

    func testStorePersistsClearsAndNormalizesHostAndRealmWhitespace() {
        let store = LukerHttpAuthStore(defaults: defaults)
        let creds = LukerHttpAuthCredentials(username: "user1", password: "pw1")

        store.save(host: "  Example.COM \n", port: 8443, realm: " Luker Realm\r\n", credentials: creds)
        XCTAssertEqual(store.load(host: "example.com", port: 8443, realm: "Luker Realm"), creds)
        XCTAssertNil(store.load(host: "example.com", port: 8000, realm: "Luker Realm"))

        store.clear(host: "EXAMPLE.COM", port: 8443, realm: "Luker Realm")
        XCTAssertNil(store.load(host: "example.com", port: 8443, realm: "Luker Realm"))
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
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

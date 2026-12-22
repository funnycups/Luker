// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation

struct LukerHttpAuthCredentials: Equatable {
    let username: String
    let password: String
}

enum LukerHttpAuthAction: Equatable {
    case useStoredCredentials(LukerHttpAuthCredentials)
    case promptUser(prefill: LukerHttpAuthCredentials?, clearStoredCredentials: Bool)
}

enum LukerHttpAuthPolicy {
    /// Decides how to answer an HTTP Basic or Digest authentication challenge.
    ///
    /// An initial challenge (`previousFailureCount == 0`) reuses stored
    /// credentials silently so subsequent SPA downloads, subresource
    /// connections, and popup windows on the same protected origin do not
    /// invalidate saved credentials. When a follow-up challenge
    /// (`previousFailureCount > 0`) reports `failedCredentials` from an
    /// in-flight request that differ from newer `stored` credentials saved on a
    /// concurrent connection, the updated `stored` entry is reused instead of
    /// clearing the store. Otherwise any rejected stored entry is cleared and
    /// the dialog prefills `lastAttempted ?? failedCredentials ?? stored` for
    /// correction.
    static func decide(
        previousFailureCount: Int,
        stored: LukerHttpAuthCredentials?,
        lastAttempted: LukerHttpAuthCredentials?,
        failedCredentials: LukerHttpAuthCredentials? = nil
    ) -> LukerHttpAuthAction {
        if previousFailureCount == 0, let stored {
            return .useStoredCredentials(stored)
        }
        if previousFailureCount > 0,
           let stored,
           let failedCredentials,
           stored != failedCredentials {
            return .useStoredCredentials(stored)
        }
        let shouldClearStored = previousFailureCount > 0 && stored != nil
        return .promptUser(
            prefill: lastAttempted ?? failedCredentials ?? stored,
            clearStoredCredentials: shouldClearStored
        )
    }
}

/// Persists HTTP authentication credentials per endpoint and realm, mirroring
/// `LukerHttpAuthStore` in the Android shell. The store is what lets a second
/// launch load the endpoint without asking again; a rejected credential is
/// removed by the caller before the dialog reappears.
final class LukerHttpAuthStore {
    static let shared = LukerHttpAuthStore()

    private static let keyPrefix = "luker_http_auth"

    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    static func storageKey(host: String, port: Int, realm: String) -> String {
        let normalizedHost = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalizedRealm = realm.trimmingCharacters(in: .whitespacesAndNewlines)
        let raw = "\(normalizedHost)\n\(port)\n\(normalizedRealm)"
        let encoded = Data(raw.utf8).base64EncodedString()
        return "\(keyPrefix).\(encoded)"
    }

    func load(host: String, port: Int, realm: String) -> LukerHttpAuthCredentials? {
        let key = Self.storageKey(host: host, port: port, realm: realm)
        guard let username = defaults.string(forKey: key + ".username"),
              let password = defaults.string(forKey: key + ".password") else {
            return nil
        }
        return LukerHttpAuthCredentials(username: username, password: password)
    }

    func save(host: String, port: Int, realm: String, credentials: LukerHttpAuthCredentials) {
        let key = Self.storageKey(host: host, port: port, realm: realm)
        defaults.set(credentials.username, forKey: key + ".username")
        defaults.set(credentials.password, forKey: key + ".password")
    }

    func clear(host: String, port: Int, realm: String) {
        let key = Self.storageKey(host: host, port: port, realm: realm)
        defaults.removeObject(forKey: key + ".username")
        defaults.removeObject(forKey: key + ".password")
    }
}

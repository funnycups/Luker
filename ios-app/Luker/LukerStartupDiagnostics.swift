// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation

/// Persists the latest structured frontend startup diagnostics snapshot to a
/// dedicated file (`startup-state.json`) outside the rotating debug trail so
/// cold-start state and hanging/failing extensions remain diagnosable even
/// after long sessions or process death.
final class LukerStartupDiagnostics {
    static let shared = LukerStartupDiagnostics()

    static let fileName = "startup-state.json"

    private let lock = NSLock()
    private let writeQueue = DispatchQueue(label: "com.luker.startup-diagnostics", qos: .utility)
    private var directory: URL?
    private var latestSnapshot: String?

    private init() {}

    func attach(directory: URL) {
        lock.lock()
        defer { lock.unlock() }
        self.directory = directory
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    func write(_ json: String) {
        let trimmed = json.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let targetDir: URL?
        lock.lock()
        latestSnapshot = trimmed
        targetDir = directory
        lock.unlock()

        guard let targetDir else { return }
        writeQueue.async {
            do {
                try FileManager.default.createDirectory(at: targetDir, withIntermediateDirectories: true)
                let file = targetDir.appendingPathComponent(Self.fileName)
                try trimmed.write(to: file, atomically: true, encoding: .utf8)
            } catch {
                NSLog("[LukerStartupDiagnostics] Failed to persist startup snapshot: %@", String(describing: error))
            }
        }
    }

    func readSnapshot() -> String? {
        let memSnapshot: String?
        let targetDir: URL?
        lock.lock()
        memSnapshot = latestSnapshot
        targetDir = directory
        lock.unlock()

        if let memSnapshot, !memSnapshot.isEmpty {
            return memSnapshot
        }
        guard let targetDir else { return nil }
        let file = targetDir.appendingPathComponent(Self.fileName)
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        guard let text = try? String(contentsOf: file, encoding: .utf8),
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return text
    }
}

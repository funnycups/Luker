// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import XCTest

final class LukerDataDirectoryMigrationTests: XCTestCase {
    private var tempRoot: URL!
    private let fileManager = FileManager.default

    override func setUpWithError() throws {
        try super.setUpWithError()
        tempRoot = fileManager.temporaryDirectory
            .appendingPathComponent("LukerMigrationTests-\(UUID().uuidString)", isDirectory: true)
        try fileManager.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let tempRoot, fileManager.fileExists(atPath: tempRoot.path) {
            try? fileManager.removeItem(at: tempRoot)
        }
        try super.tearDownWithError()
    }

    private func writeFile(_ content: String, at url: URL) throws {
        try fileManager.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(content.utf8).write(to: url, options: [.atomic])
    }

    private func readFile(at url: URL) throws -> String {
        let data = try Data(contentsOf: url)
        return String(decoding: data, as: UTF8.self)
    }

    func testFreshInstallWithoutLegacyDirectoryReturnsNotNeeded() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: persist,
            markerFile: marker
        )

        XCTAssertEqual(outcome, .notNeeded)
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
        XCTAssertFalse(fileManager.fileExists(atPath: legacy.path))
    }

    func testEmptyLegacyDirectoryCleansUpStaleMarkerAndLegacyDir() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try fileManager.createDirectory(at: legacy, withIntermediateDirectories: true)
        try writeFile("stale", at: marker)

        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: persist,
            markerFile: marker
        )

        XCTAssertEqual(outcome, .notNeeded)
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
        XCTAssertFalse(fileManager.fileExists(atPath: legacy.path))
    }

    func testMigratesPopulatedLegacyDirectoryAndRelocatesRuntimePersist() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try writeFile("port: 8000\n", at: legacy.appendingPathComponent("config.yaml"))
        try writeFile("{\"theme\":\"dark\"}", at: legacy.appendingPathComponent("default-user/settings.json"))
        try writeFile("module.exports = {};\n", at: legacy.appendingPathComponent("plugins/sample.js"))
        try writeFile("127.0.0.1\n", at: legacy.appendingPathComponent("_runtime-persist/whitelist.txt"))
        try writeFile("finder-meta", at: legacy.appendingPathComponent(".DS_Store"))

        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: persist,
            markerFile: marker
        )

        XCTAssertEqual(outcome, .migrated(movedCount: 4))
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("config.yaml")), "port: 8000\n")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("default-user/settings.json")), "{\"theme\":\"dark\"}")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("plugins/sample.js")), "module.exports = {};\n")
        XCTAssertEqual(try readFile(at: persist.appendingPathComponent("whitelist.txt")), "127.0.0.1\n")

        XCTAssertFalse(fileManager.fileExists(atPath: target.appendingPathComponent("_runtime-persist").path))
        XCTAssertFalse(fileManager.fileExists(atPath: target.appendingPathComponent(".DS_Store").path))
        XCTAssertFalse(fileManager.fileExists(atPath: legacy.path))
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
    }

    func testSafeModeSentinelAndDSStoreDoNotCountAsLiveDataAndTargetSafeModeIsPreserved() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try writeFile("{\"source\":\"target\"}", at: target.appendingPathComponent(".luker-safe-mode.json"))
        try writeFile("finder-target", at: target.appendingPathComponent(".DS_Store"))
        try writeFile("shared-card", at: target.appendingPathComponent("Inbox/card.png"))

        XCTAssertFalse(LukerDataDirectoryMigration.hasLiveLukerData(in: target))

        try writeFile("{\"source\":\"legacy\"}", at: legacy.appendingPathComponent(".luker-safe-mode.json"))
        try writeFile("port: 8000\n", at: legacy.appendingPathComponent("config.yaml"))
        try writeFile("{\"ok\":true}", at: legacy.appendingPathComponent("default-user/settings.json"))

        XCTAssertTrue(LukerDataDirectoryMigration.hasLiveLukerData(in: legacy))

        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: persist,
            markerFile: marker
        )

        XCTAssertEqual(outcome, .migrated(movedCount: 2))
        XCTAssertEqual(
            try readFile(at: target.appendingPathComponent(".luker-safe-mode.json")),
            "{\"source\":\"target\"}"
        )
        XCTAssertEqual(
            try readFile(at: target.appendingPathComponent("Inbox/card.png")),
            "shared-card"
        )
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("config.yaml")), "port: 8000\n")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("default-user/settings.json")), "{\"ok\":true}")
        XCTAssertFalse(fileManager.fileExists(atPath: legacy.path))
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
    }

    func testHasLiveLukerDataRecognizesConfigFileOrUserOrStorageDirectoriesOnly() throws {
        let dir = tempRoot.appendingPathComponent("CheckLive", isDirectory: true)
        try fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
        XCTAssertFalse(LukerDataDirectoryMigration.hasLiveLukerData(in: dir))

        // Non-directory default-user or directory config.yaml must not match.
        try writeFile("not-a-dir", at: dir.appendingPathComponent("default-user"))
        try fileManager.createDirectory(at: dir.appendingPathComponent("config.yaml"), withIntermediateDirectories: true)
        XCTAssertFalse(LukerDataDirectoryMigration.hasLiveLukerData(in: dir))

        let storageDir = tempRoot.appendingPathComponent("WithStorage", isDirectory: true)
        try fileManager.createDirectory(at: storageDir.appendingPathComponent("_storage"), withIntermediateDirectories: true)
        XCTAssertTrue(LukerDataDirectoryMigration.hasLiveLukerData(in: storageDir))

        let configDir = tempRoot.appendingPathComponent("WithConfig", isDirectory: true)
        try writeFile("port: 8000\n", at: configDir.appendingPathComponent("config.yaml"))
        XCTAssertTrue(LukerDataDirectoryMigration.hasLiveLukerData(in: configDir))
    }

    func testResumesInterruptedMigrationWhenMarkerExistsWithoutOverwritingTargetFiles() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        // Simulate crash mid-migration: marker exists and target already received config.yaml + partial default-user.
        try writeFile("in-progress\n", at: marker)
        try writeFile("target-config", at: target.appendingPathComponent("config.yaml"))
        try writeFile("target-existing", at: target.appendingPathComponent("default-user/existing.json"))

        try writeFile("legacy-config", at: legacy.appendingPathComponent("config.yaml"))
        try writeFile("legacy-existing", at: legacy.appendingPathComponent("default-user/existing.json"))
        try writeFile("legacy-missing", at: legacy.appendingPathComponent("default-user/missing.json"))
        try writeFile("legacy-nested", at: legacy.appendingPathComponent("default-user/nested/sub.json"))
        try writeFile("backup-data", at: legacy.appendingPathComponent("backups/b1.zip"))

        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: persist,
            markerFile: marker
        )

        XCTAssertEqual(outcome, .migrated(movedCount: 3))
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("config.yaml")), "target-config")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("default-user/existing.json")), "target-existing")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("default-user/missing.json")), "legacy-missing")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("default-user/nested/sub.json")), "legacy-nested")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("backups/b1.zip")), "backup-data")
        XCTAssertFalse(fileManager.fileExists(atPath: legacy.path))
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
    }

    func testSkipsMigrationWhenTargetAlreadyHasLiveDataWithoutMarker() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try writeFile("legacy-config", at: legacy.appendingPathComponent("config.yaml"))
        try writeFile("legacy-user", at: legacy.appendingPathComponent("default-user/settings.json"))

        try writeFile("target-config", at: target.appendingPathComponent("config.yaml"))
        try writeFile("target-user", at: target.appendingPathComponent("default-user/settings.json"))

        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: persist,
            markerFile: marker
        )

        XCTAssertEqual(outcome, .skippedTargetAlreadyPopulated)
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("config.yaml")), "target-config")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("default-user/settings.json")), "target-user")
        XCTAssertEqual(try readFile(at: legacy.appendingPathComponent("config.yaml")), "legacy-config")
        XCTAssertEqual(try readFile(at: legacy.appendingPathComponent("default-user/settings.json")), "legacy-user")
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
    }

    func testRuntimePersistRelocationSkipsEntriesAlreadyPresentInPersistRoot() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try writeFile("existing-whitelist", at: persist.appendingPathComponent("whitelist.txt"))
        try writeFile("legacy-whitelist", at: legacy.appendingPathComponent("_runtime-persist/whitelist.txt"))
        try writeFile("new-persist-entry", at: legacy.appendingPathComponent("_runtime-persist/extra.txt"))
        try writeFile("port: 8000\n", at: legacy.appendingPathComponent("config.yaml"))

        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: persist,
            markerFile: marker
        )

        XCTAssertEqual(outcome, .migrated(movedCount: 2))
        XCTAssertEqual(try readFile(at: persist.appendingPathComponent("whitelist.txt")), "existing-whitelist")
        XCTAssertEqual(try readFile(at: persist.appendingPathComponent("extra.txt")), "new-persist-entry")
        XCTAssertFalse(fileManager.fileExists(atPath: legacy.path))
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
    }

    func testThrowsOnGenuineIOFailureWhenTargetRootIsAFile() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try writeFile("port: 8000\n", at: legacy.appendingPathComponent("config.yaml"))
        try writeFile("not-a-directory", at: target)

        XCTAssertThrowsError(
            try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
                legacyDataRoot: legacy,
                targetDataRoot: target,
                runtimePersistRoot: persist,
                markerFile: marker
            )
        )
        XCTAssertEqual(try readFile(at: legacy.appendingPathComponent("config.yaml")), "port: 8000\n")
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
    }

    func testSharedDocumentsURLRewritesFileSchemeToSharedDocuments() {
        let docsURL = URL(fileURLWithPath: "/var/mobile/Containers/Data/Application/ABC/Documents")
        let shared = LukerDataDirectoryMigration.sharedDocumentsURL(for: docsURL)
        XCTAssertEqual(
            shared?.absoluteString,
            "shareddocuments:///var/mobile/Containers/Data/Application/ABC/Documents"
        )

        let httpURL = URL(string: "https://example.com/Documents")!
        XCTAssertNil(LukerDataDirectoryMigration.sharedDocumentsURL(for: httpURL))
    }

    func testThrowsConflictWithoutDeletingSourceWhenTargetHasNonResumingConflictingFile() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try writeFile("legacy-plugin", at: legacy.appendingPathComponent("plugins/sample.js"))
        try writeFile("existing-file", at: target.appendingPathComponent("plugins/sample.js"))

        XCTAssertThrowsError(
            try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
                legacyDataRoot: legacy,
                targetDataRoot: target,
                runtimePersistRoot: persist,
                markerFile: marker
            )
        ) { error in
            guard case LukerDataMigrationError.entryConflict = error else {
                XCTFail("Expected entryConflict, got \(error)")
                return
            }
        }
        XCTAssertEqual(try readFile(at: legacy.appendingPathComponent("plugins/sample.js")), "legacy-plugin")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("plugins/sample.js")), "existing-file")
    }

    func testResumeReplacesTruncatedTargetFileAndCleansStaleTempFiles() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try writeFile("in-progress\n", at: marker)
        try writeFile("full-legacy-chat-content", at: legacy.appendingPathComponent("default-user/chat.jsonl"))
        try writeFile("partial", at: target.appendingPathComponent("default-user/chat.jsonl"))
        try writeFile("stale-temp", at: target.appendingPathComponent("default-user/chat.jsonl.luker-mig-old.tmp"))

        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: persist,
            markerFile: marker
        )

        XCTAssertEqual(outcome, .migrated(movedCount: 1))
        XCTAssertEqual(
            try readFile(at: target.appendingPathComponent("default-user/chat.jsonl")),
            "full-legacy-chat-content"
        )
        XCTAssertFalse(fileManager.fileExists(atPath: target.appendingPathComponent("default-user/chat.jsonl.luker-mig-old.tmp").path))
        XCTAssertFalse(fileManager.fileExists(atPath: legacy.path))
        XCTAssertFalse(fileManager.fileExists(atPath: marker.path))
    }

    func testResumeThrowsConflictOnFileDirectoryTypeMismatchWithoutDeletingSource() throws {
        let legacy = tempRoot.appendingPathComponent("Application Support/luker-data", isDirectory: true)
        let target = tempRoot.appendingPathComponent("Documents", isDirectory: true)
        let persist = tempRoot.appendingPathComponent("Application Support/luker-runtime-persist", isDirectory: true)
        let marker = tempRoot.appendingPathComponent("Application Support/.luker-migration-in-progress")

        try writeFile("in-progress\n", at: marker)
        try writeFile("source-dir-entry", at: legacy.appendingPathComponent("backups/item.zip"))
        try writeFile("target-regular-file", at: target.appendingPathComponent("backups"))

        XCTAssertThrowsError(
            try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
                legacyDataRoot: legacy,
                targetDataRoot: target,
                runtimePersistRoot: persist,
                markerFile: marker
            )
        ) { error in
            guard case LukerDataMigrationError.entryConflict = error else {
                XCTFail("Expected entryConflict, got \(error)")
                return
            }
        }
        XCTAssertEqual(try readFile(at: legacy.appendingPathComponent("backups/item.zip")), "source-dir-entry")
        XCTAssertEqual(try readFile(at: target.appendingPathComponent("backups")), "target-regular-file")
    }
}

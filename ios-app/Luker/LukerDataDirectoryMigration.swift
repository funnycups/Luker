// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation

/// Result of inspecting and optionally migrating legacy iOS `Application Support/luker-data`
/// contents into the Files-visible `Documents/` directory.
enum LukerDataMigrationOutcome: Equatable {
    case notNeeded
    case migrated(movedCount: Int)
    case skippedTargetAlreadyPopulated
}

enum LukerDataMigrationError: Error, Equatable {
    case entryConflict(path: String)
}

/// Crash-resumable migration helper for relocating Luker Full's iOS `dataRoot`
/// from `Application Support/luker-data` into `Documents/`.
enum LukerDataDirectoryMigration {
    private static let configFileName = "config.yaml"
    private static let userDirectoryName = "default-user"
    private static let storageDirectoryName = "_storage"
    private static let runtimePersistDirName = "_runtime-persist"
    private static let safeModeSentinelName = ".luker-safe-mode.json"
    private static let finderMetadataName = ".DS_Store"
    private static let tempMarker = ".luker-mig-"

    /// Returns `true` when `directory` contains live Luker data (`config.yaml` regular file,
    /// or `default-user` / `_storage` directory). Explicitly ignores `.luker-safe-mode.json`,
    /// `.DS_Store`, and `Inbox`.
    static func hasLiveLukerData(in directory: URL, fileManager: FileManager = .default) -> Bool {
        var rootIsDir: ObjCBool = false
        guard fileManager.fileExists(atPath: directory.path, isDirectory: &rootIsDir),
              rootIsDir.boolValue
        else {
            return false
        }

        let configURL = directory.appendingPathComponent(configFileName, isDirectory: false)
        var configIsDir: ObjCBool = false
        if fileManager.fileExists(atPath: configURL.path, isDirectory: &configIsDir),
           !configIsDir.boolValue
        {
            return true
        }

        for dirName in [userDirectoryName, storageDirectoryName] {
            let candidate = directory.appendingPathComponent(dirName, isDirectory: true)
            var isDir: ObjCBool = false
            if fileManager.fileExists(atPath: candidate.path, isDirectory: &isDir), isDir.boolValue {
                return true
            }
        }

        return false
    }

    /// Migrates `legacyDataRoot` into `targetDataRoot` (and relocates `_runtime-persist` into
    /// `runtimePersistRoot`) using a crash-resumable marker file.
    @discardableResult
    static func migrateLegacyDataIfNeeded(
        legacyDataRoot: URL,
        targetDataRoot: URL,
        runtimePersistRoot: URL,
        markerFile: URL,
        fileManager: FileManager = .default
    ) throws -> LukerDataMigrationOutcome {
        let legacyExists = fileManager.fileExists(atPath: legacyDataRoot.path)
        if !legacyExists {
            try removeItemIfPresent(markerFile, fileManager: fileManager)
            return .notNeeded
        }

        let legacyEntries = try fileManager.contentsOfDirectory(
            at: legacyDataRoot,
            includingPropertiesForKeys: nil,
            options: []
        )
        if legacyEntries.isEmpty {
            try removeItemIfPresent(markerFile, fileManager: fileManager)
            try fileManager.removeItem(at: legacyDataRoot)
            return .notNeeded
        }

        let inProgress = fileManager.fileExists(atPath: markerFile.path)
        if !inProgress && hasLiveLukerData(in: targetDataRoot, fileManager: fileManager) {
            return .skippedTargetAlreadyPopulated
        }

        try fileManager.createDirectory(at: targetDataRoot, withIntermediateDirectories: true)

        if !inProgress {
            try fileManager.createDirectory(
                at: markerFile.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try Data("in-progress\n".utf8).write(to: markerFile, options: [.atomic])
        }

        var movedCount = 0
        cleanupStaleTempFiles(in: targetDataRoot, fileManager: fileManager)

        let legacyPersistDir = legacyDataRoot.appendingPathComponent(runtimePersistDirName, isDirectory: true)
        var persistIsDir: ObjCBool = false
        if fileManager.fileExists(atPath: legacyPersistDir.path, isDirectory: &persistIsDir),
           persistIsDir.boolValue
        {
            try fileManager.createDirectory(at: runtimePersistRoot, withIntermediateDirectories: true)
            cleanupStaleTempFiles(in: runtimePersistRoot, fileManager: fileManager)
            movedCount += try mergeDirectoryContents(
                from: legacyPersistDir,
                to: runtimePersistRoot,
                preserveExistingSafeMode: false,
                preserveExistingTarget: true,
                inProgress: inProgress,
                fileManager: fileManager
            )
            try removeEmptyDirectory(legacyPersistDir, fileManager: fileManager)
        }

        movedCount += try mergeDirectoryContents(
            from: legacyDataRoot,
            to: targetDataRoot,
            preserveExistingSafeMode: true,
            preserveExistingTarget: false,
            inProgress: inProgress,
            fileManager: fileManager
        )

        try removeEmptyDirectory(legacyDataRoot, fileManager: fileManager)
        try removeItemIfPresent(markerFile, fileManager: fileManager)

        return .migrated(movedCount: movedCount)
    }

    /// Rewrites a `file://` directory URL into a `shareddocuments://` URL for opening in Apple Files.
    static func sharedDocumentsURL(for directory: URL) -> URL? {
        guard directory.isFileURL else { return nil }
        guard var components = URLComponents(url: directory, resolvingAgainstBaseURL: true) else {
            return nil
        }
        components.scheme = "shareddocuments"
        if components.host == nil {
            components.host = ""
        }
        return components.url
    }

    private static func cleanupStaleTempFiles(in directory: URL, fileManager: FileManager) {
        guard let entries = try? fileManager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil,
            options: []
        ) else {
            return
        }
        for entry in entries {
            let name = entry.lastPathComponent
            if name.contains(tempMarker) && name.hasSuffix(".tmp") {
                try? fileManager.removeItem(at: entry)
            }
        }
    }

    private static func mergeDirectoryContents(
        from sourceDir: URL,
        to targetDir: URL,
        preserveExistingSafeMode: Bool,
        preserveExistingTarget: Bool,
        inProgress: Bool,
        fileManager: FileManager
    ) throws -> Int {
        cleanupStaleTempFiles(in: targetDir, fileManager: fileManager)
        let entries = try fileManager.contentsOfDirectory(
            at: sourceDir,
            includingPropertiesForKeys: nil,
            options: []
        )

        var movedCount = 0
        for sourceEntry in entries {
            let name = sourceEntry.lastPathComponent
            if name == finderMetadataName {
                try fileManager.removeItem(at: sourceEntry)
                continue
            }

            let targetEntry = targetDir.appendingPathComponent(name, isDirectory: false)
            var targetIsDir: ObjCBool = false
            let targetExists = fileManager.fileExists(atPath: targetEntry.path, isDirectory: &targetIsDir)

            if preserveExistingSafeMode && name == safeModeSentinelName && targetExists {
                try fileManager.removeItem(at: sourceEntry)
                continue
            }

            if !targetExists {
                try moveOrCopyAndRemove(from: sourceEntry, to: targetEntry, fileManager: fileManager)
                movedCount += 1
                continue
            }

            var sourceIsDir: ObjCBool = false
            let sourceExists = fileManager.fileExists(atPath: sourceEntry.path, isDirectory: &sourceIsDir)
            if sourceExists && sourceIsDir.boolValue && targetIsDir.boolValue {
                movedCount += try mergeDirectoryContents(
                    from: sourceEntry,
                    to: targetEntry,
                    preserveExistingSafeMode: false,
                    preserveExistingTarget: preserveExistingTarget,
                    inProgress: inProgress,
                    fileManager: fileManager
                )
                try removeEmptyDirectory(sourceEntry, fileManager: fileManager)
            } else if preserveExistingTarget && sourceExists && !sourceIsDir.boolValue && !targetIsDir.boolValue {
                try fileManager.removeItem(at: sourceEntry)
            } else if inProgress && sourceExists && !sourceIsDir.boolValue && !targetIsDir.boolValue {
                let sourceSize = (try? fileManager.attributesOfItem(atPath: sourceEntry.path)[.size] as? NSNumber)?.uint64Value
                let targetSize = (try? fileManager.attributesOfItem(atPath: targetEntry.path)[.size] as? NSNumber)?.uint64Value
                if let sourceSize, let targetSize, sourceSize == targetSize {
                    try fileManager.removeItem(at: sourceEntry)
                } else {
                    try replaceAtomicallyAndRemove(from: sourceEntry, to: targetEntry, fileManager: fileManager)
                    movedCount += 1
                }
            } else {
                // Never delete the source entry on a type mismatch or non-resuming conflict.
                throw LukerDataMigrationError.entryConflict(path: targetEntry.path)
            }
        }

        return movedCount
    }

    private static func replaceAtomicallyAndRemove(
        from source: URL,
        to destination: URL,
        fileManager: FileManager
    ) throws {
        let staging = destination.deletingLastPathComponent()
            .appendingPathComponent("\(destination.lastPathComponent)\(tempMarker)\(UUID().uuidString).tmp")
        do {
            try fileManager.copyItem(at: source, to: staging)
            _ = try fileManager.replaceItemAt(destination, withItemAt: staging)
        } catch let error {
            try? fileManager.removeItem(at: staging)
            throw error
        }
        try fileManager.removeItem(at: source)
    }

    private static func moveOrCopyAndRemove(
        from source: URL,
        to destination: URL,
        fileManager: FileManager
    ) throws {
        do {
            try fileManager.moveItem(at: source, to: destination)
        } catch {
            let staging = destination.deletingLastPathComponent()
                .appendingPathComponent("\(destination.lastPathComponent)\(tempMarker)\(UUID().uuidString).tmp")
            do {
                try fileManager.copyItem(at: source, to: staging)
                try fileManager.moveItem(at: staging, to: destination)
            } catch let copyError {
                try? fileManager.removeItem(at: staging)
                throw copyError
            }
            try fileManager.removeItem(at: source)
        }
    }

    private static func removeItemIfPresent(_ url: URL, fileManager: FileManager) throws {
        if fileManager.fileExists(atPath: url.path) {
            try fileManager.removeItem(at: url)
        }
    }

    private static func removeEmptyDirectory(_ directory: URL, fileManager: FileManager) throws {
        let remaining = try fileManager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil,
            options: []
        )
        if !remaining.isEmpty {
            let names = remaining.map(\.lastPathComponent).joined(separator: ", ")
            throw NSError(
                domain: "LukerDataDirectoryMigration",
                code: 1,
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "Cannot remove non-empty directory \(directory.path); remaining entries: \(names)"
                ]
            )
        }
        try fileManager.removeItem(at: directory)
    }
}

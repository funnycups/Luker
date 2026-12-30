// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import CFNetwork
import Darwin
import Foundation
import Network
import UIKit

/// Mirrors android-app/app/src/main/java/com/luker/app/LukerRuntimeManager.kt and
/// ServerPluginRuntime.kt: installs the bundled server runtime into app-private
/// storage, starts the embedded Node.js runtime, and probes the local server.
final class LukerRuntimeManager {
    static let shared = LukerRuntimeManager()

    private static let defaultServerPort = 8000
    private static let maxPortProbeAttempts = 50
    private static let runtimeLayoutVersion = "5"
    private static let runtimeMarkerName = ".runtime-version"
    private static let runtimeDirName = "luker-runtime"
    private static let nodeCompileCacheDirName = "node-compile-cache"
    private static let persistentDataDirName = "luker-data"
    private static let diagnosticsDirName = "luker-diagnostics"
    private static let configFileName = "config.yaml"
    private static let runtimePersistDirName = "luker-runtime-persist"
    private static let documentsMigrationMarkerName = ".luker-documents-migration-in-progress"
    private static let legacyRuntimeDataMigrationMarkerName = ".luker-runtime-data-migration-in-progress"
    private static let serverPluginsDirName = "plugins"
    private static let globalExtensionsRelativePath = "extensions/third-party"
    private static let serverPluginsAliasName = "_server-plugins"
    private static let bundleProjectDirName = "nodejs-project"
    private static let prebuiltBundlesDirName = "_prebuilt-bundles"
    /// Must match ASSET_MANIFEST_FILENAME and LEGACY_VENDOR_FILES in
    /// src/frontend-bundles/prebuilt.js. If any required file is missing or
    /// manifest validation fails, the server-side resolver throws and startup fails.
    private static let requiredPrebuiltBundles: Set<String> = [
        "asset-manifest.json",
        "lib.core.bundle.js",
        "lib.optional.bundle.js",
        "codemirror.bundle.js",
    ]
    private static let bootstrapLogFileName = "bootstrap.log"
    private static let systemProxyStateFileName = "system-proxy.json"
    private static let runtimeTreeVersionFileName = ".runtime-tree-version"
    private static let serverReadyProbeTimeout: TimeInterval = 0.4
    private static let runtimePersistRelativePaths = ["whitelist.txt"]
    /// Files that belong to the runtime root but not to the bundled tree, so the
    /// sync and prune passes leave them alone.
    private static let runtimeRootLocalFileNames: Set<String> = [
        ".runtime-version",
        "whitelist.txt",
        "bootstrap.log",
        "system-proxy.json",
        "_server-plugins",
        "data",
    ]
    /// Reports copy progress in batches instead of once per file.
    private static let copyProgressBatch = 64

    private let lock = NSLock()
    private let proxyLock = NSLock()
    private let proxyMonitorQueue = DispatchQueue(label: "com.luker.app.system-proxy-monitor", qos: .utility)
    private var proxyPathMonitor: NWPathMonitor?
    private var systemProxyStateFileURL: URL?
    private var lastWrittenSystemProxyData: Data?
    private var started = false
    private(set) var serverPort: Int = LukerRuntimeManager.defaultServerPort

    var localServerURL: URL {
        URL(string: "http://127.0.0.1:\(serverPort)")!
    }

    var serverURL: URL {
        LukerEndpointConfig.shared.selection.customBaseURL ?? localServerURL
    }

    var dataRootURL: URL {
        dataRoot
    }

    var isNodeRunning: Bool {
        luker_node_is_running()
    }

    var usesLocalRuntime: Bool {
        LukerEndpointConfig.shared.selection.usesLocalRuntime
    }

    var diagnosticsRootURL: URL {
        applicationSupportRoot.appendingPathComponent(Self.diagnosticsDirName, isDirectory: true)
    }

    struct StartResult {
        let ok: Bool
        let error: String?
    }

    private struct RuntimePaths {
        let runtimeRoot: URL
        let dataRoot: URL
        let serverPluginsRoot: URL
        let globalExtensionsRoot: URL
    }

    private var applicationSupportRoot: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }

    private var documentsRoot: URL {
        let base = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }

    private var cachesRoot: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }

    private var runtimeRoot: URL {
        applicationSupportRoot.appendingPathComponent(Self.runtimeDirName, isDirectory: true)
    }

    private var runtimePersistRoot: URL {
        applicationSupportRoot.appendingPathComponent(Self.runtimePersistDirName, isDirectory: true)
    }

    private var legacyApplicationSupportDataRoot: URL {
        applicationSupportRoot.appendingPathComponent(Self.persistentDataDirName, isDirectory: true)
    }

    private var documentsMigrationMarkerURL: URL {
        applicationSupportRoot.appendingPathComponent(Self.documentsMigrationMarkerName, isDirectory: false)
    }

    private var legacyRuntimeDataMigrationMarkerURL: URL {
        applicationSupportRoot.appendingPathComponent(Self.legacyRuntimeDataMigrationMarkerName, isDirectory: false)
    }

    private var dataRoot: URL {
        documentsRoot
    }

    var hasLegacyApplicationSupportData: Bool {
        let manager = FileManager.default
        let legacy = legacyApplicationSupportDataRoot
        guard manager.fileExists(atPath: legacy.path) else {
            return false
        }
        guard let entries = try? manager.contentsOfDirectory(
            at: legacy,
            includingPropertiesForKeys: nil,
            options: []
        ) else {
            return true
        }
        return !entries.isEmpty
    }

    /// Relocates pre-Files `Application Support/luker-data` into `Documents/` (and any
    /// `_runtime-persist` folder into `Application Support/luker-runtime-persist`).
    /// Safe to call repeatedly before `LukerBootWatchdog` and inside `prepareRuntime`.
    @discardableResult
    func migrateLegacyDataIfNeeded() throws -> LukerDataMigrationOutcome {
        lock.lock()
        defer { lock.unlock() }
        return try migrateLegacyDataIfNeededLocked()
    }

    private func migrateLegacyDataIfNeededLocked() throws -> LukerDataMigrationOutcome {
        guard !LukerBuildFlavor.isLite else { return .notNeeded }
        do {
            let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
                legacyDataRoot: legacyApplicationSupportDataRoot,
                targetDataRoot: dataRoot,
                runtimePersistRoot: runtimePersistRoot,
                markerFile: documentsMigrationMarkerURL
            )
            switch outcome {
            case .notNeeded:
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "documents data migration outcome=notNeeded"
                )
            case .migrated(let movedCount):
                NSLog(
                    "[LukerRuntime] Migrated %d entries from legacy Application Support data root to %@",
                    movedCount,
                    dataRoot.path
                )
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "documents data migration outcome=migrated movedCount=\(movedCount)"
                )
            case .skippedTargetAlreadyPopulated:
                NSLog(
                    "[LukerRuntime] Skipped legacy data migration; Documents already contains live Luker data at %@",
                    dataRoot.path
                )
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "documents data migration outcome=skippedTargetAlreadyPopulated"
                )
            }
            return outcome
        } catch {
            NSLog("[LukerRuntime] Legacy data migration failed: %@", String(describing: error))
            LukerDebugTrail.shared.append(
                category: "native",
                text: "documents data migration failed: \(error)"
            )
            throw error
        }
    }

    // MARK: - Start

    func startIfNeeded(progress: ((Int, Int) -> Void)? = nil) -> StartResult {
        if LukerBuildFlavor.isLite {
            return StartResult(
                ok: false,
                error: NSLocalizedString("endpoint_lite_setup_message", comment: "")
            )
        }

        lock.lock()
        defer { lock.unlock() }

        if started && !luker_node_is_running() {
            NSLog("[LukerRuntime] Node process was marked started but is not running. Resetting start state.")
            started = false
        }
        if started {
            return StartResult(ok: true, error: nil)
        }

        do {
            let paths = try prepareRuntime(progress: progress)
            let selectedPort = try selectServerPort()
            serverPort = selectedPort

            let script = paths.runtimeRoot.appendingPathComponent("bootstrap.js")
            var arguments: [String] = [
                "node",
                "--preserve-symlinks",
                "--preserve-symlinks-main",
                "--report-on-fatalerror",
                "--report-directory", paths.runtimeRoot.path,
                script.path,
                "--port", String(selectedPort),
                "--dataRoot", paths.dataRoot.path,
                "--serverPluginsPath", paths.serverPluginsRoot.path,
                "--globalExtensionsPath", paths.globalExtensionsRoot.path,
                "--configPath", paths.dataRoot.appendingPathComponent(Self.configFileName).path,
                "--backupsPath", paths.dataRoot.appendingPathComponent("backups", isDirectory: true).path,
            ]
            let systemProxyStateFile = paths.runtimeRoot.appendingPathComponent(Self.systemProxyStateFileName)
            startSystemProxyMonitoring(stateFileURL: systemProxyStateFile)
            arguments.append(contentsOf: LukerSystemProxy.toNodeFileCliArguments(systemProxyStateFile))
            NSLog("[LukerRuntime] Forwarding live iOS system HTTP proxy state file to runtime: %@", systemProxyStateFile.path)
            configureNodeCompileCache()
            let rawArguments = arguments.map { strdup($0) }
            defer { rawArguments.forEach { free($0) } }
            let cArguments: [UnsafePointer<CChar>?] = rawArguments.map { $0.map { UnsafePointer($0) } }
            LukerDebugTrail.shared.append(
                category: "native",
                text: "node start requested port=\(selectedPort)"
            )
            let exitCode = cArguments.withUnsafeBufferPointer { buffer in
                luker_node_start(buffer.baseAddress, Int32(arguments.count))
            }
            LukerDebugTrail.shared.append(
                category: "native",
                text: "node start returned code=\(exitCode) running=\(luker_node_is_running() ? 1 : 0)"
            )
            if exitCode != 0 {
                NSLog("[LukerRuntime] luker_node_start returned non-zero: %d", exitCode)
                return StartResult(
                    ok: false,
                    error: String(
                        format: NSLocalizedString("runtime_start_error_node_exit_code", comment: ""),
                        Int(exitCode)
                    )
                )
            }
            started = true
            NSLog("[LukerRuntime] Node runtime launch requested on port=%d running=%d", selectedPort, luker_node_is_running() ? 1 : 0)
            return StartResult(ok: true, error: nil)
        } catch {
            NSLog("[LukerRuntime] Failed to start runtime: %@", String(describing: error))
            LukerDebugTrail.shared.append(category: "native", text: "runtime start failed: \(error)")
            return StartResult(ok: false, error: String(describing: error))
        }
    }

    func stopIfNeeded() {
        lock.lock()
        defer { lock.unlock() }
        guard started || luker_node_is_running() else { return }
        luker_node_stop()
        started = false
    }

    @discardableResult
    func notifyHostDidResume() -> Bool {
        guard !LukerBuildFlavor.isLite, usesLocalRuntime else {
            return false
        }
        return luker_node_notify_resume()
    }

    // MARK: - Runtime installation

    /// Mirrors ServerPluginRuntime.prepare: the runtime root carries a
    /// `_server-plugins` symlink to the persistent plugins root so ST plugins
    /// resolve at the host-relative depth they expect.
    private func prepareServerPluginsAlias(runtimeRoot: URL, pluginsRoot: URL) throws {
        try detachServerPluginsAlias(at: runtimeRoot)
        try FileManager.default.createDirectory(at: runtimeRoot, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: pluginsRoot, withIntermediateDirectories: true)
        let packageFile = pluginsRoot.appendingPathComponent("package.json")
        if !FileManager.default.fileExists(atPath: packageFile.path) {
            let stub = #"{"name":"sillytavern-plugins","type":"commonjs"}"#
            try stub.write(to: packageFile, atomically: true, encoding: .utf8)
        }
        let alias = runtimeRoot.appendingPathComponent(Self.serverPluginsAliasName)
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: pluginsRoot)
    }

    /// Mirrors ServerPluginRuntime.detach: only ever delete the symlink itself,
    /// never its target, which holds persistent user files.
    private func detachServerPluginsAlias(at runtimeRoot: URL) throws {
        let alias = runtimeRoot.appendingPathComponent(Self.serverPluginsAliasName)
        let manager = FileManager.default
        let isSymlink: Bool
        do {
            _ = try manager.destinationOfSymbolicLink(atPath: alias.path)
            isSymlink = true
        } catch {
            isSymlink = false
        }
        if isSymlink {
            try manager.removeItem(at: alias)
        } else if manager.fileExists(atPath: alias.path) {
            throw NSError(
                domain: "LukerRuntimeManager",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Server plugin runtime alias is occupied: \(alias.path)"]
            )
        }
    }

    private func prepareRuntime(progress: ((Int, Int) -> Void)? = nil) throws -> RuntimePaths {
        let runtimeRoot = self.runtimeRoot
        try detachServerPluginsAlias(at: runtimeRoot)

        _ = try migrateLegacyDataIfNeededLocked()

        let dataRoot = self.dataRoot
        let persistRoot = self.runtimePersistRoot
        let serverPluginsRoot = dataRoot.appendingPathComponent(Self.serverPluginsDirName, isDirectory: true)
        let globalExtensionsRoot = dataRoot.appendingPathComponent(
            Self.globalExtensionsRelativePath,
            isDirectory: true
        )
        let markerFile = runtimeRoot.appendingPathComponent(Self.runtimeMarkerName)

        try migrateLegacyDataRoot(
            legacy: runtimeRoot.appendingPathComponent("data", isDirectory: true),
            target: dataRoot
        )
        try migrateRuntimeConfigToDataRoot(runtimeRoot: runtimeRoot, persistRoot: persistRoot, dataRoot: dataRoot)
        try migrateLegacyRuntimePaths(
            runtimeRoot: runtimeRoot,
            persistRoot: persistRoot,
            serverPluginsRoot: serverPluginsRoot,
            globalExtensionsRoot: globalExtensionsRoot
        )
        try FileManager.default.createDirectory(at: dataRoot, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: serverPluginsRoot, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: globalExtensionsRoot, withIntermediateDirectories: true)

        let markerValue = buildRuntimeMarker()
        let markerExists = FileManager.default.fileExists(atPath: markerFile.path)
        let currentMarker = markerExists ? try? String(contentsOf: markerFile, encoding: .utf8) : nil
        let needsRefresh = !markerExists || currentMarker != markerValue
        LukerDebugTrail.shared.append(
            category: "native",
            text: "runtime prepare start refresh=\(needsRefresh) marker=\(markerValue)"
        )

        if needsRefresh {
            if FileManager.default.fileExists(atPath: runtimeRoot.path) {
                try persistRuntimeArtifacts(from: runtimeRoot, to: persistRoot)
            }
            try FileManager.default.createDirectory(at: runtimeRoot, withIntermediateDirectories: true)
            do {
                try linkBundledNodeProject(to: runtimeRoot, progress: progress)
            } catch {
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "runtime refresh failed: \(error)"
                )
                throw error
            }
            try restoreRuntimeArtifacts(from: persistRoot, to: runtimeRoot)
            try markerValue.write(to: markerFile, atomically: true, encoding: .utf8)
            LukerDebugTrail.shared.append(category: "native", text: "runtime refresh done")
            NSLog("[LukerRuntime] Runtime assets prepared at %@", runtimeRoot.path)
        } else {
            // Verify/heal top-level symlinks in < 1 ms in case the app bundle
            // container path changed across a reinstall or debugger re-deploy.
            try linkBundledNodeProject(to: runtimeRoot, progress: nil)
        }

        try prepareServerPluginsAlias(runtimeRoot: runtimeRoot, pluginsRoot: serverPluginsRoot)
        LukerDebugTrail.shared.append(category: "native", text: "runtime prepare done")

        return RuntimePaths(
            runtimeRoot: runtimeRoot,
            dataRoot: dataRoot,
            serverPluginsRoot: serverPluginsRoot,
            globalExtensionsRoot: globalExtensionsRoot
        )
    }

    private func buildRuntimeMarker() -> String {
        let bundlePath = Bundle.main.resourceURL?
            .appendingPathComponent(Self.bundleProjectDirName, isDirectory: true).path ?? ""
        if let treeVersion = bundledRuntimeTreeVersion() {
            return "layout=\(Self.runtimeLayoutVersion);tree=\(treeVersion);bundlePath=\(bundlePath)"
        }
        let appBuild = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0"
        return "layout=\(Self.runtimeLayoutVersion);appBuild=\(appBuild);bundlePath=\(bundlePath)"
    }

    private static func sanitizeCompileCacheVersionKey(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "default" }
        let sanitized = String(trimmed.map { ch -> Character in
            guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else {
                return "_"
            }
            let v = scalar.value
            let isSafe =
                (v >= 0x30 && v <= 0x39)
                || (v >= 0x41 && v <= 0x5A)
                || (v >= 0x61 && v <= 0x7A)
                || v == 0x2E || v == 0x5F || v == 0x2D
            return isSafe ? ch : "_"
        })
        return sanitized.isEmpty ? "default" : sanitized
    }

    private func resolveCompileCacheVersionKey() -> String {
        if let treeVersion = bundledRuntimeTreeVersion() {
            return treeVersion
        }
        let shortVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
        let buildVersion = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0"
        return "\(shortVersion)-\(buildVersion)"
    }

    private func configureNodeCompileCache() {
        let manager = FileManager.default
        let versionKey = Self.sanitizeCompileCacheVersionKey(resolveCompileCacheVersionKey())
        let baseDir = cachesRoot.appendingPathComponent(Self.nodeCompileCacheDirName, isDirectory: true)
        let targetDir = baseDir.appendingPathComponent(versionKey, isDirectory: true)
        do {
            try manager.createDirectory(at: targetDir, withIntermediateDirectories: true)
            if let siblings = try? manager.contentsOfDirectory(
                at: baseDir,
                includingPropertiesForKeys: nil,
                options: []
            ) {
                for sibling in siblings where sibling.lastPathComponent != versionKey {
                    do {
                        try manager.removeItem(at: sibling)
                    } catch {
                        NSLog(
                            "[LukerRuntime] Failed to prune stale compile cache entry %@: %@",
                            sibling.path,
                            String(describing: error)
                        )
                    }
                }
            }
            if Darwin.setenv("NODE_COMPILE_CACHE", targetDir.path, 1) != 0 {
                NSLog("[LukerRuntime] Failed to set NODE_COMPILE_CACHE=%@ errno=%d", targetDir.path, errno)
            } else {
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "compile cache configured path=\(targetDir.path)"
                )
            }
        } catch {
            NSLog(
                "[LukerRuntime] Failed to prepare NODE_COMPILE_CACHE directory %@: %@",
                targetDir.path,
                String(describing: error)
            )
        }
    }

    private func bundledRuntimeTreeVersion() -> String? {
        guard let resourceURL = Bundle.main.resourceURL else { return nil }
        let file = resourceURL
            .appendingPathComponent(Self.bundleProjectDirName, isDirectory: true)
            .appendingPathComponent(Self.runtimeTreeVersionFileName)
        guard let raw = try? String(contentsOf: file, encoding: .utf8) else { return nil }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }

    private func isSymbolicLink(_ url: URL) -> Bool {
        (try? FileManager.default.destinationOfSymbolicLink(atPath: url.path)) != nil
    }

    /// Links the top-level entries of the bundled `nodejs-project` directory
    /// into the writable `luker-runtime` directory. Because Node runs with
    /// `--preserve-symlinks` and `--preserve-symlinks-main`, module resolution
    /// stays anchored inside `luker-runtime` (so `_server-plugins` and
    /// `whitelist.txt` resolve at the expected relative depth) while reading
    /// the ~580 MB server + `node_modules` tree directly from the app bundle
    /// without duplicating 32,000 files on disk.
    private func linkBundledNodeProject(
        to runtimeRoot: URL,
        progress: ((Int, Int) -> Void)?
    ) throws {
        guard let resourceURL = Bundle.main.resourceURL else {
            throw NSError(
                domain: "LukerRuntimeManager",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Bundle resource directory is unavailable"]
            )
        }
        let sourceRoot = resourceURL.appendingPathComponent(Self.bundleProjectDirName, isDirectory: true)
        let manager = FileManager.default
        var isDir: ObjCBool = false
        guard manager.fileExists(atPath: sourceRoot.path, isDirectory: &isDir), isDir.boolValue else {
            throw NSError(
                domain: "LukerRuntimeManager",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "Bundled nodejs-project directory is missing"]
            )
        }
        let prebuiltRoot = sourceRoot.appendingPathComponent(Self.prebuiltBundlesDirName, isDirectory: true)
        let missingBundles = Self.requiredPrebuiltBundles.filter {
            !manager.fileExists(atPath: prebuiltRoot.appendingPathComponent($0).path)
        }
        if !missingBundles.isEmpty {
            throw NSError(
                domain: "LukerRuntimeManager",
                code: 5,
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "Missing prebuilt frontend bundles in nodejs-project/\(Self.prebuiltBundlesDirName): "
                        + missingBundles.sorted().joined(separator: ", "),
                ]
            )
        }

        let entries = try manager.contentsOfDirectory(
            at: sourceRoot,
            includingPropertiesForKeys: nil,
            options: []
        ).filter { $0.lastPathComponent != Self.runtimeTreeVersionFileName }

        let total = entries.count
        var linked = 0
        var skipped = 0
        progress?(0, total)

        var sourceNames = Set<String>()
        for (index, entry) in entries.enumerated() {
            let name = entry.lastPathComponent
            sourceNames.insert(name)
            let destination = runtimeRoot.appendingPathComponent(name)
            if let existingTarget = try? manager.destinationOfSymbolicLink(atPath: destination.path),
               existingTarget == entry.path,
               manager.fileExists(atPath: destination.path) {
                skipped += 1
            } else {
                if isSymbolicLink(destination) || manager.fileExists(atPath: destination.path) {
                    try manager.removeItem(at: destination)
                }
                try manager.createSymbolicLink(atPath: destination.path, withDestinationPath: entry.path)
                linked += 1
            }
            progress?(index + 1, total)
        }

        let existingRuntimeEntries = try manager.contentsOfDirectory(
            at: runtimeRoot,
            includingPropertiesForKeys: nil,
            options: []
        )
        for existing in existingRuntimeEntries {
            let name = existing.lastPathComponent
            if Self.runtimeRootLocalFileNames.contains(name) || sourceNames.contains(name) {
                continue
            }
            try manager.removeItem(at: existing)
        }

        if linked > 0 {
            LukerDebugTrail.shared.append(
                category: "native",
                text: "runtime link done entries=\(total) linked=\(linked) skipped=\(skipped)"
            )
        }
    }

    // MARK: - Migrations (mirrors the Android manager)

    private func migrateLegacyDataRoot(legacy: URL, target: URL) throws {
        let manager = FileManager.default
        guard !isSymbolicLink(legacy), manager.fileExists(atPath: legacy.path) else { return }
        let outcome = try LukerDataDirectoryMigration.migrateLegacyDataIfNeeded(
            legacyDataRoot: legacy,
            targetDataRoot: target,
            runtimePersistRoot: runtimePersistRoot,
            markerFile: legacyRuntimeDataMigrationMarkerURL,
            fileManager: manager
        )
        switch outcome {
        case .migrated(let movedCount):
            NSLog("[LukerRuntime] Migrated %d entries from legacy runtime data root to %@", movedCount, target.path)
            LukerDebugTrail.shared.append(
                category: "native",
                text: "legacy runtime data migration outcome=migrated movedCount=\(movedCount)"
            )
        case .skippedTargetAlreadyPopulated:
            NSLog(
                "[LukerRuntime] Skipped legacy runtime data migration; Documents already contains live Luker data at %@",
                target.path
            )
            LukerDebugTrail.shared.append(
                category: "native",
                text: "legacy runtime data migration outcome=skippedTargetAlreadyPopulated"
            )
        case .notNeeded:
            break
        }
    }

    private func migrateRuntimeConfigToDataRoot(runtimeRoot: URL, persistRoot: URL, dataRoot: URL) throws {
        let targetConfig = dataRoot.appendingPathComponent(Self.configFileName)
        guard !FileManager.default.fileExists(atPath: targetConfig.path) else { return }

        let runtimeConfig = runtimeRoot.appendingPathComponent(Self.configFileName)
        let persistedConfig = persistRoot.appendingPathComponent(Self.configFileName)
        let sourceConfig: URL
        if !isSymbolicLink(runtimeConfig), FileManager.default.fileExists(atPath: runtimeConfig.path) {
            sourceConfig = runtimeConfig
        } else if FileManager.default.fileExists(atPath: persistedConfig.path) {
            sourceConfig = persistedConfig
        } else {
            return
        }

        do {
            try? FileManager.default.createDirectory(
                at: targetConfig.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try FileManager.default.copyItem(at: sourceConfig, to: targetConfig)
            NSLog("[LukerRuntime] Migrated runtime config to data root: %@", targetConfig.path)
        } catch {
            NSLog("[LukerRuntime] Failed to migrate runtime config to data root: %@", String(describing: error))
        }
    }

    private func migrateLegacyRuntimePaths(
        runtimeRoot: URL,
        persistRoot: URL,
        serverPluginsRoot: URL,
        globalExtensionsRoot: URL
    ) throws {
        let legacyPluginsDir = runtimeRoot.appendingPathComponent(Self.serverPluginsDirName, isDirectory: true)
        if !isSymbolicLink(legacyPluginsDir) {
            try migrateDirectoryIfNeeded(
                from: legacyPluginsDir,
                to: serverPluginsRoot,
                label: "runtime server plugins"
            )
        }
        let legacyPublicDir = runtimeRoot.appendingPathComponent("public", isDirectory: true)
        if !isSymbolicLink(legacyPublicDir) {
            try migrateDirectoryIfNeeded(
                from: runtimeRoot.appendingPathComponent("public/scripts/extensions/third-party", isDirectory: true),
                to: globalExtensionsRoot,
                label: "runtime global extensions"
            )
        }
        try migrateDirectoryIfNeeded(
            from: persistRoot.appendingPathComponent(Self.serverPluginsDirName, isDirectory: true),
            to: serverPluginsRoot,
            label: "persisted server plugins"
        )
        try migrateDirectoryIfNeeded(
            from: persistRoot.appendingPathComponent("public/scripts/extensions/third-party", isDirectory: true),
            to: globalExtensionsRoot,
            label: "persisted global extensions"
        )
    }

    private func migrateDirectoryIfNeeded(from source: URL, to target: URL, label: String) throws {
        let manager = FileManager.default
        guard manager.fileExists(atPath: source.path) else { return }
        if manager.fileExists(atPath: target.path),
           let entries = try? manager.contentsOfDirectory(atPath: target.path), !entries.isEmpty {
            return
        }

        let parent = target.deletingLastPathComponent()
        try manager.createDirectory(at: parent, withIntermediateDirectories: true)
        let stagingPrefix = "\(target.lastPathComponent).luker-mig-"
        if let siblings = try? manager.contentsOfDirectory(at: parent, includingPropertiesForKeys: nil, options: []) {
            for sibling in siblings {
                let name = sibling.lastPathComponent
                if name.hasPrefix(stagingPrefix) && name.hasSuffix(".tmp") {
                    try? manager.removeItem(at: sibling)
                }
            }
        }
        if manager.fileExists(atPath: target.path) {
            try manager.removeItem(at: target)
        }
        do {
            try manager.moveItem(at: source, to: target)
            NSLog("[LukerRuntime] Migrated %@ to %@", label, target.path)
        } catch {
            let staging = target.deletingLastPathComponent()
                .appendingPathComponent("\(target.lastPathComponent).luker-mig-\(UUID().uuidString).tmp")
            do {
                try manager.copyItem(at: source, to: staging)
                try manager.moveItem(at: staging, to: target)
            } catch let copyError {
                try? manager.removeItem(at: staging)
                NSLog("[LukerRuntime] Failed to migrate %@: %@", label, String(describing: copyError))
                throw copyError
            }
            try manager.removeItem(at: source)
            NSLog("[LukerRuntime] Copied %@ to %@", label, target.path)
        }
    }

    private func persistRuntimeArtifacts(from runtimeRoot: URL, to persistRoot: URL) throws {
        let manager = FileManager.default
        for relativePath in Self.runtimePersistRelativePaths {
            let source = runtimeRoot.appendingPathComponent(relativePath)
            let target = persistRoot.appendingPathComponent(relativePath)
            do {
                guard manager.fileExists(atPath: source.path) else {
                    if manager.fileExists(atPath: target.path) {
                        try manager.removeItem(at: target)
                    }
                    continue
                }
                try? manager.createDirectory(
                    at: target.deletingLastPathComponent(),
                    withIntermediateDirectories: true
                )
                if manager.fileExists(atPath: target.path) {
                    try manager.removeItem(at: target)
                }
                try manager.copyItem(at: source, to: target)
            } catch {
                NSLog("[LukerRuntime] Failed to persist runtime artifact %@: %@", relativePath, String(describing: error))
            }
        }
    }

    private func restoreRuntimeArtifacts(from persistRoot: URL, to runtimeRoot: URL) throws {
        let manager = FileManager.default
        guard manager.fileExists(atPath: persistRoot.path) else { return }
        for relativePath in Self.runtimePersistRelativePaths {
            let source = persistRoot.appendingPathComponent(relativePath)
            let target = runtimeRoot.appendingPathComponent(relativePath)
            do {
                guard manager.fileExists(atPath: source.path) else { continue }
                try? manager.createDirectory(
                    at: target.deletingLastPathComponent(),
                    withIntermediateDirectories: true
                )
                if manager.fileExists(atPath: target.path) {
                    try manager.removeItem(at: target)
                }
                try manager.copyItem(at: source, to: target)
            } catch {
                NSLog("[LukerRuntime] Failed to restore runtime artifact %@: %@", relativePath, String(describing: error))
            }
        }
    }

    // MARK: - Port selection

    private func selectServerPort() throws -> Int {
        for offset in 0..<Self.maxPortProbeAttempts {
            let candidate = Self.defaultServerPort + offset
            if isPortAvailable(candidate) {
                return candidate
            }
        }
        throw NSError(
            domain: "LukerRuntimeManager",
            code: 4,
            userInfo: [
                NSLocalizedDescriptionKey: String(
                    format: NSLocalizedString("runtime_start_error_no_available_port", comment: ""),
                    Self.defaultServerPort,
                    Self.defaultServerPort + Self.maxPortProbeAttempts - 1
                ),
            ]
        )
    }

    private func isPortAvailable(_ port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }

        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(port).bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindResult = withUnsafePointer(to: &addr) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                bind(fd, sockaddrPointer, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return bindResult == 0
    }

    // MARK: - Readiness probe

    /// Mirrors isServerReady(): a POST /api/ping with an empty body; any HTTP
    /// status in 200...499 means the server is accepting connections.
    func isServerReady() -> Bool {
        if LukerBuildFlavor.isLite, !LukerEndpointConfig.shared.selection.hasConfiguredRemoteEndpoint {
            return false
        }
        var request = URLRequest(
            url: serverURL.appendingPathComponent("api/ping"),
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: Self.serverReadyProbeTimeout
        )
        request.httpMethod = "POST"
        request.httpBody = Data()

        let semaphore = DispatchSemaphore(value: 0)
        var statusCode: Int?
        var probeError: Error?
        URLSession.shared.dataTask(with: request) { _, response, error in
            if let http = response as? HTTPURLResponse {
                statusCode = http.statusCode
            }
            probeError = error
            semaphore.signal()
        }.resume()
        let _ = semaphore.wait(timeout: .now() + Self.serverReadyProbeTimeout + 0.2)

        if let statusCode, (200...499).contains(statusCode) {
            return true
        }
        lock.lock()
        if started && !luker_node_is_running() {
            NSLog("[LukerRuntime] Node process is not running while server is unreachable. Resetting start state.")
            started = false
        }
        lock.unlock()
        let detail = probeError.map { String(describing: $0) } ?? (statusCode.map { "HTTP \($0)" } ?? "unknown")
        NSLog("[LukerRuntime] Server not ready: %@", detail)
        return false
    }

    // MARK: - Diagnostics

    func bootstrapLogFile() -> URL {
        runtimeRoot.appendingPathComponent(Self.bootstrapLogFileName)
    }

    /// Node-side diagnostic artifacts in the runtime root: `report.*.json`
    /// from --report-on-fatalerror and `*.heapsnapshot`, newest first.
    func listNodeDiagnosticArtifacts() -> [URL] {
        let manager = FileManager.default
        let dirs = [
            runtimeRoot,
            dataRoot.appendingPathComponent("diagnostic-reports", isDirectory: true),
        ]
        var seen = Set<String>()
        var results: [URL] = []
        for dir in dirs {
            guard let entries = try? manager.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.contentModificationDateKey]
            ) else { continue }
            for entry in entries {
                guard entry.hasDirectoryPath == false else { continue }
                let name = entry.lastPathComponent
                guard (name.hasPrefix("report.") && name.hasSuffix(".json")) || name.hasSuffix(".heapsnapshot") else {
                    continue
                }
                let canonical = entry.standardizedFileURL.path
                if seen.insert(canonical).inserted {
                    results.append(entry)
                }
            }
        }
        return results.sorted { lhs, rhs in
            let lhsDate = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            let rhsDate = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            return lhsDate > rhsDate
        }
    }

    func collectDiagnostics(maxTailChars: Int = 6000) -> String {
        let manager = FileManager.default
        let logFile = bootstrapLogFile()
        let selection = LukerEndpointConfig.shared.selection
        let reportedURL = selection.reportedBaseURLString.isEmpty ? "<unconfigured>" : selection.reportedBaseURLString
        let mode = LukerBuildFlavor.isLite
            ? (selection.hasConfiguredRemoteEndpoint ? "custom" : "unconfigured")
            : (selection.usesLocalRuntime ? "local" : "custom")
        var lines: [String] = []
        lines.append("flavor=\(LukerBuildFlavor.name), started=\(started), nodeRunning=\(luker_node_is_running())")
        lines.append("serverURL=\(reportedURL)")
        lines.append("endpointMode=\(mode)")
        lines.append("dataRoot=\(dataRoot.path)")
        if LukerBuildFlavor.isLite {
            if let capacity = try? applicationSupportRoot.resourceValues(
                forKeys: [.volumeAvailableCapacityForImportantUsageKey]
            ).volumeAvailableCapacityForImportantUsage {
                lines.append("freeDiskBytes=\(capacity)")
            }
            return lines.joined(separator: "\n")
        }
        lines.append("runtimeDir=\(runtimeRoot.path)")
        lines.append("runtimePersistDir=\(runtimePersistRoot.path)")
        lines.append(
            "exists(runtimeDir)=\(manager.fileExists(atPath: runtimeRoot.path))"
                + ", exists(dataRoot)=\(manager.fileExists(atPath: dataRoot.path))"
                + ", exists(legacyDataRoot)=\(manager.fileExists(atPath: legacyApplicationSupportDataRoot.path))"
                + ", exists(migrationMarker)=\(manager.fileExists(atPath: documentsMigrationMarkerURL.path))"
                + ", exists(bootstrap.js)=\(manager.fileExists(atPath: runtimeRoot.appendingPathComponent("bootstrap.js").path))"
                + ", exists(bootstrap.log)=\(manager.fileExists(atPath: logFile.path))"
        )
        let markerFile = runtimeRoot.appendingPathComponent(Self.runtimeMarkerName)
        let markerValue = (try? String(contentsOf: markerFile, encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? "<missing>"
        lines.append("runtimeMarker=\(markerValue)")
        lines.append("expectedMarker=\(buildRuntimeMarker())")
        if let capacity = try? runtimeRoot.resourceValues(
            forKeys: [.volumeAvailableCapacityForImportantUsageKey]
        ).volumeAvailableCapacityForImportantUsage {
            lines.append("freeDiskBytes=\(capacity)")
        }
        let artifacts = listNodeDiagnosticArtifacts()
        if !artifacts.isEmpty {
            lines.append("node diagnostic artifacts (newest first):")
            for artifact in artifacts {
                let size = (try? artifact.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
                lines.append("  \(artifact.lastPathComponent) (\(size) bytes) @ \(artifact.path)")
            }
        }
        if let text = try? String(contentsOf: logFile, encoding: .utf8) {
            lines.append("bootstrap.log tail:")
            lines.append(text.count <= maxTailChars ? text : String(text.suffix(maxTailChars)))
        } else {
            lines.append("bootstrap.log tail: <missing>")
        }
        return lines.joined(separator: "\n")
    }
    func refreshSystemProxy() {
        proxyLock.lock()
        defer { proxyLock.unlock() }
        refreshSystemProxyLocked()
    }

    private func startSystemProxyMonitoring(stateFileURL: URL) {
        proxyLock.lock()
        defer { proxyLock.unlock() }

        if systemProxyStateFileURL != stateFileURL {
            systemProxyStateFileURL = stateFileURL
            lastWrittenSystemProxyData = nil
        }
        refreshSystemProxyLocked()

        if proxyPathMonitor == nil {
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { [weak self] _ in
                self?.refreshSystemProxy()
            }
            monitor.start(queue: proxyMonitorQueue)
            proxyPathMonitor = monitor
        }
    }

    private func refreshSystemProxyLocked() {
        guard let stateFileURL = systemProxyStateFileURL else { return }
        let resolved = LukerSystemProxy.resolve()
        do {
            let payload = try LukerSystemProxy.jsonPayloadData(resolved)
            if payload == lastWrittenSystemProxyData,
               FileManager.default.fileExists(atPath: stateFileURL.path) {
                return
            }
            try LukerSystemProxy.writeStateFile(to: stateFileURL, payloadData: payload)
            lastWrittenSystemProxyData = payload
            let summary = resolved?.url ?? "direct"
            let bypassCount = resolved?.bypass.count ?? 0
            NSLog("[LukerRuntime] Updated iOS system proxy state: %@ (bypass=%d)", summary, bypassCount)
            LukerDebugTrail.shared.append(
                category: "native",
                text: "system proxy updated url=\(summary) bypassCount=\(bypassCount)"
            )
        } catch {
            NSLog("[LukerRuntime] Failed to update iOS system proxy state file: %@", String(describing: error))
        }
    }
}

struct LukerSystemProxyConfig: Equatable {
    let url: String
    let bypass: [String]
}

/// Reads the iOS system HTTP/HTTPS/SOCKS proxy settings from CFNetwork so the
/// embedded Node.js runtime honors Wi-Fi and VPN proxy configurations.
enum LukerSystemProxy {
    static func resolve() -> LukerSystemProxyConfig? {
        guard let unmanaged = CFNetworkCopySystemProxySettings(),
              let settings = unmanaged.takeRetainedValue() as? [String: Any] else {
            return nil
        }
        return parseSettings(settings)
    }

    static func parseSettings(_ settings: [String: Any]) -> LukerSystemProxyConfig? {
        var bypass: [String] = []
        if let exceptions = settings["ExceptionsList"] as? [String] {
            for entry in exceptions {
                let trimmed = entry.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty && !bypass.contains(trimmed) {
                    bypass.append(trimmed)
                }
            }
        }
        if isEnabled(settings["ExcludeSimpleHostnames"]), !bypass.contains("<local>") {
            bypass.append("<local>")
        }

        // CFNetwork's HTTPS/SOCKS/ExceptionsList C constants are annotated
        // unavailable on iOS, while CFNetworkCopySystemProxySettings populates
        // those string keys directly in the returned dictionary.
        if let httpsProxy = extractProxy(
            settings: settings,
            enableKey: "HTTPSEnable",
            hostKey: "HTTPSProxy",
            portKey: "HTTPSPort",
            scheme: "http",
            bypass: bypass
        ) {
            return httpsProxy
        }
        if let httpProxy = extractProxy(
            settings: settings,
            enableKey: kCFNetworkProxiesHTTPEnable as String,
            hostKey: kCFNetworkProxiesHTTPProxy as String,
            portKey: kCFNetworkProxiesHTTPPort as String,
            scheme: "http",
            bypass: bypass
        ) {
            return httpProxy
        }
        if let socksProxy = extractProxy(
            settings: settings,
            enableKey: "SOCKSEnable",
            hostKey: "SOCKSProxy",
            portKey: "SOCKSPort",
            scheme: "socks5",
            bypass: bypass
        ) {
            return socksProxy
        }
        return nil
    }

    static func toNodeCliArguments(_ config: LukerSystemProxyConfig?) -> [String] {
        guard let config else { return [] }
        var args = ["--systemProxyUrl", config.url]
        if !config.bypass.isEmpty {
            args.append(contentsOf: ["--systemProxyBypass", config.bypass.joined(separator: ",")])
        }
        return args
    }

    static func toNodeFileCliArguments(_ stateFileURL: URL) -> [String] {
        ["--systemProxyFile", stateFileURL.path]
    }

    static func jsonPayloadData(_ config: LukerSystemProxyConfig?) throws -> Data {
        let payload: [String: Any] = [
            "url": config?.url ?? "",
            "bypass": config?.bypass ?? [],
        ]
        return try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    }

    static func writeStateFile(to stateFileURL: URL, config: LukerSystemProxyConfig?) throws {
        let data = try jsonPayloadData(config)
        try writeStateFile(to: stateFileURL, payloadData: data)
    }

    static func writeStateFile(to stateFileURL: URL, payloadData: Data) throws {
        let parent = stateFileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        try payloadData.write(to: stateFileURL, options: .atomic)
    }

    private static func isEnabled(_ raw: Any?) -> Bool {
        if let number = raw as? NSNumber {
            return number.intValue != 0
        }
        if let flag = raw as? Bool {
            return flag
        }
        return false
    }

    private static func extractProxy(
        settings: [String: Any],
        enableKey: String,
        hostKey: String,
        portKey: String,
        scheme: String,
        bypass: [String]
    ) -> LukerSystemProxyConfig? {
        guard isEnabled(settings[enableKey]),
              let rawHost = settings[hostKey] as? String else {
            return nil
        }
        let trimmedHost = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHost.isEmpty,
              trimmedHost.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
            return nil
        }
        let port: Int
        if let portNumber = settings[portKey] as? NSNumber {
            port = portNumber.intValue
        } else if let portString = settings[portKey] as? String, let parsed = Int(portString) {
            port = parsed
        } else {
            return nil
        }
        guard (1...65535).contains(port) else {
            return nil
        }
        let formattedHost = (trimmedHost.contains(":") && !trimmedHost.hasPrefix("["))
            ? "[\(trimmedHost)]"
            : trimmedHost
        return LukerSystemProxyConfig(url: "\(scheme)://\(formattedHost):\(port)", bypass: bypass)
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Darwin
import Foundation
import OSLog
import UIKit
import UserNotifications
import os

/// Bundles every diagnostic artifact the iOS shell knows how to find into a
/// single zip, mirroring android-app/.../LukerDiagnosticsExporter.kt.
///
/// Native-only material that a page-side export cannot reach:
/// - the debug trail written by the WebView console hook and native layers
/// - uncaught-exception and signal crash reports from the previous run
/// - OSLog entries emitted by this process
/// - Node `report.*.json` and heap snapshots
final class LukerDiagnosticsExporter {
    static let shared = LukerDiagnosticsExporter()

    private static let bootstrapLogTailBytes = 512 * 1024
    /// Caps exported OSLog tail size so the diagnostics zip stays within mobile
    /// share / GitHub issue attachment limits, matching `bootstrapLogTailBytes`
    /// and Android's two-generation 512 KB `LukerLogcatTail` budget.
    private static let osLogTailBytes = 512 * 1024
    private static let osLogWindow: TimeInterval = 30 * 60
    /// Retains the most recent diagnostic archives in `exports/` so repeated
    /// exports do not accumulate unboundedly in app storage.
    private static let maxRetainedExports = 3
    private static let exportFilePrefix = "luker-diagnostics-"
    private static let exportFileSuffix = ".zip"

    private init() {}

    func export(runtime: LukerRuntimeManager) throws -> URL {
        let root = runtime.diagnosticsRootURL
        let exports = root.appendingPathComponent("exports", isDirectory: true)
        try FileManager.default.createDirectory(at: exports, withIntermediateDirectories: true)
        Self.pruneOldExports(in: exports, keeping: max(Self.maxRetainedExports - 1, 0))
        let stamp = Self.fileStamp.string(from: Date())
        let zipURL = exports.appendingPathComponent("\(Self.exportFilePrefix)\(stamp)\(Self.exportFileSuffix)")

        var entries: [(String, Data)] = []
        let summary = buildSummary(runtime: runtime)
        entries.append(("summary.txt", Data(summary.utf8)))

        if !LukerBuildFlavor.isLite {
            let bootstrap = runtime.bootstrapLogFile()
            if let data = Self.tail(of: bootstrap, maxBytes: Self.bootstrapLogTailBytes) {
                entries.append(("bootstrap.log", data))
            }
        }

        for file in crashFiles(in: root) {
            if let data = try? Data(contentsOf: file) {
                entries.append(("crashes/\(file.lastPathComponent)", data))
            }
        }

        for file in metricKitFiles(in: root) {
            if let data = try? Data(contentsOf: file) {
                entries.append(("\(LukerMetricKitSubscriber.metricsArchiveDirName)/\(file.lastPathComponent)", data))
            }
        }

        let trail = LukerDebugTrail.shared
        let persistedTrail = trail.readPersisted()
        entries.append(("debug-trail.txt", Data(persistedTrail.utf8)))
        if let data = trail.rotatedFileData() {
            entries.append(("debug-trail.old.log", data))
        }

        if let startupState = LukerStartupDiagnostics.shared.readSnapshot(), !startupState.isEmpty {
            entries.append((LukerStartupDiagnostics.fileName, Data(startupState.utf8)))
        }

        if !LukerBuildFlavor.isLite {
            for artifact in runtime.listNodeDiagnosticArtifacts() {
                if let data = try? Data(contentsOf: artifact) {
                    entries.append(("node/\(artifact.lastPathComponent)", data))
                }
            }

            if let nodeMemory = fetchLocalNodeMemoryData(runtime: runtime) {
                entries.append(("node/memory.json", nodeMemory))
            }
        }

        let oslog = buildOSLogText()
        entries.append(("oslog.txt", Data(oslog.utf8)))

        try LukerZipWriter.write(entries: entries, to: zipURL)
        Self.pruneOldExports(in: exports, keeping: Self.maxRetainedExports, preserving: zipURL)
        return zipURL
    }

    /// Deletes older `luker-diagnostics-*.zip` archives in `directory`, keeping
    /// at most `keepCount` newest files ordered by modification date descending
    /// (falling back to filename descending). Per-file deletion errors are
    /// ignored so cleanup never fails an export.
    static func pruneOldExports(
        in directory: URL,
        keeping keepCount: Int = maxRetainedExports,
        preserving protectedURL: URL? = nil
    ) {
        let limit = max(keepCount, 0)
        let manager = FileManager.default
        guard let entries = try? manager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }

        let candidates = entries.filter { url in
            let name = url.lastPathComponent
            guard name.hasPrefix(Self.exportFilePrefix), name.hasSuffix(Self.exportFileSuffix) else {
                return false
            }
            let values = try? url.resourceValues(forKeys: [.isRegularFileKey])
            return values?.isRegularFile ?? true
        }

        let sorted = candidates.sorted { lhs, rhs in
            let lhsDate = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            let rhsDate = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            if lhsDate != rhsDate {
                return lhsDate > rhsDate
            }
            return lhs.lastPathComponent > rhs.lastPathComponent
        }

        let protectedPath = protectedURL?.standardizedFileURL.path
        let toDelete: [URL]
        if let protectedPath, sorted.contains(where: { $0.standardizedFileURL.path == protectedPath }) {
            let others = sorted.filter { $0.standardizedFileURL.path != protectedPath }
            let remainingQuota = max(limit - 1, 0)
            toDelete = Array(others.dropFirst(remainingQuota))
        } else {
            toDelete = Array(sorted.dropFirst(limit))
        }

        for url in toDelete {
            try? manager.removeItem(at: url)
        }
    }

    private func buildSummary(runtime: LukerRuntimeManager) -> String {
        let bundle = Bundle.main
        let version = bundle.infoDictionary?["CFBundleShortVersionString"] as? String ?? "<unknown>"
        let build = bundle.infoDictionary?["CFBundleVersion"] as? String ?? "<unknown>"
        let ui = uiSnapshot()
        let process = ProcessInfo.processInfo
        var lines: [String] = []

        lines.append("Luker iOS diagnostics bundle")
        lines.append("generatedAt=\(Self.readableStamp.string(from: Date()))")
        lines.append("app=\(version) (\(build)) flavor=\(LukerBuildFlavor.name)")
        lines.append("bundle=\(bundle.bundleIdentifier ?? "<unknown>")")
        lines.append("ios=\(ui.systemName) \(ui.systemVersion)")
        lines.append("device=\(ui.deviceModel) (\(ui.vendorIdentifier))")
        lines.append("locale=\(ui.locale), timeZone=\(TimeZone.current.identifier)")
        lines.append("window=\(ui.windowWidth)x\(ui.windowHeight), screen=\(ui.screenWidth)x\(ui.screenHeight) @\(ui.screenScale)x")
        lines.append("sizeClass=\(ui.horizontalSizeClass)x\(ui.verticalSizeClass), orientation=\(ui.interfaceOrientation)")
        lines.append("physicalMemory=\(process.physicalMemory) bytes, processors=\(process.processorCount)")
        lines.append("processMemory=\(Self.processMemorySummary())")
        lines.append("thermalState=\(Self.thermalStateName(process.thermalState)), lowPowerMode=\(process.isLowPowerModeEnabled)")
        lines.append("appState=\(ui.applicationState)")
        lines.append("backgroundRefresh=\(ui.backgroundRefresh)")
        lines.append("notificationAuthorization=\(LukerNotificationManager.shared.cachedAuthorizationStatus)")
        lines.append("")
        lines.append("--- endpoint ---")
        let endpoint = LukerEndpointConfig.shared.selection
        let mode: String
        let endpointValue: String
        if LukerBuildFlavor.isLite {
            mode = endpoint.hasConfiguredRemoteEndpoint ? "custom" : "unconfigured"
            endpointValue = endpoint.reportedBaseURLString.isEmpty ? "<unconfigured>" : endpoint.reportedBaseURLString
        } else {
            mode = endpoint.usesLocalRuntime ? "local" : "custom"
            endpointValue = endpoint.baseURL.absoluteString
        }
        lines.append("mode=\(mode)")
        lines.append("endpoint=\(endpointValue)")
        lines.append("baseURL=\(endpointValue)")
        if !LukerBuildFlavor.isLite {
            lines.append("")
            lines.append("--- safe mode ---")
            let sentinel = runtime.dataRootURL.appendingPathComponent(".luker-safe-mode.json")
            if let body = try? String(contentsOf: sentinel, encoding: .utf8) {
                lines.append("sentinel=\(sentinel.path)")
                lines.append(body)
            } else {
                lines.append("sentinel=<absent>")
            }
        }
        appendFileListSection(
            title: "crash files",
            files: crashFiles(in: runtime.diagnosticsRootURL),
            to: &lines
        )
        appendFileListSection(
            title: "metrickit files",
            note: "note: mixed crash+diagnostic MetricKit payloads are archived under crashes/",
            files: metricKitFiles(in: runtime.diagnosticsRootURL),
            to: &lines
        )
        lines.append("")
        lines.append("--- runtime diagnostics ---")
        lines.append(runtime.collectDiagnostics())
        return lines.joined(separator: "\n")
    }

    private struct UISnapshot {
        let systemName: String
        let systemVersion: String
        let deviceModel: String
        let vendorIdentifier: String
        let locale: String
        let windowWidth: Int
        let windowHeight: Int
        let screenWidth: Int
        let screenHeight: Int
        let screenScale: CGFloat
        let horizontalSizeClass: String
        let verticalSizeClass: String
        let interfaceOrientation: String
        let applicationState: String
        let backgroundRefresh: String
    }

    /// UIKit state is main-thread-only; the exporter itself runs off the main
    /// thread so the zip and OSLog reads do not block the interface.
    private func uiSnapshot() -> UISnapshot {
        let build: () -> UISnapshot = {
            let device = UIDevice.current
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            let activeScene = scenes.first(where: { $0.activationState == .foregroundActive })
                ?? scenes.first(where: { $0.activationState == .foregroundInactive })
                ?? scenes.first
            let keyWindow = activeScene?.windows.first(where: \.isKeyWindow) ?? activeScene?.windows.first
            let geometry = activeScene?.effectiveGeometry
            let windowBounds: CGRect
            if let keyWindow {
                windowBounds = keyWindow.bounds
            } else if #available(iOS 26.0, *), let geometry {
                windowBounds = geometry.coordinateSpace.bounds
            } else {
                windowBounds = activeScene?.screen.bounds ?? .zero
            }
            let screenBounds = activeScene?.screen.bounds ?? windowBounds
            let screenScale = (keyWindow?.traitCollection.displayScale).flatMap { $0 > 0 ? $0 : nil } ?? activeScene?.screen.scale ?? 1.0
            let traits = keyWindow?.traitCollection ?? activeScene?.traitCollection
            return UISnapshot(
                systemName: device.systemName,
                systemVersion: device.systemVersion,
                deviceModel: device.model,
                vendorIdentifier: device.identifierForVendor?.uuidString ?? "<no-vendor-id>",
                locale: Locale.current.identifier,
                windowWidth: Int(windowBounds.width),
                windowHeight: Int(windowBounds.height),
                screenWidth: Int(screenBounds.width),
                screenHeight: Int(screenBounds.height),
                screenScale: screenScale,
                horizontalSizeClass: Self.sizeClassName(traits?.horizontalSizeClass ?? .unspecified),
                verticalSizeClass: Self.sizeClassName(traits?.verticalSizeClass ?? .unspecified),
                interfaceOrientation: Self.orientationName(geometry?.interfaceOrientation ?? .unknown),
                applicationState: Self.applicationStateName(UIApplication.shared.applicationState),
                backgroundRefresh: Self.backgroundRefreshName(UIApplication.shared.backgroundRefreshStatus)
            )
        }
        if Thread.isMainThread {
            return build()
        }
        return DispatchQueue.main.sync(execute: build)
    }

    private func crashFiles(in root: URL) -> [URL] {
        var files: [URL] = []
        let manager = FileManager.default
        for name in [
            LukerCrashReporter.exceptionFileName,
            LukerCrashReporter.signalFileName,
            LukerCrashReporter.webViewFileName,
            LukerCrashReporter.bootFailureFileName,
        ] {
            let file = root.appendingPathComponent(name)
            guard manager.fileExists(atPath: file.path) else { continue }
            let size = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            guard size > 0 else { continue }
            files.append(file)
        }
        files.append(contentsOf: LukerCrashReporter.shared.archivedReports(in: root))
        return nonEmptyFiles(files)
    }

    private func metricKitFiles(in root: URL) -> [URL] {
        nonEmptyFiles(LukerMetricKitSubscriber.shared.archivedMetricKitFiles(in: root))
    }

    private func nonEmptyFiles(_ files: [URL]) -> [URL] {
        files.filter { file in
            let size = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            return size > 0
        }
    }

    private func appendFileListSection(title: String, note: String? = nil, files: [URL], to lines: inout [String]) {
        lines.append("")
        lines.append("--- \(title) ---")
        if let note {
            lines.append(note)
        }
        if files.isEmpty {
            lines.append("<none>")
            return
        }
        for file in files {
            let size = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            lines.append("  \(file.path) (\(size) bytes)")
        }
    }

    private func buildOSLogText() -> String {
        do {
            let store = try OSLogStore(scope: .currentProcessIdentifier)
            return try LukerOSLogTail.collect(
                from: store,
                window: Self.osLogWindow,
                maxBytes: Self.osLogTailBytes,
                formatTimestamp: { Self.readableStamp.string(from: $0) }
            )
        } catch {
            return "oslog: <unavailable: \(String(describing: error))>\n"
        }
    }

    static func tail(of file: URL, maxBytes: Int) -> Data? {
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        guard let handle = try? FileHandle(forReadingFrom: file) else { return nil }
        defer { try? handle.close() }
        guard let size = try? handle.seekToEnd() else { return nil }
        let start = size > UInt64(maxBytes) ? size - UInt64(maxBytes) : 0
        do {
            try handle.seek(toOffset: start)
            return try handle.readToEnd()
        } catch {
            return nil
        }
    }

    private func fetchLocalNodeMemoryData(runtime: LukerRuntimeManager) -> Data? {
        guard runtime.isNodeRunning else { return nil }
        let url = runtime.localServerURL.appendingPathComponent("api/debug/capture/memory")
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1.5)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let semaphore = DispatchSemaphore(value: 0)
        var captured: Data?
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 1.5
        config.timeoutIntervalForResource = 1.5
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: request) { data, response, _ in
            if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode), let data, !data.isEmpty {
                captured = data
            }
            semaphore.signal()
        }
        task.resume()
        _ = semaphore.wait(timeout: .now() + 2.0)
        return captured
    }

    private struct ProcessMemorySample {
        let kernResult: kern_return_t
        let physFootprint: UInt64
        let resident: UInt64
        let virtualSize: UInt64
        let osProcAvailable: Int
    }

    private static func readProcessMemorySample() -> ProcessMemorySample {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size) / 4
        let kr = withUnsafeMutablePointer(to: &info) { ptr -> kern_return_t in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), intPtr, &count)
            }
        }
        return ProcessMemorySample(
            kernResult: kr,
            physFootprint: info.phys_footprint,
            resident: info.resident_size,
            virtualSize: info.virtual_size,
            osProcAvailable: os_proc_available_memory()
        )
    }

    /// Returns current process and device memory metrics shared by diagnostics
    /// exports and the `LukerIOS` native health bridge.
    static func collectProcessMemoryMetrics() -> [String: Any] {
        let sample = readProcessMemorySample()
        var metrics: [String: Any] = [
            "osProcAvailableBytes": sample.osProcAvailable,
            "physicalMemoryBytes": ProcessInfo.processInfo.physicalMemory,
        ]
        if sample.kernResult == KERN_SUCCESS {
            metrics["physFootprintBytes"] = sample.physFootprint
            metrics["residentBytes"] = sample.resident
        } else {
            metrics["physFootprintBytes"] = NSNull()
            metrics["residentBytes"] = NSNull()
            metrics["taskInfoError"] = sample.kernResult
        }
        return metrics
    }

    private static func processMemorySummary() -> String {
        let sample = readProcessMemorySample()
        if sample.kernResult == KERN_SUCCESS {
            return "physFootprint=\(sample.physFootprint), resident=\(sample.resident), virtual=\(sample.virtualSize), procAvailable=\(sample.osProcAvailable)"
        }
        return "task_info_error=\(sample.kernResult), procAvailable=\(sample.osProcAvailable)"
    }

    private static let fileStamp: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return formatter
    }()

    private static let readableStamp: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        return formatter
    }()

    private static func thermalStateName(_ state: ProcessInfo.ThermalState) -> String {
        switch state {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "unknown(\(state.rawValue))"
        }
    }

    private static func applicationStateName(_ state: UIApplication.State) -> String {
        switch state {
        case .active: return "active"
        case .inactive: return "inactive"
        case .background: return "background"
        @unknown default: return "unknown(\(state.rawValue))"
        }
    }

    private static func backgroundRefreshName(_ status: UIBackgroundRefreshStatus) -> String {
        switch status {
        case .restricted: return "restricted"
        case .denied: return "denied"
        case .available: return "available"
        @unknown default: return "unknown(\(status.rawValue))"
        }
    }

    private static func sizeClassName(_ sizeClass: UIUserInterfaceSizeClass) -> String {
        switch sizeClass {
        case .compact: return "compact"
        case .regular: return "regular"
        case .unspecified: return "unspecified"
        @unknown default: return "unknown(\(sizeClass.rawValue))"
        }
    }

    private static func orientationName(_ orientation: UIInterfaceOrientation) -> String {
        switch orientation {
        case .portrait: return "portrait"
        case .portraitUpsideDown: return "portraitUpsideDown"
        case .landscapeLeft: return "landscapeLeft"
        case .landscapeRight: return "landscapeRight"
        case .unknown: return "unknown"
        @unknown default: return "unknown(\(orientation.rawValue))"
        }
    }
}

// MARK: - Minimal ZIP writer

/// Writes a store-only (no compression) zip. Diagnostics content is mostly
/// text and already small; store mode keeps the writer dependency-free.
private enum LukerZipWriter {
    static func write(entries: [(String, Data)], to url: URL) throws {
        var output = Data()
        var centralDirectory = Data()
        var offset: UInt32 = 0

        for (name, data) in entries {
            let nameBytes = Array(name.utf8)
            let crc = crc32(data)
            let size = UInt32(data.count)

            var local = Data()
            local.appendLE(UInt32(0x04034b50))
            local.appendLE(UInt16(20))
            local.appendLE(UInt16(0x0800)) // UTF-8 names
            local.appendLE(UInt16(0))      // store
            local.appendLE(UInt16(0))      // mod time
            local.appendLE(UInt16(0))      // mod date
            local.appendLE(crc)
            local.appendLE(size)
            local.appendLE(size)
            local.appendLE(UInt16(nameBytes.count))
            local.appendLE(UInt16(0))
            local.append(contentsOf: nameBytes)
            local.append(data)
            output.append(local)

            var central = Data()
            central.appendLE(UInt32(0x02014b50))
            central.appendLE(UInt16(20)) // version made by
            central.appendLE(UInt16(20)) // version needed
            central.appendLE(UInt16(0x0800))
            central.appendLE(UInt16(0))
            central.appendLE(UInt16(0))
            central.appendLE(UInt16(0))
            central.appendLE(crc)
            central.appendLE(size)
            central.appendLE(size)
            central.appendLE(UInt16(nameBytes.count))
            central.appendLE(UInt16(0)) // extra
            central.appendLE(UInt16(0)) // comment
            central.appendLE(UInt16(0)) // disk
            central.appendLE(UInt16(0)) // internal attrs
            central.appendLE(UInt32(0)) // external attrs
            central.appendLE(offset)
            central.append(contentsOf: nameBytes)
            centralDirectory.append(central)

            offset += UInt32(local.count)
        }

        var end = Data()
        end.appendLE(UInt32(0x06054b50))
        end.appendLE(UInt16(0))
        end.appendLE(UInt16(0))
        end.appendLE(UInt16(entries.count))
        end.appendLE(UInt16(entries.count))
        end.appendLE(UInt32(centralDirectory.count))
        end.appendLE(offset)
        end.appendLE(UInt16(0))

        output.append(centralDirectory)
        output.append(end)
        try output.write(to: url, options: .atomic)
    }

    private static func crc32(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xffffffff
        for byte in data {
            let index = Int((crc ^ UInt32(byte)) & 0xff)
            crc = (crc >> 8) ^ table[index]
        }
        return crc ^ 0xffffffff
    }

    private static let table: [UInt32] = {
        (0..<256).map { value in
            var crc = UInt32(value)
            for _ in 0..<8 {
                crc = (crc & 1) != 0 ? (0xedb88320 ^ (crc >> 1)) : (crc >> 1)
            }
            return crc
        }
    }()
}

private extension Data {
    mutating func appendLE(_ value: UInt16) {
        append(UInt8(value & 0xff))
        append(UInt8((value >> 8) & 0xff))
    }

    mutating func appendLE(_ value: UInt32) {
        append(UInt8(value & 0xff))
        append(UInt8((value >> 8) & 0xff))
        append(UInt8((value >> 16) & 0xff))
        append(UInt8((value >> 24) & 0xff))
    }
}

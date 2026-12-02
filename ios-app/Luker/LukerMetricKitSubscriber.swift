// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import MetricKit

/// Pure Foundation routing and retention policy for MetricKit archives.
enum LukerMetricKitArchivePolicy {
    struct DiagnosticCounts: Equatable {
        let crashes: Int
        let hangs: Int
        let cpu: Int
        let disk: Int
        let launch: Int
    }

    enum DiagnosticArchiveDestination: Equatable {
        case none
        case crashArchive
        case metricKitArchive
    }

    static func classify(counts: DiagnosticCounts) -> DiagnosticArchiveDestination {
        if counts.crashes > 0 {
            return .crashArchive
        }
        if counts.hangs > 0 || counts.cpu > 0 || counts.disk > 0 || counts.launch > 0 {
            return .metricKitArchive
        }
        return .none
    }

    static func sortedFiles(in directory: URL, fileManager: FileManager = .default) -> [URL] {
        guard let entries = try? fileManager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) else { return [] }
        let regularFiles = entries.filter { url in
            (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile ?? false
        }
        return regularFiles.sorted { lhs, rhs in
            let left = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            let right = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            if left != right {
                return left > right
            }
            return lhs.lastPathComponent > rhs.lastPathComponent
        }
    }

    static func pruneDirectory(_ directory: URL, keepCount: Int, fileManager: FileManager = .default) {
        guard keepCount >= 0 else { return }
        let files = sortedFiles(in: directory, fileManager: fileManager)
        guard files.count > keepCount else { return }
        for file in files.dropFirst(keepCount) {
            try? fileManager.removeItem(at: file)
        }
    }
}

/// Persists MetricKit diagnostic and metric payloads. Crash-containing
/// diagnostic payloads stay in `crash-archive/` (single-copy), while pure
/// non-crash diagnostics (hangs, CPU, disk, app launch) and daily metrics
/// live in `metrickit/` with an independent retention cap.
final class LukerMetricKitSubscriber: NSObject, MXMetricManagerSubscriber {
    static let shared = LukerMetricKitSubscriber()

    static let metricsArchiveDirName = "metrickit"
    static let maxArchivedMetricKitFiles = 20

    private static let crashArchiveDirName = "crash-archive"

    private override init() {
        super.init()
    }

    func start() {
        MXMetricManager.shared.add(self)
    }

    func archivedMetricKitFiles(in root: URL) -> [URL] {
        let directory = root.appendingPathComponent(Self.metricsArchiveDirName, isDirectory: true)
        return LukerMetricKitArchivePolicy.sortedFiles(in: directory)
    }

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        guard !payloads.isEmpty else { return }
        let root = LukerRuntimeManager.shared.diagnosticsRootURL
        let crashArchive = root.appendingPathComponent(Self.crashArchiveDirName, isDirectory: true)
        let metricKitArchive = root.appendingPathComponent(Self.metricsArchiveDirName, isDirectory: true)
        var wroteMetricKitFile = false

        for payload in payloads {
            let counts = Self.diagnosticCounts(for: payload)
            let destination = LukerMetricKitArchivePolicy.classify(counts: counts)
            guard destination != .none else { continue }

            let stamp = Self.fileStamp.string(from: payload.timeStampEnd)
            let suffix = UUID().uuidString.prefix(8)
            let countSummary = "crashes=\(counts.crashes) hangs=\(counts.hangs) cpu=\(counts.cpu) disk=\(counts.disk) launch=\(counts.launch)"

            switch destination {
            case .none:
                continue
            case .crashArchive:
                guard ensureDirectory(crashArchive, label: "crash archive") else { continue }
                let file = crashArchive.appendingPathComponent("metrickit-crash-\(stamp)-\(suffix).json")
                writePayload(
                    payload.jsonRepresentation(),
                    to: file,
                    kind: "crash",
                    detail: countSummary
                )
            case .metricKitArchive:
                guard ensureDirectory(metricKitArchive, label: "metrickit archive") else { continue }
                let file = metricKitArchive.appendingPathComponent("metrickit-diag-\(stamp)-\(suffix).json")
                if writePayload(
                    payload.jsonRepresentation(),
                    to: file,
                    kind: "diagnostic",
                    detail: countSummary
                ) {
                    wroteMetricKitFile = true
                }
            }
        }

        if wroteMetricKitFile {
            LukerMetricKitArchivePolicy.pruneDirectory(
                metricKitArchive,
                keepCount: Self.maxArchivedMetricKitFiles
            )
        }
    }

    func didReceive(_ payloads: [MXMetricPayload]) {
        guard !payloads.isEmpty else { return }
        let root = LukerRuntimeManager.shared.diagnosticsRootURL
        let metricKitArchive = root.appendingPathComponent(Self.metricsArchiveDirName, isDirectory: true)
        guard ensureDirectory(metricKitArchive, label: "metrickit archive") else { return }

        var wroteMetricKitFile = false
        for payload in payloads {
            let stamp = Self.fileStamp.string(from: payload.timeStampEnd)
            let suffix = UUID().uuidString.prefix(8)
            let file = metricKitArchive.appendingPathComponent("metrickit-metrics-\(stamp)-\(suffix).json")
            if writePayload(payload.jsonRepresentation(), to: file, kind: "metrics", detail: nil) {
                wroteMetricKitFile = true
            }
        }

        if wroteMetricKitFile {
            LukerMetricKitArchivePolicy.pruneDirectory(
                metricKitArchive,
                keepCount: Self.maxArchivedMetricKitFiles
            )
        }
    }

    private static func diagnosticCounts(for payload: MXDiagnosticPayload) -> LukerMetricKitArchivePolicy.DiagnosticCounts {
        let launchCount: Int
        #if os(iOS)
        launchCount = payload.appLaunchDiagnostics?.count ?? 0
        #else
        launchCount = 0
        #endif
        return LukerMetricKitArchivePolicy.DiagnosticCounts(
            crashes: payload.crashDiagnostics?.count ?? 0,
            hangs: payload.hangDiagnostics?.count ?? 0,
            cpu: payload.cpuExceptionDiagnostics?.count ?? 0,
            disk: payload.diskWriteExceptionDiagnostics?.count ?? 0,
            launch: launchCount
        )
    }

    private func ensureDirectory(_ directory: URL, label: String) -> Bool {
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            return true
        } catch {
            NSLog("[LukerMetricKit] Failed to create the %@: %@", label, String(describing: error))
            LukerDebugTrail.shared.append(
                category: "native",
                text: "metrickit \(label) directory failed: \(error)"
            )
            return false
        }
    }

    @discardableResult
    private func writePayload(_ data: Data, to file: URL, kind: String, detail: String?) -> Bool {
        do {
            try data.write(to: file, options: .atomic)
            let suffix = detail.map { "\($0) " } ?? ""
            LukerDebugTrail.shared.append(
                category: "native",
                text: "metrickit \(kind) payload saved \(suffix)file=\(file.lastPathComponent)"
            )
            return true
        } catch {
            NSLog("[LukerMetricKit] Failed to save a %@ payload: %@", kind, String(describing: error))
            LukerDebugTrail.shared.append(
                category: "native",
                text: "metrickit \(kind) payload write failed: \(error)"
            )
            return false
        }
    }

    private static let fileStamp: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return formatter
    }()
}

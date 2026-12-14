// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import OSLog

struct LukerOSLogRecord {
    let date: Date
    let subsystem: String
    let category: String
    let level: OSLogEntryLog.Level?
    let isSignpost: Bool
    let makeMessage: () -> String

    init(
        date: Date,
        subsystem: String = "",
        category: String = "",
        level: OSLogEntryLog.Level? = .notice,
        isSignpost: Bool = false,
        makeMessage: @escaping () -> String
    ) {
        self.date = date
        self.subsystem = subsystem
        self.category = category
        self.level = level
        self.isSignpost = isSignpost
        self.makeMessage = makeMessage
    }

    init(
        date: Date,
        subsystem: String = "",
        category: String = "",
        level: OSLogEntryLog.Level? = .notice,
        isSignpost: Bool = false,
        message: @autoclosure @escaping () -> String
    ) {
        self.init(
            date: date,
            subsystem: subsystem,
            category: category,
            level: level,
            isSignpost: isSignpost,
            makeMessage: message
        )
    }

    init(entry: OSLogEntry) {
        let logEntry = entry as? OSLogEntryLog
        self.init(
            date: entry.date,
            subsystem: logEntry?.subsystem ?? "",
            category: logEntry?.category ?? "",
            level: logEntry?.level,
            isSignpost: entry is OSLogEntrySignpost,
            makeMessage: { entry.composedMessage }
        )
    }
}

/// Retains the newest tail of in-process OSLog entries within a fixed byte
/// budget while filtering high-volume non-error WebKit subresource load chatter.
///
/// Mirrors `android-app/.../LukerLogcatTail.kt`: without filtering, WebKit
/// `Network` and `ResourceLoading` trace lines emit thousands of `Default`
/// entries during page load and evict the crash window before export.
enum LukerOSLogTail {
    static let emptyWindowPlaceholder = "oslog: <no entries in the last 30 minutes>"

    static func isNoise(
        subsystem: String,
        category: String,
        level: OSLogEntryLog.Level?,
        isSignpost: Bool
    ) -> Bool {
        if isSignpost {
            return true
        }
        if subsystem == "com.apple.WebKit",
           category == "Network" || category == "ResourceLoading" {
            if level == .error || level == .fault {
                return false
            }
            return true
        }
        return false
    }

    static func collect(
        from store: OSLogStore,
        window: TimeInterval,
        maxBytes: Int,
        now: Date = Date(),
        formatTimestamp: (Date) -> String
    ) throws -> String {
        let position = store.position(date: now.addingTimeInterval(-window))
        let entries = try store.getEntries(at: position)
        let records = entries.lazy.map { LukerOSLogRecord(entry: $0) }
        return format(records: records, maxBytes: maxBytes, formatTimestamp: formatTimestamp)
    }

    static func format<S: Sequence>(
        records: S,
        maxBytes: Int,
        formatTimestamp: (Date) -> String
    ) -> String where S.Element == LukerOSLogRecord {
        guard maxBytes > 0 else { return "" }

        var keptLines: [String] = []
        var headIndex = 0
        var keptBytes = 0
        var droppedCount = 0
        var droppedBytes = 0
        var skippedNoiseCount = 0

        for record in records {
            if isNoise(
                subsystem: record.subsystem,
                category: record.category,
                level: record.level,
                isSignpost: record.isSignpost
            ) {
                skippedNoiseCount += 1
                continue
            }

            let line = "\(formatTimestamp(record.date)) \(record.makeMessage())"
            let lineBytes = line.utf8.count + 1

            keptLines.append(line)
            keptBytes += lineBytes

            while headIndex < keptLines.count && keptBytes > maxBytes {
                let evictedBytes = keptLines[headIndex].utf8.count + 1
                keptBytes -= evictedBytes
                droppedCount += 1
                droppedBytes += evictedBytes
                headIndex += 1
            }

            if headIndex >= 1024 && headIndex * 2 >= keptLines.count {
                keptLines.removeFirst(headIndex)
                headIndex = 0
            }
        }

        if headIndex >= keptLines.count && droppedCount == 0 {
            if skippedNoiseCount == 0 {
                return emptyWindowPlaceholder
            }
            let summary = buildHeaders(
                droppedCount: 0,
                droppedBytes: 0,
                skippedNoiseCount: skippedNoiseCount,
                maxBytes: maxBytes
            ) + "oslog: <no non-noise entries in the last 30 minutes>\n"
            return summary.utf8.count <= maxBytes ? summary : String(summary.prefix(maxBytes))
        }

        while headIndex < keptLines.count {
            let headers = buildHeaders(
                droppedCount: droppedCount,
                droppedBytes: droppedBytes,
                skippedNoiseCount: skippedNoiseCount,
                maxBytes: maxBytes
            )
            if headers.utf8.count + keptBytes <= maxBytes {
                break
            }
            let evictedBytes = keptLines[headIndex].utf8.count + 1
            keptBytes -= evictedBytes
            droppedCount += 1
            droppedBytes += evictedBytes
            headIndex += 1
        }

        let headers = buildHeaders(
            droppedCount: droppedCount,
            droppedBytes: droppedBytes,
            skippedNoiseCount: skippedNoiseCount,
            maxBytes: maxBytes
        )
        guard headIndex < keptLines.count else {
            return headers.utf8.count <= maxBytes ? headers : ""
        }

        let body = keptLines[headIndex...].joined(separator: "\n") + "\n"
        return headers + body
    }

    private static func buildHeaders(
        droppedCount: Int,
        droppedBytes: Int,
        skippedNoiseCount: Int,
        maxBytes: Int
    ) -> String {
        var headerLines: [String] = []
        if droppedCount > 0 {
            headerLines.append(
                "…[truncated \(droppedCount) older entries (\(droppedBytes) bytes) before \(maxBytes)-byte tail]"
            )
        }
        if skippedNoiseCount > 0 {
            headerLines.append(
                "--------- oslog-tail skipped \(skippedNoiseCount) WebKit Network/ResourceLoading lines ---------"
            )
        }
        return headerLines.isEmpty ? "" : headerLines.joined(separator: "\n") + "\n"
    }
}

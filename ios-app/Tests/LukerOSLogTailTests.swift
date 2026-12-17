// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import OSLog
import XCTest

final class LukerOSLogTailTests: XCTestCase {
    private static let stampFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        return formatter
    }()

    private func formatStamp(_ date: Date) -> String {
        Self.stampFormatter.string(from: date)
    }

    func testRetainsNewestTailEntriesWithinByteBudgetWhenOverflowing() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        let records = (0..<50).map { index in
            LukerOSLogRecord(
                date: base.addingTimeInterval(TimeInterval(index)),
                subsystem: "com.luker.app",
                category: "lifecycle",
                level: .notice,
                message: String(format: "event-%02d payload-padding-0123456789abcdef", index)
            )
        }

        let maxBytes = 600
        let output = LukerOSLogTail.format(
            records: records,
            maxBytes: maxBytes,
            formatTimestamp: formatStamp
        )

        XCTAssertLessThanOrEqual(output.utf8.count, maxBytes)
        XCTAssertFalse(output.contains("event-00"), "Oldest startup lines must be evicted when budget overflows")
        XCTAssertTrue(output.contains("event-49"), "Newest crash-window line must be preserved")
        XCTAssertTrue(output.contains("event-48"), "Recent lines leading up to crash must be preserved")
        XCTAssertTrue(output.contains("truncated"), "Output must explicitly note head eviction")
    }

    func testFiltersNonErrorWebKitNetworkAndResourceLoadingChatterWhileKeepingErrorsAndProcessLogs() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        var evaluatedNoiseMessage = false
        let records: [LukerOSLogRecord] = [
            LukerOSLogRecord(
                date: base,
                subsystem: "com.apple.WebKit",
                category: "ResourceLoading",
                level: .notice,
                makeMessage: {
                    evaluatedNoiseMessage = true
                    return "SubResourceLoader::willSendRequestInternal: resource load finished"
                }
            ),
            LukerOSLogRecord(
                date: base.addingTimeInterval(1),
                subsystem: "com.apple.WebKit",
                category: "Network",
                level: .info,
                message: "WebLoaderStrategy::scheduleLoad: URL will be scheduled"
            ),
            LukerOSLogRecord(
                date: base.addingTimeInterval(2),
                subsystem: "com.apple.WebKit",
                category: "Network",
                level: .error,
                message: "NetworkProcess connection failed with ENOTCONN"
            ),
            LukerOSLogRecord(
                date: base.addingTimeInterval(3),
                subsystem: "com.apple.WebKit",
                category: "Process",
                level: .notice,
                message: "WebProcessProxy::didClose: WebContent process terminated"
            ),
            LukerOSLogRecord(
                date: base.addingTimeInterval(4),
                subsystem: "",
                category: "",
                level: nil,
                message: "[LukerRuntime] Node runtime launch requested on port=8000"
            ),
        ]

        let output = LukerOSLogTail.format(
            records: records,
            maxBytes: 64 * 1024,
            formatTimestamp: formatStamp
        )

        XCTAssertFalse(evaluatedNoiseMessage, "Noise records must be skipped before formatting composedMessage")
        XCTAssertFalse(output.contains("SubResourceLoader::willSendRequestInternal"))
        XCTAssertFalse(output.contains("WebLoaderStrategy::scheduleLoad"))
        XCTAssertTrue(output.contains("skipped 2"))
        XCTAssertTrue(output.contains("NetworkProcess connection failed with ENOTCONN"))
        XCTAssertTrue(output.contains("WebProcessProxy::didClose: WebContent process terminated"))
        XCTAssertTrue(output.contains("[LukerRuntime] Node runtime launch requested on port=8000"))
    }

    func testEmptyStreamProducesCanonicalPlaceholder() {
        let output = LukerOSLogTail.format(
            records: [],
            maxBytes: 1024,
            formatTimestamp: formatStamp
        )
        XCTAssertEqual(output, "oslog: <no entries in the last 30 minutes>")
    }

    func testNoiseOnlyStreamReportsSkippedCountWithoutNoiseLines() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        let records = [
            LukerOSLogRecord(
                date: base,
                subsystem: "com.apple.WebKit",
                category: "ResourceLoading",
                level: .notice,
                message: "SubResourceLoader::willSendRequestInternal"
            ),
            LukerOSLogRecord(
                date: base.addingTimeInterval(1),
                isSignpost: true,
                message: "signpost interval"
            ),
        ]
        let output = LukerOSLogTail.format(
            records: records,
            maxBytes: 1024,
            formatTimestamp: formatStamp
        )
        XCTAssertTrue(output.contains("skipped 2"))
        XCTAssertFalse(output.contains("SubResourceLoader"))
        XCTAssertTrue(output.contains("<no non-noise entries in the last 30 minutes>"))
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation

/// Pure policy and temporary-directory helpers for `WKDownload` routing,
/// filename sanitization, and isolated download file lifecycle management.
enum LukerDownloadPolicy {
    static let downloadsDirectoryName = "luker-downloads"

    private static let startupSweepLock = NSLock()
    private static var didScheduleStartupSweep = false

    static func isSuccessfulHTTPStatus(_ statusCode: Int) -> Bool {
        (200...299).contains(statusCode)
    }

    /// Returns `true` when an RFC 6266 `Content-Disposition` header carries the
    /// `attachment` disposition type (ignoring `filename="attachment..."` on
    /// `inline` responses).
    static func isAttachmentContentDisposition(_ headerValue: String?) -> Bool {
        guard let headerValue else { return false }
        let dispositionType: Substring
        if let semicolon = headerValue.firstIndex(of: ";") {
            dispositionType = headerValue[..<semicolon]
        } else {
            dispositionType = headerValue[...]
        }
        let trimmed = dispositionType.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.caseInsensitiveCompare("attachment") == .orderedSame
    }

    /// Decides whether `WKNavigationDelegate.webView(_:decidePolicyFor:decisionHandler:)`
    /// should hand a navigation response off to `WKDownload`.
    ///
    /// Successful (`2xx`) HTTP responses carrying `Content-Disposition: attachment`
    /// always download instead of replacing the current WebView document, even
    /// when WebKit could render the MIME type (`application/json`, `text/plain`,
    /// `image/png`, `application/pdf`) inline.
    static func shouldDownloadNavigationResponse(
        response: URLResponse,
        canShowMIMEType: Bool
    ) -> Bool {
        if let httpResponse = response as? HTTPURLResponse,
           isSuccessfulHTTPStatus(httpResponse.statusCode),
           isAttachmentContentDisposition(httpResponse.value(forHTTPHeaderField: "Content-Disposition")) {
            return true
        }
        return !canShowMIMEType
    }

    /// Decides whether `WKDownloadDelegate.download(_:decideDestinationUsing:...)`
    /// should accept the response body and write it to disk. Non-HTTP responses
    /// (`blob:`, `data:`) have no HTTP status code and remain allowed; HTTP
    /// responses require a `2xx` status so error envelopes (`404`, `410`, `500`)
    /// are never saved as downloaded files.
    static func shouldAcceptDownloadResponse(_ response: URLResponse) -> Bool {
        if let httpResponse = response as? HTTPURLResponse {
            return isSuccessfulHTTPStatus(httpResponse.statusCode)
        }
        return true
    }

    /// Sanitizes a WebKit-supplied `suggestedFilename` into a single safe path
    /// component without touching the filesystem.
    static func sanitizeSuggestedFilename(_ rawFilename: String, fallback: String = "file") -> String {
        sanitizeSingleFilenameComponent(rawFilename)
            ?? sanitizeSingleFilenameComponent(fallback)
            ?? "file"
    }

    private static func sanitizeSingleFilenameComponent(_ rawValue: String) -> String? {
        let strippedScalars = rawValue.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
        let normalized = String(String.UnicodeScalarView(strippedScalars))
            .replacingOccurrences(of: "\\", with: "/")
        let trimSet = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "/"))
        let trimmed = normalized.trimmingCharacters(in: trimSet)
        guard !trimmed.isEmpty else {
            return nil
        }

        let rawComponent: String
        if let slashIndex = trimmed.lastIndex(of: "/") {
            rawComponent = String(trimmed[trimmed.index(after: slashIndex)...])
        } else {
            rawComponent = trimmed
        }

        let component = rawComponent.trimmingCharacters(in: trimSet)
        if component.isEmpty || component == "/" || component == "." || component == ".." {
            return nil
        }
        return component
    }

    static func downloadsRootDirectory(
        in temporaryDirectory: URL = FileManager.default.temporaryDirectory
    ) -> URL {
        temporaryDirectory.appendingPathComponent(downloadsDirectoryName, isDirectory: true)
    }

    static func makeDownloadRunDirectory(
        in temporaryDirectory: URL = FileManager.default.temporaryDirectory,
        id: UUID = UUID()
    ) -> URL {
        downloadsRootDirectory(in: temporaryDirectory)
            .appendingPathComponent(id.uuidString, isDirectory: true)
    }

    /// Returns the enclosing `luker-downloads/<UUID>` directory if `fileURL` is
    /// a file directly inside a managed download run directory; returns `nil`
    /// for all other paths so unrelated files are never removed.
    static func managedDownloadRunDirectory(forFileURL fileURL: URL) -> URL? {
        guard fileURL.isFileURL else {
            return nil
        }
        let standardized = fileURL.standardizedFileURL
        let runDirectory = standardized.deletingLastPathComponent()
        let parentDirectory = runDirectory.deletingLastPathComponent()
        guard parentDirectory.lastPathComponent == downloadsDirectoryName,
              UUID(uuidString: runDirectory.lastPathComponent) != nil else {
            return nil
        }
        return runDirectory
    }

    static func cleanupDownloadDirectory(
        forFileURL fileURL: URL,
        fileManager: FileManager = .default
    ) {
        guard let runDirectory = managedDownloadRunDirectory(forFileURL: fileURL) else {
            return
        }
        try? fileManager.removeItem(at: runDirectory)
    }

    /// Removes leftover `luker-downloads/<UUID>` directories from previous
    /// sessions. When `olderThan` is provided, entries created or modified
    /// strictly after `olderThan` are kept intact.
    static func sweepStaleDownloadDirectories(
        in temporaryDirectory: URL = FileManager.default.temporaryDirectory,
        olderThan cutoffDate: Date? = nil,
        fileManager: FileManager = .default
    ) {
        let root = downloadsRootDirectory(in: temporaryDirectory)
        guard let entries = try? fileManager.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.creationDateKey, .contentModificationDateKey],
            options: []
        ) else {
            return
        }
        for entry in entries {
            if let cutoffDate {
                let values = try? entry.resourceValues(forKeys: [.creationDateKey, .contentModificationDateKey])
                let latestTimestamp = [values?.creationDate, values?.contentModificationDate]
                    .compactMap { $0 }
                    .max()
                if let latestTimestamp, latestTimestamp > cutoffDate {
                    continue
                }
            }
            try? fileManager.removeItem(at: entry)
        }
    }

    static func sweepStaleDownloadsOnStartup(
        in temporaryDirectory: URL = FileManager.default.temporaryDirectory
    ) {
        startupSweepLock.lock()
        let alreadyScheduled = didScheduleStartupSweep
        didScheduleStartupSweep = true
        startupSweepLock.unlock()
        guard !alreadyScheduled else { return }

        let launchCutoff = Date()
        DispatchQueue.global(qos: .utility).async {
            sweepStaleDownloadDirectories(in: temporaryDirectory, olderThan: launchCutoff)
        }
    }
}

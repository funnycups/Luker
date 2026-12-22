// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Darwin
import Foundation
import WebKit
import XCTest

final class LukerDownloadPolicyTests: XCTestCase {
    private var tempRoot: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("luker-download-policy-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let tempRoot {
            try? FileManager.default.removeItem(at: tempRoot)
        }
        tempRoot = nil
        try super.tearDownWithError()
    }

    func testSanitizeSuggestedFilenameNormalizesSlashesAndExtractsLastComponent() {
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("luker-backup-2026-12-22.zip"),
            "luker-backup-2026-12-22.zip"
        )
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("  /var/tmp/exports/session-1.jsonl  "),
            "session-1.jsonl"
        )
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("..\\..\\Users\\alice\\Downloads\\chat export (1).txt"),
            "chat export (1).txt"
        )
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("exports/角色卡_导出.png/"),
            "角色卡_导出.png"
        )
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename(".hidden-config.json"),
            ".hidden-config.json"
        )
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("folder/  card\0name.png  "),
            "cardname.png"
        )
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("exports/chat\r\n\texport.jsonl"),
            "chatexport.jsonl"
        )
    }

    func testSanitizeSuggestedFilenameFallsBackOnEmptyRootDotAndDotDot() {
        for invalid in [
            "",
            "   \t\r\n  ",
            "/",
            "///",
            "\\",
            "\\\\",
            " / \\ / ",
            ".",
            "..",
            "../..",
            "..\\..\\",
            "nested/path/.",
            "nested/path/..",
            "nested/  ..  ",
            "\0\0",
        ] {
            XCTAssertEqual(
                LukerDownloadPolicy.sanitizeSuggestedFilename(invalid, fallback: "文件"),
                "文件",
                "Expected fallback for \(invalid.debugDescription)"
            )
        }

        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("..", fallback: "   "),
            "file"
        )
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("..", fallback: "../.."),
            "file"
        )
        XCTAssertEqual(
            LukerDownloadPolicy.sanitizeSuggestedFilename("..", fallback: "/tmp/fallback\nname.json"),
            "fallbackname.json"
        )
    }

    func testAttachmentContentDispositionMatchesAttachmentTypeOnly() {
        XCTAssertTrue(LukerDownloadPolicy.isAttachmentContentDisposition("attachment"))
        XCTAssertTrue(LukerDownloadPolicy.isAttachmentContentDisposition("attachment; filename=\"backup.zip\""))
        XCTAssertTrue(LukerDownloadPolicy.isAttachmentContentDisposition("  ATTACHMENT ; filename*=UTF-8''session-1.jsonl"))

        XCTAssertFalse(LukerDownloadPolicy.isAttachmentContentDisposition(nil))
        XCTAssertFalse(LukerDownloadPolicy.isAttachmentContentDisposition(""))
        XCTAssertFalse(LukerDownloadPolicy.isAttachmentContentDisposition("inline"))
        XCTAssertFalse(LukerDownloadPolicy.isAttachmentContentDisposition("inline; filename=\"attachment.png\""))
        XCTAssertFalse(LukerDownloadPolicy.isAttachmentContentDisposition("form-data; name=\"attachment\""))
    }

    func testNavigationResponseRoutes2xxAttachmentsAndUndisplayableMimeTypesToDownload() {
        let url = URL(string: "http://127.0.0.1:8000/api/chats/export/download/abc")!

        let okAttachment = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Content-Type": "application/json; charset=utf-8",
                "content-disposition": "attachment; filename=\"session-1.jsonl\"",
            ]
        )!
        XCTAssertTrue(
            LukerDownloadPolicy.shouldDownloadNavigationResponse(
                response: okAttachment,
                canShowMIMEType: true
            )
        )

        let okInlineWithAttachmentInFilename = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Content-Type": "image/png",
                "Content-Disposition": "inline; filename=\"attachment.png\"",
            ]
        )!
        XCTAssertFalse(
            LukerDownloadPolicy.shouldDownloadNavigationResponse(
                response: okInlineWithAttachmentInFilename,
                canShowMIMEType: true
            )
        )

        let expiredTicket = HTTPURLResponse(
            url: url,
            statusCode: 410,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Content-Type": "application/json",
                "Content-Disposition": "attachment; filename=\"session-1.jsonl\"",
            ]
        )!
        XCTAssertFalse(
            LukerDownloadPolicy.shouldDownloadNavigationResponse(
                response: expiredTicket,
                canShowMIMEType: true
            )
        )

        let binaryInline = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/zip"]
        )!
        XCTAssertTrue(
            LukerDownloadPolicy.shouldDownloadNavigationResponse(
                response: binaryInline,
                canShowMIMEType: false
            )
        )
    }

    func testShouldAcceptDownloadResponseRejectsNon2xxHttpAndAllowsNonHttpResponses() {
        let url = URL(string: "http://127.0.0.1:8000/api/users/backup/download/abc")!

        for status in [200, 201, 204, 206, 299] {
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
            XCTAssertTrue(LukerDownloadPolicy.shouldAcceptDownloadResponse(response), "status=\(status)")
        }

        for status in [199, 301, 302, 400, 401, 403, 404, 410, 500, 503] {
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
            XCTAssertFalse(LukerDownloadPolicy.shouldAcceptDownloadResponse(response), "status=\(status)")
        }

        let blobResponse = URLResponse(
            url: URL(string: "blob:http://127.0.0.1:8000/1234")!,
            mimeType: "application/json",
            expectedContentLength: 12,
            textEncodingName: "utf-8"
        )
        XCTAssertTrue(LukerDownloadPolicy.shouldAcceptDownloadResponse(blobResponse))
    }

    func testManagedDirectoryCleanupAndStaleDirectorySweep() throws {
        let fm = FileManager.default

        let run1 = LukerDownloadPolicy.makeDownloadRunDirectory(in: tempRoot)
        try fm.createDirectory(at: run1, withIntermediateDirectories: true)
        let file1 = run1.appendingPathComponent("export.jsonl")
        try Data("hello".utf8).write(to: file1)

        // Cleanup removes the UUID run directory containing file1.
        LukerDownloadPolicy.cleanupDownloadDirectory(forFileURL: file1, fileManager: fm)
        XCTAssertFalse(fm.fileExists(atPath: run1.path))

        // Unmanaged files outside luker-downloads/<UUID>/ are never removed.
        let externalDir = tempRoot.appendingPathComponent("exports", isDirectory: true)
        try fm.createDirectory(at: externalDir, withIntermediateDirectories: true)
        let externalFile = externalDir.appendingPathComponent("luker-diagnostics.zip")
        try Data("diag".utf8).write(to: externalFile)
        LukerDownloadPolicy.cleanupDownloadDirectory(forFileURL: externalFile, fileManager: fm)
        XCTAssertTrue(fm.fileExists(atPath: externalFile.path))

        // Non-file URLs matching the path pattern must never resolve to a local directory.
        let remoteURL = URL(string: "https://example.com/\(LukerDownloadPolicy.downloadsDirectoryName)/\(UUID().uuidString)/export.jsonl")!
        XCTAssertNil(LukerDownloadPolicy.managedDownloadRunDirectory(forFileURL: remoteURL))

        // Startup sweep removes directories older than cutoff while keeping newer ones,
        // including directories created before cutoff whose contents were modified after cutoff.
        let staleRun = LukerDownloadPolicy.makeDownloadRunDirectory(in: tempRoot)
        try fm.createDirectory(at: staleRun, withIntermediateDirectories: true)
        let staleDate = Date(timeIntervalSinceNow: -120)
        try fm.setAttributes([.creationDate: staleDate, .modificationDate: staleDate], ofItemAtPath: staleRun.path)

        let cutoff = Date(timeIntervalSinceNow: -30)

        let modifiedAfterCutoffRun = LukerDownloadPolicy.makeDownloadRunDirectory(in: tempRoot)
        try fm.createDirectory(at: modifiedAfterCutoffRun, withIntermediateDirectories: true)
        let recentModification = Date()
        try fm.setAttributes(
            [.creationDate: staleDate, .modificationDate: recentModification],
            ofItemAtPath: modifiedAfterCutoffRun.path
        )

        let activeRun = LukerDownloadPolicy.makeDownloadRunDirectory(in: tempRoot)
        try fm.createDirectory(at: activeRun, withIntermediateDirectories: true)
        let activeDate = Date()
        try fm.setAttributes([.creationDate: activeDate, .modificationDate: activeDate], ofItemAtPath: activeRun.path)

        LukerDownloadPolicy.sweepStaleDownloadDirectories(in: tempRoot, olderThan: cutoff, fileManager: fm)
        XCTAssertFalse(fm.fileExists(atPath: staleRun.path))
        XCTAssertTrue(fm.fileExists(atPath: modifiedAfterCutoffRun.path))
        XCTAssertTrue(fm.fileExists(atPath: activeRun.path))
    }

    func testRealWebKitAttachmentDownloadAndNon2xxRejectionSingleFailureGuard() throws {
        final class LoopbackHTTPServer {
            private let listenFD: Int32
            let port: UInt16
            private let queue = DispatchQueue(label: "com.luker.tests.download-loopback")
            private var running = true

            init() throws {
                let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
                guard fd >= 0 else {
                    throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
                }
                var yes: Int32 = 1
                setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

                var addr = sockaddr_in()
                addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
                addr.sin_family = sa_family_t(AF_INET)
                addr.sin_port = 0
                addr.sin_addr.s_addr = inet_addr("127.0.0.1")

                let bindResult = withUnsafePointer(to: &addr) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                        Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
                    }
                }
                guard bindResult == 0, Darwin.listen(fd, 8) == 0 else {
                    let code = Int(errno)
                    Darwin.close(fd)
                    throw NSError(domain: NSPOSIXErrorDomain, code: code)
                }

                var boundAddr = sockaddr_in()
                var len = socklen_t(MemoryLayout<sockaddr_in>.size)
                _ = withUnsafeMutablePointer(to: &boundAddr) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                        getsockname(fd, sockPtr, &len)
                    }
                }
                self.listenFD = fd
                self.port = UInt16(bigEndian: boundAddr.sin_port)

                queue.async { [weak self] in
                    self?.acceptLoop()
                }
            }

            func stop() {
                guard running else { return }
                running = false
                Darwin.close(listenFD)
            }

            deinit {
                stop()
            }

            private func acceptLoop() {
                while running {
                    var clientAddr = sockaddr_in()
                    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
                    let clientFD = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                            Darwin.accept(listenFD, sockPtr, &len)
                        }
                    }
                    if clientFD < 0 {
                        break
                    }
                    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                        self?.handleClient(clientFD)
                    }
                }
            }

            private func handleClient(_ fd: Int32) {
                var noSigPipe: Int32 = 1
                setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
                defer {
                    _ = Darwin.shutdown(fd, SHUT_WR)
                    Darwin.close(fd)
                }

                var requestBytes = Data()
                var buffer = [UInt8](repeating: 0, count: 4096)
                while requestBytes.range(of: Data("\r\n\r\n".utf8)) == nil && requestBytes.count < 16384 {
                    let count = Darwin.read(fd, &buffer, buffer.count)
                    if count <= 0 {
                        return
                    }
                    requestBytes.append(buffer, count: count)
                }
                let request = String(decoding: requestBytes, as: UTF8.self)
                let firstLine = request.split(separator: "\r\n").first ?? ""
                let parts = firstLine.split(separator: " ")
                let path = parts.count >= 2 ? String(parts[1]) : "/"

                let response: String
                switch path {
                case "/":
                    let body = """
                    <!doctype html><html><body>
                    <a id="attachLink" href="/attachment-json">attach</a>
                    <a id="expiredDownload" href="/expired-ticket" download="backup.zip">expired</a>
                    </body></html>
                    """
                    response = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                case "/attachment-json":
                    let body = "{\"chat\":\"exported\"}\n"
                    response = "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Disposition: attachment; filename=\"..\\\\chat-export.jsonl\"\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                case "/expired-ticket":
                    let body = "{\"error\":\"Download ticket has expired.\"}"
                    response = "HTTP/1.1 410 Gone\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                default:
                    let body = "not found"
                    response = "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                }
                let responseData = Data(response.utf8)
                responseData.withUnsafeBytes { ptr in
                    if let base = ptr.baseAddress {
                        _ = Darwin.write(fd, base, ptr.count)
                    }
                }
            }
        }

        final class DownloadHarness: NSObject, WKNavigationDelegate, WKDownloadDelegate {
            let tempRoot: URL
            var destinations: [ObjectIdentifier: URL] = [:]
            let handledFailedDownloads = NSHashTable<WKDownload>.weakObjects()
            var lastRejectedDownload: WKDownload?
            var failureAlertCount = 0
            var provisionalStartCount = 0
            var committedNavigationCount = 0
            var popupDismissalCount = 0
            var finishedFiles: [URL] = []
            var onPageLoaded: (() -> Void)?
            var onProvisionalDownloadHandoff: (() -> Void)?
            var onDownloadFinished: (() -> Void)?
            var onDownloadFailed: (() -> Void)?

            init(tempRoot: URL) {
                self.tempRoot = tempRoot
            }

            func webView(
                _ webView: WKWebView,
                decidePolicyFor navigationAction: WKNavigationAction,
                preferences: WKWebpagePreferences,
                decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
            ) {
                if navigationAction.shouldPerformDownload {
                    decisionHandler(.download, preferences)
                    return
                }
                decisionHandler(.allow, preferences)
            }

            func webView(
                _ webView: WKWebView,
                decidePolicyFor navigationResponse: WKNavigationResponse,
                decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
            ) {
                if LukerDownloadPolicy.shouldDownloadNavigationResponse(
                    response: navigationResponse.response,
                    canShowMIMEType: navigationResponse.canShowMIMEType
                ) {
                    decisionHandler(.download)
                } else {
                    decisionHandler(.allow)
                }
            }

            func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
                download.delegate = self
            }

            func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
                if LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didBecomeDownload) {
                    popupDismissalCount += 1
                }
                download.delegate = self
            }

            func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
                provisionalStartCount += 1
                if LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didStartProvisional) {
                    popupDismissalCount += 1
                }
            }

            func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
                committedNavigationCount += 1
                if LukerModalTransitionPolicy.shouldDismissPopup(onMainFrameEvent: .didCommitDocument) {
                    popupDismissalCount += 1
                }
            }

            func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
                onPageLoaded?()
            }

            func webView(
                _ webView: WKWebView,
                didFailProvisionalNavigation navigation: WKNavigation!,
                withError error: Error
            ) {
                let nsError = error as NSError
                if nsError.domain == "WebKitErrorDomain", nsError.code == 102 {
                    onProvisionalDownloadHandoff?()
                }
            }

            func download(
                _ download: WKDownload,
                decideDestinationUsing response: URLResponse,
                suggestedFilename: String,
                completionHandler: @escaping (URL?) -> Void
            ) {
                if !LukerDownloadPolicy.shouldAcceptDownloadResponse(response) {
                    lastRejectedDownload = download
                    handledFailedDownloads.add(download)
                    failureAlertCount += 1
                    completionHandler(nil)
                    onDownloadFailed?()
                    return
                }
                let filename = LukerDownloadPolicy.sanitizeSuggestedFilename(suggestedFilename, fallback: "file")
                let runDir = LukerDownloadPolicy.makeDownloadRunDirectory(in: tempRoot)
                try? FileManager.default.createDirectory(at: runDir, withIntermediateDirectories: true)
                let destination = runDir.appendingPathComponent(filename, isDirectory: false)
                destinations[ObjectIdentifier(download)] = destination
                completionHandler(destination)
            }

            func downloadDidFinish(_ download: WKDownload) {
                if let url = destinations.removeValue(forKey: ObjectIdentifier(download)) {
                    finishedFiles.append(url)
                }
                onDownloadFinished?()
            }

            func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
                if let url = destinations.removeValue(forKey: ObjectIdentifier(download)) {
                    LukerDownloadPolicy.cleanupDownloadDirectory(forFileURL: url)
                }
                if handledFailedDownloads.contains(download) {
                    handledFailedDownloads.remove(download)
                    return
                }
                failureAlertCount += 1
                onDownloadFailed?()
            }
        }

        let server = try LoopbackHTTPServer()
        defer { server.stop() }
        let baseURL = URL(string: "http://127.0.0.1:\(server.port)/")!

        let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 320, height: 240))
        let harness = DownloadHarness(tempRoot: tempRoot)
        webView.navigationDelegate = harness

        let loadExp = expectation(description: "loopback page loaded")
        harness.onPageLoaded = {
            harness.onPageLoaded = nil
            loadExp.fulfill()
        }
        webView.load(URLRequest(url: baseURL))
        wait(for: [loadExp], timeout: 5.0)
        harness.provisionalStartCount = 0
        harness.committedNavigationCount = 0
        harness.popupDismissalCount = 0

        // 1. 200 Content-Disposition: attachment JSON response downloads without replacing main WebView
        // or dismissing an active popup during the provisional-to-download handoff.
        let attachExp = expectation(description: "attachment response downloaded")
        let handoffExp = expectation(description: "provisional navigation interrupted for download handoff")
        harness.onDownloadFinished = {
            harness.onDownloadFinished = nil
            attachExp.fulfill()
        }
        harness.onProvisionalDownloadHandoff = {
            harness.onProvisionalDownloadHandoff = nil
            handoffExp.fulfill()
        }
        webView.evaluateJavaScript("window.__pageMarker = 'alive'; document.getElementById('attachLink').click()") { _, _ in }
        wait(for: [attachExp, handoffExp], timeout: 5.0)

        XCTAssertEqual(webView.url, baseURL)
        XCTAssertEqual(harness.provisionalStartCount, 1)
        XCTAssertEqual(harness.committedNavigationCount, 0)
        XCTAssertEqual(harness.popupDismissalCount, 0)
        let markerExp = expectation(description: "committed page state survived download")
        webView.evaluateJavaScript("window.__pageMarker") { value, error in
            XCTAssertNil(error)
            XCTAssertEqual(value as? String, "alive")
            markerExp.fulfill()
        }
        wait(for: [markerExp], timeout: 5.0)

        XCTAssertEqual(harness.finishedFiles.count, 1)
        let savedURL = try XCTUnwrap(harness.finishedFiles.first)
        XCTAssertEqual(savedURL.lastPathComponent, "chat-export.jsonl")
        XCTAssertEqual(try String(contentsOf: savedURL, encoding: .utf8), "{\"chat\":\"exported\"}\n")
        LukerDownloadPolicy.cleanupDownloadDirectory(forFileURL: savedURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: savedURL.deletingLastPathComponent().path))

        // 2. 410 Gone <a download> response is rejected without writing a file and alerts once,
        // even if a WebKit implementation also delivers a follow-up didFailWithError callback.
        let failExp = expectation(description: "410 download rejected")
        harness.onDownloadFailed = {
            harness.onDownloadFailed = nil
            failExp.fulfill()
        }
        webView.evaluateJavaScript("document.getElementById('expiredDownload').click()") { _, _ in }
        wait(for: [failExp], timeout: 5.0)

        let drainExp = expectation(description: "main queue drained after rejection")
        DispatchQueue.main.async {
            drainExp.fulfill()
        }
        wait(for: [drainExp], timeout: 2.0)

        XCTAssertEqual(harness.failureAlertCount, 1)
        let rejectedDownload = try XCTUnwrap(harness.lastRejectedDownload)
        harness.download(rejectedDownload, didFailWithError: URLError(.cancelled), resumeData: nil)
        XCTAssertEqual(harness.failureAlertCount, 1)

        let remainingDirs = (try? FileManager.default.contentsOfDirectory(
            at: LukerDownloadPolicy.downloadsRootDirectory(in: tempRoot),
            includingPropertiesForKeys: nil
        )) ?? []
        XCTAssertTrue(remainingDirs.isEmpty)
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicReference

class LukerDiagnosticsExporterTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun startOneShotHttpServer(
        statusLine: String,
        responseBody: String,
        capturedCookie: AtomicReference<String?>,
    ): Pair<ServerSocket, Thread> {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val thread = Thread({
            runCatching {
                server.accept().use { sock ->
                    val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.ISO_8859_1))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Cookie:", ignoreCase = true)) {
                            capturedCookie.set(line.substringAfter(':').trim())
                        }
                    }
                    val bodyBytes = responseBody.toByteArray(Charsets.UTF_8)
                    val response = buildString {
                        append("HTTP/1.1 ").append(statusLine).append("\r\n")
                        append("Content-Type: application/json\r\n")
                        append("Content-Length: ").append(bodyBytes.size).append("\r\n")
                        append("Connection: close\r\n\r\n")
                    }.toByteArray(Charsets.ISO_8859_1)
                    sock.getOutputStream().use { out ->
                        out.write(response)
                        out.write(bodyBytes)
                        out.flush()
                    }
                }
            }
        }, "test-http-server").apply {
            isDaemon = true
            start()
        }
        return server to thread
    }

    @Test
    fun fetchLocalNodeMemory_forwards_cookie_and_returns_payload() {
        val capturedCookie = AtomicReference<String?>(null)
        val payload = """{"pid":123,"memoryUsage":{"rss":42000}}"""
        val (server, thread) = startOneShotHttpServer("200 OK", payload, capturedCookie)
        try {
            val url = "http://127.0.0.1:${server.localPort}/api/debug/capture/memory"
            val result = LukerDiagnosticsExporter.fetchLocalNodeMemory(
                endpointUrl = url,
                cookieProvider = { "session=abc123" },
            )
            assertNull(result.error)
            assertNotNull(result.bytes)
            assertEquals("session=abc123", capturedCookie.get())
            assertEquals(payload, String(result.bytes!!, Charsets.UTF_8))
        } finally {
            runCatching { server.close() }
            thread.join(2_000L)
        }
    }

    @Test
    fun fetchLocalNodeMemory_reports_non_2xx_status_as_error() {
        val capturedCookie = AtomicReference<String?>(null)
        val (server, thread) = startOneShotHttpServer("403 Forbidden", """{"error":"admin only"}""", capturedCookie)
        try {
            val url = "http://127.0.0.1:${server.localPort}/api/debug/capture/memory"
            val result = LukerDiagnosticsExporter.fetchLocalNodeMemory(
                endpointUrl = url,
                cookieProvider = { null },
            )
            assertNull(result.bytes)
            assertNotNull(result.error)
            assertTrue("expected HTTP 403 in error, got: ${result.error}", result.error!!.contains("403"))
        } finally {
            runCatching { server.close() }
            thread.join(2_000L)
        }
    }

    @Test
    fun deduplicateCrashReports_drops_full_report_identical_to_primary_report() {
        val dir = tempFolder.newFolder("crashes")
        val primary = File(dir, "luker-last-webview-crash-report.txt").apply {
            writeText("source=webview-render-process-gone\ndidCrash=false\n")
        }
        val duplicate = File(dir, MainActivity.FULL_REPORT_FILE_NAME).apply {
            writeText("source=webview-render-process-gone\ndidCrash=false\n")
        }

        val kept = LukerDiagnosticsExporter.deduplicateCrashReports(listOf(primary, duplicate))
        assertEquals(listOf(primary), kept)
    }

    @Test
    fun deduplicateCrashReports_keeps_full_report_when_content_differs() {
        val dir = tempFolder.newFolder("crashes-diff")
        val primary = File(dir, "luker-last-webview-crash-report.txt").apply {
            writeText("webview report")
        }
        val distinct = File(dir, MainActivity.FULL_REPORT_FILE_NAME).apply {
            writeText("different report")
        }

        val kept = LukerDiagnosticsExporter.deduplicateCrashReports(listOf(primary, distinct))
        assertEquals(listOf(primary, distinct), kept)
    }

    @Test
    fun pruneOldDiagnosticZips_keeps_three_newest_and_ignores_unrelated_files() {
        val dir = tempFolder.newFolder("diagnostics")
        File(dir, "luker-diagnostics-20260101-000001.zip").apply { writeText("1"); setLastModified(1_000L) }
        File(dir, "luker-diagnostics-20260101-000002.zip").apply { writeText("2"); setLastModified(2_000L) }
        val f3 = File(dir, "luker-diagnostics-20260101-000003.zip").apply { writeText("3"); setLastModified(3_000L) }
        val f4 = File(dir, "luker-diagnostics-20260101-000004.zip").apply { writeText("4"); setLastModified(4_000L) }
        val f5 = File(dir, "luker-diagnostics-20260101-000005.zip").apply { writeText("5"); setLastModified(5_000L) }
        val unrelated = File(dir, "other.zip").apply { writeText("keep"); setLastModified(500L) }

        LukerDiagnosticsExporter.pruneOldDiagnosticZips(dir, keepCount = 3, protectedFile = f5)

        val remaining = dir.listFiles()!!.map { it.name }.sorted()
        assertEquals(
            listOf(f3.name, f4.name, f5.name, unrelated.name).sorted(),
            remaining,
        )
    }

    @Test
    fun pruneOldDiagnosticZips_always_retains_protected_file_even_with_older_mtime() {
        val dir = tempFolder.newFolder("diagnostics-clock-skew")
        File(dir, "luker-diagnostics-20260101-000001.zip").apply { writeText("1"); setLastModified(10_000L) }
        val old2 = File(dir, "luker-diagnostics-20260101-000002.zip").apply { writeText("2"); setLastModified(20_000L) }
        val old3 = File(dir, "luker-diagnostics-20260101-000003.zip").apply { writeText("3"); setLastModified(30_000L) }
        val justCreated = File(dir, "luker-diagnostics-20260101-000004.zip").apply { writeText("4"); setLastModified(1_000L) }

        LukerDiagnosticsExporter.pruneOldDiagnosticZips(dir, keepCount = 3, protectedFile = justCreated)

        val remaining = dir.listFiles()!!.map { it.name }.sorted()
        assertEquals(
            listOf(old2.name, old3.name, justCreated.name).sorted(),
            remaining,
        )
    }
}

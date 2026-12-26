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
}

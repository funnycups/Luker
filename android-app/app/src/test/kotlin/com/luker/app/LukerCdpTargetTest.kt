// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.IOException

@RunWith(RobolectricTestRunner::class)
class LukerCdpTargetTest {

    @Test
    fun extract_path_keeps_from_devtools_onward() {
        assertEquals(
            "/devtools/page/ABC",
            LukerCdpTarget.extractPath("ws://127.0.0.1:9222/devtools/page/ABC"),
        )
    }

    @Test
    fun extract_path_is_empty_without_devtools_segment() {
        assertEquals("", LukerCdpTarget.extractPath("ws://127.0.0.1:9222/json/list"))
    }

    @Test
    fun select_target_picks_the_matching_local_origin() {
        val json = """
            [{"type":"service_worker","url":"http://127.0.0.1:8000/sw.js"},
             {"type":"page","url":"http://127.0.0.1:8000/index.html","webSocketDebuggerUrl":"ws://x/devtools/page/A"}]
        """.trimIndent()

        assertEquals(
            "ws://x/devtools/page/A",
            LukerCdpTarget.selectTarget(json, "http://127.0.0.1:8000")?.optString("webSocketDebuggerUrl"),
        )
    }

    @Test
    fun select_target_picks_custom_remote_https_and_lan_origins() {
        val remoteJson = """
            [{"type":"page","url":"https://other.example/","webSocketDebuggerUrl":"ws://x/devtools/page/OTHER"},
             {"type":"page","url":"https://example.com/index.html","webSocketDebuggerUrl":"ws://x/devtools/page/REMOTE"}]
        """.trimIndent()
        assertEquals(
            "ws://x/devtools/page/REMOTE",
            LukerCdpTarget.selectTarget(remoteJson, "https://Example.COM:443/")?.optString("webSocketDebuggerUrl"),
        )

        val lanJson = """
            [{"type":"page","url":"http://192.168.1.5:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/LAN"}]
        """.trimIndent()
        assertEquals(
            "ws://x/devtools/page/LAN",
            LukerCdpTarget.selectTarget(lanJson, "http://192.168.1.5:8000")?.optString("webSocketDebuggerUrl"),
        )
    }

    @Test
    fun select_target_rejects_mismatched_origin_port_and_prefix_spoof() {
        val json = """
            [{"type":"page","url":"https://example.com.evil.test/","webSocketDebuggerUrl":"ws://x/devtools/page/SPOOF"},
             {"type":"page","url":"https://example.com:8443/","webSocketDebuggerUrl":"ws://x/devtools/page/PORT"},
             {"type":"page","url":"http://example.com/","webSocketDebuggerUrl":"ws://x/devtools/page/SCHEME"},
             {"type":"page","url":"","webSocketDebuggerUrl":"ws://x/devtools/page/EMPTY"},
             {"type":"other","url":"https://example.com/","webSocketDebuggerUrl":"ws://x/devtools/page/OTHER"}]
        """.trimIndent()

        assertNull(LukerCdpTarget.selectTarget(json, "https://example.com"))
        assertNull(LukerCdpTarget.selectTarget(json, ""))
    }

    @Test
    fun read_http_body_returns_exactly_content_length_bytes() {
        val raw = "HTTP/1.1 200 OK\r\ncontent-length: 7\r\n\r\n[{\"a\":1}]"
        val body = LukerCdpTarget.readHttpBody(DataInputStream(ByteArrayInputStream(raw.toByteArray())))

        assertEquals("[{\"a\":1", body)
    }

    @Test(expected = IOException::class)
    fun read_http_body_rejects_a_response_without_content_length() {
        val raw = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
        LukerCdpTarget.readHttpBody(DataInputStream(ByteArrayInputStream(raw.toByteArray())))
    }

    @Test
    fun select_browser_path_extracts_devtools_browser_websocket_path() {
        val json = """{"Browser":"Chrome/144.0.0.0","webSocketDebuggerUrl":"ws://localhost/devtools/browser/abc-123"}"""
        assertEquals("/devtools/browser/abc-123", LukerCdpTarget.selectBrowserPath(json))
    }

    @Test
    fun select_browser_path_returns_empty_when_websocket_url_missing() {
        assertEquals("", LukerCdpTarget.selectBrowserPath("""{"Browser":"Chrome/144.0.0.0"}"""))
        assertEquals("", LukerCdpTarget.selectBrowserPath("{}"))
    }
}

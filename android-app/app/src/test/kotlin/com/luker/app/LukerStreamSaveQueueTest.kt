// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LukerStreamSaveQueueTest {

    @Test
    fun holds_queued_requests_while_backgrounded_and_launches_fifo_on_foreground_pump() {
        var foreground = false
        val launched = mutableListOf<String>()
        val queue = LukerStreamSaveQueue<String>(
            canLaunchPicker = { foreground },
            launchPicker = { req -> launched.add(req) },
            onLaunchFailed = { _, _ -> throw AssertionError("unexpected failure") },
        )

        queue.enqueue("trace-1.json")
        queue.enqueue("trace-2.json")
        assertTrue(launched.isEmpty())

        foreground = true
        queue.pump()
        assertEquals(listOf("trace-1.json"), launched)

        // User cancels first picker; second queued request launches immediately.
        val cancelled = queue.onPickerResult(accepted = false)
        assertEquals("trace-1.json", cancelled)
        assertEquals(listOf("trace-1.json", "trace-2.json"), launched)
    }

    @Test
    fun recovers_from_non_activity_not_found_picker_exceptions_and_advances_queue() {
        val launched = mutableListOf<String>()
        val failures = mutableListOf<Pair<String, Throwable>>()
        val queue = LukerStreamSaveQueue<String>(
            canLaunchPicker = { true },
            launchPicker = { req ->
                launched.add(req)
                if (req == "broken.json") {
                    throw SecurityException("DocumentsUI blocked by OEM policy")
                }
            },
            onLaunchFailed = { req, err -> failures.add(req to err) },
        )

        queue.enqueue("broken.json")
        queue.enqueue("next-ok.json")

        assertEquals(1, failures.size)
        assertEquals("broken.json", failures[0].first)
        assertTrue(failures[0].second is SecurityException)
        assertEquals(listOf("broken.json", "next-ok.json"), launched)

        // Accepting the second picker holds the queue until transfer finishes.
        val accepted = queue.onPickerResult(accepted = true)
        assertEquals("next-ok.json", accepted)
        queue.enqueue("after-transfer.json")
        assertEquals(listOf("broken.json", "next-ok.json"), launched)

        queue.onTransferFinished()
        assertEquals(listOf("broken.json", "next-ok.json", "after-transfer.json"), launched)
    }

    @Test
    fun resolve_capture_origin_prefers_live_http_webview_url_and_falls_back_to_configured_endpoint() {
        assertEquals(
            "https://luker.example.com:8443",
            resolveCaptureOrigin(
                currentWebViewUrl = "https://Luker.Example.com:8443/chat?foo=1",
                configuredBaseUrl = "http://luker.example.com:8080",
            ),
        )
        assertEquals(
            "http://127.0.0.1:8000",
            resolveCaptureOrigin(
                currentWebViewUrl = "about:blank",
                configuredBaseUrl = "http://127.0.0.1:8000/",
            ),
        )
        assertEquals(
            "http://192.168.1.10:8000",
            resolveCaptureOrigin(
                currentWebViewUrl = null,
                configuredBaseUrl = "http://192.168.1.10:8000",
            ),
        )
        assertNull(
            resolveCaptureOrigin(
                currentWebViewUrl = "file:///android_asset/index.html",
                configuredBaseUrl = null,
            ).takeIf { it.isNotEmpty() },
        )
    }
}

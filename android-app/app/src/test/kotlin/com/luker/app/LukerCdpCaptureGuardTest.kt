// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LukerCdpCaptureGuardTest {

    @After
    fun tearDown() {
        LukerCdpCapture.endHeapCapture()
        LukerCdpCapture.cancelPendingTraceStart()
        LukerCdpCapture.setOnTraceStateChanged(null)
        LukerCdpCollector.updateAllowedOrigin("")
        LukerDebugTrail.resetForTest()
    }

    @Test
    fun only_one_heap_capture_runs_at_a_time() {
        assertTrue(LukerCdpCapture.tryBeginHeapCapture())
        assertFalse(LukerCdpCapture.tryBeginHeapCapture())

        LukerCdpCapture.endHeapCapture()

        assertTrue(LukerCdpCapture.tryBeginHeapCapture())
    }

    @Test
    fun no_trace_is_reported_before_one_starts() {
        assertFalse(LukerCdpCapture.isTraceRecording())
    }

    @Test
    fun only_one_trace_start_can_be_claimed_at_a_time() {
        assertTrue(LukerCdpCapture.tryBeginTraceStart())
        assertTrue(LukerCdpCapture.isTraceRecording())
        assertFalse(LukerCdpCapture.tryBeginTraceStart())

        assertNull(LukerCdpCapture.stopTrace())
        assertFalse(LukerCdpCapture.isTraceRecording())

        assertTrue(LukerCdpCapture.tryBeginTraceStart())
        assertTrue(LukerCdpCapture.isTraceRecording())
    }

    @Test
    fun collector_update_allowed_origin_normalizes_and_clears_failed_pids() {
        LukerCdpCollector.updateAllowedOrigin("https://Example.COM:443/chat?x=1")
        assertEquals("https://example.com", LukerCdpCollector.currentAllowedOrigin())

        LukerCdpCollector.markFailedPid(4242)
        assertEquals(1, LukerCdpCollector.failedCountForTest(4242))

        // Same canonical origin is a no-op and preserves failedPids.
        LukerCdpCollector.updateAllowedOrigin("https://example.com/other")
        assertEquals(1, LukerCdpCollector.failedCountForTest(4242))

        LukerCdpCollector.updateAllowedOrigin("http://192.168.1.5:8000/")
        assertEquals("http://192.168.1.5:8000", LukerCdpCollector.currentAllowedOrigin())
        assertEquals(0, LukerCdpCollector.failedCountForTest(4242))
    }
}

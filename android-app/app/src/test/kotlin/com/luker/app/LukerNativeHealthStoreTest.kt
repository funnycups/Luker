// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class LukerNativeHealthStoreTest {

    @Test
    fun firstForegroundExitAutoReloadsAndConsumesOnce_secondWithin60sTripsCircuitBreaker() {
        val store = LukerNativeHealthStore()
        val series = JSONArray().put(
            JSONObject()
                .put("timestamp", 9_000L)
                .put("JSHeapUsedSize", 10_000L)
                .put("JSHeapTotalSize", 20_000L)
                .put("Nodes", 500)
                .put("Documents", 1)
                .put("JSEventListeners", 80),
        )

        val first = store.recordRendererExit(
            didCrash = false,
            foreground = true,
            rendererPriorityAtExit = 2,
            memorySummary = "pss=400MB",
            cdpSeriesJson = series,
            nowMs = 10_000L,
        )
        assertEquals(LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD, first)

        val rawPayload = store.consumePendingRendererExitJson()
        assertNotNull(rawPayload)
        val payload = JSONObject(rawPayload!!)
        assertEquals("android", payload.getString("platform"))
        assertEquals("renderer_recovered", payload.getString("kind"))
        assertEquals("warning", payload.getString("severity"))
        assertEquals("render_process_gone", payload.getString("reason"))
        assertEquals(10_000L, payload.getLong("timestamp"))
        assertTrue(payload.getBoolean("shouldPrompt"))
        assertFalse(payload.getBoolean("crashLoopDetected"))
        val previousCrash = payload.getJSONObject("previousCrash")
        assertFalse(previousCrash.getBoolean("didCrash"))
        assertEquals(2, previousCrash.getInt("rendererPriorityAtExit"))
        assertTrue(previousCrash.getBoolean("foreground"))
        assertEquals("pss=400MB", previousCrash.getString("memorySummary"))
        assertEquals(1, previousCrash.getJSONArray("cdpMetricsSeries").length())

        assertNull(store.consumePendingRendererExitJson())

        val second = store.recordRendererExit(
            didCrash = false,
            foreground = true,
            rendererPriorityAtExit = 2,
            memorySummary = "pss=420MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 30_000L,
        )
        assertEquals(LukerNativeHealthStore.RecoveryDecision.FALLBACK_NATIVE_DIALOG, second)
        val secondPayload = JSONObject(store.consumePendingRendererExitJson()!!)
        assertEquals("critical", secondPayload.getString("severity"))
        assertTrue(secondPayload.getBoolean("crashLoopDetected"))

        // Exits more than 60 s after previous exits reset the circuit breaker.
        val afterWindow = store.recordRendererExit(
            didCrash = true,
            foreground = true,
            rendererPriorityAtExit = 2,
            memorySummary = "pss=300MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 100_000L,
        )
        assertEquals(LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD, afterWindow)
        val thirdPayload = JSONObject(store.consumePendingRendererExitJson()!!)
        assertEquals("critical", thirdPayload.getString("severity"))
        assertFalse(thirdPayload.getBoolean("crashLoopDetected"))
    }

    @Test
    fun backgroundReclamationMarksShouldPromptFalseAndDoesNotTripForegroundCircuitBreaker() {
        val store = LukerNativeHealthStore()

        val d1 = store.recordRendererExit(
            didCrash = false,
            foreground = false,
            rendererPriorityAtExit = 0,
            memorySummary = "pss=120MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 10_000L,
        )
        val d2 = store.recordRendererExit(
            didCrash = false,
            foreground = false,
            rendererPriorityAtExit = 0,
            memorySummary = "pss=120MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 20_000L,
        )
        assertEquals(LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD, d1)
        assertEquals(LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD, d2)

        val payload = JSONObject(store.consumePendingRendererExitJson()!!)
        assertFalse(payload.getBoolean("shouldPrompt"))
        assertFalse(payload.getBoolean("crashLoopDetected"))

        val fgAfterBg = store.recordRendererExit(
            didCrash = false,
            foreground = true,
            rendererPriorityAtExit = 2,
            memorySummary = "pss=200MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 25_000L,
        )
        assertEquals(LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD, fgAfterBg)
    }

    @Test
    fun backgroundCrashMarksShouldPromptTrueAndDoesNotTripForegroundCircuitBreaker() {
        val store = LukerNativeHealthStore()

        val bgCrash1 = store.recordRendererExit(
            didCrash = true,
            foreground = false,
            rendererPriorityAtExit = 0,
            memorySummary = "pss=180MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 10_000L,
        )
        val bgCrash2 = store.recordRendererExit(
            didCrash = true,
            foreground = false,
            rendererPriorityAtExit = 0,
            memorySummary = "pss=190MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 20_000L,
        )
        assertEquals(LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD, bgCrash1)
        assertEquals(LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD, bgCrash2)

        val payload = JSONObject(store.consumePendingRendererExitJson()!!)
        assertTrue(payload.getBoolean("shouldPrompt"))
        assertEquals("critical", payload.getString("severity"))
        assertFalse(payload.getBoolean("crashLoopDetected"))
        assertTrue(payload.getJSONObject("previousCrash").getBoolean("didCrash"))
        assertFalse(payload.getJSONObject("previousCrash").getBoolean("foreground"))

        val fgAfterBgCrash = store.recordRendererExit(
            didCrash = false,
            foreground = true,
            rendererPriorityAtExit = 2,
            memorySummary = "pss=210MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 25_000L,
        )
        assertEquals(LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD, fgAfterBgCrash)
    }

    @Test
    fun buildHealthSnapshotRetainsLastExitAndPressureEvents() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val store = LukerNativeHealthStore()
        val processMem = JSONObject().put(
            "pssKb",
            JSONObject().put("total", 1024).put("dalvik", 256).put("native", 512).put("other", 256),
        )
        val sysMem = JSONObject()
            .put("avail", 2_000_000_000L)
            .put("total", 6_000_000_000L)
            .put("threshold", 512_000_000L)
            .put("lowMemory", false)

        val event = store.recordMemoryPressure(
            reason = "TRIM_MEMORY_RUNNING_CRITICAL",
            severity = "critical",
            processMemory = processMem,
            systemMemory = sysMem,
            shouldPrompt = true,
            nowMs = 50_000L,
        )
        assertEquals("memory_pressure", event.getString("kind"))
        assertEquals("critical", event.getString("severity"))
        assertEquals("TRIM_MEMORY_RUNNING_CRITICAL", event.getString("reason"))
        assertTrue(event.getBoolean("shouldPrompt"))
        assertTrue(event.isNull("previousCrash"))

        store.recordRendererExit(
            didCrash = false,
            foreground = true,
            rendererPriorityAtExit = 2,
            memorySummary = "pss=320MB",
            cdpSeriesJson = JSONArray(),
            nowMs = 55_000L,
        )
        assertNotNull(store.consumePendingRendererExitJson())

        val latestMetrics = JSONObject()
            .put("timestamp", 60_000L)
            .put("JSHeapUsedSize", 42_000L)
            .put("JSHeapTotalSize", 84_000L)
            .put("Nodes", 900)
            .put("Documents", 2)
            .put("JSEventListeners", 120)
        val series = JSONArray().put(latestMetrics)

        val snapshot = JSONObject(store.buildHealthSnapshotJson(context, latestMetrics, series))
        assertEquals("android", snapshot.getString("platform"))
        val current = snapshot.getJSONObject("current")
        assertTrue(current.has("pssKb"))
        assertTrue(current.has("systemMemoryBytes"))
        assertEquals(900, current.getJSONObject("cdpMetrics").getInt("Nodes"))
        assertEquals(1, snapshot.getJSONArray("recentPressureEvents").length())
        assertEquals(
            "TRIM_MEMORY_RUNNING_CRITICAL",
            snapshot.getJSONArray("recentPressureEvents").getJSONObject(0).getString("reason"),
        )
        assertEquals(
            "render_process_gone",
            snapshot.getJSONObject("pendingOrLastRendererExit").getString("reason"),
        )
        assertEquals(1, snapshot.getJSONArray("cdpMetricsSeries").length())
    }
}

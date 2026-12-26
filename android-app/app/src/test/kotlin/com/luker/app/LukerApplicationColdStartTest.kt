// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.content.ComponentCallbacks2
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File

/**
 * Robolectric builds the manifest's application before `@Before` runs, so the
 * instance under test is already attached; each case resets the trail,
 * collector, and native health store and invokes `onCreate()` again to replay
 * the cold-start path against the pref value the case just set.
 */
@RunWith(RobolectricTestRunner::class)
class LukerApplicationColdStartTest {

    private val app = ApplicationProvider.getApplicationContext<LukerApplication>()
    private val context: Context get() = app

    @Before
    fun setUp() {
        LukerCdpCollector.resetForTest()
        LukerNativeHealthStore.shared.resetForTest()
        LukerDebugTrail.resetForTest()
        LukerAndroidDebugConfig.setEnabled(context, false)
    }

    @After
    fun tearDown() {
        LukerAndroidDebugConfig.setEnabled(context, false)
        LukerCdpCollector.resetForTest()
        LukerNativeHealthStore.shared.resetForTest()
        LukerDebugTrail.resetForTest()
    }

    @Test
    fun cold_start_arms_debug_switch_and_starts_metrics_only_collector() {
        app.onCreate()

        val trail = LukerDebugTrail.dumpAll()
        assertTrue(trail, trail.contains("state=arm debug-enabled=true"))
        assertTrue(trail, trail.contains("cdp-collector state=start mode=METRICS_ONLY"))
        assertFalse(trail, trail.contains("mode=FULL_RECORDING"))
        assertEquals(LukerCdpCollector.Mode.METRICS_ONLY, LukerCdpCollector.currentMode())
    }

    @Test
    fun cold_start_with_the_pref_on_starts_full_recording_collector() {
        LukerAndroidDebugConfig.setEnabled(context, true)

        app.onCreate()

        val trail = LukerDebugTrail.dumpAll()
        assertTrue(trail, trail.contains("cdp-collector state=start mode=FULL_RECORDING"))
        assertEquals(LukerCdpCollector.Mode.FULL_RECORDING, LukerCdpCollector.currentMode())
    }

    @Test
    fun cold_start_persists_arm_marker_to_debug_trail_file() {
        File(context.filesDir, "debug-trail.log").delete()

        app.onCreate()

        val persisted = LukerDebugTrail.readPersisted()
        assertTrue(
            "expected state=arm in persisted debug-trail.log, got:\n$persisted",
            persisted.contains("cdp-collector state=arm debug-enabled=true"),
        )
    }

    @Test
    fun trim_memory_and_low_memory_record_pressure_markers_and_notify_listener() {
        val events = mutableListOf<JSONObject>()
        val listener: (JSONObject) -> Unit = { events.add(it) }
        app.onCreate()
        app.setMemoryPressureListener(listener)
        try {
            app.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            app.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
            app.onLowMemory()
        } finally {
            app.clearMemoryPressureListener(listener)
        }

        val trail = LukerDebugTrail.dumpAll()
        assertTrue(
            "expected trimMemory marker in trail, got:\n$trail",
            trail.contains("trimMemory level=RUNNING_CRITICAL(15)"),
        )
        assertTrue(
            "expected lowMemory marker in trail, got:\n$trail",
            trail.contains("native lowMemory "),
        )
        assertEquals(
            listOf("TRIM_MEMORY_RUNNING_CRITICAL", "TRIM_MEMORY_COMPLETE", "ON_LOW_MEMORY"),
            events.map { it.getString("reason") },
        )
        assertTrue(events.all { it.getString("kind") == "memory_pressure" && it.getString("severity") == "critical" && it.getBoolean("shouldPrompt") })
        val snapshot = JSONObject(LukerNativeHealthStore.shared.buildHealthSnapshotJson(context))
        assertEquals(3, snapshot.getJSONArray("recentPressureEvents").length())
    }

    @Test
    fun capture_webview_crash_records_foreground_and_memory_snapshot() {
        val captured = LukerCrashCapture.captureWebViewCrash(
            context = context,
            webViewUrl = "http://127.0.0.1:8000/",
            didCrash = false,
            rendererPriorityAtExit = 2,
            foregroundAtExit = true,
            memorySnapshotAtExit = "pssKb=total:123, dalvik:10, native:20, other:93",
        )

        assertTrue(captured.report.contains("foreground=true"))
        assertTrue(captured.report.contains("--- process memory at exit ---"))
        assertTrue(captured.report.contains("pssKb=total:123, dalvik:10, native:20, other:93"))
    }

    @Test
    fun summary_reports_latest_cdp_trace_metadata() {
        val cdpDir = File(context.filesDir, LukerCdpCollector.CDP_DIR_NAME).apply { mkdirs() }
        val trace = File(cdpDir, "luker-trace-20261223-001221-016-1.json").apply {
            writeText("""{"traceEvents":[]}""")
        }
        try {
            val summary = LukerDiagnosticsExporter.buildSummary(context)
            assertTrue(
                "expected cdpLatestTrace metadata in summary, got:\n$summary",
                summary.contains("cdpLatestTrace=${trace.name} (bytes=${trace.length()}, modifiedAt="),
            )
        } finally {
            trace.delete()
        }
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(RobolectricTestRunner::class)
class LukerCdpCollectorModeTest {

    @Before
    fun setUp() {
        LukerCdpCollector.resetForTest()
        LukerDebugTrail.resetForTest()
    }

    @After
    fun tearDown() {
        LukerCdpCollector.resetForTest()
        LukerDebugTrail.resetForTest()
    }

    @Test
    fun metricsOnlyModeParsesPerformanceMetricsIntoRingAndSkipsConsoleDomains() {
        val commands = LukerCdpClient.buildModeTransitionCommands(
            from = null,
            to = LukerCdpCollector.Mode.METRICS_ONLY,
        )
        assertEquals(listOf("Performance.enable"), commands)

        val fullInit = LukerCdpClient.buildModeTransitionCommands(
            from = null,
            to = LukerCdpCollector.Mode.FULL_RECORDING,
        )
        assertEquals(
            listOf("Performance.enable", "Log.enable", "Runtime.enable", "Inspector.enable"),
            fullInit,
        )

        val upgrade = LukerCdpClient.buildModeTransitionCommands(
            from = LukerCdpCollector.Mode.METRICS_ONLY,
            to = LukerCdpCollector.Mode.FULL_RECORDING,
        )
        assertEquals(listOf("Log.enable", "Runtime.enable", "Inspector.enable"), upgrade)

        val downgrade = LukerCdpClient.buildModeTransitionCommands(
            from = LukerCdpCollector.Mode.FULL_RECORDING,
            to = LukerCdpCollector.Mode.METRICS_ONLY,
        )
        assertEquals(listOf("Log.disable", "Runtime.disable", "Inspector.disable"), downgrade)

        assertEquals(
            emptyList<String>(),
            LukerCdpClient.buildModeTransitionCommands(
                from = LukerCdpCollector.Mode.METRICS_ONLY,
                to = LukerCdpCollector.Mode.METRICS_ONLY,
            ),
        )
    }

    @Test
    fun parsePerformanceMetricsExtractsTrackedFieldsAndBoundsRingTo60Samples() {
        val consoleMsg = """{"method":"Runtime.consoleAPICalled","params":{"type":"log","args":[{"type":"string","value":"metrics"}]}}"""
        assertNull(LukerCdpClient.parsePerformanceMetrics(consoleMsg, 1_000L))

        val sampleMsg = """
            {
              "id": 100,
              "result": {
                "metrics": [
                  {"name": "Timestamp", "value": 123.45},
                  {"name": "JSHeapUsedSize", "value": 5242880},
                  {"name": "JSHeapTotalSize", "value": 10485760},
                  {"name": "Nodes", "value": 1200},
                  {"name": "Documents", "value": 2},
                  {"name": "JSEventListeners", "value": 340},
                  {"name": "LayoutCount", "value": 9}
                ]
              }
            }
        """.trimIndent()
        val parsed = LukerCdpClient.parsePerformanceMetrics(sampleMsg, 2_000L)
        assertNotNull(parsed)
        assertEquals(2_000L, parsed!!.getLong("timestamp"))
        assertEquals(5242880L, parsed.getLong("JSHeapUsedSize"))
        assertEquals(10485760L, parsed.getLong("JSHeapTotalSize"))
        assertEquals(1200L, parsed.getLong("Nodes"))
        assertEquals(2L, parsed.getLong("Documents"))
        assertEquals(340L, parsed.getLong("JSEventListeners"))
        assertEquals(6, parsed.length())

        for (i in 1..65) {
            LukerCdpCollector.recordMetricsSample(
                JSONObject()
                    .put("timestamp", i.toLong() * 5_000L)
                    .put("JSHeapUsedSize", i.toLong())
                    .put("JSHeapTotalSize", i.toLong() * 2L)
                    .put("Nodes", i)
                    .put("Documents", 1)
                    .put("JSEventListeners", i),
            )
        }
        val series = LukerCdpCollector.recentMetricsSeriesJson()
        assertEquals(60, series.length())
        assertEquals(6L, series.getJSONObject(0).getLong("JSHeapUsedSize"))
        assertEquals(65L, series.getJSONObject(59).getLong("JSHeapUsedSize"))
        assertEquals(65L, LukerCdpCollector.latestMetricsJson()!!.getLong("JSHeapUsedSize"))
    }

    @Test
    fun parsePerformanceMetricsLogsAndReturnsNullOnMalformedJson() {
        val malformed = """{"result":{"metrics":[not-json"""
        assertNull(LukerCdpClient.parsePerformanceMetrics(malformed, 3_000L))
        assertTrue(
            "expected debug trail to record parse-error",
            LukerDebugTrail.dumpAll().contains("cdp-metrics state=parse-error"),
        )
    }

    @Test
    fun metricsPollerParksInBackgroundWithoutSendingAndWakesOnForegroundOrStop() {
        val out = ByteArrayOutputStream()
        val ws = LukerWebSocketClient(ByteArrayInputStream(ByteArray(0)), out)
        val client = LukerCdpClient(pid = 999, collector = LukerCdpCollector)
        val pollerStopped = AtomicBoolean(false)
        LukerCdpCollector.setForeground(false)

        val poller = Thread {
            client.runMetricsPoller(ws, pollerStopped)
        }.apply {
            isDaemon = true
            start()
        }

        try {
            val enteredWait = waitUntil(timeoutMs = 1_000L) { poller.state == Thread.State.WAITING }
            assertTrue("expected poller to park in WAITING while backgrounded, got ${poller.state}", enteredWait)
            assertEquals(0, out.size())

            LukerCdpCollector.setForeground(true)
            client.notifyForegroundChanged()
            val sent = waitUntil(timeoutMs = 1_000L) { out.size() > 0 }
            assertTrue("expected poller to send Performance.getMetrics after foreground resume", sent)

            LukerCdpCollector.setForeground(false)
            client.notifyForegroundChanged()
            val parkedAgain = waitUntil(timeoutMs = 1_000L) { poller.state == Thread.State.WAITING }
            assertTrue("expected poller to re-park in WAITING after backgrounding", parkedAgain)

            pollerStopped.set(true)
            client.requestStop()
            poller.join(1_000L)
            assertTrue("expected poller thread to terminate cleanly on requestStop", !poller.isAlive)
        } finally {
            pollerStopped.set(true)
            client.requestStop()
            poller.interrupt()
            poller.join(1_000L)
        }
    }

    @Test
    fun setModeHotSwitchesLazilyStartsAndStopsWriterWhilePreservingMetricsRing() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val cdpDir = File(context.filesDir, LukerCdpCollector.CDP_DIR_NAME)
        cdpDir.deleteRecursively()

        try {
            assertFalse(LukerCdpCollector.setMode(LukerCdpCollector.Mode.FULL_RECORDING))

            LukerCdpCollector.markArmedBeforeWebView()
            LukerCdpCollector.start(context, LukerCdpCollector.Mode.METRICS_ONLY)
            assertFalse("METRICS_ONLY must not create disk ring dir", cdpDir.exists())

            LukerCdpCollector.recordMetricsSample(
                JSONObject()
                    .put("timestamp", 1_000L)
                    .put("JSHeapUsedSize", 123L)
                    .put("JSHeapTotalSize", 456L)
                    .put("Nodes", 10)
                    .put("Documents", 1)
                    .put("JSEventListeners", 2),
            )

            assertTrue(LukerCdpCollector.setMode(LukerCdpCollector.Mode.FULL_RECORDING))
            assertEquals(LukerCdpCollector.Mode.FULL_RECORDING, LukerCdpCollector.currentMode())
            assertTrue(
                "expected writer to create disk ring dir on upgrade",
                waitUntil(timeoutMs = 1_000L) { cdpDir.isDirectory },
            )

            LukerCdpCollector.enqueueEvent(
                LukerCdpWriter.Entry(pid = 1, recvMs = 2_000L, payload = """{"method":"Log.entryAdded"}"""),
            )
            assertTrue(LukerCdpCollector.setMode(LukerCdpCollector.Mode.METRICS_ONLY))
            assertEquals(LukerCdpCollector.Mode.METRICS_ONLY, LukerCdpCollector.currentMode())
            assertEquals(1, LukerCdpCollector.recentMetricsSeriesJson().length())

            val ringFile = File(cdpDir, LukerCdpWriter.CURRENT_NAME)
            assertTrue(
                "expected queued event to flush to ring file on downgrade",
                waitUntil(timeoutMs = 2_000L) {
                    ringFile.isFile && ringFile.readText(Charsets.UTF_8).contains("Log.entryAdded")
                },
            )
        } finally {
            cdpDir.deleteRecursively()
        }
    }

    private fun waitUntil(timeoutMs: Long, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(10L)
        }
        return condition()
    }
}

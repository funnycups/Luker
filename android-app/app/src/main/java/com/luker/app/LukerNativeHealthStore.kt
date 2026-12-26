// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.app.ActivityManager
import android.content.Context
import android.os.Debug
import androidx.annotation.VisibleForTesting
import org.json.JSONArray
import org.json.JSONObject

/**
 * Tracks native memory-pressure events, renderer-exit history, and a 60 s
 * foreground crash-loop circuit breaker for the Android performance watchdog
 * bridge (`window.LukerAndroid.{getNativeHealthSnapshot, consumePendingRendererExit}`).
 */
class LukerNativeHealthStore {

    enum class RecoveryDecision {
        AUTO_RELOAD,
        FALLBACK_NATIVE_DIALOG,
    }

    private val lock = Any()
    private val recentPressureEvents = ArrayDeque<JSONObject>()
    private val recentForegroundExitTimesMs = ArrayDeque<Long>()
    private var pendingRendererExit: JSONObject? = null
    private var lastRendererExit: JSONObject? = null

    fun recordMemoryPressure(
        reason: String,
        severity: String,
        processMemory: JSONObject? = null,
        systemMemory: JSONObject? = null,
        shouldPrompt: Boolean = severity == SEVERITY_CRITICAL,
        nowMs: Long = System.currentTimeMillis(),
    ): JSONObject {
        val payload = JSONObject()
            .put("platform", PLATFORM_ANDROID)
            .put("kind", KIND_MEMORY_PRESSURE)
            .put("severity", severity)
            .put("reason", reason)
            .put("timestamp", nowMs)
            .put("shouldPrompt", shouldPrompt)
            .put("processMemory", cloneOrNull(processMemory))
            .put("systemMemory", cloneOrNull(systemMemory))
            .put("previousCrash", JSONObject.NULL)

        synchronized(lock) {
            if (recentPressureEvents.size >= PRESSURE_EVENT_RING_CAPACITY) {
                recentPressureEvents.removeFirst()
            }
            recentPressureEvents.addLast(cloneObject(payload))
        }
        return cloneObject(payload)
    }

    fun recordRendererExit(
        didCrash: Boolean,
        foreground: Boolean,
        rendererPriorityAtExit: Int?,
        memorySummary: String,
        cdpSeriesJson: JSONArray,
        nowMs: Long = System.currentTimeMillis(),
        processMemory: JSONObject? = null,
        systemMemory: JSONObject? = null,
    ): RecoveryDecision {
        val decision = synchronized(lock) {
            val resolvedDecision = if (!foreground) {
                RecoveryDecision.AUTO_RELOAD
            } else {
                pruneExpiredForegroundExitsLocked(nowMs)
                recentForegroundExitTimesMs.addLast(nowMs)
                if (recentForegroundExitTimesMs.size >= FOREGROUND_CRASH_LOOP_THRESHOLD) {
                    RecoveryDecision.FALLBACK_NATIVE_DIALOG
                } else {
                    RecoveryDecision.AUTO_RELOAD
                }
            }
            val crashLoopDetected = resolvedDecision == RecoveryDecision.FALLBACK_NATIVE_DIALOG
            val severity = if (didCrash || crashLoopDetected) SEVERITY_CRITICAL else SEVERITY_WARNING
            val previousCrash = JSONObject()
                .put("didCrash", didCrash)
                .put("rendererPriorityAtExit", rendererPriorityAtExit ?: JSONObject.NULL)
                .put("foreground", foreground)
                .put("memorySummary", memorySummary)
                .put("cdpMetricsSeries", cloneArray(cdpSeriesJson))

            val payload = JSONObject()
                .put("platform", PLATFORM_ANDROID)
                .put("kind", KIND_RENDERER_RECOVERED)
                .put("severity", severity)
                .put("reason", REASON_RENDER_PROCESS_GONE)
                .put("timestamp", nowMs)
                .put("shouldPrompt", foreground || didCrash)
                .put("crashLoopDetected", crashLoopDetected)
                .put("processMemory", cloneOrNull(processMemory))
                .put("systemMemory", cloneOrNull(systemMemory))
                .put("previousCrash", previousCrash)

            pendingRendererExit = payload
            lastRendererExit = payload
            resolvedDecision
        }
        return decision
    }

    fun consumePendingRendererExitJson(): String? = synchronized(lock) {
        val pending = pendingRendererExit ?: return@synchronized null
        pendingRendererExit = null
        pending.toString()
    }

    fun buildHealthSnapshotJson(
        context: Context,
        cdpMetrics: JSONObject? = LukerCdpCollector.latestMetricsJson(),
        cdpMetricsSeries: JSONArray = LukerCdpCollector.recentMetricsSeriesJson(),
    ): String {
        val current = JSONObject()
            .put("pssKb", cloneOrNull(collectPssKbJson()))
            .put("systemMemoryBytes", cloneOrNull(collectSystemMemoryJson(context)))
            .put("cdpMetrics", cloneOrNull(cdpMetrics))

        val pressureCopy = JSONArray()
        val lastExitCopy: Any
        synchronized(lock) {
            for (event in recentPressureEvents) {
                pressureCopy.put(cloneObject(event))
            }
            lastExitCopy = (pendingRendererExit ?: lastRendererExit)?.let { cloneObject(it) } ?: JSONObject.NULL
        }

        return JSONObject()
            .put("platform", PLATFORM_ANDROID)
            .put("current", current)
            .put("recentPressureEvents", pressureCopy)
            .put("pendingOrLastRendererExit", lastExitCopy)
            .put("cdpMetricsSeries", cloneArray(cdpMetricsSeries))
            .toString()
    }

    private fun pruneExpiredForegroundExitsLocked(nowMs: Long) {
        while (recentForegroundExitTimesMs.isNotEmpty()) {
            val oldest = recentForegroundExitTimesMs.first()
            if (nowMs - oldest > CRASH_LOOP_WINDOW_MS) {
                recentForegroundExitTimesMs.removeFirst()
            } else {
                break
            }
        }
    }

    @VisibleForTesting
    internal fun resetForTest() {
        synchronized(lock) {
            recentPressureEvents.clear()
            recentForegroundExitTimesMs.clear()
            pendingRendererExit = null
            lastRendererExit = null
        }
    }

    companion object {
        private const val PLATFORM_ANDROID = "android"
        private const val KIND_MEMORY_PRESSURE = "memory_pressure"
        private const val KIND_RENDERER_RECOVERED = "renderer_recovered"
        private const val REASON_RENDER_PROCESS_GONE = "render_process_gone"
        private const val SEVERITY_WARNING = "warning"
        private const val SEVERITY_CRITICAL = "critical"

        // Sliding window defining when repeated foreground exits trip the circuit breaker.
        internal const val CRASH_LOOP_WINDOW_MS = 60_000L
        internal const val FOREGROUND_CRASH_LOOP_THRESHOLD = 2

        // downstream-limit(hardware): bounds in-process memory-pressure ring so repeated
        // OS trim callbacks do not accumulate unbounded JSON payloads inside the host process.
        internal const val PRESSURE_EVENT_RING_CAPACITY = 32

        val shared: LukerNativeHealthStore = LukerNativeHealthStore()

        internal fun collectPssKbJson(): JSONObject? = runCatching {
            val memInfo = Debug.MemoryInfo()
            Debug.getMemoryInfo(memInfo)
            JSONObject()
                .put("total", memInfo.totalPss)
                .put("dalvik", memInfo.dalvikPss)
                .put("native", memInfo.nativePss)
                .put("other", memInfo.otherPss)
        }.onFailure { t ->
            LukerDebugTrail.append(
                "native",
                "native-health pss-collect-fail err=${t.message ?: t.javaClass.simpleName}",
            )
        }.getOrNull()

        internal fun collectProcessMemoryJson(): JSONObject? = runCatching {
            val pssKb = collectPssKbJson()
            val rt = Runtime.getRuntime()
            val jvmHeapBytes = JSONObject()
                .put("used", rt.totalMemory() - rt.freeMemory())
                .put("total", rt.totalMemory())
                .put("max", rt.maxMemory())
            JSONObject()
                .put("pssKb", pssKb ?: JSONObject.NULL)
                .put("jvmHeapBytes", jvmHeapBytes)
        }.onFailure { t ->
            LukerDebugTrail.append(
                "native",
                "native-health process-mem-collect-fail err=${t.message ?: t.javaClass.simpleName}",
            )
        }.getOrNull()

        internal fun collectSystemMemoryJson(context: Context): JSONObject? = runCatching {
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                ?: return@runCatching null
            val sysMem = ActivityManager.MemoryInfo()
            am.getMemoryInfo(sysMem)
            JSONObject()
                .put("avail", sysMem.availMem)
                .put("total", sysMem.totalMem)
                .put("threshold", sysMem.threshold)
                .put("lowMemory", sysMem.lowMemory)
        }.onFailure { t ->
            LukerDebugTrail.append(
                "native",
                "native-health system-mem-collect-fail err=${t.message ?: t.javaClass.simpleName}",
            )
        }.getOrNull()

        private fun cloneObject(obj: JSONObject): JSONObject = JSONObject(obj.toString())

        private fun cloneArray(arr: JSONArray): JSONArray = JSONArray(arr.toString())

        private fun cloneOrNull(obj: JSONObject?): Any =
            if (obj != null) cloneObject(obj) else JSONObject.NULL
    }
}

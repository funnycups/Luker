// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.net.LocalSocket
import android.net.LocalSocketAddress
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * One per detected renderer pid. Talks HTTP GET /json/list over
 * @webview_devtools_remote_<pid>, filters for a target whose URL matches
 * the collector's allowed origin, opens a WebSocket to its
 * webSocketDebuggerUrl, subscribes to Performance (and Log/Runtime/Inspector
 * when in FULL_RECORDING), parses Performance.getMetrics into the collector's
 * in-memory trend ring, and forwards incoming CDP payloads to the disk writer
 * only while FULL_RECORDING is active.
 *
 * On any IOException the thread exits and the collector removes itself
 * from the clients map; DiscoveryThread will not re-spawn if the pid is
 * in failedPids with count >= 3.
 */
class LukerCdpClient(
    val pid: Int,
    private val collector: LukerCdpCollector,
) : Thread("luker-cdp-client-$pid") {

    enum class ApplyModeResult {
        APPLIED,
        NOT_CONNECTED,
        FAILED,
    }

    @Volatile var stopping = false
    @Volatile private var socket: LocalSocket? = null
    private val modeLock = Any()
    private val pollLock = java.lang.Object()
    private val nextCommandId = AtomicInteger(INITIAL_COMMAND_ID)
    private var activeWs: LukerWebSocketClient? = null
    private var appliedMode: LukerCdpCollector.Mode? = null

    init { isDaemon = true }

    fun notifyForegroundChanged() {
        synchronized(pollLock) {
            pollLock.notifyAll()
        }
    }

    fun requestStop() {
        stopping = true
        synchronized(pollLock) {
            pollLock.notifyAll()
        }
        runCatching { socket?.close() }
    }

    fun applyMode(targetMode: LukerCdpCollector.Mode): ApplyModeResult = synchronized(modeLock) {
        val ws = activeWs ?: return@synchronized ApplyModeResult.NOT_CONNECTED
        val current = appliedMode ?: return@synchronized ApplyModeResult.NOT_CONNECTED
        if (stopping) return@synchronized ApplyModeResult.NOT_CONNECTED
        if (current == targetMode) return@synchronized ApplyModeResult.APPLIED
        return@synchronized try {
            sendModeCommandsLocked(ws, from = current, to = targetMode)
            appliedMode = targetMode
            ApplyModeResult.APPLIED
        } catch (e: IOException) {
            LukerDebugTrail.append(
                "native",
                "cdp-collector state=mode-switch-fail pid=$pid from=$current to=$targetMode err=${e.message ?: "io"}",
            )
            ApplyModeResult.FAILED
        }
    }

    private fun sendModeCommandsLocked(
        ws: LukerWebSocketClient,
        from: LukerCdpCollector.Mode?,
        to: LukerCdpCollector.Mode,
    ) {
        for (method in buildModeTransitionCommands(from, to)) {
            val id = nextCommandId.getAndIncrement()
            ws.sendText("""{"id":$id,"method":"$method"}""")
        }
    }

    override fun run() {
        try {
            val target = LukerCdpTarget.fetchTarget(pid, collector.currentAllowedOrigin())
            if (target == null) {
                // The devtools socket exists as soon as the renderer starts,
                // but it has no page target until the server URL loads — tens
                // of seconds after a cold start. Counting these probes as
                // failures blacklisted the pid for the rest of the process,
                // so no console events were ever recorded.
                LukerDebugTrail.append("native", "cdp-collector state=no-target pid=$pid")
                return
            }
            val wsPath = LukerCdpTarget.extractPath(target.optString("webSocketDebuggerUrl", ""))
            if (wsPath.isEmpty()) {
                LukerDebugTrail.append("native", "cdp-collector state=no-ws-path pid=$pid")
                collector.markFailedPid(pid)
                return
            }
            runWebSocket(wsPath)
        } catch (e: IOException) {
            if (!stopping) {
                LukerDebugTrail.append("native", "cdp-collector state=client-io pid=$pid err=${e.message ?: "io"}")
                collector.markFailedPid(pid)
            }
        } catch (t: Throwable) {
            if (!stopping) {
                LukerDebugTrail.append("native", "cdp-collector state=client-err pid=$pid err=${t.message ?: t.javaClass.simpleName}")
                collector.markFailedPid(pid)
            }
        } finally {
            collector.removeClient(pid, this)
        }
    }

    internal fun runMetricsPoller(ws: LukerWebSocketClient, pollerStopped: AtomicBoolean) {
        // Poll Chromium's real-time Performance.getMetrics (JSHeapUsedSize,
        // Nodes, Documents, JSEventListeners) because performance.memory is
        // quantized and cached for 20 minutes. While backgrounded, park
        // indefinitely on pollLock so zero timer wakeups occur.
        while (!stopping && !pollerStopped.get()) {
            try {
                synchronized(pollLock) {
                    while (!stopping && !pollerStopped.get() && !collector.isForeground()) {
                        pollLock.wait()
                    }
                }
                if (stopping || pollerStopped.get()) break
                val reqId = nextCommandId.getAndIncrement()
                ws.sendText("""{"id":$reqId,"method":"Performance.getMetrics"}""")
                synchronized(pollLock) {
                    if (!stopping && !pollerStopped.get() && collector.isForeground()) {
                        pollLock.wait(METRICS_POLL_INTERVAL_MS)
                    }
                }
            } catch (_: InterruptedException) {
                break
            } catch (_: IOException) {
                break
            }
        }
    }

    private fun runWebSocket(wsPath: String) {
        if (stopping) return
        val sock = LocalSocket()
        sock.connect(LocalSocketAddress(LukerCdpTarget.socketName(pid), LocalSocketAddress.Namespace.ABSTRACT))
        socket = sock
        if (stopping) {
            socket = null
            runCatching { sock.close() }
            return
        }
        var poller: Thread? = null
        val pollerStopped = AtomicBoolean(false)
        try {
            val ws = LukerWebSocketClient(sock.inputStream, sock.outputStream)
            ws.handshake(wsPath)
            collector.markHealthyPid(pid)
            synchronized(modeLock) {
                if (stopping) return
                activeWs = ws
                val initialMode = collector.currentMode()
                sendModeCommandsLocked(ws, from = null, to = initialMode)
                appliedMode = initialMode
                LukerDebugTrail.append("native", "cdp-collector state=bind pid=$pid mode=$initialMode")
            }
            poller = Thread({ runMetricsPoller(ws, pollerStopped) }, "luker-cdp-metrics-$pid").apply {
                isDaemon = true
                start()
            }
            while (!stopping) {
                val msg = ws.readMessage()
                val nowMs = System.currentTimeMillis()
                val metrics = parsePerformanceMetrics(msg, nowMs)
                if (metrics != null) {
                    collector.recordMetricsSample(metrics)
                }
                if (collector.currentMode() == LukerCdpCollector.Mode.FULL_RECORDING) {
                    collector.enqueueEvent(LukerCdpWriter.Entry(pid, nowMs, msg))
                }
            }
        } finally {
            pollerStopped.set(true)
            synchronized(pollLock) {
                pollLock.notifyAll()
            }
            poller?.interrupt()
            synchronized(modeLock) {
                activeWs = null
                appliedMode = null
            }
            socket = null
            runCatching { sock.close() }
        }
    }

    companion object {
        private const val INITIAL_COMMAND_ID = 1
        private const val METRICS_POLL_INTERVAL_MS = 5_000L

        private val TRACKED_METRICS = setOf(
            "JSHeapUsedSize",
            "JSHeapTotalSize",
            "Nodes",
            "Documents",
            "JSEventListeners",
        )

        fun buildModeTransitionCommands(
            from: LukerCdpCollector.Mode?,
            to: LukerCdpCollector.Mode,
        ): List<String> = when {
            from == to -> emptyList()
            from == null && to == LukerCdpCollector.Mode.METRICS_ONLY ->
                listOf("Performance.enable")
            from == null && to == LukerCdpCollector.Mode.FULL_RECORDING ->
                listOf("Performance.enable", "Log.enable", "Runtime.enable", "Inspector.enable")
            from == LukerCdpCollector.Mode.METRICS_ONLY && to == LukerCdpCollector.Mode.FULL_RECORDING ->
                listOf("Log.enable", "Runtime.enable", "Inspector.enable")
            from == LukerCdpCollector.Mode.FULL_RECORDING && to == LukerCdpCollector.Mode.METRICS_ONLY ->
                listOf("Log.disable", "Runtime.disable", "Inspector.disable")
            else -> emptyList()
        }

        fun parsePerformanceMetrics(rawMessage: String, timestampMs: Long): JSONObject? {
            if (!rawMessage.contains("\"metrics\"")) return null
            val obj = try {
                JSONObject(rawMessage)
            } catch (e: JSONException) {
                LukerDebugTrail.append("native", "cdp-metrics state=parse-error err=${e.message ?: e.javaClass.simpleName}")
                return null
            }
            val metrics = obj.optJSONObject("result")?.optJSONArray("metrics") ?: return null
            val sample = JSONObject().put("timestamp", timestampMs)
            var foundTracked = false
            for (i in 0 until metrics.length()) {
                val entry = metrics.optJSONObject(i) ?: continue
                val name = entry.optString("name", "")
                if (name !in TRACKED_METRICS) continue
                val value = entry.optDouble("value", Double.NaN)
                if (!value.isFinite()) continue
                if (value == value.toLong().toDouble()) {
                    sample.put(name, value.toLong())
                } else {
                    sample.put(name, value)
                }
                foundTracked = true
            }
            return if (foundTracked) sample else null
        }
    }
}

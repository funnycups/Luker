// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.net.LocalSocket
import android.net.LocalSocketAddress
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One per detected renderer pid. Talks HTTP GET /json/list over
 * @webview_devtools_remote_<pid>, filters for a target whose URL matches
 * the collector's allowed origin, opens a WebSocket to its
 * webSocketDebuggerUrl, subscribes to Log/Runtime/Inspector, and forwards
 * every incoming CDP message string to the collector's writer queue.
 *
 * On any IOException the thread exits and the collector removes itself
 * from the clients map; DiscoveryThread will not re-spawn if the pid is
 * in failedPids with count >= 3.
 */
class LukerCdpClient(
    val pid: Int,
    private val collector: LukerCdpCollector,
) : Thread("luker-cdp-client-$pid") {

    @Volatile var stopping = false
    @Volatile private var socket: LocalSocket? = null

    init { isDaemon = true }

    fun requestStop() {
        stopping = true
        runCatching { socket?.close() }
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
            LukerDebugTrail.append("native", "cdp-collector state=bind pid=$pid")
            ws.sendText("""{"id":1,"method":"Log.enable"}""")
            ws.sendText("""{"id":2,"method":"Runtime.enable"}""")
            ws.sendText("""{"id":3,"method":"Inspector.enable"}""")
            ws.sendText("""{"id":4,"method":"Performance.enable"}""")
            // Poll Chromium's real-time Performance.getMetrics (JSHeapUsedSize,
            // Nodes, Documents, JSEventListeners) because performance.memory is
            // quantized and cached for 20 minutes.
            poller = Thread({
                var nextId = METRICS_REQUEST_ID_BASE
                while (!stopping && !pollerStopped.get()) {
                    try {
                        ws.sendText("""{"id":${nextId++},"method":"Performance.getMetrics"}""")
                        Thread.sleep(METRICS_POLL_INTERVAL_MS)
                    } catch (_: InterruptedException) {
                        break
                    } catch (_: IOException) {
                        break
                    }
                }
            }, "luker-cdp-metrics-$pid").apply {
                isDaemon = true
                start()
            }
            while (!stopping) {
                val msg = ws.readMessage()
                val entry = LukerCdpWriter.Entry(pid, System.currentTimeMillis(), msg)
                collector.enqueueEvent(entry)
            }
        } finally {
            pollerStopped.set(true)
            poller?.interrupt()
            socket = null
            runCatching { sock.close() }
        }
    }

    companion object {
        private const val METRICS_REQUEST_ID_BASE = 100
        private const val METRICS_POLL_INTERVAL_MS = 5_000L
    }
}

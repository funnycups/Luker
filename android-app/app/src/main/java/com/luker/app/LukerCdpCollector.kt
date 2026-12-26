// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.content.Context
import androidx.annotation.VisibleForTesting
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Owns the CDP daemon threads and two-tier collection mode.
 * Started in LukerApplication.onCreate once WebView.setWebContentsDebuggingEnabled(true)
 * succeeds:
 * - METRICS_ONLY (default): polls Performance.getMetrics in the foreground into an
 *   in-memory trend ring with zero disk writer or console/runtime domain streaming.
 * - FULL_RECORDING (opt-in): additionally enables Log/Runtime/Inspector and streams
 *   all CDP messages to the rotating JSONL ring on disk.
 *
 * All internal failures write to LukerDebugTrail; nothing here is allowed
 * to propagate up into the WebView main path.
 */
object LukerCdpCollector {
    enum class Mode {
        METRICS_ONLY,
        FULL_RECORDING,
    }

    private const val TAG = "LukerCdpCollector"
    private const val MAX_CLIENTS = 32
    private const val FAIL_THRESHOLD = 3
    // Sliding trend window: 60 samples at 5 s polling covers 5 minutes of renderer metrics.
    internal const val METRICS_RING_CAPACITY = 60
    const val CDP_DIR_NAME = "cdp"
    const val CRASH_SNAPSHOT_FILE_NAME = "luker-last-crash-cdp.jsonl"

    private val startedFlag = AtomicBoolean(false)
    val started: Boolean get() = startedFlag.get()

    private val armedBeforeWebView = AtomicBoolean(false)
    private val foregroundFlag = AtomicBoolean(false)

    @Volatile
    private var mode: Mode = Mode.METRICS_ONLY

    private val clients = ConcurrentHashMap<Int, LukerCdpClient>()
    private val failedPids = ConcurrentHashMap<Int, Int>()
    private val modeLock = Any()
    private val writerLock = Any()
    private val metricsLock = Any()
    private val metricsRing = ArrayDeque<JSONObject>(METRICS_RING_CAPACITY)
    private var discovery: LukerCdpDiscovery? = null
    @Volatile
    private var writer: LukerCdpWriter? = null
    private var retiringWriter: LukerCdpWriter? = null
    private lateinit var cdpDir: File
    private val lastDropLogAtMs = AtomicLong(0L)

    @Volatile
    private var allowedOrigin: String = ""

    val rotateLock: Any = Any()

    fun currentAllowedOrigin(): String = allowedOrigin

    fun currentMode(): Mode = mode

    fun isForeground(): Boolean = foregroundFlag.get()

    fun markArmedBeforeWebView() {
        armedBeforeWebView.set(true)
    }

    fun setForeground(foreground: Boolean) {
        if (foregroundFlag.getAndSet(foreground) == foreground) return
        for (client in clients.values) {
            client.notifyForegroundChanged()
        }
        LukerDebugTrail.append("native", "cdp-collector state=foreground value=$foreground")
    }

    fun updateAllowedOrigin(origin: String) {
        val normalized = LukerExternalLinkPolicy.originOf(origin)
        if (normalized == allowedOrigin) return
        val previous = allowedOrigin
        allowedOrigin = normalized
        failedPids.clear()
        for (pid in clients.keys.toList()) {
            clients.remove(pid)?.requestStop()
        }
        LukerDebugTrail.append(
            "native",
            "cdp-collector state=origin-changed from=$previous to=$normalized",
        )
    }

    fun start(context: Context, initialMode: Mode = Mode.METRICS_ONLY) {
        if (!startedFlag.compareAndSet(false, true)) return
        try {
            mode = initialMode
            allowedOrigin = LukerExternalLinkPolicy.originOf(
                LukerEndpointConfig.load(context).resolveBaseUrlOrNull(),
            )
            cdpDir = File(context.filesDir, CDP_DIR_NAME)
            if (initialMode == Mode.FULL_RECORDING) {
                ensureWriterStarted()
            }
            val d = LukerCdpDiscovery(this).also { it.start() }
            discovery = d
            LukerDebugTrail.append("native", "cdp-collector state=start mode=$initialMode origin=$allowedOrigin")
        } catch (t: Throwable) {
            LukerDebugTrail.append("native", "cdp-collector state=abort-cdp-start err=${t.message ?: t.javaClass.simpleName}")
        }
    }

    /**
     * Switches collection mode live across active CDP clients and lazily starts
     * or stops the disk writer. Returns true iff the transition succeeded without
     * requiring an app restart (collector started, no client write failure, and
     * either at least one live client switched or debugging was armed before the
     * WebView was created).
     */
    fun setMode(targetMode: Mode): Boolean = synchronized(modeLock) {
        if (!startedFlag.get()) return@synchronized false
        if (targetMode == Mode.FULL_RECORDING) {
            if (!ensureWriterStarted()) {
                return@synchronized false
            }
            mode = Mode.FULL_RECORDING
        } else {
            mode = Mode.METRICS_ONLY
        }
        // Snapshot clients after publishing the volatile mode so any client
        // inserted concurrently without entering this snapshot observes targetMode.
        val activeClients = clients.values.toList()

        var anyApplied = false
        var anyFailed = false
        for (client in activeClients) {
            when (client.applyMode(targetMode)) {
                LukerCdpClient.ApplyModeResult.APPLIED -> anyApplied = true
                LukerCdpClient.ApplyModeResult.FAILED -> anyFailed = true
                LukerCdpClient.ApplyModeResult.NOT_CONNECTED -> Unit
            }
        }

        if (targetMode == Mode.METRICS_ONLY) {
            stopWriter()
        }

        val hotSwitched = !anyFailed && (anyApplied || armedBeforeWebView.get())
        LukerDebugTrail.append(
            "native",
            "cdp-collector state=mode-switch to=$targetMode hotSwitched=$hotSwitched clients=${activeClients.size}",
        )
        hotSwitched
    }

    private fun ensureWriterStarted(): Boolean {
        if (!::cdpDir.isInitialized) {
            LukerDebugTrail.append("native", "cdp-collector state=writer-start-skip reason=dir-uninitialized")
            return false
        }
        return runCatching {
            synchronized(writerLock) {
                val existing = writer
                if (existing != null && existing.isDrainAlive()) return@synchronized true
                val prev = retiringWriter
                if (prev != null && prev.isAlive) {
                    prev.join()
                }
                retiringWriter = null
                cdpDir.mkdirs()
                writer = LukerCdpWriter(cdpDir, rotateLock).also { it.start() }
                true
            }
        }.getOrElse { t ->
            LukerDebugTrail.append(
                "native",
                "cdp-collector state=writer-start-fail err=${t.message ?: t.javaClass.simpleName}",
            )
            false
        }
    }

    private fun stopWriter() {
        val toStop = synchronized(writerLock) {
            val w = writer ?: return
            writer = null
            retiringWriter = w
            w
        }
        toStop.requestStop()
    }

    internal fun recordMetricsSample(sample: JSONObject) {
        val copy = JSONObject(sample.toString())
        synchronized(metricsLock) {
            if (metricsRing.size >= METRICS_RING_CAPACITY) {
                metricsRing.removeFirst()
            }
            metricsRing.addLast(copy)
        }
    }

    fun latestMetricsJson(): JSONObject? = synchronized(metricsLock) {
        metricsRing.lastOrNull()?.let { JSONObject(it.toString()) }
    }

    fun recentMetricsSeriesJson(): JSONArray = synchronized(metricsLock) {
        JSONArray().apply {
            for (item in metricsRing) {
                put(JSONObject(item.toString()))
            }
        }
    }

    fun reconcile(alive: Set<Int>) {
        for (pid in alive) {
            if (clients.containsKey(pid)) continue
            if ((failedPids[pid] ?: 0) >= FAIL_THRESHOLD) continue
            if (clients.size >= MAX_CLIENTS) {
                LukerDebugTrail.append("native", "cdp-collector state=clients-full pid=$pid")
                continue
            }
            val client = LukerCdpClient(pid, this)
            clients[pid] = client
            client.start()
        }
        val dead = clients.keys.filter { it !in alive }
        for (pid in dead) {
            clients.remove(pid)?.requestStop()
            failedPids.remove(pid)
            LukerDebugTrail.append("native", "cdp-collector state=unbind pid=$pid")
        }
        for (pid in failedPids.keys.toList()) {
            if (pid !in alive) {
                failedPids.remove(pid)
            }
        }
    }

    fun markFailedPid(pid: Int) {
        failedPids.merge(pid, 1) { old, _ -> old + 1 }
    }

    fun markHealthyPid(pid: Int) {
        failedPids.remove(pid)
    }

    internal fun failedCountForTest(pid: Int): Int = failedPids[pid] ?: 0

    fun removeClient(pid: Int, client: LukerCdpClient) {
        clients.remove(pid, client)
    }

    fun enqueueEvent(entry: LukerCdpWriter.Entry) {
        if (mode != Mode.FULL_RECORDING) return
        val w = writer ?: return
        // Short-circuit if the drain thread crashed. Without this the queue
        // would fill to capacity and then queue.put would have blocked the
        // caller (LukerCdpClient reader thread) forever — offer() below also
        // fixes that, but skipping the offer entirely on a dead writer keeps
        // the queue drainable if the writer is ever restarted. Gate on
        // isDrainAlive() rather than hasWriter() so that events arriving
        // mid-harvest (when the BufferedWriter field is transiently null
        // between flushAndCloseUnderLock and reopenUnderLock) queue up
        // instead of being falsely dropped as a dead-drain signal.
        if (!w.isDrainAlive()) return
        if (!w.queue.offer(entry)) {
            // Queue full: drop this event and emit a rate-limited marker so
            // the debug trail records that we're losing events rather than
            // silently corrupting the timeline. 1000ms floor keeps a burst
            // of drops from filling the trail with duplicates.
            val now = System.currentTimeMillis()
            val prev = lastDropLogAtMs.get()
            if (now - prev > 1_000L && lastDropLogAtMs.compareAndSet(prev, now)) {
                LukerDebugTrail.append("native", "cdp-collector state=writer-dropped queue-full")
            }
        }
    }

    /**
     * Atomically flushes the current ring, renames it to
     * filesDir/luker-last-crash-cdp.jsonl (overwriting any previous file),
     * and reopens a fresh empty current for the writer to keep appending.
     *
     * Called from the main thread inside MainActivity.onRenderProcessGone —
     * worst-case wait is a single BufferedWriter flush (few hundred µs),
     * far below the 5-second ANR threshold.
     *
     * Returns the crash snapshot File, or null on any failure (no ring
     * yet / collector not started / disk error / rename fallback all failed).
     */
    fun harvestForCrash(context: Context): File? {
        if (!startedFlag.get()) return null
        val w = writer ?: return null
        val target = File(context.filesDir, CRASH_SNAPSHOT_FILE_NAME)
        return synchronized(rotateLock) {
            try {
                w.flushAndCloseUnderLock()
                val src = w.currentFileForExport()
                if (target.isFile) target.delete()
                val renamed = src.renameTo(target)
                val finalFile = if (renamed) {
                    target
                } else {
                    runCatching {
                        src.inputStream().use { input ->
                            target.outputStream().use { output -> input.copyTo(output) }
                        }
                        src.delete()
                        target
                    }.getOrElse {
                        LukerDebugTrail.append("native", "cdp-collector state=harvest-copy-fail err=${it.message ?: it.javaClass.simpleName}")
                        null
                    }
                }
                // Only reopen if the drain thread is still alive to
                // consume from the queue. Gate on isDrainAlive() rather
                // than hasWriter() because flushAndCloseUnderLock above
                // legitimately nulls the writer field on a healthy
                // drain — using hasWriter() here would always skip the
                // reopen and permanently silence the ring.
                if (w.isDrainAlive()) {
                    w.reopenUnderLock()
                } else {
                    val reason = if (w.isStopRequested()) "stopped" else "drain-dead"
                    LukerDebugTrail.append("native", "cdp-collector state=harvest skip-reopen reason=$reason")
                }
                LukerDebugTrail.append("native", "cdp-collector state=harvest saved=${finalFile?.name ?: "<none>"}")
                finalFile
            } catch (t: Throwable) {
                LukerDebugTrail.append("native", "cdp-collector state=harvest-fail err=${t.message ?: t.javaClass.simpleName}")
                if (w.isDrainAlive()) {
                    runCatching { w.reopenUnderLock() }.onFailure {
                        LukerDebugTrail.append("native", "cdp-collector state=harvest-reopen-fail err=${it.message ?: it.javaClass.simpleName}")
                    }
                } else {
                    val reason = if (w.isStopRequested()) "stopped" else "drain-dead"
                    LukerDebugTrail.append("native", "cdp-collector state=harvest skip-reopen reason=$reason")
                }
                null
            }
        }
    }

    /**
     * Called by LukerDiagnosticsExporter. Flushes the current ring under
     * rotateLock and returns the current file plus the byte-limit valid at
     * the flush point. Writer keeps appending after we release the lock;
     * exporter must read only the first `bytesLimit` bytes to avoid a
     * partial-line torn read at end.
     *
     * Returns (null, 0) if the collector never started.
     */
    fun snapshotForExport(): Pair<File?, Long> {
        if (!startedFlag.get()) return null to 0L
        val w = writer ?: return null to 0L
        return synchronized(rotateLock) {
            val bytes = w.flushUnderLock()
            w.currentFileForExport() to bytes
        }
    }

    // Return the on-disk paths regardless of drain-thread state — if the
    // writer thread has crashed the ring files still exist and the
    // exporter should surface their real size instead of reporting 0.
    fun currentRingFile(): File? = if (::cdpDir.isInitialized) File(cdpDir, LukerCdpWriter.CURRENT_NAME) else null
    fun lastRingFile(): File? = if (::cdpDir.isInitialized) File(cdpDir, LukerCdpWriter.LAST_NAME) else null
    fun ringDir(): File? = if (::cdpDir.isInitialized) cdpDir else null

    @VisibleForTesting
    internal fun resetForTest() {
        discovery?.let {
            it.stopping = true
            it.interrupt()
            runCatching { it.join(1_000L) }
        }
        discovery = null
        for (client in clients.values.toList()) {
            client.requestStop()
            client.interrupt()
        }
        clients.clear()
        failedPids.clear()
        val toStop = synchronized(writerLock) {
            val active = writer
            val retiring = retiringWriter
            writer = null
            retiringWriter = null
            listOfNotNull(active, retiring)
        }
        for (w in toStop) {
            w.requestStop()
            runCatching { w.join(1_000L) }
        }
        synchronized(metricsLock) {
            metricsRing.clear()
        }
        startedFlag.set(false)
        armedBeforeWebView.set(false)
        foregroundFlag.set(false)
        mode = Mode.METRICS_ONLY
        allowedOrigin = ""
        lastDropLogAtMs.set(0L)
    }
}

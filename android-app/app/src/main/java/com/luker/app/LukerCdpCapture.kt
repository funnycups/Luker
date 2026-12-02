// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.net.LocalSocket
import android.net.LocalSocketAddress
import java.io.BufferedOutputStream
import java.io.Closeable
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/**
 * The subset of a CDP transport the capture code needs. `LukerWebSocketChannel`
 * adapts the real WebSocket; tests script it directly.
 */
internal interface CdpChannel {
    fun sendText(text: String)
    fun readMessage(): String
    fun readMessageBytes(): ByteArray = readMessage().toByteArray(Charsets.UTF_8)
}

internal class LukerWebSocketChannel(private val ws: LukerWebSocketClient) : CdpChannel {
    override fun sendText(text: String) = ws.sendText(text)
    override fun readMessage(): String = ws.readMessage()
    override fun readMessageBytes(): ByteArray = ws.readMessageBytes()
}

internal data class TraceTargetEndpoints(
    val pagePath: String,
    val browserPath: String?,
    val trackedTargetId: String?,
)

internal interface TraceTransport {
    fun resolveEndpoints(
        pid: Int,
        allowedOrigin: String,
        onSocketOpen: (Closeable?) -> Unit,
    ): TraceTargetEndpoints

    fun openChannel(
        pid: Int,
        wsPath: String,
        onSocketOpen: (Closeable) -> Unit,
    ): Pair<Closeable, CdpChannel>
}

/**
 * Drives `HeapProfiler.takeHeapSnapshot` and streams every
 * `addHeapSnapshotChunk` payload straight into [sink] as it arrives, so the
 * snapshot never has to fit in memory.
 *
 * Returns the number of bytes written.
 */
internal fun writeHeapSnapshot(channel: CdpChannel, sink: OutputStream): Long {
    channel.sendText("""{"id":1,"method":"HeapProfiler.enable"}""")
    channel.sendText(
        """{"id":2,"method":"HeapProfiler.takeHeapSnapshot","params":{"reportProgress":true,"captureNumericValue":true}}""",
    )
    var written = 0L
    var chunks = 0
    var maxChunk = 0
    while (true) {
        val message = channel.readMessage()
        val obj = JSONObject(message)
        val error = obj.optJSONObject("error")
        if (error != null) {
            throw IOException("cdp-capture: ${error.optString("message", "heap snapshot failed")}")
        }
        if (obj.optInt("id", -1) == 2) break
        if (obj.optString("method") != "HeapProfiler.addHeapSnapshotChunk") continue
        val text = obj.optJSONObject("params")?.optString("chunk") ?: continue
        val bytes = text.toByteArray(Charsets.UTF_8)
        sink.write(bytes)
        sink.flush()
        written += bytes.size
        chunks++
        if (bytes.size > maxChunk) maxChunk = bytes.size
    }
    if (written == 0L) {
        throw IOException("cdp-capture: heap snapshot returned no data")
    }
    LukerDebugTrail.append("native", "cdp-capture state=heap-write bytes=$written chunks=$chunks max-chunk=$maxChunk")
    return written
}

internal const val TRACE_READ_CHUNK_BYTES = 512 * 1024

/**
 * `IO.read` returns base64, so one response decodes to at most 3/4 of the
 * requested size; 512 KB keeps the response well under the 1 MB collector cap
 * and under [LukerCdpCapture.CAPTURE_MAX_MESSAGE_BYTES].
 */
internal const val TRACE_CATEGORIES =
    "devtools.timeline,v8,blink,cc,gpu," +
        "disabled-by-default-devtools.timeline," +
        "disabled-by-default-devtools.timeline.frame," +
        "disabled-by-default-v8.cpu_profiler"

private const val TRACE_HEADER = """{"traceEvents":["""
private const val TRACE_FOOTER = "]}\n"
internal const val RETAINED_TRACE_LIMIT = 2
private const val FINALIZE_WAIT_TIMEOUT_MS = 2_000L
private const val IO_BUFFER_BYTES = 64 * 1024

internal data class DataCollectedSlice(
    val startOffset: Int,
    val length: Int,
    val eventCount: Int,
)

private class ParamsValueScan(
    val hasValueArray: Boolean,
    val sliceStart: Int,
    val sliceLength: Int,
    val eventCount: Int,
    val endIndex: Int,
)

private fun isJsonWs(b: Int): Boolean = b == ' '.code || b == '\t'.code || b == '\r'.code || b == '\n'.code

private fun skipJsonWs(bytes: ByteArray, start: Int): Int {
    var i = start
    while (i < bytes.size && isJsonWs(bytes[i].toInt() and 0xFF)) {
        i++
    }
    return i
}

private fun skipJsonString(bytes: ByteArray, quotePos: Int): Int {
    var i = quotePos + 1
    while (i < bytes.size) {
        when (bytes[i].toInt() and 0xFF) {
            '\\'.code -> i += 2
            '"'.code -> return i + 1
            else -> i++
        }
    }
    return -1
}

private fun jsonStringEqualsAscii(bytes: ByteArray, quoteStart: Int, quoteEnd: Int, expected: String): Boolean {
    val contentLen = (quoteEnd - 1) - (quoteStart + 1)
    if (contentLen != expected.length) return false
    var k = 0
    while (k < contentLen) {
        if ((bytes[quoteStart + 1 + k].toInt() and 0xFF) != expected[k].code) return false
        k++
    }
    return true
}

private fun skipJsonValue(bytes: ByteArray, start: Int): Int {
    if (start >= bytes.size) return -1
    return when (bytes[start].toInt() and 0xFF) {
        '"'.code -> skipJsonString(bytes, start)
        '{'.code, '['.code -> {
            var depth = 1
            var i = start + 1
            while (i < bytes.size) {
                when (bytes[i].toInt() and 0xFF) {
                    '"'.code -> {
                        i = skipJsonString(bytes, i)
                        if (i < 0) return -1
                    }
                    '{'.code, '['.code -> {
                        depth++
                        i++
                    }
                    '}'.code, ']'.code -> {
                        depth--
                        i++
                        if (depth == 0) return i
                    }
                    else -> i++
                }
            }
            -1
        }
        else -> {
            var i = start
            while (i < bytes.size) {
                val c = bytes[i].toInt() and 0xFF
                if (c == ','.code || c == '}'.code || c == ']'.code || isJsonWs(c)) break
                if (c == '"'.code || c == '{'.code || c == '['.code || c == ':'.code) return -1
                i++
            }
            if (i == start) -1 else i
        }
    }
}

private fun scanJsonValueArray(bytes: ByteArray, arrayStart: Int): ParamsValueScan? {
    var i = arrayStart + 1
    var sliceStart = 0
    var sliceEnd = 0
    var count = 0
    var expectingElement = true
    while (true) {
        i = skipJsonWs(bytes, i)
        if (i >= bytes.size) return null
        val c = bytes[i].toInt() and 0xFF
        if (c == ']'.code) {
            if (count > 0 && expectingElement) return null
            return ParamsValueScan(
                hasValueArray = true,
                sliceStart = sliceStart,
                sliceLength = sliceEnd - sliceStart,
                eventCount = count,
                endIndex = i + 1,
            )
        }
        if (!expectingElement) {
            if (c != ','.code) return null
            expectingElement = true
            i++
            continue
        }
        if (count == 0) sliceStart = i
        val elemEnd = skipJsonValue(bytes, i)
        if (elemEnd < 0) return null
        sliceEnd = elemEnd
        count++
        expectingElement = false
        i = elemEnd
    }
}

private fun scanParamsForValueArray(bytes: ByteArray, objStart: Int): ParamsValueScan? {
    var i = objStart + 1
    var firstField = true
    var hasValueArray = false
    var sliceStart = 0
    var sliceLength = 0
    var eventCount = 0

    while (true) {
        i = skipJsonWs(bytes, i)
        if (i >= bytes.size) return null
        if ((bytes[i].toInt() and 0xFF) == '}'.code) {
            if (!firstField) return null
            i++
            break
        }
        firstField = false
        if ((bytes[i].toInt() and 0xFF) != '"'.code) return null
        val keyStart = i
        val keyEnd = skipJsonString(bytes, i)
        if (keyEnd < 0) return null
        i = skipJsonWs(bytes, keyEnd)
        if (i >= bytes.size || (bytes[i].toInt() and 0xFF) != ':'.code) return null
        i = skipJsonWs(bytes, i + 1)
        if (i >= bytes.size) return null

        if (jsonStringEqualsAscii(bytes, keyStart, keyEnd, "value") && (bytes[i].toInt() and 0xFF) == '['.code) {
            val arr = scanJsonValueArray(bytes, i) ?: return null
            hasValueArray = true
            sliceStart = arr.sliceStart
            sliceLength = arr.sliceLength
            eventCount = arr.eventCount
            i = arr.endIndex
        } else {
            val valEnd = skipJsonValue(bytes, i)
            if (valEnd < 0) return null
            i = valEnd
        }

        i = skipJsonWs(bytes, i)
        if (i >= bytes.size) return null
        when (bytes[i].toInt() and 0xFF) {
            ','.code -> i++
            '}'.code -> {
                i++
                break
            }
            else -> return null
        }
    }

    return ParamsValueScan(hasValueArray, sliceStart, sliceLength, eventCount, i)
}

/**
 * Single-pass UTF-8 byte scanner for CDP `Tracing.dataCollected` messages.
 * Locates the raw JSON slice inside `params.value` and counts its top-level
 * elements without parsing events into `JSONObject` trees, so high-rate trace
 * streams pass straight from the WebSocket payload into the file buffer.
 *
 * Returns null when [bytes] is not a `Tracing.dataCollected` notification
 * or is structurally malformed (caller then handles control messages or surfaces
 * parse errors via `JSONObject`).
 */
internal fun extractDataCollectedEventsSlice(bytes: ByteArray): DataCollectedSlice? {
    var i = skipJsonWs(bytes, 0)
    if (i >= bytes.size || (bytes[i].toInt() and 0xFF) != '{'.code) return null
    i++

    var firstField = true
    var isDataCollected = false
    var sliceStart = 0
    var sliceLength = 0
    var eventCount = 0

    while (true) {
        i = skipJsonWs(bytes, i)
        if (i >= bytes.size) return null
        if ((bytes[i].toInt() and 0xFF) == '}'.code) {
            if (!firstField) return null
            i++
            break
        }
        firstField = false
        if ((bytes[i].toInt() and 0xFF) != '"'.code) return null
        val keyStart = i
        val keyEnd = skipJsonString(bytes, i)
        if (keyEnd < 0) return null
        i = skipJsonWs(bytes, keyEnd)
        if (i >= bytes.size || (bytes[i].toInt() and 0xFF) != ':'.code) return null
        i = skipJsonWs(bytes, i + 1)
        if (i >= bytes.size) return null

        when {
            jsonStringEqualsAscii(bytes, keyStart, keyEnd, "method") -> {
                if ((bytes[i].toInt() and 0xFF) != '"'.code) return null
                val valEnd = skipJsonString(bytes, i)
                if (valEnd < 0) return null
                if (!jsonStringEqualsAscii(bytes, i, valEnd, "Tracing.dataCollected")) return null
                isDataCollected = true
                i = valEnd
            }
            jsonStringEqualsAscii(bytes, keyStart, keyEnd, "params") && (bytes[i].toInt() and 0xFF) == '{'.code -> {
                val parsed = scanParamsForValueArray(bytes, i) ?: return null
                if (parsed.hasValueArray) {
                    sliceStart = parsed.sliceStart
                    sliceLength = parsed.sliceLength
                    eventCount = parsed.eventCount
                }
                i = parsed.endIndex
            }
            else -> {
                val valEnd = skipJsonValue(bytes, i)
                if (valEnd < 0) return null
                i = valEnd
            }
        }

        i = skipJsonWs(bytes, i)
        if (i >= bytes.size) return null
        when (bytes[i].toInt() and 0xFF) {
            ','.code -> i++
            '}'.code -> {
                i++
                break
            }
            else -> return null
        }
    }

    if (skipJsonWs(bytes, i) != bytes.size) return null
    if (!isDataCollected) return null
    return DataCollectedSlice(sliceStart, sliceLength, eventCount)
}

/**
 * One performance recording, spanning `Tracing.start` … `Tracing.end` using
 * `transferMode: ReportEvents` so trace events stream straight to [sink] as
 * `Tracing.dataCollected` notifications arrive.
 *
 * No screenshot categories are requested: the images dominate the file size
 * and add nothing to a stall investigation.
 */
internal class TraceSession(
    private val channel: CdpChannel,
    private val sink: OutputStream,
    private val discoverTargets: Boolean = false,
    private val trackedTargetId: String? = null,
    private val onTargetLost: (() -> Unit)? = null,
) {
    private val sinkLock = Any()
    private val completionLock = java.lang.Object()

    private var nextId = 1
    private var startId = 0
    private var endId = 0

    @Volatile
    private var open = false

    @Volatile
    private var finalizing = false

    @Volatile
    private var headerWritten = false

    @Volatile
    private var sealed = false

    @Volatile
    private var readerActive = false

    @Volatile
    private var tracingComplete = false

    @Volatile
    private var readerClosed = false

    @Volatile
    private var endCommandError: IOException? = null

    @Volatile
    private var bytesWritten = 0L

    @Volatile
    private var eventCount = 0L

    val isOpen: Boolean get() = open
    val isActiveRecording: Boolean get() = open && !finalizing
    val collectedEventCount: Long get() = eventCount
    val hasHeader: Boolean get() = headerWritten

    fun begin() {
        check(!open) { "cdp-trace: session already open" }
        if (discoverTargets) {
            channel.sendText("""{"id":${nextId++},"method":"Target.setDiscoverTargets","params":{"discover":true}}""")
        }
        startId = nextId++
        channel.sendText(
            """{"id":$startId,"method":"Tracing.start","params":""" +
                """{"categories":"$TRACE_CATEGORIES","transferMode":"ReportEvents"}}""",
        )

        while (true) {
            val obj = JSONObject(channel.readMessage())
            if (obj.optInt("id", -1) != startId) {
                continue
            }
            failOnError(obj, "Tracing.start")
            break
        }

        synchronized(sinkLock) {
            val headerBytes = TRACE_HEADER.toByteArray(Charsets.UTF_8)
            sink.write(headerBytes)
            sink.flush()
            headerWritten = true
            bytesWritten += headerBytes.size
        }
        open = true
    }

    /**
     * Reads CDP messages from [channel] until `Tracing.tracingComplete` arrives
     * or the channel closes, streaming every `Tracing.dataCollected` batch to [sink].
     */
    fun pumpUntilClosed() {
        readerActive = true
        try {
            while (open && !tracingComplete) {
                val rawBytes = channel.readMessageBytes()
                if (processIncomingMessage(rawBytes)) {
                    break
                }
            }
        } finally {
            synchronized(completionLock) {
                readerClosed = true
                completionLock.notifyAll()
            }
        }
    }

    /**
     * Ends the recording, waits for trailing `Tracing.dataCollected` events up
     * to `Tracing.tracingComplete` (bounded by [timeoutMs] when positive), and
     * seals the JSON trace file.
     */
    fun finish(timeoutMs: Long = 0L): Long {
        check(open) { "cdp-trace: session is not open" }
        finalizing = true
        val currentEndId = nextId++
        endId = currentEndId
        channel.sendText("""{"id":$currentEndId,"method":"Tracing.end"}""")

        if (readerActive) {
            val deadline = if (timeoutMs > 0L) System.currentTimeMillis() + timeoutMs else 0L
            synchronized(completionLock) {
                while (!tracingComplete && !readerClosed) {
                    if (timeoutMs <= 0L) {
                        completionLock.wait()
                    } else {
                        val remaining = deadline - System.currentTimeMillis()
                        if (remaining <= 0L) break
                        completionLock.wait(remaining)
                    }
                }
            }
            endCommandError?.let { throw it }
        } else {
            while (!tracingComplete) {
                val rawBytes = channel.readMessageBytes()
                if (processIncomingMessage(rawBytes)) {
                    break
                }
            }
            endCommandError?.let { throw it }
        }

        return sealIfOpen()
    }

    /**
     * Seals the JSON array (`]}\n`) idempotently if the header was written.
     * Safe to call after unexpected channel EOF or timeout.
     */
    fun sealIfOpen(): Long = synchronized(sinkLock) {
        if (sealed) return@synchronized bytesWritten
        open = false
        if (!headerWritten) return@synchronized 0L
        val footerBytes = TRACE_FOOTER.toByteArray(Charsets.UTF_8)
        sink.write(footerBytes)
        sink.flush()
        bytesWritten += footerBytes.size
        sealed = true
        bytesWritten
    }

    private fun processIncomingMessage(rawBytes: ByteArray): Boolean {
        val slice = extractDataCollectedEventsSlice(rawBytes)
        if (slice != null) {
            if (slice.eventCount > 0) {
                appendRawEventsSlice(rawBytes, slice)
            }
            return false
        }

        val obj = JSONObject(String(rawBytes, Charsets.UTF_8))
        if (endId > 0 && obj.optInt("id", -1) == endId) {
            val error = obj.optJSONObject("error")
            if (error != null) {
                endCommandError = IOException("cdp-trace: Tracing.end failed: ${error.optString("message", "unknown error")}")
                synchronized(completionLock) {
                    tracingComplete = true
                    completionLock.notifyAll()
                }
                return true
            }
        }

        when (obj.optString("method")) {
            "Tracing.tracingComplete" -> {
                synchronized(completionLock) {
                    tracingComplete = true
                    completionLock.notifyAll()
                }
                return true
            }
            "Target.targetCrashed", "Target.targetDestroyed" -> {
                val targetId = obj.optJSONObject("params")?.optString("targetId", "") ?: ""
                if (trackedTargetId.isNullOrEmpty() || targetId == trackedTargetId) {
                    onTargetLost?.invoke()
                }
            }
        }
        return false
    }

    private fun appendRawEventsSlice(bytes: ByteArray, slice: DataCollectedSlice) = synchronized(sinkLock) {
        if (sealed || !headerWritten || slice.eventCount <= 0 || slice.length <= 0) return@synchronized
        if (eventCount > 0L) {
            sink.write(','.code)
            bytesWritten += 1L
        }
        sink.write(bytes, slice.startOffset, slice.length)
        eventCount += slice.eventCount.toLong()
        bytesWritten += slice.length.toLong()
    }

    private fun failOnError(obj: JSONObject, what: String) {
        val error = obj.optJSONObject("error") ?: return
        throw IOException("cdp-trace: $what failed: ${error.optString("message", "unknown error")}")
    }
}

object LukerCdpCapture {

    /**
     * Upper bound on one assembled WebSocket message during a capture.
     *
     * The collector's 1 MB default is sized for console/runtime events. A
     * heap-snapshot chunk is a slice of the whole snapshot text, and the
     * DevTools frontend splits that text at ~100 KB per message — but the
     * split size is an implementation detail of the Chromium build shipped
     * on the device, not a contract, and a rejected chunk would abort the
     * capture. 16 MB is two orders of magnitude above the observed chunk
     * size while staying far below the process heap limit, and it is only
     * ever allocated for the single message currently being assembled.
     * Task 7 records the observed maximum in the debug trail.
     */
    internal const val CAPTURE_MAX_MESSAGE_BYTES = 16 * 1024 * 1024

    private val heapInFlight = AtomicBoolean(false)

    private val traceLock = Any()

    internal class PendingStart {
        private val socketLock = Any()

        @Volatile
        var cancelled: Boolean = false
            private set

        private var socket: Closeable? = null

        fun updateSocket(next: Closeable?) {
            if (next == null) {
                synchronized(socketLock) {
                    socket = null
                }
                return
            }
            val alreadyCancelled = synchronized(socketLock) {
                if (cancelled) {
                    true
                } else {
                    socket = next
                    false
                }
            }
            if (alreadyCancelled) {
                runCatching { next.close() }
                throw StartCancelledException()
            }
        }

        fun cancel(): Closeable? = synchronized(socketLock) {
            cancelled = true
            val sockToClose = socket
            socket = null
            sockToClose
        }
    }

    @Volatile
    private var pendingStart: PendingStart? = null

    @Volatile
    private var traceStateChangedListener: (() -> Unit)? = null

    @Volatile
    private var traceSession: TraceSession? = null

    @Volatile
    private var traceSocket: Closeable? = null

    @Volatile
    private var traceSink: OutputStream? = null

    @Volatile
    private var traceTarget: File? = null

    private val defaultTraceTransport = object : TraceTransport {
        override fun resolveEndpoints(
            pid: Int,
            allowedOrigin: String,
            onSocketOpen: (Closeable?) -> Unit,
        ): TraceTargetEndpoints {
            val targetInfo = LukerCdpTarget.fetchTarget(pid, allowedOrigin, onSocketOpen)
                ?: throw IOException("cdp-capture: no devtools target for pid=$pid")
            val pagePath = LukerCdpTarget.extractPath(targetInfo.optString("webSocketDebuggerUrl", ""))
            if (pagePath.isEmpty()) throw IOException("cdp-capture: target has no websocket path pid=$pid")
            val trackedTargetId = targetInfo.optString("id", "").takeIf { it.isNotEmpty() }
            val browserPath = LukerCdpTarget.fetchBrowserPath(pid, onSocketOpen)
            return TraceTargetEndpoints(pagePath, browserPath, trackedTargetId)
        }

        override fun openChannel(
            pid: Int,
            wsPath: String,
            onSocketOpen: (Closeable) -> Unit,
        ): Pair<Closeable, CdpChannel> {
            val sock = LocalSocket()
            onSocketOpen(sock)
            try {
                sock.connect(LocalSocketAddress(LukerCdpTarget.socketName(pid), LocalSocketAddress.Namespace.ABSTRACT))
                val ws = LukerWebSocketClient(sock.inputStream, sock.outputStream, CAPTURE_MAX_MESSAGE_BYTES)
                ws.handshake(wsPath)
                return sock to LukerWebSocketChannel(ws)
            } catch (t: Throwable) {
                runCatching { sock.close() }
                throw t
            }
        }
    }

    private class StartCancelledException : IOException("cdp-capture: trace start cancelled")

    fun setOnTraceStateChanged(listener: (() -> Unit)?) {
        traceStateChangedListener = listener
    }

    /**
     * Connects to the renderer's devtools socket, takes a heap snapshot and
     * streams it to [target]. Returns [target] on success.
     *
     * Throws [IOException] when the socket is not up yet, when the target list
     * holds no matching page for [allowedOrigin], or on any transport error.
     * A failed capture deletes [target] before rethrowing so a partial snapshot
     * is never handed out as a result.
     */
    fun captureHeapSnapshot(pid: Int, allowedOrigin: String, target: File): File {
        val targetInfo = LukerCdpTarget.fetchTarget(pid, allowedOrigin)
            ?: throw IOException("cdp-capture: no devtools target for pid=$pid")
        val wsPath = LukerCdpTarget.extractPath(targetInfo.optString("webSocketDebuggerUrl", ""))
        if (wsPath.isEmpty()) throw IOException("cdp-capture: target has no websocket path pid=$pid")

        target.parentFile?.mkdirs()
        try {
            LocalSocket().use { sock ->
                sock.connect(LocalSocketAddress(LukerCdpTarget.socketName(pid), LocalSocketAddress.Namespace.ABSTRACT))
                val ws = LukerWebSocketClient(sock.inputStream, sock.outputStream, CAPTURE_MAX_MESSAGE_BYTES)
                ws.handshake(wsPath)
                BufferedOutputStream(FileOutputStream(target), IO_BUFFER_BYTES).use { out ->
                    writeHeapSnapshot(LukerWebSocketChannel(ws), out)
                }
            }
        } catch (t: Throwable) {
            target.delete()
            throw t
        }
        return target
    }

    internal fun claimTraceStart(): PendingStart? = synchronized(traceLock) {
        if (pendingStart != null || traceSession != null) return@synchronized null
        PendingStart().also { pendingStart = it }
    }

    /**
     * Claims the trace-start slot synchronously before launching a background
     * start thread so rapid callers cannot race past [isTraceRecording].
     */
    fun tryBeginTraceStart(): Boolean = claimTraceStart() != null

    internal fun cancelPendingTraceStart(attempt: PendingStart? = null) {
        val sockToClose = synchronized(traceLock) {
            val activePending = pendingStart ?: return
            if (traceSession != null) return
            if (attempt != null && activePending !== attempt) return
            pendingStart = null
            activePending.cancel()
        }
        runCatching { sockToClose?.close() }
    }

    /**
     * Opens a trace session and leaves it recording: the connection stays
     * open until [stopTrace] or [finalizeTrace] ends it. Prefers the browser
     * CDP target (surviving renderer exit/navigation) and falls back to the
     * matching page target when unavailable or rejected.
     *
     * Returns `null` when cooperatively cancelled by [stopTrace] during connect
     * or handshake; throws on genuine transport or protocol failures.
     */
    fun startTrace(pid: Int, allowedOrigin: String, target: File): File? =
        startTrace(pid, allowedOrigin, target, defaultTraceTransport)

    internal fun startTrace(
        pid: Int,
        allowedOrigin: String,
        target: File,
        transport: TraceTransport,
    ): File? {
        val attempt = synchronized(traceLock) {
            check(pendingStart == null && traceSession == null) { "cdp-capture: a trace is already recording" }
            PendingStart().also { pendingStart = it }
        }
        return executeTraceStart(attempt, pid, allowedOrigin, target, transport)
    }

    internal fun runTraceStart(
        attempt: PendingStart,
        pid: Int,
        allowedOrigin: String,
        target: File,
    ): File? =
        executeTraceStart(attempt, pid, allowedOrigin, target, defaultTraceTransport)

    private fun cancelPendingStartLocked(): Pair<Boolean, Closeable?> {
        val activePending = pendingStart
        if (activePending == null || traceSession != null) {
            return false to null
        }
        pendingStart = null
        return true to activePending.cancel()
    }

    private fun executeTraceStart(
        attempt: PendingStart,
        pid: Int,
        allowedOrigin: String,
        target: File,
        transport: TraceTransport,
    ): File? {
        var out: OutputStream? = null
        var activeSock: Closeable? = null
        var createdTargetFile = false
        try {
            if (attempt.cancelled) throw StartCancelledException()
            val endpoints = transport.resolveEndpoints(pid, allowedOrigin) { sock ->
                attempt.updateSocket(sock)
            }
            if (attempt.cancelled) throw StartCancelledException()

            target.parentFile?.let { dir ->
                dir.mkdirs()
                pruneOldTraces(dir, keepCount = RETAINED_TRACE_LIMIT - 1)
            }
            if (attempt.cancelled) throw StartCancelledException()

            val fileOut = BufferedOutputStream(FileOutputStream(target), IO_BUFFER_BYTES)
            createdTargetFile = true
            out = fileOut

            fun connectEndpoint(wsPath: String, discoverTargets: Boolean): Pair<Closeable, TraceSession> {
                if (attempt.cancelled) throw StartCancelledException()
                val (sock, channel) = transport.openChannel(pid, wsPath) { opened ->
                    attempt.updateSocket(opened)
                }
                try {
                    val s = TraceSession(
                        channel = channel,
                        sink = fileOut,
                        discoverTargets = discoverTargets,
                        trackedTargetId = endpoints.trackedTargetId,
                        onTargetLost = {
                            Thread({
                                if (finalizeActiveSession().second) {
                                    traceStateChangedListener?.invoke()
                                }
                            }, "luker-trace-target-lost").apply { isDaemon = true }.start()
                        },
                    )
                    s.begin()
                    return sock to s
                } catch (t: Throwable) {
                    attempt.updateSocket(null)
                    runCatching { sock.close() }
                    throw t
                }
            }

            var targetMode = "page"
            var activeSession: TraceSession? = null
            if (endpoints.browserPath != null) {
                try {
                    val pair = connectEndpoint(endpoints.browserPath, true)
                    activeSock = pair.first
                    activeSession = pair.second
                    targetMode = "browser"
                } catch (browserError: Throwable) {
                    if (attempt.cancelled) {
                        throw browserError
                    }
                    LukerDebugTrail.append(
                        "native",
                        "cdp-capture state=trace-browser-fallback err=${browserError.message ?: browserError.javaClass.simpleName}",
                    )
                }
            }
            if (activeSession == null) {
                val pair = connectEndpoint(endpoints.pagePath, false)
                activeSock = pair.first
                activeSession = pair.second
                targetMode = "page"
            }

            synchronized(traceLock) {
                if (attempt.cancelled || pendingStart !== attempt) {
                    throw StartCancelledException()
                }
                traceSession = activeSession
                traceSocket = activeSock
                traceSink = fileOut
                traceTarget = target
                pendingStart = null
                LukerDebugTrail.append("native", "cdp-capture state=trace-start targetMode=$targetMode file=${target.name}")

                Thread({
                    try {
                        activeSession.pumpUntilClosed()
                    } catch (_: Throwable) {
                        // channel closed or read failed
                    } finally {
                        if (activeSession.isOpen) {
                            if (finalizeActiveSession().second) {
                                traceStateChangedListener?.invoke()
                            }
                        }
                    }
                }, "luker-trace-reader").apply { isDaemon = true }.start()
            }
            return target
        } catch (t: Throwable) {
            runCatching { out?.close() }
            runCatching { activeSock?.close() }
            if (createdTargetFile) {
                target.delete()
            }
            val wasCancelled = attempt.cancelled
            val shouldNotify = synchronized(traceLock) {
                if (pendingStart === attempt) {
                    pendingStart = null
                }
                wasCancelled && pendingStart == null && traceSession == null
            }
            if (wasCancelled) {
                LukerDebugTrail.append("native", "cdp-capture state=trace-start-cancelled file=${target.name}")
                if (shouldNotify) {
                    traceStateChangedListener?.invoke()
                }
                return null
            }
            throw t
        }
    }

    /**
     * Ends the recording, writes the trace to the session's target file and
     * returns it. If called while a start is still connecting/handshaking,
     * cooperatively cancels that start and returns `null`.
     */
    fun stopTrace(): File? {
        var cancelPending = false
        var cancelSocket: Closeable? = null

        val stoppedFile: File? = synchronized(traceLock) {
            val (cancelledPending, sock) = cancelPendingStartLocked()
            if (cancelledPending) {
                cancelPending = true
                cancelSocket = sock
                return@synchronized null
            }
            val session = traceSession ?: throw IllegalStateException("cdp-capture: no trace is recording")
            val target = traceTarget ?: throw IllegalStateException("cdp-capture: trace has no target file")
            try {
                val written = session.finish()
                LukerDebugTrail.append("native", "cdp-capture state=trace-write bytes=$written file=${target.name}")
                target
            } catch (t: Throwable) {
                val sealedBytes = runCatching { session.sealIfOpen() }.getOrDefault(0L)
                if (sealedBytes <= 0L || session.collectedEventCount == 0L) {
                    target.delete()
                    throw t
                }
                LukerDebugTrail.append("native", "cdp-capture state=trace-partial bytes=$sealedBytes file=${target.name}")
                target
            } finally {
                runCatching { traceSink?.close() }
                runCatching { traceSocket?.close() }
                traceSession = null
                traceSocket = null
                traceSink = null
                traceTarget = null
            }
        }

        if (cancelPending) {
            runCatching { cancelSocket?.close() }
            LukerDebugTrail.append("native", "cdp-capture state=trace-start-cancel")
            return null
        }
        return stoppedFile
    }

    fun isTraceRecording(): Boolean =
        pendingStart != null || (traceSession?.isActiveRecording == true)

    /**
     * Claims the single heap-snapshot slot. Returns false when a capture is
     * already running, so a second request is refused instead of interleaving
     * writes into the same file.
     */
    fun tryBeginHeapCapture(): Boolean = heapInFlight.compareAndSet(false, true)

    fun endHeapCapture() {
        heapInFlight.set(false)
    }

    private fun finalizeActiveSession(): Pair<File?, Boolean> = synchronized(traceLock) {
        val session = traceSession ?: return@synchronized null to false
        val target = traceTarget ?: return@synchronized null to false
        var saved: File? = null
        try {
            runCatching { session.finish(FINALIZE_WAIT_TIMEOUT_MS) }
            val written = runCatching { session.sealIfOpen() }.getOrDefault(0L)
            if (written > 0L && session.collectedEventCount > 0L) {
                saved = target
                LukerDebugTrail.append("native", "cdp-capture state=trace-finalize bytes=$written events=${session.collectedEventCount} file=${target.name}")
            } else {
                target.delete()
                LukerDebugTrail.append("native", "cdp-capture state=trace-finalize-empty file=${target.name}")
            }
        } finally {
            runCatching { traceSink?.close() }
            runCatching { traceSocket?.close() }
            traceSession = null
            traceSocket = null
            traceSink = null
            traceTarget = null
        }
        saved to true
    }

    /**
     * Finalizes a recording when the renderer exits or the page navigates away.
     * Sends `Tracing.end` if the channel is still live (bounded timeout), or
     * seals the already-streamed partial trace on disk. Deletes the file only
     * when zero events/bytes were captured.
     */
    fun finalizeTrace(): File? {
        val (cancellingPendingStart, cancelSocket) = synchronized(traceLock) {
            cancelPendingStartLocked()
        }
        if (cancellingPendingStart) {
            runCatching { cancelSocket?.close() }
            LukerDebugTrail.append("native", "cdp-capture state=trace-start-cancel-finalize")
            return null
        }
        return finalizeActiveSession().first
    }

    fun abortTrace(): Boolean = finalizeTrace() != null

    internal fun pruneOldTraces(dir: File, keepCount: Int = RETAINED_TRACE_LIMIT) {
        val traces = dir.listFiles { f ->
            f.isFile && f.name.startsWith("luker-trace-") && f.name.endsWith(".json")
        }?.sortedWith(
            compareByDescending<File> { it.lastModified() }.thenByDescending { it.name },
        ) ?: return
        for (i in keepCount.coerceAtLeast(0) until traces.size) {
            traces[i].delete()
        }
    }
}

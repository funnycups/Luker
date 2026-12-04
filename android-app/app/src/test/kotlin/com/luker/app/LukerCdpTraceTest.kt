// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
class LukerCdpTraceTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @After
    fun tearDownCapture() {
        LukerCdpCapture.setOnTraceStateChanged(null)
        LukerCdpCapture.finalizeTrace()
        LukerCdpCapture.cancelPendingTraceStart()
        LukerDebugTrail.resetForTest()
    }

    @Test
    fun begin_requests_report_events_and_writes_json_header() {
        val channel = FakeChannel(listOf("""{"id":1,"result":{}}"""))
        val sink = ByteArrayOutputStream()

        val session = TraceSession(channel, sink)
        session.begin()

        assertTrue(channel.sent[0].contains("Tracing.start"))
        assertTrue(channel.sent[0].contains("ReportEvents"))
        assertEquals("""{"traceEvents":[""", sink.toString("UTF-8"))
        assertTrue(session.isOpen)
    }

    @Test
    fun finish_streams_data_collected_events_and_seals_valid_json() {
        val channel = FakeChannel(
            listOf(
                """{"id":1,"result":{}}""",
                """{"method":"Tracing.dataCollected","params":{"value":[{"name":"a","ph":"X","ts":1,"dur":2}]}}""",
                """{"method":"Tracing.dataCollected","params":{"value":[{"name":"b","ph":"I","ts":5}]}}""",
                """{"method":"Tracing.tracingComplete","params":{}}""",
            ),
        )
        val sink = ByteArrayOutputStream()
        val session = TraceSession(channel, sink)
        session.begin()

        val written = session.finish()
        val text = sink.toString("UTF-8")

        assertTrue(text.endsWith("]}\n"))
        assertEquals(sink.size().toLong(), written)
        val parsed = JSONObject(text)
        val events = parsed.getJSONArray("traceEvents")
        assertEquals(2, events.length())
        assertEquals("a", events.getJSONObject(0).getString("name"))
        assertEquals("b", events.getJSONObject(1).getString("name"))
        assertFalse(session.isOpen)
    }

    @Test
    fun seal_if_open_after_unexpected_eof_preserves_partial_valid_json() {
        val eofChannel = object : CdpChannel {
            val sent = mutableListOf<String>()
            private val messages = listOf(
                """{"id":1,"result":{}}""",
                """{"method":"Tracing.dataCollected","params":{"value":[{"name":"partial","ph":"X","ts":10,"dur":4}]}}""",
            )
            private var index = 0

            override fun sendText(text: String) {
                sent.add(text)
            }

            override fun readMessage(): String {
                if (index >= messages.size) {
                    throw IOException("ws-read: close frame received")
                }
                return messages[index++]
            }
        }

        val sink = ByteArrayOutputStream()
        val session = TraceSession(eofChannel, sink)
        session.begin()

        // Pump until channel hits EOF, simulating renderer crash mid-trace
        try {
            session.pumpUntilClosed()
        } catch (_: IOException) {
            // expected EOF
        }
        val written = session.sealIfOpen()
        val text = sink.toString("UTF-8")

        assertTrue(text.endsWith("]}\n"))
        assertEquals(sink.size().toLong(), written)
        val parsed = JSONObject(text)
        assertEquals(1, parsed.getJSONArray("traceEvents").length())
        assertEquals("partial", parsed.getJSONArray("traceEvents").getJSONObject(0).getString("name"))
        assertFalse(session.isOpen)
    }

    @Test
    fun is_active_recording_becomes_false_immediately_while_finish_is_draining() {
        val enterFinishRead = java.util.concurrent.CountDownLatch(1)
        val releaseComplete = java.util.concurrent.CountDownLatch(1)
        val blockingChannel = object : CdpChannel {
            private var sentStartAck = false
            override fun sendText(text: String) {}
            override fun readMessage(): String {
                if (!sentStartAck) {
                    sentStartAck = true
                    return """{"id":1,"result":{}}"""
                }
                enterFinishRead.countDown()
                releaseComplete.await()
                return """{"method":"Tracing.tracingComplete","params":{}}"""
            }
        }

        val session = TraceSession(blockingChannel, ByteArrayOutputStream())
        session.begin()
        assertTrue(session.isActiveRecording)

        val worker = Thread { session.finish() }
        worker.start()
        enterFinishRead.await()

        assertFalse(session.isActiveRecording)
        releaseComplete.countDown()
        worker.join(2_000)
        assertFalse(session.isOpen)
        assertFalse(session.isActiveRecording)
    }

    @Test
    fun raw_byte_slicing_handles_escapes_utf8_reordered_keys_and_empty_batches() {
        val batch1 = """{"sessionId":"s1","params":{"value":[ {"name":"ev\"1]","args":{"path":"C:\\\\","text":"中文]内容","nested":[1,{"k":"v"}]}}, {"name":"ev2","ph":"I","ts":2} ]},"method":"Tracing.dataCollected"}"""
        val emptyBatch = """{"method":"Tracing.dataCollected","params":{"value":[]}}"""
        val batch2 = """{"method":"Tracing.dataCollected","params":{"value":[{"name":"ev3","ph":"X","ts":3,"dur":1}]}}"""

        val channel = FakeChannel(
            listOf(
                """{"id":1,"result":{}}""",
                batch1,
                emptyBatch,
                batch2,
                """{"method":"Tracing.tracingComplete","params":{}}""",
            ),
        )
        val sink = ByteArrayOutputStream()
        val session = TraceSession(channel, sink)
        session.begin()

        val written = session.finish()
        val text = sink.toString("UTF-8")
        assertEquals(sink.size().toLong(), written)
        assertEquals(3L, session.collectedEventCount)

        val events = JSONObject(text).getJSONArray("traceEvents")
        assertEquals(3, events.length())
        assertEquals("""ev"1]""", events.getJSONObject(0).getString("name"))
        assertEquals("""C:\\""", events.getJSONObject(0).getJSONObject("args").getString("path"))
        assertEquals("中文]内容", events.getJSONObject(0).getJSONObject("args").getString("text"))
        assertEquals("ev2", events.getJSONObject(1).getString("name"))
        assertEquals("ev3", events.getJSONObject(2).getString("name"))
    }

    @Test
    fun extract_slice_returns_null_for_non_data_messages_and_malformed_json() {
        assertNull(extractDataCollectedEventsSlice("""{"method":"Tracing.tracingComplete","params":{}}""".toByteArray()))
        assertNull(extractDataCollectedEventsSlice("""{"id":2,"result":{}}""".toByteArray()))
        assertNull(extractDataCollectedEventsSlice("""{"method":"Tracing.dataCollected","params":{"value":[{"a":1},]}}""".toByteArray()))
        assertNull(extractDataCollectedEventsSlice("""{"method":"Tracing.dataCollected","params":{"value":[{"a":"unterminated""".toByteArray()))
    }

    @Test
    fun prune_old_traces_keeps_room_for_new_trace_within_retained_limit() {
        val dir = tempFolder.newFolder("cdp-prune")
        val heap = File(dir, "luker-heap-20261130-000001.heapsnapshot").apply { writeText("{}") }
        val oldest = File(dir, "luker-trace-20261130-000001.json").apply {
            writeText("""{"traceEvents":[]}""")
            setLastModified(1_000L)
        }
        val middle = File(dir, "luker-trace-20261130-000002.json").apply {
            writeText("""{"traceEvents":[]}""")
            setLastModified(2_000L)
        }
        val newest = File(dir, "luker-trace-20261130-000003.json").apply {
            writeText("""{"traceEvents":[]}""")
            setLastModified(3_000L)
        }

        LukerCdpCapture.pruneOldTraces(dir, keepCount = RETAINED_TRACE_LIMIT - 1)

        assertFalse(oldest.exists())
        assertFalse(middle.exists())
        assertTrue(newest.exists())
        assertTrue(heap.exists())
    }

    @Test
    fun cooperative_start_cancel_aborts_handshake_deletes_file_and_notifies_state_changed() {
        val dir = tempFolder.newFolder("cdp-cancel")
        val targetFile = File(dir, "luker-trace-cancel.json")
        val waitingForStartAck = CountDownLatch(1)
        val socketClosed = CountDownLatch(1)
        val socketClosedFlag = AtomicBoolean(false)
        val openedPaths = mutableListOf<String>()

        val transport = object : TraceTransport {
            override fun resolveEndpoints(
                pid: Int,
                allowedOrigin: String,
                onSocketOpen: (Closeable?) -> Unit,
            ): TraceTargetEndpoints = TraceTargetEndpoints(
                pagePath = "/devtools/page/1",
                browserPath = "/devtools/browser/1",
                trackedTargetId = "1",
            )

            override fun openChannel(
                pid: Int,
                wsPath: String,
                onSocketOpen: (Closeable) -> Unit,
            ): Pair<Closeable, CdpChannel> {
                openedPaths.add(wsPath)
                val closeable = Closeable {
                    socketClosedFlag.set(true)
                    socketClosed.countDown()
                }
                onSocketOpen(closeable)
                val channel = object : CdpChannel {
                    override fun sendText(text: String) {}
                    override fun readMessage(): String {
                        waitingForStartAck.countDown()
                        socketClosed.await(2, TimeUnit.SECONDS)
                        throw IOException("socket closed during start")
                    }
                }
                return closeable to channel
            }
        }

        val stateChangedCount = AtomicInteger(0)
        val stateChangedLatch = CountDownLatch(1)
        LukerCdpCapture.setOnTraceStateChanged {
            stateChangedCount.incrementAndGet()
            stateChangedLatch.countDown()
        }

        val startResult = AtomicReference<File?>(targetFile)
        val startError = AtomicReference<Throwable?>()
        val startDone = CountDownLatch(1)
        val startThread = Thread {
            try {
                startResult.set(LukerCdpCapture.startTrace(1234, "https://example.com", targetFile, transport))
            } catch (t: Throwable) {
                startError.set(t)
            } finally {
                startDone.countDown()
            }
        }
        startThread.start()

        assertTrue(waitingForStartAck.await(2, TimeUnit.SECONDS))
        assertTrue(LukerCdpCapture.isTraceRecording())

        assertNull(LukerCdpCapture.stopTrace())
        assertTrue(startDone.await(2, TimeUnit.SECONDS))
        assertTrue(stateChangedLatch.await(2, TimeUnit.SECONDS))

        assertNull(startError.get())
        assertNull(startResult.get())
        assertTrue(socketClosedFlag.get())
        assertFalse(targetFile.exists())
        assertFalse(LukerCdpCapture.isTraceRecording())
        assertTrue(stateChangedCount.get() >= 1)
        assertEquals(listOf("/devtools/browser/1"), openedPaths)
    }

    @Test
    fun unexpected_reader_eof_finalizes_trace_resets_recording_and_notifies_state_changed() {
        val dir = tempFolder.newFolder("cdp-eof")
        val targetFile = File(dir, "luker-trace-eof.json")
        val allowEof = CountDownLatch(1)

        val transport = object : TraceTransport {
            override fun resolveEndpoints(
                pid: Int,
                allowedOrigin: String,
                onSocketOpen: (Closeable?) -> Unit,
            ): TraceTargetEndpoints = TraceTargetEndpoints(
                pagePath = "/devtools/page/1",
                browserPath = null,
                trackedTargetId = "1",
            )

            override fun openChannel(
                pid: Int,
                wsPath: String,
                onSocketOpen: (Closeable) -> Unit,
            ): Pair<Closeable, CdpChannel> {
                val closeable = Closeable {}
                onSocketOpen(closeable)
                var step = 0
                val channel = object : CdpChannel {
                    override fun sendText(text: String) {}
                    override fun readMessage(): String = when (step++) {
                        0 -> """{"id":1,"result":{}}"""
                        1 -> """{"method":"Tracing.dataCollected","params":{"value":[{"name":"evt","ph":"X","ts":10,"dur":5}]}}"""
                        else -> {
                            allowEof.await(2, TimeUnit.SECONDS)
                            throw IOException("ws-read: unexpected EOF")
                        }
                    }
                }
                return closeable to channel
            }
        }

        val stateChangedLatch = CountDownLatch(1)
        LukerCdpCapture.setOnTraceStateChanged { stateChangedLatch.countDown() }

        val started = LukerCdpCapture.startTrace(1234, "https://example.com", targetFile, transport)
        assertEquals(targetFile, started)
        assertTrue(LukerCdpCapture.isTraceRecording())

        allowEof.countDown()
        assertTrue(stateChangedLatch.await(2, TimeUnit.SECONDS))
        assertFalse(LukerCdpCapture.isTraceRecording())
        assertTrue(targetFile.exists())
        val parsed = JSONObject(targetFile.readText(Charsets.UTF_8))
        val events = parsed.getJSONArray("traceEvents")
        assertEquals(1, events.length())
        assertEquals("evt", events.getJSONObject(0).getString("name"))
    }

    @Test
    fun target_crashed_finalizes_trace_resets_recording_and_notifies_state_changed() {
        val dir = tempFolder.newFolder("cdp-target-lost")
        val targetFile = File(dir, "luker-trace-crashed.json")
        val triggerCrash = CountDownLatch(1)
        val endRequested = CountDownLatch(1)

        val transport = object : TraceTransport {
            override fun resolveEndpoints(
                pid: Int,
                allowedOrigin: String,
                onSocketOpen: (Closeable?) -> Unit,
            ): TraceTargetEndpoints = TraceTargetEndpoints(
                pagePath = "/devtools/page/1",
                browserPath = "/devtools/browser/1",
                trackedTargetId = "target-1",
            )

            override fun openChannel(
                pid: Int,
                wsPath: String,
                onSocketOpen: (Closeable) -> Unit,
            ): Pair<Closeable, CdpChannel> {
                val closeable = Closeable {}
                onSocketOpen(closeable)
                var step = 0
                val channel = object : CdpChannel {
                    override fun sendText(text: String) {
                        if (text.contains("Tracing.end")) {
                            endRequested.countDown()
                        }
                    }

                    override fun readMessage(): String = when (step++) {
                        0 -> """{"id":2,"result":{}}"""
                        1 -> """{"method":"Tracing.dataCollected","params":{"value":[{"name":"before-crash","ph":"X","ts":1,"dur":2}]}}"""
                        2 -> {
                            triggerCrash.await(2, TimeUnit.SECONDS)
                            """{"method":"Target.targetCrashed","params":{"targetId":"target-1"}}"""
                        }
                        else -> {
                            endRequested.await(2, TimeUnit.SECONDS)
                            """{"method":"Tracing.tracingComplete","params":{}}"""
                        }
                    }
                }
                return closeable to channel
            }
        }

        val stateChangedCount = AtomicInteger(0)
        val stateChangedLatch = CountDownLatch(1)
        LukerCdpCapture.setOnTraceStateChanged {
            stateChangedCount.incrementAndGet()
            stateChangedLatch.countDown()
        }

        val started = LukerCdpCapture.startTrace(1234, "https://example.com", targetFile, transport)
        assertEquals(targetFile, started)
        assertTrue(LukerCdpCapture.isTraceRecording())

        triggerCrash.countDown()
        assertTrue(stateChangedLatch.await(3, TimeUnit.SECONDS))
        assertFalse(LukerCdpCapture.isTraceRecording())
        assertEquals(1, stateChangedCount.get())
        assertTrue(targetFile.exists())
        val parsed = JSONObject(targetFile.readText(Charsets.UTF_8))
        val events = parsed.getJSONArray("traceEvents")
        assertEquals(1, events.length())
        assertEquals("before-crash", events.getJSONObject(0).getString("name"))
    }

    @Test
    fun immediate_restart_after_cooperative_cancel_is_not_clobbered_by_unwinding_attempt() {
        val dir = tempFolder.newFolder("cdp-restart")
        val target1 = File(dir, "luker-trace-attempt1.json")
        val target2 = File(dir, "luker-trace-attempt2.json")

        val attempt1EnteredRead = CountDownLatch(1)
        val allowAttempt1Unwind = CountDownLatch(1)
        val attempt1CloseCalled = AtomicBoolean(false)

        val transport1 = object : TraceTransport {
            override fun resolveEndpoints(
                pid: Int,
                allowedOrigin: String,
                onSocketOpen: (Closeable?) -> Unit,
            ): TraceTargetEndpoints = TraceTargetEndpoints(
                pagePath = "/devtools/page/1",
                browserPath = null,
                trackedTargetId = "1",
            )

            override fun openChannel(
                pid: Int,
                wsPath: String,
                onSocketOpen: (Closeable) -> Unit,
            ): Pair<Closeable, CdpChannel> {
                val closeable = Closeable { attempt1CloseCalled.set(true) }
                onSocketOpen(closeable)
                val channel = object : CdpChannel {
                    override fun sendText(text: String) {}
                    override fun readMessage(): String {
                        attempt1EnteredRead.countDown()
                        allowAttempt1Unwind.await(2, TimeUnit.SECONDS)
                        throw IOException("socket closed during start")
                    }
                }
                return closeable to channel
            }
        }

        val attempt2EnteredRead = CountDownLatch(1)
        val allowAttempt2Ack = CountDownLatch(1)
        val attempt2EndRequested = CountDownLatch(1)

        val transport2 = object : TraceTransport {
            override fun resolveEndpoints(
                pid: Int,
                allowedOrigin: String,
                onSocketOpen: (Closeable?) -> Unit,
            ): TraceTargetEndpoints = TraceTargetEndpoints(
                pagePath = "/devtools/page/2",
                browserPath = null,
                trackedTargetId = "2",
            )

            override fun openChannel(
                pid: Int,
                wsPath: String,
                onSocketOpen: (Closeable) -> Unit,
            ): Pair<Closeable, CdpChannel> {
                val closeable = Closeable {}
                onSocketOpen(closeable)
                var step = 0
                val channel = object : CdpChannel {
                    override fun sendText(text: String) {
                        if (text.contains("Tracing.end")) {
                            attempt2EndRequested.countDown()
                        }
                    }

                    override fun readMessage(): String = when (step++) {
                        0 -> {
                            attempt2EnteredRead.countDown()
                            allowAttempt2Ack.await(2, TimeUnit.SECONDS)
                            """{"id":1,"result":{}}"""
                        }
                        1 -> """{"method":"Tracing.dataCollected","params":{"value":[{"name":"second-attempt","ph":"X","ts":1,"dur":2}]}}"""
                        else -> {
                            attempt2EndRequested.await(2, TimeUnit.SECONDS)
                            """{"method":"Tracing.tracingComplete","params":{}}"""
                        }
                    }
                }
                return closeable to channel
            }
        }

        val attempt1Result = AtomicReference<File?>(target1)
        val attempt1Error = AtomicReference<Throwable?>()
        val attempt1Done = CountDownLatch(1)
        Thread {
            try {
                attempt1Result.set(LukerCdpCapture.startTrace(1234, "https://example.com", target1, transport1))
            } catch (t: Throwable) {
                attempt1Error.set(t)
            } finally {
                attempt1Done.countDown()
            }
        }.start()

        assertTrue(attempt1EnteredRead.await(2, TimeUnit.SECONDS))
        assertTrue(LukerCdpCapture.isTraceRecording())

        // Cancel attempt1 and immediately restart attempt2 before attempt1 finishes unwinding.
        assertNull(LukerCdpCapture.stopTrace())
        assertTrue(attempt1CloseCalled.get())
        assertFalse(LukerCdpCapture.isTraceRecording())

        val attempt2Result = AtomicReference<File?>()
        val attempt2Error = AtomicReference<Throwable?>()
        val attempt2Done = CountDownLatch(1)
        Thread {
            try {
                attempt2Result.set(LukerCdpCapture.startTrace(1234, "https://example.com", target2, transport2))
            } catch (t: Throwable) {
                attempt2Error.set(t)
            } finally {
                attempt2Done.countDown()
            }
        }.start()

        assertTrue(attempt2EnteredRead.await(2, TimeUnit.SECONDS))
        assertTrue(LukerCdpCapture.isTraceRecording())

        // Now let attempt1 unwind; it must return null cleanly without clobbering attempt2.
        allowAttempt1Unwind.countDown()
        assertTrue(attempt1Done.await(2, TimeUnit.SECONDS))
        assertNull(attempt1Error.get())
        assertNull(attempt1Result.get())
        assertFalse(target1.exists())
        assertTrue(LukerCdpCapture.isTraceRecording())

        // Let attempt2 complete start and verify recording finishes cleanly.
        allowAttempt2Ack.countDown()
        assertTrue(attempt2Done.await(2, TimeUnit.SECONDS))
        assertNull(attempt2Error.get())
        assertEquals(target2, attempt2Result.get())
        assertTrue(LukerCdpCapture.isTraceRecording())

        val stoppedFile = LukerCdpCapture.stopTrace()
        assertEquals(target2, stoppedFile)
        assertFalse(LukerCdpCapture.isTraceRecording())
        assertTrue(target2.exists())
        val parsed = JSONObject(target2.readText(Charsets.UTF_8))
        val events = parsed.getJSONArray("traceEvents")
        assertEquals(1, events.length())
        assertEquals("second-attempt", events.getJSONObject(0).getString("name"))
    }

    @Test
    fun cancel_pending_trace_start_isolates_attempts_by_token() {
        val dir = tempFolder.newFolder("cdp-token-isolation")
        val target1 = File(dir, "luker-trace-stale.json")

        val attempt1 = LukerCdpCapture.claimTraceStart()!!
        assertTrue(LukerCdpCapture.isTraceRecording())
        assertNull(LukerCdpCapture.stopTrace())
        assertFalse(LukerCdpCapture.isTraceRecording())

        val attempt2 = LukerCdpCapture.claimTraceStart()
        assertTrue(attempt2 != null)
        assertTrue(LukerCdpCapture.isTraceRecording())

        // Delayed execution of cancelled attempt1 returns null without disturbing attempt2.
        assertNull(LukerCdpCapture.runTraceStart(attempt1, 1234, "https://example.com", target1))
        assertFalse(target1.exists())
        assertTrue(LukerCdpCapture.isTraceRecording())

        // Stale token cancel must not clear attempt2.
        LukerCdpCapture.cancelPendingTraceStart(attempt1)
        assertTrue(LukerCdpCapture.isTraceRecording())

        LukerCdpCapture.cancelPendingTraceStart(attempt2)
        assertFalse(LukerCdpCapture.isTraceRecording())
    }
}

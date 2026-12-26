// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.util.Log

/**
 * Non-intrusive background audio keep-alive for active generation tasks.
 *
 * Plays an in-memory 8 kHz mono 16-bit all-zero PCM buffer in a static loop
 * without requesting AudioFocus or registering a MediaSession, so other media
 * players are never paused and no lock-screen player card is claimed while the
 * OS audio pipeline remains active for this process.
 */
internal class LukerSilentAudioKeepAlive {
    private var audioTrack: AudioTrack? = null
    private var active: Boolean = false

    @Synchronized
    fun start(): Boolean {
        if (active && audioTrack?.playState == AudioTrack.PLAYSTATE_PLAYING) {
            return true
        }
        releaseTrackLocked()
        active = true
        return try {
            val minBufferBytes = AudioTrack.getMinBufferSize(
                SAMPLE_RATE_HZ,
                CHANNEL_CONFIG,
                AUDIO_ENCODING,
            )
            if (minBufferBytes <= 0) {
                val reason = "getMinBufferSize=$minBufferBytes"
                Log.w(TAG, "Silent audio keep-alive unavailable ($reason)")
                LukerDebugTrail.append("native", "keepalive silent-audio init-failed $reason")
                active = false
                return false
            }

            val targetBytes = maxOf(DEFAULT_BUFFER_BYTES, minBufferBytes)
            val alignedBytes = if (targetBytes % BYTES_PER_FRAME == 0) {
                targetBytes
            } else {
                targetBytes + (BYTES_PER_FRAME - (targetBytes % BYTES_PER_FRAME))
            }
            val frameCount = alignedBytes / BYTES_PER_FRAME
            val silence = ByteArray(alignedBytes)

            val track = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setSampleRate(SAMPLE_RATE_HZ)
                        .setChannelMask(CHANNEL_CONFIG)
                        .setEncoding(AUDIO_ENCODING)
                        .build(),
                )
                .setBufferSizeInBytes(alignedBytes)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()

            if (track.state != AudioTrack.STATE_INITIALIZED) {
                val state = track.state
                track.release()
                Log.w(TAG, "Silent audio keep-alive track not initialized (state=$state)")
                LukerDebugTrail.append("native", "keepalive silent-audio init-failed state=$state")
                active = false
                return false
            }

            val written = track.write(silence, 0, silence.size)
            if (written != silence.size) {
                track.release()
                Log.w(TAG, "Silent audio keep-alive write incomplete (written=$written expected=${silence.size})")
                LukerDebugTrail.append(
                    "native",
                    "keepalive silent-audio write-failed written=$written expected=${silence.size}",
                )
                active = false
                return false
            }

            val loopResult = track.setLoopPoints(0, frameCount, -1)
            if (loopResult != AudioTrack.SUCCESS) {
                track.release()
                Log.w(TAG, "Silent audio keep-alive setLoopPoints failed (code=$loopResult)")
                LukerDebugTrail.append("native", "keepalive silent-audio loop-failed code=$loopResult")
                active = false
                return false
            }

            track.play()
            audioTrack = track
            LukerDebugTrail.append("native", "keepalive silent-audio started frames=$frameCount")
            true
        } catch (t: Throwable) {
            releaseTrackLocked()
            active = false
            Log.e(TAG, "Failed to start silent audio keep-alive", t)
            LukerDebugTrail.append(
                "native",
                "keepalive silent-audio start-error err=${t.javaClass.simpleName}:${t.message ?: ""}",
            )
            false
        }
    }

    @Synchronized
    fun stop() {
        val wasActive = active || audioTrack != null
        active = false
        releaseTrackLocked()
        if (wasActive) {
            LukerDebugTrail.append("native", "keepalive silent-audio stopped")
        }
    }

    private fun releaseTrackLocked() {
        val track = audioTrack ?: return
        audioTrack = null
        runCatching {
            if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                track.pause()
                track.flush()
            }
            track.stop()
        }.onFailure { t ->
            Log.w(TAG, "Failed stopping silent audio track cleanly", t)
        }
        runCatching { track.release() }
            .onFailure { t -> Log.w(TAG, "Failed releasing silent audio track", t) }
    }

    companion object {
        private const val TAG = "LukerSilentAudio"
        private const val SAMPLE_RATE_HZ = 8000
        private const val CHANNEL_CONFIG = AudioFormat.CHANNEL_OUT_MONO
        private const val AUDIO_ENCODING = AudioFormat.ENCODING_PCM_16BIT
        private const val BYTES_PER_FRAME = 2
        // 1 second of 8 kHz mono 16-bit PCM = 16 KB static buffer.
        private const val DEFAULT_BUFFER_BYTES = SAMPLE_RATE_HZ * BYTES_PER_FRAME
    }
}

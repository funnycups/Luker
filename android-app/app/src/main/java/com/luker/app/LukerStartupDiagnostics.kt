// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.util.Log
import androidx.annotation.VisibleForTesting
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Persists the latest structured frontend startup diagnostics snapshot to a
 * dedicated file (`startup-state.json`) outside the rotating debug trail so
 * cold-start progress and any hanging or failing task/extension remain
 * diagnosable after long sessions or process death.
 */
object LukerStartupDiagnostics {
    private const val TAG = "LukerStartupDiag"
    const val FILE_NAME = "startup-state.json"
    private const val TMP_FILE_NAME = "startup-state.json.tmp"

    private val lock = Any()
    private val writer: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "luker-startup-diag-writer").apply { isDaemon = true }
    }

    private var targetDir: File? = null
    @Volatile
    private var latestSnapshot: String? = null

    fun attach(dir: File) {
        synchronized(lock) {
            targetDir = dir
        }
    }

    fun write(json: String) {
        val trimmed = json.trim()
        if (trimmed.isEmpty()) {
            return
        }
        val dir = synchronized(lock) {
            latestSnapshot = trimmed
            targetDir
        } ?: return

        writer.execute {
            persistToFile(dir, trimmed)
        }
    }

    fun readSnapshot(): String? {
        val memory = latestSnapshot
        if (!memory.isNullOrEmpty()) {
            return memory
        }
        val dir = synchronized(lock) { targetDir } ?: return null
        val file = File(dir, FILE_NAME)
        if (!file.isFile) {
            return null
        }
        val persisted = runCatching { file.readText(Charsets.UTF_8).trim() }.getOrNull()
        return persisted?.takeIf { it.isNotEmpty() }
    }

    private fun persistToFile(dir: File, content: String) {
        try {
            if (!dir.exists()) {
                dir.mkdirs()
            }
            val tmp = File(dir, TMP_FILE_NAME)
            val target = File(dir, FILE_NAME)
            tmp.writeText(content, Charsets.UTF_8)
            if (!tmp.renameTo(target)) {
                target.writeText(content, Charsets.UTF_8)
                tmp.delete()
            }
        } catch (t: Throwable) {
            runCatching { Log.w(TAG, "Failed to persist startup diagnostics snapshot", t) }
        }
    }

    @VisibleForTesting
    internal fun flushForTest() {
        writer.submit {}.get()
    }

    @VisibleForTesting
    internal fun resetForTest() {
        flushForTest()
        synchronized(lock) {
            targetDir = null
            latestSnapshot = null
        }
    }
}

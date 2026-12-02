// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class LukerStartupDiagnosticsTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @After
    fun tearDown() {
        LukerStartupDiagnostics.resetForTest()
    }

    @Test
    fun write_persists_latest_snapshot_and_survives_process_restart() {
        val dir = tempFolder.newFolder("diag")
        LukerStartupDiagnostics.attach(dir)

        val first = """{"schemaVersion":1,"currentStage":"core-ui","status":"running"}"""
        val second = """{"schemaVersion":1,"currentStage":"extensions","status":"running"}"""

        LukerStartupDiagnostics.write(first)
        LukerStartupDiagnostics.write(second)
        LukerStartupDiagnostics.flushForTest()

        assertEquals(second, LukerStartupDiagnostics.readSnapshot())

        val persistedFile = File(dir, LukerStartupDiagnostics.FILE_NAME)
        assertEquals(second, persistedFile.readText(Charsets.UTF_8))

        // Simulate next process boot with empty memory ring reading the file left behind
        LukerStartupDiagnostics.resetForTest()
        LukerStartupDiagnostics.attach(dir)
        assertEquals(second, LukerStartupDiagnostics.readSnapshot())
    }

    @Test
    fun read_snapshot_returns_null_when_empty_and_ignores_blank_writes() {
        val dir = tempFolder.newFolder("diag-empty")
        LukerStartupDiagnostics.attach(dir)

        assertNull(LukerStartupDiagnostics.readSnapshot())
        LukerStartupDiagnostics.write("   ")
        LukerStartupDiagnostics.flushForTest()
        assertNull(LukerStartupDiagnostics.readSnapshot())
    }
}

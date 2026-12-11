// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class LukerEndpointConfigTest {
    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    @Before
    fun setUp() {
        LukerEndpointConfig.clear(context)
    }

    @Test
    fun full_selection_falls_back_to_local_server_when_unconfigured() {
        val emptySelection = LukerEndpointConfig.Selection(customBaseUrl = null, isLite = false)
        assertFalse(emptySelection.hasConfiguredEndpoint)
        assertTrue(emptySelection.usesDefaultLocalRuntime)
        assertFalse(emptySelection.needsEndpointSetup)
        assertEquals(LukerRuntimeManager.SERVER_URL, emptySelection.resolveBaseUrlOrNull())
        assertEquals(LukerRuntimeManager.SERVER_URL, emptySelection.resolveBaseUrl())

        val blankSelection = LukerEndpointConfig.Selection(customBaseUrl = "   ", isLite = false)
        assertFalse(blankSelection.hasConfiguredEndpoint)
        assertTrue(blankSelection.usesDefaultLocalRuntime)
        assertEquals(LukerRuntimeManager.SERVER_URL, blankSelection.resolveBaseUrlOrNull())

        LukerEndpointConfig.saveCustom(context, "https://remote.example:8443/")
        val customLoaded = LukerEndpointConfig.load(context, isLite = false)
        assertTrue(customLoaded.hasConfiguredEndpoint)
        assertFalse(customLoaded.usesDefaultLocalRuntime)
        assertFalse(customLoaded.needsEndpointSetup)
        assertEquals("https://remote.example:8443", customLoaded.resolveBaseUrlOrNull())
        assertEquals("https://remote.example:8443", customLoaded.resolveBaseUrl())

        LukerEndpointConfig.resetToDefault(context)
        val resetLoaded = LukerEndpointConfig.load(context, isLite = false)
        assertFalse(resetLoaded.hasConfiguredEndpoint)
        assertTrue(resetLoaded.usesDefaultLocalRuntime)
        assertEquals(LukerRuntimeManager.SERVER_URL, resetLoaded.resolveBaseUrlOrNull())
    }

    @Test
    fun lite_selection_returns_null_when_unconfigured_and_never_falls_back_to_loopback() {
        val emptySelection = LukerEndpointConfig.Selection(customBaseUrl = null, isLite = true)
        assertFalse(emptySelection.hasConfiguredEndpoint)
        assertFalse(emptySelection.usesDefaultLocalRuntime)
        assertTrue(emptySelection.needsEndpointSetup)
        assertNull(emptySelection.resolveBaseUrlOrNull())
        assertEquals("", emptySelection.resolveBaseUrl())
        assertEquals("", LukerExternalLinkPolicy.originOf(emptySelection.resolveBaseUrlOrNull()))

        val blankSelection = LukerEndpointConfig.Selection(customBaseUrl = "   ", isLite = true)
        assertFalse(blankSelection.hasConfiguredEndpoint)
        assertFalse(blankSelection.usesDefaultLocalRuntime)
        assertTrue(blankSelection.needsEndpointSetup)
        assertNull(blankSelection.resolveBaseUrlOrNull())
        assertEquals("", blankSelection.resolveBaseUrl())

        LukerEndpointConfig.saveCustom(context, "https://chat.example.org/")
        val configured = LukerEndpointConfig.load(context, isLite = true)
        assertTrue(configured.hasConfiguredEndpoint)
        assertFalse(configured.usesDefaultLocalRuntime)
        assertFalse(configured.needsEndpointSetup)
        assertEquals("https://chat.example.org", configured.resolveBaseUrlOrNull())
        assertEquals("https://chat.example.org", configured.resolveBaseUrl())

        LukerEndpointConfig.clear(context)
        val cleared = LukerEndpointConfig.load(context, isLite = true)
        assertFalse(cleared.hasConfiguredEndpoint)
        assertFalse(cleared.usesDefaultLocalRuntime)
        assertTrue(cleared.needsEndpointSetup)
        assertNull(cleared.resolveBaseUrlOrNull())
        assertFalse(cleared.resolveBaseUrl().contains("127.0.0.1"))
    }

    @Test
    fun build_flavor_defaults_and_runtime_guards_match_active_edition() {
        val loaded = LukerEndpointConfig.load(context)
        assertEquals(BuildConfig.IS_LITE, loaded.isLite)
        assertEquals(BuildConfig.IS_LITE, loaded.needsEndpointSetup)
        assertEquals(!BuildConfig.IS_LITE, loaded.usesDefaultLocalRuntime)

        val summary = LukerDiagnosticsExporter.buildSummary(context)
        if (BuildConfig.IS_LITE) {
            assertNull(loaded.resolveBaseUrlOrNull())
            assertFalse(LukerRuntimeManager.isNodeRunningSafe())
            assertFalse(LukerRuntimeManager.isServerReady())
            val startResult = LukerRuntimeManager.startIfNeeded(context)
            assertFalse(startResult.ok)
            val runtimeDiag = LukerRuntimeManager.collectDiagnostics(context)
            assertTrue(runtimeDiag.contains("flavor=lite"))
            assertTrue(runtimeDiag.contains("localRuntime=disabled"))
            assertFalse(runtimeDiag.contains("127.0.0.1"))
            assertTrue(summary.contains("flavor=lite"))
            assertTrue(summary.contains("endpointMode=unconfigured"))
            assertTrue(summary.contains("endpoint=<unconfigured>"))
            assertFalse(summary.contains("127.0.0.1"))

            LukerEndpointConfig.saveCustom(context, "https://remote.lite.example:9000/")
            val configuredSummary = LukerDiagnosticsExporter.buildSummary(context)
            assertTrue(configuredSummary.contains("endpointMode=custom"))
            assertTrue(configuredSummary.contains("endpoint=https://remote.lite.example:9000"))
        } else {
            assertEquals(LukerRuntimeManager.SERVER_URL, loaded.resolveBaseUrlOrNull())
            assertTrue(summary.contains("flavor=full"))
            assertTrue(summary.contains("endpointMode=local"))
        }
    }
}

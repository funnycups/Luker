// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.app.DownloadManager
import android.content.Context
import android.os.Build
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper
import java.util.concurrent.CopyOnWriteArrayList

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.UPSIDE_DOWN_CAKE])
class LukerBridgeSecurityTest {

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private val activityControllers = mutableListOf<ActivityController<MainActivity>>()

    private data class ScriptRegistration(
        val script: String,
        val allowedOrigins: Set<String>,
        var removed: Boolean = false,
    )

    private val registrations = CopyOnWriteArrayList<ScriptRegistration>()

    @Before
    fun setUp() {
        cleanState()
    }

    @After
    fun tearDown() {
        for (controller in activityControllers.reversed()) {
            runCatching { controller.pause().stop().destroy() }
        }
        activityControllers.clear()
        cleanState()
    }

    private fun cleanState() {
        MainActivity.resetDocumentStartScriptRegistrar()
        registrations.clear()
        LukerRuntimeManager.resetForTest()
        LukerEndpointConfig.resetToDefault(context)
        LukerExternalLinkSettings.setOpenExternally(true)
        LukerAndroidDebugConfig.setEnabled(context, false)
    }

    private fun installRecordingRegistrar(supported: Boolean = true) {
        MainActivity.documentStartScriptRegistrar = object : MainActivity.DocumentStartScriptRegistrar {
            override fun isSupported(): Boolean = supported
            override fun register(
                webView: WebView,
                script: String,
                allowedOriginRules: Set<String>,
            ): () -> Unit {
                val entry = ScriptRegistration(script = script, allowedOrigins = allowedOriginRules)
                registrations.add(entry)
                return { entry.removed = true }
            }
        }
    }

    private fun launchMainActivity(): MainActivity {
        val controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller)
        ShadowLooper.idleMainLooper()
        return controller.get()
    }

    private fun jsInterfaceMethodNames(target: Any): Set<String> {
        return target.javaClass.declaredMethods
            .filter { it.isAnnotationPresent(JavascriptInterface::class.java) }
            .map { it.name }
            .toSet()
    }

    private val expectedPublicMethods = setOf(
        "setImmersiveModeEnabled",
        "setImmersiveModeEnabledWithSource",
        "setSystemBarsColor",
        "saveFileFromDataUrl",
    )

    private val expectedPrivilegedMethods = setOf(
        "installApkFromUrl",
        "saveFileFromUrl",
        "getEndpoint",
        "openEndpointSettings",
        "getDataDirectory",
        "chooseDataDirectory",
        "exportDiagnosticsBundle",
        "captureHeapSnapshot",
        "startPerformanceTrace",
        "stopPerformanceTrace",
        "isPerformanceTraceRecording",
        "setDebugRecordingEnabled",
        "isDebugRecordingEnabled",
        "getNativeHealthSnapshot",
        "consumePendingRendererExit",
        "setOpenExternalLinksInBrowser",
        "setBackgroundKeepAliveEnabled",
        "setGenerationActive",
        "notifyMessageFinished",
        "notifyMessageProgress",
        "clearMessageProgressNotification",
        "pushDebugTrail",
        "writeStartupDiagnostics",
        "reloadWebView",
        "getSupportedAbis",
    )

    @Test
    fun bridge_tiers_match_approved_public_and_privileged_method_boundaries() {
        installRecordingRegistrar(supported = true)
        LukerEndpointConfig.saveCustom(context, "https://luker.example:8443")

        val activity = launchMainActivity()
        val webView = activity.findViewById<WebView>(R.id.lukerWebView)

        val publicObj = shadowOf(webView).getJavascriptInterface(LukerBridgePolicy.PUBLIC_BRIDGE_JS_NAME)
        val privilegedObj = shadowOf(webView).getJavascriptInterface(LukerBridgePolicy.PRIVILEGED_BRIDGE_JS_NAME)
        assertNotNull(publicObj)
        assertNotNull(privilegedObj)
        assertNull(shadowOf(webView).getJavascriptInterface("LukerAndroid"))

        assertEquals(expectedPublicMethods, jsInterfaceMethodNames(publicObj!!))
        assertEquals(expectedPrivilegedMethods, jsInterfaceMethodNames(privilegedObj!!))
    }

    @Test
    fun document_start_scripts_scope_privileged_secret_and_allow_same_host_http_to_https_upgrade() {
        installRecordingRegistrar(supported = true)
        LukerEndpointConfig.saveCustom(context, "http://luker.example")

        val activity = launchMainActivity()
        val secret = activity.currentPrivilegedBridgeSecret()
        assertNotNull(secret)
        assertTrue(secret!!.length >= 32)

        val publicRegs = registrations.filter { it.allowedOrigins == setOf("*") }
        val privilegedRegs = registrations.filter {
            it.allowedOrigins == setOf("http://luker.example", "https://luker.example")
        }
        assertEquals(1, publicRegs.size)
        assertEquals(1, privilegedRegs.size)
        assertFalse(publicRegs.first().script.contains(secret))
        assertFalse(publicRegs.first().script.contains("installApkFromUrl"))
        assertTrue(privilegedRegs.first().script.contains(secret))

        // HTTPS endpoints never include a downgraded HTTP origin rule.
        activity.syncPrivilegedBridgeRegistration("https://other.example")
        val nextSecret = activity.currentPrivilegedBridgeSecret()
        assertNotNull(nextSecret)
        assertNotEquals(secret, nextSecret)
        assertTrue(privilegedRegs.first().removed)
        assertTrue(registrations.any { !it.removed && it.allowedOrigins == setOf("https://other.example") })
    }

    @Test
    fun privileged_bridge_blocks_wrong_token_cross_origin_and_allows_https_upgraded_main_frame() {
        installRecordingRegistrar(supported = true)
        val appUrl = "http://luker.example"
        LukerEndpointConfig.saveCustom(context, appUrl)

        val activity = launchMainActivity()
        val webView = activity.findViewById<WebView>(R.id.lukerWebView)
        val privilegedObj = shadowOf(webView).getJavascriptInterface(LukerBridgePolicy.PRIVILEGED_BRIDGE_JS_NAME)!!
        val secret = activity.currentPrivilegedBridgeSecret()!!

        val getEndpoint = privilegedObj.javaClass.getMethod("getEndpoint", String::class.java)
        val getSupportedAbis = privilegedObj.javaClass.getMethod("getSupportedAbis", String::class.java)
        val setOpenExternally = privilegedObj.javaClass.getMethod(
            "setOpenExternalLinksInBrowser",
            String::class.java,
            Boolean::class.javaPrimitiveType,
        )
        val isDebugRecording = privilegedObj.javaClass.getMethod("isDebugRecordingEnabled", String::class.java)

        // 1. Before any navigation commits to appOrigin -> blocked even with valid secret.
        assertEquals("", getEndpoint.invoke(privilegedObj, secret))
        assertEquals("[]", getSupportedAbis.invoke(privilegedObj, secret))

        // 2. Main frame navigated to an external origin -> blocked even with valid secret.
        webView.webViewClient.onPageStarted(webView, "https://evil.example/phish", null)
        assertEquals("", getEndpoint.invoke(privilegedObj, secret))
        setOpenExternally.invoke(privilegedObj, secret, false)
        assertTrue("External page must not mutate link preference", LukerExternalLinkSettings.openExternally)

        // 3. Main frame on appOrigin, but caller lacks secret -> blocked.
        webView.webViewClient.onPageStarted(webView, "$appUrl/chat", null)
        assertEquals("", getEndpoint.invoke(privilegedObj, null))
        assertEquals("", getEndpoint.invoke(privilegedObj, "0".repeat(64)))
        setOpenExternally.invoke(privilegedObj, "wrong-token", false)
        assertTrue("Missing/invalid token must not mutate link preference", LukerExternalLinkSettings.openExternally)

        // 4. Main frame redirected from http://luker.example to https://luker.example -> allowed.
        webView.webViewClient.onPageStarted(webView, "https://luker.example/chat", null)
        val endpointJson = getEndpoint.invoke(privilegedObj, secret) as String
        assertEquals(appUrl, org.json.JSONObject(endpointJson).getString("baseUrl"))
        setOpenExternally.invoke(privilegedObj, secret, false)
        assertFalse(LukerExternalLinkSettings.openExternally)
        LukerAndroidDebugConfig.setEnabled(context, true)
        assertEquals(true, isDebugRecording.invoke(privilegedObj, secret))
    }

    @Test
    fun unsupported_document_start_script_preserves_app_origin_bridge_while_blocking_cross_origin_main_frame() {
        installRecordingRegistrar(supported = false)
        val appUrl = "http://luker.example"
        LukerEndpointConfig.saveCustom(context, appUrl)

        val activity = launchMainActivity()
        val webView = activity.findViewById<WebView>(R.id.lukerWebView)

        val legacyBridge = shadowOf(webView).getJavascriptInterface("LukerAndroid")
        assertNotNull(legacyBridge)
        assertEquals(
            expectedPublicMethods + expectedPrivilegedMethods,
            jsInterfaceMethodNames(legacyBridge!!),
        )
        assertNull(shadowOf(webView).getJavascriptInterface(LukerBridgePolicy.PRIVILEGED_BRIDGE_JS_NAME))
        assertNull(activity.currentPrivilegedBridgeSecret())

        val getEndpoint = legacyBridge.javaClass.getMethod("getEndpoint")
        // Blocked before main frame commits.
        assertEquals("", getEndpoint.invoke(legacyBridge))

        // Blocked on external main frame.
        webView.loadUrl("https://evil.example/phish")
        webView.webViewClient.onPageStarted(webView, "https://evil.example/phish", null)
        assertEquals("", getEndpoint.invoke(legacyBridge))

        // Allowed when main frame and webView.url match configured origin or its HTTPS upgrade.
        webView.loadUrl("https://luker.example/app")
        webView.webViewClient.onPageStarted(webView, "https://luker.example/app", null)
        val endpointJson = getEndpoint.invoke(legacyBridge) as String
        assertEquals(appUrl, org.json.JSONObject(endpointJson).getString("baseUrl"))
    }

    @Test
    fun bridge_policy_allows_same_host_default_port_https_upgrade_and_blocks_downgrades() {
        assertTrue(LukerBridgePolicy.isUrlMatchingAppOrigin("https://luker.example:443/api/download", "https://luker.example"))
        assertTrue(LukerBridgePolicy.isUrlMatchingAppOrigin("https://luker.example/api/download", "http://luker.example"))
        assertTrue(LukerBridgePolicy.isUrlMatchingAppOrigin("http://127.0.0.1:8001/file", "http://127.0.0.1:8001"))
        // Downgrade https -> http must always be rejected.
        assertFalse(LukerBridgePolicy.isUrlMatchingAppOrigin("http://luker.example/api/download", "https://luker.example"))
        // Explicit non-default HTTP ports must not match default HTTPS or another port.
        assertFalse(LukerBridgePolicy.isUrlMatchingAppOrigin("https://luker.example/file", "http://luker.example:8080"))
        assertFalse(LukerBridgePolicy.isUrlMatchingAppOrigin("https://luker.example:8080/file", "http://luker.example:8080"))
        assertFalse(LukerBridgePolicy.isUrlMatchingAppOrigin("http://127.0.0.1:8000/file", "http://127.0.0.1:8001"))
        assertFalse(LukerBridgePolicy.isUrlMatchingAppOrigin("https://evil.example/file", "https://luker.example"))
        assertFalse(LukerBridgePolicy.isUrlMatchingAppOrigin("file:///etc/passwd", "http://127.0.0.1:8000"))
        assertFalse(LukerBridgePolicy.isUrlMatchingAppOrigin("https://luker.example/file", ""))
    }

    @Test
    fun apk_update_policy_enforces_official_github_releases_apk_source_and_enqueues_via_download_manager() {
        val officialApkUrl = "https://github.com/funnycups/Luker/releases/download/v1.2.3/Luker-arm64-v8a.apk"
        assertTrue(LukerApkUpdatePolicy.isAllowedInitialApkUrl(officialApkUrl))
        assertTrue(
            LukerApkUpdatePolicy.isAllowedInitialApkUrl(
                "https://GITHUB.COM/FunnyCups/luker/releases/download/v1.2.3-rc1/Luker.apk",
            ),
        )
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("http://github.com/funnycups/Luker/releases/download/v1/a.apk"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com/other/Luker/releases/download/v1/a.apk"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com/funnycups/Other/releases/download/v1/a.apk"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com/funnycups/Luker/releases/download/v1/"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com/funnycups/Luker/releases/download/v1/.apk"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com/funnycups/Luker/releases/download/v1/SHA256SUMS.txt"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com/funnycups/Luker/releases/download/../../evil/repo/releases/download/v1/a.apk"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com/funnycups/Luker/releases/download/%2e%2e/a.apk"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com@evil.com/funnycups/Luker/releases/download/v1/a.apk"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://github.com:8443/funnycups/Luker/releases/download/v1/a.apk"))
        assertFalse(LukerApkUpdatePolicy.isAllowedInitialApkUrl("https://objects.githubusercontent.com/some-asset.apk"))

        // Verify installApkFromUrl rejects untrusted URLs and hands verified URLs to DownloadManager.
        installRecordingRegistrar(supported = true)
        val appUrl = "https://luker.example"
        LukerEndpointConfig.saveCustom(context, appUrl)
        val activity = launchMainActivity()
        val webView = activity.findViewById<WebView>(R.id.lukerWebView)
        webView.webViewClient.onPageStarted(webView, "$appUrl/", null)
        val privilegedObj = shadowOf(webView).getJavascriptInterface(LukerBridgePolicy.PRIVILEGED_BRIDGE_JS_NAME)!!
        val secret = activity.currentPrivilegedBridgeSecret()!!
        val installApk = privilegedObj.javaClass.getMethod(
            "installApkFromUrl",
            String::class.java,
            String::class.java,
            String::class.java,
        )
        val downloadManager = context.getSystemService(DownloadManager::class.java)
        val shadowDm = shadowOf(downloadManager)
        val beforeCount = shadowDm.requestCount

        installApk.invoke(privilegedObj, secret, "https://evil.example/Luker.apk", "Luker.apk")
        ShadowLooper.idleMainLooper()
        assertEquals(beforeCount, shadowDm.requestCount)

        installApk.invoke(privilegedObj, secret, officialApkUrl, "Luker-arm64-v8a.apk")
        ShadowLooper.idleMainLooper()
        assertEquals(beforeCount + 1, shadowDm.requestCount)
    }
}

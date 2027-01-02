// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.webkit.WebView
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.UPSIDE_DOWN_CAKE])
class LukerRemoteNotificationTest {
    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private val app: Application
        get() = context.applicationContext as Application

    private val notificationManager: NotificationManager
        get() = context.getSystemService(NotificationManager::class.java)

    private val activityControllers = mutableListOf<ActivityController<MainActivity>>()
    private val primedOriginActivities = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<MainActivity, Boolean>())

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
        primedOriginActivities.clear()
        cleanState()
    }

    private fun cleanState() {
        MainActivity.resetDocumentStartScriptRegistrar()
        LukerRuntimeManager.resetForTest()
        LukerEndpointConfig.resetToDefault(context)
        LukerEndpointStatusNotification.clear(context)
        notificationManager.cancelAll()
        shadowOf(app).clearStartedServices()
        drainStoppedServices()
        shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun installRecordingRegistrar() {
        MainActivity.documentStartScriptRegistrar = object : MainActivity.DocumentStartScriptRegistrar {
            override fun isSupported(): Boolean = true
            override fun register(
                webView: WebView,
                script: String,
                allowedOriginRules: Set<String>,
            ): () -> Unit = {}
        }
    }

    private fun drainStoppedServices() {
        while (shadowOf(app).nextStoppedService != null) {
            // Drain queued stopped service intents before assertions.
        }
    }

    private fun launchMainActivity(): ActivityController<MainActivity> {
        installRecordingRegistrar()
        val controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller)
        ShadowLooper.idleMainLooper()
        return controller
    }

    private fun invokePrivilegedBridge(
        activity: MainActivity,
        methodName: String,
        parameterTypes: Array<Class<*>>,
        vararg args: Any?,
    ) {
        val webView = activity.findViewById<WebView>(R.id.lukerWebView)
        val appUrl = LukerEndpointConfig.load(context).resolveBaseUrlOrNull()
        assertNotNull("Expected configured app URL", appUrl)
        val appOrigin = LukerExternalLinkPolicy.originOf(appUrl)
        if (activity.currentPrivilegedBridgeSecret() == null) {
            activity.syncPrivilegedBridgeRegistration(appOrigin)
        }
        val secret = activity.currentPrivilegedBridgeSecret()
        assertNotNull("Expected privileged bridge secret", secret)
        if (primedOriginActivities.add(activity)) {
            webView.webViewClient.onPageStarted(webView, appUrl, null)
        }
        val bridge = shadowOf(webView).getJavascriptInterface(LukerBridgePolicy.PRIVILEGED_BRIDGE_JS_NAME)
        assertNotNull("Expected privileged LukerAndroid JS bridge", bridge)
        val method = bridge!!.javaClass.getMethod(
            methodName,
            String::class.java,
            *parameterTypes,
        )
        method.invoke(bridge, secret, *args)
        ShadowLooper.idleMainLooper()
    }

    private fun invokeSetBackgroundKeepAlive(activity: MainActivity, enabled: Boolean) {
        invokePrivilegedBridge(
            activity,
            "setBackgroundKeepAliveEnabled",
            arrayOf(Boolean::class.javaPrimitiveType!!),
            enabled,
        )
    }

    private fun invokeSetGenerationActive(activity: MainActivity, active: Boolean) {
        invokePrivilegedBridge(
            activity,
            "setGenerationActive",
            arrayOf(Boolean::class.javaPrimitiveType!!),
            active,
        )
    }

    private fun invokeNotifyMessageProgress(activity: MainActivity, title: String?, body: String?) {
        invokePrivilegedBridge(
            activity,
            "notifyMessageProgress",
            arrayOf(String::class.java, String::class.java),
            title,
            body,
        )
    }

    private fun invokeClearMessageProgress(activity: MainActivity) {
        invokePrivilegedBridge(
            activity,
            "clearMessageProgressNotification",
            emptyArray(),
        )
    }

    private fun invokeNotifyMessageFinished(activity: MainActivity, title: String?, body: String?) {
        invokePrivilegedBridge(
            activity,
            "notifyMessageFinished",
            arrayOf(String::class.java, String::class.java),
            title,
            body,
        )
    }

    private fun notificationTexts(notification: Notification): String {
        val extras = notification.extras
        return listOfNotNull(
            extras.getCharSequence(Notification.EXTRA_TITLE)?.toString(),
            extras.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
            extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString(),
        ).joinToString("\n")
    }

    @Test
    fun endpoint_status_notification_omits_url_across_default_locale() {
        assertEndpointStatusNotificationOmitsUrl()
    }

    @Test
    @Config(qualifiers = "zh-rCN")
    fun endpoint_status_notification_omits_url_in_simplified_chinese() {
        assertEndpointStatusNotificationOmitsUrl()
    }

    @Test
    @Config(qualifiers = "b+zh+Hant")
    fun endpoint_status_notification_omits_url_in_traditional_chinese() {
        assertEndpointStatusNotificationOmitsUrl()
    }

    private fun assertEndpointStatusNotificationOmitsUrl() {
        val remoteUrl = "https://private-host.example:8443/subpath"
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        LukerEndpointConfig.saveCustom(context, remoteUrl)

        launchMainActivity()

        val statusNotification = shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID)
        assertNotNull("Expected endpoint status notification when remote keep-alive is off", statusNotification)
        val text = notificationTexts(statusNotification!!)
        assertTrue("Notification must have visible text", text.isNotBlank())
        assertFalse("Notification must not expose endpoint URL: $text", text.contains(remoteUrl))
        assertFalse("Notification must not expose endpoint host: $text", text.contains("private-host.example"))
        assertEquals(2, statusNotification.actions?.size ?: 0)
    }

    @Test
    fun remote_keep_alive_replaces_endpoint_status_notification_and_restores_when_disabled() {
        val remoteUrl = "https://remote.example.test:8443"
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        LukerEndpointConfig.saveCustom(context, remoteUrl)

        val controller = launchMainActivity()
        val activity = controller.get()

        assertNotNull(
            "Expected endpoint status notification before enabling keep-alive",
            shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID),
        )
        assertNull(
            "Foreground service should not start before enabling keep-alive",
            shadowOf(app).nextStartedService,
        )

        invokeSetBackgroundKeepAlive(activity, true)

        assertNull(
            "Endpoint status notification must be cleared while remote keep-alive is active",
            shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID),
        )
        val startedIntent = shadowOf(app).nextStartedService
        assertNotNull("Expected LukerRuntimeForegroundService to start", startedIntent)
        assertEquals(LukerRuntimeForegroundService::class.java.name, startedIntent!!.component?.className)
        assertTrue(startedIntent.getBooleanExtra("com.luker.app.extra.REMOTE_MODE", false))

        val serviceController = Robolectric.buildService(LukerRuntimeForegroundService::class.java, startedIntent)
            .create()
            .startCommand(0, 1)
        val serviceShadow = shadowOf(serviceController.get())
        assertEquals(RUNTIME_NOTIFICATION_ID, serviceShadow.lastForegroundNotificationId)
        val fgNotification = serviceShadow.lastForegroundNotification
        assertNotNull(fgNotification)
        val fgText = notificationTexts(fgNotification!!)
        assertFalse("Keep-alive notification must not expose endpoint URL: $fgText", fgText.contains(remoteUrl))
        assertFalse("Keep-alive notification must not expose endpoint host: $fgText", fgText.contains("remote.example.test"))
        assertEquals(3, fgNotification.actions?.size ?: 0)
        assertNull(
            "Endpoint status notification must remain hidden after service starts foreground",
            shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID),
        )
        serviceController.destroy()

        drainStoppedServices()
        invokeSetBackgroundKeepAlive(activity, false)

        val stoppedIntent = shadowOf(app).nextStoppedService
        assertNotNull("Expected LukerRuntimeForegroundService to stop when keep-alive is disabled", stoppedIntent)
        assertEquals(LukerRuntimeForegroundService::class.java.name, stoppedIntent!!.component?.className)
        val restored = shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID)
        assertNotNull("Expected endpoint status notification to return when keep-alive is disabled", restored)
        assertFalse(notificationTexts(restored!!).contains("remote.example.test"))
    }

    @Test
    fun granting_notification_permission_while_keep_alive_active_does_not_repost_endpoint_notification() {
        val remoteUrl = "https://perm-race.example:8443"
        LukerEndpointConfig.saveCustom(context, remoteUrl)

        val controller = launchMainActivity()
        val activity = controller.get()

        assertNull(shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID))

        val permIntentForResult = shadowOf(activity).nextStartedActivityForResult
        assertNotNull("Expected POST_NOTIFICATIONS permission request", permIntentForResult)

        invokeSetBackgroundKeepAlive(activity, true)
        assertNotNull(shadowOf(app).nextStartedService)

        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val grantResultData = Intent().apply {
            putExtra(
                "androidx.activity.result.contract.extra.PERMISSIONS",
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            )
            putExtra(
                "androidx.activity.result.contract.extra.PERMISSION_GRANT_RESULTS",
                intArrayOf(PackageManager.PERMISSION_GRANTED),
            )
        }
        assertTrue(
            "Expected notification permission callback to be dispatched",
            activity.activityResultRegistry.dispatchResult(
                permIntentForResult!!.requestCode,
                Activity.RESULT_OK,
                grantResultData,
            ),
        )
        ShadowLooper.idleMainLooper()

        assertNull(
            "Permission callback must not repost endpoint status notification while remote keep-alive is active",
            shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID),
        )
    }

    @Test
    fun granting_notification_permission_while_keep_alive_inactive_posts_endpoint_notification() {
        val remoteUrl = "https://perm-inactive.example:8443"
        LukerEndpointConfig.saveCustom(context, remoteUrl)

        val controller = launchMainActivity()
        val activity = controller.get()

        assertNull(shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID))

        val permIntentForResult = shadowOf(activity).nextStartedActivityForResult
        assertNotNull("Expected POST_NOTIFICATIONS permission request", permIntentForResult)

        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val grantResultData = Intent().apply {
            putExtra(
                "androidx.activity.result.contract.extra.PERMISSIONS",
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            )
            putExtra(
                "androidx.activity.result.contract.extra.PERMISSION_GRANT_RESULTS",
                intArrayOf(PackageManager.PERMISSION_GRANTED),
            )
        }
        assertTrue(
            "Expected notification permission callback to be dispatched",
            activity.activityResultRegistry.dispatchResult(
                permIntentForResult!!.requestCode,
                Activity.RESULT_OK,
                grantResultData,
            ),
        )
        ShadowLooper.idleMainLooper()

        val posted = shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID)
        assertNotNull("Permission callback should post endpoint notification when keep-alive is off", posted)
        assertFalse(notificationTexts(posted!!).contains("perm-inactive.example"))
    }

    @Test
    fun finishing_activity_in_remote_mode_clears_endpoint_notification_and_stops_service() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        LukerEndpointConfig.saveCustom(context, "https://finish.example:8443")

        val controller = launchMainActivity()
        val activity = controller.get()
        assertNotNull(shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID))

        drainStoppedServices()
        activity.finish()
        controller.pause().stop().destroy()
        activityControllers.remove(controller)
        ShadowLooper.idleMainLooper()

        assertNull(
            "Endpoint status notification must be cleared when finishing activity in remote mode",
            shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID),
        )
        val stoppedIntent = shadowOf(app).nextStoppedService
        assertNotNull(stoppedIntent)
        assertEquals(LukerRuntimeForegroundService::class.java.name, stoppedIntent!!.component?.className)
    }

    @Test
    fun local_default_mode_never_posts_endpoint_status_notification_when_toggling_keep_alive() {
        if (BuildConfig.IS_LITE) return

        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val controller = launchMainActivity()
        val activity = controller.get()

        shadowOf(app).clearStartedServices()
        drainStoppedServices()

        invokeSetBackgroundKeepAlive(activity, true)
        assertNull(shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID))
        assertNull(shadowOf(app).nextStartedService)

        invokeSetBackgroundKeepAlive(activity, false)
        assertNull(shadowOf(notificationManager).getNotification(ENDPOINT_STATUS_NOTIFICATION_ID))
        assertNull(shadowOf(app).nextStoppedService)
    }

    @Test
    fun message_progress_and_completion_notifications_follow_native_foreground_lifecycle() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        LukerEndpointConfig.saveCustom(context, "https://notify.example:8443")

        val controller = launchMainActivity()
        val activity = controller.get()

        // Starting generation while in foreground must defer the ongoing progress notification.
        invokeNotifyMessageProgress(activity, "Luker", "Alice: Message generation is in progress...")
        assertNull(
            "Progress notification must not display while activity is in the foreground",
            shadowOf(notificationManager).getNotification(MESSAGE_PROGRESS_NOTIFICATION_ID),
        )

        // Foreground completion must be suppressed natively without posting an alert banner.
        invokeNotifyMessageFinished(activity, "Luker", "Alice: Hello there")
        assertEquals(
            "Foreground completion must not post any message alert notification",
            0,
            messageAlertNotifications().size,
        )

        // New generation starts in foreground, then user switches to background (onPause -> onStop).
        invokeNotifyMessageProgress(activity, "Luker", "Alice: Message generation is in progress...")
        controller.pause().stop()
        ShadowLooper.idleMainLooper()

        val progressInBg = shadowOf(notificationManager).getNotification(MESSAGE_PROGRESS_NOTIFICATION_ID)
        assertNotNull("Progress notification must appear automatically on background transition", progressInBg)
        assertTrue(notificationTexts(progressInBg!!).contains("Alice: Message generation is in progress..."))

        // Returning to foreground mid-generation hides the shade progress card but keeps active state.
        controller.start().resume()
        ShadowLooper.idleMainLooper()
        assertNull(
            "Progress notification must be hidden when returning to foreground",
            shadowOf(notificationManager).getNotification(MESSAGE_PROGRESS_NOTIFICATION_ID),
        )

        // Leaving again while generation is still active re-displays the progress card.
        controller.pause().stop()
        ShadowLooper.idleMainLooper()
        assertNotNull(
            "Progress notification must re-appear if user backgrounds again before completion",
            shadowOf(notificationManager).getNotification(MESSAGE_PROGRESS_NOTIFICATION_ID),
        )

        // Consecutive background completions clear progress and post distinct alert notifications.
        invokeNotifyMessageFinished(activity, "Luker", "Alice: First reply")
        assertNull(
            "Completion must clear the ongoing progress notification",
            shadowOf(notificationManager).getNotification(MESSAGE_PROGRESS_NOTIFICATION_ID),
        )
        invokeNotifyMessageFinished(activity, "Workbench", "Task finished")

        val alertsInBg = messageAlertNotifications()
        assertEquals("Consecutive background completions must post distinct notifications", 2, alertsInBg.size)

        // Returning to foreground clears all delivered message completion notifications.
        controller.start().resume()
        ShadowLooper.idleMainLooper()
        assertEquals(
            "Resuming the activity must clear delivered message completion notifications",
            0,
            messageAlertNotifications().size,
        )

        // Explicit clear cancels progress state so subsequent background transitions post nothing.
        invokeNotifyMessageProgress(activity, "Luker", "Alice: Thinking...")
        invokeClearMessageProgress(activity)
        controller.pause().stop()
        ShadowLooper.idleMainLooper()
        assertNull(shadowOf(notificationManager).getNotification(MESSAGE_PROGRESS_NOTIFICATION_ID))
    }

    @Test
    fun forced_webview_visible_runs_only_while_stopped_with_active_generation_and_restores_gone_on_release() {
        LukerEndpointConfig.saveCustom(context, "https://keepalive-vis.example:8443")

        val controller = launchMainActivity()
        val activity = controller.get()
        val webView = activity.findViewById<WebView>(R.id.lukerWebView)

        val dispatchedVisibilities = mutableListOf<Int>()
        webView.addView(object : android.view.View(activity) {
            override fun onWindowVisibilityChanged(visibility: Int) {
                super.onWindowVisibilityChanged(visibility)
                dispatchedVisibilities.add(visibility)
            }
        })
        dispatchedVisibilities.clear()

        invokeSetBackgroundKeepAlive(activity, true)

        // Losing window focus while still resumed (e.g. pulling down notification shade) must not force VISIBLE.
        activity.onWindowFocusChanged(false)
        ShadowLooper.runUiThreadTasksIncludingDelayedTasks()
        assertTrue(
            "Window focus loss in foreground must not dispatch forced WebView visibility: $dispatchedVisibilities",
            dispatchedVisibilities.isEmpty(),
        )

        // Stopping in background while idle (generationActive == false) must not force VISIBLE.
        controller.pause().stop()
        dispatchedVisibilities.clear()
        ShadowLooper.runUiThreadTasksIncludingDelayedTasks()
        assertFalse(
            "Idle background state without active generation must not force View.VISIBLE: $dispatchedVisibilities",
            dispatchedVisibilities.contains(android.view.View.VISIBLE),
        )

        // Activating generation while stopped in background forces View.VISIBLE, and releasing restores View.GONE.
        invokeSetGenerationActive(activity, true)
        dispatchedVisibilities.clear()
        ShadowLooper.runUiThreadTasksIncludingDelayedTasks()
        assertTrue(
            "Active generation while stopped must force View.VISIBLE: $dispatchedVisibilities",
            dispatchedVisibilities.contains(android.view.View.VISIBLE),
        )

        dispatchedVisibilities.clear()
        invokeSetGenerationActive(activity, false)
        ShadowLooper.runUiThreadTasksIncludingDelayedTasks()
        assertTrue(
            "Releasing generation while still stopped must restore View.GONE: $dispatchedVisibilities",
            dispatchedVisibilities.contains(android.view.View.GONE),
        )
    }

    private fun messageAlertNotifications(): List<Notification> {
        return shadowOf(notificationManager).allNotifications.filter {
            it.channelId == MESSAGE_ALERT_CHANNEL_ID
        }
    }

    companion object {
        private const val RUNTIME_NOTIFICATION_ID = 1001
        private const val ENDPOINT_STATUS_NOTIFICATION_ID = 1003
        private const val MESSAGE_PROGRESS_NOTIFICATION_ID = 12002
        private const val MESSAGE_ALERT_CHANNEL_ID = "luker_message_alerts_v1"
    }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.UPSIDE_DOWN_CAKE])
class LukerRestartProcessGuardTest {

    private val app: LukerApplication
        get() = ApplicationProvider.getApplicationContext()

    private val context: Context
        get() = app

    @Before
    fun setUp() {
        LukerApplication.isRestartProcessOverride = null
        LukerDebugTrail.resetForTest()
        LukerAndroidDebugConfig.setEnabled(context, false)
    }

    @After
    fun tearDown() {
        LukerApplication.isRestartProcessOverride = null
        LukerAndroidDebugConfig.setEnabled(context, false)
        LukerDebugTrail.resetForTest()
    }

    @Test
    fun is_restart_process_name_matches_restart_suffix_only() {
        assertEquals(":restart", LukerRestartActivity.RESTART_PROCESS_SUFFIX)
        assertTrue(LukerRestartActivity.isRestartProcessName("com.luker.app:restart"))
        assertTrue(LukerRestartActivity.isRestartProcessName("com.luker.app.lite:restart"))
        assertFalse(LukerRestartActivity.isRestartProcessName("com.luker.app"))
        assertFalse(LukerRestartActivity.isRestartProcessName("com.luker.app:restart2"))
        assertFalse(LukerRestartActivity.isRestartProcessName(""))
        assertFalse(LukerRestartActivity.isRestartProcessName(null))
    }

    @Test
    fun process_name_from_activity_manager_matches_current_pid_and_detects_restart_suffix() {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        shadowOf(am).setProcesses(
            listOf(
                ActivityManager.RunningAppProcessInfo(
                    context.packageName,
                    Process.myPid() + 1,
                    null,
                ),
                ActivityManager.RunningAppProcessInfo(
                    "${context.packageName}:restart",
                    Process.myPid(),
                    null,
                ),
            ),
        )
        val restartProcess = LukerRestartActivity.processNameFromActivityManager(context)
        assertEquals("${context.packageName}:restart", restartProcess)
        assertTrue(LukerRestartActivity.isRestartProcessName(restartProcess))

        shadowOf(am).setProcesses(
            listOf(
                ActivityManager.RunningAppProcessInfo(
                    context.packageName,
                    Process.myPid(),
                    null,
                ),
            ),
        )
        val mainProcess = LukerRestartActivity.processNameFromActivityManager(context)
        assertEquals(context.packageName, mainProcess)
        assertFalse(LukerRestartActivity.isRestartProcessName(mainProcess))
        assertFalse(LukerRestartActivity.isRestartProcess(context))
    }

    @Test
    fun application_on_create_returns_early_when_restart_process_override_is_true() {
        LukerApplication.isRestartProcessOverride = true
        LukerAndroidDebugConfig.setEnabled(context, true)

        app.onCreate()

        val trail = LukerDebugTrail.dumpAll()
        assertFalse(trail, trail.contains("state=arm"))
        assertFalse(trail, trail.contains("process onCreate"))
        assertFalse(trail, trail.contains("cdp-collector"))
        assertEquals("", LukerDebugTrail.readPersisted())

        LukerApplication.isRestartProcessOverride = null
        app.onCreate()
        val normalTrail = LukerDebugTrail.dumpAll()
        assertTrue(normalTrail, normalTrail.contains("state=arm debug-enabled=true"))
        assertTrue(normalTrail, normalTrail.contains("process onCreate"))
    }

    @Test
    fun trigger_restart_stops_foreground_service_starts_trampoline_and_finishes_activity() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()

        LukerRestartActivity.triggerRestart(activity)

        val stoppedService = shadowOf(app as Application).nextStoppedService
        assertNotNull(stoppedService)
        assertEquals(
            LukerRuntimeForegroundService::class.java.name,
            stoppedService.component?.className,
        )

        val startedIntent = shadowOf(activity).nextStartedActivity
        assertNotNull(startedIntent)
        assertEquals(
            LukerRestartActivity::class.java.name,
            startedIntent.component?.className,
        )
        assertTrue((startedIntent.flags and Intent.FLAG_ACTIVITY_NEW_TASK) != 0)
        assertEquals(
            Process.myPid(),
            startedIntent.getIntExtra(LukerRestartActivity.EXTRA_TARGET_PID, -1),
        )
        assertTrue(activity.isFinishing)
    }

    @Test
    fun manifest_declares_restart_process_storage_permissions_and_backup_rules() {
        val activityInfo = context.packageManager.getActivityInfo(
            ComponentName(context, LukerRestartActivity::class.java),
            0,
        )
        assertFalse(activityInfo.exported)
        assertEquals("${context.packageName}:restart", activityInfo.processName)

        @Suppress("DEPRECATION")
        val pkgInfo = context.packageManager.getPackageInfo(
            context.packageName,
            PackageManager.GET_PERMISSIONS,
        )
        val permissions = pkgInfo.requestedPermissions?.toSet().orEmpty()
        assertTrue(permissions.contains(Manifest.permission.MANAGE_EXTERNAL_STORAGE))
        assertFalse(permissions.contains(Manifest.permission.READ_EXTERNAL_STORAGE))
        assertFalse(permissions.contains(Manifest.permission.WRITE_EXTERNAL_STORAGE))

        val backupXml = context.resources.getXml(R.xml.backup_rules)
        backupXml.use { parser ->
            val excludedPaths = collectExcludedFilePaths(parser)
            assertTrue(excludedPaths.contains("data-location.json"))
            assertTrue(excludedPaths.contains("luker-runtime"))
        }

        val extractionXml = context.resources.getXml(R.xml.data_extraction_rules)
        extractionXml.use { parser ->
            val excludedPaths = collectExcludedFilePaths(parser)
            assertTrue(excludedPaths.count { it == "data-location.json" } >= 2)
            assertTrue(excludedPaths.count { it == "luker-runtime" } >= 2)
        }
    }

    @Test
    @Config(sdk = [Build.VERSION_CODES.Q])
    fun manifest_requests_legacy_storage_permissions_up_to_sdk_29() {
        @Suppress("DEPRECATION")
        val pkgInfo = context.packageManager.getPackageInfo(
            context.packageName,
            PackageManager.GET_PERMISSIONS,
        )
        val permissions = pkgInfo.requestedPermissions?.toSet().orEmpty()
        assertTrue(permissions.contains(Manifest.permission.READ_EXTERNAL_STORAGE))
        assertTrue(permissions.contains(Manifest.permission.WRITE_EXTERNAL_STORAGE))
    }

    private fun collectExcludedFilePaths(parser: android.content.res.XmlResourceParser): List<String> {
        val paths = mutableListOf<String>()
        var event = parser.eventType
        while (event != org.xmlpull.v1.XmlPullParser.END_DOCUMENT) {
            if (event == org.xmlpull.v1.XmlPullParser.START_TAG && parser.name == "exclude") {
                val domain = parser.getAttributeValue(null, "domain")
                val path = parser.getAttributeValue(null, "path")
                if (domain == "file" && path != null) {
                    paths.add(path)
                }
            }
            event = parser.next()
        }
        return paths
    }
}

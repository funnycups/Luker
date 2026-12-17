// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.Manifest
import android.app.Activity
import android.app.AppOpsManager
import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Process
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.Button
import android.widget.RadioButton
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.test.core.app.ApplicationProvider
import java.io.File
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowDialog
import org.robolectric.shadows.ShadowLooper

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.UPSIDE_DOWN_CAKE])
class MainActivityDataLocationTest {

    @get:Rule
    val temp = TemporaryFolder()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private val activityControllers = mutableListOf<ActivityController<MainActivity>>()
    private val externalDirsToClean = mutableListOf<File>()

    @Before
    fun setUp() {
        cleanState()
    }

    @After
    fun tearDown() {
        runCatching {
            shadowOf(context.applicationContext as Application).checkActivities(false)
        }
        for (controller in activityControllers.reversed()) {
            runCatching { controller.pause().stop().destroy() }
        }
        activityControllers.clear()
        for (dir in externalDirsToClean) {
            runCatching { dir.deleteRecursively() }
        }
        externalDirsToClean.clear()
        cleanState()
    }

    private fun cleanState() {
        ShadowDialog.reset()
        LukerRuntimeManager.resetForTest()
        LukerEndpointConfig.resetToDefault(context)
        LukerDataLocation.clearPendingPickerFlow(context)
        LukerDataLocation.pointerFile(context).delete()
        LukerDataLocation.defaultDataRoot(context).deleteRecursively()
        File(context.filesDir, "luker-data").deleteRecursively()
        File(context.filesDir, "luker-runtime").deleteRecursively()
        context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
            .edit()
            .clear()
            .commit()
        setManageExternalStorageAllowed(false)
    }

    private fun setManageExternalStorageAllowed(allowed: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return
        }
        val appOps = context.getSystemService(AppOpsManager::class.java)
        shadowOf(appOps).setMode(
            "android:manage_external_storage",
            Process.myUid(),
            context.packageName,
            if (allowed) AppOpsManager.MODE_ALLOWED else AppOpsManager.MODE_DEFAULT,
        )
    }

    private fun launchMainActivity(): MainActivity {
        val controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller)
        ShadowLooper.idleMainLooper()
        return controller.get()
    }

    private fun recreateMainActivity(savedState: Bundle): MainActivity {
        val controller = Robolectric.buildActivity(MainActivity::class.java).setup(savedState)
        activityControllers.add(controller)
        ShadowLooper.idleMainLooper()
        return controller.get()
    }

    private fun waitForLatestDialog(timeoutMs: Long = 3000L): AlertDialog {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            ShadowLooper.idleMainLooper()
            val dialog = ShadowDialog.getLatestDialog() as? AlertDialog
            if (dialog != null && dialog.isShowing) {
                return dialog
            }
            Thread.sleep(15)
        }
        ShadowLooper.idleMainLooper()
        val dialog = ShadowDialog.getLatestDialog() as? AlertDialog
        assertNotNull("Expected an AlertDialog to be shown", dialog)
        return dialog!!
    }

    private fun collectAllTexts(root: View): List<String> {
        val texts = mutableListOf<String>()
        if (root is TextView) {
            root.text?.toString()?.takeIf { it.isNotBlank() }?.let(texts::add)
        }
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) {
                texts.addAll(collectAllTexts(root.getChildAt(i)))
            }
        }
        return texts
    }

    private fun makePrimaryTreeUri(relativePath: String): Uri {
        val encoded = Uri.encode("primary:$relativePath")
        return Uri.parse("content://com.android.externalstorage.documents/tree/$encoded")
    }

    private fun createPrimaryFolder(relativePath: String): File {
        val primaryRoot = Environment.getExternalStorageDirectory()
        primaryRoot.mkdirs()
        val folder = File(primaryRoot, relativePath).apply { mkdirs() }
        externalDirsToClean.add(folder)
        return folder
    }

    @Test
    fun build_data_directory_bridge_json_handles_lite_remote_and_full_local_modes() {
        val liteJson = JSONObject(
            MainActivity.buildDataDirectoryBridgeJson(
                context,
                LukerEndpointConfig.Selection(customBaseUrl = null, isLite = true),
            ),
        )
        assertFalse(liteJson.getBoolean("usesLocalRuntime"))
        assertFalse(liteJson.getBoolean("canChoose"))
        assertFalse(liteJson.getBoolean("canOpen"))

        val remoteJson = JSONObject(
            MainActivity.buildDataDirectoryBridgeJson(
                context,
                LukerEndpointConfig.Selection(customBaseUrl = "https://luker.example.com", isLite = false),
            ),
        )
        assertFalse(remoteJson.getBoolean("usesLocalRuntime"))
        assertFalse(remoteJson.getBoolean("canChoose"))
        assertFalse(remoteJson.getBoolean("canOpen"))

        val fullDefaultJson = JSONObject(
            MainActivity.buildDataDirectoryBridgeJson(
                context,
                LukerEndpointConfig.Selection(customBaseUrl = null, isLite = false),
            ),
        )
        val expectedDefault = LukerDataLocation.defaultDataRoot(context).absolutePath
        assertEquals(expectedDefault, fullDefaultJson.getString("path"))
        assertEquals(expectedDefault, fullDefaultJson.getString("defaultPath"))
        assertFalse(fullDefaultJson.getBoolean("isCustom"))
        assertTrue(fullDefaultJson.getBoolean("usesLocalRuntime"))
        assertTrue(fullDefaultJson.getBoolean("canChoose"))
        assertFalse(fullDefaultJson.getBoolean("canOpen"))

        val customDir = temp.newFolder("custom-bridge")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = customDir.absolutePath),
        )
        val fullCustomJson = JSONObject(
            MainActivity.buildDataDirectoryBridgeJson(
                context,
                LukerEndpointConfig.Selection(customBaseUrl = null, isLite = false),
            ),
        )
        assertEquals(customDir.absolutePath, fullCustomJson.getString("path"))
        assertEquals(expectedDefault, fullCustomJson.getString("defaultPath"))
        assertTrue(fullCustomJson.getBoolean("isCustom"))
        assertTrue(fullCustomJson.getBoolean("usesLocalRuntime"))
        assertTrue(fullCustomJson.getBoolean("canChoose"))
        assertFalse(fullCustomJson.getBoolean("canOpen"))
    }

    @Test
    fun build_data_directory_result_script_emits_expected_custom_event_payloads() {
        val restartingScript = MainActivity.buildDataDirectoryResultScript(restarting = true)
        assertTrue(restartingScript.contains("luker:data-directory-result"))
        assertTrue(restartingScript.contains("new CustomEvent('luker:data-directory-result'"))
        assertTrue(restartingScript.contains("\"restarting\":true"))

        val canceledScript = MainActivity.buildDataDirectoryResultScript(canceled = true)
        assertTrue(canceledScript.contains("luker:data-directory-result"))
        assertTrue(canceledScript.contains("\"canceled\":true"))

        val errorScript = MainActivity.buildDataDirectoryResultScript(error = "Failed \"quote\"")
        assertTrue(errorScript.contains("luker:data-directory-result"))
        assertTrue(errorScript.contains("\"error\":\"Failed \\\"quote\\\"\""))
    }

    @Test
    fun decide_boot_action_covers_all_seven_boot_gate_branches() {
        val sandbox = temp.newFolder("gate")
        val defaultRoot = File(sandbox, "default/luker-data")
        val customRoot = File(sandbox, "custom/Luker")
        val targetRoot = File(sandbox, "custom/LukerNext")
        val pointer = File(sandbox, LukerDataLocation.POINTER_FILE_NAME)

        val defaultResolved = LukerDataLocation.ResolvedLocation(
            activeDataRoot = defaultRoot,
            defaultDataRoot = defaultRoot,
            pointerFile = pointer,
            state = null,
            error = null,
        )

        assertEquals(
            BootAction.SkipLocalDataGate,
            MainActivity.decideBootAction(
                isLite = true,
                usesDefaultLocalRuntime = false,
                location = defaultResolved,
                needsFirstRun = true,
                pendingPickerFlow = null,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = true,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
            ),
        )
        assertEquals(
            BootAction.SkipLocalDataGate,
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = false,
                location = defaultResolved,
                needsFirstRun = true,
                pendingPickerFlow = null,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = true,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
            ),
        )

        val pointerError = LukerDataLocation.LocationError.PointerInvalid(pointer.absolutePath, "bad json")
        val corruptResolved = defaultResolved.copy(error = pointerError)
        assertEquals(
            BootAction.ShowRecovery(RecoveryKind.PointerInvalid(pointerError)),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = corruptResolved,
                needsFirstRun = false,
                pendingPickerFlow = LukerDataLocation.PendingPickerFlow.FIRST_RUN,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = true,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
            ),
        )

        val pendingState = LukerDataLocation.PointerState(
            dataRoot = defaultRoot.absolutePath,
            pendingMoveTo = targetRoot.absolutePath,
            pendingMoveToIdentity = "unix:1:2",
        )
        val pendingResolved = defaultResolved.copy(state = pendingState)
        assertEquals(
            BootAction.RunPendingMove(defaultRoot, targetRoot, "unix:1:2"),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = pendingResolved,
                needsFirstRun = false,
                pendingPickerFlow = null,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = true,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
                canKeepPreviousOnPendingMove = true,
            ),
        )
        assertEquals(
            BootAction.ShowPendingMovePermissionRecovery(defaultRoot, targetRoot, canKeepPrevious = true),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = pendingResolved,
                needsFirstRun = false,
                pendingPickerFlow = null,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = false,
                hasExternalStoragePermission = false,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
                canKeepPreviousOnPendingMove = true,
            ),
        )

        assertEquals(
            BootAction.ShowFirstRun(preselectCustom = false, autoLaunchPicker = false),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = defaultResolved,
                needsFirstRun = true,
                pendingPickerFlow = null,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = false,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
            ),
        )

        assertEquals(
            BootAction.ShowFirstRun(preselectCustom = true, autoLaunchPicker = true),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = defaultResolved,
                needsFirstRun = true,
                pendingPickerFlow = LukerDataLocation.PendingPickerFlow.FIRST_RUN,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = true,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
            ),
        )

        val activeCustomResolved = defaultResolved.copy(
            activeDataRoot = customRoot,
            state = LukerDataLocation.PointerState(dataRoot = customRoot.absolutePath),
        )
        assertEquals(
            BootAction.ResumeChangePicker(customRoot),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = activeCustomResolved,
                needsFirstRun = false,
                pendingPickerFlow = LukerDataLocation.PendingPickerFlow.CHANGE,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = true,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
            ),
        )

        assertEquals(
            BootAction.ProceedToBoot(defaultRoot),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = defaultResolved,
                needsFirstRun = false,
                pendingPickerFlow = LukerDataLocation.PendingPickerFlow.CHANGE,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = false,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
            ),
        )

        assertEquals(
            BootAction.ShowRecovery(RecoveryKind.PermissionMissing(customRoot)),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = activeCustomResolved,
                needsFirstRun = false,
                pendingPickerFlow = null,
                hasPermissionForActiveRoot = false,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = false,
                activeDirectoryStatus = DirectoryAccessStatus.Ok,
            ),
        )

        assertEquals(
            BootAction.ShowRecovery(RecoveryKind.DirectoryUnavailable(customRoot, DirectoryAccessStatus.Missing)),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = activeCustomResolved,
                needsFirstRun = false,
                pendingPickerFlow = null,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = true,
                activeDirectoryStatus = DirectoryAccessStatus.Missing,
            ),
        )
        assertEquals(
            BootAction.ShowRecovery(RecoveryKind.DirectoryUnavailable(customRoot, DirectoryAccessStatus.NotWritable)),
            MainActivity.decideBootAction(
                isLite = false,
                usesDefaultLocalRuntime = true,
                location = activeCustomResolved,
                needsFirstRun = false,
                pendingPickerFlow = null,
                hasPermissionForActiveRoot = true,
                hasPermissionForPendingMoveTo = true,
                hasExternalStoragePermission = true,
                activeDirectoryStatus = DirectoryAccessStatus.NotWritable,
            ),
        )
    }

    @Test
    fun fresh_full_launch_renders_first_run_without_recommended_label_or_watchdog_and_back_exits_cleanly() {
        val activity = launchMainActivity()
        if (BuildConfig.IS_LITE) {
            assertEquals(View.GONE, activity.findViewById<View>(R.id.firstRunOverlay).visibility)
            return
        }

        val firstRunOverlay = activity.findViewById<View>(R.id.firstRunOverlay)
        val privateRadio = activity.findViewById<RadioButton>(R.id.firstRunPrivateRadio)
        val customRadio = activity.findViewById<RadioButton>(R.id.firstRunCustomRadio)
        val customCard = activity.findViewById<View>(R.id.firstRunCustomCard)
        val privateCard = activity.findViewById<View>(R.id.firstRunPrivateCard)
        val startButton = activity.findViewById<Button>(R.id.firstRunStartButton)
        val chooseButton = activity.findViewById<Button>(R.id.firstRunChooseFolderButton)

        assertEquals(View.VISIBLE, firstRunOverlay.visibility)
        assertEquals(View.GONE, activity.findViewById<View>(R.id.locationRecoveryOverlay).visibility)
        assertTrue(privateRadio.isChecked)
        assertFalse(customRadio.isChecked)
        assertTrue(startButton.isEnabled)

        val allTexts = collectAllTexts(firstRunOverlay).joinToString("\n")
        assertFalse("Must not contain Recommended badge", allTexts.contains("Recommended", ignoreCase = true))
        assertFalse("Must not contain 推荐 badge", allTexts.contains("推荐"))
        assertFalse("Must not contain 推薦 badge", allTexts.contains("推薦"))

        customCard.performClick()
        ShadowLooper.idleMainLooper()
        assertFalse(privateRadio.isChecked)
        assertTrue(customRadio.isChecked)
        assertFalse(startButton.isEnabled)

        chooseButton.performClick()
        ShadowLooper.idleMainLooper()
        val rationaleDialog = ShadowDialog.getLatestDialog() as? AlertDialog
        assertNotNull(rationaleDialog)
        val messageView = rationaleDialog!!.findViewById<TextView>(android.R.id.message)
        val rationaleText = messageView?.text?.toString().orEmpty()
        assertTrue(rationaleText.isNotBlank())
        assertFalse(rationaleText.contains("restart", ignoreCase = true))
        assertFalse(rationaleText.contains("重启"))
        assertFalse(rationaleText.contains("重啟"))
        rationaleDialog.dismiss()
        ShadowLooper.idleMainLooper()

        privateCard.performClick()
        ShadowLooper.idleMainLooper()
        assertTrue(privateRadio.isChecked)
        assertTrue(startButton.isEnabled)

        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))

        activity.onBackPressedDispatcher.onBackPressed()
        ShadowLooper.idleMainLooper()
        assertTrue(activity.isFinishing)
        assertFalse(LukerDataLocation.pointerFile(context).exists())
        assertFalse(LukerDataLocation.defaultDataRoot(context).exists())
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))
    }

    @Test
    @Config(qualifiers = "zh-rCN")
    fun chinese_first_run_overlay_renders_localized_copy_without_recommended_badge() {
        val activity = launchMainActivity()
        if (BuildConfig.IS_LITE) return

        val firstRunOverlay = activity.findViewById<View>(R.id.firstRunOverlay)
        assertEquals(View.VISIBLE, firstRunOverlay.visibility)
        val allTexts = collectAllTexts(firstRunOverlay).joinToString("\n")
        assertTrue(allTexts.contains("应用私有目录"))
        assertTrue(allTexts.contains("自定义目录"))
        assertFalse(allTexts.contains("推荐"))
        assertFalse(allTexts.contains("推薦"))
        assertFalse(allTexts.contains("Recommended", ignoreCase = true))
    }

    @Test
    @Config(qualifiers = "b+zh+Hant")
    fun traditional_chinese_first_run_overlay_renders_localized_copy_without_recommended_badge() {
        val activity = launchMainActivity()
        if (BuildConfig.IS_LITE) return

        val firstRunOverlay = activity.findViewById<View>(R.id.firstRunOverlay)
        assertEquals(View.VISIBLE, firstRunOverlay.visibility)
        val allTexts = collectAllTexts(firstRunOverlay).joinToString("\n")
        assertTrue(allTexts.contains("應用程式私有目錄"))
        assertTrue(allTexts.contains("自訂目錄"))
        assertFalse(allTexts.contains("推荐"))
        assertFalse(allTexts.contains("推薦"))
        assertFalse(allTexts.contains("Recommended", ignoreCase = true))
    }

    @Test
    fun first_run_private_selection_writes_pointer_and_starts_boot() {
        if (BuildConfig.IS_LITE) return

        val activity = launchMainActivity()
        val firstRunOverlay = activity.findViewById<View>(R.id.firstRunOverlay)
        val startButton = activity.findViewById<Button>(R.id.firstRunStartButton)
        assertEquals(View.VISIBLE, firstRunOverlay.visibility)

        startButton.performClick()
        ShadowLooper.idleMainLooper()

        val expectedDefault = LukerDataLocation.defaultDataRoot(context)
        val state = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(state)
        assertEquals(expectedDefault.absolutePath, state!!.dataRoot)
        assertTrue(expectedDefault.isDirectory)
        assertFalse(File(expectedDefault, LukerDataLocation.NO_MEDIA_FILE_NAME).exists())
        assertEquals(View.GONE, firstRunOverlay.visibility)
    }

    @Test
    fun first_run_custom_folder_permission_rationale_saf_adopt_and_start_writes_custom_pointer_with_nomedia() {
        if (BuildConfig.IS_LITE) return

        val existingCustom = createPrimaryFolder("Documents/LukerExisting").apply {
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        val activity = launchMainActivity()

        activity.findViewById<View>(R.id.firstRunCustomCard).performClick()
        ShadowLooper.idleMainLooper()
        activity.findViewById<Button>(R.id.firstRunChooseFolderButton).performClick()
        ShadowLooper.idleMainLooper()

        val rationale = ShadowDialog.getLatestDialog() as AlertDialog
        rationale.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        // Pending flow persisted before Settings launch, foreground service not stopped
        assertEquals(
            LukerDataLocation.PendingPickerFlow.FIRST_RUN,
            LukerDataLocation.consumePendingPickerFlow(context),
        )
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.FIRST_RUN)

        val permIntentForResult = shadowOf(activity).nextStartedActivityForResult
        assertNotNull(permIntentForResult)
        assertEquals(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, permIntentForResult.intent.action)
        assertNull(shadowOf(activity.application as Application).nextStoppedService)

        // Simulate user granting permission in Settings and returning
        setManageExternalStorageAllowed(true)
        shadowOf(activity).receiveResult(permIntentForResult.intent, Activity.RESULT_OK, null)
        ShadowLooper.idleMainLooper()

        assertNull(LukerDataLocation.consumePendingPickerFlow(context))

        val safIntentForResult = shadowOf(activity).nextStartedActivityForResult
        assertNotNull(safIntentForResult)
        assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, safIntentForResult.intent.action)

        // First test selecting a forbidden top-level system folder -> inline error, Start disabled
        val systemFolder = createPrimaryFolder("Documents")
        assertTrue(systemFolder.isDirectory)
        val invalidResult = Intent().setData(makePrimaryTreeUri("Documents"))
        shadowOf(activity).receiveResult(safIntentForResult.intent, Activity.RESULT_OK, invalidResult)
        ShadowLooper.idleMainLooper()

        val startButton = activity.findViewById<Button>(R.id.firstRunStartButton)
        assertFalse(startButton.isEnabled)
        assertEquals(
            activity.getString(R.string.data_location_error_system_folder),
            activity.findViewById<TextView>(R.id.firstRunCustomStatusBanner).text.toString(),
        )

        // Now choose existing Luker folder -> Adopt highlight banner, Start enabled
        activity.findViewById<Button>(R.id.firstRunChooseFolderButton).performClick()
        ShadowLooper.idleMainLooper()
        val secondSaf = shadowOf(activity).nextStartedActivityForResult
        assertNotNull(secondSaf)
        shadowOf(activity).receiveResult(
            secondSaf.intent,
            Activity.RESULT_OK,
            Intent().setData(makePrimaryTreeUri("Documents/LukerExisting")),
        )
        ShadowLooper.idleMainLooper()

        assertTrue(startButton.isEnabled)
        assertEquals(
            existingCustom.absolutePath,
            activity.findViewById<TextView>(R.id.firstRunCustomPathText).text.toString(),
        )
        assertEquals(
            activity.getString(R.string.first_run_custom_adopt_notice),
            activity.findViewById<TextView>(R.id.firstRunCustomStatusBanner).text.toString(),
        )

        startButton.performClick()
        ShadowLooper.idleMainLooper()

        val saved = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(saved)
        assertEquals(existingCustom.absolutePath, saved!!.dataRoot)
        assertTrue(File(existingCustom, LukerDataLocation.NO_MEDIA_FILE_NAME).isFile)
    }

    @Test
    fun manage_storage_permission_falls_back_to_all_files_settings_when_app_scoped_settings_absent() {
        if (BuildConfig.IS_LITE) return

        val activity = launchMainActivity()
        val app = context.applicationContext as Application
        val pm = context.packageManager
        val shadowPm = shadowOf(pm)
        val fallbackActivity = ComponentName("com.android.settings", "com.android.settings.AllFilesActivity")
        shadowPm.addActivityIfNotPresent(fallbackActivity)
        shadowPm.addIntentFilterForActivity(
            fallbackActivity,
            IntentFilter(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION).apply {
                addCategory(Intent.CATEGORY_DEFAULT)
            },
        )
        val safActivity = ComponentName("com.android.documentsui", "com.android.documentsui.PickerActivity")
        shadowPm.addActivityIfNotPresent(safActivity)
        shadowPm.addIntentFilterForActivity(
            safActivity,
            IntentFilter(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                addCategory(Intent.CATEGORY_DEFAULT)
            },
        )
        shadowOf(app).checkActivities(true)

        activity.findViewById<View>(R.id.firstRunCustomCard).performClick()
        ShadowLooper.idleMainLooper()
        activity.findViewById<Button>(R.id.firstRunChooseFolderButton).performClick()
        ShadowLooper.idleMainLooper()

        val rationale = ShadowDialog.getLatestDialog() as AlertDialog
        rationale.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        val launched = shadowOf(activity).nextStartedActivityForResult
        assertNotNull(launched)
        assertEquals(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION, launched.intent.action)
    }

    @Test
    @Config(sdk = [Build.VERSION_CODES.Q])
    fun api_29_requests_legacy_read_and_write_storage_permissions() {
        if (BuildConfig.IS_LITE) return

        val activity = launchMainActivity()
        activity.findViewById<View>(R.id.firstRunCustomCard).performClick()
        ShadowLooper.idleMainLooper()
        activity.findViewById<Button>(R.id.firstRunChooseFolderButton).performClick()
        ShadowLooper.idleMainLooper()

        val rationale = ShadowDialog.getLatestDialog() as AlertDialog
        rationale.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        val requested = shadowOf(activity).lastRequestedPermission?.requestedPermissions
            ?: shadowOf(activity).nextStartedActivityForResult?.intent?.getStringArrayExtra(
                "androidx.activity.result.contract.extra.PERMISSIONS",
            )
        assertNotNull(requested)
        assertEquals(
            setOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE),
            requested!!.toSet(),
        )
    }

    @Test
    fun remote_endpoint_skips_first_run_and_recovery_even_with_corrupt_pointer() {
        LukerEndpointConfig.saveCustom(context, "https://remote.luker.test:8443")
        LukerDataLocation.pointerFile(context).apply {
            parentFile?.mkdirs()
            writeText("{corrupt")
        }

        val activity = launchMainActivity()

        assertEquals(View.GONE, activity.findViewById<View>(R.id.firstRunOverlay).visibility)
        assertEquals(View.GONE, activity.findViewById<View>(R.id.locationRecoveryOverlay).visibility)
        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))
    }

    @Test
    fun resumed_first_run_with_permission_preselects_custom_and_launches_saf_picker() {
        if (BuildConfig.IS_LITE) return
        setManageExternalStorageAllowed(true)
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.FIRST_RUN)

        val activity = launchMainActivity()

        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.firstRunOverlay).visibility)
        assertFalse(activity.findViewById<RadioButton>(R.id.firstRunPrivateRadio).isChecked)
        assertTrue(activity.findViewById<RadioButton>(R.id.firstRunCustomRadio).isChecked)

        val launchedIntent = shadowOf(activity).nextStartedActivity
        assertNotNull(launchedIntent)
        assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, launchedIntent.action)
        assertNull(LukerDataLocation.consumePendingPickerFlow(context))
    }

    @Test
    fun resumed_change_flow_launches_saf_without_watchdog_and_cancel_boots_existing_root() {
        if (BuildConfig.IS_LITE) return

        val defaultRoot = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = defaultRoot.absolutePath),
        )
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.CHANGE)
        setManageExternalStorageAllowed(true)

        val activity = launchMainActivity()

        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))

        val safIntentForResult = shadowOf(activity).nextStartedActivityForResult
        assertNotNull(safIntentForResult)
        assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, safIntentForResult.intent.action)

        // Cancel SAF picker -> continues to Step 6 & arms watchdog for existing activeDataRoot
        shadowOf(activity).receiveResult(safIntentForResult.intent, Activity.RESULT_CANCELED, null)
        ShadowLooper.idleMainLooper()

        assertTrue(watchdogPrefs.getLong("boot_in_progress_at_millis", 0L) > 0L)
    }

    @Test
    fun corrupt_pointer_recovery_offers_custom_and_private_storage_escape() {
        if (BuildConfig.IS_LITE) return

        LukerDataLocation.pointerFile(context).apply {
            parentFile?.mkdirs()
            writeText("{corrupt")
        }

        val activity = launchMainActivity()

        val recoveryOverlay = activity.findViewById<View>(R.id.locationRecoveryOverlay)
        assertEquals(View.VISIBLE, recoveryOverlay.visibility)
        assertEquals(View.GONE, activity.findViewById<View>(R.id.recoveryGrantPermissionButton).visibility)
        assertEquals(View.GONE, activity.findViewById<View>(R.id.recoveryRetryButton).visibility)
        assertEquals(View.GONE, activity.findViewById<View>(R.id.recoveryKeepPreviousButton).visibility)

        activity.findViewById<Button>(R.id.recoveryChooseAnotherButton).performClick()
        ShadowLooper.idleMainLooper()

        val chooserDialog = ShadowDialog.getLatestDialog() as AlertDialog
        val listView = chooserDialog.listView
        assertEquals(2, listView.adapter.count)
        assertEquals(
            activity.getString(R.string.data_location_choose_custom_folder),
            listView.adapter.getItem(0).toString(),
        )
        assertEquals(
            activity.getString(R.string.data_location_use_private_storage),
            listView.adapter.getItem(1).toString(),
        )

        // Choose "Use app private storage"
        listView.performItemClick(listView.getChildAt(1), 1, listView.getItemIdAtPosition(1))
        ShadowLooper.idleMainLooper()

        val confirmDialog = ShadowDialog.getLatestDialog() as AlertDialog
        confirmDialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        val expectedDefault = LukerDataLocation.defaultDataRoot(context)
        val recovered = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(recovered)
        assertEquals(expectedDefault.absolutePath, recovered!!.dataRoot)
        assertEquals(View.GONE, recoveryOverlay.visibility)
    }

    @Test
    fun custom_root_without_permission_shows_recovery_and_does_not_arm_watchdog() {
        if (BuildConfig.IS_LITE) return
        val customDir = temp.newFolder("custom-no-perm")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = customDir.absolutePath),
        )
        setManageExternalStorageAllowed(false)

        val activity = launchMainActivity()

        assertEquals(View.GONE, activity.findViewById<View>(R.id.firstRunOverlay).visibility)
        val recoveryOverlay = activity.findViewById<View>(R.id.locationRecoveryOverlay)
        assertEquals(View.VISIBLE, recoveryOverlay.visibility)
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryGrantPermissionButton).visibility)
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryChooseAnotherButton).visibility)
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryQuitButton).visibility)

        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))
    }

    @Test
    fun pending_move_missing_permission_shows_keep_previous_when_source_is_private_and_clears_move_on_click() {
        if (BuildConfig.IS_LITE) return
        val defaultRoot = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        val customTarget = temp.newFolder("pending-move-target")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(
                dataRoot = defaultRoot.absolutePath,
                pendingMoveTo = customTarget.absolutePath,
                pendingMoveToIdentity = LukerDataLocation.directoryIdentity(customTarget),
            ),
        )
        setManageExternalStorageAllowed(false)

        val activity = launchMainActivity()

        val recoveryOverlay = activity.findViewById<View>(R.id.locationRecoveryOverlay)
        assertEquals(View.VISIBLE, recoveryOverlay.visibility)
        val keepPreviousButton = activity.findViewById<Button>(R.id.recoveryKeepPreviousButton)
        assertEquals(View.VISIBLE, keepPreviousButton.visibility)
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryGrantPermissionButton).visibility)
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryChooseAnotherButton).visibility)

        keepPreviousButton.performClick()
        ShadowLooper.idleMainLooper()

        val updatedState = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(updatedState)
        assertNull(updatedState!!.pendingMoveTo)
        assertNull(updatedState.pendingMoveToIdentity)
        assertEquals(defaultRoot.absolutePath, updatedState.dataRoot)
        assertEquals(View.GONE, recoveryOverlay.visibility)
    }

    @Test
    fun pending_move_success_migrates_data_creates_nomedia_and_updates_pointer_for_deferred_cleanup() {
        if (BuildConfig.IS_LITE) return

        val source = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user/settings.json").apply {
                parentFile!!.mkdirs()
                writeText("""{"theme":"dark"}""")
            }
        }
        val target = createPrimaryFolder("Documents/LukerMoved")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(
                dataRoot = source.absolutePath,
                pendingMoveTo = target.absolutePath,
                pendingMoveToIdentity = LukerDataLocation.directoryIdentity(target),
            ),
        )
        setManageExternalStorageAllowed(true)

        val activity = launchMainActivity()
        val deadline = System.currentTimeMillis() + 5000L
        while (LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first?.pendingMoveTo != null &&
            System.currentTimeMillis() < deadline
        ) {
            Thread.sleep(20)
            ShadowLooper.idleMainLooper()
        }
        ShadowLooper.idleMainLooper()

        val updated = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(updated)
        assertEquals(target.absolutePath, updated!!.dataRoot)
        assertNull(updated.pendingMoveTo)
        assertEquals(source.absolutePath, updated.pendingDeleteFrom)
        assertEquals("""{"theme":"dark"}""", File(target, "default-user/settings.json").readText())
        assertTrue(File(target, LukerDataLocation.NO_MEDIA_FILE_NAME).isFile)
        assertEquals(View.GONE, activity.findViewById<View>(R.id.locationRecoveryOverlay).visibility)
    }

    @Test
    fun pending_move_failure_shows_retry_choose_another_keep_previous_and_quit() {
        if (BuildConfig.IS_LITE) return

        val source = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        val target = temp.newFolder("move-target-wrong-id")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(
                dataRoot = source.absolutePath,
                pendingMoveTo = target.absolutePath,
                pendingMoveToIdentity = "unix:999999:999999",
            ),
        )
        setManageExternalStorageAllowed(true)

        val activity = launchMainActivity()
        // Wait briefly for the daemon migration thread to fail and post failure UI
        val deadline = System.currentTimeMillis() + 3000L
        while (activity.findViewById<View>(R.id.locationRecoveryOverlay).visibility != View.VISIBLE &&
            System.currentTimeMillis() < deadline
        ) {
            Thread.sleep(20)
            ShadowLooper.idleMainLooper()
        }

        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.locationRecoveryOverlay).visibility)
        assertEquals(
            activity.getString(R.string.data_location_move_failed_title),
            activity.findViewById<TextView>(R.id.recoveryTitleText).text.toString(),
        )
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryRetryButton).visibility)
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryChooseAnotherButton).visibility)
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryKeepPreviousButton).visibility)
        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.recoveryQuitButton).visibility)
    }

    @Test
    fun in_app_bridge_dispatches_canceled_on_denied_permission_and_keeps_foreground_service_running() {
        val activity = launchMainActivity()
        val webView = activity.findViewById<WebView>(R.id.lukerWebView)
        val bridge = shadowOf(webView).getJavascriptInterface("LukerAndroid")
        assertNotNull(bridge)

        val getDataMethod = bridge!!.javaClass.getMethod("getDataDirectory")
        val chooseDataMethod = bridge.javaClass.getMethod("chooseDataDirectory")

        if (BuildConfig.IS_LITE) {
            val liteJson = JSONObject(getDataMethod.invoke(bridge) as String)
            assertFalse(liteJson.getBoolean("usesLocalRuntime"))
            assertFalse(liteJson.getBoolean("canChoose"))
            assertFalse(liteJson.getBoolean("canOpen"))

            chooseDataMethod.invoke(bridge)
            ShadowLooper.idleMainLooper()
            val script = shadowOf(webView).lastEvaluatedJavascript
            assertNotNull(script)
            assertTrue(script!!, script.contains("luker:data-directory-result"))
            assertTrue(script, script.contains("\"error\""))
            return
        }

        val defaultRoot = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = defaultRoot.absolutePath),
        )
        setManageExternalStorageAllowed(false)

        val payload = JSONObject(getDataMethod.invoke(bridge) as String)
        assertTrue(payload.getBoolean("usesLocalRuntime"))
        assertTrue(payload.getBoolean("canChoose"))
        assertFalse(payload.getBoolean("isCustom"))

        // Trigger chooseDataDirectory() -> rationale -> Continue -> Permission settings -> deny
        chooseDataMethod.invoke(bridge)
        ShadowLooper.idleMainLooper()

        val rationale = ShadowDialog.getLatestDialog() as AlertDialog
        val rationaleMessage = rationale.findViewById<TextView>(android.R.id.message)?.text?.toString().orEmpty()
        assertFalse(rationaleMessage.contains("restart", ignoreCase = true))

        rationale.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        // PendingPickerFlow.CHANGE saved; foreground service NOT stopped
        assertEquals(
            LukerDataLocation.PendingPickerFlow.CHANGE,
            LukerDataLocation.consumePendingPickerFlow(context),
        )
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.CHANGE)
        assertNull(shadowOf(activity.application as Application).nextStoppedService)

        val permIntentForResult = shadowOf(activity).nextStartedActivityForResult
        assertNotNull(permIntentForResult)

        // Return without granting permission -> must dispatch { canceled: true }
        shadowOf(activity).receiveResult(permIntentForResult.intent, Activity.RESULT_CANCELED, null)
        ShadowLooper.idleMainLooper()

        assertNull(LukerDataLocation.consumePendingPickerFlow(context))
        val script = shadowOf(webView).lastEvaluatedJavascript
        assertNotNull(script)
        assertTrue(script!!, script.contains("luker:data-directory-result"))
        assertTrue(script, script.contains("\"canceled\":true"))
    }

    @Test
    fun in_app_bridge_for_custom_location_offers_choose_another_and_move_to_private_and_cancels_cleanly() {
        if (BuildConfig.IS_LITE) return

        val customDir = createPrimaryFolder("Documents/LukerActiveCustom").apply {
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = customDir.absolutePath),
        )
        setManageExternalStorageAllowed(true)

        val activity = launchMainActivity()
        val webView = activity.findViewById<WebView>(R.id.lukerWebView)
        val bridge = shadowOf(webView).getJavascriptInterface("LukerAndroid")
        assertNotNull(bridge)

        bridge!!.javaClass.getMethod("chooseDataDirectory").invoke(bridge)
        ShadowLooper.idleMainLooper()

        val choiceDialog = ShadowDialog.getLatestDialog() as AlertDialog
        assertEquals(2, choiceDialog.listView.adapter.count)
        assertEquals(
            activity.getString(R.string.data_location_choose_another_folder),
            choiceDialog.listView.adapter.getItem(0).toString(),
        )
        assertEquals(
            activity.getString(R.string.data_location_move_to_private),
            choiceDialog.listView.adapter.getItem(1).toString(),
        )

        choiceDialog.getButton(AlertDialog.BUTTON_NEGATIVE).performClick()
        ShadowLooper.idleMainLooper()

        val script = shadowOf(webView).lastEvaluatedJavascript
        assertNotNull(script)
        assertTrue(script!!, script.contains("luker:data-directory-result"))
        assertTrue(script, script.contains("\"canceled\":true"))
    }

    @Test
    fun recreated_activity_with_pending_step3_retarget_permission_holds_migration_and_launches_saf() {
        if (BuildConfig.IS_LITE) return

        val source = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        val oldTarget = createPrimaryFolder("Documents/LukerOldPendingTarget")
        val newTarget = createPrimaryFolder("Documents/LukerNewRetarget")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(
                dataRoot = source.absolutePath,
                pendingMoveTo = oldTarget.absolutePath,
                pendingMoveToIdentity = LukerDataLocation.directoryIdentity(oldTarget),
            ),
        )
        setManageExternalStorageAllowed(false)

        val controller1 = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller1)
        ShadowLooper.idleMainLooper()
        val activity1 = controller1.get()

        activity1.findViewById<Button>(R.id.recoveryChooseAnotherButton).performClick()
        ShadowLooper.idleMainLooper()
        val rationale = ShadowDialog.getLatestDialog() as AlertDialog
        rationale.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        val permRequest = shadowOf(activity1).nextStartedActivityForResult
        assertNotNull(permRequest)

        val savedState = Bundle()
        controller1.saveInstanceState(savedState)
        controller1.pause().stop().destroy()
        activityControllers.remove(controller1)
        ShadowDialog.reset()

        // Permission was granted while Activity was killed in background
        setManageExternalStorageAllowed(true)

        val activity2 = recreateMainActivity(savedState)

        // Migration must NOT have started while waiting for STEP3_RETARGET_CUSTOM ActivityResult
        val stateBeforeResult = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(stateBeforeResult)
        assertEquals(oldTarget.absolutePath, stateBeforeResult!!.pendingMoveTo)
        assertNull(stateBeforeResult.pendingDeleteFrom)
        assertFalse(File(oldTarget, "config.yaml").exists())
        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))

        // Now deliver restored permission ActivityResult -> launches STEP3_RETARGET SAF picker
        assertTrue(activity2.activityResultRegistry.dispatchResult(permRequest.requestCode, Activity.RESULT_OK, null))
        ShadowLooper.idleMainLooper()

        val safIntent = shadowOf(activity2).nextStartedActivityForResult
        assertNotNull(safIntent)
        assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, safIntent.intent.action)

        // Pick newTarget -> confirm Move -> migration executes to newTarget, not oldTarget
        shadowOf(activity2).receiveResult(
            safIntent.intent,
            Activity.RESULT_OK,
            Intent().setData(makePrimaryTreeUri("Documents/LukerNewRetarget")),
        )
        val confirmDialog = waitForLatestDialog()
        confirmDialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick()

        val deadline = System.currentTimeMillis() + 5000L
        while (LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first?.pendingMoveTo != null &&
            System.currentTimeMillis() < deadline
        ) {
            Thread.sleep(20)
            ShadowLooper.idleMainLooper()
        }
        ShadowLooper.idleMainLooper()

        val migratedState = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(migratedState)
        assertEquals(newTarget.absolutePath, migratedState!!.dataRoot)
        assertTrue(File(newTarget, "config.yaml").isFile)
        assertFalse(File(oldTarget, "config.yaml").exists())
    }

    @Test
    fun recreated_activity_with_pending_recovery_choose_custom_permission_holds_boot_and_launches_saf() {
        if (BuildConfig.IS_LITE) return

        val brokenCustom = createPrimaryFolder("Documents/LukerBrokenCustom").apply {
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = brokenCustom.absolutePath),
        )
        setManageExternalStorageAllowed(false)

        val controller1 = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller1)
        ShadowLooper.idleMainLooper()
        val activity1 = controller1.get()

        activity1.findViewById<Button>(R.id.recoveryChooseAnotherButton).performClick()
        ShadowLooper.idleMainLooper()
        val chooser = ShadowDialog.getLatestDialog() as AlertDialog
        chooser.listView.performItemClick(chooser.listView.getChildAt(0), 0, chooser.listView.getItemIdAtPosition(0))
        ShadowLooper.idleMainLooper()
        val rationale = ShadowDialog.getLatestDialog() as AlertDialog
        rationale.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        val permRequest = shadowOf(activity1).nextStartedActivityForResult
        assertNotNull(permRequest)

        val savedState = Bundle()
        controller1.saveInstanceState(savedState)
        controller1.pause().stop().destroy()
        activityControllers.remove(controller1)
        ShadowDialog.reset()

        setManageExternalStorageAllowed(true)

        val activity2 = recreateMainActivity(savedState)

        // Boot must be held until RECOVERY_CHOOSE_CUSTOM ActivityResult arrives
        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))

        assertTrue(activity2.activityResultRegistry.dispatchResult(permRequest.requestCode, Activity.RESULT_OK, null))
        ShadowLooper.idleMainLooper()

        val safIntent = shadowOf(activity2).nextStartedActivityForResult
        assertNotNull(safIntent)
        assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, safIntent.intent.action)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))
    }

    @Test
    fun recreated_activity_with_pending_resumed_change_saf_holds_boot_until_saf_result_arrives() {
        if (BuildConfig.IS_LITE) return

        val defaultRoot = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        createPrimaryFolder("Documents/LukerResumedNew")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = defaultRoot.absolutePath),
        )
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.CHANGE)
        setManageExternalStorageAllowed(true)

        val controller1 = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller1)
        ShadowLooper.idleMainLooper()
        val activity1 = controller1.get()

        val safRequest = shadowOf(activity1).nextStartedActivityForResult
        assertNotNull(safRequest)
        assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, safRequest.intent.action)

        // PendingPickerFlow.CHANGE was already consumed by controller1
        assertNull(LukerDataLocation.consumePendingPickerFlow(context))

        val savedState = Bundle()
        controller1.saveInstanceState(savedState)
        controller1.pause().stop().destroy()
        activityControllers.remove(controller1)
        ShadowDialog.reset()

        val activity2 = recreateMainActivity(savedState)

        // Boot must still be held (watchdog NOT armed) while waiting for restored RESUMED_CHANGE SAF result
        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))
        assertEquals(View.VISIBLE, activity2.findViewById<View>(R.id.loadingOverlay).visibility)

        // Canceling SAF unblocks and proceeds to Step 6 & arms watchdog
        assertTrue(activity2.activityResultRegistry.dispatchResult(safRequest.requestCode, Activity.RESULT_CANCELED, null))
        ShadowLooper.idleMainLooper()

        assertTrue(watchdogPrefs.getLong("boot_in_progress_at_millis", 0L) > 0L)
    }

    @Test
    fun recreated_activity_with_pending_resumed_change_saf_completes_move_before_watchdog() {
        if (BuildConfig.IS_LITE) return

        val defaultRoot = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        val targetDir = createPrimaryFolder("Documents/LukerResumedMoveTarget")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = defaultRoot.absolutePath),
        )
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.CHANGE)
        setManageExternalStorageAllowed(true)

        val controller1 = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller1)
        ShadowLooper.idleMainLooper()
        val activity1 = controller1.get()

        val safRequest = shadowOf(activity1).nextStartedActivityForResult
        assertNotNull(safRequest)

        val savedState = Bundle()
        controller1.saveInstanceState(savedState)
        controller1.pause().stop().destroy()
        activityControllers.remove(controller1)
        ShadowDialog.reset()

        val activity2 = recreateMainActivity(savedState)
        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))

        assertTrue(
            activity2.activityResultRegistry.dispatchResult(
                safRequest.requestCode,
                Activity.RESULT_OK,
                Intent().setData(makePrimaryTreeUri("Documents/LukerResumedMoveTarget")),
            ),
        )
        val confirmDialog = waitForLatestDialog()
        assertEquals(
            activity2.getString(R.string.data_location_move_confirm_title),
            confirmDialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.text?.toString(),
        )
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))

        confirmDialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        val deadline = System.currentTimeMillis() + 5000L
        while (LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first?.pendingMoveTo != null &&
            System.currentTimeMillis() < deadline
        ) {
            Thread.sleep(20)
            ShadowLooper.idleMainLooper()
        }
        ShadowLooper.idleMainLooper()

        val moved = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(moved)
        assertEquals(targetDir.absolutePath, moved!!.dataRoot)
        assertTrue(File(targetDir, "config.yaml").isFile)
    }

    @Test
    fun preboot_change_validation_runs_off_main_thread_and_surfaces_check_free_space_errors() {
        if (BuildConfig.IS_LITE) return

        val defaultRoot = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        val lockedSubdir = File(defaultRoot, "default-user/unreadable-tree").apply {
            mkdirs()
            File(this, "chat.jsonl").writeText("hi")
        }
        createPrimaryFolder("Documents/LukerSpaceErrorTarget")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = defaultRoot.absolutePath),
        )
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.CHANGE)
        setManageExternalStorageAllowed(true)

        assertTrue(lockedSubdir.setReadable(false))
        try {
            val activity = launchMainActivity()
            val safRequest = shadowOf(activity).nextStartedActivityForResult
            assertNotNull(safRequest)

            ShadowDialog.reset()
            shadowOf(activity).receiveResult(
                safRequest.intent,
                Activity.RESULT_OK,
                Intent().setData(makePrimaryTreeUri("Documents/LukerSpaceErrorTarget")),
            )

            // Validation is asynchronous on background thread -> no dialog immediately before looper drains
            assertNull(ShadowDialog.getLatestDialog())

            val dialog = waitForLatestDialog()
            val title = dialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.text?.toString()
            assertEquals(activity.getString(R.string.data_location_invalid_dialog_title), title)
            assertNull(LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first?.pendingMoveTo)
        } finally {
            lockedSubdir.setReadable(true)
        }
    }

    @Test
    fun recreated_activity_step3_retarget_invalid_target_repopulates_recovery_instead_of_blank_overlay() {
        if (BuildConfig.IS_LITE) return

        val source = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        val failingTarget = createPrimaryFolder("Documents/LukerFailingPendingTarget")
        createPrimaryFolder("Documents")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(
                dataRoot = source.absolutePath,
                pendingMoveTo = failingTarget.absolutePath,
                pendingMoveToIdentity = "unix:999999:999999",
            ),
        )
        setManageExternalStorageAllowed(true)

        val controller1 = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller1)
        val activity1 = controller1.get()
        val failDeadline = System.currentTimeMillis() + 3000L
        while (activity1.findViewById<View>(R.id.locationRecoveryOverlay).visibility != View.VISIBLE &&
            System.currentTimeMillis() < failDeadline
        ) {
            Thread.sleep(20)
            ShadowLooper.idleMainLooper()
        }
        assertEquals(View.VISIBLE, activity1.findViewById<View>(R.id.locationRecoveryOverlay).visibility)

        activity1.findViewById<Button>(R.id.recoveryChooseAnotherButton).performClick()
        ShadowLooper.idleMainLooper()
        val safRequest = shadowOf(activity1).nextStartedActivityForResult
        assertNotNull(safRequest)

        val savedState = Bundle()
        controller1.saveInstanceState(savedState)
        controller1.pause().stop().destroy()
        activityControllers.remove(controller1)
        ShadowDialog.reset()

        val activity2 = recreateMainActivity(savedState)

        assertTrue(
            activity2.activityResultRegistry.dispatchResult(
                safRequest.requestCode,
                Activity.RESULT_OK,
                Intent().setData(makePrimaryTreeUri("Documents")),
            ),
        )
        val errorDialog = waitForLatestDialog()
        assertEquals(
            activity2.getString(R.string.data_location_invalid_dialog_title),
            errorDialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.text?.toString(),
        )
        assertEquals(View.GONE, activity2.findViewById<View>(R.id.locationRecoveryOverlay).visibility)

        errorDialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
        ShadowLooper.idleMainLooper()

        val repopulateDeadline = System.currentTimeMillis() + 3000L
        while (activity2.findViewById<View>(R.id.locationRecoveryOverlay).visibility != View.VISIBLE &&
            System.currentTimeMillis() < repopulateDeadline
        ) {
            Thread.sleep(20)
            ShadowLooper.idleMainLooper()
        }
        assertEquals(View.VISIBLE, activity2.findViewById<View>(R.id.locationRecoveryOverlay).visibility)
        assertEquals(
            activity2.getString(R.string.data_location_move_failed_title),
            activity2.findViewById<TextView>(R.id.recoveryTitleText).text.toString(),
        )
        assertTrue(activity2.findViewById<TextView>(R.id.recoveryMessageText).text.isNotBlank())

        val keepPrevious = activity2.findViewById<Button>(R.id.recoveryKeepPreviousButton)
        assertEquals(View.VISIBLE, keepPrevious.visibility)
        keepPrevious.performClick()
        ShadowLooper.idleMainLooper()
        val kept = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(kept)
        assertNull(kept!!.pendingMoveTo)
    }

    @Test
    fun recreated_activity_step3_retarget_cancel_confirm_repopulates_recovery_with_live_listeners() {
        if (BuildConfig.IS_LITE) return

        val source = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        val failingTarget = createPrimaryFolder("Documents/LukerFailingPendingTargetCancel")
        createPrimaryFolder("Documents/LukerValidCancelRetarget")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(
                dataRoot = source.absolutePath,
                pendingMoveTo = failingTarget.absolutePath,
                pendingMoveToIdentity = "unix:999999:999999",
            ),
        )
        setManageExternalStorageAllowed(true)

        val controller1 = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller1)
        val activity1 = controller1.get()
        val failDeadline = System.currentTimeMillis() + 3000L
        while (activity1.findViewById<View>(R.id.locationRecoveryOverlay).visibility != View.VISIBLE &&
            System.currentTimeMillis() < failDeadline
        ) {
            Thread.sleep(20)
            ShadowLooper.idleMainLooper()
        }

        activity1.findViewById<Button>(R.id.recoveryChooseAnotherButton).performClick()
        ShadowLooper.idleMainLooper()
        val safRequest = shadowOf(activity1).nextStartedActivityForResult
        assertNotNull(safRequest)

        val savedState = Bundle()
        controller1.saveInstanceState(savedState)
        controller1.pause().stop().destroy()
        activityControllers.remove(controller1)
        ShadowDialog.reset()

        val activity2 = recreateMainActivity(savedState)

        assertTrue(
            activity2.activityResultRegistry.dispatchResult(
                safRequest.requestCode,
                Activity.RESULT_OK,
                Intent().setData(makePrimaryTreeUri("Documents/LukerValidCancelRetarget")),
            ),
        )
        val confirmDialog = waitForLatestDialog()
        assertEquals(
            activity2.getString(R.string.data_location_move_confirm_title),
            confirmDialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.text?.toString(),
        )
        assertEquals(View.GONE, activity2.findViewById<View>(R.id.locationRecoveryOverlay).visibility)

        confirmDialog.getButton(AlertDialog.BUTTON_NEGATIVE).performClick()
        ShadowLooper.idleMainLooper()

        val repopulateDeadline = System.currentTimeMillis() + 3000L
        while (activity2.findViewById<View>(R.id.locationRecoveryOverlay).visibility != View.VISIBLE &&
            System.currentTimeMillis() < repopulateDeadline
        ) {
            Thread.sleep(20)
            ShadowLooper.idleMainLooper()
        }
        assertEquals(View.VISIBLE, activity2.findViewById<View>(R.id.locationRecoveryOverlay).visibility)
        assertEquals(
            activity2.getString(R.string.data_location_move_failed_title),
            activity2.findViewById<TextView>(R.id.recoveryTitleText).text.toString(),
        )
        assertTrue(activity2.findViewById<TextView>(R.id.recoveryMessageText).text.contains(failingTarget.absolutePath))

        val keepPrevious = activity2.findViewById<Button>(R.id.recoveryKeepPreviousButton)
        assertEquals(View.VISIBLE, keepPrevious.visibility)
        keepPrevious.performClick()
        ShadowLooper.idleMainLooper()
        val kept = LukerDataLocation.readLocationState(LukerDataLocation.pointerFile(context)).first
        assertNotNull(kept)
        assertNull(kept!!.pendingMoveTo)
    }

    @Test
    fun destroying_activity_with_resumed_change_confirm_dialog_does_not_reenter_boot_gate_or_consume_pending_flow() {
        if (BuildConfig.IS_LITE) return

        val defaultRoot = LukerDataLocation.defaultDataRoot(context).apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "default-user").mkdirs()
        }
        createPrimaryFolder("Documents/LukerDestroyConfirmTarget")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = defaultRoot.absolutePath),
        )
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.CHANGE)
        setManageExternalStorageAllowed(true)

        val controller1 = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller1)
        ShadowLooper.idleMainLooper()
        val activity1 = controller1.get()
        val safRequest = shadowOf(activity1).nextStartedActivityForResult
        assertNotNull(safRequest)

        val savedState = Bundle()
        controller1.saveInstanceState(savedState)
        controller1.pause().stop().destroy()
        activityControllers.remove(controller1)
        ShadowDialog.reset()

        val controller2 = Robolectric.buildActivity(MainActivity::class.java).setup(savedState)
        activityControllers.add(controller2)
        ShadowLooper.idleMainLooper()
        val activity2 = controller2.get()

        assertTrue(
            activity2.activityResultRegistry.dispatchResult(
                safRequest.requestCode,
                Activity.RESULT_OK,
                Intent().setData(makePrimaryTreeUri("Documents/LukerDestroyConfirmTarget")),
            ),
        )
        val confirmDialog = waitForLatestDialog()
        assertEquals(
            activity2.getString(R.string.data_location_move_confirm_title),
            confirmDialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.text?.toString(),
        )

        val watchdogPrefs = context.getSharedPreferences("luker_boot_watchdog", Context.MODE_PRIVATE)
        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))

        // Save a pending picker flow before teardown so any accidental bootstrapConfiguredEndpoint() call is observable.
        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.CHANGE)

        controller2.pause().stop().destroy()
        activityControllers.remove(controller2)
        ShadowLooper.idleMainLooper()

        assertEquals(0L, watchdogPrefs.getLong("boot_in_progress_at_millis", 0L))
        assertEquals(
            LukerDataLocation.PendingPickerFlow.CHANGE,
            LukerDataLocation.consumePendingPickerFlow(context),
        )
    }

    @Test
    fun destroying_activity_with_recovery_confirm_dialog_does_not_delete_created_ancestor_or_reenter_boot_gate() {
        if (BuildConfig.IS_LITE) return

        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        assertFalse(defaultRoot.exists())

        LukerDataLocation.pointerFile(context).apply {
            parentFile?.mkdirs()
            writeText("{corrupt")
        }

        val controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        activityControllers.add(controller)
        ShadowLooper.idleMainLooper()
        val activity = controller.get()

        assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.locationRecoveryOverlay).visibility)
        activity.findViewById<Button>(R.id.recoveryChooseAnotherButton).performClick()
        ShadowLooper.idleMainLooper()

        val chooserDialog = ShadowDialog.getLatestDialog() as AlertDialog
        val listView = chooserDialog.listView
        listView.performItemClick(listView.getChildAt(1), 1, listView.getItemIdAtPosition(1))
        ShadowLooper.idleMainLooper()

        val confirmDialog = waitForLatestDialog()
        assertEquals(
            activity.getString(R.string.data_location_empty_confirm_title),
            confirmDialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.text?.toString(),
        )
        assertTrue(defaultRoot.isDirectory)

        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.FIRST_RUN)

        controller.pause().stop().destroy()
        activityControllers.remove(controller)
        ShadowLooper.idleMainLooper()

        assertTrue(defaultRoot.isDirectory)
        assertEquals(
            LukerDataLocation.PendingPickerFlow.FIRST_RUN,
            LukerDataLocation.consumePendingPickerFlow(context),
        )
    }
}

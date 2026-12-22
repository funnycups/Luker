// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.DialogInterface
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.RadioButton
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.util.Collections
import java.util.WeakHashMap

/**
 * Coordinates the Android first-run storage screen, startup recovery overlays,
 * permission rationale/SAF picker flows, and in-app settings directory migration.
 */
internal class LukerDataLocationUiCoordinator(
    private val activity: AppCompatActivity,
    private val loadingOverlay: View,
    private val loadingProgress: View,
    private val loadingText: TextView,
    private val configureEndpointButton: View,
    private val firstRunOverlay: View,
    private val firstRunPrivateCard: View,
    private val firstRunPrivateRadio: RadioButton,
    private val firstRunCustomCard: View,
    private val firstRunCustomRadio: RadioButton,
    private val firstRunCustomDetails: View,
    private val firstRunCustomPathText: TextView,
    private val firstRunChooseFolderButton: Button,
    private val firstRunCustomStatusBanner: TextView,
    private val firstRunStartButton: Button,
    private val locationRecoveryOverlay: View,
    private val recoveryTitleText: TextView,
    private val recoveryMessageText: TextView,
    private val recoveryDetailText: TextView,
    private val recoveryGrantPermissionButton: Button,
    private val recoveryRetryButton: Button,
    private val recoveryChooseAnotherButton: Button,
    private val recoveryKeepPreviousButton: Button,
    private val recoveryQuitButton: Button,
    private val launchManageStoragePermission: (Intent) -> Unit,
    private val launchLegacyStoragePermissions: () -> Unit,
    private val launchSafTreePicker: (Intent) -> Unit,
    private val isBootstrapCurrent: (Int) -> Boolean,
    private val onRebootGate: () -> Unit,
    private val onProceedToBoot: (activeDataRoot: File, bootstrapToken: Int) -> Unit,
    private val onDispatchBridgeResult: (restarting: Boolean, canceled: Boolean, error: String?) -> Unit,
) {
    enum class PermissionRequestMode {
        FIRST_RUN_CHOOSE,
        IN_APP_CHANGE,
        RECOVERY_GRANT,
        RECOVERY_CHOOSE_CUSTOM,
        STEP3_RETARGET_CUSTOM,
    }

    enum class SafPickerMode {
        FIRST_RUN,
        IN_APP_CHANGE,
        RESUMED_CHANGE,
        RECOVERY,
        STEP3_RETARGET,
    }

    private var pendingPermissionMode: PermissionRequestMode? = null
    private var pendingPermissionFromSavedState: Boolean = false
    private var pendingSafMode: SafPickerMode? = null
    private var pendingSafFromSavedState: Boolean = false
    private var holdingBootForRestoredPicker: Boolean = false
    private var recoveryOverlayPopulated: Boolean = false
    private var pendingSourcePath: String? = null
    private var activeDialog: AlertDialog? = null
    private var suppressDialogDismissCallbacks: Boolean = false
    private var tearingDown: Boolean = false
    private val suppressedDismissDialogs: MutableSet<DialogInterface> =
        Collections.newSetFromMap(WeakHashMap())
    private var validationSequence: Int = 0

    private var firstRunCustomSelected: Boolean = false
    private var firstRunValidTarget: File? = null
    private var restoredFirstRunSelection: Boolean = false
    private var inAppChangeInFlight: Boolean = false

    private sealed class ChangeValidationOutcome {
        data object ReadyToMove : ChangeValidationOutcome()
        data object ReadyToAdopt : ChangeValidationOutcome()
        data class Invalid(val message: String) : ChangeValidationOutcome()
    }

    init {
        installSafeAreaInsets(firstRunOverlay)
        installSafeAreaInsets(locationRecoveryOverlay)

        firstRunPrivateCard.setOnClickListener { selectFirstRunOption(custom = false) }
        firstRunCustomCard.setOnClickListener { selectFirstRunOption(custom = true) }
        firstRunChooseFolderButton.setOnClickListener { onFirstRunChooseFolderClicked() }
        firstRunStartButton.setOnClickListener { onFirstRunStartClicked() }
        recoveryQuitButton.setOnClickListener { activity.finishAffinity() }
    }

    fun isBlockingOverlayVisible(): Boolean {
        return firstRunOverlay.visibility == View.VISIBLE ||
            locationRecoveryOverlay.visibility == View.VISIBLE
    }

    fun hideAllOverlays() {
        firstRunOverlay.visibility = View.GONE
        locationRecoveryOverlay.visibility = View.GONE
        recoveryOverlayPopulated = false
    }

    fun dismissDialogs(tearingDown: Boolean = false) {
        if (tearingDown) {
            this.tearingDown = true
        }
        validationSequence += 1
        val dialog = activeDialog ?: return
        suppressedDismissDialogs.add(dialog)
        suppressDialogDismissCallbacks = true
        try {
            dialog.dismiss()
        } finally {
            suppressDialogDismissCallbacks = false
            activeDialog = null
        }
    }

    fun saveInstanceState(outState: Bundle) {
        outState.putString(STATE_PENDING_PERM_MODE, pendingPermissionMode?.name)
        outState.putString(STATE_PENDING_SAF_MODE, pendingSafMode?.name)
        outState.putString(STATE_PENDING_SOURCE_PATH, pendingSourcePath)
        outState.putBoolean(STATE_FIRST_RUN_CUSTOM_SELECTED, firstRunCustomSelected)
        outState.putString(STATE_FIRST_RUN_VALID_TARGET, firstRunValidTarget?.absolutePath)
    }

    fun restoreInstanceState(savedInstanceState: Bundle?) {
        if (savedInstanceState == null) return
        pendingPermissionMode = savedInstanceState.getString(STATE_PENDING_PERM_MODE)
            ?.let { runCatching { PermissionRequestMode.valueOf(it) }.getOrNull() }
        pendingPermissionFromSavedState = pendingPermissionMode != null
        pendingSafMode = savedInstanceState.getString(STATE_PENDING_SAF_MODE)
            ?.let { runCatching { SafPickerMode.valueOf(it) }.getOrNull() }
        pendingSafFromSavedState = pendingSafMode != null
        pendingSourcePath = savedInstanceState.getString(STATE_PENDING_SOURCE_PATH)
        firstRunCustomSelected = savedInstanceState.getBoolean(STATE_FIRST_RUN_CUSTOM_SELECTED, false)
        firstRunValidTarget = savedInstanceState.getString(STATE_FIRST_RUN_VALID_TARGET)?.let(::File)
        restoredFirstRunSelection = firstRunCustomSelected || firstRunValidTarget != null
    }

    /**
     * Returns true and shows the loading overlay if the Activity was recreated
     * while awaiting a pre-boot permission or SAF picker ActivityResult, so boot
     * or pending migration does not race ahead of the incoming callback.
     */
    fun holdBootIfAwaitingRestoredResult(): Boolean {
        val awaitingSaf = pendingSafFromSavedState && when (pendingSafMode) {
            SafPickerMode.RESUMED_CHANGE,
            SafPickerMode.RECOVERY,
            SafPickerMode.STEP3_RETARGET,
            -> true
            SafPickerMode.FIRST_RUN,
            SafPickerMode.IN_APP_CHANGE,
            null,
            -> false
        }
        val awaitingPerm = pendingPermissionFromSavedState && when (pendingPermissionMode) {
            PermissionRequestMode.RECOVERY_GRANT,
            PermissionRequestMode.RECOVERY_CHOOSE_CUSTOM,
            PermissionRequestMode.STEP3_RETARGET_CUSTOM,
            -> true
            PermissionRequestMode.FIRST_RUN_CHOOSE,
            PermissionRequestMode.IN_APP_CHANGE,
            null,
            -> false
        }
        if (!awaitingSaf && !awaitingPerm) {
            holdingBootForRestoredPicker = false
            return false
        }
        holdingBootForRestoredPicker = true
        dismissDialogs()
        hideAllOverlays()
        loadingOverlay.visibility = View.VISIBLE
        loadingProgress.visibility = View.VISIBLE
        configureEndpointButton.visibility = View.GONE
        loadingText.setText(R.string.data_location_validating)
        return true
    }

    fun executeBootAction(action: BootAction, bootstrapToken: Int) {
        if (tearingDown || activity.isFinishing || activity.isDestroyed) return
        when (action) {
            BootAction.SkipLocalDataGate -> Unit
            is BootAction.ShowRecovery -> showRecovery(action.kind)
            is BootAction.ShowPendingMovePermissionRecovery ->
                showPendingMovePermissionRecovery(action.source, action.target, action.canKeepPrevious)
            is BootAction.RunPendingMove ->
                runPendingMove(action.source, action.target, action.targetIdentity, bootstrapToken)
            is BootAction.ShowFirstRun ->
                showFirstRun(action.preselectCustom, action.autoLaunchPicker)
            is BootAction.ResumeChangePicker ->
                resumeChangePicker(action.activeDataRoot)
            is BootAction.ProceedToBoot -> {
                hideAllOverlays()
                onProceedToBoot(action.activeDataRoot, bootstrapToken)
            }
        }
    }

    // -------------------------------------------------------------------------
    // First-run flow
    // -------------------------------------------------------------------------

    private fun showFirstRun(preselectCustom: Boolean, autoLaunchPicker: Boolean) {
        dismissDialogs()
        recoveryOverlayPopulated = false
        locationRecoveryOverlay.visibility = View.GONE
        loadingOverlay.visibility = View.GONE
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val preservedTarget = if (restoredFirstRunSelection) firstRunValidTarget else null
        val preservedCustom = if (restoredFirstRunSelection) firstRunCustomSelected else false
        restoredFirstRunSelection = false

        firstRunValidTarget = null
        firstRunCustomPathText.setText(R.string.first_run_path_placeholder)
        setFirstRunBannerInfo(activity.getString(R.string.first_run_custom_empty_hint))
        selectFirstRunOption(custom = preselectCustom || preservedCustom)
        if (preservedTarget != null && !autoLaunchPicker) {
            applyFirstRunTargetCandidate(preservedTarget)
        }
        firstRunOverlay.visibility = View.VISIBLE

        if (autoLaunchPicker && pendingSafMode == null) {
            launchSafPicker(SafPickerMode.FIRST_RUN)
        }
    }

    private fun selectFirstRunOption(custom: Boolean) {
        firstRunCustomSelected = custom
        firstRunPrivateCard.isSelected = !custom
        firstRunCustomCard.isSelected = custom
        firstRunPrivateRadio.isChecked = !custom
        firstRunCustomRadio.isChecked = custom
        firstRunCustomDetails.visibility = if (custom) View.VISIBLE else View.GONE
        updateFirstRunStartEnabled()
    }

    private fun updateFirstRunStartEnabled() {
        firstRunStartButton.isEnabled = !firstRunCustomSelected || firstRunValidTarget != null
    }

    private fun onFirstRunChooseFolderClicked() {
        chooseCustomFolderWithPermissionCheck(
            safMode = SafPickerMode.FIRST_RUN,
            permissionMode = PermissionRequestMode.FIRST_RUN_CHOOSE,
            pendingFlow = LukerDataLocation.PendingPickerFlow.FIRST_RUN,
        )
    }

    private fun onFirstRunStartClicked() {
        val context = activity.applicationContext
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val target = if (!firstRunCustomSelected) {
            defaultRoot
        } else {
            val chosen = firstRunValidTarget ?: return
            if (!LukerDataLocation.hasStoragePermissionFor(context, chosen, defaultRoot)) {
                setFirstRunBannerError(activity.getString(R.string.data_location_permission_denied_toast))
                firstRunValidTarget = null
                updateFirstRunStartEnabled()
                return
            }
            chosen
        }

        val classified = LukerDataLocation.classifyFirstRunTarget(
            target = target,
            defaultDataRoot = defaultRoot,
            primaryStorageRoot = LukerDataLocationBootGate.primaryExternalStorageRoot(),
            appInternalRoot = LukerDataLocationBootGate.appInternalRoot(context),
            runtimeRoot = LukerDataLocationBootGate.runtimeRoot(context),
        )
        if (classified is LukerDataLocation.TargetClassification.Reject) {
            val msg = LukerDataLocationBootGate.formatRejectReason(activity, classified.reason)
            if (firstRunCustomSelected) {
                setFirstRunBannerError(msg)
                firstRunValidTarget = null
                updateFirstRunStartEnabled()
            } else {
                showErrorDialog(msg)
            }
            return
        }

        val createdAncestor = findFirstMissingAncestor(target)
        try {
            ensureDirectoryReadyAndWritable(target)
            LukerDataLocation.ensureNoMediaFile(target, defaultRoot)
            LukerDataLocation.writeLocationState(
                LukerDataLocation.pointerFile(context),
                LukerDataLocation.PointerState(dataRoot = target.absolutePath),
            )
        } catch (t: Throwable) {
            if (createdAncestor != null) {
                runCatching { createdAncestor.deleteRecursively() }
            }
            val msg = formatNotWritableError(t)
            if (firstRunCustomSelected) {
                setFirstRunBannerError(msg)
                firstRunValidTarget = null
                updateFirstRunStartEnabled()
            } else {
                showErrorDialog(msg)
            }
            return
        }

        firstRunOverlay.visibility = View.GONE
        onRebootGate()
    }

    private fun handleFirstRunSafResult(uri: Uri?) {
        if (uri == null) return
        val primaryRoot = LukerDataLocationBootGate.primaryExternalStorageRoot()
        when (val resolved = LukerDataLocation.resolvePrimaryExternalTreeUri(uri, primaryRoot)) {
            is LukerDataLocation.TreeUriResolution.Resolved -> applyFirstRunTargetCandidate(resolved.file)
            else -> {
                firstRunValidTarget = null
                setFirstRunBannerError(LukerDataLocationBootGate.formatTreeUriError(activity, resolved))
                updateFirstRunStartEnabled()
            }
        }
    }

    private fun applyFirstRunTargetCandidate(target: File) {
        val context = activity.applicationContext
        val primaryRoot = LukerDataLocationBootGate.primaryExternalStorageRoot()
        firstRunCustomPathText.text = target.absolutePath
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val classified = LukerDataLocation.classifyFirstRunTarget(
            target = target,
            defaultDataRoot = defaultRoot,
            primaryStorageRoot = primaryRoot,
            appInternalRoot = LukerDataLocationBootGate.appInternalRoot(context),
            runtimeRoot = LukerDataLocationBootGate.runtimeRoot(context),
        )
        when (classified) {
            LukerDataLocation.TargetClassification.Empty,
            LukerDataLocation.TargetClassification.Adopt,
            -> {
                try {
                    LukerDataLocation.validateTargetWritable(target)
                    firstRunValidTarget = target
                    if (classified == LukerDataLocation.TargetClassification.Adopt) {
                        setFirstRunBannerAdopt(activity.getString(R.string.first_run_custom_adopt_notice))
                    } else {
                        setFirstRunBannerInfo(activity.getString(R.string.first_run_custom_ready_empty))
                    }
                } catch (t: Throwable) {
                    firstRunValidTarget = null
                    setFirstRunBannerError(formatNotWritableError(t))
                }
            }
            is LukerDataLocation.TargetClassification.Reject -> {
                firstRunValidTarget = null
                setFirstRunBannerError(
                    LukerDataLocationBootGate.formatRejectReason(activity, classified.reason),
                )
            }
            LukerDataLocation.TargetClassification.Move -> Unit
        }
        updateFirstRunStartEnabled()
    }

    private fun setFirstRunBannerInfo(text: String) {
        firstRunCustomStatusBanner.text = text
        firstRunCustomStatusBanner.setBackgroundResource(R.drawable.bg_location_banner_info)
        firstRunCustomStatusBanner.setTextColor(0xFFC2CBE0.toInt())
    }

    private fun setFirstRunBannerAdopt(text: String) {
        firstRunCustomStatusBanner.text = text
        firstRunCustomStatusBanner.setBackgroundResource(R.drawable.bg_location_banner_adopt)
        firstRunCustomStatusBanner.setTextColor(0xFF86EFAC.toInt())
    }

    private fun setFirstRunBannerError(text: String) {
        firstRunCustomStatusBanner.text = text
        firstRunCustomStatusBanner.setBackgroundResource(R.drawable.bg_location_banner_error)
        firstRunCustomStatusBanner.setTextColor(0xFFFCA5A5.toInt())
    }

    // -------------------------------------------------------------------------
    // Step 3 pending move & Recovery screens
    // -------------------------------------------------------------------------

    private fun runPendingMove(
        source: File,
        target: File,
        targetIdentity: String?,
        bootstrapToken: Int,
    ) {
        dismissDialogs()
        hideAllOverlays()
        loadingOverlay.visibility = View.VISIBLE
        loadingProgress.visibility = View.VISIBLE
        configureEndpointButton.visibility = View.GONE
        loadingText.text = activity.getString(R.string.data_location_moving_progress, 0)
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val context = activity.applicationContext
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val pointerFile = LukerDataLocation.pointerFile(context)

        val migrationKey = "${source.absolutePath}->${target.absolutePath}"
        if (LukerDataLocationBootGate.inFlightMigrationKey == migrationKey) {
            return
        }

        Thread({
            synchronized(LukerDataLocationBootGate.migrationLock) {
                val currentState = LukerDataLocation.readLocationState(pointerFile).first
                if (currentState == null ||
                    currentState.pendingMoveTo != target.absolutePath ||
                    currentState.dataRoot != source.absolutePath
                ) {
                    activity.runOnUiThread {
                        if (isBootstrapCurrent(bootstrapToken) && !tearingDown && !activity.isFinishing && !activity.isDestroyed) {
                            onRebootGate()
                        }
                    }
                    return@synchronized
                }
                LukerDataLocationBootGate.inFlightMigrationKey = migrationKey
                try {
                    var lastPercent = -1
                    LukerDataLocation.migrateDataDirectory(
                        source = source,
                        target = target,
                        targetIdentity = targetIdentity,
                        defaultDataRoot = defaultRoot,
                        onProgress = { progress ->
                            val percent = when {
                                progress.totalBytes > 0L ->
                                    ((progress.copiedBytes * 100L) / progress.totalBytes).toInt().coerceIn(0, 100)
                                progress.totalFiles > 0 ->
                                    ((progress.copiedFiles * 100) / progress.totalFiles).toInt().coerceIn(0, 100)
                                else -> 100
                            }
                            if (percent == lastPercent) return@migrateDataDirectory
                            lastPercent = percent
                            activity.runOnUiThread {
                                if (isBootstrapCurrent(bootstrapToken) && !tearingDown && !activity.isFinishing && !activity.isDestroyed) {
                                    loadingText.text = activity.getString(R.string.data_location_moving_progress, percent)
                                }
                            }
                        },
                    )
                    if (!LukerDataLocation.isExistingLukerDataDirectory(target)) {
                        throw java.io.IOException("Migrated target directory is missing expected Luker data: ${target.absolutePath}")
                    }
                    val latestState = LukerDataLocation.readLocationState(pointerFile).first
                    if (latestState != null &&
                        latestState.pendingMoveTo == target.absolutePath &&
                        latestState.dataRoot == source.absolutePath
                    ) {
                        LukerDataLocation.writeLocationState(
                            pointerFile,
                            LukerDataLocation.PointerState(
                                dataRoot = target.absolutePath,
                                pendingDeleteFrom = source.absolutePath,
                            ),
                        )
                    }
                    activity.runOnUiThread {
                        if (isBootstrapCurrent(bootstrapToken) && !tearingDown && !activity.isFinishing && !activity.isDestroyed) {
                            onRebootGate()
                        }
                    }
                } catch (t: Throwable) {
                    Log.e(TAG, "Pending data migration failed", t)
                    activity.runOnUiThread {
                        if (isBootstrapCurrent(bootstrapToken) && !tearingDown && !activity.isFinishing && !activity.isDestroyed) {
                            showMoveFailureRecovery(source, target, t)
                        }
                    }
                } finally {
                    if (LukerDataLocationBootGate.inFlightMigrationKey == migrationKey) {
                        LukerDataLocationBootGate.inFlightMigrationKey = null
                    }
                }
            }
        }, "luker-data-migrate").apply { isDaemon = true }.start()
    }

    private fun showPendingMovePermissionRecovery(
        source: File,
        target: File,
        canKeepPrevious: Boolean,
    ) {
        dismissDialogs()
        firstRunOverlay.visibility = View.GONE
        loadingOverlay.visibility = View.GONE
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        recoveryTitleText.setText(R.string.data_location_recovery_title)
        recoveryMessageText.text = activity.getString(
            R.string.data_location_recovery_pending_move_permission,
            target.absolutePath,
        )
        recoveryDetailText.text = activity.getString(
            R.string.data_location_recovery_pending_move_source_detail,
            source.absolutePath,
        )
        recoveryDetailText.visibility = View.VISIBLE

        recoveryGrantPermissionButton.visibility = View.VISIBLE
        recoveryGrantPermissionButton.setOnClickListener {
            requestExternalStoragePermission(PermissionRequestMode.RECOVERY_GRANT)
        }
        recoveryRetryButton.visibility = View.GONE
        recoveryChooseAnotherButton.visibility = View.VISIBLE
        recoveryChooseAnotherButton.setOnClickListener { openStep3RetargetChooser(source) }
        configureKeepPreviousButton(source, canKeepPrevious)
        recoveryOverlayPopulated = true
        locationRecoveryOverlay.visibility = View.VISIBLE
    }

    private fun showMoveFailureRecovery(source: File, target: File, error: Throwable) {
        dismissDialogs()
        firstRunOverlay.visibility = View.GONE
        loadingOverlay.visibility = View.GONE
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val context = activity.applicationContext
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val canKeepPrevious = LukerDataLocationBootGate.canKeepPreviousFolder(context, source, defaultRoot)

        recoveryTitleText.setText(R.string.data_location_move_failed_title)
        recoveryMessageText.text = activity.getString(
            R.string.data_location_move_failed_message,
            target.absolutePath,
        )
        recoveryDetailText.text = when (error) {
            is LukerDataLocation.InsufficientSpaceException -> {
                activity.getString(
                    R.string.data_location_error_no_space_detail,
                    LukerDataLocationBootGate.formatByteSize(error.requiredBytes),
                    LukerDataLocationBootGate.formatByteSize(error.availableBytes),
                )
            }
            else -> error.message ?: error.javaClass.simpleName
        }
        recoveryDetailText.visibility = View.VISIBLE

        recoveryGrantPermissionButton.visibility = View.GONE
        recoveryRetryButton.visibility = View.VISIBLE
        recoveryRetryButton.setOnClickListener {
            recoveryOverlayPopulated = false
            locationRecoveryOverlay.visibility = View.GONE
            onRebootGate()
        }
        recoveryChooseAnotherButton.visibility = View.VISIBLE
        recoveryChooseAnotherButton.setOnClickListener { openStep3RetargetChooser(source) }
        configureKeepPreviousButton(source, canKeepPrevious)
        recoveryOverlayPopulated = true
        locationRecoveryOverlay.visibility = View.VISIBLE
    }

    private fun configureKeepPreviousButton(source: File, canKeepPrevious: Boolean) {
        if (!canKeepPrevious) {
            recoveryKeepPreviousButton.visibility = View.GONE
            recoveryKeepPreviousButton.setOnClickListener(null)
            return
        }
        recoveryKeepPreviousButton.visibility = View.VISIBLE
        recoveryKeepPreviousButton.setOnClickListener {
            val context = activity.applicationContext
            val defaultRoot = LukerDataLocation.defaultDataRoot(context)
            if (!LukerDataLocationBootGate.canKeepPreviousFolder(context, source, defaultRoot)) {
                onRebootGate()
                return@setOnClickListener
            }
            try {
                LukerDataLocation.writeLocationState(
                    LukerDataLocation.pointerFile(context),
                    LukerDataLocation.PointerState(dataRoot = source.absolutePath),
                )
                recoveryOverlayPopulated = false
                locationRecoveryOverlay.visibility = View.GONE
                onRebootGate()
            } catch (t: Throwable) {
                showErrorDialog(t.message ?: t.javaClass.simpleName)
            }
        }
    }

    private fun showRecovery(kind: RecoveryKind) {
        dismissDialogs()
        firstRunOverlay.visibility = View.GONE
        loadingOverlay.visibility = View.GONE
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        recoveryTitleText.setText(R.string.data_location_recovery_title)
        recoveryKeepPreviousButton.visibility = View.GONE
        recoveryKeepPreviousButton.setOnClickListener(null)

        when (kind) {
            is RecoveryKind.PointerInvalid -> {
                recoveryMessageText.setText(R.string.data_location_recovery_pointer_invalid)
                recoveryDetailText.text = kind.error.detail
                recoveryDetailText.visibility = View.VISIBLE
                recoveryGrantPermissionButton.visibility = View.GONE
                recoveryRetryButton.visibility = View.GONE
            }
            is RecoveryKind.PermissionMissing -> {
                recoveryMessageText.text = activity.getString(
                    R.string.data_location_recovery_permission_missing,
                    kind.targetRoot.absolutePath,
                )
                recoveryDetailText.visibility = View.GONE
                recoveryGrantPermissionButton.visibility = View.VISIBLE
                recoveryGrantPermissionButton.setOnClickListener {
                    requestExternalStoragePermission(PermissionRequestMode.RECOVERY_GRANT)
                }
                recoveryRetryButton.visibility = View.GONE
            }
            is RecoveryKind.DirectoryUnavailable -> {
                val msgRes = when (kind.status) {
                    DirectoryAccessStatus.Missing -> R.string.data_location_recovery_missing
                    DirectoryAccessStatus.NotDirectory -> R.string.data_location_recovery_not_directory
                    DirectoryAccessStatus.NotWritable,
                    DirectoryAccessStatus.Ok,
                    -> R.string.data_location_recovery_not_writable
                }
                recoveryMessageText.text = activity.getString(msgRes, kind.targetRoot.absolutePath)
                if (!kind.detail.isNullOrBlank()) {
                    recoveryDetailText.text = kind.detail
                    recoveryDetailText.visibility = View.VISIBLE
                } else {
                    recoveryDetailText.visibility = View.GONE
                }
                recoveryGrantPermissionButton.visibility = View.GONE
                recoveryRetryButton.visibility = View.VISIBLE
                recoveryRetryButton.setOnClickListener {
                    recoveryOverlayPopulated = false
                    locationRecoveryOverlay.visibility = View.GONE
                    onRebootGate()
                }
            }
        }

        recoveryChooseAnotherButton.visibility = View.VISIBLE
        recoveryChooseAnotherButton.setOnClickListener { openRecoveryChooseAnotherChooser() }
        recoveryOverlayPopulated = true
        locationRecoveryOverlay.visibility = View.VISIBLE
    }

    private fun openRecoveryChooseAnotherChooser() {
        val context = activity.applicationContext
        val items = arrayOf(
            activity.getString(R.string.data_location_choose_custom_folder),
            activity.getString(R.string.data_location_use_private_storage),
        )
        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(R.string.data_location_choose_recovery_target_title)
                .setItems(items) { _, which ->
                    if (which == 0) {
                        chooseCustomFolderWithPermissionCheck(
                            safMode = SafPickerMode.RECOVERY,
                            permissionMode = PermissionRequestMode.RECOVERY_CHOOSE_CUSTOM,
                        )
                    } else {
                        handleRecoveryTargetSelected(LukerDataLocation.defaultDataRoot(context))
                    }
                }
                .setNegativeButton(android.R.string.cancel, null)
                .create(),
        )
    }

    private fun openStep3RetargetChooser(source: File) {
        val context = activity.applicationContext
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        if (LukerDataLocation.samePath(source, defaultRoot)) {
            chooseCustomFolderWithPermissionCheck(
                safMode = SafPickerMode.STEP3_RETARGET,
                permissionMode = PermissionRequestMode.STEP3_RETARGET_CUSTOM,
                sourcePath = source.absolutePath,
            )
            return
        }

        val items = arrayOf(
            activity.getString(R.string.data_location_choose_custom_folder),
            activity.getString(R.string.data_location_use_private_storage),
        )
        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(R.string.data_location_choose_recovery_target_title)
                .setItems(items) { _, which ->
                    if (which == 0) {
                        chooseCustomFolderWithPermissionCheck(
                            safMode = SafPickerMode.STEP3_RETARGET,
                            permissionMode = PermissionRequestMode.STEP3_RETARGET_CUSTOM,
                            sourcePath = source.absolutePath,
                        )
                    } else {
                        handlePreBootChangeTargetSelected(
                            source = source,
                            target = defaultRoot,
                            bootOnCancel = false,
                        )
                    }
                }
                .setNegativeButton(android.R.string.cancel, null)
                .create(),
        )
    }

    private fun handleRecoveryTargetSelected(target: File) {
        val context = activity.applicationContext
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val restoreRecoveryOnCancel = !recoveryOverlayPopulated
        val reportError: (String) -> Unit = { msg ->
            showErrorDialog(msg) {
                if (restoreRecoveryOnCancel) {
                    onRebootGate()
                }
            }
        }
        val classified = LukerDataLocation.classifyRecoveryTarget(
            target = target,
            defaultDataRoot = defaultRoot,
            primaryStorageRoot = LukerDataLocationBootGate.primaryExternalStorageRoot(),
            appInternalRoot = LukerDataLocationBootGate.appInternalRoot(context),
            runtimeRoot = LukerDataLocationBootGate.runtimeRoot(context),
        )
        if (classified is LukerDataLocation.TargetClassification.Reject) {
            reportError(LukerDataLocationBootGate.formatRejectReason(activity, classified.reason))
            return
        }

        val createdAncestor = findFirstMissingAncestor(target)
        try {
            ensureDirectoryReadyAndWritable(target)
        } catch (t: Throwable) {
            if (createdAncestor != null) {
                runCatching { createdAncestor.deleteRecursively() }
            }
            reportError(formatNotWritableError(t))
            return
        }

        val isAdopt = classified == LukerDataLocation.TargetClassification.Adopt
        val titleRes = if (isAdopt) {
            R.string.data_location_adopt_confirm_title
        } else {
            R.string.data_location_empty_confirm_title
        }
        val message = activity.getString(
            if (isAdopt) {
                R.string.data_location_adopt_confirm_inplace_message
            } else {
                R.string.data_location_empty_confirm_message
            },
            target.absolutePath,
        )
        val positiveRes = if (isAdopt) {
            R.string.data_location_adopt_confirm_now_button
        } else {
            android.R.string.ok
        }

        var handled = false
        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(titleRes)
                .setMessage(message)
                .setPositiveButton(positiveRes) { _, _ ->
                    handled = true
                    try {
                        LukerDataLocation.ensureNoMediaFile(target, defaultRoot)
                        LukerDataLocation.writeLocationState(
                            LukerDataLocation.pointerFile(context),
                            LukerDataLocation.PointerState(dataRoot = target.absolutePath),
                        )
                        recoveryOverlayPopulated = false
                        locationRecoveryOverlay.visibility = View.GONE
                        onRebootGate()
                    } catch (t: Throwable) {
                        reportError(t.message ?: t.javaClass.simpleName)
                    }
                }
                .setNegativeButton(android.R.string.cancel) { _, _ ->
                    handled = true
                    if (createdAncestor != null) {
                        runCatching { createdAncestor.deleteRecursively() }
                    }
                    if (restoreRecoveryOnCancel) {
                        onRebootGate()
                    }
                }
                .setGuardedOnDismissListener {
                    if (!handled) {
                        if (createdAncestor != null) {
                            runCatching { createdAncestor.deleteRecursively() }
                        }
                        if (restoreRecoveryOnCancel) {
                            onRebootGate()
                        }
                    }
                }
                .create(),
        )
    }

    // -------------------------------------------------------------------------
    // Pre-boot change validation (shared by Step 3 re-target & Step 5 resume)
    // -------------------------------------------------------------------------

    private fun resumeChangePicker(activeDataRoot: File) {
        dismissDialogs()
        hideAllOverlays()
        loadingOverlay.visibility = View.VISIBLE
        loadingProgress.visibility = View.VISIBLE
        configureEndpointButton.visibility = View.GONE
        loadingText.setText(R.string.data_location_validating)
        if (pendingSafMode == null) {
            launchSafPicker(SafPickerMode.RESUMED_CHANGE, sourcePath = activeDataRoot.absolutePath)
        }
    }

    private fun handlePreBootChangeTargetSelected(
        source: File,
        target: File,
        bootOnCancel: Boolean,
    ) {
        val context = activity.applicationContext
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val hasPopulatedRecovery = recoveryOverlayPopulated

        if (!bootOnCancel) {
            locationRecoveryOverlay.visibility = View.GONE
        }
        loadingOverlay.visibility = View.VISIBLE
        loadingProgress.visibility = View.VISIBLE
        configureEndpointButton.visibility = View.GONE
        loadingText.setText(R.string.data_location_validating)

        runChangeTargetValidationAsync(source, target) { outcome ->
            if (!bootOnCancel) {
                loadingOverlay.visibility = View.GONE
                if (hasPopulatedRecovery) {
                    locationRecoveryOverlay.visibility = View.VISIBLE
                }
            }
            val shouldRestoreGateOnCancel = bootOnCancel || !hasPopulatedRecovery
            val reportError: (String) -> Unit = { msg ->
                if (bootOnCancel) {
                    showResumedChangeRetryOrCancelError(source, msg)
                } else {
                    showErrorDialog(msg) {
                        if (!hasPopulatedRecovery) {
                            onRebootGate()
                        }
                    }
                }
            }

            when (outcome) {
                is ChangeValidationOutcome.Invalid -> {
                    reportError(outcome.message)
                }
                ChangeValidationOutcome.ReadyToAdopt -> {
                    var handled = false
                    val builder = AlertDialog.Builder(activity)
                        .setTitle(R.string.data_location_adopt_confirm_title)
                        .setMessage(
                            activity.getString(
                                R.string.data_location_adopt_confirm_inplace_message,
                                target.absolutePath,
                            ),
                        )
                        .setPositiveButton(R.string.data_location_adopt_confirm_now_button) { _, _ ->
                            handled = true
                            try {
                                LukerDataLocation.ensureNoMediaFile(target, defaultRoot)
                                LukerDataLocation.writeLocationState(
                                    LukerDataLocation.pointerFile(context),
                                    LukerDataLocation.PointerState(dataRoot = target.absolutePath),
                                )
                                recoveryOverlayPopulated = false
                                locationRecoveryOverlay.visibility = View.GONE
                                onRebootGate()
                            } catch (t: Throwable) {
                                reportError(t.message ?: t.javaClass.simpleName)
                            }
                        }
                        .setNegativeButton(android.R.string.cancel) { _, _ ->
                            handled = true
                            if (shouldRestoreGateOnCancel) onRebootGate()
                        }
                    if (shouldRestoreGateOnCancel) {
                        builder.setGuardedOnDismissListener { if (!handled) onRebootGate() }
                    }
                    showManagedDialog(builder.create())
                }
                ChangeValidationOutcome.ReadyToMove -> {
                    var handled = false
                    val builder = AlertDialog.Builder(activity)
                        .setTitle(R.string.data_location_move_confirm_title)
                        .setMessage(
                            activity.getString(
                                R.string.data_location_move_confirm_inplace_message,
                                target.absolutePath,
                            ),
                        )
                        .setPositiveButton(R.string.data_location_move_confirm_now_button) { _, _ ->
                            handled = true
                            val createdAncestor = findFirstMissingAncestor(target)
                            try {
                                ensureDirectoryReadyAndWritable(target)
                                val identity = LukerDataLocation.directoryIdentity(target)
                                LukerDataLocation.writeLocationState(
                                    LukerDataLocation.pointerFile(context),
                                    LukerDataLocation.PointerState(
                                        dataRoot = source.absolutePath,
                                        pendingMoveTo = target.absolutePath,
                                        pendingMoveToIdentity = identity,
                                    ),
                                )
                                recoveryOverlayPopulated = false
                                locationRecoveryOverlay.visibility = View.GONE
                                onRebootGate()
                            } catch (t: Throwable) {
                                if (createdAncestor != null) {
                                    runCatching { createdAncestor.deleteRecursively() }
                                }
                                reportError(t.message ?: t.javaClass.simpleName)
                            }
                        }
                        .setNegativeButton(android.R.string.cancel) { _, _ ->
                            handled = true
                            if (shouldRestoreGateOnCancel) onRebootGate()
                        }
                    if (shouldRestoreGateOnCancel) {
                        builder.setGuardedOnDismissListener { if (!handled) onRebootGate() }
                    }
                    showManagedDialog(builder.create())
                }
            }
        }
    }

    private fun showResumedChangeRetryOrCancelError(source: File, message: String) {
        var handled = false
        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(R.string.data_location_invalid_dialog_title)
                .setMessage(message)
                .setPositiveButton(R.string.data_location_choose_another_folder) { _, _ ->
                    handled = true
                    launchSafPicker(SafPickerMode.RESUMED_CHANGE, sourcePath = source.absolutePath)
                }
                .setNegativeButton(android.R.string.cancel) { _, _ ->
                    handled = true
                    onRebootGate()
                }
                .setGuardedOnDismissListener {
                    if (!handled) {
                        onRebootGate()
                    }
                }
                .create(),
        )
    }

    // -------------------------------------------------------------------------
    // In-app settings change flow (running Node + WebView)
    // -------------------------------------------------------------------------

    fun startInAppChangeFlow() {
        val context = activity.applicationContext
        val selection = LukerEndpointConfig.load(context)
        if (selection.isLite || !selection.usesDefaultLocalRuntime) {
            onDispatchBridgeResult(
                false,
                false,
                activity.getString(R.string.lite_local_runtime_unavailable),
            )
            return
        }
        if (inAppChangeInFlight) {
            onDispatchBridgeResult(false, true, null)
            return
        }
        inAppChangeInFlight = true

        val initialLocation = LukerDataLocation.resolveLocation(context)
        if (initialLocation.error != null) {
            finishInAppChangeWithError(initialLocation.error.message)
            return
        }

        if (initialLocation.state?.pendingDeleteFrom != null) {
            Thread({
                try {
                    LukerDataLocationBootGate.finishPendingCleanupSynchronized(context)
                    activity.runOnUiThread {
                        if (tearingDown || activity.isFinishing || activity.isDestroyed) {
                            inAppChangeInFlight = false
                        } else {
                            presentInAppChangeChoices()
                        }
                    }
                } catch (t: Throwable) {
                    activity.runOnUiThread {
                        finishInAppChangeWithError(t.message ?: t.javaClass.simpleName)
                    }
                }
            }, "luker-data-pre-change-cleanup").apply { isDaemon = true }.start()
            return
        }

        presentInAppChangeChoices()
    }

    private fun presentInAppChangeChoices() {
        val context = activity.applicationContext
        val location = LukerDataLocation.resolveLocation(context)
        if (location.error != null) {
            finishInAppChangeWithError(location.error.message)
            return
        }

        val currentActive = location.activeDataRoot
        val defaultRoot = location.defaultDataRoot
        if (LukerDataLocation.isCustomLocation(currentActive, defaultRoot)) {
            var handled = false
            val items = arrayOf(
                activity.getString(R.string.data_location_choose_another_folder),
                activity.getString(R.string.data_location_move_to_private),
            )
            showManagedDialog(
                AlertDialog.Builder(activity)
                    .setTitle(R.string.data_location_change_dialog_title)
                    .setItems(items) { _, which ->
                        handled = true
                        if (which == 0) {
                            startInAppCustomPickerOrPermission()
                        } else {
                            validateAndConfirmInAppChangeTarget(currentActive, defaultRoot)
                        }
                    }
                    .setNegativeButton(android.R.string.cancel) { _, _ ->
                        handled = true
                        finishInAppChangeCanceled()
                    }
                    .setGuardedOnDismissListener {
                        if (!handled) {
                            finishInAppChangeCanceled()
                        }
                    }
                    .create(),
            )
        } else {
            startInAppCustomPickerOrPermission()
        }
    }

    private fun startInAppCustomPickerOrPermission() {
        chooseCustomFolderWithPermissionCheck(
            safMode = SafPickerMode.IN_APP_CHANGE,
            permissionMode = PermissionRequestMode.IN_APP_CHANGE,
            pendingFlow = LukerDataLocation.PendingPickerFlow.CHANGE,
            onRationaleCancel = { finishInAppChangeCanceled() },
        )
    }

    private fun validateAndConfirmInAppChangeTarget(source: File, target: File) {
        val defaultRoot = LukerDataLocation.defaultDataRoot(activity.applicationContext)
        runChangeTargetValidationAsync(source, target) { outcome ->
            when (outcome) {
                is ChangeValidationOutcome.Invalid -> showInAppInvalidErrorAndCancel(outcome.message)
                ChangeValidationOutcome.ReadyToAdopt -> confirmInAppAdopt(target, defaultRoot)
                ChangeValidationOutcome.ReadyToMove -> confirmInAppMove(source, target)
            }
        }
    }

    private fun runChangeTargetValidationAsync(
        source: File,
        target: File,
        onComplete: (ChangeValidationOutcome) -> Unit,
    ) {
        val context = activity.applicationContext
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val primaryRoot = LukerDataLocationBootGate.primaryExternalStorageRoot()
        val appInternalRoot = LukerDataLocationBootGate.appInternalRoot(context)
        val runtimeRoot = LukerDataLocationBootGate.runtimeRoot(context)
        val seq = ++validationSequence

        Thread({
            val outcome = evaluateChangeTarget(
                source = source,
                target = target,
                defaultDataRoot = defaultRoot,
                primaryStorageRoot = primaryRoot,
                appInternalRoot = appInternalRoot,
                runtimeRoot = runtimeRoot,
            )
            activity.runOnUiThread {
                if (tearingDown || activity.isFinishing || activity.isDestroyed || seq != validationSequence) {
                    return@runOnUiThread
                }
                onComplete(outcome)
            }
        }, "luker-data-validate").apply { isDaemon = true }.start()
    }

    private fun evaluateChangeTarget(
        source: File,
        target: File,
        defaultDataRoot: File,
        primaryStorageRoot: File,
        appInternalRoot: File,
        runtimeRoot: File,
    ): ChangeValidationOutcome {
        val classified = LukerDataLocation.classifyChangeTarget(
            target = target,
            source = source,
            defaultDataRoot = defaultDataRoot,
            primaryStorageRoot = primaryStorageRoot,
            appInternalRoot = appInternalRoot,
            runtimeRoot = runtimeRoot,
        )
        if (classified is LukerDataLocation.TargetClassification.Reject) {
            return ChangeValidationOutcome.Invalid(
                LukerDataLocationBootGate.formatRejectReason(activity, classified.reason),
            )
        }

        if (classified == LukerDataLocation.TargetClassification.Adopt) {
            return try {
                LukerDataLocation.validateWritableDirectory(target)
                ChangeValidationOutcome.ReadyToAdopt
            } catch (t: Throwable) {
                ChangeValidationOutcome.Invalid(formatNotWritableError(t))
            }
        }

        try {
            LukerDataLocation.validateTargetWritable(target)
        } catch (t: Throwable) {
            return ChangeValidationOutcome.Invalid(formatNotWritableError(t))
        }

        val space = try {
            LukerDataLocation.checkFreeSpace(source, target)
        } catch (t: Throwable) {
            return ChangeValidationOutcome.Invalid(t.message ?: t.javaClass.simpleName)
        }

        if (!space.enough) {
            return ChangeValidationOutcome.Invalid(formatInsufficientSpaceError(space))
        }

        return ChangeValidationOutcome.ReadyToMove
    }

    private fun confirmInAppMove(source: File, target: File) {
        if (activity.isFinishing || activity.isDestroyed) {
            inAppChangeInFlight = false
            return
        }
        val context = activity.applicationContext
        var handled = false
        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(R.string.data_location_move_confirm_title)
                .setMessage(
                    activity.getString(
                        R.string.data_location_move_confirm_message,
                        target.absolutePath,
                    ),
                )
                .setPositiveButton(R.string.data_location_move_confirm_button) { _, _ ->
                    handled = true
                    val createdAncestor = findFirstMissingAncestor(target)
                    try {
                        ensureDirectoryReadyAndWritable(target)
                        val identity = LukerDataLocation.directoryIdentity(target)
                        LukerDataLocation.writeLocationState(
                            LukerDataLocation.pointerFile(context),
                            LukerDataLocation.PointerState(
                                dataRoot = source.absolutePath,
                                pendingMoveTo = target.absolutePath,
                                pendingMoveToIdentity = identity,
                            ),
                        )
                        triggerRestartAfterBridgeDispatch()
                    } catch (t: Throwable) {
                        if (createdAncestor != null) {
                            runCatching { createdAncestor.deleteRecursively() }
                        }
                        finishInAppChangeWithError(t.message ?: t.javaClass.simpleName)
                    }
                }
                .setNegativeButton(android.R.string.cancel) { _, _ ->
                    handled = true
                    finishInAppChangeCanceled()
                }
                .setGuardedOnDismissListener {
                    if (!handled) {
                        finishInAppChangeCanceled()
                    }
                }
                .create(),
        )
    }

    private fun confirmInAppAdopt(target: File, defaultRoot: File) {
        if (activity.isFinishing || activity.isDestroyed) {
            inAppChangeInFlight = false
            return
        }
        val context = activity.applicationContext
        var handled = false
        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(R.string.data_location_adopt_confirm_title)
                .setMessage(
                    activity.getString(
                        R.string.data_location_adopt_confirm_message,
                        target.absolutePath,
                    ),
                )
                .setPositiveButton(R.string.data_location_adopt_confirm_button) { _, _ ->
                    handled = true
                    try {
                        LukerDataLocation.ensureNoMediaFile(target, defaultRoot)
                        LukerDataLocation.writeLocationState(
                            LukerDataLocation.pointerFile(context),
                            LukerDataLocation.PointerState(dataRoot = target.absolutePath),
                        )
                        triggerRestartAfterBridgeDispatch()
                    } catch (t: Throwable) {
                        finishInAppChangeWithError(t.message ?: t.javaClass.simpleName)
                    }
                }
                .setNegativeButton(android.R.string.cancel) { _, _ ->
                    handled = true
                    finishInAppChangeCanceled()
                }
                .setGuardedOnDismissListener {
                    if (!handled) {
                        finishInAppChangeCanceled()
                    }
                }
                .create(),
        )
    }

    private fun triggerRestartAfterBridgeDispatch() {
        inAppChangeInFlight = false
        onDispatchBridgeResult(true, false, null)
        activity.window.decorView.postDelayed({
            if (!tearingDown && !activity.isFinishing && !activity.isDestroyed) {
                LukerRestartActivity.triggerRestart(activity)
            }
        }, RESTART_DISPATCH_DELAY_MS)
    }

    private fun showInAppInvalidErrorAndCancel(message: String) {
        if (tearingDown || activity.isFinishing || activity.isDestroyed) {
            inAppChangeInFlight = false
            return
        }
        var handled = false
        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(R.string.data_location_invalid_dialog_title)
                .setMessage(message)
                .setPositiveButton(android.R.string.ok) { _, _ ->
                    handled = true
                    finishInAppChangeCanceled()
                }
                .setGuardedOnDismissListener {
                    if (!handled) {
                        finishInAppChangeCanceled()
                    }
                }
                .create(),
        )
    }

    private fun finishInAppChangeCanceled() {
        inAppChangeInFlight = false
        onDispatchBridgeResult(false, true, null)
    }

    private fun finishInAppChangeWithError(error: String) {
        inAppChangeInFlight = false
        onDispatchBridgeResult(false, false, error)
    }

    // -------------------------------------------------------------------------
    // ActivityResult callbacks for permissions & SAF picker
    // -------------------------------------------------------------------------

    fun onStoragePermissionResult() {
        val mode = pendingPermissionMode ?: return
        val fromSavedState = pendingPermissionFromSavedState
        val heldBoot = holdingBootForRestoredPicker
        val sourcePath = pendingSourcePath
        pendingPermissionMode = null
        pendingPermissionFromSavedState = false
        holdingBootForRestoredPicker = false
        pendingSourcePath = null

        val context = activity.applicationContext
        LukerDataLocation.clearPendingPickerFlow(context)

        // When the OS recreated MainActivity while returning from Settings,
        // FIRST_RUN_CHOOSE and IN_APP_CHANGE resume through PendingPickerFlow in onCreate.
        if (fromSavedState && !heldBoot) {
            if (pendingSafMode != null) {
                return
            }
            if (mode == PermissionRequestMode.IN_APP_CHANGE) {
                return
            }
            if ((mode == PermissionRequestMode.RECOVERY_GRANT ||
                    mode == PermissionRequestMode.RECOVERY_CHOOSE_CUSTOM ||
                    mode == PermissionRequestMode.STEP3_RETARGET_CUSTOM) &&
                !isBlockingOverlayVisible()
            ) {
                return
            }
        }

        val granted = LukerDataLocationBootGate.hasExternalStoragePermission(context)

        when (mode) {
            PermissionRequestMode.FIRST_RUN_CHOOSE -> {
                if (granted) {
                    selectFirstRunOption(custom = true)
                    launchSafPicker(SafPickerMode.FIRST_RUN)
                } else {
                    showPermissionDeniedToast()
                }
            }
            PermissionRequestMode.IN_APP_CHANGE -> {
                if (granted) {
                    launchSafPicker(SafPickerMode.IN_APP_CHANGE)
                } else {
                    finishInAppChangeCanceled()
                }
            }
            PermissionRequestMode.RECOVERY_GRANT -> onRebootGate()
            PermissionRequestMode.RECOVERY_CHOOSE_CUSTOM -> {
                if (granted) {
                    launchSafPicker(SafPickerMode.RECOVERY)
                } else {
                    showPermissionDeniedToast()
                    if (heldBoot || !isBlockingOverlayVisible()) {
                        onRebootGate()
                    }
                }
            }
            PermissionRequestMode.STEP3_RETARGET_CUSTOM -> {
                if (granted && !sourcePath.isNullOrBlank()) {
                    launchSafPicker(SafPickerMode.STEP3_RETARGET, sourcePath = sourcePath)
                } else {
                    if (!granted) {
                        showPermissionDeniedToast()
                    }
                    if (heldBoot || !isBlockingOverlayVisible()) {
                        onRebootGate()
                    }
                }
            }
        }
    }

    fun onSafTreePickerResult(resultCode: Int, data: Intent?) {
        val mode = pendingSafMode ?: return
        val heldBoot = holdingBootForRestoredPicker
        val sourcePath = pendingSourcePath
        pendingSafMode = null
        pendingSafFromSavedState = false
        holdingBootForRestoredPicker = false
        pendingSourcePath = null

        val treeUri = if (resultCode == Activity.RESULT_OK) data?.data else null
        when (mode) {
            SafPickerMode.FIRST_RUN -> handleFirstRunSafResult(treeUri)
            SafPickerMode.IN_APP_CHANGE -> {
                if (treeUri == null) {
                    finishInAppChangeCanceled()
                    return
                }
                val resolved = LukerDataLocation.resolvePrimaryExternalTreeUri(
                    treeUri,
                    LukerDataLocationBootGate.primaryExternalStorageRoot(),
                )
                if (resolved !is LukerDataLocation.TreeUriResolution.Resolved) {
                    showInAppInvalidErrorAndCancel(
                        LukerDataLocationBootGate.formatTreeUriError(activity, resolved),
                    )
                    return
                }
                val location = LukerDataLocation.resolveLocation(activity.applicationContext)
                if (location.error != null) {
                    finishInAppChangeWithError(location.error.message)
                    return
                }
                validateAndConfirmInAppChangeTarget(location.activeDataRoot, resolved.file)
            }
            SafPickerMode.RESUMED_CHANGE -> {
                val source = sourcePath?.let(::File)
                    ?: LukerDataLocation.resolveLocation(activity.applicationContext).activeDataRoot
                if (treeUri == null) {
                    onRebootGate()
                    return
                }
                val resolved = LukerDataLocation.resolvePrimaryExternalTreeUri(
                    treeUri,
                    LukerDataLocationBootGate.primaryExternalStorageRoot(),
                )
                if (resolved !is LukerDataLocation.TreeUriResolution.Resolved) {
                    showResumedChangeRetryOrCancelError(
                        source,
                        LukerDataLocationBootGate.formatTreeUriError(activity, resolved),
                    )
                    return
                }
                handlePreBootChangeTargetSelected(source, resolved.file, bootOnCancel = true)
            }
            SafPickerMode.RECOVERY -> {
                if (treeUri == null) {
                    if (heldBoot || !isBlockingOverlayVisible()) {
                        onRebootGate()
                    }
                    return
                }
                val resolved = LukerDataLocation.resolvePrimaryExternalTreeUri(
                    treeUri,
                    LukerDataLocationBootGate.primaryExternalStorageRoot(),
                )
                if (resolved !is LukerDataLocation.TreeUriResolution.Resolved) {
                    showErrorDialog(LukerDataLocationBootGate.formatTreeUriError(activity, resolved)) {
                        if (heldBoot || !isBlockingOverlayVisible()) {
                            onRebootGate()
                        }
                    }
                    return
                }
                handleRecoveryTargetSelected(resolved.file)
            }
            SafPickerMode.STEP3_RETARGET -> {
                val source = sourcePath?.let(::File)
                if (source == null || treeUri == null) {
                    if (heldBoot || !isBlockingOverlayVisible()) {
                        onRebootGate()
                    }
                    return
                }
                val resolved = LukerDataLocation.resolvePrimaryExternalTreeUri(
                    treeUri,
                    LukerDataLocationBootGate.primaryExternalStorageRoot(),
                )
                if (resolved !is LukerDataLocation.TreeUriResolution.Resolved) {
                    showErrorDialog(LukerDataLocationBootGate.formatTreeUriError(activity, resolved)) {
                        if (heldBoot || !isBlockingOverlayVisible()) {
                            onRebootGate()
                        }
                    }
                    return
                }
                handlePreBootChangeTargetSelected(source, resolved.file, bootOnCancel = false)
            }
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private fun chooseCustomFolderWithPermissionCheck(
        safMode: SafPickerMode,
        permissionMode: PermissionRequestMode,
        sourcePath: String? = null,
        pendingFlow: LukerDataLocation.PendingPickerFlow? = null,
        onRationaleCancel: () -> Unit = {},
    ) {
        val context = activity.applicationContext
        if (LukerDataLocationBootGate.hasExternalStoragePermission(context)) {
            launchSafPicker(safMode, sourcePath = sourcePath)
            return
        }
        showPermissionRationaleDialog(
            onContinue = {
                if (pendingFlow != null) {
                    LukerDataLocation.savePendingPickerFlow(context, pendingFlow)
                }
                requestExternalStoragePermission(permissionMode, sourcePath = sourcePath)
            },
            onCancel = onRationaleCancel,
        )
    }

    private fun requestExternalStoragePermission(
        mode: PermissionRequestMode,
        sourcePath: String? = null,
    ) {
        pendingPermissionMode = mode
        pendingPermissionFromSavedState = false
        pendingSourcePath = sourcePath
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val appIntent = Intent(
                Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                Uri.fromParts("package", activity.packageName, null),
            )
            try {
                launchManageStoragePermission(appIntent)
                return
            } catch (_: ActivityNotFoundException) {
                val fallbackIntent = Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
                try {
                    launchManageStoragePermission(fallbackIntent)
                    return
                } catch (e: ActivityNotFoundException) {
                    handlePermissionOrPickerLaunchFailure(mode, e)
                }
            }
        } else {
            try {
                launchLegacyStoragePermissions()
            } catch (e: ActivityNotFoundException) {
                handlePermissionOrPickerLaunchFailure(mode, e)
            }
        }
    }

    private fun handlePermissionOrPickerLaunchFailure(
        mode: PermissionRequestMode,
        error: Throwable,
    ) {
        Log.e(TAG, "Failed to launch storage permission UI", error)
        pendingPermissionMode = null
        pendingPermissionFromSavedState = false
        pendingSourcePath = null
        LukerDataLocation.clearPendingPickerFlow(activity.applicationContext)
        val message = activity.getString(R.string.data_location_picker_unavailable)
        if (mode == PermissionRequestMode.IN_APP_CHANGE) {
            finishInAppChangeWithError(message)
        } else {
            Toast.makeText(activity, message, Toast.LENGTH_LONG).show()
        }
    }

    private fun launchSafPicker(mode: SafPickerMode, sourcePath: String? = null) {
        pendingSafMode = mode
        pendingSafFromSavedState = false
        pendingSourcePath = sourcePath
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        try {
            launchSafTreePicker(intent)
        } catch (e: ActivityNotFoundException) {
            Log.e(TAG, "Failed to launch ACTION_OPEN_DOCUMENT_TREE", e)
            pendingSafMode = null
            pendingSafFromSavedState = false
            pendingSourcePath = null
            val message = activity.getString(R.string.data_location_picker_unavailable)
            when (mode) {
                SafPickerMode.IN_APP_CHANGE -> finishInAppChangeWithError(message)
                SafPickerMode.RESUMED_CHANGE -> {
                    Toast.makeText(activity, message, Toast.LENGTH_LONG).show()
                    onRebootGate()
                }
                else -> showErrorDialog(message) {
                    if (!isBlockingOverlayVisible()) {
                        onRebootGate()
                    }
                }
            }
        }
    }

    private fun showPermissionRationaleDialog(
        onContinue: () -> Unit,
        onCancel: () -> Unit,
    ) {
        var handled = false
        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(R.string.data_location_permission_rationale_title)
                .setMessage(R.string.data_location_permission_rationale_message)
                .setPositiveButton(R.string.data_location_permission_rationale_continue) { _, _ ->
                    handled = true
                    onContinue()
                }
                .setNegativeButton(android.R.string.cancel) { _, _ ->
                    handled = true
                    onCancel()
                }
                .setGuardedOnDismissListener {
                    if (!handled) {
                        onCancel()
                    }
                }
                .create(),
        )
    }

    private fun showPermissionDeniedToast() {
        Toast.makeText(
            activity,
            activity.getString(R.string.data_location_permission_denied_toast),
            Toast.LENGTH_SHORT,
        ).show()
    }

    private fun formatNotWritableError(error: Throwable): String {
        return activity.getString(
            R.string.data_location_error_not_writable_detail,
            error.message ?: error.javaClass.simpleName,
        )
    }

    private fun formatInsufficientSpaceError(space: LukerDataLocation.SpaceCheckResult): String {
        val detail = activity.getString(
            R.string.data_location_error_no_space_detail,
            LukerDataLocationBootGate.formatByteSize(space.requiredBytes),
            LukerDataLocationBootGate.formatByteSize(space.availableBytes ?: 0L),
        )
        return "${activity.getString(R.string.data_location_error_no_space)}\n\n$detail"
    }

    private fun ensureDirectoryReadyAndWritable(target: File) {
        if (!target.exists() && !target.mkdirs() && !target.isDirectory) {
            throw IOException("Failed to create ${target.absolutePath}")
        }
        LukerDataLocation.validateWritableDirectory(target)
    }

    private fun showErrorDialog(message: String, onDismiss: (() -> Unit)? = null) {
        if (tearingDown || activity.isFinishing || activity.isDestroyed) return
        val builder = AlertDialog.Builder(activity)
            .setTitle(R.string.data_location_invalid_dialog_title)
            .setMessage(message)
            .setPositiveButton(android.R.string.ok, null)
        if (onDismiss != null) {
            builder.setGuardedOnDismissListener { onDismiss() }
        }
        showManagedDialog(builder.create())
    }

    private fun shouldSuppressDialogDismiss(dialog: DialogInterface): Boolean {
        if (activeDialog === dialog) {
            activeDialog = null
        }
        val wasSuppressed = suppressedDismissDialogs.remove(dialog)
        return wasSuppressed ||
            suppressDialogDismissCallbacks ||
            tearingDown ||
            activity.isFinishing ||
            activity.isDestroyed
    }

    private fun AlertDialog.Builder.setGuardedOnDismissListener(onDismiss: () -> Unit): AlertDialog.Builder {
        return setOnDismissListener { dialog ->
            if (shouldSuppressDialogDismiss(dialog)) {
                return@setOnDismissListener
            }
            onDismiss()
        }
    }

    private fun showManagedDialog(dialog: AlertDialog) {
        if (tearingDown || activity.isFinishing || activity.isDestroyed) return
        activeDialog?.let { previous ->
            if (previous !== dialog && previous.isShowing) {
                suppressedDismissDialogs.add(previous)
                suppressDialogDismissCallbacks = true
                try {
                    previous.dismiss()
                } finally {
                    suppressDialogDismissCallbacks = false
                }
            }
        }
        activeDialog = dialog
        dialog.show()
    }

    private fun findFirstMissingAncestor(target: File): File? {
        var current: File? = target.absoluteFile
        var highestMissing: File? = null
        while (current != null) {
            if (Files.exists(current.toPath(), LinkOption.NOFOLLOW_LINKS)) {
                return highestMissing
            }
            highestMissing = current
            current = current.parentFile
        }
        return highestMissing
    }

    private fun installSafeAreaInsets(view: View) {
        val baseLeft = view.paddingLeft
        val baseTop = view.paddingTop
        val baseRight = view.paddingRight
        val baseBottom = view.paddingBottom
        ViewCompat.setOnApplyWindowInsetsListener(view) { target, insets ->
            val safeInsets = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            target.setPadding(
                baseLeft + safeInsets.left,
                baseTop + safeInsets.top,
                baseRight + safeInsets.right,
                baseBottom + safeInsets.bottom,
            )
            insets
        }
    }

    companion object {
        private const val TAG = "LukerDataLocationUi"
        private const val RESTART_DISPATCH_DELAY_MS = 250L
        private const val STATE_PENDING_PERM_MODE = "luker_dl_perm_mode"
        private const val STATE_PENDING_SAF_MODE = "luker_dl_saf_mode"
        private const val STATE_PENDING_SOURCE_PATH = "luker_dl_source_path"
        private const val STATE_FIRST_RUN_CUSTOM_SELECTED = "luker_dl_first_run_custom"
        private const val STATE_FIRST_RUN_VALID_TARGET = "luker_dl_first_run_target"
    }
}

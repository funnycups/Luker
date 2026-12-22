// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.content.Context
import android.os.Environment
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.util.Locale
import org.json.JSONObject

internal enum class DirectoryAccessStatus {
    Ok,
    Missing,
    NotDirectory,
    NotWritable,
}

internal sealed class RecoveryKind {
    data class PointerInvalid(val error: LukerDataLocation.LocationError.PointerInvalid) : RecoveryKind()
    data class PermissionMissing(val targetRoot: File) : RecoveryKind()
    data class DirectoryUnavailable(
        val targetRoot: File,
        val status: DirectoryAccessStatus,
        val detail: String? = null,
    ) : RecoveryKind()
}

internal sealed class BootAction {
    data object SkipLocalDataGate : BootAction()

    data class ShowRecovery(val kind: RecoveryKind) : BootAction()

    data class RunPendingMove(
        val source: File,
        val target: File,
        val targetIdentity: String?,
    ) : BootAction()

    data class ShowPendingMovePermissionRecovery(
        val source: File,
        val target: File,
        val canKeepPrevious: Boolean,
    ) : BootAction()

    data class ShowFirstRun(
        val preselectCustom: Boolean,
        val autoLaunchPicker: Boolean,
    ) : BootAction()

    data class ResumeChangePicker(
        val activeDataRoot: File,
    ) : BootAction()

    data class ProceedToBoot(
        val activeDataRoot: File,
    ) : BootAction()
}

/**
 * Pure boot-gating decisions, preflight checks, and WebView bridge serialization
 * for Android custom data directory support.
 */
internal object LukerDataLocationBootGate {
    private val pendingCleanupLock = Any()
    internal val migrationLock = Any()
    @Volatile
    internal var inFlightMigrationKey: String? = null

    /**
     * Evaluates Steps 1-6 of the Android local boot gate before watchdog arming
     * or Node startup.
     */
    fun decideBootAction(
        isLite: Boolean,
        usesDefaultLocalRuntime: Boolean,
        location: LukerDataLocation.ResolvedLocation,
        needsFirstRun: Boolean,
        pendingPickerFlow: LukerDataLocation.PendingPickerFlow?,
        hasPermissionForActiveRoot: Boolean,
        hasPermissionForPendingMoveTo: Boolean,
        hasExternalStoragePermission: Boolean,
        activeDirectoryStatus: DirectoryAccessStatus,
        activeDirectoryDetail: String? = null,
        canKeepPreviousOnPendingMove: Boolean = false,
    ): BootAction {
        if (isLite || !usesDefaultLocalRuntime) {
            return BootAction.SkipLocalDataGate
        }

        when (val err = location.error) {
            is LukerDataLocation.LocationError.PointerInvalid -> {
                return BootAction.ShowRecovery(RecoveryKind.PointerInvalid(err))
            }
            null -> Unit
        }

        val state = location.state
        if (state?.pendingMoveTo != null) {
            val source = File(state.dataRoot)
            val target = File(state.pendingMoveTo)
            return if (!hasPermissionForActiveRoot || !hasPermissionForPendingMoveTo) {
                BootAction.ShowPendingMovePermissionRecovery(
                    source = source,
                    target = target,
                    canKeepPrevious = canKeepPreviousOnPendingMove,
                )
            } else {
                BootAction.RunPendingMove(
                    source = source,
                    target = target,
                    targetIdentity = state.pendingMoveToIdentity,
                )
            }
        }

        if (needsFirstRun) {
            val preselectCustom = pendingPickerFlow == LukerDataLocation.PendingPickerFlow.FIRST_RUN
            val autoLaunchPicker = preselectCustom && hasExternalStoragePermission
            return BootAction.ShowFirstRun(
                preselectCustom = preselectCustom,
                autoLaunchPicker = autoLaunchPicker,
            )
        }

        if (pendingPickerFlow == LukerDataLocation.PendingPickerFlow.CHANGE && hasExternalStoragePermission) {
            return BootAction.ResumeChangePicker(activeDataRoot = location.activeDataRoot)
        }

        if (!hasPermissionForActiveRoot) {
            return BootAction.ShowRecovery(RecoveryKind.PermissionMissing(location.activeDataRoot))
        }

        if (activeDirectoryStatus != DirectoryAccessStatus.Ok) {
            return BootAction.ShowRecovery(
                RecoveryKind.DirectoryUnavailable(
                    targetRoot = location.activeDataRoot,
                    status = activeDirectoryStatus,
                    detail = activeDirectoryDetail,
                ),
            )
        }

        return BootAction.ProceedToBoot(activeDataRoot = location.activeDataRoot)
    }

    /**
     * Resolves current disk/permission state and computes the next [BootAction]
     * while consuming any one-shot pending picker flow flag.
     */
    fun evaluateBootAction(
        context: Context,
        selection: LukerEndpointConfig.Selection,
    ): BootAction {
        if (selection.isLite || !selection.usesDefaultLocalRuntime) {
            return BootAction.SkipLocalDataGate
        }

        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val location = LukerDataLocation.resolveLocation(
            defaultDataRoot = defaultRoot,
            pointerFile = LukerDataLocation.pointerFile(context),
        )
        val pendingFlow = LukerDataLocation.consumePendingPickerFlow(context)
        val hasExternalPermission = hasExternalStoragePermission(context, defaultRoot)
        val state = location.state

        val hasPermissionForActiveRoot = LukerDataLocation.hasStoragePermissionFor(
            context = context,
            target = location.activeDataRoot,
            defaultDataRoot = defaultRoot,
        )
        val pendingMoveTarget = state?.pendingMoveTo?.let(::File)
        val hasPermissionForPendingMoveTo = pendingMoveTarget == null ||
            LukerDataLocation.hasStoragePermissionFor(
                context = context,
                target = pendingMoveTarget,
                defaultDataRoot = defaultRoot,
            )
        val canKeepPrevious = state?.pendingMoveTo != null &&
            canKeepPreviousFolder(context, location.activeDataRoot, defaultRoot)

        val needsFirstRun = LukerDataLocation.needsFirstRunSetup(
            defaultDataRoot = defaultRoot,
            internalDataRoot = internalLegacyDataRoot(context),
            legacyRuntimeDataRoot = legacyRuntimeDataRoot(context),
            location = location,
        )

        val shouldInspectActiveDir = location.error == null &&
            state?.pendingMoveTo == null &&
            !needsFirstRun &&
            !(pendingFlow == LukerDataLocation.PendingPickerFlow.CHANGE && hasExternalPermission) &&
            hasPermissionForActiveRoot

        val (activeDirStatus, activeDirDetail) = if (shouldInspectActiveDir) {
            inspectActiveDirectoryStatus(
                activeDataRoot = location.activeDataRoot,
                defaultDataRoot = defaultRoot,
                createDefaultIfMissing = !LukerDataLocation.isCustomLocation(location.activeDataRoot, defaultRoot),
            )
        } else {
            DirectoryAccessStatus.Ok to null
        }

        return decideBootAction(
            isLite = selection.isLite,
            usesDefaultLocalRuntime = selection.usesDefaultLocalRuntime,
            location = location,
            needsFirstRun = needsFirstRun,
            pendingPickerFlow = pendingFlow,
            hasPermissionForActiveRoot = hasPermissionForActiveRoot,
            hasPermissionForPendingMoveTo = hasPermissionForPendingMoveTo,
            hasExternalStoragePermission = hasExternalPermission,
            activeDirectoryStatus = activeDirStatus,
            activeDirectoryDetail = activeDirDetail,
            canKeepPreviousOnPendingMove = canKeepPrevious,
        )
    }

    fun inspectActiveDirectoryStatus(
        activeDataRoot: File,
        defaultDataRoot: File,
        createDefaultIfMissing: Boolean,
    ): Pair<DirectoryAccessStatus, String?> {
        val isCustom = LukerDataLocation.isCustomLocation(activeDataRoot, defaultDataRoot)
        val path = activeDataRoot.toPath()
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) {
            if (isCustom || !createDefaultIfMissing) {
                return DirectoryAccessStatus.Missing to null
            }
            if (!activeDataRoot.mkdirs() && !Files.isDirectory(path)) {
                return DirectoryAccessStatus.Missing to null
            }
        }
        if (!Files.isDirectory(path)) {
            return DirectoryAccessStatus.NotDirectory to null
        }
        return try {
            LukerDataLocation.validateWritableDirectory(activeDataRoot)
            DirectoryAccessStatus.Ok to null
        } catch (e: IOException) {
            DirectoryAccessStatus.NotWritable to e.message
        }
    }

    fun canKeepPreviousFolder(context: Context, source: File, defaultDataRoot: File): Boolean {
        if (!LukerDataLocation.hasStoragePermissionFor(context, source, defaultDataRoot)) {
            return false
        }
        return Files.isDirectory(source.toPath()) && source.canRead()
    }

    fun hasExternalStoragePermission(
        context: Context,
        defaultDataRoot: File = LukerDataLocation.defaultDataRoot(context),
    ): Boolean {
        val probe = File(primaryExternalStorageRoot(), "Luker")
        return LukerDataLocation.hasStoragePermissionFor(context, probe, defaultDataRoot)
    }

    fun primaryExternalStorageRoot(): File {
        return runCatching { Environment.getExternalStorageDirectory() }
            .getOrNull()
            ?: File("/storage/emulated/0")
    }

    fun appInternalRoot(context: Context): File = context.filesDir.parentFile ?: context.filesDir

    fun runtimeRoot(context: Context): File = File(context.filesDir, "luker-runtime")

    fun legacyRuntimeDataRoot(context: Context): File = File(runtimeRoot(context), "data")

    fun internalLegacyDataRoot(context: Context): File = File(context.filesDir, "luker-data")

    fun finishPendingCleanupSynchronized(context: Context) {
        synchronized(pendingCleanupLock) {
            val location = LukerDataLocation.resolveLocation(context)
            val state = location.state ?: return
            if (state.pendingDeleteFrom == null) {
                return
            }
            LukerDataLocation.finishPendingCleanup(
                pointerFile = location.pointerFile,
                state = state,
                defaultDataRoot = location.defaultDataRoot,
            )
        }
    }

    /**
     * Serializes the active data directory state for `window.LukerAndroid.getDataDirectory()`.
     */
    fun buildDataDirectoryBridgeJson(
        context: Context,
        selection: LukerEndpointConfig.Selection,
    ): String {
        if (selection.isLite || !selection.usesDefaultLocalRuntime) {
            return JSONObject()
                .put("usesLocalRuntime", false)
                .put("canChoose", false)
                .put("canOpen", false)
                .toString()
        }

        val location = LukerDataLocation.resolveLocation(context)
        if (location.error != null) {
            return JSONObject()
                .put("usesLocalRuntime", true)
                .put("canChoose", true)
                .put("canOpen", false)
                .put("error", location.error.message)
                .toString()
        }

        val activePath = location.activeDataRoot.absolutePath
        val defaultPath = location.defaultDataRoot.absolutePath
        val isCustom = LukerDataLocation.isCustomLocation(location.activeDataRoot, location.defaultDataRoot)
        return JSONObject()
            .put("path", activePath)
            .put("defaultPath", defaultPath)
            .put("isCustom", isCustom)
            .put("usesLocalRuntime", true)
            .put("canChoose", true)
            .put("canOpen", false)
            .toString()
    }

    /**
     * Builds the JavaScript snippet that dispatches `luker:data-directory-result`
     * with the matching `detail` object on `window`.
     */
    fun buildDataDirectoryResultScript(
        restarting: Boolean = false,
        canceled: Boolean = false,
        error: String? = null,
    ): String {
        val detail = JSONObject().apply {
            when {
                !error.isNullOrBlank() -> put("error", error)
                restarting -> put("restarting", true)
                canceled -> put("canceled", true)
                else -> put("canceled", true)
            }
        }
        val literal = detail.toString()
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
        return "window.dispatchEvent(new CustomEvent('luker:data-directory-result', { detail: $literal }));"
    }

    fun formatTreeUriError(
        context: Context,
        resolution: LukerDataLocation.TreeUriResolution,
    ): String {
        return when (resolution) {
            LukerDataLocation.TreeUriResolution.UnsupportedProvider ->
                context.getString(R.string.data_location_error_unsupported_provider)
            LukerDataLocation.TreeUriResolution.UnsupportedVolume ->
                context.getString(R.string.data_location_error_unsupported_volume)
            LukerDataLocation.TreeUriResolution.RootNotAllowed ->
                context.getString(R.string.data_location_error_root_not_allowed)
            LukerDataLocation.TreeUriResolution.InvalidPath ->
                context.getString(R.string.data_location_error_invalid_path)
            is LukerDataLocation.TreeUriResolution.Resolved -> ""
        }
    }

    fun formatRejectReason(
        context: Context,
        reason: LukerDataLocation.RejectReason,
    ): String {
        return when (reason) {
            LukerDataLocation.RejectReason.Same ->
                context.getString(R.string.data_location_error_same)
            LukerDataLocation.RejectReason.Nested ->
                context.getString(R.string.data_location_error_nested)
            LukerDataLocation.RejectReason.DefaultAncestor ->
                context.getString(R.string.data_location_error_default_ancestor)
            LukerDataLocation.RejectReason.AppInternal ->
                context.getString(R.string.data_location_error_app_internal)
            LukerDataLocation.RejectReason.SystemFolder ->
                context.getString(R.string.data_location_error_system_folder)
            LukerDataLocation.RejectReason.NotDirectory ->
                context.getString(R.string.data_location_error_not_directory)
            LukerDataLocation.RejectReason.Unrecognized ->
                context.getString(R.string.data_location_error_unrecognized)
        }
    }

    fun formatByteSize(bytes: Long): String {
        if (bytes < 1024L) return "$bytes B"
        val units = arrayOf("KB", "MB", "GB", "TB")
        var value = bytes.toDouble() / 1024.0
        var idx = 0
        while (value >= 1024.0 && idx < units.size - 1) {
            value /= 1024.0
            idx += 1
        }
        return String.format(Locale.ROOT, "%.1f %s", value, units[idx])
    }
}

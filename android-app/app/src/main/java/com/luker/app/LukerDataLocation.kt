// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.system.Os
import androidx.core.content.ContextCompat
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.AccessDeniedException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.FileSystemException
import java.nio.file.FileSystemLoopException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.NotDirectoryException
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.BasicFileAttributes
import java.util.Locale
import java.util.UUID
import java.util.stream.Collectors
import org.json.JSONObject
import org.json.JSONTokener

/**
 * Android custom data location state machine, SAF primary-tree resolver,
 * target directory classifier, migrator, and deferred source cleanup.
 */
object LukerDataLocation {
    const val POINTER_FILE_NAME = "data-location.json"
    const val POINTER_VERSION = 1
    const val NO_MEDIA_FILE_NAME = ".nomedia"

    private const val DEFAULT_DATA_DIR_NAME = "luker-data"
    private const val CONFIG_FILE_NAME = "config.yaml"
    private const val SAFE_MODE_SENTINEL_NAME = ".luker-safe-mode.json"
    private const val WRITE_TEST_PREFIX = ".luker-write-test-"
    private const val EXTERNAL_STORAGE_PROVIDER_AUTHORITY = "com.android.externalstorage.documents"
    private const val PRIMARY_VOLUME_ID = "primary"
    private const val PENDING_FLOW_PREFS_NAME = "luker_data_location_pending_flow"
    private const val PENDING_FLOW_KEY = "pending_flow"
    private const val IO_BUFFER_SIZE = 64 * 1024
    private const val PROGRESS_EMIT_INTERVAL_MS = 100L

    private val EXISTING_DATA_ENTRIES = listOf(
        CONFIG_FILE_NAME,
        "default-user",
        "_storage",
        "backups",
        "plugins",
        "extensions",
    )

    val SHARED_SYSTEM_DIR_NAMES: Set<String> = setOf(
        "android",
        "documents",
        "download",
        "downloads",
        "dcim",
        "pictures",
        "music",
        "movies",
        "alarms",
        "notifications",
        "ringtones",
        "podcasts",
        "audiobooks",
        "recordings",
    )

    data class PointerState(
        val version: Int = POINTER_VERSION,
        val dataRoot: String,
        val pendingMoveTo: String? = null,
        val pendingMoveToIdentity: String? = null,
        val pendingDeleteFrom: String? = null,
    )

    sealed class LocationError {
        abstract val message: String

        data class PointerInvalid(
            val pointerPath: String,
            val detail: String,
            override val message: String = "Invalid data location record at $pointerPath: $detail",
        ) : LocationError()
    }

    data class ResolvedLocation(
        val activeDataRoot: File,
        val defaultDataRoot: File,
        val pointerFile: File,
        val state: PointerState?,
        val error: LocationError?,
    )

    sealed class TreeUriResolution {
        data class Resolved(val file: File) : TreeUriResolution()
        data object UnsupportedProvider : TreeUriResolution()
        data object UnsupportedVolume : TreeUriResolution()
        data object RootNotAllowed : TreeUriResolution()
        data object InvalidPath : TreeUriResolution()
    }

    enum class RejectReason {
        Same,
        Nested,
        DefaultAncestor,
        AppInternal,
        SystemFolder,
        NotDirectory,
        Unrecognized,
    }

    sealed class TargetClassification {
        data object Empty : TargetClassification()
        data object Move : TargetClassification()
        data object Adopt : TargetClassification()
        data class Reject(val reason: RejectReason) : TargetClassification()
    }

    data class MigrationProgress(
        val copiedBytes: Long,
        val totalBytes: Long,
        val copiedFiles: Int,
        val totalFiles: Int,
    )

    data class MigrationResult(
        val copiedBytes: Long,
        val copiedFiles: Int,
    )

    data class SpaceCheckResult(
        val enough: Boolean,
        val requiredBytes: Long,
        val availableBytes: Long?,
    )

    class InsufficientSpaceException(
        val requiredBytes: Long,
        val availableBytes: Long,
        message: String,
    ) : IOException(message)

    enum class PendingPickerFlow(internal val wireValue: String) {
        FIRST_RUN("first_run"),
        CHANGE("change"),
        ;

        companion object {
            internal fun fromWireValue(value: String?): PendingPickerFlow? =
                entries.firstOrNull { it.wireValue == value }
        }
    }

    private enum class DirectoryInspection {
        MISSING,
        NOT_DIRECTORY,
        EMPTY,
        EXISTING_LUKER_DATA,
        UNRECOGNIZED,
    }

    fun defaultDataRoot(context: Context): File {
        val externalBase = context.getExternalFilesDir(null)
        if (externalBase != null) {
            return File(externalBase, DEFAULT_DATA_DIR_NAME)
        }
        return File(context.filesDir, DEFAULT_DATA_DIR_NAME)
    }

    fun pointerFile(context: Context): File = File(context.filesDir, POINTER_FILE_NAME)

    /**
     * Resolves the active data root using the app's default location and pointer file.
     */
    fun resolveLocation(context: Context): ResolvedLocation =
        resolveLocation(defaultDataRoot(context), pointerFile(context))

    /**
     * Resolves the active data root from [defaultDataRoot] and [pointerFile],
     * surfacing corrupt pointer errors instead of falling back silently.
     */
    fun resolveLocation(defaultDataRoot: File, pointerFile: File): ResolvedLocation {
        val resolvedDefault = defaultDataRoot.absoluteFile
        val resolvedPointer = pointerFile.absoluteFile
        val (state, error) = readLocationState(resolvedPointer)
        if (error != null) {
            return ResolvedLocation(
                activeDataRoot = resolvedDefault,
                defaultDataRoot = resolvedDefault,
                pointerFile = resolvedPointer,
                state = null,
                error = error,
            )
        }
        if (state != null) {
            return ResolvedLocation(
                activeDataRoot = File(state.dataRoot),
                defaultDataRoot = resolvedDefault,
                pointerFile = resolvedPointer,
                state = state,
                error = null,
            )
        }
        return ResolvedLocation(
            activeDataRoot = resolvedDefault,
            defaultDataRoot = resolvedDefault,
            pointerFile = resolvedPointer,
            state = null,
            error = null,
        )
    }

    fun samePath(a: File, b: File): Boolean = canonicalPath(a) == canonicalPath(b)

    fun isCustomLocation(path: File, defaultDataRoot: File): Boolean = !samePath(path, defaultDataRoot)

    fun readLocationState(pointerFile: File): Pair<PointerState?, LocationError?> {
        val pointerPath = pointerFile.absolutePath
        val path = pointerFile.toPath()
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) {
            return null to null
        }
        val contents = try {
            pointerFile.readText(Charsets.UTF_8)
        } catch (e: Throwable) {
            return null to LocationError.PointerInvalid(pointerPath, e.message ?: e.javaClass.simpleName)
        }

        val trimmed = contents.trim()
        if (trimmed.isEmpty()) {
            return null to LocationError.PointerInvalid(pointerPath, "the record is empty.")
        }

        val parsed = try {
            val tokener = JSONTokener(trimmed)
            val root = tokener.nextValue()
            if (root !is JSONObject) {
                return null to LocationError.PointerInvalid(pointerPath, "the record is not an object.")
            }
            if (tokener.more()) {
                return null to LocationError.PointerInvalid(pointerPath, "unexpected trailing content.")
            }
            root
        } catch (e: Throwable) {
            return null to LocationError.PointerInvalid(pointerPath, e.message ?: e.javaClass.simpleName)
        }

        return validatePointerJson(pointerPath, parsed)
    }

    fun writeLocationState(pointerFile: File, state: PointerState) {
        val validationError = validatePointerState(pointerFile.absolutePath, state)
        if (validationError != null) {
            throw IllegalArgumentException(validationError.message)
        }

        val absPointer = pointerFile.absoluteFile
        val parent = absPointer.parentFile
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory) {
            throw IOException("Failed to create pointer directory: ${parent.absolutePath}")
        }

        val json = JSONObject().apply {
            put("version", POINTER_VERSION)
            put("dataRoot", state.dataRoot)
            if (state.pendingMoveTo != null) {
                put("pendingMoveTo", state.pendingMoveTo)
            }
            if (state.pendingMoveToIdentity != null) {
                put("pendingMoveToIdentity", state.pendingMoveToIdentity)
            }
            if (state.pendingDeleteFrom != null) {
                put("pendingDeleteFrom", state.pendingDeleteFrom)
            }
        }

        val tempFile = File(parent ?: File("."), "${absPointer.name}.${UUID.randomUUID()}.tmp")
        try {
            FileOutputStream(tempFile).use { output ->
                output.write((json.toString(2) + "\n").toByteArray(Charsets.UTF_8))
                output.fd.sync()
            }
            try {
                Files.move(
                    tempFile.toPath(),
                    absPointer.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(
                    tempFile.toPath(),
                    absPointer.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                )
            }
        } finally {
            runCatching { Files.deleteIfExists(tempFile.toPath()) }
        }
    }

    fun directoryIdentity(directory: File): String {
        val path = directory.toPath()
        val attrs = Files.readAttributes(path, BasicFileAttributes::class.java)
        if (!attrs.isDirectory) {
            throw IOException("${directory.absolutePath} is not a directory.")
        }
        val key = attrs.fileKey()?.toString()?.takeIf { it.isNotBlank() }
        if (key != null) {
            return key
        }
        val osIdentity = runCatching {
            val stat = Os.stat(directory.absolutePath)
            "unix:${stat.st_dev}:${stat.st_ino}"
        }.getOrNull()
        if (osIdentity != null) {
            return osIdentity
        }
        return "path:${canonicalPath(directory)}"
    }

    fun hasExistingLukerData(directory: File): Boolean {
        val resolved = directory.absoluteFile
        for (entry in EXISTING_DATA_ENTRIES) {
            if (Files.exists(File(resolved, entry).toPath(), LinkOption.NOFOLLOW_LINKS)) {
                return true
            }
        }
        return false
    }

    fun isExistingLukerDataDirectory(directory: File): Boolean {
        val path = directory.toPath()
        if (!Files.isDirectory(path)) {
            return false
        }
        val configFile = File(directory, CONFIG_FILE_NAME).toPath()
        if (!Files.isRegularFile(configFile)) {
            return false
        }
        val defaultUserDir = File(directory, "default-user").toPath()
        val storageDir = File(directory, "_storage").toPath()
        return Files.isDirectory(defaultUserDir) || Files.isDirectory(storageDir)
    }

    fun needsFirstRunSetup(
        defaultDataRoot: File,
        internalDataRoot: File,
        legacyRuntimeDataRoot: File,
        location: ResolvedLocation,
    ): Boolean {
        if (location.error != null || location.state != null) {
            return false
        }
        val defaultPath = defaultDataRoot.toPath()
        if (Files.exists(defaultPath, LinkOption.NOFOLLOW_LINKS) && !Files.isDirectory(defaultPath)) {
            return false
        }
        if (
            hasExistingLukerData(defaultDataRoot) ||
            hasExistingLukerData(internalDataRoot) ||
            hasExistingLukerData(legacyRuntimeDataRoot)
        ) {
            return false
        }
        return true
    }

    /**
     * Checks whether the app holds POSIX storage access for [target], returning
     * true without external permissions when [target] is [defaultDataRoot].
     */
    fun hasStoragePermissionFor(context: Context, target: File, defaultDataRoot: File): Boolean {
        if (samePath(target, defaultDataRoot)) {
            return true
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                Environment.isExternalStorageManager()
            } catch (_: IndexOutOfBoundsException) {
                // Unit test environments without shadowed externalDirs throw on
                // Environment.getExternalStorageDirectory()[0]; delegate to the File overload.
                Environment.isExternalStorageManager(target)
            }
        } else {
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        }
    }

    fun resolvePrimaryExternalTreeDocumentId(
        authority: String?,
        treeDocId: String?,
        primaryStorageRoot: File,
    ): TreeUriResolution {
        if (authority != EXTERNAL_STORAGE_PROVIDER_AUTHORITY) {
            return TreeUriResolution.UnsupportedProvider
        }
        if (treeDocId.isNullOrBlank()) {
            return TreeUriResolution.InvalidPath
        }
        val colonIndex = treeDocId.indexOf(':')
        if (colonIndex < 0) {
            return TreeUriResolution.InvalidPath
        }
        if (colonIndex == 0) {
            return TreeUriResolution.UnsupportedVolume
        }
        val volumeId = treeDocId.substring(0, colonIndex)
        if (!volumeId.equals(PRIMARY_VOLUME_ID, ignoreCase = true)) {
            return TreeUriResolution.UnsupportedVolume
        }
        val rawRelative = treeDocId.substring(colonIndex + 1)
        if (rawRelative.contains('\u0000') || rawRelative.contains('\\')) {
            return TreeUriResolution.InvalidPath
        }
        val rawSegments = rawRelative.split('/')
        val cleanSegments = ArrayList<String>(rawSegments.size)
        for (segment in rawSegments) {
            if (segment.isEmpty()) {
                continue
            }
            if (segment == "." || segment == "..") {
                return TreeUriResolution.InvalidPath
            }
            cleanSegments.add(segment)
        }
        if (cleanSegments.isEmpty()) {
            return TreeUriResolution.RootNotAllowed
        }
        var resolved = primaryStorageRoot
        for (segment in cleanSegments) {
            resolved = File(resolved, segment)
        }
        return TreeUriResolution.Resolved(resolved)
    }

    fun resolvePrimaryExternalTreeUri(uri: Uri, primaryStorageRoot: File): TreeUriResolution {
        val authority = uri.authority
        if (authority != EXTERNAL_STORAGE_PROVIDER_AUTHORITY) {
            return TreeUriResolution.UnsupportedProvider
        }
        val treeDocId = runCatching {
            if (DocumentsContract.isTreeUri(uri)) {
                DocumentsContract.getTreeDocumentId(uri)
            } else {
                null
            }
        }.getOrNull() ?: extractTreeDocumentIdFromPath(uri)
        return resolvePrimaryExternalTreeDocumentId(authority, treeDocId, primaryStorageRoot)
    }

    fun classifyFirstRunTarget(
        target: File,
        defaultDataRoot: File,
        primaryStorageRoot: File,
        appInternalRoot: File,
        runtimeRoot: File,
    ): TargetClassification {
        if (samePath(target, defaultDataRoot)) {
            return when (inspectDirectory(target)) {
                DirectoryInspection.NOT_DIRECTORY -> TargetClassification.Reject(RejectReason.NotDirectory)
                DirectoryInspection.EXISTING_LUKER_DATA -> TargetClassification.Adopt
                DirectoryInspection.MISSING,
                DirectoryInspection.EMPTY,
                DirectoryInspection.UNRECOGNIZED,
                -> TargetClassification.Empty
            }
        }
        checkNonDefaultTargetGuards(
            target = target,
            defaultDataRoot = defaultDataRoot,
            primaryStorageRoot = primaryStorageRoot,
            appInternalRoot = appInternalRoot,
            runtimeRoot = runtimeRoot,
        )?.let { return it }

        return when (inspectDirectory(target)) {
            DirectoryInspection.MISSING, DirectoryInspection.EMPTY -> TargetClassification.Empty
            DirectoryInspection.NOT_DIRECTORY -> TargetClassification.Reject(RejectReason.NotDirectory)
            DirectoryInspection.EXISTING_LUKER_DATA -> TargetClassification.Adopt
            DirectoryInspection.UNRECOGNIZED -> TargetClassification.Reject(RejectReason.Unrecognized)
        }
    }

    fun classifyChangeTarget(
        target: File,
        source: File,
        defaultDataRoot: File,
        primaryStorageRoot: File,
        appInternalRoot: File,
        runtimeRoot: File,
    ): TargetClassification {
        if (!samePath(target, defaultDataRoot)) {
            checkNonDefaultTargetGuards(
                target = target,
                defaultDataRoot = defaultDataRoot,
                primaryStorageRoot = primaryStorageRoot,
                appInternalRoot = appInternalRoot,
                runtimeRoot = runtimeRoot,
            )?.let { return it }
        }
        if (samePath(target, source)) {
            return TargetClassification.Reject(RejectReason.Same)
        }
        if (isInside(source, target) || isInside(target, source)) {
            return TargetClassification.Reject(RejectReason.Nested)
        }

        return when (inspectDirectory(target)) {
            DirectoryInspection.MISSING, DirectoryInspection.EMPTY -> TargetClassification.Move
            DirectoryInspection.NOT_DIRECTORY -> TargetClassification.Reject(RejectReason.NotDirectory)
            DirectoryInspection.EXISTING_LUKER_DATA -> TargetClassification.Adopt
            DirectoryInspection.UNRECOGNIZED -> TargetClassification.Reject(RejectReason.Unrecognized)
        }
    }

    fun classifyRecoveryTarget(
        target: File,
        defaultDataRoot: File,
        primaryStorageRoot: File,
        appInternalRoot: File,
        runtimeRoot: File,
    ): TargetClassification {
        val isDefault = samePath(target, defaultDataRoot)
        if (!isDefault) {
            checkNonDefaultTargetGuards(
                target = target,
                defaultDataRoot = defaultDataRoot,
                primaryStorageRoot = primaryStorageRoot,
                appInternalRoot = appInternalRoot,
                runtimeRoot = runtimeRoot,
            )?.let { return it }
        }

        return when (inspectDirectory(target)) {
            DirectoryInspection.NOT_DIRECTORY -> TargetClassification.Reject(RejectReason.NotDirectory)
            DirectoryInspection.EXISTING_LUKER_DATA -> TargetClassification.Adopt
            DirectoryInspection.EMPTY -> TargetClassification.Empty
            DirectoryInspection.MISSING -> if (isDefault) {
                TargetClassification.Empty
            } else {
                TargetClassification.Reject(RejectReason.Unrecognized)
            }
            DirectoryInspection.UNRECOGNIZED -> TargetClassification.Reject(RejectReason.Unrecognized)
        }
    }

    fun validateWritableDirectory(directory: File) {
        if (!Files.isDirectory(directory.toPath())) {
            throw IOException("${directory.absolutePath} is not a directory.")
        }
        val probe = File(
            directory,
            "$WRITE_TEST_PREFIX${System.currentTimeMillis()}-${UUID.randomUUID()}",
        )
        try {
            FileOutputStream(probe).use { }
        } catch (e: Throwable) {
            throw IOException("Luker cannot write to ${directory.absolutePath}: ${e.message}", e)
        } finally {
            runCatching { Files.deleteIfExists(probe.toPath()) }
        }
    }

    fun validateTargetWritable(target: File) {
        var current: File? = target.absoluteFile
        while (current != null) {
            val currentPath = current.toPath()
            if (Files.exists(currentPath, LinkOption.NOFOLLOW_LINKS)) {
                if (!Files.isDirectory(currentPath)) {
                    throw IOException("${current.absolutePath} is not a directory.")
                }
                validateWritableDirectory(current)
                return
            }
            current = current.parentFile
        }
        throw IOException("Luker cannot access ${target.absolutePath}: parent directory does not exist.")
    }

    fun checkFreeSpace(source: File, target: File): SpaceCheckResult {
        val required = if (Files.isDirectory(source.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            measureDirectoryTree(source, isTopLevel = true).bytes
        } else {
            0L
        }
        val available = findNearestExistingDirectory(target)?.usableSpace
            ?: throw IOException("Unable to inspect free space for ${target.absolutePath}.")
        return SpaceCheckResult(
            enough = available >= required,
            requiredBytes = required,
            availableBytes = available,
        )
    }

    fun ensureNoMediaFile(directory: File, defaultDataRoot: File) {
        if (samePath(directory, defaultDataRoot)) {
            return
        }
        if (!Files.exists(directory.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            if (!directory.mkdirs() && !directory.isDirectory) {
                throw IOException("Failed to create directory: ${directory.absolutePath}")
            }
        } else if (!Files.isDirectory(directory.toPath())) {
            throw IOException("${directory.absolutePath} is not a directory.")
        }
        val noMediaPath = File(directory, NO_MEDIA_FILE_NAME).toPath()
        if (!Files.exists(noMediaPath, LinkOption.NOFOLLOW_LINKS)) {
            Files.createFile(noMediaPath)
        }
    }

    fun migrateDataDirectory(
        source: File,
        target: File,
        targetIdentity: String?,
        defaultDataRoot: File,
        onProgress: ((MigrationProgress) -> Unit)? = null,
    ): MigrationResult = migrateDataDirectory(
        source = source,
        target = target,
        targetIdentity = targetIdentity,
        defaultDataRoot = defaultDataRoot,
        availableSpaceProvider = { it.usableSpace },
        onProgress = onProgress,
    )

    internal fun migrateDataDirectory(
        source: File,
        target: File,
        targetIdentity: String?,
        defaultDataRoot: File,
        availableSpaceProvider: (File) -> Long,
        onProgress: ((MigrationProgress) -> Unit)? = null,
    ): MigrationResult {
        val targetPath = target.toPath()
        if (!Files.exists(targetPath)) {
            throw IOException("The move target is not available: ${target.absolutePath}")
        }
        if (!Files.isDirectory(targetPath)) {
            throw IOException("The move target is not a directory: ${target.absolutePath}")
        }
        if (targetIdentity != null && directoryIdentity(target) != targetIdentity) {
            throw IOException("The move target is no longer the chosen folder: ${target.absolutePath}")
        }

        val sourcePath = source.toPath()
        if (!Files.exists(sourcePath)) {
            throw IOException("The current data folder is not available: ${source.absolutePath}")
        }
        if (!Files.isDirectory(sourcePath)) {
            throw IOException("The current data folder is not a directory: ${source.absolutePath}")
        }
        if (samePath(source, target) || isInside(source, target) || isInside(target, source)) {
            throw IOException("The move target overlaps the current data folder: ${target.absolutePath}")
        }
        if (isInside(target, defaultDataRoot)) {
            throw IOException("The move target contains the default data folder: ${target.absolutePath}")
        }

        assertNoSourceInternalSymlinks(source)

        val counted = measureDirectoryTree(source, isTopLevel = true)

        // Clean partial files from an interrupted prior attempt before checking free space and copying.
        deleteChildrenNoFollow(target)

        val availableBytes = availableSpaceProvider(target)
        if (availableBytes < counted.bytes) {
            throw InsufficientSpaceException(
                requiredBytes = counted.bytes,
                availableBytes = availableBytes,
                message = "Insufficient free space in ${target.absolutePath}: required ${counted.bytes} bytes, available $availableBytes bytes.",
            )
        }

        var copiedBytes = 0L
        var copiedFiles = 0
        var lastEmitAtMs = 0L
        val buffer = ByteArray(IO_BUFFER_SIZE)

        fun emit(force: Boolean = false) {
            val callback = onProgress ?: return
            val now = System.currentTimeMillis()
            if (!force && now - lastEmitAtMs < PROGRESS_EMIT_INTERVAL_MS) {
                return
            }
            lastEmitAtMs = now
            callback(
                MigrationProgress(
                    copiedBytes = copiedBytes,
                    totalBytes = counted.bytes,
                    copiedFiles = copiedFiles,
                    totalFiles = counted.files,
                ),
            )
        }

        emit(force = true)

        try {
            copyDirectoryTree(
                sourceDir = source,
                targetDir = target,
                isTopLevel = true,
                buffer = buffer,
                onChunkCopied = { delta ->
                    copiedBytes += delta
                    emit()
                },
                onFileCompleted = {
                    copiedFiles += 1
                    emit()
                },
            )
            if (copiedBytes != counted.bytes || copiedFiles != counted.files) {
                throw IOException(
                    "Copied $copiedBytes of ${counted.bytes} bytes ($copiedFiles of ${counted.files} files) from ${source.absolutePath}.",
                )
            }
            ensureNoMediaFile(target, defaultDataRoot)
        } catch (t: Throwable) {
            runCatching { deleteChildrenNoFollow(target) }
            throw t
        }

        emit(force = true)
        return MigrationResult(copiedBytes = copiedBytes, copiedFiles = copiedFiles)
    }

    fun finishPendingCleanup(
        pointerFile: File,
        state: PointerState,
        defaultDataRoot: File,
    ): PointerState {
        val pendingSource = state.pendingDeleteFrom ?: return state
        val activeTarget = File(state.dataRoot)
        if (!isExistingLukerDataDirectory(activeTarget)) {
            throw IOException("Refusing to delete old data folder $pendingSource: active target ${activeTarget.absolutePath} does not contain valid Luker data.")
        }
        val sourceDir = File(pendingSource)
        if (Files.exists(sourceDir.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            if (samePath(sourceDir, defaultDataRoot)) {
                deleteChildrenNoFollow(sourceDir, preserveFile = pointerFile)
            } else {
                deleteEntryNoFollow(sourceDir)
            }
        }
        val next = PointerState(
            version = POINTER_VERSION,
            dataRoot = state.dataRoot,
        )
        writeLocationState(pointerFile, next)
        return next
    }

    fun savePendingPickerFlow(context: Context, flow: PendingPickerFlow) {
        context.getSharedPreferences(PENDING_FLOW_PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(PENDING_FLOW_KEY, flow.wireValue)
            .commit()
    }

    fun consumePendingPickerFlow(context: Context): PendingPickerFlow? {
        val prefs = context.getSharedPreferences(PENDING_FLOW_PREFS_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(PENDING_FLOW_KEY, null)
        if (raw != null) {
            prefs.edit().remove(PENDING_FLOW_KEY).commit()
        }
        return PendingPickerFlow.fromWireValue(raw)
    }

    fun clearPendingPickerFlow(context: Context) {
        context.getSharedPreferences(PENDING_FLOW_PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(PENDING_FLOW_KEY)
            .commit()
    }

    private fun validatePointerJson(
        pointerPath: String,
        json: JSONObject,
    ): Pair<PointerState?, LocationError?> {
        if (json.has("version")) {
            val rawVersion = json.opt("version")
            val versionValue = when (rawVersion) {
                is Int -> rawVersion.toLong()
                is Long -> rawVersion
                else -> null
            }
            if (versionValue != POINTER_VERSION.toLong()) {
                return null to LocationError.PointerInvalid(pointerPath, "unsupported version $rawVersion.")
            }
        }

        val dataRoot = json.opt("dataRoot") as? String
        if (dataRoot.isNullOrBlank() || !isAbsolutePathString(dataRoot)) {
            return null to LocationError.PointerInvalid(pointerPath, "dataRoot must be an absolute path.")
        }

        val pendingMoveTo = readOptionalStringField(json, "pendingMoveTo")
            ?: return null to LocationError.PointerInvalid(pointerPath, "pendingMoveTo must be a string.")
        val pendingMoveToIdentity = readOptionalStringField(json, "pendingMoveToIdentity")
            ?: return null to LocationError.PointerInvalid(pointerPath, "pendingMoveToIdentity must be a string.")
        val pendingDeleteFrom = readOptionalStringField(json, "pendingDeleteFrom")
            ?: return null to LocationError.PointerInvalid(pointerPath, "pendingDeleteFrom must be a string.")

        val candidate = PointerState(
            version = POINTER_VERSION,
            dataRoot = dataRoot,
            pendingMoveTo = pendingMoveTo.value,
            pendingMoveToIdentity = pendingMoveToIdentity.value,
            pendingDeleteFrom = pendingDeleteFrom.value,
        )
        val error = validatePointerState(pointerPath, candidate)
        if (error != null) {
            return null to error
        }
        return candidate to null
    }

    private class OptionalString(val value: String?)

    private fun readOptionalStringField(
        json: JSONObject,
        key: String,
    ): OptionalString? {
        if (!json.has(key)) {
            return OptionalString(null)
        }
        val raw = json.opt(key)
        return if (raw is String) OptionalString(raw) else null
    }

    private fun validatePointerState(pointerPath: String, state: PointerState): LocationError.PointerInvalid? {
        if (state.version != POINTER_VERSION) {
            return LocationError.PointerInvalid(pointerPath, "unsupported version ${state.version}.")
        }
        if (state.dataRoot.isBlank() || !isAbsolutePathString(state.dataRoot)) {
            return LocationError.PointerInvalid(pointerPath, "dataRoot must be an absolute path.")
        }
        if (state.pendingMoveTo != null && state.pendingDeleteFrom != null) {
            return LocationError.PointerInvalid(pointerPath, "pendingMoveTo and pendingDeleteFrom cannot coexist.")
        }
        if (state.pendingMoveToIdentity != null && state.pendingMoveTo == null) {
            return LocationError.PointerInvalid(pointerPath, "pendingMoveToIdentity requires pendingMoveTo.")
        }
        if (state.pendingMoveTo != null && state.pendingMoveToIdentity.isNullOrBlank()) {
            return LocationError.PointerInvalid(pointerPath, "pendingMoveTo must carry the chosen folder identity.")
        }

        val dataRootFile = File(state.dataRoot)
        for ((key, pending) in listOf(
            "pendingMoveTo" to state.pendingMoveTo,
            "pendingDeleteFrom" to state.pendingDeleteFrom,
        )) {
            if (pending == null) {
                continue
            }
            if (pending.isBlank() || !isAbsolutePathString(pending)) {
                return LocationError.PointerInvalid(pointerPath, "$key must be an absolute path.")
            }
            try {
                val pendingFile = File(pending)
                if (samePath(dataRootFile, pendingFile) || isInside(dataRootFile, pendingFile) || isInside(pendingFile, dataRootFile)) {
                    return LocationError.PointerInvalid(pointerPath, "$key must be outside dataRoot.")
                }
            } catch (e: Throwable) {
                return LocationError.PointerInvalid(pointerPath, "$key cannot be resolved: ${e.message}")
            }
        }
        return null
    }

    private fun isAbsolutePathString(value: String): Boolean {
        if (value.contains('\u0000')) {
            return false
        }
        return File(value).isAbsolute
    }

    private fun extractTreeDocumentIdFromPath(uri: Uri): String? {
        val segments = uri.pathSegments ?: return null
        if (segments.size >= 2 && segments[0] == "tree") {
            return segments[1]
        }
        return null
    }

    private fun checkNonDefaultTargetGuards(
        target: File,
        defaultDataRoot: File,
        primaryStorageRoot: File,
        appInternalRoot: File,
        runtimeRoot: File,
    ): TargetClassification.Reject? {
        if (isSystemSharedFolder(target, primaryStorageRoot)) {
            return TargetClassification.Reject(RejectReason.SystemFolder)
        }
        if (overlaps(target, appInternalRoot) || overlaps(target, runtimeRoot)) {
            return TargetClassification.Reject(RejectReason.AppInternal)
        }
        if (isInside(target, defaultDataRoot)) {
            return TargetClassification.Reject(RejectReason.DefaultAncestor)
        }
        return null
    }

    private fun isSystemSharedFolder(target: File, primaryStorageRoot: File): Boolean {
        if (samePath(target, primaryStorageRoot)) {
            return true
        }
        val canonPrimary = Paths.get(canonicalPath(primaryStorageRoot))
        val canonTarget = Paths.get(canonicalPath(target))
        if (!canonTarget.startsWith(canonPrimary) || canonTarget == canonPrimary) {
            return false
        }
        val relative = canonPrimary.relativize(canonTarget)
        if (relative.nameCount == 0) {
            return false
        }
        val firstSegment = relative.getName(0).toString().lowercase(Locale.ROOT)
        if (firstSegment == "android") {
            return true
        }
        return relative.nameCount == 1 && firstSegment in SHARED_SYSTEM_DIR_NAMES
    }

    private fun inspectDirectory(target: File): DirectoryInspection {
        if (hasNonDirectoryAncestor(target)) {
            return DirectoryInspection.NOT_DIRECTORY
        }
        val path = target.toPath()
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) {
            return DirectoryInspection.MISSING
        }
        if (!Files.isDirectory(path)) {
            return DirectoryInspection.NOT_DIRECTORY
        }
        val hasEntries = Files.list(path).use { stream -> stream.findFirst().isPresent }
        if (!hasEntries) {
            return DirectoryInspection.EMPTY
        }
        return if (isExistingLukerDataDirectory(target)) {
            DirectoryInspection.EXISTING_LUKER_DATA
        } else {
            DirectoryInspection.UNRECOGNIZED
        }
    }

    private fun hasNonDirectoryAncestor(target: File): Boolean {
        var ancestor = target.absoluteFile.parentFile
        while (ancestor != null) {
            val path = ancestor.toPath()
            if (Files.exists(path, LinkOption.NOFOLLOW_LINKS) && !Files.isDirectory(path)) {
                return true
            }
            ancestor = ancestor.parentFile
        }
        return false
    }

    private fun findNearestExistingDirectory(target: File): File? {
        var current: File? = target.absoluteFile
        while (current != null) {
            if (Files.isDirectory(current.toPath())) {
                return current
            }
            current = current.parentFile
        }
        return null
    }

    private fun canonicalPath(file: File): String {
        // Resolve symlinks along existing prefixes before normalizing unresolved `..` tails.
        val resolved = file.toPath().toAbsolutePath()
        val missing = ArrayList<String>()
        var current: Path? = resolved
        while (current != null) {
            try {
                val real = current.toRealPath()
                if (missing.isEmpty()) {
                    return real.toString()
                }
                var acc = real
                for (i in missing.indices.reversed()) {
                    acc = acc.resolve(missing[i])
                }
                return acc.normalize().toString()
            } catch (e: IOException) {
                val unresolvableTail = e is NoSuchFileException ||
                    e is NotDirectoryException ||
                    e is AccessDeniedException ||
                    (e !is FileSystemLoopException && !Files.exists(current))
                if (!unresolvableTail) {
                    throw e
                }
                val parent = current.parent ?: return resolved.normalize().toString()
                missing.add(current.fileName.toString())
                current = parent
            }
        }
        return resolved.normalize().toString()
    }

    private fun isInside(parent: File, child: File): Boolean {
        val parentPath = Paths.get(canonicalPath(parent))
        val childPath = Paths.get(canonicalPath(child))
        return parentPath != childPath && childPath.startsWith(parentPath)
    }

    private fun isSameOrInside(parent: File, child: File): Boolean =
        samePath(parent, child) || isInside(parent, child)

    private fun overlaps(a: File, b: File): Boolean =
        samePath(a, b) || isInside(a, b) || isInside(b, a)

    private fun realpathIfPresent(path: Path): File? {
        return try {
            path.toRealPath().toFile()
        } catch (e: IOException) {
            if (e is NoSuchFileException || e is NotDirectoryException || e is FileSystemException) {
                null
            } else {
                throw e
            }
        }
    }

    private fun isTransientEntry(name: String, isTopLevel: Boolean): Boolean {
        if (name == SAFE_MODE_SENTINEL_NAME || name.startsWith(WRITE_TEST_PREFIX)) {
            return true
        }
        return isTopLevel && name == NO_MEDIA_FILE_NAME
    }

    private fun assertNoSourceInternalSymlinks(source: File) {
        val sourceReal = realpathIfPresent(source.toPath()) ?: return

        fun walk(dir: File, isTopLevel: Boolean) {
            val children = Files.list(dir.toPath()).use { it.collect(Collectors.toList()) }
            for (childPath in children) {
                val name = childPath.fileName.toString()
                if (isTransientEntry(name, isTopLevel)) {
                    continue
                }
                if (Files.isSymbolicLink(childPath)) {
                    val resolved = realpathIfPresent(childPath)
                    if (resolved != null && isSameOrInside(sourceReal, resolved)) {
                        throw IOException(
                            "Cannot move $childPath: the symbolic link points into the old data folder and would not survive the move.",
                        )
                    }
                    continue
                }
                if (Files.isDirectory(childPath, LinkOption.NOFOLLOW_LINKS)) {
                    walk(childPath.toFile(), isTopLevel = false)
                }
            }
        }

        walk(source, isTopLevel = true)
    }

    private data class TreeMeasure(val files: Int, val bytes: Long)

    private fun measureDirectoryTree(dir: File, isTopLevel: Boolean): TreeMeasure {
        val children = Files.list(dir.toPath()).use { it.collect(Collectors.toList()) }
        var files = 0
        var bytes = 0L
        for (childPath in children) {
            val name = childPath.fileName.toString()
            if (isTransientEntry(name, isTopLevel)) {
                continue
            }
            if (Files.isSymbolicLink(childPath)) {
                continue
            }
            if (Files.isDirectory(childPath, LinkOption.NOFOLLOW_LINKS)) {
                val sub = measureDirectoryTree(childPath.toFile(), isTopLevel = false)
                files += sub.files
                bytes += sub.bytes
            } else if (Files.isRegularFile(childPath, LinkOption.NOFOLLOW_LINKS)) {
                files += 1
                bytes += Files.size(childPath)
            } else {
                throw IOException("Unsupported file type at $childPath.")
            }
        }
        return TreeMeasure(files = files, bytes = bytes)
    }

    private fun copyDirectoryTree(
        sourceDir: File,
        targetDir: File,
        isTopLevel: Boolean,
        buffer: ByteArray,
        onChunkCopied: (Long) -> Unit,
        onFileCompleted: () -> Unit,
    ) {
        if (!Files.exists(targetDir.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            Files.createDirectories(targetDir.toPath())
        }
        val children = Files.list(sourceDir.toPath()).use { it.collect(Collectors.toList()) }
        for (childPath in children) {
            val name = childPath.fileName.toString()
            if (isTransientEntry(name, isTopLevel)) {
                continue
            }
            val targetChild = File(targetDir, name)
            if (Files.isSymbolicLink(childPath)) {
                val linkTarget = Files.readSymbolicLink(childPath)
                try {
                    Files.createSymbolicLink(targetChild.toPath(), linkTarget)
                } catch (t: Throwable) {
                    throw IOException(
                        "Cannot migrate symbolic link $childPath -> $linkTarget to ${targetChild.absolutePath}.",
                        t,
                    )
                }
                continue
            }
            if (Files.isDirectory(childPath, LinkOption.NOFOLLOW_LINKS)) {
                copyDirectoryTree(
                    sourceDir = childPath.toFile(),
                    targetDir = targetChild,
                    isTopLevel = false,
                    buffer = buffer,
                    onChunkCopied = onChunkCopied,
                    onFileCompleted = onFileCompleted,
                )
            } else if (Files.isRegularFile(childPath, LinkOption.NOFOLLOW_LINKS)) {
                FileInputStream(childPath.toFile()).use { input ->
                    FileOutputStream(targetChild).use { output ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) {
                                break
                            }
                            if (read > 0) {
                                output.write(buffer, 0, read)
                                onChunkCopied(read.toLong())
                            }
                        }
                    }
                }
                val sourceTime = childPath.toFile().lastModified()
                if (sourceTime > 0L) {
                    targetChild.setLastModified(sourceTime)
                }
                onFileCompleted()
            } else {
                throw IOException("Unsupported file type at $childPath.")
            }
        }
    }

    private fun deleteChildrenNoFollow(directory: File, preserveFile: File? = null) {
        val dirPath = directory.toPath()
        if (!Files.isDirectory(dirPath, LinkOption.NOFOLLOW_LINKS)) {
            return
        }
        val children = Files.list(dirPath).use { it.collect(Collectors.toList()) }
        for (childPath in children) {
            val childFile = childPath.toFile()
            if (preserveFile != null && samePath(childFile, preserveFile)) {
                continue
            }
            deleteEntryNoFollow(childFile)
        }
    }

    private fun deleteEntryNoFollow(target: File) {
        val path = target.toPath()
        if (Files.isSymbolicLink(path)) {
            Files.deleteIfExists(path)
            return
        }
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) {
            return
        }
        if (Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) {
            val children = Files.list(path).use { it.collect(Collectors.toList()) }
            for (childPath in children) {
                deleteEntryNoFollow(childPath.toFile())
            }
        }
        Files.delete(path)
    }
}

package com.luker.app

import android.Manifest
import android.app.AppOpsManager
import android.app.Application
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Process
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.io.IOException
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.UPSIDE_DOWN_CAKE])
class LukerDataLocationTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun createValidDataDir(dir: File): File {
        dir.mkdirs()
        File(dir, "config.yaml").writeText("port: 8000\n")
        File(dir, "default-user").mkdirs()
        return dir
    }

    private fun createSymlinkOrSkip(link: File, target: File) {
        try {
            link.parentFile?.mkdirs()
            Files.createSymbolicLink(link.toPath(), target.toPath())
        } catch (e: Exception) {
            assumeTrue("Symbolic links not supported in this test environment: ${e.message}", false)
        }
    }

    @Test
    fun read_and_write_location_state_round_trips_and_leaves_no_temp_files() {
        val dir = temp.newFolder("ptr")
        val pointer = File(dir, LukerDataLocation.POINTER_FILE_NAME)
        val defaultRoot = temp.newFolder("default")
        val customRoot = temp.newFolder("custom")
        val pendingTarget = temp.newFolder("pending-target")
        val identity = LukerDataLocation.directoryIdentity(pendingTarget)

        val missing = LukerDataLocation.readLocationState(pointer)
        assertNull(missing.first)
        assertNull(missing.second)

        val basic = LukerDataLocation.PointerState(
            version = LukerDataLocation.POINTER_VERSION,
            dataRoot = customRoot.absolutePath,
        )
        LukerDataLocation.writeLocationState(pointer, basic)
        assertEquals(listOf(LukerDataLocation.POINTER_FILE_NAME), dir.list()?.toList())

        val (readBasic, errBasic) = LukerDataLocation.readLocationState(pointer)
        assertNull(errBasic)
        assertEquals(basic, readBasic)

        val pendingMove = LukerDataLocation.PointerState(
            version = LukerDataLocation.POINTER_VERSION,
            dataRoot = customRoot.absolutePath,
            pendingMoveTo = pendingTarget.absolutePath,
            pendingMoveToIdentity = identity,
        )
        LukerDataLocation.writeLocationState(pointer, pendingMove)
        assertEquals(listOf(LukerDataLocation.POINTER_FILE_NAME), dir.list()?.toList())

        val (readMove, errMove) = LukerDataLocation.readLocationState(pointer)
        assertNull(errMove)
        assertEquals(pendingMove, readMove)

        val pendingDelete = LukerDataLocation.PointerState(
            version = LukerDataLocation.POINTER_VERSION,
            dataRoot = customRoot.absolutePath,
            pendingDeleteFrom = defaultRoot.absolutePath,
        )
        LukerDataLocation.writeLocationState(pointer, pendingDelete)
        val (readDelete, errDelete) = LukerDataLocation.readLocationState(pointer)
        assertNull(errDelete)
        assertEquals(pendingDelete, readDelete)
    }

    @Test
    fun read_location_state_rejects_corrupt_and_invalid_schemas() {
        val dir = temp.newFolder("invalid-ptrs")
        val customRoot = temp.newFolder("custom-root")
        val otherRoot = temp.newFolder("other-root")
        val validIdentity = LukerDataLocation.directoryIdentity(otherRoot)

        val invalidPayloads = listOf(
            "{not valid json",
            "[\"array\"]",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}"} trailing""",
            """{"version":2,"dataRoot":"${customRoot.absolutePath}"}""",
            """{"version":"1","dataRoot":"${customRoot.absolutePath}"}""",
            """{"version":1,"dataRoot":"relative/path"}""",
            """{"version":1,"dataRoot":""}""",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}","pendingMoveTo":"${otherRoot.absolutePath}","pendingMoveToIdentity":"$validIdentity","pendingDeleteFrom":"${otherRoot.absolutePath}"}""",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}","pendingMoveTo":"${otherRoot.absolutePath}"}""",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}","pendingMoveTo":"${otherRoot.absolutePath}","pendingMoveToIdentity":"   "}""",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}","pendingMoveToIdentity":"$validIdentity"}""",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}","pendingMoveTo":"relative/target","pendingMoveToIdentity":"$validIdentity"}""",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}","pendingDeleteFrom":"relative/source"}""",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}","pendingMoveTo":"${customRoot.absolutePath}","pendingMoveToIdentity":"$validIdentity"}""",
            """{"version":1,"dataRoot":"${customRoot.absolutePath}","pendingMoveTo":"${File(customRoot, "nested").absolutePath}","pendingMoveToIdentity":"$validIdentity"}""",
            """{"version":1,"dataRoot":"${File(customRoot, "nested").absolutePath}","pendingDeleteFrom":"${customRoot.absolutePath}"}""",
        )

        invalidPayloads.forEachIndexed { index, payload ->
            val file = File(dir, "ptr-$index.json")
            file.writeText(payload)
            val (state, error) = LukerDataLocation.readLocationState(file)
            assertNull("Expected null state for case $index: $payload", state)
            assertTrue("Expected PointerInvalid for case $index: $payload", error is LukerDataLocation.LocationError.PointerInvalid)
        }
    }

    @Test
    fun resolve_location_with_context_and_corrupt_pointer_does_not_fallback_silently() {
        val pointer = LukerDataLocation.pointerFile(context)
        pointer.delete()

        val clean = LukerDataLocation.resolveLocation(context)
        assertEquals(LukerDataLocation.defaultDataRoot(context).absolutePath, clean.activeDataRoot.absolutePath)
        assertNull(clean.state)
        assertNull(clean.error)

        pointer.parentFile?.mkdirs()
        pointer.writeText("{corrupt")
        val broken = LukerDataLocation.resolveLocation(context)
        assertNull(broken.state)
        assertTrue(broken.error is LukerDataLocation.LocationError.PointerInvalid)
        pointer.delete()
    }

    @Test
    fun needs_first_run_setup_checks_state_error_file_conflict_and_existing_roots() {
        val root = temp.newFolder("first-run-matrix")
        val defaultRoot = File(root, "default/luker-data").apply { mkdirs() }
        val internalRoot = File(root, "internal/luker-data").apply { mkdirs() }
        val legacyRoot = File(root, "runtime/data").apply { mkdirs() }
        val pointer = File(root, LukerDataLocation.POINTER_FILE_NAME)

        val cleanLocation = LukerDataLocation.resolveLocation(defaultRoot, pointer)
        assertTrue(LukerDataLocation.needsFirstRunSetup(defaultRoot, internalRoot, legacyRoot, cleanLocation))

        // Pointer state exists -> skip
        val customTarget = File(root, "custom").apply { mkdirs() }
        LukerDataLocation.writeLocationState(
            pointer,
            LukerDataLocation.PointerState(dataRoot = customTarget.absolutePath),
        )
        assertFalse(
            LukerDataLocation.needsFirstRunSetup(
                defaultRoot,
                internalRoot,
                legacyRoot,
                LukerDataLocation.resolveLocation(defaultRoot, pointer),
            ),
        )

        // Pointer corrupt -> skip (recovery handles it)
        pointer.writeText("{broken")
        assertFalse(
            LukerDataLocation.needsFirstRunSetup(
                defaultRoot,
                internalRoot,
                legacyRoot,
                LukerDataLocation.resolveLocation(defaultRoot, pointer),
            ),
        )
        pointer.delete()

        // Existing Luker data in each legacy/default root -> skip
        File(defaultRoot, "config.yaml").writeText("port: 8000\n")
        assertFalse(LukerDataLocation.needsFirstRunSetup(defaultRoot, internalRoot, legacyRoot, cleanLocation))
        File(defaultRoot, "config.yaml").delete()

        File(internalRoot, "_storage").mkdirs()
        assertFalse(LukerDataLocation.needsFirstRunSetup(defaultRoot, internalRoot, legacyRoot, cleanLocation))
        File(internalRoot, "_storage").deleteRecursively()

        File(legacyRoot, "default-user").mkdirs()
        assertFalse(LukerDataLocation.needsFirstRunSetup(defaultRoot, internalRoot, legacyRoot, cleanLocation))
        File(legacyRoot, "default-user").deleteRecursively()

        // Default data root replaced by a regular file -> skip (startup reports NotDirectory)
        defaultRoot.deleteRecursively()
        defaultRoot.writeText("conflict")
        assertFalse(LukerDataLocation.needsFirstRunSetup(defaultRoot, internalRoot, legacyRoot, cleanLocation))
    }

    @Test
    fun is_existing_luker_data_directory_requires_config_and_user_or_storage_dir() {
        val root = temp.newFolder("existing-check")
        val configOnly = File(root, "config-only").apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
        }
        assertFalse(LukerDataLocation.isExistingLukerDataDirectory(configOnly))

        val userOnly = File(root, "user-only").apply {
            mkdirs()
            File(this, "default-user").mkdirs()
        }
        assertFalse(LukerDataLocation.isExistingLukerDataDirectory(userOnly))

        val withDefaultUser = createValidDataDir(File(root, "valid-user"))
        assertTrue(LukerDataLocation.isExistingLukerDataDirectory(withDefaultUser))

        val withStorage = File(root, "valid-storage").apply {
            mkdirs()
            File(this, "config.yaml").writeText("port: 8000\n")
            File(this, "_storage").mkdirs()
        }
        assertTrue(LukerDataLocation.isExistingLukerDataDirectory(withStorage))
    }

    @Test
    fun resolve_primary_external_tree_document_id_and_uri_validates_provider_volume_and_path() {
        val primary = temp.newFolder("primary")

        assertEquals(
            LukerDataLocation.TreeUriResolution.Resolved(File(primary, "Documents/Luker")),
            LukerDataLocation.resolvePrimaryExternalTreeDocumentId(
                "com.android.externalstorage.documents",
                "primary:Documents/Luker",
                primary,
            ),
        )
        assertEquals(
            LukerDataLocation.TreeUriResolution.Resolved(File(primary, "Luker")),
            LukerDataLocation.resolvePrimaryExternalTreeDocumentId(
                "com.android.externalstorage.documents",
                "PRIMARY:Luker",
                primary,
            ),
        )
        assertEquals(
            LukerDataLocation.TreeUriResolution.RootNotAllowed,
            LukerDataLocation.resolvePrimaryExternalTreeDocumentId(
                "com.android.externalstorage.documents",
                "primary:",
                primary,
            ),
        )
        assertEquals(
            LukerDataLocation.TreeUriResolution.InvalidPath,
            LukerDataLocation.resolvePrimaryExternalTreeDocumentId(
                "com.android.externalstorage.documents",
                "primary:Documents/../Android",
                primary,
            ),
        )
        assertEquals(
            LukerDataLocation.TreeUriResolution.UnsupportedVolume,
            LukerDataLocation.resolvePrimaryExternalTreeDocumentId(
                "com.android.externalstorage.documents",
                "1A2B-3C4D:Luker",
                primary,
            ),
        )
        assertEquals(
            LukerDataLocation.TreeUriResolution.UnsupportedProvider,
            LukerDataLocation.resolvePrimaryExternalTreeDocumentId(
                "com.android.providers.downloads.documents",
                "primary:Luker",
                primary,
            ),
        )

        val validUri = Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FLuker")
        assertEquals(
            LukerDataLocation.TreeUriResolution.Resolved(File(primary, "Documents/Luker")),
            LukerDataLocation.resolvePrimaryExternalTreeUri(validUri, primary),
        )

        val downloadsUri = Uri.parse("content://com.android.providers.downloads.documents/tree/downloads")
        assertEquals(
            LukerDataLocation.TreeUriResolution.UnsupportedProvider,
            LukerDataLocation.resolvePrimaryExternalTreeUri(downloadsUri, primary),
        )
    }

    @Test
    fun classifiers_reject_system_folders_case_variants_symlinks_internal_overlaps_and_unrecognized() {
        val sandbox = temp.newFolder("classify")
        val primary = File(sandbox, "primary").apply { mkdirs() }
        val defaultDataRoot = File(primary, "Android/data/com.luker.app/files/luker-data").apply { mkdirs() }
        val appInternalRoot = File(sandbox, "app-internal").apply { mkdirs() }
        val runtimeRoot = File(appInternalRoot, "files/luker-runtime").apply { mkdirs() }

        // Primary root and system folders (including case variants — Review Focus #2)
        val systemTargets = listOf(
            primary,
            File(primary, "Documents"),
            File(primary, "DOCUMENTS"),
            File(primary, "Download"),
            File(primary, "DCIM"),
            File(primary, "Pictures"),
            File(primary, "Android"),
            File(primary, "android/Data"),
            File(primary, "Android/data/other.app"),
        )
        for (target in systemTargets) {
            assertEquals(
                "Expected SystemFolder for ${target.path}",
                LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.SystemFolder),
                LukerDataLocation.classifyFirstRunTarget(target, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
            )
        }

        // Symlink alias to primary root and to Documents (Review Focus #2)
        val primaryAlias = File(sandbox, "sdcard-alias")
        createSymlinkOrSkip(primaryAlias, primary)
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.SystemFolder),
            LukerDataLocation.classifyFirstRunTarget(primaryAlias, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.SystemFolder),
            LukerDataLocation.classifyFirstRunTarget(
                File(primaryAlias, "DOCUMENTS"),
                defaultDataRoot,
                primary,
                appInternalRoot,
                runtimeRoot,
            ),
        )

        // App internal & runtime overlaps
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.AppInternal),
            LukerDataLocation.classifyFirstRunTarget(appInternalRoot, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.AppInternal),
            LukerDataLocation.classifyFirstRunTarget(runtimeRoot, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )

        // DefaultAncestor (when defaultDataRoot is outside primary/Android)
        val separateDefaultParent = File(sandbox, "external-app").apply { mkdirs() }
        val separateDefault = File(separateDefaultParent, "files/luker-data").apply { mkdirs() }
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.DefaultAncestor),
            LukerDataLocation.classifyFirstRunTarget(separateDefaultParent, separateDefault, primary, appInternalRoot, runtimeRoot),
        )

        // Non-directory file and path with non-directory ancestor
        val regularFile = File(primary, "LukerFile").apply { writeText("hi") }
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.NotDirectory),
            LukerDataLocation.classifyFirstRunTarget(regularFile, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.NotDirectory),
            LukerDataLocation.classifyFirstRunTarget(File(regularFile, "sub"), defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )

        // Unrecognized non-empty folder (and custom folder containing only .nomedia is still unrecognized)
        val nonEmpty = File(primary, "RandomFolder").apply {
            mkdirs()
            File(this, "photo.jpg").writeText("x")
        }
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Unrecognized),
            LukerDataLocation.classifyFirstRunTarget(nonEmpty, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        val noMediaOnly = File(primary, "NoMediaOnly").apply {
            mkdirs()
            File(this, ".nomedia").writeText("")
        }
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Unrecognized),
            LukerDataLocation.classifyFirstRunTarget(noMediaOnly, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )

        // Same and Nested (including symlink alias) in classifyChangeTarget
        val currentSource = File(primary, "Documents/Luker").apply { mkdirs() }
        val sourceAlias = File(sandbox, "current-alias")
        createSymlinkOrSkip(sourceAlias, currentSource)
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Same),
            LukerDataLocation.classifyChangeTarget(currentSource, currentSource, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Same),
            LukerDataLocation.classifyChangeTarget(sourceAlias, currentSource, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Nested),
            LukerDataLocation.classifyChangeTarget(File(currentSource, "sub"), currentSource, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Nested),
            LukerDataLocation.classifyChangeTarget(File(sourceAlias, "sub"), currentSource, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
    }

    @Test
    fun classifiers_allow_valid_subfolders_adoption_and_default_data_root() {
        val sandbox = temp.newFolder("classify-allow")
        val primary = File(sandbox, "primary").apply { mkdirs() }
        val defaultDataRoot = File(primary, "Android/data/com.luker.app/files/luker-data").apply { mkdirs() }
        val appInternalRoot = File(sandbox, "app-internal").apply { mkdirs() }
        val runtimeRoot = File(appInternalRoot, "files/luker-runtime").apply { mkdirs() }

        val emptyCustom = File(primary, "Documents/Luker").apply { mkdirs() }
        val missingCustom = File(primary, "LukerNew")
        val adoptCustom = createValidDataDir(File(primary, "Documents/LukerExisting"))

        assertEquals(
            LukerDataLocation.TargetClassification.Empty,
            LukerDataLocation.classifyFirstRunTarget(emptyCustom, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Empty,
            LukerDataLocation.classifyFirstRunTarget(missingCustom, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Adopt,
            LukerDataLocation.classifyFirstRunTarget(adoptCustom, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Empty,
            LukerDataLocation.classifyFirstRunTarget(defaultDataRoot, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )

        // classifyChangeTarget: moving back from custom to empty defaultDataRoot -> Move
        assertEquals(
            LukerDataLocation.TargetClassification.Move,
            LukerDataLocation.classifyChangeTarget(defaultDataRoot, emptyCustom, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Move,
            LukerDataLocation.classifyChangeTarget(missingCustom, defaultDataRoot, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Adopt,
            LukerDataLocation.classifyChangeTarget(adoptCustom, defaultDataRoot, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )

        // classifyRecoveryTarget: missing custom folder rejected; existing empty/adopt & defaultDataRoot escape allowed
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Unrecognized),
            LukerDataLocation.classifyRecoveryTarget(missingCustom, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Empty,
            LukerDataLocation.classifyRecoveryTarget(emptyCustom, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Adopt,
            LukerDataLocation.classifyRecoveryTarget(adoptCustom, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Empty,
            LukerDataLocation.classifyRecoveryTarget(defaultDataRoot, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
        )
    }

    @Test
    fun migrate_data_directory_copies_tree_reports_progress_creates_nomedia_and_skips_transients() {
        val sandbox = temp.newFolder("migrate-happy")
        val defaultDataRoot = File(sandbox, "default-data").apply { mkdirs() }
        val source = File(sandbox, "source").apply { mkdirs() }
        val target = File(sandbox, "target-custom").apply { mkdirs() }

        File(source, "config.yaml").writeText("port: 8000\n")
        File(source, "default-user/settings.json").apply {
            parentFile?.mkdirs()
            writeText("""{"theme":"dark"}""")
        }
        File(source, "backups").mkdirs()
        // Transient entries that must NOT be copied (Review Focus #3)
        File(source, ".luker-safe-mode.json").writeText("""{"reason":"boot-watchdog"}""")
        File(source, ".luker-write-test-12345").writeText("probe")
        File(source, ".nomedia").writeText("")
        // Nested .nomedia inside a user subdir should be preserved
        File(source, "default-user/assets/.nomedia").apply {
            parentFile?.mkdirs()
            writeText("")
        }

        val events = mutableListOf<LukerDataLocation.MigrationProgress>()
        val targetIdentity = LukerDataLocation.directoryIdentity(target)
        val result = LukerDataLocation.migrateDataDirectory(
            source = source,
            target = target,
            targetIdentity = targetIdentity,
            defaultDataRoot = defaultDataRoot,
            onProgress = { events.add(it) },
        )

        val expectedBytes = File(source, "config.yaml").length() + File(source, "default-user/settings.json").length()
        assertEquals(3, result.copiedFiles) // config.yaml, settings.json, nested .nomedia
        assertEquals(expectedBytes, result.copiedBytes)
        assertTrue(events.isNotEmpty())
        assertEquals(0L, events.first().copiedBytes)
        assertEquals(expectedBytes, events.last().copiedBytes)
        assertEquals(3, events.last().copiedFiles)
        assertEquals(3, events.last().totalFiles)

        assertEquals("port: 8000\n", File(target, "config.yaml").readText())
        assertEquals("""{"theme":"dark"}""", File(target, "default-user/settings.json").readText())
        assertTrue(File(target, "backups").isDirectory)
        assertFalse(File(target, ".luker-safe-mode.json").exists())
        assertFalse(File(target, ".luker-write-test-12345").exists())
        assertTrue(File(target, "default-user/assets/.nomedia").isFile)

        val customNoMedia = File(target, LukerDataLocation.NO_MEDIA_FILE_NAME)
        assertTrue(customNoMedia.isFile)
        assertEquals(0L, customNoMedia.length())

        // Migrating into defaultDataRoot omits .nomedia
        val backTarget = defaultDataRoot
        LukerDataLocation.migrateDataDirectory(
            source = target,
            target = backTarget,
            targetIdentity = LukerDataLocation.directoryIdentity(backTarget),
            defaultDataRoot = defaultDataRoot,
        )
        assertFalse(File(backTarget, LukerDataLocation.NO_MEDIA_FILE_NAME).exists())
        assertTrue(File(backTarget, "config.yaml").isFile)
    }

    @Test
    fun migrate_data_directory_clears_partial_leftovers_on_retry_when_identity_matches_and_rejects_mismatch() {
        val sandbox = temp.newFolder("migrate-retry")
        val defaultDataRoot = File(sandbox, "default").apply { mkdirs() }
        val source = createValidDataDir(File(sandbox, "source"))
        File(source, "default-user/chat.jsonl").writeText("hello")

        val target = File(sandbox, "target").apply { mkdirs() }
        val expectedIdentity = LukerDataLocation.directoryIdentity(target)

        // Simulate partial leftover files from interrupted earlier copy (Review Focus #1)
        File(target, "stale-partial.tmp").writeText("half-written")
        File(target, "default-user/broken.bin").apply {
            parentFile?.mkdirs()
            writeText("corrupt")
        }

        // Identity mismatch must reject and NOT wipe target
        val otherDir = File(sandbox, "other").apply { mkdirs() }
        val wrongIdentity = LukerDataLocation.directoryIdentity(otherDir)
        assertNotEquals(expectedIdentity, wrongIdentity)
        assertThrows(IOException::class.java) {
            LukerDataLocation.migrateDataDirectory(
                source = source,
                target = target,
                targetIdentity = wrongIdentity,
                defaultDataRoot = defaultDataRoot,
            )
        }
        assertTrue(File(target, "stale-partial.tmp").exists())

        // Matching identity clears partial leftovers and completes cleanly
        val result = LukerDataLocation.migrateDataDirectory(
            source = source,
            target = target,
            targetIdentity = expectedIdentity,
            defaultDataRoot = defaultDataRoot,
        )
        assertEquals(2, result.copiedFiles)
        assertFalse(File(target, "stale-partial.tmp").exists())
        assertFalse(File(target, "default-user/broken.bin").exists())
        assertEquals("hello", File(target, "default-user/chat.jsonl").readText())
        assertTrue(File(source, "default-user/chat.jsonl").isFile)
    }

    @Test
    fun migrate_data_directory_rolls_back_target_and_preserves_source_on_failure() {
        val sandbox = temp.newFolder("migrate-fail")
        val defaultDataRoot = File(sandbox, "default").apply { mkdirs() }
        val source = createValidDataDir(File(sandbox, "source"))
        val secretFile = File(source, "config.yaml")
        val badLink = File(source, "internal-link")
        createSymlinkOrSkip(badLink, secretFile)

        val target = File(sandbox, "target").apply { mkdirs() }

        assertThrows(IOException::class.java) {
            LukerDataLocation.migrateDataDirectory(
                source = source,
                target = target,
                targetIdentity = LukerDataLocation.directoryIdentity(target),
                defaultDataRoot = defaultDataRoot,
            )
        }

        assertEquals(emptyList<String>(), target.list()?.toList())
        assertTrue(secretFile.isFile)
        assertTrue(Files.isSymbolicLink(badLink.toPath()))

        // Mid-copy failure after copying earlier files rolls back partial files in target
        val midSource = createValidDataDir(File(sandbox, "mid-source"))
        File(midSource, "a-first.txt").writeText("copied-before-failure")
        val unreadable = File(midSource, "z-unreadable.txt").apply { writeText("locked") }
        val midTarget = File(sandbox, "mid-target").apply { mkdirs() }
        val midIdentity = LukerDataLocation.directoryIdentity(midTarget)
        assertTrue(unreadable.setReadable(false))
        try {
            assertThrows(IOException::class.java) {
                LukerDataLocation.migrateDataDirectory(
                    source = midSource,
                    target = midTarget,
                    targetIdentity = midIdentity,
                    defaultDataRoot = defaultDataRoot,
                )
            }
            assertEquals(emptyList<String>(), midTarget.list()?.toList())
            assertTrue(File(midSource, "a-first.txt").isFile)
            assertTrue(unreadable.exists())
        } finally {
            unreadable.setReadable(true)
        }

        // Unwritable target also preserves source 100%
        val cleanSource = createValidDataDir(File(sandbox, "clean-source"))
        val lockedTarget = File(sandbox, "locked-target").apply { mkdirs() }
        val lockedIdentity = LukerDataLocation.directoryIdentity(lockedTarget)
        assertTrue(lockedTarget.setWritable(false))
        try {
            assertThrows(IOException::class.java) {
                LukerDataLocation.migrateDataDirectory(
                    source = cleanSource,
                    target = lockedTarget,
                    targetIdentity = lockedIdentity,
                    defaultDataRoot = defaultDataRoot,
                )
            }
            assertTrue(File(cleanSource, "config.yaml").isFile)
        } finally {
            lockedTarget.setWritable(true)
        }
    }

    @Test
    fun finish_pending_cleanup_handles_default_and_custom_sources_and_rewrites_pointer() {
        val sandbox = temp.newFolder("cleanup")
        val pointer = File(sandbox, LukerDataLocation.POINTER_FILE_NAME)
        val defaultDataRoot = createValidDataDir(File(sandbox, "default"))
        val customA = createValidDataDir(File(sandbox, "custom-a")).apply {
            File(this, LukerDataLocation.NO_MEDIA_FILE_NAME).writeText("")
        }
        val customB = createValidDataDir(File(sandbox, "custom-b"))

        // Moving from default: clears children inside defaultDataRoot, keeps directory itself
        val fromDefaultState = LukerDataLocation.PointerState(
            dataRoot = customA.absolutePath,
            pendingDeleteFrom = defaultDataRoot.absolutePath,
        )
        LukerDataLocation.writeLocationState(pointer, fromDefaultState)
        val afterDefaultCleanup = LukerDataLocation.finishPendingCleanup(pointer, fromDefaultState, defaultDataRoot)
        assertNull(afterDefaultCleanup.pendingDeleteFrom)
        assertEquals(customA.absolutePath, afterDefaultCleanup.dataRoot)
        assertTrue(defaultDataRoot.isDirectory)
        assertEquals(emptyList<String>(), defaultDataRoot.list()?.toList())
        assertEquals(afterDefaultCleanup, LukerDataLocation.readLocationState(pointer).first)

        // Moving from custom: deletes custom directory itself recursively
        val fromCustomState = LukerDataLocation.PointerState(
            dataRoot = customB.absolutePath,
            pendingDeleteFrom = customA.absolutePath,
        )
        LukerDataLocation.writeLocationState(pointer, fromCustomState)
        val afterCustomCleanup = LukerDataLocation.finishPendingCleanup(pointer, fromCustomState, defaultDataRoot)
        assertNull(afterCustomCleanup.pendingDeleteFrom)
        assertFalse(customA.exists())
        assertEquals(afterCustomCleanup, LukerDataLocation.readLocationState(pointer).first)
    }

    @Test
    fun pending_picker_flow_is_one_shot_and_clearable() {
        LukerDataLocation.clearPendingPickerFlow(context)
        assertNull(LukerDataLocation.consumePendingPickerFlow(context))

        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.FIRST_RUN)
        assertEquals(LukerDataLocation.PendingPickerFlow.FIRST_RUN, LukerDataLocation.consumePendingPickerFlow(context))
        assertNull(LukerDataLocation.consumePendingPickerFlow(context))

        LukerDataLocation.savePendingPickerFlow(context, LukerDataLocation.PendingPickerFlow.CHANGE)
        LukerDataLocation.clearPendingPickerFlow(context)
        assertNull(LukerDataLocation.consumePendingPickerFlow(context))
    }

    @Test
    fun storage_permission_same_path_is_custom_and_writability_checks_work() {
        val sandbox = temp.newFolder("writable")
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        defaultRoot.mkdirs()
        val defaultAlias = File(sandbox, "default-alias")
        createSymlinkOrSkip(defaultAlias, defaultRoot)

        assertTrue(LukerDataLocation.samePath(defaultRoot, defaultAlias))
        assertTrue(LukerDataLocation.samePath(defaultRoot, File(defaultRoot, "../luker-data")))
        assertFalse(LukerDataLocation.isCustomLocation(defaultRoot, defaultRoot))
        assertFalse(LukerDataLocation.isCustomLocation(defaultAlias, defaultRoot))

        val customRoot = File(sandbox, "custom-storage").apply { mkdirs() }
        assertTrue(LukerDataLocation.isCustomLocation(customRoot, defaultRoot))
        assertTrue(LukerDataLocation.hasStoragePermissionFor(context, defaultRoot, defaultRoot))
        assertTrue(LukerDataLocation.hasStoragePermissionFor(context, defaultAlias, defaultRoot))

        val app = context.applicationContext as Application
        val appOps = context.getSystemService(AppOpsManager::class.java)
        val opManageExternalStorage = "android:manage_external_storage"
        shadowOf(appOps).setMode(
            opManageExternalStorage,
            Process.myUid(),
            context.packageName,
            AppOpsManager.MODE_DEFAULT,
        )
        assertFalse(LukerDataLocation.hasStoragePermissionFor(context, customRoot, defaultRoot))

        shadowOf(app).grantPermissions(Manifest.permission.MANAGE_EXTERNAL_STORAGE)
        assertTrue(LukerDataLocation.hasStoragePermissionFor(context, customRoot, defaultRoot))
        shadowOf(app).denyPermissions(Manifest.permission.MANAGE_EXTERNAL_STORAGE)
        assertFalse(LukerDataLocation.hasStoragePermissionFor(context, customRoot, defaultRoot))

        shadowOf(appOps).setMode(
            opManageExternalStorage,
            Process.myUid(),
            context.packageName,
            AppOpsManager.MODE_ALLOWED,
        )
        assertTrue(LukerDataLocation.hasStoragePermissionFor(context, customRoot, defaultRoot))

        shadowOf(appOps).setMode(
            opManageExternalStorage,
            Process.myUid(),
            context.packageName,
            AppOpsManager.MODE_ERRORED,
        )
        assertFalse(LukerDataLocation.hasStoragePermissionFor(context, customRoot, defaultRoot))
        assertTrue(LukerDataLocation.hasStoragePermissionFor(context, defaultRoot, defaultRoot))

        val writable = File(sandbox, "ok").apply { mkdirs() }
        LukerDataLocation.validateWritableDirectory(writable)
        assertEquals(emptyList<String>(), writable.list()?.toList())

        val nestedMissing = File(writable, "a/b/c")
        LukerDataLocation.validateTargetWritable(nestedMissing)
        assertFalse(nestedMissing.exists())

        File(writable, "payload.bin").writeBytes(ByteArray(128))
        File(writable, ".luker-safe-mode.json").writeText("ignored")
        File(writable, ".luker-write-test-old").writeText("ignored")
        File(writable, ".nomedia").writeText("ignored")
        val free = LukerDataLocation.checkFreeSpace(writable, nestedMissing)
        assertTrue(free.enough)
        assertEquals(128L, free.requiredBytes)
        assertNotNull(free.availableBytes)

        val fileNotDir = File(sandbox, "file").apply { writeText("x") }
        assertThrows(IOException::class.java) {
            LukerDataLocation.validateTargetWritable(File(fileNotDir, "child"))
        }
    }

    @Test
    @Config(sdk = [Build.VERSION_CODES.Q])
    fun storage_permission_on_api_29_requires_both_read_and_write_permissions_for_custom_target() {
        val sandbox = temp.newFolder("api29")
        val defaultRoot = LukerDataLocation.defaultDataRoot(context)
        val customRoot = File(sandbox, "custom").apply { mkdirs() }
        val app = context.applicationContext as Application

        assertTrue(LukerDataLocation.hasStoragePermissionFor(context, defaultRoot, defaultRoot))
        assertFalse(LukerDataLocation.hasStoragePermissionFor(context, customRoot, defaultRoot))

        shadowOf(app).grantPermissions(Manifest.permission.READ_EXTERNAL_STORAGE)
        assertFalse(LukerDataLocation.hasStoragePermissionFor(context, customRoot, defaultRoot))

        shadowOf(app).grantPermissions(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        assertTrue(LukerDataLocation.hasStoragePermissionFor(context, customRoot, defaultRoot))
    }

    @Test
    fun migrate_data_directory_clears_leftovers_before_free_space_check_and_rejects_insufficient_space() {
        val sandbox = temp.newFolder("migrate-space-order")
        val defaultDataRoot = File(sandbox, "default").apply { mkdirs() }
        val source = createValidDataDir(File(sandbox, "source"))
        File(source, "default-user/payload.bin").writeBytes(ByteArray(600))

        val target = File(sandbox, "target").apply { mkdirs() }
        val identity = LukerDataLocation.directoryIdentity(target)
        val totalSourceBytes = File(source, "config.yaml").length() + 600L

        // Pre-populate stale leftover exceeding available headroom before cleanup
        File(target, "stale-partial.bin").writeBytes(ByteArray(1024))
        val initialBudget = totalSourceBytes + 100L
        var spaceProviderSawEmptyTarget = false

        fun recursiveBytes(dir: File): Long {
            var sum = 0L
            dir.listFiles()?.forEach { child ->
                sum += if (child.isDirectory) recursiveBytes(child) else child.length()
            }
            return sum
        }

        val result = LukerDataLocation.migrateDataDirectory(
            source = source,
            target = target,
            targetIdentity = identity,
            defaultDataRoot = defaultDataRoot,
            availableSpaceProvider = { checkedTarget ->
                spaceProviderSawEmptyTarget = checkedTarget.list()?.isEmpty() == true
                initialBudget - recursiveBytes(checkedTarget)
            },
        )
        assertTrue(spaceProviderSawEmptyTarget)
        assertEquals(2, result.copiedFiles)
        assertEquals(totalSourceBytes, result.copiedBytes)
        assertFalse(File(target, "stale-partial.bin").exists())

        // Verify InsufficientSpaceException surfaces exact required/available bytes and keeps source intact
        val tightTarget = File(sandbox, "tight-target").apply { mkdirs() }
        val tightIdentity = LukerDataLocation.directoryIdentity(tightTarget)
        val ex = assertThrows(LukerDataLocation.InsufficientSpaceException::class.java) {
            LukerDataLocation.migrateDataDirectory(
                source = source,
                target = tightTarget,
                targetIdentity = tightIdentity,
                defaultDataRoot = defaultDataRoot,
                availableSpaceProvider = { totalSourceBytes - 1L },
            )
        }
        assertEquals(totalSourceBytes, ex.requiredBytes)
        assertEquals(totalSourceBytes - 1L, ex.availableBytes)
        assertEquals(600L, File(source, "default-user/payload.bin").length())
    }

    @Test
    fun canonical_path_and_guards_handle_chmod_000_directories_without_crashing() {
        val sandbox = temp.newFolder("chmod-000")
        val primary = File(sandbox, "primary").apply { mkdirs() }
        val defaultDataRoot = File(primary, "Android/data/com.luker.app/files/luker-data").apply { mkdirs() }
        val appInternalRoot = File(sandbox, "app-internal").apply { mkdirs() }
        val runtimeRoot = File(appInternalRoot, "files/luker-runtime").apply { mkdirs() }

        val androidDataDir = File(primary, "Android/data").apply { mkdirs() }
        val otherAppDir = File(androidDataDir, "other.app").apply { mkdirs() }
        val otherAppFiles = File(otherAppDir, "files")

        val lockedCustomDir = File(sandbox, "locked-custom").apply { mkdirs() }
        val lockedChild = File(lockedCustomDir, "child")
        val activeDataDir = File(sandbox, "active-data").apply { mkdirs() }
        val pointer = File(sandbox, LukerDataLocation.POINTER_FILE_NAME)

        val appOps = context.getSystemService(AppOpsManager::class.java)
        shadowOf(appOps).setMode(
            "android:manage_external_storage",
            Process.myUid(),
            context.packageName,
            AppOpsManager.MODE_DEFAULT,
        )

        fun lockDir(dir: File) {
            assertTrue(dir.setReadable(false, false))
            assertTrue(dir.setWritable(false, false))
            assertTrue(dir.setExecutable(false, false))
        }

        fun unlockDir(dir: File) {
            dir.setReadable(true, false)
            dir.setWritable(true, false)
            dir.setExecutable(true, false)
        }

        lockDir(otherAppDir)
        lockDir(androidDataDir)
        lockDir(lockedCustomDir)
        try {
            for (target in listOf(otherAppDir, otherAppFiles)) {
                assertEquals(
                    LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.SystemFolder),
                    LukerDataLocation.classifyFirstRunTarget(target, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
                )
                assertEquals(
                    LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.SystemFolder),
                    LukerDataLocation.classifyChangeTarget(target, activeDataDir, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
                )
                assertEquals(
                    LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.SystemFolder),
                    LukerDataLocation.classifyRecoveryTarget(target, defaultDataRoot, primary, appInternalRoot, runtimeRoot),
                )
            }

            assertFalse(LukerDataLocation.hasStoragePermissionFor(context, lockedCustomDir, defaultDataRoot))
            assertFalse(LukerDataLocation.hasStoragePermissionFor(context, lockedChild, defaultDataRoot))

            val pendingMoveState = LukerDataLocation.PointerState(
                dataRoot = activeDataDir.absolutePath,
                pendingMoveTo = lockedChild.absolutePath,
                pendingMoveToIdentity = "unix:1:1",
            )
            LukerDataLocation.writeLocationState(pointer, pendingMoveState)
            val resolvedMove = LukerDataLocation.resolveLocation(defaultDataRoot, pointer)
            assertNull(resolvedMove.error)
            assertEquals(pendingMoveState, resolvedMove.state)

            val pendingDeleteState = LukerDataLocation.PointerState(
                dataRoot = activeDataDir.absolutePath,
                pendingDeleteFrom = lockedChild.absolutePath,
            )
            LukerDataLocation.writeLocationState(pointer, pendingDeleteState)
            val resolvedDelete = LukerDataLocation.resolveLocation(defaultDataRoot, pointer)
            assertNull(resolvedDelete.error)
            assertEquals(pendingDeleteState, resolvedDelete.state)
        } finally {
            unlockDir(lockedCustomDir)
            unlockDir(androidDataDir)
            unlockDir(otherAppDir)
        }
    }

    @Test
    fun symlink_with_parent_dotdot_traversal_cannot_bypass_system_folder_same_or_nested_guards() {
        val sandbox = temp.newFolder("symlink-dotdot")
        val primary = File(sandbox, "primary").apply { mkdirs() }
        val defaultDataRoot = File(primary, "Android/data/com.luker.app/files/luker-data").apply { mkdirs() }
        val appInternalRoot = File(sandbox, "app-internal").apply { mkdirs() }
        val runtimeRoot = File(appInternalRoot, "files/luker-runtime").apply { mkdirs() }

        val documentsDir = File(primary, "Documents").apply { mkdirs() }
        val documentsLuker = File(documentsDir, "Luker").apply { mkdirs() }
        val lukerSub = File(documentsLuker, "sub").apply { mkdirs() }

        val outsideDir = File(sandbox, "outside").apply { mkdirs() }
        val aliasToLuker = File(outsideDir, "alias-luker")
        val aliasToSub = File(outsideDir, "alias-sub")
        createSymlinkOrSkip(aliasToLuker, documentsLuker)
        createSymlinkOrSkip(aliasToSub, lukerSub)

        // aliasToLuker/.. resolves to primary/Documents -> SystemFolder
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.SystemFolder),
            LukerDataLocation.classifyFirstRunTarget(
                File(aliasToLuker, ".."),
                defaultDataRoot,
                primary,
                appInternalRoot,
                runtimeRoot,
            ),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.SystemFolder),
            LukerDataLocation.classifyFirstRunTarget(
                File(aliasToLuker, "../.."),
                defaultDataRoot,
                primary,
                appInternalRoot,
                runtimeRoot,
            ),
        )

        // aliasToLuker/../Luker and aliasToSub/.. resolve back to documentsLuker -> Same
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Same),
            LukerDataLocation.classifyChangeTarget(
                File(aliasToLuker, "../Luker"),
                documentsLuker,
                defaultDataRoot,
                primary,
                appInternalRoot,
                runtimeRoot,
            ),
        )
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Same),
            LukerDataLocation.classifyChangeTarget(
                File(aliasToSub, ".."),
                documentsLuker,
                defaultDataRoot,
                primary,
                appInternalRoot,
                runtimeRoot,
            ),
        )

        // aliasToLuker/../Luker/missing-nested resolves inside documentsLuker -> Nested
        assertEquals(
            LukerDataLocation.TargetClassification.Reject(LukerDataLocation.RejectReason.Nested),
            LukerDataLocation.classifyChangeTarget(
                File(aliasToLuker, "../Luker/missing-nested"),
                documentsLuker,
                defaultDataRoot,
                primary,
                appInternalRoot,
                runtimeRoot,
            ),
        )

        // Legitimate sibling via symlink/.. resolves to Documents/ValidSibling -> Move
        assertEquals(
            LukerDataLocation.TargetClassification.Move,
            LukerDataLocation.classifyChangeTarget(
                File(aliasToLuker, "../ValidSibling"),
                documentsLuker,
                defaultDataRoot,
                primary,
                appInternalRoot,
                runtimeRoot,
            ),
        )
    }
}

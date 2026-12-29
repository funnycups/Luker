// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.content.Context
import android.content.res.AssetManager
import android.os.Build
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.nio.file.Files
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.UPSIDE_DOWN_CAKE])
class LukerRuntimeManagerDataLocationTest {

    @get:Rule
    val temp = TemporaryFolder()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    @Before
    fun setUp() {
        cleanTestState()
    }

    @After
    fun tearDown() {
        cleanTestState()
    }

    private fun cleanTestState() {
        LukerRuntimeManager.resetForTest()
        val runtimeRoot = File(context.filesDir, "luker-runtime")
        ServerPluginRuntime.detach(runtimeRoot)
        runtimeRoot.deleteRecursively()
        File(context.filesDir, "luker-data").deleteRecursively()
        LukerDataLocation.pointerFile(context).delete()
        LukerDataLocation.defaultDataRoot(context).deleteRecursively()
    }

    private fun createIsolatedRuntimeAssets(): AssetManager {
        val assetsPath = File(javaClass.classLoader!!.getResource("runtime-assets")!!.toURI())
        val assetArchive = File(temp.root, "runtime-assets-${System.nanoTime()}.apk")
        ZipOutputStream(assetArchive.outputStream()).use { zip ->
            assetsPath.walkTopDown().filter { it.isFile }.forEach { file ->
                zip.putNextEntry(ZipEntry("assets/" + file.relativeTo(assetsPath).invariantSeparatorsPath))
                zip.write(file.readBytes())
                zip.closeEntry()
            }
        }
        val isolatedAssets = AssetManager::class.java.getDeclaredConstructor().apply {
            isAccessible = true
        }.newInstance()
        isolatedAssets.javaClass.getMethod("addAssetPath", String::class.java)
            .invoke(isolatedAssets, assetArchive.absolutePath)
        return isolatedAssets
    }

    private fun createIsolatedTarRuntimeAssets(): AssetManager {
        val tarOut = java.io.ByteArrayOutputStream()
        fun writeHeader(name: String, size: Long): ByteArray {
            val h = ByteArray(512)
            val nb = name.toByteArray()
            System.arraycopy(nb, 0, h, 0, nb.size)
            val mode = "0000644\u0000".toByteArray()
            System.arraycopy(mode, 0, h, 100, mode.size)
            val sz = (size.toString(8).padStart(11, '0') + "\u0000").toByteArray()
            System.arraycopy(sz, 0, h, 124, sz.size)
            val mt = ("1700000000".toLong().toString(8).padStart(11, '0') + "\u0000").toByteArray()
            System.arraycopy(mt, 0, h, 136, mt.size)
            for (i in 148 until 156) h[i] = ' '.code.toByte()
            h[156] = '0'.code.toByte()
            System.arraycopy("ustar\u000000".toByteArray(), 0, h, 257, 8)
            var sum = 0L
            for (b in h) sum += (b.toInt() and 0xFF)
            val chk = sum.toString(8).padStart(6, '0').toByteArray()
            System.arraycopy(chk, 0, h, 148, 6)
            h[154] = 0
            h[155] = ' '.code.toByte()
            return h
        }
        for ((name, body) in listOf("server.js" to "export default 1;", "bootstrap.js" to "import './server.js';")) {
            val bytes = body.toByteArray()
            tarOut.write(writeHeader(name, bytes.size.toLong()))
            tarOut.write(bytes)
            val rem = bytes.size % 512
            if (rem != 0) tarOut.write(ByteArray(512 - rem))
        }
        tarOut.write(ByteArray(1024))
        val tarBytes = tarOut.toByteArray()

        val assetArchive = File(temp.root, "runtime-tar-assets-${System.nanoTime()}.apk")
        ZipOutputStream(assetArchive.outputStream()).use { zip ->
            zip.putNextEntry(ZipEntry("assets/runtime-tree-version.txt"))
            zip.write("sha256-datalocationtest\n".toByteArray())
            zip.closeEntry()
            zip.putNextEntry(ZipEntry("assets/runtime-bundle-size.txt"))
            zip.write("${tarBytes.size}\n".toByteArray())
            zip.closeEntry()
            zip.putNextEntry(ZipEntry("assets/runtime-bundle.tar"))
            zip.write(tarBytes)
            zip.closeEntry()
        }
        val isolatedAssets = AssetManager::class.java.getDeclaredConstructor().apply {
            isAccessible = true
        }.newInstance()
        isolatedAssets.javaClass.getMethod("addAssetPath", String::class.java)
            .invoke(isolatedAssets, assetArchive.absolutePath)
        return isolatedAssets
    }

    @Test
    fun data_root_for_returns_custom_root_when_pointer_points_to_custom_directory() {
        val customRoot = temp.newFolder("custom-pointer-root")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = customRoot.absolutePath),
        )

        val resolved = LukerRuntimeManager.dataRootFor(context)

        assertTrue(LukerDataLocation.samePath(customRoot, resolved))
    }

    @Test
    fun data_root_for_returns_default_root_when_pointer_is_absent() {
        val resolved = LukerRuntimeManager.dataRootFor(context)
        val expectedDefault = LukerDataLocation.defaultDataRoot(context)

        assertTrue(LukerDataLocation.samePath(expectedDefault, resolved))
    }

    @Test
    fun prepare_runtime_with_custom_resolved_root_creates_nomedia_and_skips_legacy_migrations() {
        val customRoot = temp.newFolder("custom-runtime-root")
        val legacyInternalRoot = File(context.filesDir, "luker-data")
        val legacyInternalFile = File(legacyInternalRoot, "default-user/keep.txt").apply {
            parentFile!!.mkdirs()
            writeText("keep-internal")
        }
        val legacyRuntimeDataFile = File(context.filesDir, "luker-runtime/data/legacy.txt").apply {
            parentFile!!.mkdirs()
            writeText("keep-runtime-data")
        }
        val isolatedAssets = createIsolatedTarRuntimeAssets()

        val paths = LukerRuntimeManager.prepareRuntime(
            context = context,
            assetManager = isolatedAssets,
            resolvedDataRoot = customRoot,
        )

        assertTrue(LukerDataLocation.samePath(customRoot, paths.dataRoot))
        assertTrue(LukerDataLocation.samePath(File(customRoot, "plugins"), paths.serverPluginsRoot))
        assertTrue(
            LukerDataLocation.samePath(
                File(customRoot, "extensions/third-party"),
                paths.globalExtensionsRoot,
            ),
        )
        assertTrue(paths.serverPluginsRoot.isDirectory)
        assertTrue(paths.globalExtensionsRoot.isDirectory)

        val noMedia = File(customRoot, LukerDataLocation.NO_MEDIA_FILE_NAME)
        assertTrue(noMedia.isFile)
        assertEquals(0L, noMedia.length())

        val alias = File(paths.runtimeRoot, "_server-plugins")
        assertTrue(Files.isSymbolicLink(alias.toPath()))
        assertEquals(paths.serverPluginsRoot.canonicalFile, alias.canonicalFile)

        assertTrue(legacyInternalFile.isFile)
        assertEquals("keep-internal", legacyInternalFile.readText())
        assertFalse(File(customRoot, "default-user/keep.txt").exists())

        assertTrue(legacyRuntimeDataFile.isFile)
        assertEquals("keep-runtime-data", legacyRuntimeDataFile.readText())
        assertFalse(File(customRoot, "legacy.txt").exists())
    }

    @Test
    fun prepare_runtime_resolves_custom_pointer_when_resolved_root_is_null() {
        val customRoot = temp.newFolder("custom-pointer-prepare")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = customRoot.absolutePath),
        )
        val legacyInternalFile = File(context.filesDir, "luker-data/default-user/keep.txt").apply {
            parentFile!!.mkdirs()
            writeText("stay-put")
        }
        val isolatedAssets = createIsolatedRuntimeAssets()

        val paths = LukerRuntimeManager.prepareRuntime(context, isolatedAssets)

        assertTrue(LukerDataLocation.samePath(customRoot, paths.dataRoot))
        assertTrue(File(customRoot, LukerDataLocation.NO_MEDIA_FILE_NAME).isFile)
        assertTrue(legacyInternalFile.isFile)
        assertFalse(File(customRoot, "default-user/keep.txt").exists())
    }

    @Test
    fun prepare_runtime_without_pointer_preserves_legacy_migrations_and_omits_nomedia() {
        val legacyRuntimeDataFile = File(context.filesDir, "luker-runtime/data/default-user/migrated.txt").apply {
            parentFile!!.mkdirs()
            writeText("migrated-payload")
        }
        val isolatedAssets = createIsolatedRuntimeAssets()
        val expectedDefault = LukerDataLocation.defaultDataRoot(context)

        val paths = LukerRuntimeManager.prepareRuntime(context, isolatedAssets)

        assertTrue(LukerDataLocation.samePath(expectedDefault, paths.dataRoot))
        val migratedTarget = File(expectedDefault, "default-user/migrated.txt")
        assertTrue(migratedTarget.isFile)
        assertEquals("migrated-payload", migratedTarget.readText())
        assertFalse(legacyRuntimeDataFile.exists())
        assertFalse(File(expectedDefault, LukerDataLocation.NO_MEDIA_FILE_NAME).exists())

        cleanTestState()
        val internalLegacyFile = File(context.filesDir, "luker-data/default-user/internal.txt").apply {
            parentFile!!.mkdirs()
            writeText("internal-payload")
        }
        val secondPaths = LukerRuntimeManager.prepareRuntime(context, isolatedAssets)
        assertTrue(LukerDataLocation.samePath(expectedDefault, secondPaths.dataRoot))
        val migratedInternal = File(expectedDefault, "default-user/internal.txt")
        assertTrue(migratedInternal.isFile)
        assertEquals("internal-payload", migratedInternal.readText())
        assertFalse(internalLegacyFile.exists())
        assertFalse(File(expectedDefault, LukerDataLocation.NO_MEDIA_FILE_NAME).exists())
    }

    @Test
    fun prepare_runtime_throws_on_corrupt_pointer_when_resolved_root_is_null() {
        val pointerFile = LukerDataLocation.pointerFile(context)
        pointerFile.parentFile?.mkdirs()
        pointerFile.writeText("{corrupt")
        val isolatedAssets = createIsolatedRuntimeAssets()

        assertThrows(IllegalStateException::class.java) {
            LukerRuntimeManager.prepareRuntime(context, isolatedAssets)
        }
    }

    @Test
    fun collect_diagnostics_includes_active_custom_data_root_in_full_flavor() {
        if (BuildConfig.IS_LITE) {
            return
        }
        val customRoot = temp.newFolder("diag-custom-root")
        LukerDataLocation.writeLocationState(
            LukerDataLocation.pointerFile(context),
            LukerDataLocation.PointerState(dataRoot = customRoot.absolutePath),
        )

        val diagnostics = LukerRuntimeManager.collectDiagnostics(context)

        assertTrue(diagnostics, diagnostics.contains("dataRoot=${customRoot.absolutePath}"))
    }

    @Test
    fun prepare_compile_cache_dir_creates_versioned_dir_and_prunes_stale_versions() {
        val cacheRoot = temp.newFolder("compile-cache-root")
        val staleDir = File(cacheRoot, "node-compile-cache/old-version").apply {
            mkdirs()
            File(this, "stale.cache").writeText("old")
        }

        val activeDir = LukerRuntimeManager.prepareCompileCacheDir(cacheRoot, "sha256:new/version")

        assertEquals(File(cacheRoot, "node-compile-cache/sha256_new_version"), activeDir)
        assertTrue(activeDir.isDirectory)
        assertFalse(staleDir.exists())
    }

    @Test
    fun prepare_temp_dir_creates_cache_tmp_directory() {
        val cacheRoot = temp.newFolder("temp-dir-root")

        val tempDir = LukerRuntimeManager.prepareTempDir(cacheRoot)

        assertEquals(File(cacheRoot, "tmp"), tempDir)
        assertTrue(tempDir.isDirectory)
    }
}

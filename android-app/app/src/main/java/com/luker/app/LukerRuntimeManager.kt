package com.luker.app

import android.content.Context
import android.content.res.AssetManager
import android.net.ConnectivityManager
import android.net.Uri
import android.system.ErrnoException
import android.system.Os
import android.util.Log
import androidx.annotation.VisibleForTesting
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.lang.Exception
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URL
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

object LukerRuntimeManager {
    private const val TAG = "LukerRuntime"
    private const val DEFAULT_SERVER_PORT = 8000
    private const val MAX_PORT_PROBE_ATTEMPTS = 50
    private val started = AtomicBoolean(false)
    private val librariesLoaded = AtomicBoolean(false)
    private const val RUNTIME_LAYOUT_VERSION = "6"
    private const val RUNTIME_MARKER = ".runtime-version"
    private const val RUNTIME_TREE_VERSION_ASSET_PATH = "runtime-tree-version.txt"
    private const val LEGACY_RUNTIME_TREE_VERSION_ASSET_PATH = ".runtime-tree-version"
    private const val RUNTIME_BUNDLE_TAR_ASSET_PATH = "runtime-bundle.tar"
    private const val RUNTIME_BUNDLE_SIZE_ASSET_PATH = "runtime-bundle-size.txt"
    private const val RUNTIME_DIR_NAME = "luker-runtime"
    private const val NODE_COMPILE_CACHE_DIR_NAME = "node-compile-cache"
    private const val NODE_TEMP_DIR_NAME = "tmp"
    private const val PERSISTENT_DATA_DIR_NAME = "luker-data"
    private const val CONFIG_FILE_NAME = "config.yaml"
    private const val RUNTIME_PERSIST_DIR_NAME = "_runtime-persist"
    private const val SERVER_PLUGINS_DIR_NAME = "plugins"
    private const val GLOBAL_EXTENSIONS_RELATIVE_PATH = "extensions/third-party"
    private const val NODE_SCRIPT_PATH = "nodejs-project/bootstrap.js"
    private const val NODE_PROJECT_ASSET_PATH = "luker"
    private const val PREBUILT_BUNDLES_ASSET_PATH = "_prebuilt-bundles"
    private const val PREBUILT_BUNDLES_RUNTIME_DIR_NAME = "_prebuilt-bundles"
    // Must match ASSET_MANIFEST_FILENAME and LEGACY_VENDOR_FILES in
    // src/frontend-bundles/prebuilt.js. If any required file is missing or
    // manifest validation fails, the server-side resolver throws and startup fails.
    private val REQUIRED_PREBUILT_BUNDLES = setOf(
        "asset-manifest.json",
        "lib.core.bundle.js",
        "lib.optional.bundle.js",
        "codemirror.bundle.js",
    )
    private const val BOOTSTRAP_LOG_FILE = "bootstrap.log"
    private const val SERVER_READY_PROBE_TIMEOUT_MS = 400
    private const val PING_FAILURE_LOG_INTERVAL_MS = 30_000L
    private val RUNTIME_PERSIST_RELATIVE_PATHS = listOf(
        "whitelist.txt",
    )
    private val RUNTIME_ROOT_LOCAL_FILE_NAMES = setOf(
        ".runtime-version",
        "whitelist.txt",
        "bootstrap.log",
        LukerSystemProxy.STATE_FILE_NAME,
        "_server-plugins",
        "data",
    )

    @Volatile
    private var serverPort: Int = DEFAULT_SERVER_PORT
    val SERVER_URL: String
        get() = "http://127.0.0.1:$serverPort"

    fun isSameOriginUrl(uri: Uri?): Boolean {
        if (uri == null) return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http") return false
        val host = uri.host ?: return false
        if (host != "127.0.0.1") return false
        val port = uri.port
        if (port == -1) return false
        return port == serverPort
    }

    @Volatile
    private var runtimeDir: File? = null
    @Volatile
    private var dataRootDir: File? = null
    @Volatile
    private var pingFailures: Int = 0
    @Volatile
    private var lastPingFailureLogMs: Long = 0L

    data class StartResult(val ok: Boolean, val error: String? = null)
    internal data class RuntimePaths(
        val runtimeRoot: File,
        val dataRoot: File,
        val serverPluginsRoot: File,
        val globalExtensionsRoot: File,
    )

    @JvmStatic
    external fun initNativeDns(connectivityManager: ConnectivityManager): Int
    @JvmStatic
    external fun startNodeWithArguments(arguments: Array<String>): Int
    @JvmStatic
    external fun isNodeProcessRunning(): Boolean

    fun isNodeRunningSafe(): Boolean {
        if (BuildConfig.IS_LITE || !librariesLoaded.get()) {
            return false
        }
        return runCatching { isNodeProcessRunning() }.getOrDefault(false)
    }

    private fun ensureLibrariesLoaded(context: Context): StartResult {
        if (BuildConfig.IS_LITE) {
            return StartResult(
                ok = false,
                error = context.getString(R.string.lite_local_runtime_unavailable),
            )
        }
        if (librariesLoaded.get()) {
            return StartResult(ok = true)
        }
        synchronized(this) {
            if (librariesLoaded.get()) {
                return StartResult(ok = true)
            }
            return try {
                System.loadLibrary("node")
                System.loadLibrary("native-lib")
                initializeNativeDns(context)
                librariesLoaded.set(true)
                StartResult(ok = true)
            } catch (t: Throwable) {
                Log.e(TAG, "Failed to load native libraries", t)
                val detail = t.message ?: context.getString(R.string.runtime_failure_reason_unknown_error)
                StartResult(
                    ok = false,
                    error = context.getString(R.string.runtime_start_error_native_load_failed, detail),
                )
            }
        }
    }

    private fun initializeNativeDns(context: Context) {
        val appContext = context.applicationContext ?: context
        val connectivityManager = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (connectivityManager == null) {
            Log.w(TAG, "ConnectivityManager unavailable; c-ares Android DNS was not initialized")
            return
        }
        val rc = initNativeDns(connectivityManager)
        if (rc != 0) {
            Log.w(TAG, "initNativeDns returned non-zero: $rc")
        }
    }

    @JvmOverloads
    fun startIfNeeded(
        context: Context,
        resolvedDataRoot: File? = null,
        onProgress: ((Long, Long) -> Unit)? = null,
    ): StartResult {
        if (BuildConfig.IS_LITE) {
            return StartResult(
                ok = false,
                error = context.getString(R.string.lite_local_runtime_unavailable),
            )
        }
        val libLoadResult = ensureLibrariesLoaded(context)
        if (!libLoadResult.ok) {
            return libLoadResult
        }

        if (started.get() && !isNodeRunningSafe()) {
            Log.w(TAG, "Node process was marked started but is not running. Resetting start state.")
            started.set(false)
        }

        if (started.get()) {
            return StartResult(ok = true)
        }

        synchronized(this) {
            if (started.get()) {
                return StartResult(ok = true)
            }

            return try {
                val paths = prepareRuntime(context, context.assets, resolvedDataRoot, onProgress)
                runtimeDir = paths.runtimeRoot
                dataRootDir = paths.dataRoot
                val selectedPort = selectServerPort(context, DEFAULT_SERVER_PORT, MAX_PORT_PROBE_ATTEMPTS)
                serverPort = selectedPort

                val script = File(paths.runtimeRoot, "bootstrap.js")
                val serverArgs = mutableListOf(
                    "--port",
                    selectedPort.toString(),
                    "--dataRoot",
                    paths.dataRoot.absolutePath,
                    "--serverPluginsPath",
                    paths.serverPluginsRoot.absolutePath,
                    "--globalExtensionsPath",
                    paths.globalExtensionsRoot.absolutePath,
                    "--configPath",
                    File(paths.dataRoot, CONFIG_FILE_NAME).absolutePath,
                    "--backupsPath",
                    File(paths.dataRoot, "backups").absolutePath,
                )
                val systemProxyStateFile = File(paths.runtimeRoot, LukerSystemProxy.STATE_FILE_NAME)
                LukerSystemProxy.startMonitoring(context, systemProxyStateFile)
                serverArgs.addAll(LukerSystemProxy.toNodeFileCliArguments(systemProxyStateFile))
                Log.i(TAG, "Forwarding live Android system HTTP proxy state file to runtime: ${systemProxyStateFile.absolutePath}")
                configureNodeCompileCache(context)
                configureNodeTempDir(context)
                val args = ServerPluginRuntime.nodeArguments(
                    script,
                    *serverArgs.toTypedArray(),
                )
                val exitCode = startNodeWithArguments(args)
                if (exitCode != 0) {
                    Log.e(TAG, "startNodeWithArguments returned non-zero: $exitCode")
                    return StartResult(
                        ok = false,
                        error = context.getString(R.string.runtime_start_error_node_exit_code, exitCode),
                    )
                }
                started.set(true)
                Log.i(TAG, "Node runtime launch requested on port=$selectedPort. running=${isNodeProcessRunning()}")
                StartResult(ok = true)
            } catch (t: Throwable) {
                Log.e(TAG, "Failed to start runtime", t)
                StartResult(ok = false, error = t.message)
            }
        }
    }

    private fun selectServerPort(context: Context, basePort: Int, maxAttempts: Int): Int {
        for (offset in 0 until maxAttempts) {
            val candidate = basePort + offset
            if (isPortAvailable(candidate)) {
                return candidate
            }
        }
        throw IllegalStateException(
            context.getString(
                R.string.runtime_start_error_no_available_port,
                basePort,
                basePort + maxAttempts - 1,
            ),
        )
    }

    private fun isPortAvailable(port: Int): Boolean {
        return try {
            ServerSocket().use { socket ->
                socket.reuseAddress = true
                socket.bind(InetSocketAddress("127.0.0.1", port))
            }
            true
        } catch (_: Throwable) {
            false
        }
    }

    internal fun prepareRuntime(
        context: Context,
        assetManager: AssetManager,
        resolvedDataRoot: File? = null,
        onProgress: ((Long, Long) -> Unit)? = null,
    ): RuntimePaths {
        val runtimeRoot = File(context.filesDir, RUNTIME_DIR_NAME)
        // Detach before migration or recursive runtime cleanup can follow the alias.
        ServerPluginRuntime.detach(runtimeRoot)
        val defaultDataRoot = LukerDataLocation.defaultDataRoot(context)
        val dataRoot = if (resolvedDataRoot != null) {
            resolvedDataRoot
        } else {
            val location = LukerDataLocation.resolveLocation(context)
            if (location.error != null) {
                throw IllegalStateException(location.error.message)
            }
            location.activeDataRoot
        }
        val isDefaultDataRoot = LukerDataLocation.samePath(dataRoot, defaultDataRoot)
        val internalDataRoot = File(context.filesDir, PERSISTENT_DATA_DIR_NAME)
        val persistRoot = File(dataRoot, RUNTIME_PERSIST_DIR_NAME)
        val serverPluginsRoot = File(dataRoot, SERVER_PLUGINS_DIR_NAME)
        val globalExtensionsRoot = File(dataRoot, GLOBAL_EXTENSIONS_RELATIVE_PATH)
        val markerFile = File(runtimeRoot, RUNTIME_MARKER)
        val legacyDataRoot = File(runtimeRoot, "data")
        if (isDefaultDataRoot) {
            migrateLegacyDataRoot(legacyDataRoot, internalDataRoot)
            migrateInternalDataRootToPreferred(internalDataRoot, dataRoot)
        }
        if (!dataRoot.exists()) {
            dataRoot.mkdirs()
        }
        LukerDataLocation.ensureNoMediaFile(dataRoot, defaultDataRoot)
        migrateRuntimeConfigToDataRoot(runtimeRoot, persistRoot, dataRoot)
        migrateLegacyRuntimePaths(runtimeRoot, persistRoot, serverPluginsRoot, globalExtensionsRoot)
        if (!serverPluginsRoot.exists()) {
            serverPluginsRoot.mkdirs()
        }
        if (!globalExtensionsRoot.exists()) {
            globalExtensionsRoot.mkdirs()
        }

        val markerValue = buildRuntimeMarker(context, assetManager)
        val currentMarker = if (markerFile.exists()) runCatching { markerFile.readText() }.getOrNull() else null
        val needsRefresh = !runtimeRoot.exists() || currentMarker != markerValue
        LukerDebugTrail.append(
            "native",
            "runtime prepare start refresh=$needsRefresh marker=$markerValue",
        )

        if (needsRefresh) {
            if (runtimeRoot.exists()) {
                persistRuntimeArtifacts(runtimeRoot, persistRoot)
            }
            if (hasBundledTarArchive(assetManager)) {
                extractBundledTarArchive(assetManager, runtimeRoot, onProgress)
            } else {
                if (runtimeRoot.exists()) {
                    runtimeRoot.deleteRecursively()
                }
                runtimeRoot.mkdirs()
                copyAssetDirectory(assetManager, NODE_PROJECT_ASSET_PATH, runtimeRoot)
                copyAssetFile(assetManager, NODE_SCRIPT_PATH, File(runtimeRoot, "bootstrap.js"))
                copyPrebuiltBundlesIfPresent(assetManager, runtimeRoot)
            }
            restoreRuntimeArtifacts(persistRoot, runtimeRoot)
            markerFile.writeText(markerValue)
            LukerDebugTrail.append("native", "runtime refresh done")
            Log.i(TAG, "Runtime assets prepared at ${runtimeRoot.absolutePath}")
        }

        ServerPluginRuntime.prepare(runtimeRoot, serverPluginsRoot)
        LukerDebugTrail.append("native", "runtime prepare done")

        return RuntimePaths(
            runtimeRoot = runtimeRoot,
            dataRoot = dataRoot,
            serverPluginsRoot = serverPluginsRoot,
            globalExtensionsRoot = globalExtensionsRoot,
        )
    }

    private fun migrateRuntimeConfigToDataRoot(runtimeRoot: File, persistRoot: File, dataRoot: File) {
        val targetConfig = File(dataRoot, CONFIG_FILE_NAME)
        if (targetConfig.exists()) {
            return
        }

        val runtimeConfig = File(runtimeRoot, CONFIG_FILE_NAME)
        val persistedConfig = File(persistRoot, CONFIG_FILE_NAME)
        val sourceConfig = when {
            runtimeConfig.exists() -> runtimeConfig
            persistedConfig.exists() -> persistedConfig
            else -> null
        } ?: return

        runCatching {
            targetConfig.parentFile?.mkdirs()
            sourceConfig.copyTo(targetConfig, overwrite = false)
            Log.i(TAG, "Migrated runtime config to data root: ${targetConfig.absolutePath}")
        }.onFailure { t ->
            Log.e(TAG, "Failed to migrate runtime config to data root", t)
        }
    }

    private fun migrateLegacyRuntimePaths(
        runtimeRoot: File,
        persistRoot: File,
        serverPluginsRoot: File,
        globalExtensionsRoot: File,
    ) {
        migrateDirectoryIfNeeded(
            File(runtimeRoot, SERVER_PLUGINS_DIR_NAME),
            serverPluginsRoot,
            "runtime server plugins",
        )
        migrateDirectoryIfNeeded(
            File(runtimeRoot, "public/scripts/extensions/third-party"),
            globalExtensionsRoot,
            "runtime global extensions",
        )
        migrateDirectoryIfNeeded(
            File(persistRoot, SERVER_PLUGINS_DIR_NAME),
            serverPluginsRoot,
            "persisted server plugins",
        )
        migrateDirectoryIfNeeded(
            File(persistRoot, "public/scripts/extensions/third-party"),
            globalExtensionsRoot,
            "persisted global extensions",
        )
    }

    private fun migrateDirectoryIfNeeded(source: File, target: File, label: String) {
        if (!source.exists()) {
            return
        }

        val targetEntries = target.listFiles()
        if (target.exists() && targetEntries != null && targetEntries.isNotEmpty()) {
            return
        }

        val parent = target.parentFile
            ?: throw IOException("Target directory has no parent for $label: ${target.absolutePath}")
        parent.mkdirs()
        val stagingPrefix = "${target.name}.luker-mig-"
        parent.listFiles()?.forEach { sibling ->
            if (sibling.name.startsWith(stagingPrefix) && sibling.name.endsWith(".tmp")) {
                sibling.deleteRecursively()
            }
        }
        if (target.exists()) {
            target.deleteRecursively()
        }
        if (source.renameTo(target)) {
            Log.i(TAG, "Migrated $label to ${target.absolutePath}")
            return
        }

        val staging = File(parent, "$stagingPrefix${UUID.randomUUID()}.tmp")
        try {
            source.copyRecursively(staging, overwrite = false)
            if (!staging.renameTo(target)) {
                throw IOException("Failed to move staged $label from ${staging.absolutePath} to ${target.absolutePath}")
            }
        } catch (t: Throwable) {
            staging.deleteRecursively()
            Log.e(TAG, "Failed to migrate $label", t)
            throw t
        }
        source.deleteRecursively()
        Log.i(TAG, "Copied $label to ${target.absolutePath}")
    }

    private fun migrateInternalDataRootToPreferred(internalDataRoot: File, preferredDataRoot: File) {
        if (LukerDataLocation.samePath(internalDataRoot, preferredDataRoot)) {
            return
        }
        migrateDirectoryIfNeeded(
            internalDataRoot,
            preferredDataRoot,
            "internal user data root",
        )
    }

    private fun persistRuntimeArtifacts(runtimeRoot: File, persistRoot: File) {
        for (relativePath in RUNTIME_PERSIST_RELATIVE_PATHS) {
            val source = File(runtimeRoot, relativePath)
            val target = File(persistRoot, relativePath)

            try {
                if (!source.exists()) {
                    if (target.exists()) {
                        target.deleteRecursively()
                    }
                    continue
                }

                target.parentFile?.mkdirs()
                if (target.exists()) {
                    target.deleteRecursively()
                }

                if (source.isDirectory) {
                    source.copyRecursively(target, overwrite = true)
                } else {
                    source.copyTo(target, overwrite = true)
                }
            } catch (t: Throwable) {
                Log.e(TAG, "Failed to persist runtime artifact: $relativePath", t)
            }
        }
    }

    private fun restoreRuntimeArtifacts(persistRoot: File, runtimeRoot: File) {
        if (!persistRoot.exists()) {
            return
        }

        for (relativePath in RUNTIME_PERSIST_RELATIVE_PATHS) {
            val source = File(persistRoot, relativePath)
            val target = File(runtimeRoot, relativePath)

            try {
                if (!source.exists()) {
                    continue
                }

                target.parentFile?.mkdirs()
                if (target.exists()) {
                    target.deleteRecursively()
                }

                if (source.isDirectory) {
                    source.copyRecursively(target, overwrite = true)
                } else {
                    source.copyTo(target, overwrite = true)
                }
            } catch (t: Throwable) {
                Log.e(TAG, "Failed to restore runtime artifact: $relativePath", t)
            }
        }
    }

    private fun migrateLegacyDataRoot(legacyDataRoot: File, dataRoot: File) {
        if (!legacyDataRoot.exists()) {
            return
        }

        if (dataRoot.exists()) {
            return
        }

        runCatching {
            dataRoot.parentFile?.mkdirs()
            if (legacyDataRoot.renameTo(dataRoot)) {
                Log.i(TAG, "Migrated legacy data root to ${dataRoot.absolutePath}")
                return
            }
            legacyDataRoot.copyRecursively(dataRoot, overwrite = false)
            legacyDataRoot.deleteRecursively()
            Log.i(TAG, "Copied legacy data root to ${dataRoot.absolutePath}")
        }.onFailure { t ->
            Log.e(TAG, "Failed to migrate legacy data root", t)
        }
    }

    private fun buildRuntimeMarker(context: Context, assetManager: AssetManager = context.assets): String {
        val treeVersion = readBundledRuntimeTreeVersion(assetManager)
        if (!treeVersion.isNullOrEmpty()) {
            return "layout=$RUNTIME_LAYOUT_VERSION;tree=$treeVersion"
        }
        val lastUpdateTime = runCatching {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime
        }.getOrElse { 0L }
        return "layout=$RUNTIME_LAYOUT_VERSION;apkUpdatedAt=$lastUpdateTime"
    }

    internal fun prepareCompileCacheDir(cacheRoot: File, versionKey: String): File {
        val sanitizedVersion = versionKey
            .trim()
            .replace(Regex("[^A-Za-z0-9._-]"), "_")
            .ifEmpty { "default" }
        val baseDir = File(cacheRoot, NODE_COMPILE_CACHE_DIR_NAME)
        val targetDir = File(baseDir, sanitizedVersion)
        if (!targetDir.exists()) {
            targetDir.mkdirs()
        }
        baseDir.listFiles()?.forEach { sibling ->
            if (sibling.name != sanitizedVersion) {
                if (!sibling.deleteRecursively()) {
                    Log.w(TAG, "Failed to prune stale Node compile cache entry: ${sibling.absolutePath}")
                }
            }
        }
        return targetDir
    }

    private fun resolveCompileCacheVersionKey(context: Context, assetManager: AssetManager = context.assets): String {
        val treeVersion = readBundledRuntimeTreeVersion(assetManager)
        if (!treeVersion.isNullOrEmpty()) {
            return treeVersion
        }
        return "${BuildConfig.VERSION_NAME}-${BuildConfig.VERSION_CODE}"
    }

    internal fun prepareTempDir(cacheRoot: File): File {
        val targetDir = File(cacheRoot, NODE_TEMP_DIR_NAME)
        if (!targetDir.exists()) {
            targetDir.mkdirs()
        }
        return targetDir
    }

    private fun configureNodeCompileCache(context: Context) {
        val versionKey = resolveCompileCacheVersionKey(context, context.assets)
        val compileCacheDir = prepareCompileCacheDir(context.cacheDir, versionKey)
        try {
            Os.setenv("NODE_COMPILE_CACHE", compileCacheDir.absolutePath, true)
            Log.i(TAG, "Configured NODE_COMPILE_CACHE=${compileCacheDir.absolutePath}")
        } catch (e: ErrnoException) {
            Log.w(TAG, "Failed to set NODE_COMPILE_CACHE=${compileCacheDir.absolutePath}", e)
        }
    }

    private fun configureNodeTempDir(context: Context) {
        val tempDir = prepareTempDir(context.cacheDir)
        try {
            Os.setenv("TMPDIR", tempDir.absolutePath, true)
            Log.i(TAG, "Configured TMPDIR=${tempDir.absolutePath}")
        } catch (e: ErrnoException) {
            Log.w(TAG, "Failed to set TMPDIR=${tempDir.absolutePath}", e)
        }
    }

    private fun readBundledRuntimeTreeVersion(assetManager: AssetManager): String? {
        for (candidate in listOf(RUNTIME_TREE_VERSION_ASSET_PATH, LEGACY_RUNTIME_TREE_VERSION_ASSET_PATH)) {
            val value = runCatching {
                assetManager.open(candidate).bufferedReader(Charsets.UTF_8).use {
                    it.readText().trim().takeIf { v -> v.isNotEmpty() }
                }
            }.getOrNull()
            if (value != null) {
                return value
            }
        }
        return null
    }

    private fun hasBundledTarArchive(assetManager: AssetManager): Boolean {
        return runCatching {
            assetManager.open(RUNTIME_BUNDLE_TAR_ASSET_PATH).use { true }
        }.getOrDefault(false)
    }

    private fun readBundledTarTotalBytes(assetManager: AssetManager): Long {
        val rawText = try {
            assetManager.open(RUNTIME_BUNDLE_SIZE_ASSET_PATH).bufferedReader(Charsets.UTF_8).use {
                it.readText().trim()
            }
        } catch (err: Exception) {
            Log.e(TAG, "Failed to read $RUNTIME_BUNDLE_SIZE_ASSET_PATH", err)
            LukerDebugTrail.append("native", "runtime bundle size read failed: ${err.message ?: err.javaClass.simpleName}")
            return 0L
        }
        val recorded = rawText.toLongOrNull()
        if (recorded != null && recorded > 0L) {
            return recorded
        }
        Log.e(TAG, "Invalid $RUNTIME_BUNDLE_SIZE_ASSET_PATH value: '$rawText'")
        LukerDebugTrail.append("native", "runtime bundle size invalid: '$rawText'")
        return 0L
    }

    private fun extractBundledTarArchive(
        assetManager: AssetManager,
        runtimeRoot: File,
        onProgress: ((Long, Long) -> Unit)?,
    ) {
        val totalBytes = readBundledTarTotalBytes(assetManager)
        LukerDebugTrail.append("native", "runtime tar extract start bytes=$totalBytes")
        assetManager.open(RUNTIME_BUNDLE_TAR_ASSET_PATH, AssetManager.ACCESS_STREAMING).use { rawStream ->
            BufferedInputStream(rawStream, 64 * 1024).use { buffered ->
                val stats = TarArchiveExtractor.extract(
                    input = buffered,
                    destinationRoot = runtimeRoot,
                    totalBytes = totalBytes,
                    preserveRootEntries = RUNTIME_ROOT_LOCAL_FILE_NAMES,
                    onProgress = onProgress,
                )
                LukerDebugTrail.append(
                    "native",
                    "runtime tar extract done copied=${stats.copiedFiles} pruned=${stats.prunedEntries}",
                )
            }
        }
    }

    private fun copyAssetDirectory(assetManager: AssetManager, assetPath: String, targetDir: File) {
        val entries = assetManager.list(assetPath) ?: emptyArray()
        if (entries.isEmpty()) {
            copyAssetFile(assetManager, assetPath, targetDir)
            return
        }

        if (!targetDir.exists()) {
            targetDir.mkdirs()
        }

        for (entry in entries) {
            val childAssetPath = if (assetPath.isEmpty()) entry else "$assetPath/$entry"
            val childTarget = File(targetDir, entry)
            copyAssetDirectory(assetManager, childAssetPath, childTarget)
        }
    }

    private fun copyAssetFile(assetManager: AssetManager, assetPath: String, outFile: File) {
        outFile.parentFile?.mkdirs()
        assetManager.open(assetPath).use { input ->
            FileOutputStream(outFile).use { output ->
                input.copyTo(output)
            }
        }
    }

    /**
     * Releases the prebuilt frontend bundles that the APK packager
     * generated under `assets/_prebuilt-bundles/` into the runtime root. The
     * server resolves them via `LUKER_PREBUILT_BUNDLES_DIR` so in-process
     * bundling is skipped on Android.
     */
    private fun copyPrebuiltBundlesIfPresent(assetManager: AssetManager, runtimeRoot: File) {
        val entries = runCatching { assetManager.list(PREBUILT_BUNDLES_ASSET_PATH) }.getOrNull()
        if (entries.isNullOrEmpty()) {
            Log.i(TAG, "No prebuilt frontend bundles bundled; server will compile frontend bundles in-process.")
            return
        }
        val missing = REQUIRED_PREBUILT_BUNDLES - entries.toSet()
        if (missing.isNotEmpty()) {
            Log.e(
                TAG,
                "Prebuilt bundle ship is incomplete (missing: ${missing.joinToString()}). " +
                    "Server will compile frontend bundles in-process.",
            )
            return
        }
        val target = File(runtimeRoot, PREBUILT_BUNDLES_RUNTIME_DIR_NAME)
        target.mkdirs()
        for (entry in entries) {
            val assetPath = "$PREBUILT_BUNDLES_ASSET_PATH/$entry"
            copyAssetDirectory(assetManager, assetPath, File(target, entry))
        }
        Log.i(TAG, "Released ${entries.size} prebuilt frontend bundle entry(ies) to ${target.absolutePath}")
    }

    fun isServerReady(): Boolean {
        if (BuildConfig.IS_LITE) {
            return false
        }
        return try {
            val url = URL("$SERVER_URL/api/ping")
            val connection = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = SERVER_READY_PROBE_TIMEOUT_MS
                readTimeout = SERVER_READY_PROBE_TIMEOUT_MS
                doOutput = true
            }
            connection.outputStream.use { os -> os.write(ByteArray(0)) }
            val code = connection.responseCode
            connection.disconnect()
            pingFailures = 0
            lastPingFailureLogMs = 0L
            code in 200..499
        } catch (e: Exception) {
            pingFailures += 1
            if (started.get() && !isNodeRunningSafe()) {
                Log.w(TAG, "Node process is not running while server is unreachable. Resetting start state.")
                started.set(false)
            }
            val now = System.currentTimeMillis()
            if (now - lastPingFailureLogMs >= PING_FAILURE_LOG_INTERVAL_MS) {
                val detail = e.message ?: e.javaClass.simpleName
                Log.w(TAG, "Server not ready after $pingFailures probes: $detail, nodeRunning=${isNodeRunningSafe()}")
                lastPingFailureLogMs = now
            }
            false
        }
    }

    fun collectDiagnostics(context: Context, maxTailChars: Int = 6000): String {
        if (BuildConfig.IS_LITE) {
            val selection = LukerEndpointConfig.load(context)
            val endpoint = selection.resolveBaseUrlOrNull() ?: "<unconfigured>"
            return buildString {
                append("flavor=lite\n")
                append("endpoint=").append(endpoint).append('\n')
                append("localRuntime=disabled\n")
            }
        }
        val dir = runtimeDir ?: File(context.filesDir, RUNTIME_DIR_NAME)
        val location = LukerDataLocation.resolveLocation(context)
        val dataRoot = dataRootDir ?: location.activeDataRoot
        val serverPluginsRoot = File(dataRoot, SERVER_PLUGINS_DIR_NAME)
        val globalExtensionsRoot = File(dataRoot, GLOBAL_EXTENSIONS_RELATIVE_PATH)
        val marker = File(dir, RUNTIME_MARKER)
        val bootstrap = File(dir, "bootstrap.js")
        val logFile = File(dir, BOOTSTRAP_LOG_FILE)
        val sb = StringBuilder()
        sb.append("started=").append(started.get())
            .append(", nodeRunning=").append(isNodeRunningSafe())
            .append(", runtimeDir=").append(dir.absolutePath)
            .append(", dataRoot=").append(dataRoot.absolutePath)
            .append(", defaultDataRoot=").append(location.defaultDataRoot.absolutePath)
            .append(", customDataLocation=").append(LukerDataLocation.isCustomLocation(dataRoot, location.defaultDataRoot))
            .append(", serverPluginsRoot=").append(serverPluginsRoot.absolutePath)
            .append(", globalExtensionsRoot=").append(globalExtensionsRoot.absolutePath)
            .append('\n')
        if (location.error != null) {
            sb.append("dataLocationError=").append(location.error.message).append('\n')
        }
        sb.append("exists(runtimeDir)=").append(dir.exists())
            .append(", exists(dataRoot)=").append(dataRoot.exists())
            .append(", exists(serverPluginsRoot)=").append(serverPluginsRoot.exists())
            .append(", exists(globalExtensionsRoot)=").append(globalExtensionsRoot.exists())
            .append(", exists(marker)=").append(marker.exists())
            .append(", exists(bootstrap.js)=").append(bootstrap.exists())
            .append(", exists(bootstrap.log)=").append(logFile.exists())
            .append('\n')
        if (marker.exists()) {
            runCatching {
                sb.append("runtimeMarker=").append(marker.readText().trim()).append('\n')
            }
        } else {
            sb.append("runtimeMarker=<missing>\n")
        }
        sb.append("expectedMarker=").append(buildRuntimeMarker(context)).append('\n')
        runCatching {
            sb.append("freeDiskBytes=").append(dir.usableSpace).append('\n')
        }
        val nodeArtifacts = listNodeDiagnosticArtifacts(context)
        if (nodeArtifacts.isNotEmpty()) {
            sb.append("node diagnostic artifacts (newest first):\n")
            for (file in nodeArtifacts) {
                sb.append("  ").append(file.name)
                    .append(" (").append(file.length()).append(" bytes)")
                    .append(" @ ").append(file.absolutePath)
                    .append('\n')
            }
        }
        if (logFile.exists()) {
            sb.append("bootstrap.log tail:\n")
            sb.append(readTail(logFile, maxTailChars))
        } else {
            sb.append("bootstrap.log tail: <missing>")
        }
        return sb.toString()
    }

    /**
     * Returns Node-side diagnostic artifacts written to either the runtime root
     * or `<dataRoot>/diagnostic-reports`: `report.*.json` written by
     * `process.report` / `--report-on-fatalerror` (V8 OOM, fatal errors,
     * uncaught exceptions) and `*.heapsnapshot` written by
     * `--heapsnapshot-near-heap-limit`. Newest mtime first, deduplicated by
     * canonical path.
     */
    fun listNodeDiagnosticArtifacts(context: Context): List<File> {
        val dirs = listOf(
            runtimeDir ?: File(context.filesDir, RUNTIME_DIR_NAME),
            File(dataRootFor(context), "diagnostic-reports"),
        )
        val seen = LinkedHashSet<String>()
        val results = ArrayList<File>()
        for (dir in dirs) {
            if (!dir.isDirectory) continue
            runCatching {
                dir.listFiles { f ->
                    if (!f.isFile) return@listFiles false
                    val n = f.name
                    (n.startsWith("report.") && n.endsWith(".json")) || n.endsWith(".heapsnapshot")
                }?.forEach { file ->
                    val key = runCatching { file.canonicalPath }.getOrDefault(file.absolutePath)
                    if (seen.add(key)) {
                        results.add(file)
                    }
                }
            }
        }
        return results.sortedByDescending { it.lastModified() }
    }

    fun bootstrapLogFile(context: Context): File {
        val dir = runtimeDir ?: File(context.filesDir, RUNTIME_DIR_NAME)
        return File(dir, BOOTSTRAP_LOG_FILE)
    }

    fun dataRootFor(context: Context): File {
        return dataRootDir ?: LukerDataLocation.resolveLocation(context).activeDataRoot
    }

    @VisibleForTesting
    internal fun resetForTest() {
        started.set(false)
        runtimeDir = null
        dataRootDir = null
        serverPort = DEFAULT_SERVER_PORT
        pingFailures = 0
        lastPingFailureLogMs = 0L
    }

    private fun readTail(file: File, maxChars: Int): String {
        return runCatching {
            val text = file.readText(Charsets.UTF_8)
            if (text.length <= maxChars) text else text.takeLast(maxChars)
        }.getOrElse { t ->
            "<failed to read bootstrap.log: ${t.message}>"
        }
    }
}

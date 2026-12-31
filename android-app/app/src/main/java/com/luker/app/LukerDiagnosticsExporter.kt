// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Debug
import android.webkit.CookieManager
import androidx.core.content.FileProvider
import androidx.webkit.WebViewCompat
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

object LukerDiagnosticsExporter {
    private const val FILE_PROVIDER_AUTHORITY_SUFFIX = ".fileprovider"
    private const val EXPORT_DIR_NAME = "diagnostics"
    private const val DIAGNOSTICS_ZIP_PREFIX = "luker-diagnostics-"
    private const val DIAGNOSTICS_ZIP_SUFFIX = ".zip"
    // Retain only the 3 most recent exported bundles so externalFilesDir/diagnostics does not grow unboundedly.
    internal const val MAX_RETAINED_DIAGNOSTICS_ZIPS = 3
    private const val MAX_BOOTSTRAP_LOG_BYTES = 512 * 1024

    data class ExportResult(val zip: File, val shareUri: Uri, val intent: Intent)

    internal data class NodeMemoryFetchResult(val bytes: ByteArray?, val error: String?)

    internal data class MemorySnapshot(
        val pssTotalKb: Int?,
        val pssDalvikKb: Int?,
        val pssNativeKb: Int?,
        val pssOtherKb: Int?,
        val pssError: String?,
        val jvmUsedBytes: Long?,
        val jvmTotalBytes: Long?,
        val jvmMaxBytes: Long?,
        val sysAvailBytes: Long?,
        val sysTotalBytes: Long?,
        val sysThresholdBytes: Long?,
        val sysLowMemory: Boolean?,
        val systemError: String?,
    ) {
        fun toSummaryText(): String {
            if (pssError != null) {
                return "processMemory=<error: $pssError>\n"
            }
            val sb = StringBuilder()
            sb.append("pssKb=total:").append(pssTotalKb)
                .append(", dalvik:").append(pssDalvikKb)
                .append(", native:").append(pssNativeKb)
                .append(", other:").append(pssOtherKb).append('\n')
            sb.append("jvmHeapBytes=used:").append(jvmUsedBytes)
                .append(", total:").append(jvmTotalBytes)
                .append(", max:").append(jvmMaxBytes).append('\n')
            if (sysAvailBytes != null && sysTotalBytes != null && sysThresholdBytes != null && sysLowMemory != null) {
                sb.append("systemMemoryBytes=avail:").append(sysAvailBytes)
                    .append(", total:").append(sysTotalBytes)
                    .append(", threshold:").append(sysThresholdBytes)
                    .append(", lowMemory:").append(sysLowMemory).append('\n')
            } else if (systemError != null) {
                sb.append("systemMemory=<error: ").append(systemError).append(">\n")
            }
            return sb.toString()
        }

        fun toCompactLine(): String {
            if (pssError != null) {
                return "mem=<error: $pssError>"
            }
            val sysPart = if (sysAvailBytes != null && sysLowMemory != null) {
                " sysAvailBytes=$sysAvailBytes lowMem=$sysLowMemory"
            } else {
                ""
            }
            return "pssKb=total:$pssTotalKb,native:$pssNativeKb,other:$pssOtherKb$sysPart"
        }

        fun toProcessMemoryJson(): JSONObject? {
            if (pssError != null) {
                return null
            }
            val pssKb = JSONObject()
                .put("total", pssTotalKb)
                .put("dalvik", pssDalvikKb)
                .put("native", pssNativeKb)
                .put("other", pssOtherKb)
            val jvmHeapBytes = JSONObject()
                .put("used", jvmUsedBytes)
                .put("total", jvmTotalBytes)
                .put("max", jvmMaxBytes)
            return JSONObject()
                .put("pssKb", pssKb)
                .put("jvmHeapBytes", jvmHeapBytes)
        }

        fun toSystemMemoryJson(): JSONObject? {
            if (sysAvailBytes == null || sysTotalBytes == null || sysThresholdBytes == null || sysLowMemory == null) {
                return null
            }
            return JSONObject()
                .put("avail", sysAvailBytes)
                .put("total", sysTotalBytes)
                .put("threshold", sysThresholdBytes)
                .put("lowMemory", sysLowMemory)
        }
    }

    /**
     * Bundles every diagnostic artifact Luker knows how to find into one zip
     * under `externalFilesDir/diagnostics/`, then returns a share Intent.
     *
     * Contents:
     * - summary.txt: snapshot of `LukerRuntimeManager.collectDiagnostics`
     * - bootstrap.log (last MAX_BOOTSTRAP_LOG_BYTES bytes if larger)
     * - luker-last-jvm-crash.txt, luker-last-crash-report.txt,
     *   luker-last-webview-crash-report.txt, luker-last-native-tombstone.pb
     *   from `filesDir/` (whichever exist), plus exit-history.txt with every
     *   ApplicationExitInfo record the system still holds
     * - debug-trail.txt from the on-disk trail, which survives the run that
     *   produced the crash
     * - every `report.*.json` and `*.heapsnapshot` Node wrote to the runtime
     *   root (newest first)
     *
     * Throws on zip failure — callers should propagate, not swallow; the
     * caller dialog is the only signal the user gets.
     */
    fun exportTo(context: Context): ExportResult {
        val exportDir = File(context.getExternalFilesDir(null), EXPORT_DIR_NAME).apply {
            mkdirs()
        }
        val timestamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
        val zipFile = File(exportDir, "luker-diagnostics-$timestamp.zip")
        val summary = buildSummary(context)

        ZipOutputStream(FileOutputStream(zipFile).buffered()).use { zip ->
            writeEntry(zip, "summary.txt", summary.toByteArray(Charsets.UTF_8))

            if (!BuildConfig.IS_LITE) {
                val bootstrapLog = LukerRuntimeManager.bootstrapLogFile(context)
                if (bootstrapLog.isFile) {
                    writeFileEntry(zip, "bootstrap.log", bootstrapLog, tail = MAX_BOOTSTRAP_LOG_BYTES)
                }
            }

            for (file in collectCrashReportsFromFilesDir(context)) {
                writeFileEntry(zip, "crashes/${file.name}", file)
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val exitHistory = runCatching { LukerCrashCapture.collectExitHistory(context) }
                    .getOrElse { "exit-history: <failed: ${it.message ?: it.javaClass.simpleName}>" }
                writeEntry(zip, "crashes/exit-history.txt", exitHistory.toByteArray(Charsets.UTF_8))
            }

            if (!BuildConfig.IS_LITE) {
                for (file in LukerRuntimeManager.listNodeDiagnosticArtifacts(context)) {
                    writeFileEntry(zip, "node/${file.name}", file)
                }

                if (LukerRuntimeManager.isNodeRunningSafe()) {
                    val memoryResult = fetchLocalNodeMemory()
                    if (memoryResult.bytes != null) {
                        writeEntry(zip, "node/memory.json", memoryResult.bytes)
                    } else if (memoryResult.error != null) {
                        LukerDebugTrail.append("native", "diagnostics node-memory-fetch-failed ${memoryResult.error}")
                        writeEntry(zip, "node/memory-error.txt", memoryResult.error.toByteArray(Charsets.UTF_8))
                    }
                }
            }

            val trail = runCatching { LukerDebugTrail.readPersisted() }.getOrDefault("")
                .ifEmpty { runCatching { LukerDebugTrail.dumpAll() }.getOrDefault("") }
            writeEntry(zip, "debug-trail.txt", trail.toByteArray(Charsets.UTF_8))
            LukerDebugTrail.rotatedTrailFile()?.let { writeFileEntry(zip, "debug-trail.old.log", it) }

            val startupSnapshot = runCatching { LukerStartupDiagnostics.readSnapshot() }.getOrNull()
            if (!startupSnapshot.isNullOrEmpty()) {
                writeEntry(zip, LukerStartupDiagnostics.FILE_NAME, startupSnapshot.toByteArray(Charsets.UTF_8))
            }

            val currentLogcat = LukerLogcatTail.currentLogFile(context)
            if (currentLogcat.isFile) {
                writeFileEntry(zip, "logcat/current.log", currentLogcat)
            }
            val lastLogcat = LukerLogcatTail.lastLogFile(context)
            if (lastLogcat.isFile) {
                writeFileEntry(zip, "logcat/last.log", lastLogcat)
            }

            runCatching { addCdpEntries(context, zip) }
                .onFailure {
                    writeEntry(zip, "cdp/error.txt", ("CDP snapshot error: ${it.message ?: it.javaClass.simpleName}").toByteArray(Charsets.UTF_8))
                }
        }

        pruneOldDiagnosticZips(exportDir, keepCount = MAX_RETAINED_DIAGNOSTICS_ZIPS, protectedFile = zipFile)

        val appLabel = if (BuildConfig.IS_LITE) "Luker Lite" else "Luker"
        val authority = context.packageName + FILE_PROVIDER_AUTHORITY_SUFFIX
        val shareUri = FileProvider.getUriForFile(context, authority, zipFile)
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "application/zip"
            putExtra(Intent.EXTRA_STREAM, shareUri)
            putExtra(Intent.EXTRA_SUBJECT, "$appLabel diagnostics ($timestamp)")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return ExportResult(zip = zipFile, shareUri = shareUri, intent = intent)
    }

    internal fun buildSummary(context: Context): String {
        val appLabel = if (BuildConfig.IS_LITE) "Luker Lite" else "Luker"
        val sb = StringBuilder()
        sb.append("$appLabel diagnostics bundle\n")
        sb.append("generatedAt=").append(
            SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US).format(Date())
        ).append('\n')
        sb.append("device=").append(Build.MANUFACTURER).append(' ').append(Build.MODEL).append('\n')
        sb.append("android=").append(Build.VERSION.RELEASE)
            .append(" (sdk=").append(Build.VERSION.SDK_INT).append(")\n")
        sb.append("package=").append(context.packageName).append('\n')
        val selection = LukerEndpointConfig.load(context)
        val flavor = if (BuildConfig.IS_LITE) "lite" else "full"
        val endpointMode = when {
            BuildConfig.IS_LITE -> if (selection.hasConfiguredEndpoint) "custom" else "unconfigured"
            selection.usesDefaultLocalRuntime -> "local"
            else -> "custom"
        }
        sb.append("flavor=").append(flavor).append('\n')
        sb.append("endpointMode=").append(endpointMode).append('\n')
        sb.append("endpoint=").append(selection.resolveBaseUrlOrNull() ?: "<unconfigured>").append('\n')
        runCatching {
            val pkg = context.packageManager.getPackageInfo(context.packageName, 0)
            sb.append("versionName=").append(pkg.versionName ?: "<unknown>")
                .append(", versionCode=").append(
                    @Suppress("DEPRECATION") pkg.longVersionCode
                ).append('\n')
        }
        sb.append('\n')
        runCatching {
            val webViewPkg = WebViewCompat.getCurrentWebViewPackage(context)
            if (webViewPkg != null) {
                sb.append("webViewPackage=").append(webViewPkg.packageName)
                    .append(" (version=").append(webViewPkg.versionName ?: "<unknown>").append(")\n")
            } else {
                sb.append("webViewPackage=<unresolved>\n")
            }
        }.onFailure {
            sb.append("webViewPackage=<error: ").append(it.message ?: it.javaClass.simpleName).append(">\n")
        }
        sb.append("cdpCollectorEnabled=").append(LukerCdpCollector.started).append('\n')
        val current = LukerCdpCollector.currentRingFile()
        val last = LukerCdpCollector.lastRingFile()
        sb.append("cdpRingCurrentSize=").append(if (current?.isFile == true) current.length() else 0L).append('\n')
        sb.append("cdpRingLastSize=").append(if (last?.isFile == true) last.length() else 0L).append('\n')
        val crashSnap = File(context.filesDir, LukerCdpCollector.CRASH_SNAPSHOT_FILE_NAME)
        sb.append("cdpCrashSnapshots=").append(if (crashSnap.isFile) 1 else 0).append('\n')
        val latestTrace = collectLatestTraceFile(File(context.filesDir, LukerCdpCollector.CDP_DIR_NAME))
        if (latestTrace != null) {
            val modifiedAt = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US)
                .format(Date(latestTrace.lastModified()))
            sb.append("cdpLatestTrace=").append(latestTrace.name)
                .append(" (bytes=").append(latestTrace.length())
                .append(", modifiedAt=").append(modifiedAt).append(")\n")
        } else {
            sb.append("cdpLatestTrace=<none>\n")
        }
        sb.append('\n')
        sb.append("--- process memory ---\n")
        sb.append(collectProcessMemorySummary(context))
        sb.append('\n')
        sb.append("--- runtime diagnostics ---\n")
        runCatching { sb.append(LukerRuntimeManager.collectDiagnostics(context)) }
            .onFailure { sb.append("<failed: ").append(it.message).append('>') }
        return sb.toString()
    }

    internal fun collectMemorySnapshot(context: Context): MemorySnapshot {
        var pssTotalKb: Int? = null
        var pssDalvikKb: Int? = null
        var pssNativeKb: Int? = null
        var pssOtherKb: Int? = null
        var pssError: String? = null
        var jvmUsedBytes: Long? = null
        var jvmTotalBytes: Long? = null
        var jvmMaxBytes: Long? = null
        runCatching {
            val memInfo = Debug.MemoryInfo()
            Debug.getMemoryInfo(memInfo)
            pssTotalKb = memInfo.totalPss
            pssDalvikKb = memInfo.dalvikPss
            pssNativeKb = memInfo.nativePss
            pssOtherKb = memInfo.otherPss
            val rt = Runtime.getRuntime()
            jvmTotalBytes = rt.totalMemory()
            jvmUsedBytes = jvmTotalBytes!! - rt.freeMemory()
            jvmMaxBytes = rt.maxMemory()
        }.onFailure { t ->
            pssError = t.message ?: t.javaClass.simpleName
            LukerDebugTrail.append("native", "native-health process-mem-collect-fail err=$pssError")
        }

        var sysAvailBytes: Long? = null
        var sysTotalBytes: Long? = null
        var sysThresholdBytes: Long? = null
        var sysLowMemory: Boolean? = null
        var systemError: String? = null
        runCatching {
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                ?: return@runCatching
            val sysMem = ActivityManager.MemoryInfo()
            am.getMemoryInfo(sysMem)
            sysAvailBytes = sysMem.availMem
            sysTotalBytes = sysMem.totalMem
            sysThresholdBytes = sysMem.threshold
            sysLowMemory = sysMem.lowMemory
        }.onFailure { t ->
            systemError = t.message ?: t.javaClass.simpleName
            LukerDebugTrail.append("native", "native-health system-mem-collect-fail err=$systemError")
        }

        return MemorySnapshot(
            pssTotalKb = pssTotalKb,
            pssDalvikKb = pssDalvikKb,
            pssNativeKb = pssNativeKb,
            pssOtherKb = pssOtherKb,
            pssError = pssError,
            jvmUsedBytes = jvmUsedBytes,
            jvmTotalBytes = jvmTotalBytes,
            jvmMaxBytes = jvmMaxBytes,
            sysAvailBytes = sysAvailBytes,
            sysTotalBytes = sysTotalBytes,
            sysThresholdBytes = sysThresholdBytes,
            sysLowMemory = sysLowMemory,
            systemError = systemError,
        )
    }

    internal fun collectProcessMemorySummary(context: Context): String =
        collectMemorySnapshot(context).toSummaryText()

    internal fun collectCompactMemoryLine(context: Context): String =
        collectMemorySnapshot(context).toCompactLine()

    private fun collectCrashReportsFromFilesDir(context: Context): List<File> {
        val candidates = listOf(
            "luker-last-jvm-crash.txt",
            "luker-last-crash-report.txt",
            "luker-last-webview-crash-report.txt",
            "luker-last-native-tombstone.pb",
            "luker-runtime-last-error.txt",
            MainActivity.FULL_REPORT_FILE_NAME,
            "luker-last-crash-cdp.jsonl",
        )
        val present = candidates.mapNotNull { name ->
            val f = File(context.filesDir, name)
            if (f.isFile) f else null
        }
        return deduplicateCrashReports(present)
    }

    internal fun deduplicateCrashReports(files: List<File>): List<File> {
        val fullReport = files.firstOrNull { it.name == MainActivity.FULL_REPORT_FILE_NAME } ?: return files
        val primaries = files.filter { it !== fullReport }
        if (primaries.isEmpty()) return files
        val fullLen = fullReport.length()
        val sameLengthPrimaries = primaries.filter { it.length() == fullLen }
        if (sameLengthPrimaries.isEmpty()) return files
        val fullBytes = runCatching { fullReport.readBytes() }.getOrNull() ?: return files
        val isDuplicate = sameLengthPrimaries.any { primary ->
            runCatching { primary.readBytes().contentEquals(fullBytes) }.getOrDefault(false)
        }
        return if (isDuplicate) primaries else files
    }

    private fun readWebViewCookie(url: String): String? =
        CookieManager.getInstance().getCookie(url)

    internal fun fetchLocalNodeMemory(
        endpointUrl: String = "${LukerRuntimeManager.SERVER_URL}/api/debug/capture/memory",
        cookieProvider: (String) -> String? = ::readWebViewCookie,
    ): NodeMemoryFetchResult {
        return try {
            val conn = (URL(endpointUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 1500
                readTimeout = 1500
                setRequestProperty("Accept", "application/json")
                val cookies = cookieProvider(endpointUrl)
                if (!cookies.isNullOrBlank()) {
                    setRequestProperty("Cookie", cookies)
                }
            }
            try {
                val code = conn.responseCode
                if (code in 200..299) {
                    NodeMemoryFetchResult(bytes = conn.inputStream.use { it.readBytes() }, error = null)
                } else {
                    val reason = conn.responseMessage?.takeIf { it.isNotBlank() } ?: ""
                    val suffix = if (reason.isNotEmpty()) " $reason" else ""
                    NodeMemoryFetchResult(bytes = null, error = "HTTP $code$suffix from $endpointUrl")
                }
            } finally {
                conn.disconnect()
            }
        } catch (t: Throwable) {
            NodeMemoryFetchResult(
                bytes = null,
                error = "${t.javaClass.simpleName}: ${t.message ?: "<no message>"}",
            )
        }
    }

    private fun writeEntry(zip: ZipOutputStream, name: String, bytes: ByteArray) {
        zip.putNextEntry(ZipEntry(name))
        zip.write(bytes)
        zip.closeEntry()
    }

    internal fun pruneOldDiagnosticZips(
        exportDir: File,
        keepCount: Int = MAX_RETAINED_DIAGNOSTICS_ZIPS,
        protectedFile: File? = null,
    ) {
        if (!exportDir.isDirectory || keepCount < 0) return
        val zips = exportDir.listFiles { f ->
            f.isFile &&
                f.name.startsWith(DIAGNOSTICS_ZIP_PREFIX) &&
                f.name.endsWith(DIAGNOSTICS_ZIP_SUFFIX)
        } ?: return
        if (zips.size <= keepCount) return

        val protectedName = protectedFile?.name
        val ordered = zips.sortedWith(
            compareByDescending<File> { it.name == protectedName }
                .thenByDescending { it.lastModified() }
                .thenByDescending { it.name },
        )
        for (stale in ordered.drop(keepCount)) {
            runCatching { stale.delete() }
        }
    }

    internal fun collectLatestTraceFile(cdpDir: File): File? {
        if (!cdpDir.isDirectory) return null
        return cdpDir.listFiles { f ->
            f.isFile &&
                f.name.startsWith("luker-trace-") &&
                f.name.endsWith(".json") &&
                f.length() > 0L
        }?.maxWithOrNull(
            compareBy<File> { it.lastModified() }.thenBy { it.name },
        )
    }

    private fun addCdpEntries(context: Context, zip: ZipOutputStream) {
        val (current, bytesLimit) = LukerCdpCollector.snapshotForExport()
        if (current != null && current.isFile && bytesLimit > 0L) {
            zip.putNextEntry(ZipEntry("cdp/current.jsonl"))
            FileInputStream(current).use { input ->
                val buf = ByteArray(32 * 1024)
                var remaining = bytesLimit
                while (remaining > 0) {
                    val toRead = minOf(remaining, buf.size.toLong()).toInt()
                    val n = input.read(buf, 0, toRead)
                    if (n <= 0) break
                    zip.write(buf, 0, n)
                    remaining -= n
                }
            }
            zip.closeEntry()
        }
        val last = LukerCdpCollector.lastRingFile()
        if (last != null && last.isFile) {
            writeFileEntry(zip, "cdp/last.jsonl", last)
        }
        val latestTrace = collectLatestTraceFile(File(context.filesDir, LukerCdpCollector.CDP_DIR_NAME))
        if (latestTrace != null && latestTrace.isFile) {
            writeFileEntry(zip, "cdp/${latestTrace.name}", latestTrace)
        }
    }

    private fun writeFileEntry(
        zip: ZipOutputStream,
        name: String,
        file: File,
        tail: Int = -1,
    ) {
        zip.putNextEntry(ZipEntry(name))
        FileInputStream(file).use { input ->
            if (tail > 0 && file.length() > tail) {
                val skip = file.length() - tail
                var remaining = skip
                val buf = ByteArray(8192)
                while (remaining > 0) {
                    val toSkip = minOf(remaining, buf.size.toLong())
                    val skipped = input.read(buf, 0, toSkip.toInt())
                    if (skipped <= 0) break
                    remaining -= skipped
                }
            }
            input.copyTo(zip)
        }
        zip.closeEntry()
    }
}

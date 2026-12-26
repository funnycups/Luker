// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.app.Application
import android.content.ComponentCallbacks2
import android.os.Build
import android.os.Process
import android.util.Log
import android.webkit.WebView
import androidx.annotation.VisibleForTesting
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class LukerApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        if (isRestartProcessOverride ?: LukerRestartActivity.isRestartProcess(this)) {
            return
        }
        installUncaughtExceptionHandler()
        initDebugRecording()
        warmUpWebViewProvider()
    }

    @Volatile
    private var memoryPressureListener: ((JSONObject) -> Unit)? = null

    fun setMemoryPressureListener(listener: (JSONObject) -> Unit) {
        memoryPressureListener = listener
    }

    fun clearMemoryPressureListener(listener: (JSONObject) -> Unit) {
        if (memoryPressureListener === listener) {
            memoryPressureListener = null
        }
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        LukerDebugTrail.append(
            "native",
            "trimMemory level=${trimMemoryLevelName(level)}($level) ${LukerDiagnosticsExporter.collectCompactMemoryLine(this)}",
        )
        if (level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
            level == ComponentCallbacks2.TRIM_MEMORY_COMPLETE
        ) {
            val event = LukerNativeHealthStore.shared.recordMemoryPressure(
                reason = "TRIM_MEMORY_${trimMemoryLevelName(level)}",
                severity = "critical",
                processMemory = LukerNativeHealthStore.collectProcessMemoryJson(),
                systemMemory = LukerNativeHealthStore.collectSystemMemoryJson(this),
                shouldPrompt = true,
            )
            memoryPressureListener?.invoke(event)
        }
    }

    override fun onLowMemory() {
        super.onLowMemory()
        LukerDebugTrail.append(
            "native",
            "lowMemory ${LukerDiagnosticsExporter.collectCompactMemoryLine(this)}",
        )
        val event = LukerNativeHealthStore.shared.recordMemoryPressure(
            reason = "ON_LOW_MEMORY",
            severity = "critical",
            processMemory = LukerNativeHealthStore.collectProcessMemoryJson(),
            systemMemory = LukerNativeHealthStore.collectSystemMemoryJson(this),
            shouldPrompt = true,
        )
        memoryPressureListener?.invoke(event)
    }

    private fun installUncaughtExceptionHandler() {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            try {
                persistJvmCrashReport(thread, throwable)
            } catch (t: Throwable) {
                Log.w(TAG, "Failed to persist JVM crash report", t)
            }
            if (previous != null && previous !== Thread.getDefaultUncaughtExceptionHandler()) {
                previous.uncaughtException(thread, throwable)
            } else {
                Process.killProcess(Process.myPid())
                kotlin.system.exitProcess(10)
            }
        }
    }

    /**
     * Kicks off the WebView provider load (~1-2s on first launch, mostly spent
     * linking the Chromium renderer process) before MainActivity needs it.
     *
     * `startSafeBrowsing` is the AndroidX-recommended path: it asynchronously
     * loads and initializes the provider without instantiating a WebView, so
     * it (a) runs off the main thread, (b) is safe with an Application
     * Context (raw `WebView(applicationContext)` is unsupported and crashes
     * on several OEMs), and (c) needs no destroy timer. By the time the Node
     * server is ready and MainActivity creates its real WebView, the provider
     * is already warm.
     */
    private fun warmUpWebViewProvider() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.START_SAFE_BROWSING)) {
            return
        }
        try {
            WebViewCompat.startSafeBrowsing(this) { /* result ignored */ }
        } catch (t: Throwable) {
            Log.w(TAG, "WebView warmup failed", t)
        }
    }

    private fun initDebugRecording() {
        runCatching {
            LukerDebugTrail.attach(filesDir)
            LukerStartupDiagnostics.attach(filesDir)
            LukerDebugTrail.append(
                "native",
                "process onCreate pid=${android.os.Process.myPid()} uid=${android.os.Process.myUid()}",
            )
            val armed = enableWebViewDebugging()
            val enabled = LukerAndroidDebugConfig.isEnabled(this)
            if (enabled) {
                LukerLogcatTail.setEnabled(this, true)
            }
            if (armed) {
                LukerCdpCollector.markArmedBeforeWebView()
                LukerCdpCollector.start(
                    this,
                    if (enabled) {
                        LukerCdpCollector.Mode.FULL_RECORDING
                    } else {
                        LukerCdpCollector.Mode.METRICS_ONLY
                    },
                )
            }
        }.onFailure {
            Log.w(TAG, "Debug recording init failed", it)
        }
    }

    /**
     * Idempotent. Turns on WebView remote debugging — a process-global,
     * unreversible Chromium switch. Called unconditionally on every cold
     * start so a user can attach tooling without a debug build; the switch
     * itself carries no runtime cost, it only makes the renderer's devtools
     * socket reachable to same-uid processes.
     *
     * Only renderers created *after* this call are covered; for the WebView
     * that is already loaded the app must restart.
     *
     * @return true when the switch is on.
     */
    fun enableWebViewDebugging(): Boolean {
        val armed = runCatching {
            WebView.setWebContentsDebuggingEnabled(true)
            true
        }.getOrElse { t ->
            LukerDebugTrail.append("native", "cdp-collector state=abort-webview-debug err=${t.message ?: t.javaClass.simpleName}")
            false
        }
        if (armed) {
            LukerDebugTrail.append("native", "cdp-collector state=arm debug-enabled=true")
        }
        return armed
    }

    /**
     * Idempotent. Starts the CDP collector in [initialMode] after ensuring
     * Chromium's WebView remote debugging switch is enabled.
     */
    fun armWebViewCdp(initialMode: LukerCdpCollector.Mode = LukerCdpCollector.Mode.FULL_RECORDING) {
        if (enableWebViewDebugging()) {
            LukerCdpCollector.start(this, initialMode)
        }
    }

    private fun persistJvmCrashReport(thread: Thread, throwable: Throwable) {
        val formatter = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US)
        val now = System.currentTimeMillis()
        val stack = StringWriter().also { sw ->
            PrintWriter(sw).use { throwable.printStackTrace(it) }
        }.toString()
        val report = buildString {
            append("when=").append(formatter.format(Date(now))).append('\n')
            append("timestamp=").append(now).append('\n')
            append("thread=").append(thread.name).append(" (id=").append(thread.id).append(")\n")
            append("device=").append(Build.MANUFACTURER).append(' ').append(Build.MODEL).append('\n')
            append("android=").append(Build.VERSION.RELEASE)
                .append(" (sdk=").append(Build.VERSION.SDK_INT).append(")\n")
            append("\nstack:\n").append(stack)
        }
        val file = File(filesDir, JVM_CRASH_FILE_NAME)
        file.writeText(report, Charsets.UTF_8)
    }

    companion object {
        private const val TAG = "LukerApplication"
        const val JVM_CRASH_FILE_NAME = "luker-last-jvm-crash.txt"

        @VisibleForTesting
        internal var isRestartProcessOverride: Boolean? = null

        @Suppress("DEPRECATION")
        internal fun trimMemoryLevelName(level: Int): String = when (level) {
            ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE -> "RUNNING_MODERATE"
            ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW -> "RUNNING_LOW"
            ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> "RUNNING_CRITICAL"
            ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN -> "UI_HIDDEN"
            ComponentCallbacks2.TRIM_MEMORY_BACKGROUND -> "BACKGROUND"
            ComponentCallbacks2.TRIM_MEMORY_MODERATE -> "MODERATE"
            ComponentCallbacks2.TRIM_MEMORY_COMPLETE -> "COMPLETE"
            else -> "UNKNOWN"
        }
    }
}

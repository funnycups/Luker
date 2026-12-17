// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import kotlin.system.exitProcess

/**
 * Trampoline activity running in the isolated `:restart` process so the main
 * process can be killed cleanly and relaunched with fresh runtime/data-root
 * bindings.
 */
class LukerRestartActivity : Activity() {
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val targetPid = intent?.getIntExtra(EXTRA_TARGET_PID, -1) ?: -1
        if (targetPid > 0 && targetPid != Process.myPid()) {
            Process.killProcess(targetPid)
        }

        mainHandler.postDelayed({
            val launchIntent = (packageManager.getLaunchIntentForPackage(packageName)
                ?: Intent(this, MainActivity::class.java)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            }
            startActivity(launchIntent)
            finish()
            exitProcess(0)
        }, RESTART_LAUNCH_DELAY_MS)
    }

    override fun onDestroy() {
        mainHandler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    companion object {
        const val RESTART_PROCESS_SUFFIX = ":restart"
        internal const val EXTRA_TARGET_PID = "com.luker.app.extra.TARGET_PID"
        private const val RESTART_LAUNCH_DELAY_MS = 150L

        fun isRestartProcessName(processName: String?): Boolean {
            return !processName.isNullOrBlank() && processName.endsWith(RESTART_PROCESS_SUFFIX)
        }

        fun isRestartProcess(context: Context): Boolean {
            val processName = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                Application.getProcessName()?.takeIf { it.isNotBlank() }
                    ?: processNameFromActivityManager(context)
            } else {
                processNameFromActivityManager(context)
            }
            return isRestartProcessName(processName)
        }

        fun triggerRestart(activity: Activity) {
            LukerRuntimeForegroundService.stop(activity.applicationContext)
            val intent = Intent(activity, LukerRestartActivity::class.java).apply {
                putExtra(EXTRA_TARGET_PID, Process.myPid())
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
            activity.finishAffinity()
        }

        internal fun processNameFromActivityManager(context: Context): String? {
            val pid = Process.myPid()
            val activityManager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                ?: return null
            return activityManager.runningAppProcesses
                ?.firstOrNull { it.pid == pid }
                ?.processName
        }
    }
}

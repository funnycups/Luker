package com.luker.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlin.system.exitProcess

class LukerRuntimeForegroundService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private val silentAudio = LukerSilentAudioKeepAlive()
    private var hasStartedForeground: Boolean = false
    private var lastRemoteMode: Boolean = false
    private var lastGenerationActive: Boolean = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (ACTION_EXIT_APP == action) {
            releaseGenerationKeepAliveResources()
            LukerEndpointStatusNotification.clear(applicationContext)
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            exitProcess(0)
        }

        val remoteMode = BuildConfig.IS_LITE || (intent?.getBooleanExtra(EXTRA_REMOTE_MODE, false) == true)
        val generationActive = intent?.getBooleanExtra(EXTRA_GENERATION_ACTIVE, false) == true
        LukerEndpointStatusNotification.clear(applicationContext)
        ensureChannel(remoteMode)
        promoteForeground(remoteMode, generationActive)
        syncGenerationKeepAliveResources(generationActive)
        if (!hasStartedForeground || lastRemoteMode != remoteMode || lastGenerationActive != generationActive) {
            hasStartedForeground = true
            lastRemoteMode = remoteMode
            lastGenerationActive = generationActive
            LukerDebugTrail.append(
                "native",
                "keepalive service remote=$remoteMode generation=$generationActive",
            )
        }
        return if (remoteMode) START_NOT_STICKY else START_STICKY
    }

    override fun onDestroy() {
        releaseGenerationKeepAliveResources()
        hasStartedForeground = false
        lastGenerationActive = false
        super.onDestroy()
    }

    private fun promoteForeground(remoteMode: Boolean, generationActive: Boolean) {
        val notification = buildNotification(remoteMode)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification)
            return
        }
        val fgsType = if (generationActive) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        } else {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        }
        startForeground(NOTIFICATION_ID, notification, fgsType)
    }

    private fun syncGenerationKeepAliveResources(generationActive: Boolean) {
        if (generationActive) {
            acquireWakeLock()
            acquireWifiLock()
            silentAudio.start()
        } else {
            releaseGenerationKeepAliveResources()
        }
    }

    private fun acquireWakeLock() {
        val existing = wakeLock
        if (existing != null && existing.isHeld) {
            return
        }
        try {
            val powerManager = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            val lock = existing ?: powerManager.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                WAKELOCK_TAG,
            ).apply {
                setReferenceCounted(false)
            }
            lock.acquire()
            wakeLock = lock
            LukerDebugTrail.append("native", "keepalive wakelock acquired")
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to acquire partial wake lock", t)
            LukerDebugTrail.append(
                "native",
                "keepalive wakelock acquire-error err=${t.javaClass.simpleName}:${t.message ?: ""}",
            )
        }
    }

    private fun releaseWakeLock() {
        val lock = wakeLock ?: return
        wakeLock = null
        if (!lock.isHeld) {
            return
        }
        try {
            lock.release()
            LukerDebugTrail.append("native", "keepalive wakelock released")
        } catch (t: Throwable) {
            Log.w(TAG, "Failed to release partial wake lock", t)
        }
    }

    private fun acquireWifiLock() {
        val existing = wifiLock
        if (existing != null && existing.isHeld) {
            return
        }
        try {
            val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            val lock = existing ?: wifiManager.createWifiLock(mode, WIFILOCK_TAG).apply {
                setReferenceCounted(false)
            }
            lock.acquire()
            wifiLock = lock
            LukerDebugTrail.append("native", "keepalive wifilock acquired")
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to acquire Wi-Fi lock", t)
            LukerDebugTrail.append(
                "native",
                "keepalive wifilock acquire-error err=${t.javaClass.simpleName}:${t.message ?: ""}",
            )
        }
    }

    private fun releaseWifiLock() {
        val lock = wifiLock ?: return
        wifiLock = null
        if (!lock.isHeld) {
            return
        }
        try {
            lock.release()
            LukerDebugTrail.append("native", "keepalive wifilock released")
        } catch (t: Throwable) {
            Log.w(TAG, "Failed to release Wi-Fi lock", t)
        }
    }

    private fun releaseGenerationKeepAliveResources() {
        silentAudio.stop()
        releaseWifiLock()
        releaseWakeLock()
    }

    private fun ensureChannel(remoteMode: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return
        }
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val channelId = if (remoteMode) REMOTE_CHANNEL_ID else CHANNEL_ID
        val channelName = getString(
            if (remoteMode) {
                R.string.remote_keepalive_notification_channel_name
            } else {
                R.string.runtime_notification_channel_name
            },
        )
        val channelDescription = getString(
            if (remoteMode) {
                R.string.remote_keepalive_notification_channel_description
            } else {
                R.string.runtime_notification_channel_description
            },
        )
        val channel = NotificationChannel(
            channelId,
            channelName,
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = channelDescription
            setShowBadge(false)
            enableVibration(false)
            enableLights(false)
            lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(remoteMode: Boolean): Notification {
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                action = Intent.ACTION_MAIN
                addCategory(Intent.CATEGORY_LAUNCHER)
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val endpointIntent = PendingIntent.getActivity(
            this,
            1,
            Intent(this, MainActivity::class.java).apply {
                action = MainActivity.ACTION_OPEN_ENDPOINT_SETTINGS
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val reloadIntent = PendingIntent.getActivity(
            this,
            3,
            Intent(this, MainActivity::class.java).apply {
                action = MainActivity.ACTION_RELOAD_WEBVIEW
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val exitIntent = PendingIntent.getService(
            this,
            2,
            Intent(this, LukerRuntimeForegroundService::class.java).apply {
                action = ACTION_EXIT_APP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val channelId = if (remoteMode) REMOTE_CHANNEL_ID else CHANNEL_ID
        val contentText = getString(
            if (remoteMode) {
                R.string.remote_keepalive_notification_text
            } else {
                R.string.runtime_notification_text
            },
        )

        return NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_notification_runtime)
            .setContentTitle(getString(R.string.runtime_notification_title))
            .setContentText(contentText)
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .addAction(
                android.R.drawable.ic_menu_manage,
                getString(R.string.runtime_notification_endpoint),
                endpointIntent,
            )
            .addAction(
                android.R.drawable.ic_menu_rotate,
                getString(R.string.runtime_notification_reload),
                reloadIntent,
            )
            .addAction(
                android.R.drawable.ic_menu_close_clear_cancel,
                getString(R.string.runtime_notification_exit),
                exitIntent,
            )
            .build()
    }

    companion object {
        private const val TAG = "LukerRuntimeService"
        private const val CHANNEL_ID = "luker_runtime"
        private const val REMOTE_CHANNEL_ID = "luker_remote_keep_alive"
        private const val NOTIFICATION_ID = 1001
        private const val ACTION_EXIT_APP = "com.luker.app.action.EXIT_APP"
        private const val EXTRA_REMOTE_MODE = "com.luker.app.extra.REMOTE_MODE"
        private const val EXTRA_GENERATION_ACTIVE = "com.luker.app.extra.GENERATION_ACTIVE"
        private const val WAKELOCK_TAG = "Luker:GenerationKeepAlive"
        private const val WIFILOCK_TAG = "Luker:GenerationWifiLock"

        @JvmOverloads
        fun start(context: Context, remoteMode: Boolean = false, generationActive: Boolean = false) {
            val effectiveRemoteMode = remoteMode || BuildConfig.IS_LITE
            val intent = Intent(context, LukerRuntimeForegroundService::class.java).apply {
                putExtra(EXTRA_REMOTE_MODE, effectiveRemoteMode)
                putExtra(EXTRA_GENERATION_ACTIVE, generationActive)
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (t: Throwable) {
                Log.e(TAG, "Failed to start foreground keep-alive service (remote=$effectiveRemoteMode generation=$generationActive)", t)
                LukerDebugTrail.append(
                    "native",
                    "keepalive service-start-error remote=$effectiveRemoteMode generation=$generationActive err=${t.javaClass.simpleName}:${t.message ?: ""}",
                )
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, LukerRuntimeForegroundService::class.java))
        }
    }
}

package com.luker.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import kotlin.system.exitProcess

class LukerRuntimeForegroundService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (ACTION_EXIT_APP == action) {
            LukerEndpointStatusNotification.clear(applicationContext)
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            exitProcess(0)
        }

        val remoteMode = BuildConfig.IS_LITE || (intent?.getBooleanExtra(EXTRA_REMOTE_MODE, false) == true)
        LukerEndpointStatusNotification.clear(applicationContext)
        ensureChannel(remoteMode)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                buildNotification(remoteMode),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(NOTIFICATION_ID, buildNotification(remoteMode))
        }
        return if (remoteMode) START_NOT_STICKY else START_STICKY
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
        private const val CHANNEL_ID = "luker_runtime"
        private const val REMOTE_CHANNEL_ID = "luker_remote_keep_alive"
        private const val NOTIFICATION_ID = 1001
        private const val ACTION_EXIT_APP = "com.luker.app.action.EXIT_APP"
        private const val EXTRA_REMOTE_MODE = "com.luker.app.extra.REMOTE_MODE"

        @JvmOverloads
        fun start(context: Context, remoteMode: Boolean = false) {
            val effectiveRemoteMode = remoteMode || BuildConfig.IS_LITE
            val intent = Intent(context, LukerRuntimeForegroundService::class.java).apply {
                putExtra(EXTRA_REMOTE_MODE, effectiveRemoteMode)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, LukerRuntimeForegroundService::class.java))
        }
    }
}

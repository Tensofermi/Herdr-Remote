package com.example.claudedeck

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

/** Keeps the process eligible to run while an interactive SSH session is open.
 * Rust owns the socket. This service never reconnects or handles credentials. */
class SshKeepAliveService : Service() {
  companion object {
    // Preserve users' existing channel preferences across upgrades.
    private const val CHANNEL = "claudedeck.link"
    private const val ID = 2

    fun prepareNotifications(ctx: Context) {
      if (Build.VERSION.SDK_INT < 26) return
      val manager = ctx.getSystemService(NotificationManager::class.java) ?: return
      manager.deleteNotificationChannel("claudedeck.turns")
      manager.createNotificationChannel(NotificationChannel(CHANNEL, "后台连接", NotificationManager.IMPORTANCE_LOW).apply {
        description = "在后台保持 SSH 终端连接"
        setShowBadge(false)
      })
    }

    fun start(ctx: Context) {
      val intent = Intent(ctx, SshKeepAliveService::class.java)
      try {
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(intent) else ctx.startService(intent)
      } catch (_: IllegalStateException) {
        // Android can defer a start after the activity leaves the foreground.
      } catch (_: SecurityException) {
        // A restricted device can still use the terminal in the foreground.
      }
    }

    fun stop(ctx: Context) {
      ctx.stopService(Intent(ctx, SshKeepAliveService::class.java))
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val open = Intent(this, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    val notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_stat_claudedeck)
      .setContentTitle("${getString(R.string.app_name)} 在后台保持连接")
      .setContentText("点按返回应用")
      .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setOngoing(true)
      .setShowWhen(false)
      .setOnlyAlertOnce(true)
      .build()
    try {
      if (Build.VERSION.SDK_INT >= 34) startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
      else startForeground(ID, notification)
    } catch (_: RuntimeException) {
      stopSelf(startId)
    }
    return START_NOT_STICKY
  }
}

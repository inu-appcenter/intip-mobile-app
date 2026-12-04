package expo.modules.androidliveupdate

import android.app.Notification
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import java.util.concurrent.Executors

/**
 * Foreground Service for Android 16 / One UI 8 Live Update (Now Bar).
 * Supports multiple concurrent ongoing sessions (Timetable, Library Watch, Library Seat).
 */
class LiveUpdateService : Service() {

  companion object {
    const val ACTION_START = "expo.modules.androidliveupdate.ACTION_START"
    const val ACTION_STOP = "expo.modules.androidliveupdate.ACTION_STOP"
    const val ACTION_STOP_ID = "expo.modules.androidliveupdate.ACTION_STOP_ID"
    @Volatile
    var isRunning = false
      private set
    @Volatile
    var foregroundNotificationId = -1
      private set
  }

  private var isReceiverRegistered = false
  private val tickExecutor = Executors.newSingleThreadExecutor()

  private val tickReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      val appCtx = context?.applicationContext ?: return
      when (intent?.action) {
        Intent.ACTION_TIME_TICK -> {
          Log.d(TAG, "[LiveUpdateService] Broadcast received (ACTION_TIME_TICK), refreshing LiveUpdates")
          tickExecutor.execute {
            LiveUpdateManager.onTick(appCtx, targetId = null, allowNetworkPoll = true)
          }
        }
        Intent.ACTION_SCREEN_ON,
        Intent.ACTION_USER_PRESENT -> {
          Log.d(TAG, "[LiveUpdateService] Broadcast received (${intent.action}), refreshing UI")
          tickExecutor.execute {
            LiveUpdateManager.onTick(appCtx, targetId = null, allowNetworkPoll = false)
          }
        }
      }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    registerTickReceiver()
    isRunning = true
    Log.i(TAG, "[LiveUpdateService] Service created")
  }

  private fun startForegroundCompat(id: Int, notification: Notification) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
      } else {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
      }
      startForeground(id, notification, fgsType)
    } else {
      startForeground(id, notification)
    }
    foregroundNotificationId = id
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val action = intent?.action ?: ACTION_START
    Log.d(TAG, "[LiveUpdateService] onStartCommand action=$action")

    if (action == ACTION_STOP) {
      stopForegroundInternal()
      foregroundNotificationId = -1
      stopSelf()
      return START_NOT_STICKY
    }

    val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    if (action == ACTION_STOP_ID) {
      val stoppedId = intent?.getIntExtra("id", -1) ?: -1
      val remaining = LiveUpdateManager.loadAllSessions(this)
      if (remaining.isEmpty()) {
        stopForegroundInternal()
        if (stoppedId > 0) notificationManager.cancel(stoppedId)
        foregroundNotificationId = -1
        stopSelf()
        return START_NOT_STICKY
      }

      if (stoppedId == foregroundNotificationId) {
        val next = remaining.first()
        try {
          val notif = LiveUpdateManager.createNotificationFromSession(this, next)
          startForegroundCompat(next.id, notif)
        } catch (e: Exception) {
          Log.e(TAG, "[LiveUpdateService] Failed to promote next foreground session id=${next.id}", e)
        }
      }
      if (stoppedId > 0) {
        notificationManager.cancel(stoppedId)
      }
      return START_STICKY
    }

    val sessions = LiveUpdateManager.loadAllSessions(this)
    if (sessions.isEmpty()) {
      Log.w(TAG, "[LiveUpdateService] No active ongoing sessions found, stopping service")
      stopForegroundInternal()
      foregroundNotificationId = -1
      stopSelf()
      return START_NOT_STICKY
    }

    val primary = sessions.firstOrNull { it.id == foregroundNotificationId } ?: sessions.first()
    try {
      val primaryNotif = LiveUpdateManager.createNotificationFromSession(this, primary)
      startForegroundCompat(primary.id, primaryNotif)
      for (s in sessions) {
        if (s.id != primary.id) {
          val notif = LiveUpdateManager.createNotificationFromSession(this, s)
          notificationManager.notify(s.id, notif)
        }
      }
      Log.i(TAG, "[LiveUpdateService] Active foreground id=${primary.id}, totalSessions=${sessions.size}")
    } catch (e: Exception) {
      Log.e(TAG, "[LiveUpdateService] Failed to start foreground service", e)
    }

    return START_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    super.onTaskRemoved(rootIntent)
    val sessions = LiveUpdateManager.loadAllSessions(applicationContext)
    for (session in sessions) {
      LiveUpdateManager.scheduleNextAlarm(applicationContext, session)
    }
    Log.i(TAG, "[LiveUpdateService] onTaskRemoved: rescheduled ${sessions.size} active sessions")
  }

  private fun stopForegroundInternal() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    } catch (e: Exception) {
      Log.w(TAG, "[LiveUpdateService] Error in stopForeground", e)
    }
  }

  private fun registerTickReceiver() {
    if (isReceiverRegistered) return
    try {
      val filter = IntentFilter().apply {
        addAction(Intent.ACTION_TIME_TICK)
        addAction(Intent.ACTION_SCREEN_ON)
        addAction(Intent.ACTION_USER_PRESENT)
      }
      registerReceiver(tickReceiver, filter)
      isReceiverRegistered = true
      Log.d(TAG, "[LiveUpdateService] Tick receiver registered")
    } catch (e: Exception) {
      Log.w(TAG, "[LiveUpdateService] Failed to register tick receiver", e)
    }
  }

  private fun unregisterTickReceiver() {
    if (!isReceiverRegistered) return
    try {
      unregisterReceiver(tickReceiver)
      isReceiverRegistered = false
      Log.d(TAG, "[LiveUpdateService] Tick receiver unregistered")
    } catch (e: Exception) {
      Log.w(TAG, "[LiveUpdateService] Failed to unregister tick receiver", e)
    }
  }

  override fun onDestroy() {
    unregisterTickReceiver()
    tickExecutor.shutdownNow()
    isRunning = false
    foregroundNotificationId = -1
    Log.i(TAG, "[LiveUpdateService] Service destroyed")
    super.onDestroy()
  }
}

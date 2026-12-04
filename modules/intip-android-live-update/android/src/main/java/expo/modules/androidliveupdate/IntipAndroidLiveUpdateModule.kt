package expo.modules.androidliveupdate

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.provider.Settings
import android.util.Log
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.Executors

class IntipAndroidLiveUpdateModule : Module() {
  private val context: Context
    get() = appContext.reactContext?.applicationContext ?: appContext.reactContext ?: throw IllegalStateException("React context is unavailable")

  private val notificationManager: NotificationManager
    get() = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

  private var isReceiverRegistered = false
  private val refreshExecutor = Executors.newSingleThreadExecutor()

  private val screenReceiver = object : BroadcastReceiver() {
    override fun onReceive(ctx: Context?, intent: Intent?) {
      val appCtx = ctx?.applicationContext ?: return
      when (intent?.action) {
        Intent.ACTION_SCREEN_ON,
        Intent.ACTION_USER_PRESENT,
        Intent.ACTION_TIME_TICK -> {
          Log.d(TAG, "Screen or time tick event received (${intent.action}), refreshing LiveUpdate UI")
          refreshExecutor.execute {
            LiveUpdateManager.onTick(appCtx, targetId = null, allowNetworkPoll = false)
          }
        }
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("IntipAndroidLiveUpdate")

    OnDestroy {
      unregisterScreenReceiverIfNeeded()
      refreshExecutor.shutdownNow()
    }

    Function("isSupported") {
      LiveUpdateManager.isLiveUpdateSupported()
    }

    Function("isNativeServiceAvailable") {
      LiveUpdateManager.isNativeServiceAvailable()
    }

    Function("canPostPromoted") {
      LiveUpdateManager.canPostPromotedNotifications(notificationManager)
    }

    Function("getActiveSessionIds") {
      LiveUpdateManager.loadAllSessions(context).map { it.id }
    }

    Function("consumeCompletedWatchEvents") {
      LiveUpdateManager.consumeCompletedWatchEvents(context)
    }

    Function("startOrUpdateLiveUpdate") { options: Map<String, Any?> ->
      try {
        val id = (options["id"] as? Number)?.toInt() ?: 1001
        val channelId = options["channelId"] as? String ?: "live_update_nowbar"
        val channelName = options["channelName"] as? String ?: "실시간 알림 (나우 바)"
        val title = options["title"] as? String ?: ""
        val text = options["text"] as? String ?: ""
        val shortCriticalText = (options["shortCriticalText"] as? String)?.take(7)
        val progress = (options["progress"] as? Number)?.toInt()
        val segmentsRaw = options["segments"] as? List<Map<String, Any?>>
        val targetTimestamp = (options["targetTimestamp"] as? Number)?.toLong()
        val startTimestamp = (options["startTimestamp"] as? Number)?.toLong()
        val endTimestamp = (options["endTimestamp"] as? Number)?.toLong() ?: targetTimestamp
        val durationMinutes = (options["durationMinutes"] as? Number)?.toInt() ?: 75
        val leadTimeMinutes = (options["leadTimeMinutes"] as? Number)?.toInt() ?: 15
        val phase = (options["phase"] as? String) ?: (if (title.contains("[다음 수업]")) "UPCOMING" else "ONGOING")
        val courseTitle = options["courseTitle"] as? String
        val timeRange = options["timeRange"] as? String
        val locationAndProf = options["locationAndProf"] as? String
        val details = options["details"] as? String
        val showChronometer = options["showChronometer"] as? Boolean ?: false
        val showWhen = options["showWhen"] as? Boolean ?: false
        val ongoing = options["ongoing"] as? Boolean ?: true
        val ongoingEnabled = options["ongoingEnabled"] as? Boolean ?: false
        val silent = options["silent"] as? Boolean ?: false

        val sessionType = options["sessionType"] as? String ?: "TIMETABLE"
        val jobId = options["jobId"] as? String
        val watchType = options["watchType"] as? String
        val roomId = (options["roomId"] as? Number)?.toInt()
        val roomName = options["roomName"] as? String
        val seatId = (options["seatId"] as? Number)?.toInt()
        val seatNo = options["seatNo"] as? String
        val hopeDate = options["hopeDate"] as? String
        val targetHour = (options["targetHour"] as? Number)?.toInt()
        val targetName = options["targetName"] as? String
        val authToken = options["authToken"] as? String
        val pollCount = (options["pollCount"] as? Number)?.toInt() ?: 0
        val deepLinkPath = options["deepLinkPath"] as? String
        val accentColor = options["accentColor"] as? String

        val existing = LiveUpdateManager.loadSession(context, id)

        val session = LiveUpdateSession(
          id = id,
          channelId = channelId,
          channelName = channelName,
          title = title,
          courseTitle = courseTitle,
          details = details,
          timeRange = timeRange,
          locationAndProf = locationAndProf,
          phase = phase,
          startTimestamp = startTimestamp,
          endTimestamp = endTimestamp,
          targetTimestamp = targetTimestamp,
          leadTimeMinutes = leadTimeMinutes,
          durationMinutes = durationMinutes,
          segmentsRaw = segmentsRaw,
          ongoing = ongoing,
          ongoingEnabled = ongoingEnabled,
          silent = silent,
          sessionType = sessionType,
          jobId = jobId,
          watchType = watchType,
          roomId = roomId,
          roomName = roomName,
          seatId = seatId,
          seatNo = seatNo,
          hopeDate = hopeDate,
          targetHour = targetHour,
          targetName = targetName,
          authToken = authToken ?: existing?.authToken,
          pollCount = maxOf(pollCount, existing?.pollCount ?: 0),
          lastPollTimestamp = existing?.lastPollTimestamp ?: if (sessionType == "LIBRARY_WATCH") System.currentTimeMillis() else 0L,
          deepLinkPath = deepLinkPath,
          accentColor = accentColor
        )

        val promotable = if (sessionType == "TIMETABLE" || sessionType == "GENERIC") {
          LiveUpdateManager.buildAndPostNotification(
            context = context,
            id = id,
            channelId = channelId,
            channelName = channelName,
            title = title,
            text = text,
            shortCriticalText = shortCriticalText,
            progress = progress,
            segmentsRaw = segmentsRaw,
            targetTimestamp = targetTimestamp,
            showChronometer = showChronometer,
            showWhen = showWhen,
            ongoing = ongoing,
            silent = silent,
            deepLinkPath = deepLinkPath ?: if (sessionType == "TIMETABLE") "/timetable" else null
          )
        } else {
          LiveUpdateManager.postSessionNotification(context, session, silent = silent)
        }

        if (ongoing) {
          LiveUpdateManager.saveSession(context, session)
          LiveUpdateManager.scheduleNextAlarm(context, session)
          LiveUpdateManager.startLiveUpdateService(context, session)
          registerScreenReceiverIfNeeded()
        } else {
          LiveUpdateManager.stopLiveUpdate(context, id)
          if (LiveUpdateManager.loadAllSessions(context).isEmpty()) {
            unregisterScreenReceiverIfNeeded()
          }
        }

        mapOf(
          "success" to true,
          "promotable" to promotable,
          "isSupported" to LiveUpdateManager.isLiveUpdateSupported()
        )
      } catch (e: Exception) {
        Log.e(TAG, "Failed to post LiveUpdate notification", e)
        mapOf(
          "success" to false,
          "error" to (e.message ?: "Unknown error")
        )
      }
    }

    Function("stopLiveUpdate") { id: Int ->
      val stopped = LiveUpdateManager.stopLiveUpdate(context, id)
      if (LiveUpdateManager.loadAllSessions(context).isEmpty()) {
        unregisterScreenReceiverIfNeeded()
      }
      stopped
    }

    Function("resetDismissed") {
      LiveUpdateManager.resetDismissed(context)
      true
    }

    Function("markDismissed") { sessionKey: String ->
      LiveUpdateManager.markDismissed(context, sessionKey)
      true
    }

    Function("openPromotionSettings") {
      try {
        val intent = if (Build.VERSION.SDK_INT >= 36) {
          Intent("android.settings.APP_NOTIFICATION_PROMOTION_SETTINGS").apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
          }
        } else {
          Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
          }
        }
        context.startActivity(intent)
        true
      } catch (e: Exception) {
        try {
          val fallbackIntent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
          }
          context.startActivity(fallbackIntent)
          true
        } catch (_: Exception) {
          false
        }
      }
    }
  }

  @Synchronized
  private fun registerScreenReceiverIfNeeded() {
    if (isReceiverRegistered) return
    try {
      val filter = IntentFilter().apply {
        addAction(Intent.ACTION_SCREEN_ON)
        addAction(Intent.ACTION_USER_PRESENT)
        addAction(Intent.ACTION_TIME_TICK)
      }
      context.registerReceiver(screenReceiver, filter)
      isReceiverRegistered = true
      Log.d(TAG, "Screen & time tick receiver registered on applicationContext")
    } catch (e: Exception) {
      Log.w(TAG, "Failed to register screen receiver", e)
    }
  }

  @Synchronized
  private fun unregisterScreenReceiverIfNeeded() {
    if (!isReceiverRegistered) return
    try {
      context.unregisterReceiver(screenReceiver)
      isReceiverRegistered = false
      Log.d(TAG, "Screen receiver unregistered")
    } catch (e: Exception) {
      Log.w(TAG, "Failed to unregister screen receiver", e)
    }
  }
}

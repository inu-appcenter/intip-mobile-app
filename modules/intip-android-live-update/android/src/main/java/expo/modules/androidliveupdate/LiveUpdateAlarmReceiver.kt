package expo.modules.androidliveupdate

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import android.util.Log
import java.util.concurrent.Executors

class LiveUpdateAlarmReceiver : BroadcastReceiver() {
  companion object {
    private val executor = Executors.newSingleThreadExecutor()
  }

  override fun onReceive(context: Context, intent: Intent?) {
    val action = intent?.action
    val id = intent?.getIntExtra("id", -1) ?: -1
    Log.d(TAG, "LiveUpdateAlarmReceiver onReceive triggered: action=$action, id=$id")
    val pendingResult = goAsync()
    val appContext = context.applicationContext

    val powerManager = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val wakeLock = powerManager?.newWakeLock(
      PowerManager.PARTIAL_WAKE_LOCK,
      "intip:LiveUpdateAlarmWakeLock"
    )?.apply {
      acquire(10_000L)
    }

    executor.execute {
      try {
        when (action) {
          ACTION_DISMISS -> {
            LiveUpdateManager.onDismissedByUser(appContext, if (id > 0) id else null)
          }
          ACTION_CANCEL_SESSION -> {
            if (id > 0) {
              LiveUpdateManager.onCancelAction(appContext, id)
            }
          }
          else -> {
            LiveUpdateManager.onTick(appContext, targetId = if (id > 0) id else null, allowNetworkPoll = true)
          }
        }
      } catch (e: Exception) {
        Log.e(TAG, "Error during LiveUpdateAlarmReceiver processing", e)
      } finally {
        try {
          if (wakeLock != null && wakeLock.isHeld) {
            wakeLock.release()
          }
        } catch (_: Exception) {}
        pendingResult.finish()
      }
    }
  }
}

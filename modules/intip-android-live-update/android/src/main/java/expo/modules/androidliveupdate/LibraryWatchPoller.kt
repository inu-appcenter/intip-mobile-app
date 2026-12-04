package expo.modules.androidliveupdate

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

enum class PollOutcome {
  AVAILABLE,
  OCCUPIED,
  ERROR
}

object LibraryWatchPoller {
  private const val BASE_URL = "https://lib.inu.ac.kr/pyxis-api/1"
  private const val LOCAL_WATCH_CHANNEL_ID = "local_watch_channel"
  private const val USER_AGENT =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 INTIP-Mobile"

  fun parseSpecificSeatAvailable(jsonBody: String, seatId: Int?, seatNo: String?): Boolean {
    return try {
      val trimmed = jsonBody.trim()
      val list: JSONArray? = when {
        trimmed.startsWith("[") -> JSONArray(trimmed)
        trimmed.startsWith("{") -> {
          val root = JSONObject(trimmed)
          when {
            root.optJSONArray("list") != null -> root.optJSONArray("list")
            root.optJSONObject("data")?.optJSONArray("list") != null ->
              root.optJSONObject("data")?.optJSONArray("list")
            else -> null
          }
        }
        else -> null
      }
      if (list == null) return false

      for (i in 0 until list.length()) {
        val seat = list.optJSONObject(i) ?: continue
        val sId = if (seat.has("id") && !seat.isNull("id")) seat.optInt("id", -1) else -1
        val code = if (seat.isNull("code")) "" else seat.optString("code", "")
        val name = if (seat.isNull("name")) "" else seat.optString("name", "")
        val idStr = if (sId >= 0) sId.toString() else ""
        val sCode = when {
          code.isNotEmpty() -> code
          name.isNotEmpty() -> name
          else -> idStr
        }

        val matches = (seatId != null && sId == seatId) ||
          (!seatNo.isNullOrEmpty() && sCode == seatNo)
        if (matches) {
          val isOccupied = seat.optBoolean("isOccupied", true)
          val isReservable = seat.optBoolean("isReservable", false)
          return !isOccupied || isReservable
        }
      }
      false
    } catch (e: Exception) {
      Log.w(TAG, "Failed to parse specific seat JSON", e)
      false
    }
  }

  fun parseStudyRoomSlotAvailable(jsonBody: String, targetHour: Int): Boolean {
    return try {
      val root = JSONObject(jsonBody)
      val timeLine = root.optJSONObject("data")?.optJSONArray("timeLine") ?: return false
      for (i in 0 until timeLine.length()) {
        val slot = timeLine.optJSONObject(i) ?: continue
        if (slot.optInt("hour", -1) == targetHour) {
          val minutes = slot.optJSONArray("minutes") ?: return false
          for (j in 0 until minutes.length()) {
            val minuteObj = minutes.optJSONObject(j) ?: continue
            if (minuteObj.optBoolean("selectable", false)) {
              return true
            }
          }
          return false
        }
      }
      false
    } catch (e: Exception) {
      Log.w(TAG, "Failed to parse study room JSON", e)
      false
    }
  }

  private fun todayKstDate(): String {
    val sdf = SimpleDateFormat("yyyy-MM-dd", Locale.US)
    sdf.timeZone = TimeZone.getTimeZone("Asia/Seoul")
    return sdf.format(Date())
  }

  private fun fetchJson(urlString: String, authToken: String?): String? {
    var conn: HttpURLConnection? = null
    return try {
      val url = URL(urlString)
      conn = (url.openConnection() as HttpURLConnection).apply {
        requestMethod = "GET"
        connectTimeout = 4000
        readTimeout = 4000
        setRequestProperty("Accept", "application/json, text/plain, */*")
        setRequestProperty("Content-Type", "application/json;charset=UTF-8")
        setRequestProperty("User-Agent", USER_AGENT)
        if (!authToken.isNullOrBlank()) {
          setRequestProperty("Pyxis-Auth-Token", authToken)
        }
      }
      val code = conn.responseCode
      if (code in 200..299) {
        BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }
      } else {
        Log.w(TAG, "Library API returned HTTP $code for $urlString")
        null
      }
    } catch (e: Exception) {
      Log.w(TAG, "Library API request failed for $urlString", e)
      null
    } finally {
      conn?.disconnect()
    }
  }

  private fun postHeadsUpAvailableNotification(context: Context, session: LiveUpdateSession) {
    val notificationManager =
      context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val existing = notificationManager.getNotificationChannel(LOCAL_WATCH_CHANNEL_ID)
      if (existing == null) {
        val channel = NotificationChannel(
          LOCAL_WATCH_CHANNEL_ID,
          "스마트 감시 & 리마인더",
          NotificationManager.IMPORTANCE_HIGH
        ).apply {
          enableVibration(true)
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        notificationManager.createNotificationChannel(channel)
      }
    }

    val isStudy = session.watchType == "STUDY_ROOM_SNIPER"
    val targetLabel = session.targetName ?: session.title
    val title = if (isStudy) {
      "스터디룸 빈자리(취소표) 발생!"
    } else {
      "열람실 좌석 빈자리 발생!"
    }
    val body = if (isStudy) {
      "희망하신 $targetLabel 취소표가 생겼습니다. 지금 바로 예약하세요."
    } else {
      "기다리시던 [$targetLabel] 좌석이 비었습니다. 지금 바로 배정하세요."
    }

    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, LOCAL_WATCH_CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(context)
    }

    val iconRes =
      if (context.applicationInfo.icon != 0) context.applicationInfo.icon
      else android.R.drawable.sym_def_app_icon

    builder
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(Notification.BigTextStyle().bigText(body))
      .setSmallIcon(iconRes)
      .setAutoCancel(true)

    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      @Suppress("DEPRECATION")
      builder.setPriority(Notification.PRIORITY_HIGH)
      @Suppress("DEPRECATION")
      builder.setDefaults(Notification.DEFAULT_ALL)
    }

    val targetRoomId = session.roomId?.toString() ?: ""
    val targetPath = if (isStudy) {
      val datePart = session.hopeDate?.takeIf { it.isNotBlank() }?.let { "&date=$it" } ?: ""
      val hourPart = session.targetHour?.let { "&hour=$it" } ?: ""
      "/services/library?tab=study&roomId=$targetRoomId$datePart$hourPart"
    } else {
      val seatPart = session.seatId?.let { "&seatId=$it" } ?: ""
      "/services/library?tab=seats&roomId=$targetRoomId$seatPart"
    }
    LiveUpdateManager.buildContentIntent(context, session.id + 20000, targetPath)?.let { pendingIntent ->
      builder.setContentIntent(pendingIntent)
    }

    notificationManager.notify(session.id + 20000, builder.build())
  }

  fun pollOnce(context: Context, session: LiveUpdateSession): PollOutcome {
    val roomId = session.roomId ?: return PollOutcome.ERROR
    val isStudy = session.watchType == "STUDY_ROOM_SNIPER"
    val url = if (isStudy) {
      val hopeDate = session.hopeDate?.takeIf { it.isNotBlank() } ?: todayKstDate()
      "$BASE_URL/api/rooms/$roomId?hopeDate=$hopeDate"
    } else {
      "$BASE_URL/api/rooms/$roomId/seats?smufMethodCode=PC"
    }

    val body = fetchJson(url, session.authToken)
    val now = System.currentTimeMillis()
    val isAvailable = if (body != null) {
      if (isStudy) {
        val hour = session.targetHour ?: -1
        if (hour >= 0) parseStudyRoomSlotAvailable(body, hour) else false
      } else {
        parseSpecificSeatAvailable(body, session.seatId, session.seatNo)
      }
    } else {
      false
    }

    if (isAvailable) {
      Log.i(TAG, "Library watch hit! id=${session.id}, jobId=${session.jobId}")
      postHeadsUpAvailableNotification(context, session)
      session.jobId?.let { LiveUpdateManager.recordCompletedWatchEvent(context, it, "NOTIFIED") }
      LiveUpdateManager.stopLiveUpdate(context, session.id)
      return PollOutcome.AVAILABLE
    }

    val updated = session.copy(
      pollCount = session.pollCount + 1,
      lastPollTimestamp = now
    )
    LiveUpdateManager.saveSession(context, updated)
    LiveUpdateManager.postSessionNotification(context, updated, silent = true)
    LiveUpdateManager.scheduleNextAlarm(context, updated)
    return if (body != null) PollOutcome.OCCUPIED else PollOutcome.ERROR
  }
}

package expo.modules.androidliveupdate

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private object LiveUpdateTokenCipher {
  private const val ANDROID_KEYSTORE = "AndroidKeyStore"
  private const val KEY_ALIAS = "intip_live_update_auth_token_key_v1"
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val PREFIX = "enc:v1:"
  private const val GCM_TAG_BITS = 128

  private fun getOrCreateKey(): SecretKey? {
    return try {
      val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
      val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
      if (existing != null) return existing
      val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
      val spec = KeyGenParameterSpec.Builder(
        KEY_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
      keyGen.init(spec)
      keyGen.generateKey()
    } catch (e: Exception) {
      Log.w(TAG, "Failed to initialize Keystore key for LiveUpdate token", e)
      null
    }
  }

  fun encrypt(plain: String): String {
    if (plain.startsWith(PREFIX)) return plain
    val key = getOrCreateKey() ?: return plain
    return try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, key)
      val ivB64 = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
      val ctB64 = Base64.encodeToString(cipher.doFinal(plain.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
      "$PREFIX$ivB64:$ctB64"
    } catch (e: Exception) {
      Log.w(TAG, "Failed to encrypt LiveUpdate token", e)
      plain
    }
  }

  fun decrypt(stored: String): String? {
    if (!stored.startsWith(PREFIX)) return stored // 기존 평문 토큰 하위 호환
    val key = getOrCreateKey() ?: return null
    return try {
      val parts = stored.removePrefix(PREFIX).split(":", limit = 2)
      if (parts.size != 2) return null
      val iv = Base64.decode(parts[0], Base64.NO_WRAP)
      val ct = Base64.decode(parts[1], Base64.NO_WRAP)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
      String(cipher.doFinal(ct), Charsets.UTF_8)
    } catch (e: Exception) {
      Log.w(TAG, "Failed to decrypt LiveUpdate token", e)
      null
    }
  }
}

const val TAG = "IntipLiveUpdate"
const val ACTION_TICK = "expo.modules.androidliveupdate.ACTION_TICK"
const val ACTION_DISMISS = "expo.modules.androidliveupdate.ACTION_DISMISS"
const val ACTION_CANCEL_SESSION = "expo.modules.androidliveupdate.ACTION_CANCEL_SESSION"
private const val PREFS_NAME = "intip_live_update_prefs"
private const val KEY_SESSIONS_JSON = "sessions_json"
private const val KEY_COMPLETED_WATCH_EVENTS = "completed_watch_events"
private const val KEY_DISMISSED_SESSION = "dismissedSessionKey"

data class LiveUpdateSession(
  val id: Int,
  val channelId: String,
  val channelName: String,
  val title: String,
  val courseTitle: String?,
  val details: String?,
  val timeRange: String?,
  val locationAndProf: String?,
  val phase: String, // "UPCOMING" or "ONGOING"
  val startTimestamp: Long?,
  val endTimestamp: Long?,
  val targetTimestamp: Long?,
  val leadTimeMinutes: Int,
  val durationMinutes: Int,
  val segmentsRaw: List<Map<String, Any?>>?,
  val ongoing: Boolean,
  val ongoingEnabled: Boolean = false,
  val silent: Boolean = false,
  val sessionType: String = "TIMETABLE", // "TIMETABLE" | "LIBRARY_WATCH" | "LIBRARY_SEAT_SESSION" | "GENERIC"
  val jobId: String? = null,
  val watchType: String? = null, // "SPECIFIC_SEAT_SNIPER" | "STUDY_ROOM_SNIPER"
  val roomId: Int? = null,
  val roomName: String? = null,
  val seatId: Int? = null,
  val seatNo: String? = null,
  val hopeDate: String? = null,
  val targetHour: Int? = null,
  val targetName: String? = null,
  val authToken: String? = null,
  val pollCount: Int = 0,
  val lastPollTimestamp: Long = 0L,
  val deepLinkPath: String? = null,
  val accentColor: String? = null
) {
  fun toJson(): JSONObject {
    val obj = JSONObject()
    obj.put("id", id)
    obj.put("channelId", channelId)
    obj.put("channelName", channelName)
    obj.put("title", title)
    if (courseTitle != null) obj.put("courseTitle", courseTitle)
    if (details != null) obj.put("details", details)
    if (timeRange != null) obj.put("timeRange", timeRange)
    if (locationAndProf != null) obj.put("locationAndProf", locationAndProf)
    obj.put("phase", phase)
    if (startTimestamp != null) obj.put("startTimestamp", startTimestamp)
    if (endTimestamp != null) obj.put("endTimestamp", endTimestamp)
    if (targetTimestamp != null) obj.put("targetTimestamp", targetTimestamp)
    obj.put("leadTimeMinutes", leadTimeMinutes)
    obj.put("durationMinutes", durationMinutes)
    if (!segmentsRaw.isNullOrEmpty()) {
      val arr = JSONArray()
      for (seg in segmentsRaw) {
        val segObj = JSONObject()
        seg["length"]?.let { segObj.put("length", it) }
        seg["color"]?.let { segObj.put("color", it) }
        arr.put(segObj)
      }
      obj.put("segmentsRaw", arr)
    }
    obj.put("ongoing", ongoing)
    obj.put("ongoingEnabled", ongoingEnabled)
    obj.put("silent", silent)
    obj.put("sessionType", sessionType)
    if (jobId != null) obj.put("jobId", jobId)
    if (watchType != null) obj.put("watchType", watchType)
    if (roomId != null) obj.put("roomId", roomId)
    if (roomName != null) obj.put("roomName", roomName)
    if (seatId != null) obj.put("seatId", seatId)
    if (seatNo != null) obj.put("seatNo", seatNo)
    if (hopeDate != null) obj.put("hopeDate", hopeDate)
    if (targetHour != null) obj.put("targetHour", targetHour)
    if (targetName != null) obj.put("targetName", targetName)
    if (authToken != null) obj.put("authToken", LiveUpdateTokenCipher.encrypt(authToken))
    obj.put("pollCount", pollCount)
    obj.put("lastPollTimestamp", lastPollTimestamp)
    if (deepLinkPath != null) obj.put("deepLinkPath", deepLinkPath)
    if (accentColor != null) obj.put("accentColor", accentColor)
    return obj
  }

  companion object {
    fun fromJson(obj: JSONObject): LiveUpdateSession {
      val phase = obj.optString("phase", "ONGOING")
      val segArr = obj.optJSONArray("segmentsRaw")
      val segments: List<Map<String, Any?>>? = if (segArr != null && segArr.length() > 0) {
        (0 until segArr.length()).mapNotNull { idx ->
          val segObj = segArr.optJSONObject(idx) ?: return@mapNotNull null
          val map = mutableMapOf<String, Any?>()
          if (segObj.has("length")) map["length"] = segObj.optInt("length", 100)
          if (segObj.has("color") && !segObj.isNull("color")) map["color"] = segObj.optString("color")
          map
        }
      } else {
        null
      }

      val accentColor = if (obj.has("accentColor") && !obj.isNull("accentColor")) obj.optString("accentColor") else null
      val defaultColor = accentColor ?: if (phase.equals("UPCOMING", ignoreCase = true)) "#5B8DEF" else "#043799"
      val resolvedSegments = segments ?: listOf(mapOf("length" to 100, "color" to defaultColor))

      return LiveUpdateSession(
        id = obj.getInt("id"),
        channelId = obj.optString("channelId", "live_update_nowbar"),
        channelName = obj.optString("channelName", "실시간 알림 (나우 바)"),
        title = obj.optString("title", ""),
        courseTitle = if (obj.has("courseTitle") && !obj.isNull("courseTitle")) obj.optString("courseTitle") else null,
        details = if (obj.has("details") && !obj.isNull("details")) obj.optString("details") else null,
        timeRange = if (obj.has("timeRange") && !obj.isNull("timeRange")) obj.optString("timeRange") else null,
        locationAndProf = if (obj.has("locationAndProf") && !obj.isNull("locationAndProf")) obj.optString("locationAndProf") else null,
        phase = phase,
        startTimestamp = if (obj.has("startTimestamp") && !obj.isNull("startTimestamp")) obj.optLong("startTimestamp").takeIf { it > 0L } else null,
        endTimestamp = if (obj.has("endTimestamp") && !obj.isNull("endTimestamp")) obj.optLong("endTimestamp").takeIf { it > 0L } else null,
        targetTimestamp = if (obj.has("targetTimestamp") && !obj.isNull("targetTimestamp")) obj.optLong("targetTimestamp").takeIf { it > 0L } else null,
        leadTimeMinutes = obj.optInt("leadTimeMinutes", 15),
        durationMinutes = obj.optInt("durationMinutes", 75),
        segmentsRaw = resolvedSegments,
        ongoing = obj.optBoolean("ongoing", false),
        ongoingEnabled = obj.optBoolean("ongoingEnabled", false),
        silent = obj.optBoolean("silent", false),
        sessionType = obj.optString("sessionType", "TIMETABLE"),
        jobId = if (obj.has("jobId") && !obj.isNull("jobId")) obj.optString("jobId") else null,
        watchType = if (obj.has("watchType") && !obj.isNull("watchType")) obj.optString("watchType") else null,
        roomId = if (obj.has("roomId") && !obj.isNull("roomId")) obj.optInt("roomId") else null,
        roomName = if (obj.has("roomName") && !obj.isNull("roomName")) obj.optString("roomName") else null,
        seatId = if (obj.has("seatId") && !obj.isNull("seatId")) obj.optInt("seatId") else null,
        seatNo = if (obj.has("seatNo") && !obj.isNull("seatNo")) obj.optString("seatNo") else null,
        hopeDate = if (obj.has("hopeDate") && !obj.isNull("hopeDate")) obj.optString("hopeDate") else null,
        targetHour = if (obj.has("targetHour") && !obj.isNull("targetHour")) obj.optInt("targetHour") else null,
        targetName = if (obj.has("targetName") && !obj.isNull("targetName")) obj.optString("targetName") else null,
        authToken = if (obj.has("authToken") && !obj.isNull("authToken")) LiveUpdateTokenCipher.decrypt(obj.optString("authToken")) else null,
        pollCount = obj.optInt("pollCount", 0),
        lastPollTimestamp = obj.optLong("lastPollTimestamp", 0L),
        deepLinkPath = if (obj.has("deepLinkPath") && !obj.isNull("deepLinkPath")) obj.optString("deepLinkPath") else null,
        accentColor = accentColor
      )
    }
  }
}

object LiveUpdateManager {

  private fun readSessionMap(context: Context): JSONObject {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val raw = prefs.getString(KEY_SESSIONS_JSON, null)
    if (raw != null) {
      return try {
        JSONObject(raw)
      } catch (_: Exception) {
        JSONObject()
      }
    }

    // Legacy single-session migration
    val legacyId = prefs.getInt("id", -1)
    if (legacyId != -1 && prefs.getBoolean("ongoing", false)) {
      val phase = prefs.getString("phase", "ONGOING") ?: "ONGOING"
      val segmentsColor = if (phase.equals("UPCOMING", ignoreCase = true)) "#5B8DEF" else "#043799"
      val legacySession = LiveUpdateSession(
        id = legacyId,
        channelId = prefs.getString("channelId", "live_update_nowbar") ?: "live_update_nowbar",
        channelName = prefs.getString("channelName", "실시간 알림 (나우 바)") ?: "실시간 알림 (나우 바)",
        title = prefs.getString("title", "") ?: "",
        courseTitle = prefs.getString("courseTitle", null),
        details = prefs.getString("details", null),
        timeRange = prefs.getString("timeRange", null),
        locationAndProf = prefs.getString("locationAndProf", null),
        phase = phase,
        startTimestamp = prefs.getLong("startTimestamp", 0L).takeIf { it > 0L },
        endTimestamp = prefs.getLong("endTimestamp", 0L).takeIf { it > 0L },
        targetTimestamp = prefs.getLong("targetTimestamp", 0L).takeIf { it > 0L },
        leadTimeMinutes = prefs.getInt("leadTimeMinutes", 15),
        durationMinutes = prefs.getInt("durationMinutes", 75),
        segmentsRaw = listOf(mapOf("length" to 100, "color" to segmentsColor)),
        ongoing = true,
        ongoingEnabled = prefs.getBoolean("ongoingEnabled", false),
        silent = prefs.getBoolean("silent", false)
      )
      val map = JSONObject()
      map.put(legacyId.toString(), legacySession.toJson())
      prefs.edit().putString(KEY_SESSIONS_JSON, map.toString()).apply()
      return map
    }

    return JSONObject()
  }

  @Synchronized
  fun saveSession(context: Context, session: LiveUpdateSession) {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val map = readSessionMap(context)
    map.put(session.id.toString(), session.toJson())
    prefs.edit().putString(KEY_SESSIONS_JSON, map.toString()).apply()
  }

  @Synchronized
  fun removeSession(context: Context, id: Int) {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val map = readSessionMap(context)
    map.remove(id.toString())
    prefs.edit().putString(KEY_SESSIONS_JSON, map.toString()).apply()
  }

  @Synchronized
  fun loadSession(context: Context, id: Int? = null): LiveUpdateSession? {
    val map = readSessionMap(context)
    if (id != null) {
      val obj = map.optJSONObject(id.toString()) ?: return null
      val session = LiveUpdateSession.fromJson(obj)
      return if (session.ongoing) session else null
    }
    val keys = map.keys()
    while (keys.hasNext()) {
      val key = keys.next()
      val obj = map.optJSONObject(key) ?: continue
      val session = LiveUpdateSession.fromJson(obj)
      if (session.ongoing) return session
    }
    return null
  }

  @Synchronized
  fun loadAllSessions(context: Context): List<LiveUpdateSession> {
    val map = readSessionMap(context)
    val result = ArrayList<LiveUpdateSession>()
    val keys = map.keys()
    while (keys.hasNext()) {
      val key = keys.next()
      val obj = map.optJSONObject(key) ?: continue
      try {
        val session = LiveUpdateSession.fromJson(obj)
        if (session.ongoing) {
          result.add(session)
        }
      } catch (e: Exception) {
        Log.w(TAG, "Skipping malformed session $key", e)
      }
    }
    return result
  }

  @Synchronized
  fun recordCompletedWatchEvent(context: Context, jobId: String, status: String) {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val raw = prefs.getString(KEY_COMPLETED_WATCH_EVENTS, null)
    val arr = try {
      if (raw != null) JSONArray(raw) else JSONArray()
    } catch (_: Exception) {
      JSONArray()
    }
    val event = JSONObject().apply {
      put("jobId", jobId)
      put("status", status)
      put("timestamp", System.currentTimeMillis())
    }
    arr.put(event)
    prefs.edit().putString(KEY_COMPLETED_WATCH_EVENTS, arr.toString()).apply()
  }

  @Synchronized
  fun consumeCompletedWatchEvents(context: Context): List<Map<String, Any?>> {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val raw = prefs.getString(KEY_COMPLETED_WATCH_EVENTS, null) ?: return emptyList()
    prefs.edit().remove(KEY_COMPLETED_WATCH_EVENTS).apply()
    return try {
      val arr = JSONArray(raw)
      (0 until arr.length()).mapNotNull { idx ->
        val obj = arr.optJSONObject(idx) ?: return@mapNotNull null
        mapOf(
          "jobId" to obj.optString("jobId"),
          "status" to obj.optString("status"),
          "timestamp" to obj.optLong("timestamp")
        )
      }
    } catch (_: Exception) {
      emptyList()
    }
  }

  @Synchronized
  fun onDismissedByUser(context: Context, id: Int? = null) {
    val session = loadSession(context, id) ?: return
    if (session.sessionType == "LIBRARY_WATCH" || session.sessionType == "LIBRARY_SEAT_SESSION") {
      val now = System.currentTimeMillis()
      val endMs = session.endTimestamp ?: (now + session.durationMinutes * 60_000L)
      if (now >= endMs) {
        if (session.sessionType == "LIBRARY_WATCH") {
          session.jobId?.let { recordCompletedWatchEvent(context, it, "EXPIRED") }
        }
        stopLiveUpdate(context, session.id)
        return
      }
      postSessionNotification(context, session, silent = true)
      startLiveUpdateService(context, session)
      scheduleNextAlarm(context, session)
      Log.i(TAG, "Restored ${session.sessionType} LiveUpdate after user swipe dismiss id=${session.id}")
      return
    }
    val sessionKey = "${session.courseTitle}_${session.startTimestamp}"
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().putString(KEY_DISMISSED_SESSION, sessionKey).apply()
    stopLiveUpdate(context, session.id)
    Log.i(TAG, "User dismissed LiveUpdate notification for session: $sessionKey")
  }

  @Synchronized
  fun onCancelAction(context: Context, id: Int) {
    val session = loadSession(context, id)
    if (session != null && session.sessionType == "LIBRARY_WATCH") {
      session.jobId?.let { recordCompletedWatchEvent(context, it, "CANCELLED") }
    }
    stopLiveUpdate(context, id)
    Log.i(TAG, "User cancelled LiveUpdate via action button id=$id")
  }

  fun isSessionDismissed(context: Context, session: LiveUpdateSession): Boolean {
    if (session.sessionType != "TIMETABLE") return false
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val dismissedSessionKey = prefs.getString(KEY_DISMISSED_SESSION, null) ?: return false
    val currentSessionKey = "${session.courseTitle}_${session.startTimestamp}"
    return currentSessionKey == dismissedSessionKey
  }

  fun resetDismissed(context: Context) {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().remove(KEY_DISMISSED_SESSION).apply()
    Log.i(TAG, "Reset dismissed LiveUpdate session")
  }

  fun markDismissed(context: Context, sessionKey: String) {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().putString(KEY_DISMISSED_SESSION, sessionKey).apply()
    val timetableSession = loadAllSessions(context).firstOrNull { it.sessionType == "TIMETABLE" }
    if (timetableSession != null) {
      stopLiveUpdate(context, timetableSession.id)
    }
    Log.i(TAG, "Marked LiveUpdate session as dismissed: $sessionKey")
  }

  @Synchronized
  fun clearSession(context: Context) {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().clear().apply()
  }

  fun scheduleNextAlarm(context: Context, session: LiveUpdateSession) {
    val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
    val now = System.currentTimeMillis()
    // 다음 분 00.0초 정각 대비 OS 지연을 상쇄하기 위해 1.5초(-1500ms) 일찍 알람을 트리거
    var msToNextMinute = 60_000L - (now % 60_000L)
    if (msToNextMinute <= 1500L) {
      msToNextMinute += 60_000L
    }
    val triggerAtMillis = now + (msToNextMinute - 1500L)

    val intent = Intent(context, LiveUpdateAlarmReceiver::class.java).apply {
      action = ACTION_TICK
      putExtra("id", session.id)
    }
    val pendingIntent = PendingIntent.getBroadcast(
      context,
      session.id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          if (alarmManager.canScheduleExactAlarms()) {
            alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pendingIntent)
          } else {
            alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pendingIntent)
          }
        } else {
          alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pendingIntent)
        }
      } else {
        alarmManager.setExact(AlarmManager.RTC_WAKEUP, triggerAtMillis, pendingIntent)
      }
      Log.d(TAG, "Scheduled next AlarmManager tick for id=${session.id} in ${msToNextMinute / 1000}s")
    } catch (e: Exception) {
      Log.w(TAG, "Failed to schedule AlarmManager tick", e)
    }
  }

  fun cancelAlarm(context: Context, id: Int) {
    try {
      val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      val intent = Intent(context, LiveUpdateAlarmReceiver::class.java).apply {
        action = ACTION_TICK
        putExtra("id", id)
      }
      val pendingIntent = PendingIntent.getBroadcast(
        context,
        id,
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      alarmManager.cancel(pendingIntent)
      pendingIntent.cancel()
      Log.d(TAG, "Cancelled AlarmManager tick for id=$id")
    } catch (e: Exception) {
      Log.w(TAG, "Failed to cancel AlarmManager tick", e)
    }
  }

  fun onTick(context: Context, targetId: Int? = null, allowNetworkPoll: Boolean = true) {
    val sessions = if (targetId != null) {
      listOfNotNull(loadSession(context, targetId))
    } else {
      loadAllSessions(context)
    }
    for (session in sessions) {
      try {
        processSessionTick(context, session, allowNetworkPoll)
      } catch (e: Exception) {
        Log.e(TAG, "Error processing tick for session id=${session.id}", e)
      }
    }
  }

  private fun processSessionTick(
    context: Context,
    session: LiveUpdateSession,
    allowNetworkPoll: Boolean
  ) {
    if (isSessionDismissed(context, session)) {
      Log.d(TAG, "Skipping onTick because session is dismissed by user: ${session.courseTitle}")
      return
    }

    val now = System.currentTimeMillis()

    when (session.sessionType) {
      "LIBRARY_WATCH" -> {
        val endMs = session.endTimestamp ?: (now + session.durationMinutes * 60_000L)
        if (now >= endMs) {
          Log.i(TAG, "Library watch expired (now >= $endMs), stopping id=${session.id}")
          session.jobId?.let { recordCompletedWatchEvent(context, it, "EXPIRED") }
          stopLiveUpdate(context, session.id)
          return
        }
        if (allowNetworkPoll && (now - session.lastPollTimestamp >= 50_000L)) {
          LibraryWatchPoller.pollOnce(context, session)
        } else {
          postSessionNotification(context, session, silent = true)
          scheduleNextAlarm(context, session)
        }
        return
      }

      "LIBRARY_SEAT_SESSION" -> {
        val endMs = session.endTimestamp ?: (now + session.durationMinutes * 60_000L)
        if (now >= endMs) {
          Log.i(TAG, "Library seat session expired (now >= $endMs), stopping id=${session.id}")
          stopLiveUpdate(context, session.id)
          return
        }
        postSessionNotification(context, session, silent = true)
        scheduleNextAlarm(context, session)
        return
      }
    }

    // Default: TIMETABLE
    if (session.phase.equals("ONGOING", ignoreCase = true)) {
      if (!session.ongoingEnabled) {
        Log.i(TAG, "Class is ongoing and ongoingEnabled is false, stopping LiveUpdate")
        stopLiveUpdate(context, session.id)
        return
      }

      val endMs = session.endTimestamp ?: (now + session.durationMinutes * 60_000L)
      if (now >= endMs) {
        Log.i(TAG, "Class ended (now >= $endMs), stopping LiveUpdate")
        stopLiveUpdate(context, session.id)
        return
      }

      postSessionNotification(context, session, silent = true)
      scheduleNextAlarm(context, session)
    } else if (session.phase.equals("UPCOMING", ignoreCase = true)) {
      val startMs = session.startTimestamp ?: return
      if (now >= startMs) {
        if (!session.ongoingEnabled) {
          Log.i(TAG, "Class begins but ongoingEnabled is false, stopping LiveUpdate")
          stopLiveUpdate(context, session.id)
          return
        }
        val courseName = session.courseTitle ?: session.title.removePrefix("[다음 수업] ").trim()
        val endMs = session.endTimestamp ?: (startMs + session.durationMinutes * 60_000L)
        val ongoingSession = session.copy(
          phase = "ONGOING",
          title = "[수업 중] $courseName",
          startTimestamp = startMs,
          endTimestamp = endMs,
          segmentsRaw = listOf(mapOf("length" to 100, "color" to "#043799"))
        )
        saveSession(context, ongoingSession)
        processSessionTick(context, ongoingSession, allowNetworkPoll = false)
        return
      }

      postSessionNotification(context, session, silent = true)
      scheduleNextAlarm(context, session)
    }
  }

  fun startLiveUpdateService(context: Context, session: LiveUpdateSession) {
    try {
      val intent = Intent(context, LiveUpdateService::class.java).apply {
        action = LiveUpdateService.ACTION_START
        putExtra("id", session.id)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
      Log.i(TAG, "Requested LiveUpdateService start for id=${session.id}")
    } catch (e: Exception) {
      Log.w(TAG, "Failed to start LiveUpdateService (background start may be restricted)", e)
    }
  }

  fun stopLiveUpdateService(context: Context, id: Int? = null) {
    try {
      val intent = Intent(context, LiveUpdateService::class.java).apply {
        if (id != null) {
          action = LiveUpdateService.ACTION_STOP_ID
          putExtra("id", id)
        } else {
          action = LiveUpdateService.ACTION_STOP
        }
      }
      context.startService(intent)
      Log.i(TAG, "Requested LiveUpdateService stop (id=$id)")
    } catch (e: Exception) {
      Log.w(TAG, "Failed to stop LiveUpdateService", e)
    }
  }

  private data class RenderedFields(
    val title: String,
    val body: String,
    val shortCriticalText: String,
    val progress: Int,
    val segments: List<Map<String, Any?>>?,
    val cancelActionPendingIntent: PendingIntent? = null,
    val cancelActionLabel: String? = null
  )

  private fun formatKstTime(timestampMs: Long): String {
    val sdf = SimpleDateFormat("HH:mm", Locale.US)
    sdf.timeZone = TimeZone.getTimeZone("Asia/Seoul")
    return sdf.format(Date(timestampMs))
  }

  private fun computeRenderedFields(context: Context, session: LiveUpdateSession): RenderedFields {
    val now = System.currentTimeMillis()

    when (session.sessionType) {
      "LIBRARY_WATCH" -> {
        val endMs = session.endTimestamp ?: (now + session.durationMinutes * 60_000L)
        val startMs = session.startTimestamp ?: (endMs - session.durationMinutes * 60_000L)
        val remainingMs = maxOf(0L, endMs - now)
        val remainingMinutes = kotlin.math.max(0, kotlin.math.ceil((remainingMs - 500L) / 60000.0).toInt())
        val shortText = if (remainingMinutes <= 0) "곧 종료" else "${remainingMinutes}분 남음"
        val totalMs = maxOf(60_000L, endMs - startMs)
        val elapsedMs = maxOf(0L, now - startMs)
        val progress = ((elapsedMs.toDouble() / totalMs) * 100).toInt().coerceIn(0, 100)

        val isStudy = session.watchType == "STUDY_ROOM_SNIPER"
        val targetLabel = session.targetName ?: session.title
        val title = if (isStudy) {
          "[스터디룸] $targetLabel 취소표 감시"
        } else {
          "[열람실] $targetLabel 빈자리 감시"
        }
        val pollDisplay = maxOf(1, session.pollCount)
        val endTimeText = formatKstTime(endMs)
        val lastCheckedMs = if (session.lastPollTimestamp > 0L) session.lastPollTimestamp else now
        val lastCheckedText = formatKstTime(lastCheckedMs)
        val line1 = "$shortText · ${endTimeText}까지"
        val line2 = "${pollDisplay}회 확인 · ${lastCheckedText} 최근 확인"
        val body = "$line1\n$line2"
        val color = session.accentColor ?: "#04B05C"
        val segments = session.segmentsRaw ?: listOf(mapOf("length" to 100, "color" to color))

        val cancelIntent = Intent(context, LiveUpdateAlarmReceiver::class.java).apply {
          action = ACTION_CANCEL_SESSION
          putExtra("id", session.id)
        }
        val cancelPendingIntent = PendingIntent.getBroadcast(
          context,
          session.id + 12000,
          cancelIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return RenderedFields(
          title = title,
          body = body,
          shortCriticalText = shortText.take(7),
          progress = progress,
          segments = segments,
          cancelActionPendingIntent = cancelPendingIntent,
          cancelActionLabel = "감시 중단"
        )
      }

      "LIBRARY_SEAT_SESSION" -> {
        val endMs = session.endTimestamp ?: (now + session.durationMinutes * 60_000L)
        val startMs = session.startTimestamp ?: (endMs - session.durationMinutes * 60_000L)
        val remainingMs = maxOf(0L, endMs - now)
        val remainingMinutes = kotlin.math.max(0, kotlin.math.ceil((remainingMs - 500L) / 60000.0).toInt())
        val hours = remainingMinutes / 60
        val mins = remainingMinutes % 60
        val shortText = when {
          remainingMinutes <= 0 -> "곧 만료"
          hours > 0 -> "${hours}h ${mins}m"
          else -> "${remainingMinutes}분 남음"
        }
        val bodyTime = if (hours > 0) "${hours}시간 ${mins}분 남음" else "${remainingMinutes}분 남음"
        val totalMs = maxOf(60_000L, endMs - startMs)
        val elapsedMs = maxOf(0L, now - startMs)
        val progress = ((elapsedMs.toDouble() / totalMs) * 100).toInt().coerceIn(0, 100)
        val line2 = session.details ?: "퇴실 전 연장 또는 반납할 수 있어요"
        val body = "$bodyTime\n$line2"
        val color = session.accentColor ?: "#043799"
        val segments = session.segmentsRaw ?: listOf(mapOf("length" to 100, "color" to color))

        return RenderedFields(
          title = session.title,
          body = body,
          shortCriticalText = shortText.take(7),
          progress = progress,
          segments = segments
        )
      }
    }

    // Default: TIMETABLE
    val isUpcoming = session.phase.equals("UPCOMING", ignoreCase = true)
    if (isUpcoming) {
      val startMs = session.startTimestamp ?: (now + session.leadTimeMinutes * 60_000L)
      val remainingMs = maxOf(0L, startMs - now)
      val remainingMinutes = kotlin.math.max(0, kotlin.math.ceil((remainingMs - 500L) / 60000.0).toInt())
      val remainingText = if (remainingMinutes <= 0 || remainingMs <= 30_000L) "곧 시작" else "${remainingMinutes}분 전"
      val totalLeadMs = maxOf(60_000L, session.leadTimeMinutes * 60_000L)
      val elapsedLeadMs = maxOf(0L, totalLeadMs - remainingMs)
      val progress = ((elapsedLeadMs.toDouble() / totalLeadMs) * 100).toInt().coerceIn(0, 100)

      val courseName = session.courseTitle ?: session.title.removePrefix("[다음 수업] ").trim()
      val title = "[다음 수업] $courseName"
      val timePart = if (!session.timeRange.isNullOrEmpty()) " · ${session.timeRange}" else ""
      val line1 = "$remainingText$timePart"
      val line2 = session.locationAndProf ?: session.details ?: ""
      val cardBody = if (line2.isNotEmpty()) "$line1\n$line2" else line1
      return RenderedFields(
        title = title,
        body = cardBody,
        shortCriticalText = remainingText,
        progress = progress,
        segments = session.segmentsRaw
      )
    } else {
      val endMs = session.endTimestamp ?: (now + session.durationMinutes * 60_000L)
      val remainingMs = maxOf(0L, endMs - now)
      val remainingMinutes = kotlin.math.max(0, kotlin.math.ceil((remainingMs - 500L) / 60000.0).toInt())
      val remainingText = if (remainingMinutes <= 0) "곧 종료" else "${remainingMinutes}분 남음"
      val startMs = session.startTimestamp ?: (endMs - session.durationMinutes * 60_000L)
      val totalDurationMs = maxOf(60_000L, endMs - startMs)
      val elapsedMs = maxOf(0L, now - startMs)
      val progress = ((elapsedMs.toDouble() / totalDurationMs) * 100).toInt().coerceIn(0, 100)

      val courseName = session.courseTitle ?: session.title.removePrefix("[수업 중] ").trim()
      val title = "[수업 중] $courseName"
      val timePart = if (!session.timeRange.isNullOrEmpty()) " · ${session.timeRange}" else ""
      val line1 = "$remainingText$timePart"
      val line2 = session.locationAndProf ?: session.details ?: ""
      val cardBody = if (line2.isNotEmpty()) "$line1\n$line2" else line1
      return RenderedFields(
        title = title,
        body = cardBody,
        shortCriticalText = remainingText,
        progress = progress,
        segments = session.segmentsRaw
      )
    }
  }

  private fun resolveDefaultDeepLinkPath(session: LiveUpdateSession): String? {
    if (!session.deepLinkPath.isNullOrBlank()) return session.deepLinkPath
    return when (session.sessionType) {
      "LIBRARY_WATCH" -> "/home/alert?tab=watch&filter=library&from=library"
      "LIBRARY_SEAT_SESSION" -> "/services/library?tab=my"
      "TIMETABLE" -> "/timetable"
      else -> null
    }
  }

  fun buildContentIntent(context: Context, requestCode: Int, deepLinkPath: String?): PendingIntent? {
    val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val normalizedPath = deepLinkPath?.trim()?.takeIf { it.isNotEmpty() }?.let {
      if (it.startsWith("/")) it else "/$it"
    }

    val intent = if (normalizedPath != null && launchIntent?.component != null) {
      Intent(Intent.ACTION_VIEW, Uri.parse("intipmobileapp://widget$normalizedPath")).apply {
        component = launchIntent.component
        setPackage(context.packageName)
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
      }
    } else {
      launchIntent
    } ?: return null

    return PendingIntent.getActivity(
      context,
      requestCode,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  fun createNotificationFromSession(context: Context, session: LiveUpdateSession): Notification {
    val rendered = computeRenderedFields(context, session)
    return buildNotification(
      context = context,
      id = session.id,
      channelId = session.channelId,
      channelName = session.channelName,
      title = rendered.title,
      text = rendered.body,
      shortCriticalText = rendered.shortCriticalText,
      progress = rendered.progress,
      segmentsRaw = rendered.segments,
      targetTimestamp = session.targetTimestamp,
      showChronometer = false,
      showWhen = false,
      ongoing = session.ongoing,
      silent = session.silent,
      cancelActionPendingIntent = rendered.cancelActionPendingIntent,
      cancelActionLabel = rendered.cancelActionLabel,
      deepLinkPath = resolveDefaultDeepLinkPath(session)
    )
  }

  fun postSessionNotification(
    context: Context,
    session: LiveUpdateSession,
    silent: Boolean = session.silent
  ): Boolean {
    val rendered = computeRenderedFields(context, session)
    return buildAndPostNotification(
      context = context,
      id = session.id,
      channelId = session.channelId,
      channelName = session.channelName,
      title = rendered.title,
      text = rendered.body,
      shortCriticalText = rendered.shortCriticalText,
      progress = rendered.progress,
      segmentsRaw = rendered.segments,
      targetTimestamp = session.targetTimestamp,
      showChronometer = false,
      showWhen = false,
      ongoing = session.ongoing,
      silent = silent,
      cancelActionPendingIntent = rendered.cancelActionPendingIntent,
      cancelActionLabel = rendered.cancelActionLabel,
      deepLinkPath = resolveDefaultDeepLinkPath(session)
    )
  }

  fun stopLiveUpdate(context: Context, id: Int): Boolean {
    cancelAlarm(context, id)
    removeSession(context, id)
    if (LiveUpdateService.isRunning) {
      stopLiveUpdateService(context, id)
    }
    val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    return try {
      notificationManager.cancel(id)
      Log.i(TAG, "Cancelled LiveUpdate notification id=$id")
      true
    } catch (e: Exception) {
      Log.w(TAG, "Failed to cancel LiveUpdate notification id=$id", e)
      false
    }
  }

  fun buildNotification(
    context: Context,
    id: Int,
    channelId: String,
    channelName: String,
    title: String,
    text: String,
    subText: String? = null,
    shortCriticalText: String? = null,
    progress: Int? = null,
    segmentsRaw: List<Map<String, Any?>>? = null,
    targetTimestamp: Long? = null,
    showChronometer: Boolean = false,
    showWhen: Boolean = false,
    ongoing: Boolean = true,
    silent: Boolean = false,
    cancelActionPendingIntent: PendingIntent? = null,
    cancelActionLabel: String? = null,
    deepLinkPath: String? = null
  ): Notification {
    val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val actualChannelId = if (silent && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) "${channelId}_silent" else channelId
    ensureNotificationChannel(notificationManager, channelId, channelName, silent)

    val builder = Notification.Builder(context, actualChannelId)
      .setContentTitle(title)
      .setContentText(text)
      .setOngoing(ongoing)
      .setOnlyAlertOnce(true)
      .setAutoCancel(false)

    if (silent) {
      @Suppress("DEPRECATION")
      builder.setSound(null, null)
      @Suppress("DEPRECATION")
      builder.setVibrate(null)
      @Suppress("DEPRECATION")
      builder.setDefaults(0)
    }

    val iconRes = if (context.applicationInfo.icon != 0) context.applicationInfo.icon else android.R.drawable.sym_def_app_icon
    builder.setSmallIcon(iconRes)

    buildContentIntent(context, id, deepLinkPath)?.let { pendingIntent ->
      builder.setContentIntent(pendingIntent)
    }

    val dismissIntent = Intent(context, LiveUpdateAlarmReceiver::class.java).apply {
      action = ACTION_DISMISS
      putExtra("id", id)
    }
    val deletePendingIntent = PendingIntent.getBroadcast(
      context,
      id + 9000,
      dismissIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    builder.setDeleteIntent(deletePendingIntent)

    if (cancelActionPendingIntent != null && !cancelActionLabel.isNullOrEmpty()) {
      @Suppress("DEPRECATION")
      builder.addAction(0, cancelActionLabel, cancelActionPendingIntent)
    }

    builder.setCategory(if (progress != null) Notification.CATEGORY_PROGRESS else Notification.CATEGORY_EVENT)

    if (!subText.isNullOrEmpty()) {
      builder.setSubText(subText)
    }

    val trimmedShortText = shortCriticalText?.take(7)
    if (!trimmedShortText.isNullOrEmpty()) {
      applyShortCriticalText(builder, trimmedShortText)
      val extras = android.os.Bundle().apply {
        putCharSequence("android.shortCriticalText", trimmedShortText)
        putString("android.shortCriticalText", trimmedShortText)
        putCharSequence("com.samsung.android.shortText", trimmedShortText)
        putCharSequence("com.samsung.android.extra.ONGOING_TEXT", trimmedShortText)
      }
      builder.addExtras(extras)
    }

    applyRequestPromotedOngoing(builder, true)

    if (showChronometer && targetTimestamp != null && targetTimestamp > 0) {
      builder.setWhen(targetTimestamp)
      builder.setUsesChronometer(true)
      try {
        Notification.Builder::class.java
          .getMethod("setChronometerCountDown", Boolean::class.javaPrimitiveType)
          .invoke(builder, true)
      } catch (_: Exception) {}
      builder.setShowWhen(showWhen)
    } else {
      builder.setUsesChronometer(false)
      builder.setShowWhen(false)
    }

    val styled = applyProgressStyle(builder, progress, segmentsRaw)
    if (!styled) {
      if (progress != null) {
        builder.setProgress(100, progress.coerceIn(0, 100), false)
      } else {
        builder.setStyle(Notification.BigTextStyle().bigText(text))
      }
    }

    return builder.build()
  }

  fun buildAndPostNotification(
    context: Context,
    id: Int,
    channelId: String,
    channelName: String,
    title: String,
    text: String,
    subText: String? = null,
    shortCriticalText: String? = null,
    progress: Int? = null,
    segmentsRaw: List<Map<String, Any?>>? = null,
    targetTimestamp: Long? = null,
    showChronometer: Boolean = false,
    showWhen: Boolean = false,
    ongoing: Boolean = true,
    silent: Boolean = false,
    cancelActionPendingIntent: PendingIntent? = null,
    cancelActionLabel: String? = null,
    deepLinkPath: String? = null
  ): Boolean {
    val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val notification = buildNotification(
      context = context,
      id = id,
      channelId = channelId,
      channelName = channelName,
      title = title,
      text = text,
      subText = subText,
      shortCriticalText = shortCriticalText,
      progress = progress,
      segmentsRaw = segmentsRaw,
      targetTimestamp = targetTimestamp,
      showChronometer = showChronometer,
      showWhen = showWhen,
      ongoing = ongoing,
      silent = silent,
      cancelActionPendingIntent = cancelActionPendingIntent,
      cancelActionLabel = cancelActionLabel,
      deepLinkPath = deepLinkPath
    )
    val promotable = checkPromotableCharacteristics(notification)
    notificationManager.notify(id, notification)
    dismissDuplicateFCMNotificationIfNeeded(context, notificationManager)
    return promotable ?: false
  }

  fun dismissDuplicateFCMNotificationIfNeeded(context: Context, notificationManager: NotificationManager) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val activeIds = loadAllSessions(context).map { it.id }.toSet() + 1001
        val active = notificationManager.activeNotifications
        for (sbn in active) {
          if (sbn.id in activeIds) continue
          val notif = sbn.notification ?: continue
          val notifTitle = notif.extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
          val notifText = notif.extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: ""
          if (notifTitle.contains("수업이 시작돼요") || notifText.contains("수업이 시작돼요") ||
              notifTitle.contains("수업 시작") || notifText.contains("수업 시작")) {
            Log.i(TAG, "Dismissing duplicate FCM notification: id=${sbn.id}, tag=${sbn.tag}, title=$notifTitle")
            if (sbn.tag != null) {
              notificationManager.cancel(sbn.tag, sbn.id)
            } else {
              notificationManager.cancel(sbn.id)
            }
          }
        }
      }
    } catch (e: Exception) {
      Log.w(TAG, "Failed to dismiss duplicate FCM notification", e)
    }
  }

  fun isNativeServiceAvailable(): Boolean {
    return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
  }

  fun isLiveUpdateSupported(): Boolean {
    return Build.VERSION.SDK_INT >= 36 || Build.VERSION.CODENAME == "Baklava"
  }

  fun canPostPromotedNotifications(notificationManager: NotificationManager): Boolean {
    if (!isLiveUpdateSupported()) return false
    return try {
      val method = notificationManager.javaClass.getMethod("canPostPromotedNotifications")
      (method.invoke(notificationManager) as? Boolean) ?: true
    } catch (_: Exception) {
      true
    }
  }

  private fun ensureNotificationChannel(notificationManager: NotificationManager, channelId: String, channelName: String, silent: Boolean = false) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try {
        notificationManager.deleteNotificationChannel("timetable_nowbar")
        notificationManager.deleteNotificationChannel("timetable_nowbar_v2")
        notificationManager.deleteNotificationChannel("timetable_nowbar_v3")
      } catch (_: Exception) {}

      val actualChannelId = if (silent) "${channelId}_silent" else channelId
      val existing = notificationManager.getNotificationChannel(actualChannelId)
      if (existing == null) {
        val importance = if (silent) NotificationManager.IMPORTANCE_LOW else NotificationManager.IMPORTANCE_DEFAULT
        val channel = NotificationChannel(
          actualChannelId,
          if (silent) "$channelName (무음)" else channelName,
          importance
        ).apply {
          description = "Now Bar 실시간 라이브 업데이트 알림"
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
          if (silent) {
            enableVibration(false)
            setSound(null, null)
          } else {
            enableVibration(true)
          }
          setShowBadge(false)
        }
        notificationManager.createNotificationChannel(channel)
      }
    }
  }

  private fun applyShortCriticalText(builder: Notification.Builder, text: String) {
    var applied = false
    try {
      val method = Notification.Builder::class.java.getMethod("setShortCriticalText", CharSequence::class.java)
      method.invoke(builder, text)
      applied = true
    } catch (_: Exception) {}

    if (!applied) {
      try {
        val method = Notification.Builder::class.java.getMethod("setShortCriticalText", String::class.java)
        method.invoke(builder, text)
        applied = true
      } catch (_: Exception) {}
    }
  }

  private fun applyRequestPromotedOngoing(builder: Notification.Builder, promoted: Boolean) {
    try {
      val method = Notification.Builder::class.java.getMethod(
        "setRequestPromotedOngoing",
        Boolean::class.javaPrimitiveType
      )
      method.invoke(builder, promoted)
    } catch (e: Exception) {
      Log.d(TAG, "setRequestPromotedOngoing not available on this API level")
    }
  }

  private fun applyProgressStyle(
    builder: Notification.Builder,
    progress: Int?,
    segmentsRaw: List<Map<String, Any?>>?
  ): Boolean {
    if (progress == null && segmentsRaw.isNullOrEmpty()) {
      return false
    }
    try {
      val progressStyleClass = Class.forName("android.app.Notification\$ProgressStyle")
      val progressStyle = progressStyleClass.getConstructor().newInstance()

      if (!segmentsRaw.isNullOrEmpty()) {
        val segmentClass = Class.forName("android.app.Notification\$ProgressStyle\$Segment")
        val segmentList = ArrayList<Any>()

        for (seg in segmentsRaw) {
          val length = (seg["length"] as? Number)?.toInt() ?: 100
          val segmentInstance = segmentClass.getConstructor(Int::class.javaPrimitiveType).newInstance(length)
          val colorHex = seg["color"] as? String
          if (!colorHex.isNullOrBlank()) {
            try {
              val colorInt = Color.parseColor(colorHex)
              segmentClass.getMethod("setColor", Int::class.javaPrimitiveType).invoke(segmentInstance, colorInt)
            } catch (_: Exception) {}
          }
          segmentList.add(segmentInstance)
        }

        if (segmentList.isNotEmpty()) {
          progressStyleClass.getMethod("setProgressSegments", List::class.java).invoke(progressStyle, segmentList)
        }
      }

      if (progress != null) {
        progressStyleClass.getMethod("setProgress", Int::class.javaPrimitiveType)
          .invoke(progressStyle, progress.coerceIn(0, 100))
      }

      builder.setStyle(progressStyle as Notification.Style)
      return true
    } catch (e: Exception) {
      Log.d(TAG, "Notification.ProgressStyle not supported on this platform: ${e.message}")
      return false
    }
  }

  private fun checkPromotableCharacteristics(notification: Notification): Boolean? {
    return try {
      val method = notification.javaClass.getMethod("hasPromotableCharacteristics")
      method.invoke(notification) as? Boolean
    } catch (_: Exception) {
      null
    }
  }
}

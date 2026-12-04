package expo.modules.androidliveupdate

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LibraryWatchPollerTest {

  @Test
  fun parseSpecificSeatAvailable_handlesOccupiedAndFreeSeats() {
    val occupiedJson = """
      {
        "success": true,
        "data": {
          "list": [
            { "id": 105, "code": "43", "isOccupied": true, "isReservable": false },
            { "id": 106, "code": "44", "isOccupied": false, "isReservable": true }
          ]
        }
      }
    """.trimIndent()

    assertFalse(LibraryWatchPoller.parseSpecificSeatAvailable(occupiedJson, 105, "43"))
    assertTrue(LibraryWatchPoller.parseSpecificSeatAvailable(occupiedJson, 106, "44"))
    assertTrue(LibraryWatchPoller.parseSpecificSeatAvailable(occupiedJson, null, "44"))
  }

  @Test
  fun parseSpecificSeatAvailable_handlesTopLevelListAndReservableFlag() {
    val topLevelJson = """
      {
        "list": [
          { "id": 201, "code": "12", "isOccupied": true, "isReservable": true }
        ]
      }
    """.trimIndent()

    assertTrue(LibraryWatchPoller.parseSpecificSeatAvailable(topLevelJson, 201, "12"))
    assertFalse(LibraryWatchPoller.parseSpecificSeatAvailable("not-json", 201, "12"))
  }

  @Test
  fun parseStudyRoomSlotAvailable_checksTargetHourMinutes() {
    val studyJson = """
      {
        "data": {
          "timeLine": [
            {
              "hour": 14,
              "minutes": [
                { "selectable": false },
                { "selectable": false }
              ]
            },
            {
              "hour": 15,
              "minutes": [
                { "selectable": false },
                { "selectable": true }
              ]
            }
          ]
        }
      }
    """.trimIndent()

    assertFalse(LibraryWatchPoller.parseStudyRoomSlotAvailable(studyJson, 14))
    assertTrue(LibraryWatchPoller.parseStudyRoomSlotAvailable(studyJson, 15))
    assertFalse(LibraryWatchPoller.parseStudyRoomSlotAvailable(studyJson, 16))
    assertFalse(LibraryWatchPoller.parseStudyRoomSlotAvailable("{bad", 15))
  }

  @Test
  fun liveUpdateSession_roundTripsJsonForTimetableAndLibraryWatch() {
    val timetable = LiveUpdateSession(
      id = 1001,
      channelId = "live_update_nowbar",
      channelName = "실시간 알림 (나우 바)",
      title = "[수업 중] 알고리즘",
      courseTitle = "알고리즘",
      details = "45분 남음\n정보대 208호",
      timeRange = "10:00 ~ 11:15",
      locationAndProf = "정보대 208호",
      phase = "ONGOING",
      startTimestamp = 1700000000000L,
      endTimestamp = 1700004500000L,
      targetTimestamp = 1700004500000L,
      leadTimeMinutes = 15,
      durationMinutes = 75,
      segmentsRaw = listOf(mapOf("length" to 100, "color" to "#043799")),
      ongoing = true,
      ongoingEnabled = true,
      silent = false,
      sessionType = "TIMETABLE"
    )

    val libraryWatch = LiveUpdateSession(
      id = 2145,
      channelId = "live_update_nowbar",
      channelName = "실시간 알림 (나우 바)",
      title = "[열람실] 제1열람실 43번 빈자리 감시",
      courseTitle = null,
      details = null,
      timeRange = null,
      locationAndProf = null,
      phase = "ONGOING",
      startTimestamp = 1700000000000L,
      endTimestamp = 1700005400000L,
      targetTimestamp = 1700005400000L,
      leadTimeMinutes = 15,
      durationMinutes = 90,
      segmentsRaw = listOf(mapOf("length" to 100, "color" to "#04B05C")),
      ongoing = true,
      ongoingEnabled = true,
      silent = false,
      sessionType = "LIBRARY_WATCH",
      jobId = "watch_seat_1_43_1",
      watchType = "SPECIFIC_SEAT_SNIPER",
      roomId = 1,
      roomName = "제1열람실",
      seatId = 105,
      seatNo = "43",
      targetName = "제1열람실 43번",
      authToken = "token-abc",
      pollCount = 3,
      lastPollTimestamp = 1700000120000L,
      accentColor = "#04B05C"
    )

    val decodedTimetable = LiveUpdateSession.fromJson(timetable.toJson())
    val decodedWatch = LiveUpdateSession.fromJson(libraryWatch.toJson())

    assertEquals(1001, decodedTimetable.id)
    assertEquals("TIMETABLE", decodedTimetable.sessionType)
    assertEquals("알고리즘", decodedTimetable.courseTitle)

    assertEquals(2145, decodedWatch.id)
    assertEquals("LIBRARY_WATCH", decodedWatch.sessionType)
    assertEquals("watch_seat_1_43_1", decodedWatch.jobId)
    assertEquals(1, decodedWatch.roomId)
    assertEquals(105, decodedWatch.seatId)
    assertEquals("43", decodedWatch.seatNo)
    assertEquals("token-abc", decodedWatch.authToken)
    assertEquals(3, decodedWatch.pollCount)
  }
}

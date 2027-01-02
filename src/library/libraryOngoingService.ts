import { AppState, Platform } from 'react-native';
import notifee, {
  AndroidCategory,
  AndroidImportance,
  AndroidStyle,
  AndroidVisibility,
} from '@notifee/react-native';
import { executeAgentAction } from '../agent/agentActionExecutor';
import { LibraryAgentTools } from '../agent/libraryTools';
import { LocalWatchJob } from '../agent/localWatchManager';
import { stopNotifeeForegroundServiceSafely } from '../push/notifeeForegroundGuard';
import { IntipAndroidLiveUpdate } from '../../modules/intip-android-live-update';
import {
  LibraryWatchLiveActivity,
  LibraryWatchLiveActivityProps,
} from '../widgets/LibraryWatchLiveActivity';
import { LibrarySeatTimeLiveActivity } from '../widgets/LibrarySeatTimeLiveActivity';
import { after } from 'expo-widgets';
import { parseLibraryTime, seatAwayLabel, seatStaleDate, seatTimeLiveProps } from './seatSession';
import {
  computeAwayFrom,
  loadSeatGeofenceState,
  startSeatGeofence,
  stopSeatGeofence,
  type SeatAwayFrom,
} from './seatGeofence';

let lastWatchLiveJson: string | null = null;
/**
 * FOUND/ENDED로 끝낸 뒤 잠금화면에 남겨 둔 Activity. getInstances()는 끝난 것을 빼고 돌려주므로
 * 여기 붙잡아 두었다가 사용자가 앱에 들어오면(이미 확인했으므로) 즉시 내린다.
 */
let lingeringWatchActivities: ReturnType<typeof LibraryWatchLiveActivity.getInstances> = [];

function watchKind(job: LocalWatchJob): LibraryWatchLiveActivityProps['kind'] {
  if (job.type === 'STUDY_ROOM_SNIPER') return 'STUDY_ROOM';
  if (job.type === 'ROOM_ANY_SEAT') return 'ROOM';
  return 'SEAT';
}

/** 알림·Live Activity 탭 시 열 웹 경로. 웹 도서관 페이지가 roomId/seatId/date/hour를 읽어 바로 연다. */
export function watchLibraryPath(job: LocalWatchJob): string {
  if (job.type === 'STUDY_ROOM_SNIPER') {
    const date = job.hopeDate ? `&date=${job.hopeDate}` : '';
    const hour = job.targetHour != null ? `&hour=${job.targetHour}` : '';
    return `/services/library?tab=study&roomId=${job.targetId ?? ''}${date}${hour}`;
  }
  const roomId = job.roomId || job.targetId || '';
  const seat = job.type === 'SPECIFIC_SEAT_SNIPER' && job.seatId ? `&seatId=${job.seatId}` : '';
  return `/services/library?tab=seats&roomId=${roomId}${seat}`;
}

function watchDeepLink(job: LocalWatchJob): string {
  return `intipmobileapp:/${watchLibraryPath(job)}`;
}

/**
 * Live Activity 문구 조각(Figma "Library Seat Alert LA"). 긴 열람실 이름 "ICT라운지 (이룸관B1F)"는
 * 이름("ICT라운지")과 위치("이룸관B1F")로 나눠, 헤드라인엔 무엇을 찾는지만 둔다.
 */
export function watchLabels(job: LocalWatchJob): Pick<LibraryWatchLiveActivityProps, 'primary' | 'place'> {
  if (job.type === 'STUDY_ROOM_SNIPER') {
    return { primary: '이용 가능한 스터디룸', place: job.roomName || job.targetName.replace(/\s*\(\d+시\)$/, '') };
  }
  if (job.type === 'ROOM_ANY_SEAT') {
    const full = job.roomName || job.targetName;
    const m = full.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
    return { primary: `${m ? m[1] : full} 빈자리`, place: m ? m[2] : undefined };
  }
  if (job.seatNo) return { primary: `${job.seatNo}번`, place: job.roomName };
  return { primary: job.targetName, place: job.roomName };
}

function watchLiveProps(
  job: LocalWatchJob,
  activeCount: number,
  phase: LibraryWatchLiveActivityProps['phase'] = 'WATCHING',
  message?: string,
): LibraryWatchLiveActivityProps {
  return {
    phase,
    kind: watchKind(job),
    targetName: job.targetName,
    ...watchLabels(job),
    extraCount: Math.max(0, activeCount - 1),
    startedAt: job.createdAt,
    expiresAt: job.expiresAt,
    checkCount: job.checkCount || 0,
    lastCheckedAt: job.lastCheckedAt,
    message,
  };
}

/**
 * iOS: 감시 중 Live Activity 시작/갱신. 같은 내용이면 건너뛴다(위치 콜백이 ~5초마다 syncRuntime을
 * 부르므로). 시작은 앱이 포그라운드일 때만 가능하다(ActivityKit 제약) — 감시는 사용자가 등록 화면에서
 * 켜므로 그 시점에 시작된다. 백그라운드에서 start가 실패하면 다음 포그라운드 복귀 때 다시 시도된다.
 */
async function renderWatchLiveActivity(job: LocalWatchJob, activeCount: number): Promise<void> {
  const props = watchLiveProps(job, activeCount);
  const json = JSON.stringify(props);
  const [current, ...dupes] = LibraryWatchLiveActivity.getInstances();
  await Promise.all(dupes.map((d) => d.end('immediate').catch(() => {})));
  if (current) {
    if (json === lastWatchLiveJson && dupes.length === 0) return;
    await current.update(props, new Date(job.expiresAt));
  } else {
    LibraryWatchLiveActivity.start(props, watchDeepLink(job), new Date(job.expiresAt));
  }
  lastWatchLiveJson = json;
}

async function endWatchLiveActivities(final?: LibraryWatchLiveActivityProps, keepMinutes = 0): Promise<void> {
    lastWatchLiveJson = null;
    const instances = LibraryWatchLiveActivity.getInstances();
    if (final && keepMinutes > 0) lingeringWatchActivities.push(...instances);
    await Promise.all(
      instances.map((instance) =>
        final && keepMinutes > 0
          ? instance.end(after(new Date(Date.now() + keepMinutes * 60 * 1000)), final).catch(() => {})
          : instance.end('immediate').catch(() => {}),
      ),
    );
  }

/** iOS 좌석 남은 시간 Live Activity: 같은 내용이면 update를 건너뛰고, 끝난 뒤 앱에 들어오면 내린다. */
let lastSeatLiveJson: string | null = null;
let lastSeatEndTime: number | null = null;
/**
 * 좌석 이용 시작 시각. 웹은 지금 endTime만 보내므로(시작 시각 없음) 같은 좌석이면 처음 본 시각을 진행바
 * 기준으로 계속 쓴다(매번 Date.now()로 두면 웹이 다시 부를 때마다 진행바가 0으로 돌아간다).
 */
let seatSessionStart: { key: string; start: number } | null = null;

function resolveSeatStart(session: LibrarySeatSession): number {
  const key = `${session.roomId ?? session.roomName}:${session.seatId ?? session.seatNo}`;
  if (session.startTime != null && Number.isFinite(session.startTime)) {
    seatSessionStart = { key, start: session.startTime };
    return session.startTime;
  }
  if (seatSessionStart?.key === key) return seatSessionStart.start;
  const start = Date.now();
  seatSessionStart = { key, start };
  return start;
}

const SEAT_TIME_DEEP_LINK = 'intipmobileapp://services/library?tab=my';

async function renderSeatTimeLiveActivity(
  session: LibrarySeatSession & { startTime: number },
  awayFrom: SeatAwayFrom = null,
): Promise<void> {
  const props = seatTimeLiveProps(session, 'IN_USE', awayFrom);
  const json = JSON.stringify(props);
  const [current, ...dupes] = LibrarySeatTimeLiveActivity.getInstances();
  await Promise.all(dupes.map((d) => d.end('immediate').catch(() => {})));
  const staleDate = seatStaleDate(session.endTime);
  if (current) {
    if (json === lastSeatLiveJson && dupes.length === 0) return;
    await current.update(props, staleDate);
  } else {
    LibrarySeatTimeLiveActivity.start(props, SEAT_TIME_DEEP_LINK, staleDate);
  }
  lastSeatLiveJson = json;
  lastSeatEndTime = session.endTime;
}

async function endSeatTimeLiveActivities(): Promise<void> {
  lastSeatLiveJson = null;
  lastSeatEndTime = null;
  await Promise.all(
    LibrarySeatTimeLiveActivity.getInstances().map((instance) => instance.end('immediate').catch(() => {})),
  );
}

export const LIVE_UPDATE_NOWBAR_CHANNEL_ID = 'live_update_nowbar';
export const LIBRARY_WATCH_CHANNEL_ID = LIVE_UPDATE_NOWBAR_CHANNEL_ID;
export const LIBRARY_SEAT_SESSION_CHANNEL_ID = LIVE_UPDATE_NOWBAR_CHANNEL_ID;

export const LIBRARY_WATCH_NOTIFICATION_ID = 'library_watch_ongoing';
export const LIBRARY_SEAT_SESSION_NOTIFICATION_ID = 'library_seat_session_ongoing';

export const LIBRARY_WATCH_INT_ID_MIN = 2100;
export const LIBRARY_WATCH_INT_ID_RANGE = 900; // 2100..2999
export const LIBRARY_SEAT_SESSION_INT_ID = 2050;

/**
 * 감시 작업 ID를 시간표(1001)·좌석 세션(2050)과 겹치지 않는 2100..2999 범위의 정수 ID로 매핑
 */
export function getLibraryWatchNotificationIntId(jobId: string): number {
  let hash = 0;
  for (let i = 0; i < jobId.length; i++) {
    hash = (hash * 31 + jobId.charCodeAt(i)) | 0;
  }
  const normalized = Math.abs(hash) % LIBRARY_WATCH_INT_ID_RANGE;
  return LIBRARY_WATCH_INT_ID_MIN + normalized;
}

export interface LibrarySeatSession {
  seatId?: number;
  seatNo: string;
  roomName: string;
  roomId?: number;
  /** 이용 시작(ms). 없으면 같은 좌석을 처음 본 시각 */
  startTime?: number;
  endTime: number; // timestamp
  totalMinutes?: number;
}

export const LibraryOngoingService = {
  /**
   * 알림 채널 생성 (Android 전용: 잠금화면 및 상태바에 당당히 상주하도록 DEFAULT 중요도 적용)
   */
  async ensureChannels(): Promise<void> {
    if (Platform.OS !== 'android') return;
    try {
      // 구 채널 정리
      await notifee.deleteChannel('library_watch_nowbar').catch(() => {});
      await notifee.deleteChannel('library_seat_session_nowbar').catch(() => {});

      await notifee.createChannel({
        id: LIVE_UPDATE_NOWBAR_CHANNEL_ID,
        name: '실시간 알림 (나우 바)',
        description: '실시간 현황 및 진행 상황 (시간표, 도서관, LMS 등)',
        importance: AndroidImportance.DEFAULT,
        visibility: AndroidVisibility.PUBLIC,
        sound: undefined,
        vibration: false,
      });
    } catch (e) {
      console.warn('[LibraryOngoingService] 채널 생성 실패:', e);
    }
  },

  /**
   * 1. 도서관 빈자리/취소표 감시 Ongoing Notification 렌더링
   */
  async renderWatchActivity(
    job: LocalWatchJob,
    checkCount?: number,
    activeCount = 1,
    authToken?: string,
  ): Promise<void> {
    if (Platform.OS === 'ios') {
      if (job.status !== 'ACTIVE') {
        await endWatchLiveActivities();
        return;
      }
      try {
        await renderWatchLiveActivity({ ...job, checkCount: checkCount ?? job.checkCount }, activeCount);
      } catch (e) {
        console.warn('[LibraryOngoingService] 감시 Live Activity 실패:', e);
      }
      return;
    }
    if (Platform.OS !== 'android') return;
    if (job.status !== 'ACTIVE') {
      await this.cancelWatchActivity(job.id);
      return;
    }

    const now = Date.now();
    const remainingMs = Math.max(0, job.expiresAt - now);
    const remainingMinutes = Math.ceil(remainingMs / (60 * 1000));
    const totalDurationMinutes = Math.round((job.expiresAt - job.createdAt) / (60 * 1000)) || 90;
    const elapsedMinutes = Math.max(0, totalDurationMinutes - remainingMinutes);

    const isStudyRoom = job.type === 'STUDY_ROOM_SNIPER';
    const targetRoomId = job.roomId || job.targetId || '';
    const libraryPath = watchLibraryPath(job);

    const extra = activeCount > 1 ? ` 외 ${activeCount - 1}건` : '';
    const title = isStudyRoom
      ? `[스터디룸] ${job.targetName}${extra} 취소표 감시`
      : `[열람실] ${job.targetName}${extra} 빈자리 감시`;

    const subtitle = '스마트 캠퍼스 감시';
    const pollDisplay = checkCount ?? 1;
    const formatHm = (ms: number) =>
      new Date(ms).toLocaleTimeString('ko-KR', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
    const endTimeText = formatHm(job.expiresAt);
    const checkedTimeText = formatHm(now);
    const watchStatusPath = '/home/alert?tab=watch&filter=library&from=library';

    const shortText = remainingMinutes <= 0 ? '곧 종료' : `${remainingMinutes}분 남음`;
    const bodyLine1 = `${shortText} · ${endTimeText}까지`;
    const bodyLine2 = `${pollDisplay}회 확인 · ${checkedTimeText} 최근 확인`;
    const body = `${bodyLine1}\n${bodyLine2}`;

    if (Platform.OS === 'android' && IntipAndroidLiveUpdate.isNativeServiceAvailable()) {
      try {
        const progress = Math.min(
          100,
          Math.max(0, Math.round((elapsedMinutes / Math.max(1, totalDurationMinutes)) * 100)),
        );
        const numericRoomId =
          typeof job.roomId === 'number'
            ? job.roomId
            : typeof job.targetId === 'number'
            ? job.targetId
            : Number(targetRoomId) || undefined;

        IntipAndroidLiveUpdate.startOrUpdateLiveUpdate({
          id: getLibraryWatchNotificationIntId(job.id),
          sessionType: 'LIBRARY_WATCH',
          channelId: LIVE_UPDATE_NOWBAR_CHANNEL_ID,
          channelName: '실시간 알림 (나우 바)',
          title,
          text: body,
          shortCriticalText: shortText.slice(0, 7),
          progress,
          segments: [{ length: 100, color: '#04B05C' }],
          startTimestamp: job.createdAt,
          endTimestamp: job.expiresAt,
          targetTimestamp: job.expiresAt,
          durationMinutes: totalDurationMinutes,
          phase: 'ONGOING',
          ongoing: true,
          silent: (checkCount ?? 1) > 1,
          jobId: job.id,
          watchType: isStudyRoom ? 'STUDY_ROOM_SNIPER' : 'SPECIFIC_SEAT_SNIPER',
          roomId: numericRoomId,
          roomName: job.roomName,
          seatId: job.seatId,
          seatNo: job.seatNo,
          hopeDate: job.hopeDate,
          targetHour: job.targetHour,
          targetName: job.targetName,
          authToken,
          pollCount: checkCount ?? 1,
          deepLinkPath: watchStatusPath,
          accentColor: '#04B05C',
        });
        return;
      } catch (e) {
        console.warn('[LibraryOngoingService] Android LiveUpdate 실패, Notifee로 폴백:', e);
      }
    }

    try {
      await this.ensureChannels();
      await notifee.displayNotification({
        id: LIBRARY_WATCH_NOTIFICATION_ID,
        title,
        subtitle,
        body,
        data: {
          type: 'library_watch',
          watchType: job.type,
          jobId: job.id,
          roomId: String(targetRoomId),
          seatNo: String(job.seatNo || ''),
          path: watchStatusPath,
        },
        android: {
          channelId: LIBRARY_WATCH_CHANNEL_ID,
          asForegroundService: true,
          category: AndroidCategory.PROGRESS,
          importance: AndroidImportance.DEFAULT,
          ongoing: true,
          autoCancel: false,
          onlyAlertOnce: true,
          visibility: AndroidVisibility.PUBLIC,
          style: {
            type: AndroidStyle.BIGTEXT,
            text: body,
          },
          showChronometer: true,
          chronometerDirection: 'down',
          timestamp: job.expiresAt,
          progress: {
            max: Math.max(1, totalDurationMinutes),
            current: Math.min(totalDurationMinutes, elapsedMinutes),
            indeterminate: false,
          },
          actions: [
            {
              title: isStudyRoom ? '스터디룸 보기' : '열람실 보기',
              pressAction: {
                id: 'library_view',
              },
            },
            {
              title: '그만 찾기',
              pressAction: {
                id: 'cancel_library_watch',
              },
            },
          ],
          pressAction: {
            id: 'default',
          },
        },
      });
    } catch (e) {
      console.error('[LibraryOngoingService] 감시 알림 렌더링 실패:', e);
    }
  },

  /**
   * iOS: 빈자리/취소표 발견 → Live Activity를 FOUND 상태로 끝내고 잠금화면에 10분 남긴다.
   * (헤드업 알림은 LocalWatchManager가 따로 보낸다 — Live Activity 갱신은 소리·배너가 없으므로.)
   */
  async finishWatchActivity(job: LocalWatchJob, phase: 'FOUND' | 'ENDED', message: string): Promise<void> {
    if (Platform.OS !== 'ios') return;
    // 앱을 보고 있는 중이면 잠금화면에 남길 이유가 없다(헤드업 알림·화면으로 이미 보임).
    const keepMinutes = AppState.currentState === 'active' ? 0 : phase === 'FOUND' ? 10 : 2;
    await endWatchLiveActivities(watchLiveProps(job, 1, phase, message), keepMinutes);
  },

  /** iOS: 앱이 활성화되면 잠금화면에 남겨 둔 FOUND/ENDED Live Activity를 바로 내린다. */
  async dismissLingeringWatchActivities(): Promise<void> {
    if (Platform.OS !== 'ios' || lingeringWatchActivities.length === 0) return;
    const list = lingeringWatchActivities;
    lingeringWatchActivities = [];
    await Promise.all(list.map((instance) => instance.end('immediate').catch(() => {})));
  },

  /**
   * iOS: 앱이 활성화됐을 때 이용 시간이 이미 끝난 좌석 Live Activity를 내린다.
   * (앱이 꺼져 있는 동안엔 종료 시각에 내릴 수 없어 타이머가 0:00에 멈춘 채 남는다.)
   */
  async endExpiredSeatTimeActivity(now = Date.now()): Promise<void> {
    if (Platform.OS !== 'ios' || lastSeatEndTime == null || lastSeatEndTime > now) return;
    seatSessionStart = null;
    await endSeatTimeLiveActivities();
  },

  /**
   * 도서관 감시 Ongoing 알림 취소
   */
  async cancelWatchActivity(jobId?: string): Promise<void> {
    if (Platform.OS === 'ios') {
      await endWatchLiveActivities();
      return;
    }
    try {
      if (Platform.OS === 'android' && IntipAndroidLiveUpdate.isNativeServiceAvailable()) {
        if (jobId) {
          IntipAndroidLiveUpdate.stopLiveUpdate(getLibraryWatchNotificationIntId(jobId));
        } else {
          const activeIds = IntipAndroidLiveUpdate.getActiveSessionIds();
          for (const id of activeIds) {
            if (id >= LIBRARY_WATCH_INT_ID_MIN && id < LIBRARY_WATCH_INT_ID_MIN + LIBRARY_WATCH_INT_ID_RANGE) {
              IntipAndroidLiveUpdate.stopLiveUpdate(id);
            }
          }
        }
      }
      await stopNotifeeForegroundServiceSafely(LIBRARY_WATCH_NOTIFICATION_ID);
    } catch (e) {
      console.warn('[LibraryOngoingService] 감시 알림 취소 실패:', e);
    }
  },

  /**
   * 2. 도서관 좌석 이용 중 실시간 잔여시간 & 원클릭 연장/반납 Ongoing Bar 렌더링
   */
  async renderActiveSeatSession(input: LibrarySeatSession): Promise<void> {
    const now = Date.now();
    if (!Number.isFinite(input.endTime)) return;
    if (input.endTime <= now) {
      await this.cancelActiveSeatSession();
      return;
    }
    const session = { ...input, startTime: resolveSeatStart(input) };

    // 지오펜스 상태가 있으면 "도서관/학교 밖"을 함께 그리고, 좌석 지오펜스 감시를 시작한다
    // (알림·Live Activity 실패와 무관하게 시작되어야 하므로 렌더링 try 밖에서 부른다)
    const geoState = await loadSeatGeofenceState();
    const awayFrom: SeatAwayFrom =
      geoState &&
      geoState.session.seatNo === session.seatNo &&
      geoState.session.roomName === session.roomName
        ? computeAwayFrom(geoState)
        : null;
    void startSeatGeofence({
      seatNo: session.seatNo,
      roomName: session.roomName,
      startTime: session.startTime,
      endTime: session.endTime,
      seatId: session.seatId,
      roomId: session.roomId,
      totalMinutes: session.totalMinutes,
    });

    if (Platform.OS === 'ios') {
      try {
        await renderSeatTimeLiveActivity(session, awayFrom);
      } catch (e) {
        console.warn('[LibraryOngoingService] 좌석 남은 시간 Live Activity 실패:', e);
      }
      return;
    }

    const remainingMs = Math.max(0, session.endTime - now);
    const remainingMinutes = Math.ceil(remainingMs / (60 * 1000));
    const totalMinutes =
      session.totalMinutes ||
      Math.max(1, Math.round((session.endTime - session.startTime) / (60 * 1000))) ||
      120;
    const elapsedMinutes = Math.max(0, totalMinutes - remainingMinutes);

    const title = `[${session.roomName}] ${session.seatNo}번 좌석 이용 중`;
    const subtitle = '도서관 좌석 이용';
    const hours = Math.floor(remainingMinutes / 60);
    const mins = remainingMinutes % 60;
    const timeFormatted = hours > 0 ? `${hours}시간 ${mins}분` : `${mins}분`;
    const awayLabel = seatAwayLabel(awayFrom);
    const hint = awayLabel ?? '퇴실 전 연장 또는 반납할 수 있어요';
    const body =
      `남은 이용 시간: ${timeFormatted} (만료 시각: ${new Date(session.endTime).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })})` +
      (awayLabel ? `\n${awayLabel}` : '');

    if (Platform.OS === 'android' && IntipAndroidLiveUpdate.isNativeServiceAvailable()) {
      try {
        const shortText =
          remainingMinutes <= 0
            ? '곧 만료'
            : hours > 0
            ? `${hours}h ${mins}m`
            : `${remainingMinutes}분 남음`;
        const progress = Math.min(
          100,
          Math.max(0, Math.round((elapsedMinutes / Math.max(1, totalMinutes)) * 100)),
        );

        IntipAndroidLiveUpdate.startOrUpdateLiveUpdate({
          id: LIBRARY_SEAT_SESSION_INT_ID,
          sessionType: 'LIBRARY_SEAT_SESSION',
          channelId: LIVE_UPDATE_NOWBAR_CHANNEL_ID,
          channelName: '실시간 알림 (나우 바)',
          title,
          text: `${timeFormatted} 남음\n${hint}`,
          details: hint,
          shortCriticalText: shortText.slice(0, 7),
          progress,
          segments: [{ length: 100, color: '#043799' }],
          startTimestamp: session.startTime,
          endTimestamp: session.endTime,
          targetTimestamp: session.endTime,
          durationMinutes: totalMinutes,
          phase: 'ONGOING',
          ongoing: true,
          silent: false,
          roomId: session.roomId,
          roomName: session.roomName,
          seatId: session.seatId,
          seatNo: session.seatNo,
          deepLinkPath: '/services/library?tab=my',
          accentColor: '#043799',
        });
        return;
      } catch (e) {
        console.warn('[LibraryOngoingService] 좌석 세션 LiveUpdate 실패, Notifee로 폴백:', e);
      }
    }

    try {
      await this.ensureChannels();
      await notifee.displayNotification({
        id: LIBRARY_SEAT_SESSION_NOTIFICATION_ID,
        title,
        subtitle,
        body,
        data: {
          type: 'library_seat_session',
          seatId: String(session.seatId || ''),
          seatNo: session.seatNo,
          roomId: String(session.roomId || ''),
          roomName: session.roomName,
          path: '/services/library?tab=my',
        },
        android: {
          channelId: LIBRARY_SEAT_SESSION_CHANNEL_ID,
          asForegroundService: true,
          category: AndroidCategory.PROGRESS,
          importance: AndroidImportance.DEFAULT,
          ongoing: true,
          autoCancel: false,
          onlyAlertOnce: true,
          visibility: AndroidVisibility.PUBLIC,
          style: {
            type: AndroidStyle.BIGTEXT,
            text: `${body}\n퇴실 시 원클릭으로 반납하거나, 만료 전 연장할 수 있습니다.`,
          },
          showChronometer: true,
          chronometerDirection: 'down',
          timestamp: session.endTime,
          progress: {
            max: Math.max(1, totalMinutes),
            current: Math.min(totalMinutes, elapsedMinutes),
            indeterminate: false,
          },
          actions: [
            {
              title: '2시간 연장',
              pressAction: {
                id: 'library_extend_seat',
              },
            },
            {
              title: '퇴실 반납',
              pressAction: {
                id: 'library_return_seat',
              },
            },
          ],
          pressAction: {
            id: 'default',
          },
        },
      });
    } catch (e) {
      console.error('[LibraryOngoingService] 좌석 세션 알림 렌더링 실패:', e);
    }
  },

  /**
   * 도서관 좌석 이용 세션 알림 취소
   */
  async cancelActiveSeatSession(): Promise<void> {
    void stopSeatGeofence();
    seatSessionStart = null;
    if (Platform.OS === 'ios') {
      await endSeatTimeLiveActivities();
      return;
    }
    try {
      if (Platform.OS === 'android' && IntipAndroidLiveUpdate.isNativeServiceAvailable()) {
        IntipAndroidLiveUpdate.stopLiveUpdate(LIBRARY_SEAT_SESSION_INT_ID);
      }
      await stopNotifeeForegroundServiceSafely(LIBRARY_SEAT_SESSION_NOTIFICATION_ID);
    } catch (e) {
      console.warn('[LibraryOngoingService] 좌석 세션 알림 취소 실패:', e);
    }
  },

  /**
   * 지오펜스 이벤트로 "도서관/학교 밖" 상태가 바뀌었을 때 좌석 표시 갱신.
   * - iOS: Live Activity. renderSeatTimeLiveActivity가 JSON 기준 중복을 걸러주므로 반복 호출도 싸다.
   * - Android: 진행 알림을 다시 그린다 (renderActiveSeatSession이 저장된 이탈 상태를 다시 읽는다).
   *   지오펜스 전환 이벤트는 백그라운드 포그라운드 서비스 시작 제한의 예외라 앱이 꺼져 있어도 된다.
   */
  async updateSeatAway(
    session: {
      seatNo: string;
      roomName: string;
      startTime: number;
      endTime: number;
      seatId?: number;
      roomId?: number;
      totalMinutes?: number;
    },
    awayFrom: SeatAwayFrom,
  ): Promise<void> {
    if (session.endTime <= Date.now()) return;
    if (Platform.OS === 'android') {
      try {
        await this.renderActiveSeatSession(session);
      } catch (e) {
        console.warn('[LibraryOngoingService] 좌석 이탈 진행 알림 실패:', e);
      }
      return;
    }
    if (Platform.OS !== 'ios') return;
    try {
      await renderSeatTimeLiveActivity(session, awayFrom);
    } catch (e) {
      console.warn('[LibraryOngoingService] 좌석 이탈 Live Activity 실패:', e);
    }
  },

  /**
   * 원클릭 좌석 연장 실행
   */
  async handleQuickExtend(): Promise<{ success: boolean; message: string }> {
    try {
      const mySeatRes = await executeAgentAction(LibraryAgentTools.getMyCurrentSeat());
      const seatData = mySeatRes.data?.data || mySeatRes.data;
      const chargeId = seatData?.id || seatData?.chargeId;

      if (!chargeId) {
        return { success: false, message: '현재 이용 중인 좌석 정보를 찾을 수 없습니다.' };
      }

      const instruction = LibraryAgentTools.renewSeat(Number(chargeId));
      const res = await executeAgentAction(instruction);
      if (res.success) {
        // 연장 후 내 좌석 정보 다시 조회하여 알림 갱신
        const updatedSeatRes = await executeAgentAction(LibraryAgentTools.getMyCurrentSeat());
        if (updatedSeatRes.success && updatedSeatRes.data) {
          const updated = updatedSeatRes.data?.data || updatedSeatRes.data;
          const rawEnd = updated?.endTime ?? updated?.expireTime;
          if (rawEnd) {
            const endTime = parseLibraryTime(rawEnd);
            const rawStart = updated.beginTime ?? updated.startTime;
            const startTime = rawStart ? parseLibraryTime(rawStart) : undefined;
            await this.renderActiveSeatSession({
              seatNo: String(updated.seat?.name || updated.seat?.code || updated.seatNo || '좌석'),
              roomName: updated.room?.name || '열람실',
              roomId: updated.room?.id,
              startTime,
              endTime,
            });
          }
        }
        return { success: true, message: '좌석이 성공적으로 연장되었습니다.' };
      }
      return { success: false, message: res.errorMessage || '좌석 연장에 실패했습니다.' };
    } catch (e: any) {
      return { success: false, message: e.message || '좌석 연장 중 오류가 발생했습니다.' };
    }
  },

  /**
   * 원클릭 좌석 반납 실행
   */
  async handleQuickReturn(): Promise<{ success: boolean; message: string }> {
    try {
      const mySeatRes = await executeAgentAction(LibraryAgentTools.getMyCurrentSeat());
      const seatData = mySeatRes.data?.data || mySeatRes.data;
      const chargeId = seatData?.id || seatData?.chargeId;

      if (!chargeId) {
        await this.cancelActiveSeatSession();
        return { success: true, message: '이용 중인 좌석이 없습니다.' };
      }

      const instruction = LibraryAgentTools.returnSeat(Number(chargeId));
      const res = await executeAgentAction(instruction);
      if (res.success) {
        await this.cancelActiveSeatSession();
        // 반납 완료 팝업 알림
        await notifee.displayNotification({
          id: 'library_return_success',
          title: '도서관 좌석 반납 완료',
          body: '좌석이 정상적으로 반납되었습니다. 이용해 주셔서 감사합니다.',
          data: {
            path: '/services/library?tab=my',
          },
          android: {
            channelId: LIBRARY_SEAT_SESSION_CHANNEL_ID,
            pressAction: { id: 'default' },
          },
        });
        return { success: true, message: '좌석이 정상적으로 반납되었습니다.' };
      }
      return { success: false, message: res.errorMessage || '좌석 반납에 실패했습니다.' };
    } catch (e: any) {
      return { success: false, message: e.message || '좌석 반납 중 오류가 발생했습니다.' };
    }
  },
};

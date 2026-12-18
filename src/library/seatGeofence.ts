/**
 * iOS 지오펜스 좌석 감시 — 좌석 이용 세션 동안에만 도서관/캠퍼스 지역을 감시하고,
 * 벗어나면 로컬 알림(반납할까요?)을 띄운다. Android는 전부 no-op.
 *
 * 위치 값은 저장하지도 전송하지도 않는다. 오직 지역 안/밖 상태만 SecureStore에 저장한다.
 * 잠긴 상태에서도 백그라운드 태스크가 읽어야 하므로 AFTER_FIRST_UNLOCK 옵션을 쓴다
 * (src/widgets/data/location.ts와 같은 패턴).
 */
import { AppState, Platform } from 'react-native';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import * as SecureStore from 'expo-secure-store';
import notifee from '@notifee/react-native';
import { seatHeadline } from './seatSession';
import {
  SEAT_AWAY_CATEGORY_ID,
  SEAT_AWAY_NOTIFICATION_ID,
  SEAT_KEEP_ACTION_ID,
  SEAT_RETURN_ACTION_ID,
} from './seatGeofenceIds';

export const SEAT_GEOFENCE_TASK = 'intip-library-seat-geofence';

export type SeatRegionKey = 'LIBRARY' | 'CAMPUS';

export const SEAT_GEOFENCE_REGIONS: Record<
  SeatRegionKey,
  { identifier: string; latitude: number; longitude: number; radius: number }
> = {
  // 학산도서관/이룸관 (캠퍼스맵 DB 좌표)
  LIBRARY: { identifier: 'intip-seat-library', latitude: 37.375069, longitude: 126.634461, radius: 150 },
  // 송도캠퍼스 중심. 모든 건물이 중심에서 350m 안에 있어 여유를 두고 500m
  CAMPUS: { identifier: 'intip-seat-campus', latitude: 37.375, longitude: 126.6326, radius: 500 },
};

export { SEAT_AWAY_CATEGORY_ID, SEAT_AWAY_NOTIFICATION_ID, SEAT_KEEP_ACTION_ID, SEAT_RETURN_ACTION_ID };

export interface SeatGeofenceSession {
  seatNo: string;
  roomName: string;
  startTime: number;
  endTime: number;
}

export interface SeatGeofenceState {
  session: SeatGeofenceSession;
  /** 이번 세션에서 해당 지역의 "inside"를 한 번이라도 받았는지 */
  seenInside: Record<SeatRegionKey, boolean>;
  /** 마지막으로 보고된 상태. null = 아직 모름 */
  inside: Record<SeatRegionKey, boolean | null>;
  /** 이번 세션에서 해당 지역의 이탈 알림을 이미 보냈는지 (한 지역당 한 번만) */
  notified: Record<SeatRegionKey, boolean>;
}

export type SeatAwayFrom = 'LIBRARY' | 'CAMPUS' | null;

const STATE_KEY = 'library_seat_geofence_state';

/**
 * 잠긴 폰에서도 읽히는 옵션 (세션 토큰과 같은 이유). iOS는 기존 항목의 accessibility를
 * 값만 바꿀 때는 유지하므로, 쓸 때마다 delete 후 같은 옵션으로 다시 쓴다.
 */
const STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
};

export async function loadSeatGeofenceState(): Promise<SeatGeofenceState | null> {
  try {
    const raw = await SecureStore.getItemAsync(STATE_KEY, STORE_OPTIONS);
    if (!raw) return null;
    return JSON.parse(raw) as SeatGeofenceState;
  } catch {
    return null;
  }
}

/** null이면 삭제 */
export async function saveSeatGeofenceState(state: SeatGeofenceState | null): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(STATE_KEY, STORE_OPTIONS);
    if (state) {
      await SecureStore.setItemAsync(STATE_KEY, JSON.stringify(state), STORE_OPTIONS);
    }
  } catch (e) {
    console.warn('[SeatGeofence] 상태 저장 실패:', e);
  }
}

/** 같은 세션 = 좌석 번호와 열람실 이름이 같음 */
function sameSession(a: SeatGeofenceSession, b: SeatGeofenceSession): boolean {
  return a.seatNo === b.seatNo && a.roomName === b.roomName;
}

function freshState(session: SeatGeofenceSession): SeatGeofenceState {
  return {
    session,
    seenInside: { LIBRARY: false, CAMPUS: false },
    inside: { LIBRARY: null, CAMPUS: null },
    notified: { LIBRARY: false, CAMPUS: false },
  };
}

/** 지금 기준으로 어디를 벗어났는지: 캠퍼스 이탈이 도서관 이탈보다 우선 */
export function computeAwayFrom(state: SeatGeofenceState): SeatAwayFrom {
  if (state.seenInside.CAMPUS && state.inside.CAMPUS === false) return 'CAMPUS';
  if (state.seenInside.LIBRARY && state.inside.LIBRARY === false) return 'LIBRARY';
  return null;
}

let awayCategoryEnsured = false;

/** 알림 액션 버튼 카테고리 등록. 프로세스당 한 번만. iOS 전용. */
export async function ensureSeatAwayCategory(): Promise<void> {
  if (Platform.OS !== 'ios' || awayCategoryEnsured) return;
  awayCategoryEnsured = true;
  try {
    await notifee.setNotificationCategories([
      {
        id: SEAT_AWAY_CATEGORY_ID,
        actions: [
          { id: SEAT_RETURN_ACTION_ID, title: '반납하기', destructive: true, authenticationRequired: true },
          { id: SEAT_KEEP_ACTION_ID, title: '계속 이용' },
        ],
      },
    ]);
  } catch (e) {
    console.warn('[SeatGeofence] 알림 카테고리 등록 실패:', e);
  }
}

export type StartSeatGeofenceResult = 'STARTED' | 'NO_PERMISSION' | 'NOT_IOS' | 'UNAVAILABLE';

export async function startSeatGeofence(session: SeatGeofenceSession): Promise<StartSeatGeofenceResult> {
  if (Platform.OS !== 'ios') return 'NOT_IOS';
  try {
    const prev = await loadSeatGeofenceState();
    if (!prev || !sameSession(prev.session, session)) {
      // 다른 좌석이면 플래그를 새로 시작
      await saveSeatGeofenceState(freshState(session));
    } else {
      // 같은 세션이면 플래그 유지, 시각만 갱신 (연장으로 endTime이 바뀔 수 있음)
      await saveSeatGeofenceState({ ...prev, session });
    }

    await ensureSeatAwayCategory();

    if (!(await TaskManager.isAvailableAsync())) return 'UNAVAILABLE';

    const fg = await Location.getForegroundPermissionsAsync();
    if (!fg.granted) return 'NO_PERMISSION'; // 포그라운드 권한은 여기서 요청하지 않는다
    const bg = await Location.getBackgroundPermissionsAsync();
    let bgGranted = bg.granted;
    if (!bgGranted && bg.canAskAgain && AppState.currentState === 'active') {
      bgGranted = (await Location.requestBackgroundPermissionsAsync()).granted;
    }
    if (!bgGranted) return 'NO_PERMISSION';

    if (await Location.hasStartedGeofencingAsync(SEAT_GEOFENCE_TASK)) {
      // 이미 돌고 있으면 재시작하지 않는다 (재시작하면 초기 상태가 다시 방출됨)
      return 'STARTED';
    }
    await Location.startGeofencingAsync(
      SEAT_GEOFENCE_TASK,
      (Object.keys(SEAT_GEOFENCE_REGIONS) as SeatRegionKey[]).map((key) => {
        const r = SEAT_GEOFENCE_REGIONS[key];
        return {
          identifier: r.identifier,
          latitude: r.latitude,
          longitude: r.longitude,
          radius: r.radius,
          notifyOnEnter: true,
          notifyOnExit: true,
        };
      }),
    );
    return 'STARTED';
  } catch (e) {
    console.warn('[SeatGeofence] start failed:', e);
    return 'UNAVAILABLE';
  }
}

/** 세션 종료 시 호출. Android에서는 no-op. 절대 throw하지 않는다. */
export async function stopSeatGeofence(): Promise<void> {
  if (Platform.OS !== 'ios') return;
  try {
    await saveSeatGeofenceState(null);
    if (await Location.hasStartedGeofencingAsync(SEAT_GEOFENCE_TASK)) {
      await Location.stopGeofencingAsync(SEAT_GEOFENCE_TASK);
    }
    await notifee.cancelNotification(SEAT_AWAY_NOTIFICATION_ID).catch(() => {});
  } catch (e) {
    console.warn('[SeatGeofence] stop failed:', e);
  }
}

/** 지역 벗어남 알림. 테스트에서 직접 부를 수 있게 export. */
export async function showSeatAwayNotification(
  key: SeatRegionKey,
  session: SeatGeofenceSession,
): Promise<void> {
  try {
    const headline = seatHeadline(session.roomName, session.seatNo);
    const isCampus = key === 'CAMPUS';
    await notifee.displayNotification({
      id: SEAT_AWAY_NOTIFICATION_ID,
      title: isCampus ? '학교를 벗어났어요' : '도서관을 벗어났어요',
      body: isCampus
        ? `${headline} 좌석이 아직 반납되지 않았어요. 지금 반납할까요?`
        : `${headline} 좌석을 이용 중이에요. 다 쓰셨으면 반납해 주세요.`,
      data: { path: '/services/library?tab=my', type: 'library_seat_away' },
      ios: {
        categoryId: SEAT_AWAY_CATEGORY_ID,
        sound: 'default',
        interruptionLevel: isCampus ? 'timeSensitive' : 'active',
      },
    });
  } catch (e) {
    console.warn('[SeatGeofence] 이탈 알림 표시 실패:', e);
  }
}

function regionKeyOf(identifier?: string): SeatRegionKey | null {
  for (const key of Object.keys(SEAT_GEOFENCE_REGIONS) as SeatRegionKey[]) {
    if (SEAT_GEOFENCE_REGIONS[key].identifier === identifier) return key;
  }
  return null;
}

/**
 * 지오펜스 이벤트 처리. 백그라운드 태스크(seatGeofenceTask.ts)에서 호출된다.
 * 알림을 보냈으면 notified 키를, 결과 state의 awayFrom을 함께 돌려준다.
 */
export async function handleSeatGeofenceEvent(
  event: { eventType: Location.GeofencingEventType; region: { identifier?: string } },
  now = Date.now(),
): Promise<{
  session: SeatGeofenceSession;
  awayFrom: SeatAwayFrom;
  notified: SeatRegionKey | null;
} | null> {
  const key = regionKeyOf(event.region?.identifier);
  if (!key) return null;

  const state = await loadSeatGeofenceState();
  if (!state) {
    await stopSeatGeofence();
    return null;
  }
  if (state.session.endTime <= now) {
    await stopSeatGeofence();
    return null;
  }

  let notified: SeatRegionKey | null = null;
  if (event.eventType === Location.GeofencingEventType.Enter) {
    state.inside[key] = true;
    state.seenInside[key] = true;
    if (key === 'LIBRARY') {
      // 도서관은 캠퍼스 안에 있다
      state.inside.CAMPUS = true;
      state.seenInside.CAMPUS = true;
    }
  } else {
    state.inside[key] = false;
    if (key === 'CAMPUS') {
      // 캠퍼스를 벗어나면 도서관도 당연히 밖
      state.inside.LIBRARY = false;
    }
    // 안에서 나간 적이 있는 지역만 알린다 (집에서 시작한 세션의 초기 Exit은 무시)
    if (state.seenInside[key] && !state.notified[key]) {
      state.notified[key] = true;
      if (key === 'CAMPUS') {
        // 캠퍼스를 떠나면 도서관 알림은 더 보내지 않는다
        state.notified.LIBRARY = true;
      }
      notified = key;
    }
  }

  await saveSeatGeofenceState(state);
  if (notified) {
    await showSeatAwayNotification(notified, state.session);
  }
  return { session: state.session, awayFrom: computeAwayFrom(state), notified };
}

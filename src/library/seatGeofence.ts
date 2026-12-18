/**
 * 지오펜스 좌석 감시 (iOS·Android) — 좌석 이용 세션 동안에만 도서관/캠퍼스 지역을 감시하고,
 * 벗어나면 로컬 알림(반납할까요?)을 띄운다.
 *
 * - iOS: CLCircularRegion 감시. 권한은 '항상 허용'이 필요하고, 포그라운드 권한은 여기서 묻지 않는다.
 * - Android: Play Geofencing API. ACCESS_BACKGROUND_LOCATION('항상 허용')이 필요하다. Play 정책상
 *   백그라운드 위치는 요청 전에 앱 안에서 용도를 먼저 알려야 하므로(prominent disclosure),
 *   앱이 켜져 있을 때 한 번만 안내 다이얼로그를 띄운 뒤 권한을 요청한다.
 *
 * 위치 값은 저장하지도 전송하지도 않는다. 오직 지역 안/밖 상태만 SecureStore에 저장한다.
 * 잠긴 상태에서도 백그라운드 태스크가 읽어야 하므로 AFTER_FIRST_UNLOCK 옵션을 쓴다
 * (src/widgets/data/location.ts와 같은 패턴).
 */
import { Alert, AppState, Platform } from 'react-native';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import * as SecureStore from 'expo-secure-store';
import notifee, { AndroidImportance, AndroidVisibility } from '@notifee/react-native';
import { seatHeadline } from './seatSession';
import {
  SEAT_AWAY_CATEGORY_ID,
  SEAT_AWAY_CHANNEL_ID,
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

export { SEAT_AWAY_CATEGORY_ID, SEAT_AWAY_CHANNEL_ID, SEAT_AWAY_NOTIFICATION_ID, SEAT_KEEP_ACTION_ID, SEAT_RETURN_ACTION_ID };

export interface SeatGeofenceSession {
  seatNo: string;
  roomName: string;
  startTime: number;
  endTime: number;
  /** Android 진행 알림을 이탈 상태로 다시 그릴 때 필요한 값 (없어도 됨) */
  seatId?: number;
  roomId?: number;
  totalMinutes?: number;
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
/** Android: 백그라운드 위치 안내 다이얼로그를 이미 보여줬는지 (설치당 한 번) */
const ANDROID_DISCLOSURE_KEY = 'library_seat_geofence_android_disclosed';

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

export type StartSeatGeofenceResult = 'STARTED' | 'NO_PERMISSION' | 'UNSUPPORTED' | 'UNAVAILABLE';

function isSupportedPlatform(): boolean {
  return Platform.OS === 'ios' || Platform.OS === 'android';
}

/** iOS: 포그라운드 권한은 묻지 않고, 앱이 켜져 있으면 '항상 허용'만 요청한다. */
async function ensureIosPermission(): Promise<boolean> {
  const fg = await Location.getForegroundPermissionsAsync();
  if (!fg.granted) return false; // 포그라운드 권한은 여기서 요청하지 않는다
  const bg = await Location.getBackgroundPermissionsAsync();
  if (bg.granted) return true;
  if (bg.canAskAgain && AppState.currentState === 'active') {
    return (await Location.requestBackgroundPermissionsAsync()).granted;
  }
  return false;
}

/** 백그라운드 위치를 왜 쓰는지 먼저 알리는 다이얼로그. 허용을 누르면 true. */
function confirmAndroidDisclosure(): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      '도서관·학교를 벗어나면 알려드릴까요?',
      '좌석을 이용하는 동안 도서관이나 학교를 벗어나면 반납 알림을 보내요. ' +
        '앱을 닫아 둬도 알 수 있도록 위치 권한을 \'항상 허용\'으로 바꿔 주세요.\n\n' +
        '위치는 도서관·학교 안에 있는지만 확인하고 저장하거나 전송하지 않아요. ' +
        '좌석을 반납하면 바로 꺼져요.',
      [
        { text: '나중에', style: 'cancel', onPress: () => resolve(false) },
        { text: '설정하기', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

/**
 * Android: 이미 '항상 허용'이면 바로 true. 아니면 앱이 켜져 있을 때 설치당 한 번만
 * 안내 다이얼로그 → 포그라운드 권한 → 백그라운드 권한 순서로 요청한다
 * (Android 11+는 백그라운드 권한을 설정 화면에서 고르게 된다).
 */
async function ensureAndroidPermission(): Promise<boolean> {
  const fg = await Location.getForegroundPermissionsAsync();
  const bg = await Location.getBackgroundPermissionsAsync();
  if (fg.granted && bg.granted) return true;
  if (AppState.currentState !== 'active') return false;
  if (await SecureStore.getItemAsync(ANDROID_DISCLOSURE_KEY)) return false;
  await SecureStore.setItemAsync(ANDROID_DISCLOSURE_KEY, '1');

  if (!(await confirmAndroidDisclosure())) return false;
  if (!fg.granted) {
    if (!fg.canAskAgain) return false;
    if (!(await Location.requestForegroundPermissionsAsync()).granted) return false;
  }
  return (await Location.requestBackgroundPermissionsAsync()).granted;
}

export async function startSeatGeofence(session: SeatGeofenceSession): Promise<StartSeatGeofenceResult> {
  if (!isSupportedPlatform()) return 'UNSUPPORTED';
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

    const granted =
      Platform.OS === 'android' ? await ensureAndroidPermission() : await ensureIosPermission();
    if (!granted) return 'NO_PERMISSION';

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

/** 세션 종료 시 호출. 절대 throw하지 않는다. */
export async function stopSeatGeofence(): Promise<void> {
  if (!isSupportedPlatform()) return;
  await saveSeatGeofenceState(null);
  try {
    // Android는 백그라운드 위치 권한이 없으면(거부·회수) 조회 자체가 예외를 던진다.
    // 그 경우 OS가 이미 감시를 멈췄으므로 무시하고, 알림 정리는 따로 진행한다.
    if (await Location.hasStartedGeofencingAsync(SEAT_GEOFENCE_TASK)) {
      await Location.stopGeofencingAsync(SEAT_GEOFENCE_TASK);
    }
  } catch (e) {
    console.warn('[SeatGeofence] stop failed:', e);
  }
  await notifee.cancelNotification(SEAT_AWAY_NOTIFICATION_ID).catch(() => {});
}

/** 지역 벗어남 알림. 테스트에서 직접 부를 수 있게 export. */
export async function showSeatAwayNotification(
  key: SeatRegionKey,
  session: SeatGeofenceSession,
): Promise<void> {
  try {
    const headline = seatHeadline(session.roomName, session.seatNo);
    const isCampus = key === 'CAMPUS';
    if (Platform.OS === 'android') {
      await notifee.createChannel({
        id: SEAT_AWAY_CHANNEL_ID,
        name: '좌석 반납 알림',
        description: '좌석 이용 중 도서관·학교를 벗어나면 알려요',
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
      });
    }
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
      android: {
        channelId: SEAT_AWAY_CHANNEL_ID,
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
        autoCancel: true,
        pressAction: { id: 'default', launchActivity: 'default' },
        actions: [
          { title: '반납하기', pressAction: { id: SEAT_RETURN_ACTION_ID } },
          { title: '계속 이용', pressAction: { id: SEAT_KEEP_ACTION_ID } },
        ],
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

type SeatGeofenceEvent = { eventType: Location.GeofencingEventType; region: { identifier?: string } };
type SeatGeofenceEventResult = {
  session: SeatGeofenceSession;
  awayFrom: SeatAwayFrom;
  notified: SeatRegionKey | null;
} | null;

/** 이벤트 처리를 한 줄로 세우는 체인. 상태를 읽고-고치고-쓰는 사이에 다른 이벤트가 끼면 덮어쓴다. */
let eventQueue: Promise<unknown> = Promise.resolve();

/**
 * 지오펜스 이벤트 처리. 백그라운드 태스크(seatGeofenceTask.ts)에서 호출된다.
 * 알림을 보냈으면 notified 키를, 결과 state의 awayFrom을 함께 돌려준다.
 *
 * Android expo-location은 한 번에 바뀐 지역마다 태스크를 따로 실행해서(도서관·학교 Enter가 동시에 옴)
 * 그대로 두면 두 처리가 같은 상태를 읽고 서로의 결과를 덮어쓴다. 그래서 순서대로 처리한다.
 */
export function handleSeatGeofenceEvent(
  event: SeatGeofenceEvent,
  now = Date.now(),
): Promise<SeatGeofenceEventResult> {
  const run = eventQueue.then(() => processSeatGeofenceEvent(event, now));
  eventQueue = run.catch(() => {});
  return run;
}

async function processSeatGeofenceEvent(
  event: SeatGeofenceEvent,
  now: number,
): Promise<SeatGeofenceEventResult> {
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

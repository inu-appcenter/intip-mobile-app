import { describe, it, expect, jest, beforeEach } from '@jest/globals';

// SecureStore 인메모리 구현 (jest.mock 팩토리는 mock 접두어만 참조 가능)
const mockStore = new Map<string, string>();

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active' },
  Alert: { alert: jest.fn() },
}));

jest.mock('expo-location', () => ({
  GeofencingEventType: { Enter: 1, Exit: 2 },
  getForegroundPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
  getBackgroundPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
  requestForegroundPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
  requestBackgroundPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
  startGeofencingAsync: jest.fn(async () => {}),
  stopGeofencingAsync: jest.fn(async () => {}),
  hasStartedGeofencingAsync: jest.fn(async () => false),
}));

jest.mock('expo-task-manager', () => ({
  isAvailableAsync: jest.fn(async () => true),
  defineTask: jest.fn(),
}));

jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  default: {
    displayNotification: jest.fn(async () => {}),
    cancelNotification: jest.fn(async () => {}),
    setNotificationCategories: jest.fn(async () => {}),
    createChannel: jest.fn(async () => 'library_seat_away'),
  },
  AndroidImportance: { HIGH: 4 },
  AndroidVisibility: { PUBLIC: 1 },
}));

jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  getItemAsync: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => {
    mockStore.set(key, value);
  }),
  deleteItemAsync: jest.fn(async (key: string) => {
    mockStore.delete(key);
  }),
}));

import { Alert, AppState, Platform } from 'react-native';
import * as Location from 'expo-location';
import notifee from '@notifee/react-native';
import {
  SEAT_GEOFENCE_REGIONS,
  SEAT_AWAY_NOTIFICATION_ID,
  SEAT_AWAY_CATEGORY_ID,
  SEAT_AWAY_CHANNEL_ID,
  SEAT_RETURN_ACTION_ID,
  SEAT_KEEP_ACTION_ID,
  startSeatGeofence,
  stopSeatGeofence,
  handleSeatGeofenceEvent,
  loadSeatGeofenceState,
  type SeatGeofenceSession,
} from '../seatGeofence';

const mockLocation = Location as unknown as {
  getForegroundPermissionsAsync: jest.Mock<any>;
  getBackgroundPermissionsAsync: jest.Mock<any>;
  requestForegroundPermissionsAsync: jest.Mock<any>;
  requestBackgroundPermissionsAsync: jest.Mock<any>;
  startGeofencingAsync: jest.Mock<any>;
  stopGeofencingAsync: jest.Mock<any>;
  hasStartedGeofencingAsync: jest.Mock<any>;
};

const mockNotifee = notifee as unknown as {
  displayNotification: jest.Mock<any>;
  cancelNotification: jest.Mock<any>;
  setNotificationCategories: jest.Mock<any>;
  createChannel: jest.Mock<any>;
};

const mockAlert = (Alert as unknown as { alert: jest.Mock<any> }).alert;

/** 안내 다이얼로그에서 index번째 버튼을 누른 것처럼 동작 */
function answerDisclosure(buttonIndex: number) {
  mockAlert.mockImplementation(((_t: string, _m: string, buttons: { onPress?: () => void }[]) => {
    buttons[buttonIndex]?.onPress?.();
  }) as any);
}

const NOW = 1_800_000_000_000;
const session: SeatGeofenceSession = {
  seatNo: '112',
  roomName: '제1열람실',
  startTime: NOW,
  endTime: NOW + 2 * 60 * 60 * 1000,
};

const ENTER = 1 as Location.GeofencingEventType;
const EXIT = 2 as Location.GeofencingEventType;

const enter = (key: 'LIBRARY' | 'CAMPUS') => ({
  eventType: ENTER,
  region: { identifier: SEAT_GEOFENCE_REGIONS[key].identifier },
});
const exit = (key: 'LIBRARY' | 'CAMPUS') => ({
  eventType: EXIT,
  region: { identifier: SEAT_GEOFENCE_REGIONS[key].identifier },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  (Platform as any).OS = 'ios';
  (AppState as any).currentState = 'active';
  mockAlert.mockReset();
  mockLocation.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
  mockLocation.requestBackgroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
  mockLocation.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
  mockLocation.getBackgroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
  mockLocation.hasStartedGeofencingAsync.mockResolvedValue(false);
});

describe('startSeatGeofence', () => {
  it('권한이 있으면 두 지역을 모두 등록한다', async () => {
    const result = await startSeatGeofence(session);
    expect(result).toBe('STARTED');
    expect(mockLocation.startGeofencingAsync).toHaveBeenCalledTimes(1);
    const regions = mockLocation.startGeofencingAsync.mock.calls[0][1] as any[];
    expect(regions).toHaveLength(2);
    const library = regions.find((r) => r.identifier === SEAT_GEOFENCE_REGIONS.LIBRARY.identifier);
    const campus = regions.find((r) => r.identifier === SEAT_GEOFENCE_REGIONS.CAMPUS.identifier);
    expect(library.radius).toBe(150);
    expect(campus.radius).toBe(500);
    for (const r of regions) {
      expect(r.notifyOnEnter).toBe(true);
      expect(r.notifyOnExit).toBe(true);
    }
  });

  it('같은 세션이 이미 돌고 있으면 재시작하지 않고 endTime만 갱신한다', async () => {
    await startSeatGeofence(session);
    mockLocation.hasStartedGeofencingAsync.mockResolvedValue(true);
    const extended = { ...session, endTime: session.endTime + 2 * 60 * 60 * 1000 };
    const result = await startSeatGeofence(extended);
    expect(result).toBe('STARTED');
    expect(mockLocation.startGeofencingAsync).toHaveBeenCalledTimes(1);
    const state = await loadSeatGeofenceState();
    expect(state?.session.endTime).toBe(extended.endTime);
  });

  it('다른 좌석이면 플래그를 초기화한다', async () => {
    await startSeatGeofence(session);
    await handleSeatGeofenceEvent(enter('LIBRARY'), NOW + 1000);
    await startSeatGeofence({ ...session, seatNo: '113' });
    const state = await loadSeatGeofenceState();
    expect(state?.session.seatNo).toBe('113');
    expect(state?.seenInside).toEqual({ LIBRARY: false, CAMPUS: false });
    expect(state?.inside).toEqual({ LIBRARY: null, CAMPUS: null });
  });

  it('백그라운드 권한이 없고 다시 물을 수 없으면 NO_PERMISSION', async () => {
    mockLocation.getBackgroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false });
    const result = await startSeatGeofence(session);
    expect(result).toBe('NO_PERMISSION');
    expect(mockLocation.startGeofencingAsync).not.toHaveBeenCalled();
  });
});

describe('handleSeatGeofenceEvent', () => {
  it('처음 본 적 없는 지역의 Exit은 알림을 보내지 않는다', async () => {
    await startSeatGeofence(session);
    const result = await handleSeatGeofenceEvent(exit('LIBRARY'), NOW + 1000);
    expect(result?.notified).toBeNull();
    expect(mockNotifee.displayNotification).not.toHaveBeenCalled();
  });

  it('도서관 Enter 후 Exit이면 알림 한 번, 두 번째 Exit은 알림 없음', async () => {
    await startSeatGeofence(session);
    await handleSeatGeofenceEvent(enter('LIBRARY'), NOW + 1000);
    const r1 = await handleSeatGeofenceEvent(exit('LIBRARY'), NOW + 2000);
    expect(r1?.notified).toBe('LIBRARY');
    expect(r1?.awayFrom).toBe('LIBRARY');
    expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1);
    const n = mockNotifee.displayNotification.mock.calls[0][0] as any;
    expect(n.id).toBe(SEAT_AWAY_NOTIFICATION_ID);
    expect(n.title).toBe('도서관을 벗어났어요');
    expect(n.ios.categoryId).toBe(SEAT_AWAY_CATEGORY_ID);
    const r2 = await handleSeatGeofenceEvent(exit('LIBRARY'), NOW + 3000);
    expect(r2?.notified).toBeNull();
    expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1);
  });

  it('캠퍼스 Exit 후에는 학교 알림, 다시 도서관 Enter 하면 awayFrom null', async () => {
    await startSeatGeofence(session);
    await handleSeatGeofenceEvent(enter('LIBRARY'), NOW + 1000);
    await handleSeatGeofenceEvent(exit('LIBRARY'), NOW + 2000);
    const r = await handleSeatGeofenceEvent(exit('CAMPUS'), NOW + 3000);
    expect(r?.notified).toBe('CAMPUS');
    expect(r?.awayFrom).toBe('CAMPUS');
    expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(2);
    const n = mockNotifee.displayNotification.mock.calls[1][0] as any;
    expect(n.title).toBe('학교를 벗어났어요');
    const r2 = await handleSeatGeofenceEvent(enter('LIBRARY'), NOW + 4000);
    expect(r2?.awayFrom).toBeNull();
    expect(r2?.notified).toBeNull();
    expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(2);
  });

  it('세션 종료 시각이 지나면 알림 없이 멈추고 상태를 지운다', async () => {
    await startSeatGeofence(session);
    // 지오펜스가 실제로 돌고 있는 상태로 표시
    mockLocation.hasStartedGeofencingAsync.mockResolvedValue(true);
    await handleSeatGeofenceEvent(enter('LIBRARY'), NOW + 1000);
    const r = await handleSeatGeofenceEvent(exit('LIBRARY'), session.endTime + 1000);
    expect(r).toBeNull();
    expect(mockNotifee.displayNotification).not.toHaveBeenCalled();
    expect(mockLocation.stopGeofencingAsync).toHaveBeenCalled();
    expect(await loadSeatGeofenceState()).toBeNull();
  });

  it('동시에 온 이벤트도 서로 덮어쓰지 않는다 (Android는 지역마다 태스크를 따로 실행)', async () => {
    await startSeatGeofence(session);
    await Promise.all([
      handleSeatGeofenceEvent(enter('LIBRARY'), NOW + 1000),
      handleSeatGeofenceEvent(enter('CAMPUS'), NOW + 1000),
    ]);
    const state = await loadSeatGeofenceState();
    expect(state?.inside).toEqual({ LIBRARY: true, CAMPUS: true });
    expect(state?.seenInside).toEqual({ LIBRARY: true, CAMPUS: true });
  });

  it('알 수 없는 지역 id는 null', async () => {
    await startSeatGeofence(session);
    const r = await handleSeatGeofenceEvent(
      { eventType: EXIT, region: { identifier: 'unknown-region' } },
      NOW + 1000,
    );
    expect(r).toBeNull();
  });
});

describe('stopSeatGeofence', () => {
  it('상태를 지우고 알림을 취소한다', async () => {
    await startSeatGeofence(session);
    await stopSeatGeofence();
    expect(await loadSeatGeofenceState()).toBeNull();
    expect(mockNotifee.cancelNotification).toHaveBeenCalledWith(SEAT_AWAY_NOTIFICATION_ID);
  });
});

describe('Android', () => {
  beforeEach(() => {
    (Platform as any).OS = 'android';
  });

  it('이미 항상 허용이면 안내 없이 두 지역을 등록한다', async () => {
    const result = await startSeatGeofence(session);
    expect(result).toBe('STARTED');
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockLocation.startGeofencingAsync).toHaveBeenCalledTimes(1);
    expect(mockLocation.startGeofencingAsync.mock.calls[0][1]).toHaveLength(2);
  });

  it('권한이 없으면 안내 다이얼로그 후 포그라운드 → 백그라운드 순서로 요청한다', async () => {
    mockLocation.getForegroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    mockLocation.getBackgroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    answerDisclosure(1);
    const result = await startSeatGeofence(session);
    expect(result).toBe('STARTED');
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockLocation.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(mockLocation.requestBackgroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(mockLocation.requestForegroundPermissionsAsync.mock.invocationCallOrder[0]).toBeLessThan(
      mockLocation.requestBackgroundPermissionsAsync.mock.invocationCallOrder[0],
    );
  });

  it('안내에서 나중에를 누르면 권한을 묻지 않고, 다음 세션에서도 다시 안내하지 않는다', async () => {
    mockLocation.getBackgroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    answerDisclosure(0);
    expect(await startSeatGeofence(session)).toBe('NO_PERMISSION');
    expect(mockLocation.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();

    expect(await startSeatGeofence({ ...session, seatNo: '200' })).toBe('NO_PERMISSION');
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockLocation.startGeofencingAsync).not.toHaveBeenCalled();
  });

  it('앱이 백그라운드면 안내도 요청도 하지 않는다', async () => {
    mockLocation.getBackgroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    (AppState as any).currentState = 'background';
    expect(await startSeatGeofence(session)).toBe('NO_PERMISSION');
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('이탈 알림은 전용 채널과 반납하기·계속 이용 액션으로 띄운다', async () => {
    await startSeatGeofence(session);
    await handleSeatGeofenceEvent(enter('LIBRARY'), NOW + 1000);
    await handleSeatGeofenceEvent(exit('CAMPUS'), NOW + 2000);
    expect(mockNotifee.createChannel).toHaveBeenCalledWith(
      expect.objectContaining({ id: SEAT_AWAY_CHANNEL_ID }),
    );
    const n = mockNotifee.displayNotification.mock.calls[0][0] as any;
    expect(n.title).toBe('학교를 벗어났어요');
    expect(n.android.channelId).toBe(SEAT_AWAY_CHANNEL_ID);
    expect(n.android.actions.map((a: any) => a.pressAction.id)).toEqual([
      SEAT_RETURN_ACTION_ID,
      SEAT_KEEP_ACTION_ID,
    ]);
  });

  it('권한이 없어 감시 조회가 실패해도 상태와 이탈 알림은 정리한다', async () => {
    await startSeatGeofence(session);
    mockLocation.hasStartedGeofencingAsync.mockRejectedValue(
      new Error('Not authorized to use background location services'),
    );
    await stopSeatGeofence();
    expect(await loadSeatGeofenceState()).toBeNull();
    expect(mockNotifee.cancelNotification).toHaveBeenCalledWith(SEAT_AWAY_NOTIFICATION_ID);
  });

  it('stopSeatGeofence는 감시를 멈춘다', async () => {
    mockLocation.hasStartedGeofencingAsync.mockResolvedValue(true);
    await stopSeatGeofence();
    expect(mockLocation.stopGeofencingAsync).toHaveBeenCalled();
  });
});

describe('지원하지 않는 플랫폼은 no-op', () => {
  it('startSeatGeofence는 UNSUPPORTED를 반환하고 아무것도 하지 않는다', async () => {
    (Platform as any).OS = 'web';
    const result = await startSeatGeofence(session);
    expect(result).toBe('UNSUPPORTED');
    expect(mockLocation.startGeofencingAsync).not.toHaveBeenCalled();
    expect(mockStore.size).toBe(0);
    await stopSeatGeofence();
    expect(mockLocation.stopGeofencingAsync).not.toHaveBeenCalled();
  });
});

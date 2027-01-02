import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import {
  LibraryOngoingService,
  getLibraryWatchNotificationIntId,
  LIBRARY_WATCH_INT_ID_MIN,
  LIBRARY_WATCH_INT_ID_RANGE,
} from '../libraryOngoingService';
import { LocalWatchManager, LocalWatchJob } from '../../agent/localWatchManager';
import { IntipAndroidLiveUpdate } from '../../../modules/intip-android-live-update';
import * as SecureStore from 'expo-secure-store';

jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  StyleSheet: { create: (s: unknown) => s },
}));

jest.mock('../../agent/agentActionExecutor', () => ({
  executeAgentAction: jest.fn(),
}));

jest.mock('../seatGeofence', () => ({
  startSeatGeofence: jest.fn(async () => 'STARTED'),
  stopSeatGeofence: jest.fn(async () => {}),
  loadSeatGeofenceState: jest.fn(async () => null),
  computeAwayFrom: jest.fn(() => null),
}));

jest.mock('../backgroundKeepAlive', () => ({
  BackgroundKeepAlive: {
    start: jest.fn(async () => 'none'),
    stop: jest.fn(async () => {}),
  },
}));

jest.mock('../../widgets/LibraryWatchLiveActivity', () => ({
  LibraryWatchLiveActivity: {
    getInstances: jest.fn(() => []),
    start: jest.fn(),
  },
}));

jest.mock('../../widgets/LibrarySeatTimeLiveActivity', () => ({
  LibrarySeatTimeLiveActivity: {
    getInstances: jest.fn(() => []),
    start: jest.fn(),
  },
}));

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => {}),
  deleteItemAsync: jest.fn(async () => {}),
  AFTER_FIRST_UNLOCK: 1,
}));

jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  default: {
    createChannel: jest.fn(async () => {}),
    deleteChannel: jest.fn(async () => {}),
    displayNotification: jest.fn(async () => {}),
    cancelNotification: jest.fn(async () => {}),
    getDisplayedNotifications: jest.fn(async () => []),
    stopForegroundService: jest.fn(async () => {}),
  },
  AndroidCategory: { PROGRESS: 'progress' },
  AndroidImportance: { DEFAULT: 3, HIGH: 4 },
  AndroidStyle: { BIGTEXT: 1 },
  AndroidVisibility: { PUBLIC: 1 },
}));

jest.mock('../../../modules/intip-android-live-update', () => ({
  IntipAndroidLiveUpdate: {
    isSupported: jest.fn(() => true),
    isNativeServiceAvailable: jest.fn(() => true),
    canPostPromoted: jest.fn(() => true),
    getActiveSessionIds: jest.fn(() => []),
    consumeCompletedWatchEvents: jest.fn(() => []),
    startOrUpdateLiveUpdate: jest.fn(() => ({ success: true, promotable: true })),
    stopLiveUpdate: jest.fn(() => true),
  },
}));

const mockLiveUpdate = IntipAndroidLiveUpdate as unknown as {
  isNativeServiceAvailable: jest.Mock<any>;
  getActiveSessionIds: jest.Mock<any>;
  consumeCompletedWatchEvents: jest.Mock<any>;
  startOrUpdateLiveUpdate: jest.Mock<any>;
  stopLiveUpdate: jest.Mock<any>;
};

const mockSecureStore = SecureStore as unknown as {
  getItemAsync: jest.Mock<any>;
  setItemAsync: jest.Mock<any>;
};

describe('LibraryOngoingService & LocalWatchManager (Android Native Multi-Session)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLiveUpdate.isNativeServiceAvailable.mockReturnValue(true);
  });

  it('maps library watch jobIds into 2100..2999 range without colliding with timetable (1001)', () => {
    const id1 = getLibraryWatchNotificationIntId('watch_seat_1_43_1700000000000');
    const id2 = getLibraryWatchNotificationIntId('watch_study_9_15_1700000000001');
    expect(id1).toBeGreaterThanOrEqual(LIBRARY_WATCH_INT_ID_MIN);
    expect(id1).toBeLessThan(LIBRARY_WATCH_INT_ID_MIN + LIBRARY_WATCH_INT_ID_RANGE);
    expect(id2).toBeGreaterThanOrEqual(LIBRARY_WATCH_INT_ID_MIN);
    expect(id2).toBeLessThan(LIBRARY_WATCH_INT_ID_MIN + LIBRARY_WATCH_INT_ID_RANGE);
    expect(id1).not.toBe(1001);
    expect(id2).not.toBe(1001);
  });

  it('renders library watch via IntipAndroidLiveUpdate with LIBRARY_WATCH sessionType and authToken', async () => {
    const now = Date.now();
    const job: LocalWatchJob = {
      id: 'watch_seat_1_43_1700000000000',
      type: 'SPECIFIC_SEAT_SNIPER',
      title: '제1열람실 43번 좌석 빈자리 감시',
      targetName: '제1열람실 43번',
      roomId: 1,
      roomName: '제1열람실',
      seatId: 105,
      seatNo: '43',
      createdAt: now,
      expiresAt: now + 90 * 60 * 1000,
      status: 'ACTIVE',
    };

    await LibraryOngoingService.renderWatchActivity(job, 1, 1, 'test-pyxis-token');

    expect(mockLiveUpdate.startOrUpdateLiveUpdate).toHaveBeenCalledTimes(1);
    const call = mockLiveUpdate.startOrUpdateLiveUpdate.mock.calls[0][0] as any;
    expect(call.id).toBe(getLibraryWatchNotificationIntId(job.id));
    expect(call.id).not.toBe(1001);
    expect(call.sessionType).toBe('LIBRARY_WATCH');
    expect(call.watchType).toBe('SPECIFIC_SEAT_SNIPER');
    expect(call.roomId).toBe(1);
    expect(call.seatId).toBe(105);
    expect(call.seatNo).toBe('43');
    expect(call.authToken).toBe('test-pyxis-token');
    expect(call.shortCriticalText.length).toBeLessThanOrEqual(7);
  });

  it('좌석 세션: 지오펜스를 시작하고, 이탈 상태면 진행 알림에 이탈 문구를 넣는다', async () => {
    const geo = jest.requireMock('../seatGeofence') as {
      startSeatGeofence: jest.Mock<any>;
      loadSeatGeofenceState: jest.Mock<any>;
      computeAwayFrom: jest.Mock<any>;
    };
    const now = Date.now();
    const seat = { seatId: 7, seatNo: '112', roomName: '제1열람실', roomId: 1, startTime: now, endTime: now + 3600_000 };

    await LibraryOngoingService.renderActiveSeatSession(seat);
    expect(geo.startSeatGeofence).toHaveBeenCalledWith(
      expect.objectContaining({ seatNo: '112', roomName: '제1열람실', seatId: 7, roomId: 1 }),
    );
    let call = mockLiveUpdate.startOrUpdateLiveUpdate.mock.calls[0][0] as any;
    expect(call.details).toBe('퇴실 전 연장 또는 반납할 수 있어요');

    geo.loadSeatGeofenceState.mockResolvedValueOnce({ session: { seatNo: '112', roomName: '제1열람실' } });
    geo.computeAwayFrom.mockReturnValueOnce('CAMPUS');
    await LibraryOngoingService.updateSeatAway(seat, 'CAMPUS');
    call = mockLiveUpdate.startOrUpdateLiveUpdate.mock.calls[1][0] as any;
    expect(call.details).toBe('학교 밖이에요 · 반납을 잊지 마세요');
    expect(call.text).toContain('학교 밖이에요');
  });

  it('cancels only the specific library watch ID and never touches timetable ID 1001', async () => {
    const jobId = 'watch_seat_1_43_1700000000000';
    await LibraryOngoingService.cancelWatchActivity(jobId);

    expect(mockLiveUpdate.stopLiveUpdate).toHaveBeenCalledTimes(1);
    expect(mockLiveUpdate.stopLiveUpdate).toHaveBeenCalledWith(
      getLibraryWatchNotificationIntId(jobId),
    );
    expect(mockLiveUpdate.stopLiveUpdate).not.toHaveBeenCalledWith(1001);
  });

  it('reconciles native completed watch events in LocalWatchManager.getJobs()', async () => {
    const now = Date.now();
    const storedJobs: LocalWatchJob[] = [
      {
        id: 'watch_seat_1_43_1',
        type: 'SPECIFIC_SEAT_SNIPER',
        title: '제1열람실 43번',
        targetName: '제1열람실 43번',
        roomId: 1,
        seatNo: '43',
        createdAt: now - 60000,
        expiresAt: now + 600000,
        status: 'ACTIVE',
      },
      {
        id: 'watch_study_9_15_2',
        type: 'STUDY_ROOM_SNIPER',
        title: '205호 15:00',
        targetName: '205호 (15시)',
        targetId: 9,
        targetHour: 15,
        createdAt: now - 60000,
        expiresAt: now + 600000,
        status: 'ACTIVE',
      },
    ];
    mockSecureStore.getItemAsync.mockResolvedValueOnce(JSON.stringify(storedJobs));
    mockLiveUpdate.consumeCompletedWatchEvents.mockReturnValueOnce([
      { jobId: 'watch_seat_1_43_1', status: 'NOTIFIED', timestamp: now },
      { jobId: 'watch_study_9_15_2', status: 'CANCELLED', timestamp: now },
    ]);

    const result = await LocalWatchManager.getJobs();

    expect(result[0].status).toBe('NOTIFIED');
    expect(result[1].status).toBe('CANCELLED');
    expect(mockSecureStore.setItemAsync).toHaveBeenCalledTimes(1);
  });
});

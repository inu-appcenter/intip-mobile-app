import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

// SecureStore: 메모리 저장소. 실제 네이티브 호출처럼 매번 한 틱 양보한다.
const mockStore = new Map<string, string>();
const mockYield = () => new Promise<void>((r) => setTimeout(r, 0));
jest.mock('expo-secure-store', () => ({
  getItemAsync: async (k: string) => {
    await mockYield();
    return mockStore.get(k) ?? null;
  },
  setItemAsync: async (k: string, v: string) => {
    await mockYield();
    mockStore.set(k, v);
  },
}));

// displayNotification이 끝나지 않은 채로 멈춰 있게 해서, 그 사이에 취소·등록을 끼워 넣는다.
let mockReleaseNotification: () => void = () => {};
const mockFinishWatchActivity = jest.fn(async () => {});
const mockDisplayNotification = jest.fn(
  () =>
    new Promise<void>((r) => {
      mockReleaseNotification = r;
    })
);
jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  default: {
    displayNotification: () => mockDisplayNotification(),
    cancelNotification: async () => {},
    createChannel: async () => {},
  },
  AndroidImportance: { HIGH: 4 },
  TriggerType: {},
}));
jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
}));
jest.mock('../agentActionExecutor', () => ({
  // 공개 열람실 API: room 1은 빈자리 있음, room 2는 만석
  executeAgentAction: async () => ({
    success: true,
    data: [
      { id: 1, availableSeats: 3 },
      { id: 2, availableSeats: 0 },
    ],
  }),
}));
jest.mock('../libraryTools', () => ({ LibraryAgentTools: { getReadingRooms: () => ({}) } }));
jest.mock('../../library/libraryOngoingService', () => ({
  LibraryOngoingService: {
    finishWatchActivity: () => mockFinishWatchActivity(),
    renderWatchActivity: async () => {},
    cancelWatchActivity: async () => {},
    dismissLingeringWatchActivities: async () => {},
  },
}));
jest.mock('../../library/backgroundKeepAlive', () => ({
  BackgroundKeepAlive: { start: async () => 'NOT_NEEDED', stop: async () => {} },
}));

import { LocalWatchManager, LocalWatchJob } from '../localWatchManager';

function roomJob(id: string, roomId: number): LocalWatchJob {
  const now = Date.now();
  return {
    id,
    type: 'ROOM_ANY_SEAT',
    title: id,
    targetName: id,
    targetId: roomId,
    roomId,
    createdAt: now,
    expiresAt: now + 60 * 60 * 1000,
    status: 'ACTIVE',
  };
}

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 100 && !cond(); i++) await mockYield();
  expect(cond()).toBe(true);
}

describe('LocalWatchManager 저장소 직렬화', () => {
  beforeEach(() => {
    mockStore.clear();
    mockDisplayNotification.mockClear();
    mockFinishWatchActivity.mockClear();
  });

  afterEach(() => {
    LocalWatchManager.stopScheduler();
  });

  it('빈자리 알림을 띄우는 도중 취소한 다른 감시가 tick 저장으로 되살아나지 않는다', async () => {
    await LocalWatchManager.saveJobs([roomJob('found', 1), roomJob('waiting', 2)]);

    const ticking = LocalWatchManager.tick({ force: true });
    await waitFor(() => mockDisplayNotification.mock.calls.length > 0);

    // 알림 표시가 끝나기 전에 사용자가 'waiting' 감시를 취소
    await LocalWatchManager.cancelJob('waiting');
    mockReleaseNotification();
    await ticking;

    const jobs = await LocalWatchManager.getJobs();
    expect(jobs.find((j) => j.id === 'found')?.status).toBe('NOTIFIED');
    expect(jobs.find((j) => j.id === 'waiting')?.status).toBe('CANCELLED');
  });

  it('tick 도중 새로 등록한 감시가 tick 저장으로 사라지지 않는다', async () => {
    await LocalWatchManager.saveJobs([roomJob('found', 1)]);

    const ticking = LocalWatchManager.tick({ force: true });
    await waitFor(() => mockDisplayNotification.mock.calls.length > 0);

    await LocalWatchManager.registerRoomAnySeat({ roomId: 2, roomName: '제1열람실' });
    mockReleaseNotification();
    await ticking;

    const jobs = await LocalWatchManager.getJobs();
    expect(jobs.some((j) => j.type === 'ROOM_ANY_SEAT' && j.roomId === 2 && j.status === 'ACTIVE')).toBe(true);
  });

  it('Live Activity 종료가 멈춰 있어도 찾은 자리의 알림은 모두 먼저 뜬다', async () => {
    let releaseFinish: () => void = () => {};
    mockFinishWatchActivity.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          releaseFinish = r;
        })
    );
    mockDisplayNotification.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {});
    await LocalWatchManager.saveJobs([roomJob('found-1', 1), roomJob('found-2', 1)]);

    const ticking = LocalWatchManager.tick({ force: true });
    await waitFor(() => mockFinishWatchActivity.mock.calls.length > 0);
    const notifiedBeforeFinish = mockDisplayNotification.mock.calls.length;

    releaseFinish();
    await ticking;
    expect(notifiedBeforeFinish).toBe(2);
    expect(mockFinishWatchActivity).toHaveBeenCalledTimes(2);
  });

  it('동시에 들어온 updateJob 두 개가 서로를 덮어쓰지 않는다', async () => {
    await LocalWatchManager.saveJobs([roomJob('a', 2)]);
    await Promise.all([
      LocalWatchManager.updateJob('a', { checkCount: 7 }),
      LocalWatchManager.updateJob('a', { keepAliveMode: 'ALWAYS' }),
    ]);
    const [a] = await LocalWatchManager.getJobs();
    expect(a.checkCount).toBe(7);
    expect(a.keepAliveMode).toBe('ALWAYS');
  });
});

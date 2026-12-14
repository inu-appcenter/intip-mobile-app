import { describe, test, expect, jest, beforeEach } from '@jest/globals';
const mockTriggers = new Map<string, { notification: any; trigger: any }>();

jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  default: {
    createChannel: jest.fn(async () => {}),
    createTriggerNotification: jest.fn(async (notification: any, trigger: any) => {
      mockTriggers.set(notification.id, { notification, trigger });
    }),
    getTriggerNotifications: jest.fn(async () => [...mockTriggers.values()]),
    getTriggerNotificationIds: jest.fn(async () => [...mockTriggers.keys()]),
    cancelTriggerNotifications: jest.fn(async (ids: string[]) => ids.forEach((id) => mockTriggers.delete(id))),
    getNotificationSettings: jest.fn(async () => ({ android: { alarm: 1 } })),
  },
  AndroidImportance: { HIGH: 4 },
  AndroidNotificationSetting: { NOT_SUPPORTED: -1, DISABLED: 0, ENABLED: 1 },
  AlarmType: { SET_AND_ALLOW_WHILE_IDLE: 1, SET_EXACT_AND_ALLOW_WHILE_IDLE: 3 },
  TriggerType: { TIMESTAMP: 0 },
}));
jest.mock('expo-background-task', () => ({
  getStatusAsync: jest.fn(async () => 2),
  registerTaskAsync: jest.fn(async () => {}),
  unregisterTaskAsync: jest.fn(async () => {}),
  BackgroundTaskStatus: { Restricted: 1, Available: 2 },
}));
jest.mock('expo-task-manager', () => ({ isTaskRegisteredAsync: jest.fn(async () => false) }));
jest.mock('react-native', () => ({ Platform: { OS: 'android' }, AppState: { addEventListener: jest.fn() } }));
jest.mock('../../agent/agentActionExecutor', () => ({ executeAgentAction: jest.fn() }));
jest.mock('../../agent/lmsAuthService', () => ({ LmsAuthService: { getCredentials: jest.fn(async () => null) } }));
jest.mock('../../agent/libraryAuthService', () => ({ LibraryAuthService: { getCredentials: jest.fn(async () => null) } }));

const mockCacheEntries: Record<string, any> = {};
jest.mock('../../agent/scrapeCache', () => ({
  ScrapeCache: {
    latestByRule: jest.fn(async (rule: string) => mockCacheEntries[rule] ?? null),
    subscribe: jest.fn(),
  },
}));

import * as SecureStore from 'expo-secure-store';
import notifee from '@notifee/react-native';
import {
  DEFAULT_DEADLINE_REMINDER_SETTINGS as DEFAULTS,
  DeadlineReminderScheduler,
  formatLead,
  lmsCoverage,
  parseLibraryTime,
  planLmsReminders,
  planRoomReminders,
} from '../deadlineReminderScheduler';

const NOW = Date.UTC(2026, 10, 25, 3, 0, 0); // 2026-11-25 12:00 KST
const H = 3600 * 1000;
const sec = (ms: number) => Math.floor(ms / 1000);

const ev = (id: number, dueMs: number, extra: any = {}) => ({
  id,
  name: `item ${id}`,
  activityname: `활동 ${id}`,
  modulename: 'assign',
  timesort: sec(dueMs),
  course: { id: 10, fullname: '음성인식개론' },
  instance: 99,
  ...extra,
});

beforeEach(() => {
  mockTriggers.clear();
  for (const k of Object.keys(mockCacheEntries)) delete mockCacheEntries[k];
  DeadlineReminderScheduler.__resetForTests();
});

describe('planLmsReminders', () => {
  test('one reminder per offset that is still in the future', () => {
    const plans = planLmsReminders([ev(1, NOW + 30 * H)], DEFAULTS, NOW);
    expect(plans.map((p) => p.id)).toEqual(['dlr_lms_1_1440', 'dlr_lms_1_60']);
    expect(plans[0].fireAt).toBe(NOW + 6 * H);
    expect(plans[0].title).toBe('📝 과제 마감 1일 전');
    expect(plans[0].body).toContain('[음성인식개론] 활동 1');
    expect(plans[0].data).toMatchObject({ path: '/services/lms', courseId: '10', eventId: '1' });
  });

  test('skips past deadlines, passed offsets and non-actionable events', () => {
    const plans = planLmsReminders(
      [ev(1, NOW - H), ev(2, NOW + 2 * H), ev(3, NOW + 48 * H, { action: { actionable: false } })],
      DEFAULTS,
      NOW
    );
    expect(plans.map((p) => p.id)).toEqual(['dlr_lms_2_60']);
  });

  test('labels quizzes and lecture videos', () => {
    const [q] = planLmsReminders([ev(1, NOW + 5 * H, { modulename: 'quiz' })], DEFAULTS, NOW);
    const [v] = planLmsReminders([ev(2, NOW + 5 * H, { modulename: 'vod' })], DEFAULTS, NOW);
    expect(q.title).toContain('퀴즈');
    expect(v.title).toContain('동영상 학습');
  });

  test('disabled settings plan nothing', () => {
    expect(planLmsReminders([ev(1, NOW + 30 * H)], { ...DEFAULTS, enabled: false }, NOW)).toEqual([]);
  });
});

describe('planRoomReminders', () => {
  test('reminds before a study-room reservation begins, skipping seats and cancelled ones', () => {
    const plans = planRoomReminders(
      [
        { id: 7, room: { id: 3, name: '그룹스터디실 3' }, beginTime: '2026-11-25 15:00:00', endTime: '2026-11-25 17:00:00' },
        { id: 8, room: { name: '제1열람실' }, beginTime: '2026-11-25 15:00:00' },
        { id: 9, room: { name: '세미나실' }, beginTime: '2026-11-25 16:00:00', state: { name: '예약취소' } },
        { id: 10, room: { name: '세미나실' }, beginTime: '2026-11-25 11:00:00' },
      ],
      DEFAULTS,
      NOW
    );
    expect(plans).toHaveLength(1);
    expect(plans[0].id).toBe('dlr_room_7');
    expect(plans[0].fireAt).toBe(Date.UTC(2026, 10, 25, 5, 50)); // 14:50 KST
    expect(plans[0].body).toContain('~17:00');
    expect(plans[0].data.path).toBe('/services/library?tab=study&roomId=3');
  });
});

test('parseLibraryTime treats zone-less times as KST', () => {
  expect(parseLibraryTime('2026-11-25 15:00:00')).toBe(Date.UTC(2026, 10, 25, 6, 0));
  expect(parseLibraryTime('2026-11-25T15:00')).toBe(Date.UTC(2026, 10, 25, 6, 0));
  expect(parseLibraryTime('')).toBeNull();
});

test('formatLead', () => {
  expect(formatLead(1440)).toBe('1일');
  expect(formatLead(180)).toBe('3시간');
  expect(formatLead(90)).toBe('1시간 30분');
  expect(formatLead(10)).toBe('10분');
});

test('lmsCoverage stops at the last event when the response hit the limit', () => {
  const entry: any = {
    cachedAt: NOW,
    params: { timesortfrom: String(sec(NOW)), timesortto: String(sec(NOW + 300 * H)), limitnum: '2' },
    data: { events: [ev(1, NOW + H), ev(2, NOW + 5 * H)] },
  };
  expect(lmsCoverage(entry)).toEqual({ fromSec: sec(NOW), toSec: sec(NOW + 5 * H) });
});

describe('syncFromCache', () => {
  const lmsEntry = (events: any[], limit = 50) => ({
    rule: 'lms.upcoming',
    cachedAt: NOW,
    params: { timesortfrom: String(sec(NOW - 48 * H)), timesortto: String(sec(NOW + 14 * 24 * H)), limitnum: String(limit) },
    data: { events },
  });

  test('schedules reminders and cancels ones whose deadline vanished (submitted)', async () => {
    mockCacheEntries['lms.upcoming'] = lmsEntry([ev(1, NOW + 30 * H), ev(2, NOW + 50 * H)]);
    await DeadlineReminderScheduler.syncFromCache(NOW);
    expect([...mockTriggers.keys()].sort()).toEqual(['dlr_lms_1_1440', 'dlr_lms_1_60', 'dlr_lms_2_1440', 'dlr_lms_2_60']);
    expect(mockTriggers.get('dlr_lms_1_60')!.trigger).toMatchObject({
      timestamp: NOW + 29 * H,
      alarmManager: { type: 3 }, // 정확 알람 권한 있음 → SET_EXACT_AND_ALLOW_WHILE_IDLE
    });

    mockCacheEntries['lms.upcoming'] = lmsEntry([ev(2, NOW + 50 * H)]);
    await DeadlineReminderScheduler.syncFromCache(NOW);
    expect([...mockTriggers.keys()].sort()).toEqual(['dlr_lms_2_1440', 'dlr_lms_2_60']);
  });

  test('without the Android exact-alarm permission, falls back to an inexact idle alarm and softer wording', async () => {
    (notifee.getNotificationSettings as jest.Mock<any>).mockResolvedValueOnce({ android: { alarm: 0 } });
    mockCacheEntries['lms.upcoming'] = (lmsEntry([ev(1, NOW + 30 * H)]));
    await DeadlineReminderScheduler.syncFromCache(NOW);
    const t = mockTriggers.get('dlr_lms_1_60')!;
    expect(t.trigger.alarmManager).toEqual({ type: 1 });
    expect(t.notification.title).toBe('📝 과제 마감 임박');
  });

  test('keeps reminders beyond what a truncated response covers', async () => {
    mockCacheEntries['lms.upcoming'] = lmsEntry([ev(1, NOW + 30 * H), ev(2, NOW + 100 * H)]);
    await DeadlineReminderScheduler.syncFromCache(NOW);
    // AI 컨텍스트 등이 limit 1로 받아온 응답 → 이벤트 2는 범위 밖이라 그대로 둬야 한다
    mockCacheEntries['lms.upcoming'] = lmsEntry([ev(1, NOW + 30 * H)], 1);
    await DeadlineReminderScheduler.syncFromCache(NOW);
    expect(mockTriggers.has('dlr_lms_2_60')).toBe(true);
  });

  test('leaves unrelated trigger notifications alone and clears ours when disabled', async () => {
    mockTriggers.set('timetable_nowbar_trigger', { notification: { id: 'timetable_nowbar_trigger' }, trigger: {} });
    mockCacheEntries['lms.upcoming'] = lmsEntry([ev(1, NOW + 30 * H)]);
    await DeadlineReminderScheduler.syncFromCache(NOW);
    expect(mockTriggers.size).toBe(3);

    (SecureStore.getItemAsync as jest.Mock<any>).mockResolvedValueOnce(JSON.stringify({ enabled: false }));
    await DeadlineReminderScheduler.syncFromCache(NOW);
    expect([...mockTriggers.keys()]).toEqual(['timetable_nowbar_trigger']);
  });
});

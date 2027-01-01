/**
 * Regression guard for the stale Android group summary: dismissing a room's
 * last message must take the hand-posted `summary:<roomId>` notification with
 * it, or the tray keeps showing "새로운 메시지가 있습니다." for a room with
 * nothing left in it.
 */
import { beforeEach, expect, it, jest } from '@jest/globals';
import { GROUP_SUMMARY_ID_PREFIX } from '../pendingIntent';
import {
  CHAT_ROOMS_SUMMARY_ID,
  chatRoomNotificationId,
} from '../chatNotification';

// `StyleSheet` is here only because the module graph now reaches the hidden
// scraper WebView (messaging -> localWatchManager -> agentActionExecutor), and
// its stylesheet is built at import time.
jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  StyleSheet: { create: (styles: unknown) => styles },
}));

const mockDisplayed: { id: string; notification: { data?: Record<string, unknown> } }[] = [];
const mockCancel = jest.fn(async () => {});
const mockDisplay = jest.fn(async (_n: unknown) => {});
const mockOnBackgroundEvent = jest.fn();

jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  AndroidGroupAlertBehavior: { CHILDREN: 1 },
  AndroidImportance: { HIGH: 4, LOW: 2, MIN: 1 },
  AndroidStyle: { MESSAGING: 3 },
  EventType: { PRESS: 1, DISMISSED: 0 },
  default: {
    createChannel: jest.fn(async () => {}),
    deleteChannel: jest.fn(async () => {}),
    displayNotification: mockDisplay,
    getDisplayedNotifications: jest.fn(async () => mockDisplayed),
    cancelDisplayedNotifications: mockCancel,
    onBackgroundEvent: (cb: unknown) => mockOnBackgroundEvent(cb),
    onForegroundEvent: jest.fn(() => () => {}),
    getInitialNotification: jest.fn(async () => null),
    registerForegroundService: jest.fn(),
  },
}));

jest.mock('@react-native-firebase/messaging', () => {
  const api = { setBackgroundMessageHandler: jest.fn(), onTokenRefresh: jest.fn() };
  const messaging = () => api;
  messaging.AuthorizationStatus = { AUTHORIZED: 1, PROVISIONAL: 2 };
  return { __esModule: true, default: messaging };
});

jest.mock('../fcmTokenSync', () => ({ registerFcmTokenRotationListener: jest.fn() }));
// The background handler also refreshes the widgets; their module graph ends in
// native widget modules this test has no use for.
jest.mock('../../widgets/refresh', () => ({ refreshAllWidgetsIfStale: jest.fn(async () => false) }));
jest.mock('../../native/permissions', () => ({ ensureAndroidPostNotifications: jest.fn() }));
jest.mock('../../reminders/deadlineReminderScheduler', () => ({
  DeadlineReminderScheduler: { refreshIfStale: jest.fn(async () => false) },
  BACKGROUND_REFRESH_MIN_MS: 0,
}));
jest.mock('../../library/libraryOngoingService', () => ({
  LibraryOngoingService: {
    cancelActiveSeatSession: jest.fn(),
    handleQuickExtend: jest.fn(),
    handleQuickReturn: jest.fn(),
    cancelWatchActivity: jest.fn(),
    renderWatchActivity: jest.fn(),
  },
  LIBRARY_WATCH_NOTIFICATION_ID: 'library_watch_ongoing',
  LIBRARY_SEAT_SESSION_NOTIFICATION_ID: 'library_seat_session_ongoing',
}));
jest.mock('../../lms/lmsOngoingService', () => ({
  LmsOngoingService: { cancel: jest.fn() },
  LMS_DEADLINE_NOTIFICATION_ID: 'lms_deadline_ongoing',
}));
jest.mock('../../agent/localWatchManager', () => ({
  LocalWatchManager: { getJobs: jest.fn(async () => []), cancelJob: jest.fn() },
}));
jest.mock('../../timetable/timetableScheduler', () => ({
  TimetableScheduler: { syncSchedule: jest.fn() },
  getCurrentActivityState: jest.fn(),
  TIMETABLE_TRIGGER_NOTIFICATION_ID: 'timetable_nowbar_trigger',
}));
jest.mock('../../timetable/timetableNowBarService', () => ({
  TimetableNowBarService: { renderActivity: jest.fn(), cancel: jest.fn() },
  TIMETABLE_ONGOING_NOTIFICATION_ID: 'timetable_ongoing_activity',
  TIMETABLE_CHANNEL_ID: 'live_update_nowbar',
}));

const ROOM = '42';
const data = { type: 'CHAT', chatRoomId: ROOM, chatRoomName: '테스트방', messageText: '안녕' };
const summaryId = `${GROUP_SUMMARY_ID_PREFIX}${ROOM}`;

/** The registered background handler, invoked with a DISMISSED event. */
async function dismiss(): Promise<void> {
  // require, not import: the module registers its handlers at import time and
  // each case needs a fresh registration after `jest.resetModules()`.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { registerBackgroundHandlers } = require('../messaging') as typeof import('../messaging');
  registerBackgroundHandlers();
  const handler = mockOnBackgroundEvent.mock.calls[0][0] as (event: unknown) => Promise<void>;
  await handler({ type: 0, detail: { notification: { id: 'msg-1', data } } });
}

beforeEach(() => {
  jest.resetModules();
  mockDisplayed.length = 0;
  mockCancel.mockClear();
  mockDisplay.mockClear();
  mockOnBackgroundEvent.mockClear();
});

it('cancels the leftover summary once the last child is dismissed', async () => {
  mockDisplayed.push({ id: summaryId, notification: { data } });
  await dismiss();
  expect(mockCancel).toHaveBeenCalledWith([summaryId]);
});

it('keeps the summary while other messages in the room are still showing', async () => {
  mockDisplayed.push({ id: summaryId, notification: { data } }, { id: 'msg-2', notification: { data } });
  await dismiss();
  expect(mockCancel).not.toHaveBeenCalled();
});

/** Deliver a data-only chat push through the background message handler. */
async function receive(messageId: string): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { registerBackgroundHandlers } = require('../messaging') as typeof import('../messaging');
  registerBackgroundHandlers();
  const messagingMock = jest.requireMock('@react-native-firebase/messaging') as {
    default: () => { setBackgroundMessageHandler: { mock: { calls: [(m: unknown) => Promise<void>][] } } };
  };
  const handler = messagingMock.default().setBackgroundMessageHandler.mock.calls[0][0];
  await handler({ messageId, data });
}

/** Ids passed to displayNotification, in call order. */
const displayedIds = () =>
  mockDisplay.mock.calls.map(([n]) => (n as { id: string }).id);

it('updates a single room notification id for consecutive messages in the same room', async () => {
  await receive('msg-1');
  expect(displayedIds()).toEqual([chatRoomNotificationId(ROOM)]);

  mockDisplay.mockClear();
  mockDisplayed.push({
    id: chatRoomNotificationId(ROOM),
    notification: { data },
  });
  await receive('msg-2');
  expect(displayedIds()).toEqual([chatRoomNotificationId(ROOM)]);
});

it('posts the shared chat_rooms summary once a second chat room has an unread notification', async () => {
  mockDisplayed.push({
    id: chatRoomNotificationId('99'),
    notification: { data: { type: 'CHAT', chatRoomId: '99', chatRoomName: '다른방', messageText: '하이' } },
  });
  await receive('msg-2');
  expect(displayedIds()).toEqual([chatRoomNotificationId(ROOM), CHAT_ROOMS_SUMMARY_ID]);
});

it('sweeps a legacy per-room summary left over from an earlier build', async () => {
  mockDisplayed.push({ id: summaryId, notification: { data } });
  await receive('msg-9');
  expect(mockCancel).toHaveBeenCalledWith([summaryId]);
});

/** Deliver an arbitrary RemoteMessage through the background message handler. */
async function receiveRaw(message: unknown): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { registerBackgroundHandlers } = require('../messaging') as typeof import('../messaging');
  registerBackgroundHandlers();
  const messagingMock = jest.requireMock('@react-native-firebase/messaging') as {
    default: () => { setBackgroundMessageHandler: { mock: { calls: [(m: unknown) => Promise<void>][] } } };
  };
  await messagingMock.default().setBackgroundMessageHandler.mock.calls[0][0](message);
}

// What RNFirebase forwards when the user swipes away a notification the FCM
// SDK displayed itself: a RECEIVE broadcast with no message in it.
it('ignores the empty message FCM sends for a dismissed notification', async () => {
  await receiveRaw({ data: {} });
  await receiveRaw({});
  expect(mockDisplay).not.toHaveBeenCalled();
});

it('still shows a data-only general push that has text', async () => {
  await receiveRaw({ messageId: 'gen-1', data: { title: '공지', body: '내용' } });
  expect(displayedIds()).toEqual(['gen-1']);
});

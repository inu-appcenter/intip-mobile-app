import { describe, expect, it, jest } from '@jest/globals';
import { AndroidStyle } from '@notifee/react-native';
import {
  CHAT_CHANNEL_ID,
  CHAT_COUNT_DATA_KEY,
  CHAT_HISTORY_DATA_KEY,
  CHAT_MUTED_CHANNEL_ID,
  CHAT_ROOMS_GROUP_ID,
  MAX_HISTORY_MESSAGES,
  appendChatHistory,
  buildChatNotificationRequest,
  chatRoomNotificationId,
  parseChatPayload,
} from '../chatNotification';
import { isDuplicate, __resetForTests } from '../pendingIntent';

jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
}));

jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  default: {
    getDisplayedNotifications: jest.fn(async () => []),
    displayNotification: jest.fn(async () => {}),
    cancelDisplayedNotifications: jest.fn(async () => {}),
  },
  AndroidGroupAlertBehavior: { CHILDREN: 1 },
  AndroidStyle: { MESSAGING: 3 },
}));

describe('chatNotification', () => {
  it('builds a 1:1 MessagingStyle notification without subText for the first message', () => {
    const parsed = parseChatPayload(
      {
        data: {
          type: 'CHAT',
          chatRoomId: '10',
          chatRoomName: '민수',
          senderName: '민수',
          rawMessage: '안녕하세요',
          messageText: '안녕하세요',
          isGroup: 'false',
          muted: 'false',
          sentAt: '1700000000000',
        },
      },
      '10'
    );

    const req = buildChatNotificationRequest(parsed);
    expect(req.id).toBe(chatRoomNotificationId('10'));
    expect(req.android?.channelId).toBe(CHAT_CHANNEL_ID);
    expect(req.android?.groupId).toBe(CHAT_ROOMS_GROUP_ID);
    expect(req.subtitle).toBeUndefined();
    expect(req.android?.style).toEqual({
      type: AndroidStyle.MESSAGING,
      person: { name: '나' },
      group: false,
      messages: [
        {
          text: '안녕하세요',
          timestamp: 1700000000000,
          person: { name: '민수' },
        },
      ],
    });
    expect(req.ios).toEqual({
      threadId: '10',
      sound: 'default',
      interruptionLevel: 'active',
    });
  });

  it('accumulates group messages up to 10 while keeping total count in subText', () => {
    let prevData: Record<string, unknown> | undefined;
    let lastReq;
    for (let i = 1; i <= 11; i++) {
      const parsed = parseChatPayload(
        {
          data: {
            type: 'CHAT',
            chatRoomId: '99',
            chatRoomName: '캡스톤 팀방',
            senderName: `멤버${i}`,
            rawMessage: `메시지 ${i}`,
            messageText: `멤버${i}: 메시지 ${i}`,
            isGroup: 'true',
            muted: 'false',
            sentAt: String(1700000000000 + i),
          },
        },
        '99'
      );
      lastReq = buildChatNotificationRequest(parsed, prevData);
      prevData = lastReq.data as Record<string, unknown>;
    }

    const style = lastReq?.android?.style as {
      group: boolean;
      title: string;
      messages: { text: string; person: { name: string } }[];
    };
    expect(style.group).toBe(true);
    expect(style.title).toBe('캡스톤 팀방');
    expect(style.messages).toHaveLength(MAX_HISTORY_MESSAGES);
    expect(style.messages[0].text).toBe('메시지 2');
    expect(style.messages[9].text).toBe('메시지 11');
    expect(lastReq?.subtitle).toBe('새 메시지 11개');
    expect(lastReq?.data?.[CHAT_COUNT_DATA_KEY]).toBe('11');
  });

  it('uses muted v2 channel on Android and passive/no-banner options on iOS', () => {
    const parsed = parseChatPayload(
      {
        data: {
          type: 'CHAT',
          chatRoomId: '7',
          chatRoomName: '조용한 방',
          senderName: '철수',
          rawMessage: '확인했습니다',
          isGroup: 'false',
          muted: 'true',
        },
      },
      '7',
      1700000005000
    );

    const req = buildChatNotificationRequest(parsed);
    expect(req.android?.channelId).toBe(CHAT_MUTED_CHANNEL_ID);
    expect(req.android?.sound).toBeUndefined();
    expect(req.ios).toEqual({
      threadId: '7',
      interruptionLevel: 'passive',
      foregroundPresentationOptions: {
        banner: false,
        list: true,
        sound: false,
        badge: true,
      },
    });
  });

  it('falls back safely on legacy server payloads without senderName/rawMessage/isGroup', () => {
    const parsed = parseChatPayload(
      {
        data: {
          type: 'CHAT',
          chatRoomId: '5',
          chatRoomName: '기존 서버 방',
          messageText: '이전 버전 메시지',
          muted: 'false',
        },
      },
      '5',
      1700000009000
    );

    expect(parsed.senderName).toBe('기존 서버 방');
    expect(parsed.messageText).toBe('이전 버전 메시지');
    expect(parsed.isGroup).toBe(false);
    expect(parsed.timestamp).toBe(1700000009000);
  });

  it('recovers gracefully from corrupted __chatHistory JSON', () => {
    const result = appendChatHistory(
      { [CHAT_HISTORY_DATA_KEY]: '{not-valid-json', [CHAT_COUNT_DATA_KEY]: 'abc' },
      { senderName: '영희', text: '새 메시지', timestamp: 123 }
    );
    expect(result.history).toEqual([
      { senderName: '영희', text: '새 메시지', timestamp: 123 },
    ]);
    expect(result.totalCount).toBe(1);
  });

  it('allows repeated taps on stable chat_room_* notification ids', () => {
    __resetForTests();
    const id = chatRoomNotificationId('42');
    expect(isDuplicate(id)).toBe(false);
    expect(isDuplicate(id)).toBe(false);
    expect(isDuplicate(id)).toBe(false);
  });
});

import { Platform } from 'react-native';
import notifee, {
  AndroidGroupAlertBehavior,
  AndroidStyle,
  type Notification,
} from '@notifee/react-native';
import {
  CHAT_ROOM_NOTIFICATION_ID_PREFIX,
  GROUP_SUMMARY_ID_PREFIX,
} from './pendingIntent';

export const CHAT_CHANNEL_ID = 'chat_channel_default';
export const CHAT_MUTED_CHANNEL_ID = 'chat_channel_muted_v2';
export const LEGACY_CHAT_MUTED_CHANNEL_ID = 'chat_channel_muted';

export const CHAT_ROOMS_GROUP_ID = 'chat_rooms';
export const CHAT_ROOMS_SUMMARY_ID = `${GROUP_SUMMARY_ID_PREFIX}${CHAT_ROOMS_GROUP_ID}`;

export const MAX_HISTORY_MESSAGES = 10;
export const MAX_MESSAGE_TEXT_LENGTH = 200;

export const CHAT_HISTORY_DATA_KEY = '__chatHistory';
export const CHAT_COUNT_DATA_KEY = '__chatCount';

export interface ChatHistoryEntry {
  senderName: string;
  text: string;
  timestamp: number;
}

export interface ParsedChatPayload {
  chatRoomId: string;
  chatRoomName: string;
  senderName: string;
  messageText: string;
  isGroup: boolean;
  muted: boolean;
  timestamp: number;
  rawData: Record<string, string>;
}

export function chatRoomNotificationId(chatRoomId: string): string {
  return `${CHAT_ROOM_NOTIFICATION_ID_PREFIX}${chatRoomId}`;
}

export function isChatRoomNotificationId(id?: string): boolean {
  return typeof id === 'string' && id.startsWith(CHAT_ROOM_NOTIFICATION_ID_PREFIX);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function truncateText(text: string, maxLength = MAX_MESSAGE_TEXT_LENGTH): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}

function toStringRecord(data?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data) return out;
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string') {
      out[k] = v;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = String(v);
    }
  }
  return out;
}

export function parseChatPayload(
  remoteMessage: any,
  chatRoomId: string,
  nowMs = Date.now()
): ParsedChatPayload {
  const data = remoteMessage?.data as Record<string, unknown> | undefined;
  const n = remoteMessage?.notification;

  const chatRoomName =
    asNonEmptyString(data?.chatRoomName) ||
    asNonEmptyString(n?.title) ||
    asNonEmptyString(data?.title) ||
    '새 메시지';

  const messageText =
    asNonEmptyString(data?.rawMessage) ||
    asNonEmptyString(n?.body) ||
    asNonEmptyString(data?.messageText) ||
    asNonEmptyString(data?.body) ||
    '';

  const senderName = asNonEmptyString(data?.senderName) || chatRoomName;
  const isGroup = data?.isGroup === 'true';
  const muted = data?.muted === 'true';

  const parsedSentAt = Number(data?.sentAt);
  const timestamp =
    Number.isFinite(parsedSentAt) && parsedSentAt > 0 ? parsedSentAt : nowMs;

  return {
    chatRoomId,
    chatRoomName,
    senderName,
    messageText,
    isGroup,
    muted,
    timestamp,
    rawData: toStringRecord(data),
  };
}

export function appendChatHistory(
  prevData: Record<string, unknown> | undefined,
  nextEntry: ChatHistoryEntry
): { history: ChatHistoryEntry[]; totalCount: number } {
  let prevHistory: ChatHistoryEntry[] = [];
  const rawHistory = prevData?.[CHAT_HISTORY_DATA_KEY];
  if (typeof rawHistory === 'string' && rawHistory.length > 0) {
    try {
      const parsed = JSON.parse(rawHistory);
      if (Array.isArray(parsed)) {
        prevHistory = parsed.filter(
          (item): item is ChatHistoryEntry =>
            item &&
            typeof item.senderName === 'string' &&
            typeof item.text === 'string' &&
            typeof item.timestamp === 'number'
        );
      }
    } catch {
      prevHistory = [];
    }
  }

  const parsedCount = Number(prevData?.[CHAT_COUNT_DATA_KEY]);
  const prevCount =
    Number.isFinite(parsedCount) && parsedCount >= prevHistory.length
      ? Math.floor(parsedCount)
      : prevHistory.length;

  const entry: ChatHistoryEntry = {
    senderName: nextEntry.senderName,
    text: truncateText(nextEntry.text),
    timestamp: nextEntry.timestamp,
  };

  const combined = [...prevHistory, entry];
  const history =
    combined.length > MAX_HISTORY_MESSAGES
      ? combined.slice(combined.length - MAX_HISTORY_MESSAGES)
      : combined;

  return {
    history,
    totalCount: prevCount + 1,
  };
}

export function buildChatNotificationRequest(
  parsed: ParsedChatPayload,
  prevData?: Record<string, unknown>
): Notification {
  const { history, totalCount } = appendChatHistory(prevData, {
    senderName: parsed.senderName,
    text: parsed.messageText,
    timestamp: parsed.timestamp,
  });

  const channelId = parsed.muted ? CHAT_MUTED_CHANNEL_ID : CHAT_CHANNEL_ID;
  const displayBody =
    parsed.isGroup && parsed.senderName && parsed.rawData.messageText
      ? parsed.rawData.messageText
      : parsed.messageText;

  return {
    id: chatRoomNotificationId(parsed.chatRoomId),
    title: parsed.chatRoomName,
    ...(totalCount >= 2 ? { subtitle: `새 메시지 ${totalCount}개` } : {}),
    body: displayBody,
    data: {
      ...parsed.rawData,
      [CHAT_HISTORY_DATA_KEY]: JSON.stringify(history),
      [CHAT_COUNT_DATA_KEY]: String(totalCount),
    },
    android: {
      channelId,
      pressAction: { id: 'default' },
      ...(parsed.muted ? {} : { sound: 'default' }),
      groupId: CHAT_ROOMS_GROUP_ID,
      style: {
        type: AndroidStyle.MESSAGING,
        person: { name: '나' },
        group: parsed.isGroup,
        ...(parsed.isGroup ? { title: parsed.chatRoomName } : {}),
        messages: history.map((m) => ({
          text: m.text,
          timestamp: m.timestamp,
          person: { name: m.senderName },
        })),
      },
    },
    ios: {
      threadId: parsed.chatRoomId,
      ...(parsed.muted
        ? {
            interruptionLevel: 'passive',
            foregroundPresentationOptions: {
              banner: false,
              list: true,
              sound: false,
              badge: true,
            },
          }
        : {
            sound: 'default',
            interruptionLevel: 'active',
          }),
    },
  };
}

function isChatRoomItem(
  item: { id?: string; notification?: { data?: Record<string, unknown> } },
  chatRoomId: string
): boolean {
  if (item.id === chatRoomNotificationId(chatRoomId)) return true;
  if (item.id?.startsWith(GROUP_SUMMARY_ID_PREFIX)) return false;
  return item.notification?.data?.type === 'CHAT' && item.notification?.data?.chatRoomId === chatRoomId;
}

export async function displayChatNotification(
  remoteMessage: any,
  chatRoomId: string
): Promise<void> {
  const parsed = parseChatPayload(remoteMessage, chatRoomId);
  const displayed = await notifee.getDisplayedNotifications();

  const existing = displayed.find(
    (d) => d.id === chatRoomNotificationId(chatRoomId)
  );
  const otherChatRooms = new Set<string>();
  for (const d of displayed) {
    if (!d.id || d.id.startsWith(GROUP_SUMMARY_ID_PREFIX)) continue;
    const room = d.notification?.data?.type === 'CHAT' ? d.notification?.data?.chatRoomId : null;
    if (typeof room === 'string' && room !== '' && room !== chatRoomId) {
      otherChatRooms.add(room);
    }
  }

  const request = buildChatNotificationRequest(parsed, existing?.notification?.data);
  await notifee.displayNotification(request);

  if (Platform.OS === 'android' && otherChatRooms.size > 0) {
    const channelId = parsed.muted ? CHAT_MUTED_CHANNEL_ID : CHAT_CHANNEL_ID;
    await notifee.displayNotification({
      id: CHAT_ROOMS_SUMMARY_ID,
      title: '새 채팅 메시지',
      body: `${otherChatRooms.size + 1}개의 채팅방에서 새 메시지가 왔어요.`,
      data: { type: 'CHAT', chatRoomId: parsed.chatRoomId, path: '/chat' },
      android: {
        channelId,
        groupId: CHAT_ROOMS_GROUP_ID,
        groupSummary: true,
        groupAlertBehavior: AndroidGroupAlertBehavior.CHILDREN,
        pressAction: { id: 'default' },
      },
    });
  }

  // 기존 구버전 빌드에서 남아 있던 방별 child 알림이 있다면 중복 표시되지 않도록 정리
  const legacyChildIds = displayed
    .filter((d) => d.id && d.id !== chatRoomNotificationId(chatRoomId) && isChatRoomItem(d, chatRoomId))
    .map((d) => d.id as string);
  if (legacyChildIds.length > 0) {
    await notifee.cancelDisplayedNotifications(legacyChildIds);
  }
}

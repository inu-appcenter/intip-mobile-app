import { Platform } from 'react-native';
import notifee, {
  AndroidImportance,
  AndroidStyle,
  AndroidVisibility,
} from '@notifee/react-native';

export const LMS_DEADLINE_CHANNEL_ID = 'local_watch_channel';
export const LMS_DEADLINE_NOTIFICATION_ID = 'lms_deadline_reminder';

export interface LmsUrgentItem {
  id: string | number;
  courseName: string;
  itemName: string;
  type: 'ASSIGNMENT' | 'QUIZ' | 'VOD';
  dueTime: number; // timestamp
  courseId?: number;
  cmid?: number;
}

/**
 * LMS 마감 알림은 상주 나우바(Foreground Service) 대신 단발성 리마인더 알림으로 표시한다.
 */
export const LmsOngoingService = {
  async ensureChannel(): Promise<void> {
    if (Platform.OS !== 'android') return;
    try {
      await notifee.deleteChannel('lms_deadline_nowbar').catch(() => {});
      await notifee.createChannel({
        id: LMS_DEADLINE_CHANNEL_ID,
        name: '스마트 감시 & 리마인더',
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
        sound: 'default',
        vibration: true,
      });
    } catch (e) {
      console.warn('[LmsOngoingService] 채널 생성 실패:', e);
    }
  },

  async renderUrgentDeadline(item: LmsUrgentItem): Promise<void> {
    const now = Date.now();
    if (item.dueTime <= now) {
      await this.cancel(item.id);
      return;
    }

    const remainingMs = Math.max(0, item.dueTime - now);
    const remainingMinutes = Math.ceil(remainingMs / (60 * 1000));
    const hours = Math.floor(remainingMinutes / 60);
    const mins = remainingMinutes % 60;
    const timeFormatted = hours > 0 ? `${hours}시간 ${mins}분` : `${mins}분`;
    const typeLabel = item.type === 'ASSIGNMENT' ? '과제' : item.type === 'QUIZ' ? '퀴즈' : '동영상 강의';

    const title = `[${item.courseName}] ${item.itemName} 마감 임박`;
    const body = `${typeLabel} 마감까지 ${timeFormatted} 남았습니다. (${new Date(item.dueTime).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} 마감)`;

    try {
      await this.ensureChannel();
      await notifee.displayNotification({
        id: `${LMS_DEADLINE_NOTIFICATION_ID}_${item.id}`,
        title,
        body,
        data: {
          type: 'lms_deadline',
          courseId: String(item.courseId || ''),
          cmid: String(item.cmid || ''),
          path: '/services/lms',
        },
        android: {
          channelId: LMS_DEADLINE_CHANNEL_ID,
          importance: AndroidImportance.HIGH,
          autoCancel: true,
          visibility: AndroidVisibility.PUBLIC,
          style: {
            type: AndroidStyle.BIGTEXT,
            text: body,
          },
          pressAction: {
            id: 'default',
          },
        },
      });
    } catch (e) {
      console.error('[LmsOngoingService] 마감 알림 표시 실패:', e);
    }
  },

  async cancel(itemId?: string | number): Promise<void> {
    try {
      if (itemId !== undefined) {
        await notifee.cancelNotification(`${LMS_DEADLINE_NOTIFICATION_ID}_${itemId}`).catch(() => {});
      } else {
        const displayed = await notifee.getDisplayedNotifications?.().catch(() => []) ?? [];
        for (const n of displayed) {
          if (n.id?.startsWith(`${LMS_DEADLINE_NOTIFICATION_ID}_`)) {
            await notifee.cancelNotification(n.id).catch(() => {});
          }
        }
      }
      await notifee.cancelNotification(LMS_DEADLINE_NOTIFICATION_ID).catch(() => {});
      await notifee.cancelNotification('lms_deadline_ongoing').catch(() => {});
    } catch (e) {
      console.warn('[LmsOngoingService] 알림 취소 실패:', e);
    }
  },
};

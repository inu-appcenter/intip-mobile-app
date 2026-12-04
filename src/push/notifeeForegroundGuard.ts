import { Platform } from 'react-native';
import notifee from '@notifee/react-native';

export const MANAGED_FOREGROUND_NOTIFICATION_IDS = [
  'timetable_ongoing_activity',
  'library_watch_ongoing',
  'library_seat_session_ongoing',
] as const;

/**
 * Cancels `cancellingId` and only stops the shared Android Notifee foreground service
 * when no other managed foreground notification remains displayed.
 */
export async function stopNotifeeForegroundServiceSafely(cancellingId: string): Promise<void> {
  await notifee.cancelNotification(cancellingId).catch(() => {});

  if (Platform.OS !== 'android') return;

  try {
    const displayed = await notifee.getDisplayedNotifications?.();
    if (Array.isArray(displayed)) {
      const hasOtherActive = displayed.some((item) => {
        const id = item?.id;
        return (
          typeof id === 'string' &&
          id !== cancellingId &&
          (MANAGED_FOREGROUND_NOTIFICATION_IDS as readonly string[]).includes(id)
        );
      });
      if (hasOtherActive) {
        return;
      }
    }
  } catch {
    // Fallback to stopping if displayed notifications cannot be queried
  }

  await notifee.stopForegroundService().catch(() => {});
}

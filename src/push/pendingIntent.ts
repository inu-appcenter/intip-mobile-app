/**
 * Module-scope pending-intent queue + recent-id dedupe ring buffer for
 * push-tap routing (spec G4).
 *
 * Why module scope: `notifee.onBackgroundEvent` (and the FCM/notifee "app was
 * launched from a killed state" paths) fire outside the React tree — often
 * before the root WebView container has mounted and subscribed at all. A hook-scoped queue
 * can't receive anything delivered before it exists, so the queue and the
 * live subscriber both have to live here, at import time, kept alive for the
 * whole process lifetime.
 *
 * Why dedupe: the same physical notification tap can resolve through two
 * independent paths at once (e.g. notifee's background PRESS event queues an
 * intent via `deliver`, while RNFirebase's own `getInitialNotification()`
 * *also* reports the app was launched from that same message) — see
 * `docs/push-notification-routing/plan.md` G4. Both paths funnel their
 * candidate id through `isDuplicate` before acting, so only the first one
 * wins.
 */
import type { NavIntent } from './navIntent';

/** How many recent notification ids to remember for dedupe. Plan says 8 is
 * plenty — background/kill-launch races only ever involve one pending tap at
 * a time, this is just headroom for rapid multi-notification launches. */
const DEDUPE_RING_SIZE = 8;

/**
 * Id prefix for Android group-summary notifications (see `messaging.ts`).
 * Lives here rather than in `messaging.ts` because `isDuplicate` is the one
 * that has to recognise it, and this module stays Firebase/notifee-free.
 */
export const GROUP_SUMMARY_ID_PREFIX = 'summary:';

/**
 * Id prefix for per-room Android MessagingStyle chat notifications.
 * Like summaries, a room's notification reuses one stable id so repeat taps
 * after new messages must bypass the dedupe ring buffer.
 */
export const CHAT_ROOM_NOTIFICATION_ID_PREFIX = 'chat_room_';

let pending: NavIntent | null = null;
let subscriber: ((intent: NavIntent) => void) | null = null;
const seenIds: string[] = [];

/**
 * Remember `id` and report whether it was already seen. Falsy ids (missing
 * `messageId`/`notification.id`) are never treated as duplicates — with no
 * id to key on we can't tell them apart, so we let them all through rather
 * than risk swallowing a legitimate tap.
 */
export function isDuplicate(id: string | null | undefined): boolean {
  if (!id) return false;
  // Android group summaries are re-displayed under one *stable* id per chat
  // room (`summary:<chatRoomId>`) so the tray keeps a single summary per room.
  // That makes them the one id space where a repeat is a genuinely new tap,
  // not the two-paths-one-tap race this ring buffer exists to collapse —
  // without this exemption the second tap on a room's summary would be
  // swallowed forever.
  if (
    id.startsWith(GROUP_SUMMARY_ID_PREFIX) ||
    id.startsWith(CHAT_ROOM_NOTIFICATION_ID_PREFIX)
  ) {
    return false;
  }
  // 시간표/도서관 Ongoing Activity 및 Now Bar 상주 알림은 사용자가 여러 번 클릭해도 항상 이동할 수 있어야 함
  if (
    id === 'timetable_ongoing_activity' ||
    id === 'library_watch_ongoing' ||
    id === 'library_seat_session_ongoing'
  ) {
    return false;
  }
  if (seenIds.includes(id)) return true;
  seenIds.push(id);
  if (seenIds.length > DEDUPE_RING_SIZE) seenIds.shift();
  return false;
}

/**
 * Deliver a resolved nav intent: immediately to the live subscriber if one
 * is mounted (foreground tap, or background tap while the app process is
 * still alive), otherwise queue it for the next `subscribe`/`consumePending`
 * (background/killed tap, resolved once the app is back in front of the
 * user).
 */
export function deliver(intent: NavIntent | null): void {
  if (!intent) return;
  if (subscriber) subscriber(intent);
  else pending = intent;
}

/**
 * Subscribe for live intents. Immediately flushes any already-queued intent
 * through `cb` (a background tap that landed before anyone was listening),
 * then forwards every subsequent `deliver()` call until unsubscribed.
 */
export function subscribe(cb: (intent: NavIntent) => void): () => void {
  subscriber = cb;
  if (pending) {
    const intent = pending;
    pending = null;
    cb(intent);
  }
  return () => {
    if (subscriber === cb) subscriber = null;
  };
}

/**
 * Take (and clear) any queued intent without subscribing. First of
 * `getInitialNavIntent()`'s three sources — covers a background tap that's
 * still sitting in the queue when the host asks for the cold-start intent
 * before (or without) subscribing.
 */
export function consumePending(): NavIntent | null {
  const intent = pending;
  pending = null;
  return intent;
}

/** Test-only: reset all module state between test cases. */
export function __resetForTests(): void {
  pending = null;
  subscriber = null;
  seenIds.length = 0;
}

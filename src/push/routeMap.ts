/**
 * `type` -> in-portal path builder (spec G3 step 1). `routeForType` runs
 * *before* `data.path` (see `resolveNavIntent` in `navIntent.ts`, step 1), so
 * an entry here wins over whatever URL/path the server put in the payload —
 * including payloads queued before the server learned to send in-portal
 * paths.
 *
 * Kept dependency-free (same reasoning as `navPath.ts`) so it stays
 * unit-testable without Firebase/notifee.
 */

/** Server-defined notification `type` (`data.type`, always a string over FCM). */
export type NotificationType =
  | 'GENERAL'
  | 'CHAT'
  | 'SCHOOL_NOTICE'
  | 'DEPARTMENT'
  | 'FRIEND'
  | 'AGENT_PROACTIVE';

/**
 * Given the full `data` payload (so a builder can read e.g. `targetId` /
 * `noticeId` / `chatRoomId`), return the in-portal path for that `type`, or
 * `undefined` to fall through to `data.path`.
 */
type RouteBuilder = (data: Record<string, unknown>) => string | undefined;

const ROUTE_MAP: Partial<Record<NotificationType, RouteBuilder>> = {
  // Department notices carry the department site's own (off-portal) URL in
  // `data.path`. Landing inside the app's dept-notice list page is a better
  // destination: it opens logged-in and pre-filtered to the recipient's
  // department, and stays consistent with the web inbox (MobileAlertPage).
  DEPARTMENT: () => '/home/deptnotice',
  // 에이전트 선톡 푸시 탭 시 포털 웹의 에이전트 호스트 페이지(/ai)로 이동해 해당 messageId로 포커스한다.
  AGENT_PROACTIVE: (data) => {
    const raw = data.messageId;
    const id = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
    return id ? `/ai?messageId=${encodeURIComponent(id)}` : '/ai';
  },
};

/** Map a notification's `type` to a portal path via `ROUTE_MAP`, if present. */
export function routeForType(data?: Record<string, unknown>): string | null {
  if (!data) return null;
  const { type } = data;
  if (typeof type !== 'string') return null;
  const builder = ROUTE_MAP[type as NotificationType];
  if (!builder) return null;
  return builder(data) ?? null;
}

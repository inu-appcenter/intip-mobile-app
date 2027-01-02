/**
 * Custom entry point, instead of pointing `package.json`'s `main` straight at
 * `expo-router/entry`.
 *
 * It exists for one reason: Android can start this bundle with no UI at all,
 * to refresh a home screen widget (see `src/widgets/headless.ts`). That path
 * looks the task up by name the moment the bundle finishes evaluating, so the
 * registration has to be a plain top-level side effect of the entry itself —
 * anywhere inside the React tree is already too late, because in a headless
 * start there is no React tree.
 */
import './src/widgets/headless';
// 도서관 빈자리 감시용 iOS 백그라운드 위치 태스크 — 최상위 등록 필요 (src/library/backgroundKeepAlive.ts)
import './src/library/watchLocationTask';
// 좌석 이용 중 지오펜스(도서관·캠퍼스 이탈) 이벤트 태스크 — 최상위 등록 필요
import './src/library/seatGeofenceTask';
// LMS 마감·도서관 예약 리마인더 주기 갱신 (iOS BGTaskScheduler / Android WorkManager) — 최상위 등록 필요
import './src/reminders/deadlineReminderTask';
import { registerBackgroundHandlers } from './src/push/messaging';

import 'expo-router/entry';

// Same reason, for FCM and notifee: a data-only push or a notification
// dismissed while the app is killed starts the bundle headless too. Registered
// from `_layout.tsx` instead, these never existed in that start — expo-router
// only evaluates route modules while rendering — and every such event was
// dropped with "[notifee] no background event handler has been set".
registerBackgroundHandlers();

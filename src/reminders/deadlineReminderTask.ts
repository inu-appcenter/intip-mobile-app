/**
 * 마감 리마인더 주기 갱신 백그라운드 작업.
 *
 * 알림 자체는 이미 OS에 예약되어 있어 앱이 꺼져 있어도 뜬다(iOS UNNotification 트리거,
 * Android AlarmManager). 백그라운드 작업이 하는 일은 "새로 올라온 과제/바뀐 마감"을 가끔
 * 다시 받아 예약을 고치는 것뿐이므로, 폴링·위치·포그라운드 서비스 없이 OS 스케줄러에 맡긴다.
 *   - iOS: BGTaskScheduler. 실행 시점은 OS가 정한다(보통 충전 중·사용 패턴 기반).
 *   - Android: WorkManager(네트워크 연결 조건). Doze 유지보수 창에 묶여 실행된다.
 *
 * TaskManager.defineTask는 헤드리스 시작에서도 존재해야 하므로 index.js에서 최상위로 import한다.
 */
import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import { DEADLINE_REMINDER_TASK, DeadlineReminderScheduler } from './deadlineReminderScheduler';

/** 작업이 조금 일찍 깨어나도 갱신하도록 간격보다 약간 짧게 본다. */
const TASK_STALE_MS = 5 * 60 * 60 * 1000;
/** iOS가 작업을 끊기 전에 끝내기 위한 상한 */
const TASK_TIMEOUT_MS = 25 * 1000;

TaskManager.defineTask(DEADLINE_REMINDER_TASK, async () => {
  try {
    await DeadlineReminderScheduler.refreshIfStale(TASK_STALE_MS, TASK_TIMEOUT_MS);
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (e) {
    console.warn('[DeadlineReminderTask] failed', e);
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

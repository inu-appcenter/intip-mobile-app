/**
 * 마감 리마인더 로컬 푸시 스케줄러.
 *
 * 이러닝 마감 예정 과제·퀴즈·동영상 학습과 학산도서관 스터디룸 예약을 기기에 캐시된
 * 스크래핑 결과(scrapeCache.ts)에서 읽어, notifee 정시 트리거 알림으로 미리 예약한다.
 * LMS 계정은 기기에만 있어 서버가 마감 시각을 모르므로 알림도 기기에서 예약한다.
 * 한 번 예약된 알림은 앱이 꺼져 있어도 OS가 제시간에 띄운다.
 *
 * 동기화는 "원하는 알림 집합"을 계산해 OS에 예약된 `dlr_` 알림과 맞춘다.
 *   - 캐시에 새 응답이 저장될 때(웹이 LMS/도서관 화면을 열었을 때 포함): 네트워크 없이 재계산
 *   - 앱 시작·포그라운드 복귀: 마지막 동기화가 오래됐으면 LMS/도서관을 새로 조회
 *   - 백그라운드 FCM 수신: 위와 같음(시간 제한 있음)
 * 제출을 마치면 LMS 액션 이벤트에서 빠지므로 다음 동기화 때 그 알림은 취소된다.
 */
import { AppState, Platform } from 'react-native';
import notifee, {
  AlarmType,
  AndroidImportance,
  AndroidNotificationSetting,
  TriggerType,
  type TimestampTrigger,
} from '@notifee/react-native';
import * as SecureStore from 'expo-secure-store';
import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import { saveDeviceSecret } from '../agent/secureStore';
import { executeAgentAction } from '../agent/agentActionExecutor';
import { ScrapeCache, type CacheEntry } from '../agent/scrapeCache';
import { LmsAuthService } from '../agent/lmsAuthService';
import { LibraryAuthService } from '../agent/libraryAuthService';

export const DEADLINE_REMINDER_CHANNEL_ID = 'deadline_reminder_channel';
const ID_PREFIX = 'dlr_';
const LMS_ID_PREFIX = `${ID_PREFIX}lms_`;
const ROOM_ID_PREFIX = `${ID_PREFIX}room_`;

export const DEADLINE_REMINDER_TASK = 'intip-deadline-reminder-refresh';
/** OS 백그라운드 작업에 요청하는 최소 간격(분). 실제 실행은 OS가 정하며 더 드물 수 있다. */
const TASK_INTERVAL_MIN = 6 * 60;

const SETTINGS_KEY = 'intip_deadline_reminder_settings';
const LAST_REFRESH_KEY = 'intip_deadline_reminder_last_refresh';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** 이만큼 앞의 마감까지 조회·예약한다. */
const LMS_LOOKAHEAD_DAYS = 14;
const LMS_FETCH_LIMIT = 50;
/** iOS는 앱당 대기 로컬 알림이 64개로 제한된다. 시간표 등 다른 알림 몫을 남겨둔다. */
const MAX_SCHEDULED = 40;
/** 앱 복귀 시 원본 재조회 최소 간격 */
const FOREGROUND_REFRESH_MIN_MS = 30 * MINUTE;
/** 백그라운드 푸시로 깨어났을 때 재조회 최소 간격 */
export const BACKGROUND_REFRESH_MIN_MS = 6 * HOUR;

export type DeadlineReminderOptInStatus = 'unasked' | 'accepted' | 'dismissed';
export type LmsSelectableKind = 'ASSIGNMENT' | 'QUIZ' | 'VOD';

export const DEFAULT_LMS_ENABLED_KINDS: LmsSelectableKind[] = ['ASSIGNMENT', 'QUIZ', 'VOD'];

export interface DeadlineReminderSettings {
  enabled: boolean;
  /** 이러닝(LMS) 마감 알림 개별 활성화 여부 */
  lmsEnabled: boolean;
  /** 이러닝 알림을 받을 항목 유형 */
  lmsEnabledKinds: LmsSelectableKind[];
  /** 마감 몇 분 전에 알릴지 (여러 개 가능) */
  lmsOffsetsMinutes: number[];
  libraryRoomEnabled: boolean;
  /** 스터디룸 예약 시작 몇 분 전에 알릴지 */
  libraryRoomLeadMinutes: number;
  /** 최초 옵트인 안내 응답 상태 */
  optInStatus: DeadlineReminderOptInStatus;
}

export const DEFAULT_DEADLINE_REMINDER_SETTINGS: DeadlineReminderSettings = {
  enabled: false,
  lmsEnabled: true,
  lmsEnabledKinds: [...DEFAULT_LMS_ENABLED_KINDS],
  lmsOffsetsMinutes: [24 * 60, 60],
  libraryRoomEnabled: true,
  libraryRoomLeadMinutes: 10,
  optInStatus: 'unasked',
};

export type LmsItemKind = 'ASSIGNMENT' | 'QUIZ' | 'VOD' | 'OTHER';

export interface PlannedReminder {
  id: string;
  fireAt: number;
  /** 이 알림이 가리키는 마감/시작 시각 */
  targetAt: number;
  title: string;
  body: string;
  data: Record<string, string>;
}

// ── 순수 계산부 (테스트 대상) ───────────────────────────────

export function lmsKind(modulename?: string): LmsItemKind {
  switch ((modulename || '').toLowerCase()) {
    case 'assign':
    case 'ubassign':
      return 'ASSIGNMENT';
    case 'quiz':
      return 'QUIZ';
    case 'vod':
    case 'ubvod':
    case 'xncommons':
      return 'VOD';
    default:
      return 'OTHER';
  }
}

const KIND_LABEL: Record<LmsItemKind, string> = {
  ASSIGNMENT: '과제',
  QUIZ: '퀴즈',
  VOD: '동영상 학습',
  OTHER: '학습 활동',
};

export function formatLead(minutes: number): string {
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}일`;
  if (minutes % 60 === 0) return `${minutes / 60}시간`;
  if (minutes > 60) return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
  return `${minutes}분`;
}

function formatKst(ms: number): string {
  const parts = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('month')}/${get('day')}(${get('weekday')}) ${get('hour')}:${get('minute')}`;
}

/**
 * 도서관 API 시각 문자열("2026-11-25 15:00:00" 등, KST)을 ms로.
 * 시간대 표기가 없으면 KST로 본다.
 */
export function parseLibraryTime(v: unknown): number | null {
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  if (typeof v !== 'string' || !v.trim()) return null;
  let s = v.trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) s += ':00';
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(s)) s += '+09:00';
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/** 캐시된 응답이 실제로 덮는 시간 범위(초). limit에 잘렸으면 마지막 이벤트까지만 확실하다. */
export function lmsCoverage(entry: CacheEntry): { fromSec: number; toSec: number } {
  const events: any[] = Array.isArray(entry.data?.events) ? entry.data.events : [];
  const fromSec = Number(entry.params.timesortfrom) || 0;
  let toSec = Number(entry.params.timesortto) || Math.floor(entry.cachedAt / 1000) + LMS_LOOKAHEAD_DAYS * 86400;
  const limit = Number(entry.params.limitnum);
  if (Number.isFinite(limit) && limit > 0 && events.length >= limit) {
    toSec = Math.min(toSec, Number(events[events.length - 1]?.timesort) || fromSec);
  }
  return { fromSec, toSec };
}

/**
 * `exact=false`(Android에서 정확한 알람 권한이 없음)면 OS가 최대 1시간 이상 늦출 수 있으므로
 * "N시간 전" 대신 "가까워졌어요"로 표기하고, 120분 미만 오프셋은 60분 앞당겨 마감 이후 발동을 완화한다.
 */
export function planLmsReminders(
  events: any[],
  settings: DeadlineReminderSettings,
  now: number,
  exact = true
): PlannedReminder[] {
  if (!settings.enabled || !settings.lmsEnabled) return [];
  const allowedKinds = new Set<LmsItemKind>(settings.lmsEnabledKinds);

  interface Candidate {
    eventId: string;
    courseId: string;
    cmid: string;
    courseName: string;
    itemName: string;
    label: string;
    dueAt: number;
    offset: number;
    fireAt: number;
  }

  const groups = new Map<string, Candidate[]>();

  for (const ev of events) {
    if (!ev || typeof ev.timesort !== 'number' || ev.id == null) continue;
    // 사용자가 할 수 있는 행동이 없는(이미 완료/열람 불가) 이벤트는 건너뛴다.
    if (ev.action && ev.action.actionable === false) continue;
    const dueAt = ev.timesort * 1000;
    if (dueAt <= now) continue;

    const kind = lmsKind(ev.modulename);
    if (kind !== 'OTHER' && !allowedKinds.has(kind)) continue;
    if (kind === 'OTHER' && allowedKinds.size === 0) continue;
    const label = KIND_LABEL[kind];
    const courseName: string = ev.course?.shortname || ev.course?.fullname || '강의';
    const itemName: string = ev.activityname || ev.name || label;

    for (const offset of settings.lmsOffsetsMinutes) {
      if (!(offset > 0)) continue;
      const effectiveOffset = !exact && offset < 120 ? offset + 60 : offset;
      const fireAt = dueAt - effectiveOffset * MINUTE;
      if (fireAt <= now) continue;
      const groupKey = `${fireAt}_${offset}`;
      const list = groups.get(groupKey) ?? [];
      list.push({
        eventId: String(ev.id),
        courseId: String(ev.course?.id ?? ''),
        cmid: String(ev.instance ?? ''),
        courseName,
        itemName,
        label,
        dueAt,
        offset,
        fireAt,
      });
      groups.set(groupKey, list);
    }
  }

  const out: PlannedReminder[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => a.dueAt - b.dueAt || a.eventId.localeCompare(b.eventId));
    const first = group[0];

    if (group.length === 1) {
      out.push({
        id: `${LMS_ID_PREFIX}${first.eventId}_${first.offset}`,
        fireAt: first.fireAt,
        targetAt: first.dueAt,
        title: exact ? `${first.label} 마감 ${formatLead(first.offset)} 전이에요` : `${first.label} 마감이 가까워졌어요`,
        body: `[${first.courseName}] ${first.itemName}\n${formatKst(first.dueAt)} 마감이에요. 이미 끝냈다면 넘어가도 돼요.`,
        data: {
          type: 'lms_deadline_reminder',
          path: '/services/lms',
          eventId: first.eventId,
          courseId: first.courseId,
          cmid: first.cmid,
          dueTime: String(first.dueAt),
        },
      });
    } else {
      out.push({
        id: `${LMS_ID_PREFIX}batch_${first.fireAt}_${first.offset}`,
        fireAt: first.fireAt,
        targetAt: first.dueAt,
        title: exact
          ? `마감 ${formatLead(first.offset)} 전인 학습이 ${group.length}개 있어요`
          : `마감이 가까워진 학습이 ${group.length}개 있어요`,
        body: `[${first.courseName}] ${first.itemName} 외 ${group.length - 1}건\n${formatKst(first.dueAt)} 마감이에요. 이미 끝냈다면 넘어가도 돼요.`,
        data: {
          type: 'lms_deadline_reminder',
          path: '/services/lms',
          count: String(group.length),
          dueTime: String(first.dueAt),
        },
      });
    }
  }
  return out;
}

export function planRoomReminders(
  list: any[],
  settings: DeadlineReminderSettings,
  now: number,
  exact = true
): PlannedReminder[] {
  if (!settings.enabled || !settings.libraryRoomEnabled) return [];
  const lead = settings.libraryRoomLeadMinutes;
  const out: PlannedReminder[] = [];
  for (const r of list) {
    if (!r || r.id == null) continue;
    // 열람실 좌석 배정 건은 좌석 만료 알림(LocalWatchManager)이 따로 다룬다.
    if (r.seat || r.seatCharge) continue;
    const roomName: string = r.room?.name || '스터디룸';
    if (roomName.includes('열람실')) continue;
    const state = `${r.state?.code ?? ''} ${r.state?.name ?? ''} ${r.status ?? ''}`;
    if (/cancel|취소|반납|종료|완료|noshow|노쇼/i.test(state)) continue;

    const beginAt = parseLibraryTime(r.beginTime);
    if (!beginAt || beginAt <= now) continue;
    const fireAt = beginAt - lead * MINUTE;
    if (fireAt <= now) continue;
    const endAt = parseLibraryTime(r.endTime);
    const endLabel = endAt ? formatKst(endAt).split(' ').pop() : '';
    out.push({
      id: `${ROOM_ID_PREFIX}${r.id}`,
      fireAt,
      targetAt: beginAt,
      title: exact ? `스터디룸 예약 ${formatLead(lead)} 전이에요` : '스터디룸 예약 시간이 가까워졌어요',
      body: `${roomName} · ${formatKst(beginAt)}${endLabel ? `~${endLabel}` : ''}\n늦지 않게 입실 확인해 주세요.`,
      data: {
        type: 'library_room_reminder',
        path: `/services/library?tab=study${r.room?.id ? `&roomId=${r.room.id}` : ''}`,
        chargeId: String(r.id),
        dueTime: String(beginAt),
      },
    });
  }
  return out;
}

function unwrapList(data: any): any[] {
  if (data?.code === 'success.noRecord') return [];
  return data?.list || data?.data?.list || (Array.isArray(data) ? data : []);
}

// ── 설정 ───────────────────────────────────────────────────

const VALID_OPT_IN_STATUSES = new Set<DeadlineReminderOptInStatus>(['unasked', 'accepted', 'dismissed']);
const VALID_LMS_KINDS = new Set<LmsSelectableKind>(['ASSIGNMENT', 'QUIZ', 'VOD']);

function sanitizeSettings(raw: any): DeadlineReminderSettings {
  const d = DEFAULT_DEADLINE_REMINDER_SETTINGS;
  if (!raw || typeof raw !== 'object') {
    return {
      ...d,
      lmsEnabledKinds: [...d.lmsEnabledKinds],
      lmsOffsetsMinutes: [...d.lmsOffsetsMinutes],
    };
  }
  const lmsEnabledKinds = Array.isArray(raw?.lmsEnabledKinds)
    ? Array.from(new Set<LmsSelectableKind>(raw.lmsEnabledKinds.filter((k: unknown) => VALID_LMS_KINDS.has(k as LmsSelectableKind))))
    : [...d.lmsEnabledKinds];
  const offsets = Array.isArray(raw?.lmsOffsetsMinutes)
    ? Array.from(new Set<number>(raw.lmsOffsetsMinutes.map(Number)))
        .filter((n) => Number.isFinite(n) && n >= 5 && n <= 7 * 24 * 60)
        .sort((a, b) => b - a)
        .slice(0, 4)
    : [...d.lmsOffsetsMinutes];
  const lead = Number(raw?.libraryRoomLeadMinutes);
  const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : d.enabled;
  const optInStatus: DeadlineReminderOptInStatus = VALID_OPT_IN_STATUSES.has(raw?.optInStatus)
    ? raw.optInStatus
    : enabled
      ? 'accepted'
      : 'unasked';
  return {
    enabled,
    lmsEnabled: typeof raw?.lmsEnabled === 'boolean' ? raw.lmsEnabled : d.lmsEnabled,
    lmsEnabledKinds,
    lmsOffsetsMinutes: offsets,
    libraryRoomEnabled: typeof raw?.libraryRoomEnabled === 'boolean' ? raw.libraryRoomEnabled : d.libraryRoomEnabled,
    libraryRoomLeadMinutes: Number.isFinite(lead) && lead >= 1 && lead <= 180 ? lead : d.libraryRoomLeadMinutes,
    optInStatus,
  };
}

// ── 실행부 ─────────────────────────────────────────────────

let syncing: Promise<void> | null = null;
let resyncQueued = false;
let subscribed = false;
let appStateSubscribed = false;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Android 12+는 정확한 알람에 "알람 및 리마인더" 특별 권한이 필요하고, 없으면 notifee가 정확 알람
 * 예약을 조용히 버린다. 권한이 있을 때만 정확 알람을 쓰고, 없으면 Doze에서도 울리는 비정확 알람
 * (권한 불필요, OS가 최대 1시간 안에서 묶어 깨움)으로 낮춘다. iOS 트리거는 항상 정시다.
 */
export async function canScheduleExactAlarms(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  try {
    const s = await notifee.getNotificationSettings();
    const alarm = s.android?.alarm;
    return alarm === AndroidNotificationSetting.ENABLED || alarm === AndroidNotificationSetting.NOT_SUPPORTED;
  } catch {
    return false;
  }
}

function triggerFor(fireAt: number, exact: boolean): TimestampTrigger {
  const trigger: TimestampTrigger = { type: TriggerType.TIMESTAMP, timestamp: fireAt };
  if (Platform.OS === 'android') {
    // notifee 기본값(WorkManager)은 Doze에서 몇 시간씩 밀릴 수 있어 마감 알림엔 맞지 않는다.
    trigger.alarmManager = {
      type: exact ? AlarmType.SET_EXACT_AND_ALLOW_WHILE_IDLE : AlarmType.SET_AND_ALLOW_WHILE_IDLE,
    };
  }
  return trigger;
}

async function syncBackgroundTask(shouldRun: boolean): Promise<void> {
  try {
    const registered = await TaskManager.isTaskRegisteredAsync(DEADLINE_REMINDER_TASK);
    if (shouldRun && !registered) {
      const status = await BackgroundTask.getStatusAsync();
      if (status !== BackgroundTask.BackgroundTaskStatus.Available) return;
      await BackgroundTask.registerTaskAsync(DEADLINE_REMINDER_TASK, { minimumInterval: TASK_INTERVAL_MIN });
    } else if (!shouldRun && registered) {
      await BackgroundTask.unregisterTaskAsync(DEADLINE_REMINDER_TASK);
    }
  } catch (e) {
    console.warn('[DeadlineReminder] background task register failed', e);
  }
}

async function hasLinkedAccount(settings: DeadlineReminderSettings): Promise<{ lms: boolean; library: boolean }> {
  const [lms, lib] = await Promise.all([
    LmsAuthService.getCredentials().catch(() => null),
    settings.libraryRoomEnabled ? LibraryAuthService.getCredentials().catch(() => null) : Promise.resolve(null),
  ]);
  return { lms: Boolean(lms), library: Boolean(lib) };
}

async function ensureChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await notifee.createChannel({
    id: DEADLINE_REMINDER_CHANNEL_ID,
    name: '과제·학습 마감 및 예약 알림',
    description: '이러닝 과제·퀴즈·동영상 학습 마감 전, 도서관 스터디룸 예약 전 알림',
    importance: AndroidImportance.HIGH,
    sound: 'default',
    vibration: true,
  });
}

export const DeadlineReminderScheduler = {
  async getSettings(): Promise<DeadlineReminderSettings> {
    try {
      const raw = await SecureStore.getItemAsync(SETTINGS_KEY);
      return sanitizeSettings(raw ? JSON.parse(raw) : null);
    } catch {
      return { ...DEFAULT_DEADLINE_REMINDER_SETTINGS };
    }
  },

  async saveSettings(patch: Partial<DeadlineReminderSettings>): Promise<DeadlineReminderSettings> {
    const current = await this.getSettings();
    let optInStatus = patch.optInStatus;
    if (optInStatus === undefined) {
      if (patch.enabled === true) {
        optInStatus = 'accepted';
      } else if (patch.enabled === false && current.optInStatus === 'unasked') {
        optInStatus = 'dismissed';
      }
    }
    const next = sanitizeSettings({
      ...current,
      ...patch,
      ...(optInStatus !== undefined ? { optInStatus } : {}),
    });
    if (next.enabled) {
      const exact = await canScheduleExactAlarms();
      if (!exact) {
        throw new Error('EXACT_ALARM_PERMISSION_REQUIRED');
      }
    }
    // 백그라운드 작업이 잠긴 기기에서도 읽을 수 있게 AFTER_FIRST_UNLOCK로 저장
    await saveDeviceSecret(SETTINGS_KEY, JSON.stringify(next));
    await this.syncFromCache();
    const linked = await hasLinkedAccount(next);
    await syncBackgroundTask(next.enabled && (linked.lms || linked.library));
    if (next.enabled && !current.enabled) {
      void this.refresh();
    }
    return next;
  },

  /**
   * 네트워크 없이 캐시만으로 예약 알림을 다시 맞춘다.
   * 캐시가 덮지 못하는 범위(limit에 잘린 뒤쪽 등)의 기존 알림은 건드리지 않는다.
   */
  async syncFromCache(now: number = Date.now()): Promise<void> {
    if (syncing) {
      resyncQueued = true;
      return syncing;
    }
    syncing = (async () => {
      try {
        const settings = await this.getSettings();
        const exact = await canScheduleExactAlarms();
        if (!exact) {
          // 하드 게이트: 정확한 알람 권한이 없으면 새 예약을 하지 않고 기존 dlr_* 알림을 모두 취소한다.
          const existing = await notifee.getTriggerNotificationIds().catch(() => [] as string[]);
          const ours = existing.filter((id) => id.startsWith(ID_PREFIX));
          if (ours.length) await notifee.cancelTriggerNotifications(ours).catch(() => {});
          return;
        }
        const [lmsEntry, roomEntry] = await Promise.all([
          ScrapeCache.latestByRule('lms.upcoming'),
          ScrapeCache.latestByRule('library.myRoomCharges'),
        ]);

        const desired: PlannedReminder[] = [];
        if (lmsEntry) desired.push(...planLmsReminders(lmsEntry.data?.events || [], settings, now, exact));
        if (roomEntry) desired.push(...planRoomReminders(unwrapList(roomEntry.data), settings, now, exact));
        desired.sort((a, b) => a.fireAt - b.fireAt);
        const kept = desired.slice(0, MAX_SCHEDULED);
        const keptIds = new Set(kept.map((r) => r.id));

        // 지금 OS에 걸려 있는 우리 알림 중 더는 필요 없는 것 취소
        const existing = await notifee.getTriggerNotifications().catch(() => []);
        const lmsCov = lmsEntry ? lmsCoverage(lmsEntry) : null;
        const stale: string[] = [];
        for (const t of existing) {
          const id = t.notification?.id;
          if (!id || !id.startsWith(ID_PREFIX) || keptIds.has(id)) continue;
          if (!settings.enabled) {
            stale.push(id);
            continue;
          }
          if (id.startsWith(LMS_ID_PREFIX)) {
            if (!lmsEntry) continue; // 근거 데이터가 없으면 유지
            const due = Number(t.notification?.data?.dueTime) || 0;
            const dueSec = due / 1000;
            // 캐시가 확실히 덮는 범위 안인데 목록에 없으면 제출 완료/삭제된 것
            if (lmsCov && dueSec >= lmsCov.fromSec && dueSec <= lmsCov.toSec) stale.push(id);
            else if (due <= now) stale.push(id);
            // 개수 제한(MAX_SCHEDULED)으로 밀려난 것도 취소
            else if (desired.some((d) => d.id === id)) stale.push(id);
          } else if (id.startsWith(ROOM_ID_PREFIX)) {
            if (!roomEntry && settings.libraryRoomEnabled) continue;
            stale.push(id);
          } else {
            stale.push(id);
          }
        }
        if (stale.length) await notifee.cancelTriggerNotifications(stale).catch(() => {});

        if (kept.length) await ensureChannel();
        for (const r of kept) {
          try {
            // 같은 id로 다시 만들면 내용·시각이 갱신된다(마감 연장 반영).
            await notifee.createTriggerNotification(
              {
                id: r.id,
                title: r.title,
                body: r.body,
                data: r.data,
                ios: { sound: 'default' },
                android: {
                  channelId: DEADLINE_REMINDER_CHANNEL_ID,
                  pressAction: { id: 'default' },
                  importance: AndroidImportance.HIGH,
                },
              },
              triggerFor(r.fireAt, exact)
            );
          } catch (e) {
            console.warn('[DeadlineReminder] schedule failed', r.id, e);
          }
        }
      } catch (e) {
        console.warn('[DeadlineReminder] sync failed', e);
      } finally {
        syncing = null;
        if (resyncQueued) {
          resyncQueued = false;
          void this.syncFromCache();
        }
      }
    })();
    return syncing;
  },

  /**
   * LMS 마감 일정과 도서관 내 예약을 원본에서 다시 받아(캐시 갱신) 예약 알림을 맞춘다.
   * 계정이 연동되지 않은 도메인은 조회하지 않는다.
   */
  async refresh(opts: { force?: boolean } = {}): Promise<void> {
    const settings = await this.getSettings();
    if (!settings.enabled) {
      await this.syncFromCache();
      return;
    }
    const policy = opts.force ? 'network-only' : 'default';
    const nowSec = Math.floor(Date.now() / 1000);
    const tasks: Promise<unknown>[] = [];
    const linked = await hasLinkedAccount(settings);

    if (linked.lms) {
      tasks.push(
        executeAgentAction(
          {
            actionId: `reminder_lms_upcoming_${Date.now()}`,
            authDomain: 'LMS',
            request: {
              method: 'GET',
              url: 'https://lms.inu.ac.kr/webservice/rest/server.php',
              params: {
                wsfunction: 'core_calendar_get_action_events_by_timesort',
                timesortfrom: nowSec - 86400 * 2,
                timesortto: nowSec + 86400 * LMS_LOOKAHEAD_DAYS,
                limitnum: LMS_FETCH_LIMIT,
              },
            },
          },
          { cachePolicy: policy }
        )
      );
    }
    if (linked.library) {
      tasks.push(
        executeAgentAction(
          {
            actionId: `reminder_lib_rooms_${Date.now()}`,
            authDomain: 'LIBRARY',
            request: { method: 'GET', url: 'https://lib.inu.ac.kr/pyxis-api/1/api/room-charges' },
          },
          { cachePolicy: policy }
        )
      );
    }
    await Promise.allSettled(tasks);
    await saveDeviceSecret(LAST_REFRESH_KEY, String(Date.now())).catch(() => {});
    // 새 응답은 subscribe 경로로도 반영되지만, 캐시 적중(네트워크 생략)일 때를 위해 직접 한 번 더.
    await this.syncFromCache();
  },

  /** 마지막 원본 조회가 `maxAgeMs`보다 오래됐을 때만 refresh. */
  async refreshIfStale(maxAgeMs: number, timeoutMs?: number): Promise<boolean> {
    const last = Number((await SecureStore.getItemAsync(LAST_REFRESH_KEY).catch(() => null)) || 0);
    if (Date.now() - last < maxAgeMs) return false;
    const run = this.refresh();
    if (timeoutMs) {
      await Promise.race([run, new Promise((r) => setTimeout(r, timeoutMs))]);
    } else {
      await run;
    }
    return true;
  },

  async cancelAll(): Promise<void> {
    const ids = await notifee.getTriggerNotificationIds().catch(() => [] as string[]);
    const ours = ids.filter((id) => id.startsWith(ID_PREFIX));
    if (ours.length) await notifee.cancelTriggerNotifications(ours).catch(() => {});
    await SecureStore.deleteItemAsync(LAST_REFRESH_KEY).catch(() => {});
    await syncBackgroundTask(false);
  },

  /** 웹 설정 화면용: Android에서 정확한 알람 권한이 없으면 안내 후 설정 화면을 열 수 있다. */
  async getStatus(): Promise<
    DeadlineReminderSettings & {
      exactAlarmAllowed: boolean;
      scheduledCount: number;
      lastRefreshedAt: number | null;
    }
  > {
    const [settings, exactAlarmAllowed, ids, lastRaw] = await Promise.all([
      this.getSettings(),
      canScheduleExactAlarms(),
      notifee.getTriggerNotificationIds().catch(() => [] as string[]),
      SecureStore.getItemAsync(LAST_REFRESH_KEY).catch(() => null),
    ]);
    const parsedLast = Number(lastRaw);
    return {
      ...settings,
      exactAlarmAllowed,
      scheduledCount: ids.filter((id) => id.startsWith(ID_PREFIX)).length,
      lastRefreshedAt: Number.isFinite(parsedLast) && parsedLast > 0 ? parsedLast : null,
    };
  },

  async openExactAlarmSettings(): Promise<void> {
    if (Platform.OS === 'android') await notifee.openAlarmPermissionSettings();
  },

  /**
   * 앱 시작 시 한 번: 캐시 갱신 구독, 포그라운드 복귀 시 재조회, OS 백그라운드 작업 등록.
   * 포그라운드 복귀가 가장 싸고 확실한 갱신 시점이라 주력으로 쓰고,
   * OS 백그라운드 작업은 앱을 오래 안 열 때의 보조 수단이다.
   */
  start(): void {
    if (!subscribed) {
      subscribed = true;
      ScrapeCache.subscribe((ruleId) => {
        if (ruleId !== 'lms.upcoming' && ruleId !== 'library.myRoomCharges') return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void this.syncFromCache();
        }, 1500);
      });
    }
    if (!appStateSubscribed) {
      appStateSubscribed = true;
      AppState.addEventListener('change', (state) => {
        if (state === 'active') void this.refreshIfStale(FOREGROUND_REFRESH_MIN_MS);
      });
    }
    void (async () => {
      await this.refreshIfStale(FOREGROUND_REFRESH_MIN_MS);
      const settings = await this.getSettings();
      const linked = await hasLinkedAccount(settings);
      await syncBackgroundTask(settings.enabled && (linked.lms || linked.library));
      // 권한이 나중에 바뀌었을 수 있으니(Android 알람 권한 등) 예약 방식을 다시 맞춘다.
      await this.syncFromCache();
    })();
  },

  /** 테스트 전용 */
  __resetForTests(): void {
    syncing = null;
    resyncQueued = false;
    subscribed = false;
    appStateSubscribed = false;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
  },
};

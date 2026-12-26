/**
 * 스크래핑(이러닝 LMS / 학산도서관) 응답 로컬 캐시.
 *
 * `executeAgentAction`을 감싸서, 바뀌는 속도에 비해 다시 가져오는 비용이 큰 GET
 * 응답만 골라 기기에 저장한다. 웹은 지금처럼 `executeAgentAction`만 부르면 되고
 * (브릿지 계약 변경 없음), 응답에 `cache` 메타가 덧붙는다.
 *
 * - **신선(TTL 이내)**: 네트워크 없이 캐시로 즉시 응답.
 * - **만료**: 네트워크로 받아 캐시 갱신.
 * - **네트워크/인증 실패**: `staleMaxMs` 이내의 캐시가 있으면 그걸로 응답(`stale: true`).
 *   오프라인·LMS 점검 중에도 마감 일정은 보인다.
 * - 실시간성이 핵심인 것(열람실 잔여석, 좌석 배치도, 스터디룸 시간표, 내 좌석)은
 *   규칙에 없으므로 캐시하지 않는다. 빈자리 감시도 항상 원본을 본다.
 * - 같은 키의 GET이 동시에 들어오면 네트워크 요청은 하나만 보낸다.
 * - 쓰기(POST/DELETE 등)가 성공하면 그 도메인의 "내 정보" 캐시를 무효화한다.
 *
 * 저장소는 expo-file-system(앱 document 디렉터리, 앱 샌드박스 내부)이다.
 * SecureStore는 값 크기 제한(약 2KB) 때문에 강좌 콘텐츠 같은 응답을 담을 수 없다.
 * 파일 접근이 실패해도(테스트 환경 등) 메모리 캐시로만 동작하고 요청은 막지 않는다.
 */
import { Directory, File, Paths } from 'expo-file-system';
import type { ClientActionInstruction, ClientActionResult } from './agentActionExecutor';
import { SPACE_JEMULPO_ROOMS_URL, SPACE_MICHUHOL_ROOMS_URL, SPACE_ROOMS_URL } from './spaceReservation';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 시간창 재사용 허용 오차(초). 14일 창의 끝 하루는 TTL(10분) 동안 빠져도 무방하다. */
const WINDOW_SLACK_SEC = 24 * 60 * 60;

const LMS_REST_URL = 'https://lms.inu.ac.kr/webservice/rest/server.php';
const LIB_API_PREFIX = 'https://lib.inu.ac.kr/pyxis-api/1/api';

/** 캐시 저장 형식 버전. 구조가 바뀌면 올려서 옛 캐시를 버린다. */
const CACHE_VERSION = 1;
const CACHE_DIR_NAME = 'scrape-cache';
const INDEX_FILE_NAME = 'index.json';
const MAX_ENTRIES = 150;
/** 이보다 큰 응답은 저장하지 않는다(강좌 콘텐츠도 보통 수십 KB). */
const MAX_ENTRY_BYTES = 512 * 1024;

/** 키·매칭에서 무시하는 파라미터(인증/포맷용) */
const IGNORED_PARAMS = new Set(['wstoken', 'moodlewsrestformat']);

export type CachePolicy = 'default' | 'network-only' | 'cache-first';

export interface CacheMeta {
  hit: boolean;
  stale: boolean;
  cachedAt: number;
  rule: string;
}

export type CachedActionResult = ClientActionResult & { cache?: CacheMeta };

type Params = Record<string, string>;

interface CacheRule {
  id: string;
  authDomain: ClientActionInstruction['authDomain'];
  /** 쿼리 제외 URL + 파라미터로 판정 */
  match: (baseUrl: string, params: Params) => boolean;
  ttlMs: number;
  /** 실패 시 이 나이까지의 캐시로 대신 응답 */
  staleMaxMs: number;
  /** 키에서 뺄 파라미터(요청마다 바뀌는 시간창 등) */
  volatileParams?: string[];
  /** 같은 키라도 그대로 재사용할 수 있는지 + 요청에 맞게 잘라낸 데이터 */
  reuse?: (entry: CacheEntry, params: Params, slackSec: number) => { ok: true; data: any } | { ok: false };
  /** 이 도메인의 쓰기가 성공하면 지울 캐시인지 */
  invalidateOnMutation?: boolean;
}

export interface CacheEntry {
  v: number;
  key: string;
  rule: string;
  authDomain: string;
  cachedAt: number;
  params: Params;
  data: any;
}

const lmsFn = (fn: string) => (url: string, p: Params) => url === LMS_REST_URL && p.wsfunction === fn;
const libPath = (path: string) => (url: string) => url === `${LIB_API_PREFIX}${path}`;

const num = (v: string | undefined): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * 캘린더 액션 이벤트(마감 예정 과제·퀴즈·동영상 학습)는 요청마다 `timesortfrom/to`가
 * 현재 시각 기준으로 바뀐다. 시간창은 키에서 빼고, 캐시된 시간창이 요청 시간창을
 * 덮을 때만 재사용하면서 요청 범위로 잘라 돌려준다.
 */
function reuseCalendarWindow(
  entry: CacheEntry,
  params: Params,
  slackSec: number
): { ok: true; data: any } | { ok: false } {
  if (!Array.isArray(entry.data?.events)) return { ok: false };
  const events: any[] = entry.data.events;

  const cFrom = num(entry.params.timesortfrom) ?? 0;
  const cTo = num(entry.params.timesortto) ?? Number.MAX_SAFE_INTEGER;
  const cLimit = num(entry.params.limitnum);
  const rFrom = num(params.timesortfrom) ?? 0;
  const rTo = num(params.timesortto) ?? Number.MAX_SAFE_INTEGER;
  const rLimit = num(params.limitnum);

  // 요청 시간창은 호출 시각마다 몇 초씩 밀리므로 slack만큼은 덮지 못해도 재사용한다.
  if (cFrom > rFrom + slackSec || cTo + slackSec < rTo) return { ok: false };

  // 캐시 응답이 limit에 걸려 잘렸다면, 마지막 이벤트가 요청 끝 시각을 넘어야 범위가 온전하다.
  const truncated = cLimit !== undefined && events.length >= cLimit;
  if (truncated) {
    const last = events[events.length - 1]?.timesort ?? 0;
    if (last + slackSec < rTo) {
      // 요청 범위 안에서 rLimit개만 필요하고 그만큼은 이미 있으면 여전히 충분하다.
      const inRange = events.filter((e) => e.timesort >= rFrom && e.timesort <= rTo);
      if (rLimit === undefined || inRange.length < rLimit) return { ok: false };
    }
  }

  let filtered = events.filter((e) => typeof e?.timesort === 'number' && e.timesort >= rFrom && e.timesort <= rTo);
  if (rLimit !== undefined) filtered = filtered.slice(0, rLimit);
  return { ok: true, data: { ...entry.data, events: filtered } };
}

/**
 * 캐시 가치가 높은 요청 목록. 바뀌는 속도(TTL)와 오프라인 대체 허용 나이(staleMaxMs)를 함께 정한다.
 */
export const CACHE_RULES: CacheRule[] = [
  // ── 이러닝(LMS) ──────────────────────────────────────────
  {
    id: 'lms.upcoming',
    authDomain: 'LMS',
    match: lmsFn('core_calendar_get_action_events_by_timesort'),
    ttlMs: 10 * MINUTE,
    staleMaxMs: 3 * DAY,
    volatileParams: ['timesortfrom', 'timesortto', 'limitnum'],
    reuse: reuseCalendarWindow,
    invalidateOnMutation: true,
  },
  {
    id: 'lms.completion',
    authDomain: 'LMS',
    match: lmsFn('core_completion_get_activities_completion_status'),
    ttlMs: 15 * MINUTE,
    staleMaxMs: 3 * DAY,
    invalidateOnMutation: true,
  },
  {
    id: 'lms.assignments',
    authDomain: 'LMS',
    match: lmsFn('mod_assign_get_assignments'),
    ttlMs: HOUR,
    staleMaxMs: 7 * DAY,
  },
  {
    id: 'lms.courseContents',
    authDomain: 'LMS',
    match: lmsFn('core_course_get_contents'),
    ttlMs: 6 * HOUR,
    staleMaxMs: 14 * DAY,
  },
  {
    id: 'lms.grades',
    authDomain: 'LMS',
    match: lmsFn('gradereport_overview_get_course_grades'),
    ttlMs: 6 * HOUR,
    staleMaxMs: 14 * DAY,
  },
  {
    id: 'lms.courses',
    authDomain: 'LMS',
    match: lmsFn('core_enrol_get_users_courses'),
    ttlMs: 12 * HOUR,
    staleMaxMs: 30 * DAY,
  },
  // ── 학산도서관 ───────────────────────────────────────────
  {
    // 스터디룸/세미나실 목록(시설 정보). 예약 가능 시간은 `/rooms/{id}`라 여기 안 걸린다.
    id: 'library.studyRooms',
    authDomain: 'LIBRARY',
    match: libPath('/rooms'),
    ttlMs: DAY,
    staleMaxMs: 30 * DAY,
  },
  {
    // 내 스터디룸 예약 목록 — 예약 시작 알림 스케줄링의 원천
    id: 'library.myRoomCharges',
    authDomain: 'LIBRARY',
    match: libPath('/room-charges'),
    ttlMs: 5 * MINUTE,
    staleMaxMs: DAY,
    invalidateOnMutation: true,
  },
  {
    id: 'library.favoriteSeats',
    authDomain: 'LIBRARY',
    match: libPath('/favorite-seats'),
    ttlMs: HOUR,
    staleMaxMs: 7 * DAY,
    invalidateOnMutation: true,
  },
  {
    id: 'library.seatHistory',
    authDomain: 'LIBRARY',
    match: libPath('/seat-charge-histories'),
    ttlMs: 30 * MINUTE,
    staleMaxMs: 7 * DAY,
    invalidateOnMutation: true,
  },
  // ── 공간관리시스템 ───────────────────────────────────────
  {
    // 건물·캠퍼스별 공간 목록(시설 정보). 예약 현황, 빈 시간과 내 예약은 바로 바뀌므로 캐시하지 않는다.
    id: 'space.rooms',
    authDomain: 'SPACE',
    match: (url) => [SPACE_ROOMS_URL, SPACE_MICHUHOL_ROOMS_URL, SPACE_JEMULPO_ROOMS_URL].includes(url),
    ttlMs: DAY,
    staleMaxMs: 30 * DAY,
  },
];

/** 실패 응답 중 "옛 캐시라도 보여주는 게 나은" 것 */
function isFallbackWorthy(result: ClientActionResult): boolean {
  if (result.success) return false;
  const code = result.errorCode || '';
  if (code === 'UNAUTHORIZED_TARGET') return false;
  if (code === 'NETWORK_EXCEPTION' || code === 'AUTH_REQUIRED') return true;
  if (typeof result.statusCode === 'number' && result.statusCode >= 500) return true;
  return /^HTTP_5\d\d$/.test(code);
}

function splitUrl(instruction: ClientActionInstruction): { baseUrl: string; params: Params } | null {
  try {
    const u = new URL(instruction.request.url);
    const params: Params = {};
    u.searchParams.forEach((v, k) => {
      if (!IGNORED_PARAMS.has(k)) params[k] = v;
    });
    Object.entries(instruction.request.params || {}).forEach(([k, v]) => {
      if (!IGNORED_PARAMS.has(k) && v !== undefined && v !== null) params[k] = String(v);
    });
    return { baseUrl: `${u.origin}${u.pathname}`.replace(/\/+$/, ''), params };
  } catch {
    return null;
  }
}

function buildKey(rule: CacheRule, baseUrl: string, params: Params): string {
  const volatile = new Set(rule.volatileParams || []);
  const stable = Object.keys(params)
    .filter((k) => !volatile.has(k))
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return `${rule.authDomain}|${baseUrl}|${stable}`;
}

export function findRule(instruction: ClientActionInstruction): { rule: CacheRule; key: string; params: Params } | null {
  if ((instruction.request.method || 'GET').toUpperCase() !== 'GET') return null;
  if (instruction.actionType === 'DOWNLOAD' || instruction.downloadMetadata) return null;
  const split = splitUrl(instruction);
  if (!split) return null;
  const rule = CACHE_RULES.find((r) => r.authDomain === instruction.authDomain && r.match(split.baseUrl, split.params));
  if (!rule) return null;
  return { rule, key: buildKey(rule, split.baseUrl, split.params), params: split.params };
}

// ── 저장소 ───────────────────────────────────────────────────

/** 파일명은 키의 해시(FNV-1a 32bit 두 개) */
function fileNameFor(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x811c9dc5) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}.json`;
}

interface IndexItem {
  file: string;
  rule: string;
  authDomain: string;
  cachedAt: number;
}

const memory = new Map<string, CacheEntry>();
let index: Record<string, IndexItem> | null = null;
let diskAvailable = true;

function cacheDir(): Directory | null {
  if (!diskAvailable) return null;
  try {
    const dir = new Directory(Paths.document, CACHE_DIR_NAME);
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    return dir;
  } catch {
    diskAvailable = false;
    return null;
  }
}

async function loadIndex(): Promise<Record<string, IndexItem>> {
  if (index) return index;
  index = {};
  const dir = cacheDir();
  if (!dir) return index;
  try {
    const f = new File(dir, INDEX_FILE_NAME);
    if (f.exists) {
      const parsed = JSON.parse(await f.text());
      if (parsed?.v === CACHE_VERSION && parsed.items && typeof parsed.items === 'object') {
        index = parsed.items;
      }
    }
  } catch {
    index = {};
  }
  return index!;
}

function persistIndex(): void {
  const dir = cacheDir();
  if (!dir || !index) return;
  try {
    new File(dir, INDEX_FILE_NAME).write(JSON.stringify({ v: CACHE_VERSION, items: index }));
  } catch (e) {
    console.warn('[scrapeCache] index write failed', e);
  }
}

async function readEntry(key: string): Promise<CacheEntry | null> {
  const mem = memory.get(key);
  if (mem) return mem;
  const idx = await loadIndex();
  const item = idx[key];
  const dir = item ? cacheDir() : null;
  if (!item || !dir) return null;
  try {
    const f = new File(dir, item.file);
    if (!f.exists) {
      delete idx[key];
      return null;
    }
    const entry: CacheEntry = JSON.parse(await f.text());
    if (entry?.v !== CACHE_VERSION || entry.key !== key) return null;
    memory.set(key, entry);
    return entry;
  } catch {
    return null;
  }
}

function deleteFile(name: string): void {
  const dir = cacheDir();
  if (!dir) return;
  try {
    const f = new File(dir, name);
    if (f.exists) f.delete();
  } catch {}
}

async function writeEntry(entry: CacheEntry): Promise<void> {
  memory.set(entry.key, entry);
  const idx = await loadIndex();
  const dir = cacheDir();
  if (!dir) return;
  try {
    const body = JSON.stringify(entry);
    if (body.length > MAX_ENTRY_BYTES) return;
    const file = fileNameFor(entry.key);
    new File(dir, file).write(body);
    idx[entry.key] = { file, rule: entry.rule, authDomain: entry.authDomain, cachedAt: entry.cachedAt };

    // 오래된 것부터 정리
    const keys = Object.keys(idx);
    if (keys.length > MAX_ENTRIES) {
      keys
        .sort((a, b) => idx[a].cachedAt - idx[b].cachedAt)
        .slice(0, keys.length - MAX_ENTRIES)
        .forEach((k) => {
          deleteFile(idx[k].file);
          delete idx[k];
          memory.delete(k);
        });
    }
    persistIndex();
  } catch (e) {
    console.warn('[scrapeCache] entry write failed', e);
  }
}

async function removeWhere(pred: (key: string, item: { rule: string; authDomain: string }) => boolean): Promise<void> {
  const idx = await loadIndex();
  let changed = false;
  for (const [key, entry] of memory) {
    if (pred(key, entry)) memory.delete(key);
  }
  for (const key of Object.keys(idx)) {
    if (pred(key, idx[key])) {
      deleteFile(idx[key].file);
      delete idx[key];
      changed = true;
    }
  }
  if (changed) persistIndex();
}

// ── 공개 API ─────────────────────────────────────────────────

const inflight = new Map<string, Promise<ClientActionResult>>();
type CacheListener = (ruleId: string, entry: CacheEntry) => void;
const listeners = new Set<CacheListener>();

export const ScrapeCache = {
  /**
   * `network`(실제 요청)를 캐시 정책에 따라 감싼다.
   * 규칙에 없는 요청은 그대로 통과한다.
   */
  async run(
    instruction: ClientActionInstruction,
    network: (i: ClientActionInstruction) => Promise<ClientActionResult>,
    policy: CachePolicy = 'default'
  ): Promise<CachedActionResult> {
    const method = (instruction.request.method || 'GET').toUpperCase();
    const found = findRule(instruction);

    if (!found) {
      const result = await network(instruction);
      // 쓰기 성공 → 같은 도메인의 "내 정보" 캐시 무효화 (예약/취소/연장 직후 목록이 옛것이면 안 됨)
      if (method !== 'GET' && result.success) {
        await this.invalidateMutable(instruction.authDomain);
      }
      return result;
    }

    const { rule, key, params } = found;
    const now = Date.now();
    const entry = policy === 'network-only' ? null : await readEntry(key);
    const reuse = (e: CacheEntry, p: Params, slack: number) =>
      rule.reuse ? rule.reuse(e, p, slack) : { ok: true as const, data: e.data };
    const reused = entry ? reuse(entry, params, WINDOW_SLACK_SEC) : null;
    const age = entry ? now - entry.cachedAt : Infinity;

    if (entry && reused?.ok && (age < rule.ttlMs || policy === 'cache-first')) {
      return {
        actionId: instruction.actionId,
        success: true,
        statusCode: 200,
        data: reused.data,
        cache: { hit: true, stale: age >= rule.ttlMs, cachedAt: entry.cachedAt, rule: rule.id },
      };
    }

    let pending = inflight.get(key);
    if (!pending) {
      pending = network(instruction).finally(() => inflight.delete(key));
      inflight.set(key, pending);
    }
    const result = await pending;

    if (result.success && result.data !== undefined && result.data !== null) {
      const fresh: CacheEntry = {
        v: CACHE_VERSION,
        key,
        rule: rule.id,
        authDomain: instruction.authDomain,
        cachedAt: Date.now(),
        params,
        data: result.data,
      };
      // 같은 키의 기존 캐시가 더 넓은 시간창이면 덮지 않는다(좁은 요청이 넓은 캐시를 지우지 않도록)
      const keepWider =
        entry && rule.reuse && age < rule.ttlMs && rule.reuse(fresh, entry.params, WINDOW_SLACK_SEC).ok === false;
      if (!keepWider) {
        await writeEntry(fresh);
        listeners.forEach((l) => {
          try {
            l(rule.id, fresh);
          } catch {}
        });
      }
      return { ...result, actionId: instruction.actionId, cache: { hit: false, stale: false, cachedAt: fresh.cachedAt, rule: rule.id } };
    }

    // 실패 대체는 시간창이 다소 어긋나도 "아무것도 없음"보다 낫다.
    const fallback = entry ? reuse(entry, params, Number.MAX_SAFE_INTEGER) : null;
    if (entry && fallback?.ok && age < rule.staleMaxMs && isFallbackWorthy(result)) {
      return {
        actionId: instruction.actionId,
        success: true,
        statusCode: 200,
        data: fallback.data,
        cache: { hit: true, stale: true, cachedAt: entry.cachedAt, rule: rule.id },
      };
    }

    return { ...result, actionId: instruction.actionId };
  },

  /** 규칙 id로 가장 최근 캐시 항목 (리마인더 스케줄러가 네트워크 없이 읽을 때) */
  async latestByRule(ruleId: string): Promise<CacheEntry | null> {
    const idx = await loadIndex();
    const candidates = new Set<string>();
    for (const [k, e] of memory) if (e.rule === ruleId) candidates.add(k);
    for (const k of Object.keys(idx)) if (idx[k].rule === ruleId) candidates.add(k);
    let best: CacheEntry | null = null;
    for (const k of candidates) {
      const e = await readEntry(k);
      if (e && (!best || e.cachedAt > best.cachedAt)) best = e;
    }
    return best;
  },

  /** 새 응답이 캐시에 저장될 때마다 호출 (웹이 LMS 화면을 열 때도 스케줄이 갱신되게) */
  subscribe(listener: CacheListener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  async invalidateMutable(authDomain: string): Promise<void> {
    const mutable = new Set(CACHE_RULES.filter((r) => r.invalidateOnMutation && r.authDomain === authDomain).map((r) => r.id));
    if (mutable.size === 0) return;
    await removeWhere((_k, item) => mutable.has(item.rule));
  },

  async clearDomain(authDomain: string): Promise<void> {
    await removeWhere((_k, item) => item.authDomain === authDomain);
  },

  /** 계정 연동 해제 시: 다른 사람의 과제 목록이 남지 않게 전부 지운다. */
  async clearAll(): Promise<void> {
    memory.clear();
    inflight.clear();
    index = {};
    const dir = cacheDir();
    if (!dir) return;
    try {
      dir.delete();
    } catch {}
    index = null;
  },

  /** 테스트 전용: 메모리 상태 초기화 */
  __resetForTests(): void {
    memory.clear();
    inflight.clear();
    listeners.clear();
    index = null;
    diskAvailable = true;
  },
};

/**
 * 공간관리시스템 예약 창(`reserve_map_popup.jsp`)에서 주간 빈 시간을 계산한다.
 *
 * 빈 시간은 서버가 주지 않고 페이지 스크립트의 `renderCalendar`가 계산한다. 여기서는
 * 그 규칙을 같은 순서로 옮겼다. 공간 목록의 "이용시간"은 학기 기준이라 방학에는 실제
 * 허용시간과 다르므로, 비어 있는지 답할 때는 반드시 이 결과를 써야 한다.
 *
 * 예약 창에는 신청자·승인 담당자의 이름과 연락처도 있으나 읽지 않는다.
 */
export interface SpaceTimeRange {
  start: string;
  end: string;
}

export interface SpaceDayAvailability {
  date: string;
  weekday: string;
  /** 예약 가능한 연속 구간(30분 단위) */
  free: SpaceTimeRange[];
  booked: (SpaceTimeRange & { title: string })[];
  /** 하루 전체를 예약할 수 없을 때의 이유 */
  closedReason?: string;
}

export interface SpaceAvailability {
  approval: string;
  /** 이 계정의 예약 한도 상태 ('예약가능' 등 사이트 문구 그대로) */
  limitStatus: string;
  bookableFrom: string;
  bookableUntil: string;
  /** 조회한 날짜가 속한 주의 일요일부터 토요일까지 */
  days: SpaceDayAvailability[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const WEEKDAY_KEYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** 사이트 시간표가 그리는 범위. 허용시간이 08:00부터여도 09:00 전은 고를 수 없다. */
const GRID_START_MIN = 9 * 60;
const GRID_END_MIN = 24 * 60;
const SLOT_MIN = 30;
/** `dateMax`가 이 값이면 사이트는 "상한 없음"으로 보고 학기 기간만 적용한다. */
const NO_MAX_DAYS = 180;

const toDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const toMs = (date: string) => Date.parse(`${date}T00:00:00Z`);
const toMinutes = (time: string) => {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
};
const toTime = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** 필요한 값이 없으면 페이지가 바뀐 것이다. 추측해서 "비어 있음"이라고 답하지 않는다. */
function readVar(html: string, name: string): string {
  const m = html.match(new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|(\\d+))\\s*;`));
  if (!m) throw new Error('공간 예약 가능 시간 형식을 해석하지 못했습니다.');
  return m[1] ?? m[2] ?? m[3];
}

function readList(html: string, name: string): string {
  // 예약 제목에도 `]`가 들어가므로 따옴표 안의 글자는 통째로 건너뛴다.
  const m = html.match(new RegExp(`${name}\\s*=\\s*\\[((?:'(?:\\\\.|[^'\\\\])*'|"(?:\\\\.|[^"\\\\])*"|[^'"\\]])*)\\]`));
  if (!m) throw new Error('공간 예약 가능 시간 형식을 해석하지 못했습니다.');
  return m[1];
}

function readRecords(html: string, name: string): Record<string, string>[] {
  return [...readList(html, name).matchAll(/\{((?:'(?:\\.|[^'\\])*'|[^'}])*)\}/g)].map((record) => {
    const row: Record<string, string> = {};
    for (const [, key, value] of record[1].matchAll(/(\w+)\s*:\s*'((?:\\.|[^'\\])*)'/g)) {
      row[key] = value.replace(/\\(.)/g, '$1');
    }
    return row;
  });
}

const within = (date: string, period: Record<string, string>) => date >= period.start && date <= period.end;

export function parseSpaceAvailability(html: string, date?: string, now: number = Date.now()): SpaceAvailability {
  const kstNow = new Date(now + KST_OFFSET_MS).toISOString();
  const today = kstNow.slice(0, 10);
  const nowMin = toMinutes(kstNow.slice(11, 16));

  const termStart = readVar(html, 'termStart');
  const termEnd = readVar(html, 'termEnd');
  const skip = { start: readVar(html, 'skipStart'), end: readVar(html, 'skipEnd') };
  const dateMin = Number(readVar(html, 'dateMin'));
  const dateMax = Number(readVar(html, 'dateMax'));
  const terms = readRecords(html, 'termPeriods');
  const controls = readRecords(html, 'controlPeriods');
  const reserved = readRecords(html, 'reservedSlots');
  const closedWeekdays = [...readList(html, 'unuseDaysRaw').matchAll(/["']([일월화수목금토])["']/g)].map((m) => m[1]);

  const dayReason = (day: string, weekday: string): string | undefined => {
    const diff = Math.round((toMs(day) - toMs(today)) / DAY_MS);
    if (controls.some((p) => within(day, p))) return '수업 및 학교 사정으로 예약 불가';
    if (skip.start && skip.end && within(day, skip)) return '학교 일정으로 예약 불가';
    if (day < termStart || day > termEnd || diff < dateMin || (dateMax !== NO_MAX_DAYS && diff > dateMax)) {
      return '예약 가능 기간이 아님';
    }
    if (closedWeekdays.includes(weekday)) return '예약 불가 요일';
    return undefined;
  };

  const base = toMs(date ?? today);
  const sunday = base - new Date(base).getUTCDay() * DAY_MS;
  const days = WEEKDAYS.map((weekday, i): SpaceDayAvailability => {
    const day = toDate(sunday + i * DAY_MS);
    const booked = reserved
      .filter((r) => r.date === day)
      .map((r) => ({ start: r.start, end: r.end, title: (r.text ?? '').replace(/^\[[^\]]*\]\s*/, '') }));
    const closedReason = dayReason(day, weekday);
    if (closedReason) return { date: day, weekday, free: [], booked, closedReason };

    const vacation = terms.some((p) => within(day, p)) ? '' : 'Vac';
    const allowStart = toMinutes(readVar(html, `allowStart${WEEKDAY_KEYS[i]}${vacation}`));
    const allowEnd = toMinutes(readVar(html, `allowEnd${WEEKDAY_KEYS[i]}${vacation}`));

    const free: SpaceTimeRange[] = [];
    for (let min = GRID_START_MIN; min < GRID_END_MIN; min += SLOT_MIN) {
      const time = toTime(min);
      const open =
        min >= allowStart &&
        min < allowEnd &&
        !(day === today && min < nowMin) &&
        !booked.some((r) => time >= r.start && time < r.end);
      if (!open) continue;
      const last = free[free.length - 1];
      const end = toTime(Math.min(min + SLOT_MIN, allowEnd));
      if (last?.end === time) last.end = end;
      else free.push({ start: time, end });
    }
    return { date: day, weekday, free, booked };
  });

  return {
    approval: html.match(/<input[^>]*name="reserve_approve"[^>]*value="([^"]*)"/)?.[1] ?? '',
    limitStatus: readVar(html, 'reserveLimitCheck'),
    bookableFrom: [termStart, toDate(toMs(today) + dateMin * DAY_MS)].sort()[1],
    bookableUntil:
      dateMax === NO_MAX_DAYS ? termEnd : [termEnd, toDate(toMs(today) + dateMax * DAY_MS)].sort()[0],
    days,
  };
}

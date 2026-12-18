import type { LibrarySeatTimeLiveActivityProps } from '../widgets/LibrarySeatTimeLiveActivity';

export const SEAT_ENDING_SOON_MINUTES = 30;

/**
 * 도서관(Pyxis) 시각 → ms. Pyxis는 "2026-12-11 18:00:00"처럼 시간대 없이 KST로 준다.
 * Hermes의 Date 파서는 공백 구분 형식을 보장하지 않으므로 직접 읽고, 시간대가 없으면 KST(+09:00)로 본다.
 * 숫자(ms)나 시간대가 붙은 ISO 문자열은 그대로 쓴다. 못 읽으면 NaN.
 */
export function parseLibraryTime(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const s = value.trim();
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return new Date(s).getTime();
  const [, y, mo, d, h, mi, sec, tz] = m;
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec || 0));
  if (!tz) return utc - 9 * 60 * 60 * 1000;
  if (tz === 'Z') return utc;
  const sign = tz[0] === '-' ? -1 : 1;
  const digits = tz.slice(1).replace(':', '');
  const offsetMin = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4));
  return utc - sign * offsetMin * 60 * 1000;
}

/** "제1열람실 (4F)" + "112" → "제1열람실 112번". 좌석 이름이 숫자가 아니면(예: "BFB-003") 그대로 붙인다. */
export function seatHeadline(roomName: string | undefined, seatNo: string): string {
  const room = (roomName || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  const seat = String(seatNo || '').trim();
  const seatText = !seat ? '' : /번$/.test(seat) ? seat : `${seat}번`;
  return [room, seatText].filter(Boolean).join(' ') || '도서관 좌석';
}

/**
 * Live Activity staleDate. 아직 "곧 종료" 전이면 종료 30분 전에 stale로 만들어 시스템이 다시 그리게 한다
 * (앱이 꺼져 있어도 노랑으로 바뀐다). 이미 30분 안이면 종료 시각.
 */
export function seatStaleDate(endTime: number, now = Date.now()): Date {
  const soon = endTime - SEAT_ENDING_SOON_MINUTES * 60 * 1000;
  return new Date(now < soon ? soon : endTime);
}

/** 이탈 상태 한 줄 문구. Live Activity와 Android 진행 알림이 같은 문구를 쓴다. */
export function seatAwayLabel(awayFrom: 'LIBRARY' | 'CAMPUS' | null): string | null {
  if (awayFrom === 'CAMPUS') return '학교 밖이에요 · 반납을 잊지 마세요';
  if (awayFrom === 'LIBRARY') return '도서관 밖이에요 · 다 쓰면 반납해 주세요';
  return null;
}

export function seatTimeLiveProps(
  session: { seatNo: string; roomName: string; startTime: number; endTime: number },
  phase: LibrarySeatTimeLiveActivityProps['phase'] = 'IN_USE',
  awayFrom: 'LIBRARY' | 'CAMPUS' | null = null,
): LibrarySeatTimeLiveActivityProps {
  return {
    phase,
    headline: seatHeadline(session.roomName, session.seatNo),
    startTimestamp: session.startTime,
    endTimestamp: session.endTime,
    endingSoonMinutes: SEAT_ENDING_SOON_MINUTES,
    // null이면 키를 아예 넣지 않는다 (기존 props와 동일하게 유지)
    ...(awayFrom ? { awayFrom } : {}),
  };
}

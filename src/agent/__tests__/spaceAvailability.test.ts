import { describe, it, expect } from '@jest/globals';
import { parseSpaceAvailability } from '../spaceAvailability';

const KEYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const NOW = Date.parse('2026-12-26T06:10:00Z'); // KST 토요일 15:10

/** 2026-12 실제 예약 창의 변수 형식 */
const page = (over: Record<string, string> = {}) => {
  const v: Record<string, string> = {
    dateMin: '0', dateMax: '180', termStart: '"2026-12-26"', termEnd: '"2027-02-28"',
    skipStart: '""', skipEnd: '""', reserveLimitCheck: '"예약가능"',
    termPeriods: "[ {start:'2026-09-01',end:'2026-12-21'} ]",
    unuseDaysRaw: '[ "", "", "", "", "" ]', reservedSlots: '[ ]', controlPeriods: '[ ]',
    ...over,
  };
  const allow = KEYS.map(
    (k) => `var allowStart${k} = "09:00"; var allowEnd${k} = "22:00"; var allowStart${k}Vac = "09:00"; var allowEnd${k}Vac = "17:00";`
  ).join('\n');
  return `<input type="hidden" name="reserve_approve" value="승인필요">
    <input name="phone1" value="010-0000-0000"><script>
    ${Object.entries(v).map(([k, x]) => `const ${k} = ${x};`).join('\n')}\n${allow}</script>`;
};
const day = (html: string, date: string) =>
  parseSpaceAvailability(html, date, NOW).days.find((d) => d.date === date)!;

describe('parseSpaceAvailability', () => {
  it('조회한 날짜가 속한 일~토를 돌려주고, 방학에는 방학 허용시간을 쓴다', () => {
    const result = parseSpaceAvailability(page(), '2026-12-30', NOW);
    expect(result.days.map((d) => d.date)).toEqual([
      '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02',
    ]);
    expect(result.days[3].free).toEqual([{ start: '09:00', end: '17:00' }]);
    expect(JSON.stringify(result)).not.toContain('010-');
  });

  it('학기 중에는 학기 허용시간을 쓴다', () => {
    const html = page({ termPeriods: "[ {start:'2026-12-01',end:'2026-12-31'} ]" });
    expect(day(html, '2026-12-30').free).toEqual([{ start: '09:00', end: '22:00' }]);
  });

  it('예약된 칸을 빼며, 제목에 괄호와 따옴표가 있어도 깨지지 않는다', () => {
    const html = page({
      reservedSlots: `[ {date:'2026-12-30',start:'10:00',end:'10:50',text:'[10:00~10:50] A\\'s [특강]; {1}'},{date:'2026-12-30',start:'13:00',end:'14:00',text:'x'} ]`,
    });
    const d = day(html, '2026-12-30');
    expect(d.free).toEqual([
      { start: '09:00', end: '10:00' },
      { start: '11:00', end: '13:00' },
      { start: '14:00', end: '17:00' },
    ]);
    expect(d.booked[0].title).toBe("A's [특강]; {1}");
  });

  it('요일·통제·학교 일정·예약 기간 제한을 이유와 함께 닫는다', () => {
    expect(day(page({ unuseDaysRaw: '[ "수", "", "" ]' }), '2026-12-30').closedReason).toBe('예약 불가 요일');
    expect(day(page({ controlPeriods: "[ {start:'2026-12-30',end:'2026-12-30'} ]" }), '2026-12-30').closedReason).toContain('학교 사정');
    expect(day(page({ skipStart: '"2026-12-29"', skipEnd: '"2026-12-31"' }), '2026-12-30').closedReason).toContain('학교 일정');
    expect(day(page(), '2027-03-01').closedReason).toContain('기간');
    const limited = page({ dateMin: '1', dateMax: '5' });
    expect(day(limited, '2026-12-26').closedReason).toContain('기간');
    expect(day(limited, '2026-12-31').closedReason).toBeUndefined();
    expect(day(limited, '2027-01-01').closedReason).toContain('기간');
    expect(parseSpaceAvailability(limited, '2026-12-30', NOW)).toMatchObject({
      bookableFrom: '2026-12-27', bookableUntil: '2026-12-31',
    });
  });

  it('오늘의 이미 지난 시간은 빼고, 형식이 바뀌면 비었다고 답하지 않고 오류를 낸다', () => {
    expect(day(page(), '2026-12-26').free).toEqual([{ start: '15:30', end: '17:00' }]);
    expect(() => parseSpaceAvailability(page().replace('reservedSlots', 'renamed'), '2026-12-30', NOW)).toThrow();
  });
});

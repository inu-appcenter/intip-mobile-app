import { describe, it, expect, jest } from '@jest/globals';
jest.mock('expo-widgets', () => ({ createLiveActivity: jest.fn(() => ({ getInstances: () => [] })) }));

import { parseLibraryTime, seatHeadline, seatStaleDate, seatTimeLiveProps } from '../seatSession';

const KST_18 = Date.UTC(2026, 11, 11, 9, 0, 0); // 2026-12-11 18:00 KST

describe('parseLibraryTime', () => {
  it('시간대 없는 Pyxis 문자열은 KST', () => {
    expect(parseLibraryTime('2026-12-11 18:00:00')).toBe(KST_18);
    expect(parseLibraryTime('2026-12-11 18:00')).toBe(KST_18);
    expect(parseLibraryTime('2026-12-11T18:00:00')).toBe(KST_18);
  });
  it('시간대가 있으면 그대로', () => {
    expect(parseLibraryTime('2026-12-11T09:00:00Z')).toBe(KST_18);
    expect(parseLibraryTime('2026-12-11T18:00:00+09:00')).toBe(KST_18);
    expect(parseLibraryTime('2026-12-11T18:00:00.000+0900')).toBe(KST_18);
  });
  it('숫자·숫자 문자열은 ms', () => {
    expect(parseLibraryTime(KST_18)).toBe(KST_18);
    expect(parseLibraryTime(String(KST_18))).toBe(KST_18);
  });
  it('못 읽으면 NaN', () => {
    expect(parseLibraryTime('')).toBeNaN();
    expect(parseLibraryTime(undefined)).toBeNaN();
    expect(parseLibraryTime('내일')).toBeNaN();
  });
});

describe('seatHeadline', () => {
  it('열람실 위치 괄호는 빼고 번호에 "번"', () => {
    expect(seatHeadline('제1열람실 (4F)', '112')).toBe('제1열람실 112번');
  });
  it('이미 "번"이거나 숫자가 아닌 좌석', () => {
    expect(seatHeadline('제1열람실', '112번')).toBe('제1열람실 112번');
    expect(seatHeadline('ICT라운지 (이룸관B1F)', 'BFB-003')).toBe('ICT라운지 BFB-003번');
  });
  it('빈 값', () => {
    expect(seatHeadline(undefined, '')).toBe('도서관 좌석');
  });
});

describe('seatStaleDate', () => {
  it('30분 넘게 남았으면 종료 30분 전', () => {
    expect(seatStaleDate(KST_18, KST_18 - 2 * 60 * 60 * 1000).getTime()).toBe(KST_18 - 30 * 60 * 1000);
  });
  it('30분 안이면 종료 시각', () => {
    expect(seatStaleDate(KST_18, KST_18 - 10 * 60 * 1000).getTime()).toBe(KST_18);
  });
});

describe('seatTimeLiveProps', () => {
  it('props', () => {
    expect(
      seatTimeLiveProps({ seatNo: '112', roomName: '제1열람실', startTime: KST_18 - 4 * 3600e3, endTime: KST_18 }),
    ).toEqual({
      phase: 'IN_USE',
      headline: '제1열람실 112번',
      startTimestamp: KST_18 - 4 * 3600e3,
      endTimestamp: KST_18,
      endingSoonMinutes: 30,
    });
  });
  it('awayFrom이 있으면 props에 포함되고, null이면 키가 없다', () => {
    const s = { seatNo: '112', roomName: '제1열람실', startTime: KST_18 - 4 * 3600e3, endTime: KST_18 };
    expect(seatTimeLiveProps(s, 'IN_USE', 'LIBRARY').awayFrom).toBe('LIBRARY');
    expect(seatTimeLiveProps(s, 'IN_USE', 'CAMPUS').awayFrom).toBe('CAMPUS');
    expect('awayFrom' in seatTimeLiveProps(s, 'IN_USE', null)).toBe(false);
    expect('awayFrom' in seatTimeLiveProps(s)).toBe(false);
  });
});

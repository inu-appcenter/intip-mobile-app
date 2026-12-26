import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { executeAgentAction } from '../agentActionExecutor';
import { AcademicScraperManager } from '../AcademicScraperWebView';
import { PortalSecureStore } from '../secureStore';
import { ScrapeCache } from '../scrapeCache';
import { SpaceAgentTools } from '../spaceTools';
import {
  SpaceNpeError,
  isSpaceDocument,
  isSpaceSessionMissing,
  parseSpaceEvents,
  parseSpaceMyReservations,
  parseSpaceRooms,
  parseSpaceDetail,
  redactUrl,
} from '../spaceReservation';
import { resolveSpaceRequest } from '../spaceRequest';

jest.mock('../../native/downloads', () => ({ saveDownload: jest.fn() }));
jest.mock('../secureStore', () => ({ PortalSecureStore: { getCredentials: jest.fn() } }));
jest.mock('../AcademicScraperWebView', () => ({ AcademicScraperManager: { executeErpAction: jest.fn() } }));

// 2026-12 실제 페이지의 마크업 구조. 개인정보는 가짜 값이다.
const ROOMS_HTML = `
<div class="room-card" style="x">
  <div class="room-image"></div><div class="room-info"><h3><div class="room-info"><h3>
  <span>102A호 [스터디룸-5]</span>
  <button onclick="checkAndOpen('127', 'FL01', '102A')">예약하기</button>
  <button onclick="openStatusPopup('127', 'FL01', '102A')">예약현황</button></h3></div></h3>
  <table class="room-table"><tr>
    <td class="label">수용인원</td> <td class="value">10명</td>
    <td class="notice-label" rowspan="4">주의사항</td>
    <td class="notice-content" rowspan="4"><div class="notice-scroll">○ 안내<br>음식물 &amp; 음료 금지</div></td></tr>
    <tr><td class="label">이용시간</td><td class="value"> 월 09:00 ~ 22:00 <br>(최대 3시간)</td></tr>
    <tr><td class="label">통제요일</td><td class="value">일 토 </td></tr>
    <tr><td class="label">승인필요여부</td><td class="value">승인필요</td></tr></table></div></div>
<div class="room-card">검색 결과가 없습니다.</div>`;
const EVENTS_HTML = `<script> const events = [{"auto_number":"1","event":"특강 [1]; A","date":"2026-12-01","start":"09:00","end":"09:50","reserve_type":"수업"}]; const serverDate = "2026-12-26";</script>`;
const MY_HTML = `<script>var mydata = []; $(document).ready(function () {
  mydata[0] = { max_number:'77', status_manager:'<b><font color="#6C1">취소</font></b>', status:'<b>승인</b>',
    reserve_approve:'승인필요', auto_number:'77', bl_name:'제7호관', rm_id:'304', date_start:'2026-12-01',
    time_start:'09:00', time_end:'10:00', event:'A\\'s {모임}', option1:'홍길동(010-0000-0000)', rm_reserve_name:'강의실' };
});</script>`;
const NPE_HTML = '<html><head></head>\njava.lang.NullPointerException\n';

describe('공간관리시스템 파서', () => {
  it('방 카드만 추출하고 안내 카드는 버린다', () => {
    expect(parseSpaceRooms(ROOMS_HTML)).toEqual([
      {
        buildingId: '127', floorId: 'FL01', roomId: '102A', name: '102A호 [스터디룸-5]', capacity: 10,
        hours: '월 09:00 ~ 22:00\n(최대 3시간)', closedDays: '일 토', approval: '승인필요',
        notice: '○ 안내\n음식물 & 음료 금지',
      },
    ]);
  });

  it('월별 현황을 읽고, 형식이 다르면 빈 목록 대신 오류를 낸다', () => {
    expect(parseSpaceEvents(EVENTS_HTML)).toEqual([
      { id: '1', title: '특강 [1]; A', date: '2026-12-01', start: '09:00', end: '09:50', type: '수업' },
    ]);
    expect(parseSpaceEvents('const events = []; const serverDate = "x";')).toEqual([]);
    expect(() => parseSpaceEvents('<html></html>')).toThrow();
  });

  it('내 예약을 읽되 신청자 이름과 전화번호는 넘기지 않는다', () => {
    const result = parseSpaceMyReservations(MY_HTML);
    expect(result).toEqual([
      expect.objectContaining({ id: '77', title: "A's {모임}", preliminaryStatus: '취소', finalStatus: '승인' }),
    ]);
    expect(JSON.stringify(result)).not.toContain('010-');
    expect(() => parseSpaceMyReservations('<html></html>')).toThrow();
  });
});

describe('예약 상세', () => {
  const DETAIL_HTML = `<table><tr><td rowspan="2"><p>신청자명<br>(연락처)</p></td><td>홍길동(010-0000-0000)</td>
    <td><p>예약번호</p></td><td><p>7900001(학(사)번: 202600001)</p></td></tr>
    <tr><td>건물명</td><td>제11호관 복지회관(111)</td></tr><tr><td>이메일</td><td>a@inu.ac.kr</td><td>실번호(실명)</td><td>208호 (소극장 )</td></tr>
    <tr><td>일자</td><td>2025-10-03</td><td>사용인원</td><td>140명</td><td>시간</td><td>10:00 ~
        14:00</td></tr>
    <tr><td>사용목적</td><td>발표</td></tr><tr><td>승인상태</td><td>사용불가</td></tr></table>`;

  it('이름표 다음 칸을 읽고 신청자 연락처는 넘기지 않는다', () => {
    const detail = parseSpaceDetail(DETAIL_HTML);
    expect(detail).toMatchObject({
      id: '7900001', building: '제11호관 복지회관(111)', room: '208호 (소극장 )',
      date: '2025-10-03', time: '10:00 ~ 14:00', people: '140명', purpose: '발표', status: '사용불가',
    });
    expect(JSON.stringify(detail)).not.toMatch(/010-|@|홍길동|202600001/);
    expect(() => parseSpaceDetail('<html></html>')).toThrow('찾지 못했습니다');
  });
});

describe('공간관리시스템 요청 가드', () => {
  const base = 'https://fm.inu.ac.kr/icu';
  it.each([
    ['쓰기 메서드', { method: 'POST', url: `${base}/reserve_cancel_my.jsp` }],
    ['GET 취소', { method: 'GET', url: `${base}/rm_update_secure.jsp` }],
    ['내용 없는 취소', { method: 'POST', url: `${base}/rm_update_secure.jsp` }],
    ['여러 건 취소', { method: 'POST', url: `${base}/rm_update_secure.jsp`, body: { reservationId: ['1', '2'] } }],
    ['승인자용 페이지', { method: 'GET', url: `${base}/reserve_manager_commit.jsp?max_number=1` }],
    ['동의 철회 페이지', { method: 'GET', url: `${base}/reserve_map_privacy_cancel.jsp` }],
    ['다른 호스트', { method: 'GET', url: 'https://fm.inu.ac.kr.evil.com/icu/reserve_cancel_my.jsp' }],
    ['http', { method: 'GET', url: 'http://fm.inu.ac.kr/icu/reserve_cancel_my.jsp' }],
    ['모르는 파라미터', { method: 'GET', url: `${base}/reserve_cancel_my.jsp?mem_id=1` }],
    ['잘못된 값', { method: 'GET', url: `${base}/reserve_map_so.jsp`, params: { building: "07'" } }],
    ['필수값 누락', { method: 'GET', url: `${base}/reserve_map_so.jsp` }],
  ])('%s 요청을 막는다', (_name, request) => {
    expect(resolveSpaceRequest(request)).toBeNull();
  });

  it('SSO 중간 페이지와 서비스 문서를 구분하고, 로그에서 쿼리를 지운다', () => {
    const sso = 'https://fm.inu.ac.kr/quni/index_com.jsp?mem_id=secret&mem_pwd=secret';
    expect(isSpaceDocument(sso)).toBe(false);
    expect(isSpaceDocument(`${base}/reserve_map.jsp`)).toBe(true);
    expect(redactUrl(sso)).not.toContain('secret');
    expect(isSpaceSessionMissing(NPE_HTML)).toBe(true);
  });
});

describe('executeAgentAction SPACE 도메인', () => {
  const execute = AcademicScraperManager.executeErpAction as any;
  const fetchPage = jest.fn<(request: { url: string }) => Promise<string>>();
  const serve = (html: string) => {
    fetchPage.mockResolvedValue(html);
    execute.mockImplementation(async (o: any) => JSON.stringify(await o.spaceTask(fetchPage)));
  };
  beforeEach(() => {
    jest.clearAllMocks();
    ScrapeCache.__resetForTests();
    (PortalSecureStore.getCredentials as any).mockResolvedValue({ studentId: '202600001', password: 'pw' });
  });

  it('도구가 만든 요청을 스크래퍼로 보내고 구조화한 결과를 돌려준다', async () => {
    serve(EVENTS_HTML);
    const result = await executeAgentAction(
      SpaceAgentTools.getRoomSchedule({ buildingId: '107', floorId: 'FL03', roomId: '304' }, '2026-12')
    );
    expect(result.success).toBe(true);
    expect(result.data.events).toHaveLength(1);
    expect(fetchPage.mock.calls[0][0].url).toBe(
      'https://fm.inu.ac.kr/icu/reserve_map_status_month.jsp?bl_id=107&fl_id=FL03&rm_id=304&date=2026-12-01'
    );
  });

  it('공간 목록은 캐시하고 내 예약은 매번 새로 조회한다', async () => {
    serve(ROOMS_HTML);
    await executeAgentAction(SpaceAgentTools.getRooms('27'));
    const cached = await executeAgentAction(SpaceAgentTools.getRooms('27'));
    expect(cached.cache?.hit).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);

    serve(MY_HTML);
    await executeAgentAction(SpaceAgentTools.getMyReservations());
    await executeAgentAction(SpaceAgentTools.getMyReservations());
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('없는 예약번호로 온 NPE를 로그인 문제가 아니라 NOT_FOUND로 알린다', async () => {
    fetchPage.mockRejectedValue(new SpaceNpeError('npe'));
    execute.mockImplementation(async (o: any) => JSON.stringify(await o.spaceTask(fetchPage)));
    expect((await executeAgentAction(SpaceAgentTools.getReservationDetail('1'))).errorCode).toBe('NOT_FOUND');
    expect((await executeAgentAction(SpaceAgentTools.getMyReservations())).errorCode).toBe('NETWORK_EXCEPTION');
  });

  it('계정이 없으면 AUTH_REQUIRED, 허용되지 않은 요청은 스크래퍼에 닿지 않는다', async () => {
    (PortalSecureStore.getCredentials as any).mockResolvedValue(null);
    expect((await executeAgentAction(SpaceAgentTools.getMyReservations())).errorCode).toBe('AUTH_REQUIRED');
    const blocked = await executeAgentAction({
      actionId: 'x',
      authDomain: 'SPACE',
      request: { method: 'POST', url: 'https://fm.inu.ac.kr/icu/rm_update_secure.jsp' },
    });
    expect(blocked.errorCode).toBe('UNAUTHORIZED_TARGET');
    expect(execute).not.toHaveBeenCalled();
  });
});

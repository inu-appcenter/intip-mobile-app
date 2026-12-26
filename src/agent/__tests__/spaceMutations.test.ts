import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { executeAgentAction } from '../agentActionExecutor';
import { AcademicScraperManager } from '../AcademicScraperWebView';
import { PortalSecureStore } from '../secureStore';
import { SpaceAgentTools } from '../spaceTools';

jest.mock('../../native/downloads', () => ({ saveDownload: jest.fn() }));
jest.mock('../secureStore', () => ({ PortalSecureStore: { getCredentials: jest.fn() } }));
jest.mock('../AcademicScraperWebView', () => ({ AcademicScraperManager: { executeErpAction: jest.fn() } }));

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const form = (over: Record<string, string> = {}, reserved = '') => {
  const v: Record<string, string> = {
    reserve_time_limit: '3', check_seat: '10', manager_chk: '아니오', phone1: '010-0000-0000', email1: 'a@b.c', ...over,
  };
  return `<form name="form" id="reserveForm" method="post">
    ${Object.entries(v).map(([k, x]) => `<input type="hidden" name="${k}" value="${x}">`).join('')}</form><script>
    const dateMin = 1; const dateMax = 5; const termStart = "2026-12-26"; const termEnd = "2027-02-28";
    const skipStart = ""; const skipEnd = ""; const reserveLimitCheck = "${over.limit ?? '예약가능'}";
    var termPeriods = [ ]; var unuseDaysRaw = [ "" ]; var controlPeriods = [ ]; const reservedSlots = [ ${reserved} ];
    ${DAYS.map((d) => `var allowStart${d}Vac = "09:00"; var allowEnd${d}Vac = "17:00";`).join('')}
    if(form.check_seat.value * 20 / 100 > Number(form.use_number.value)){}</script>`;
};
const mine = (...rows: [id: string, status: string][]) =>
  `var mydata = [];${rows
    .map(([id, status], i) => `mydata[${i}] = { status:'<b>${status}</b>', auto_number:'${id}', rm_id:'102A', date_start:'2026-12-29', time_start:'13:00', time_end:'15:00' };`)
    .join('')}`;

const CONFIRM = '<form action="rm_update_secure_com.jsp"><input type="text" name="id_check"></form>';

const request = {
  buildingId: '127', floorId: 'FL01', roomId: '102A', date: '2026-12-29',
  start: '13:00', end: '15:00', people: 4, purpose: '스터디', details: '알고리즘 스터디',
};

describe('공간 예약 쓰기', () => {
  const pages: { match: string; html: string | Error }[] = [];
  const fetchPage = jest.fn(async (r: any): Promise<string> => {
    const next = pages.shift();
    if (!next || !r.url.includes(next.match)) throw new Error(`예상하지 못한 요청: ${r.url}`);
    if (next.html instanceof Error) throw next.html;
    return next.html;
  });
  const serve = (...list: [string, string | Error][]) => pages.push(...list.map(([match, html]) => ({ match, html })));
  const posts = () => fetchPage.mock.calls.map(([r]) => r).filter((r) => r.body || r.lastPageForm);

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-26T03:00:00Z') });
    jest.clearAllMocks();
    pages.length = 0;
    (PortalSecureStore.getCredentials as any).mockResolvedValue({ studentId: '202600001', password: 'pw' });
    (AcademicScraperManager.executeErpAction as any).mockImplementation(async (o: any) =>
      JSON.stringify(await o.spaceTask(fetchPage))
    );
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('양식을 채워 신청하고 내 예약에 생긴 것을 확인해 성공으로 본다', async () => {
    serve(['reserve_map_popup.jsp', form()], ['popup_check', '<script>alert("ok")</script>'], ['cancel_my', mine(['8', '취소'], ['9', '미승인'])]);
    const result = await executeAgentAction(SpaceAgentTools.reserveRoom(request));
    expect(result).toMatchObject({ success: true, data: { reservation: { id: '9' } } });
    expect(posts()).toHaveLength(1);
    expect(posts()[0].lastPageForm.fields).toEqual({
      date21: '2026-12-29', time_start: '13:00', time_end: '15:00', use_number: '4', subject: '스터디', content: '알고리즘 스터디',
    });
  });

  it.each([
    ['이미 예약된 시간', form({}, "{date:'2026-12-29',start:'14:00',end:'16:00',text:'x'}"), {}, 'SLOT_UNAVAILABLE'],
    ['허용시간 밖', form(), { start: '16:00', end: '18:00' }, 'SLOT_UNAVAILABLE'],
    ['예약 가능 기간 밖', form(), { date: '2027-01-05' }, 'INVALID_REQUEST'],
    ['최대 시간 초과', form(), { start: '09:00', end: '13:00' }, 'INVALID_REQUEST'],
    ['최소 인원 미달', form(), { people: 1 }, 'INVALID_REQUEST'],
    ['예비승인 필요', form({ manager_chk: '예비승인필요' }), {}, 'MANAGER_REQUIRED'],
    ['연락처 없음', form({ phone1: '' }), {}, 'PROFILE_INCOMPLETE'],
    ['한도 초과', form({ limit: '한도초과(1인1일1회)' }), {}, 'LIMIT_EXCEEDED'],
  ])('%s이면 전송하지 않는다', async (_name, html, over, code) => {
    serve(['reserve_map_popup.jsp', html]);
    const result = await executeAgentAction(SpaceAgentTools.reserveRoom({ ...request, ...over }));
    expect(result.errorCode).toBe(code);
    expect(posts()).toHaveLength(0);
  });

  const BLOCKED = '<script> alert("개인정보 처리 동의 후 이용 가능합니다."); window.close(); </script>';

  it('동의 전이면 동의를 제출하고 하던 신청을 이어서 한다', async () => {
    serve(
      ['reserve_map_popup.jsp', BLOCKED],
      ['reserve_map.jsp', '개인정보동의 필요'], ['agree_com', ''], ['reserve_map.jsp', '✓ 개인정보동의완료'],
      ['reserve_map_popup.jsp', form()], ['popup_check', ''], ['cancel_my', mine(['9', '신청중'])]
    );
    expect((await executeAgentAction(SpaceAgentTools.reserveRoom(request))).success).toBe(true);
    expect(posts()).toHaveLength(2);
  });

  it('빈 시간 조회도 동의에 막히며, 동의한 뒤에도 막히면 되풀이하지 않는다', async () => {
    serve(
      ['reserve_map_popup.jsp', BLOCKED],
      ['reserve_map.jsp', ''], ['agree_com', ''], ['reserve_map.jsp', '개인정보동의완료'],
      ['reserve_map_popup.jsp', BLOCKED]
    );
    const result = await executeAgentAction(SpaceAgentTools.getRoomAvailability(request));
    expect(result.errorCode).toBe('CONSENT_REQUIRED');
    expect(posts()).toHaveLength(1);
  });

  it('사이트가 거절하면 이유를 전하고, 전송 뒤 끊기면 결과를 모른다고 답한다', async () => {
    serve(['reserve_map_popup.jsp', form()], ['popup_check', `<script>alert('이미 예약된\\n시간입니다.');</script>`], ['cancel_my', mine()]);
    const refused = await executeAgentAction(SpaceAgentTools.reserveRoom(request));
    expect(refused.errorCode).toBe('NOT_CONFIRMED');
    expect(refused.errorMessage).toContain('이미 예약된');

    serve(['reserve_map_popup.jsp', form()], ['popup_check', new Error('network')]);
    expect((await executeAgentAction(SpaceAgentTools.reserveRoom(request))).errorCode).toBe('RESULT_UNKNOWN');

    serve(['reserve_map_popup.jsp', new Error('network')]);
    expect((await executeAgentAction(SpaceAgentTools.reserveRoom(request))).errorCode).toBe('NETWORK_EXCEPTION');
  });

  it('같은 신청을 처리하는 동안 또 오면 받지 않는다', async () => {
    let finish: (v: string) => void = () => {};
    (AcademicScraperManager.executeErpAction as any).mockImplementation(() => new Promise((r) => (finish = r)));
    const first = executeAgentAction(SpaceAgentTools.reserveRoom(request));
    await jest.advanceTimersByTimeAsync(0);
    expect((await executeAgentAction(SpaceAgentTools.reserveRoom(request))).errorCode).toBe('IN_PROGRESS');
    finish('{}');
    expect((await first).success).toBe(true);
  });

  it('내 예약만 취소하고, 실제로 취소됐는지 확인한다', async () => {
    serve(['cancel_my', mine(['9', '승인'])], ['rm_update_secure.jsp', CONFIRM], ['rm_update_secure_com.jsp', ''], ['cancel_my', mine(['9', '취소'])]);
    expect((await executeAgentAction(SpaceAgentTools.cancelReservation('9'))).success).toBe(true);
    expect(posts().map((r) => r.body)).toEqual([
      { cancel_text: '신청자 개인 사정으로 직접 취소함', max_number: '9' },
      { cancel_text: '신청자 개인 사정으로 직접 취소함', max_number: '9', id_check: '202600001' },
    ]);

    fetchPage.mockClear();
    serve(['cancel_my', mine(['9', '승인'])]);
    expect((await executeAgentAction(SpaceAgentTools.cancelReservation('10'))).errorCode).toBe('NOT_FOUND');
    serve(['cancel_my', mine(['9', '취소'])]);
    expect((await executeAgentAction(SpaceAgentTools.cancelReservation('9'))).errorCode).toBe('ALREADY_CANCELLED');
    expect(posts()).toHaveLength(0);

    serve(['cancel_my', mine(['9', '승인'])], ['rm_update_secure.jsp', CONFIRM], ['rm_update_secure_com.jsp', ''], ['cancel_my', mine(['9', '승인'])]);
    expect((await executeAgentAction(SpaceAgentTools.cancelReservation('9'))).errorCode).toBe('NOT_CONFIRMED');
  });

  it('취소 확인 화면이 다르면 취소를 보내지 않고, 보낸 뒤 끊기면 결과를 모른다고 답한다', async () => {
    serve(['cancel_my', mine(['9', '승인'])], ['rm_update_secure.jsp', '']);
    expect((await executeAgentAction(SpaceAgentTools.cancelReservation('9'))).errorCode).toBe('SITE_CHANGED');
    expect(posts()).toHaveLength(1);
    serve(['cancel_my', mine(['9', '승인'])], ['rm_update_secure.jsp', CONFIRM], ['secure_com', new Error('network')]);
    expect((await executeAgentAction(SpaceAgentTools.cancelReservation('9'))).errorCode).toBe('RESULT_UNKNOWN');
  });

  it('동의 안내문을 읽고, 동의가 반영됐는지 확인한다', async () => {
    serve(['reserve_map.jsp', '개인정보동의 필요'], ['privacy_agree.jsp', '<head><title>t</title></head><body><style>x{}</style>1. 수집 항목<br>이름</body>']);
    expect((await executeAgentAction(SpaceAgentTools.getPrivacyConsent())).data).toEqual({
      consent: { given: false, notice: '1. 수집 항목\n이름' },
    });
    serve(['reserve_map.jsp', '개인정보동의 필요'], ['agree_com', ''], ['reserve_map.jsp', '✓ 개인정보동의완료']);
    expect((await executeAgentAction(SpaceAgentTools.givePrivacyConsent())).success).toBe(true);
    expect(posts()[0].body).toEqual({ agree: 'Y' });
  });
});

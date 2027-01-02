/**
 * 웹의 브릿지 메시지부터 숨김 웹뷰에 주입한 스크립트까지 한 번에 확인한다.
 * 사이트는 메모리 안의 모의 서버이고, 실제 네트워크 요청은 전부 막는다.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import React from 'react';
import { Alert } from 'react-native';
import { act, render } from '@testing-library/react-native';
import { handleAgentBridgeMessage, type AgentBridgeResponse } from '../agentBridgeHandler';
import { AcademicScraperManager, AcademicScraperWebView } from '../AcademicScraperWebView';
import { PortalSecureStore } from '../secureStore';
import { SpaceAgentTools } from '../spaceTools';

let mockRunScript: (script: string, props: any) => void = () => {};
let mockOpen: (props: any) => void = () => {};

jest.mock('react-native-webview', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    WebView: ReactActual.forwardRef((props: any, ref: any) => {
      const latest = ReactActual.useRef(props);
      latest.current = props;
      ReactActual.useImperativeHandle(ref, () => ({
        injectJavaScript: (script: string) => mockRunScript(script, latest.current),
      }));
      ReactActual.useEffect(() => {
        if (props.source.uri) mockOpen(latest.current);
      }, [props.source.uri]);
      return null;
    }),
  };
});
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('../secureStore', () => ({ PortalSecureStore: { getCredentials: jest.fn() } }));
jest.mock('../academicWorker', () => ({ fetchAcademicInfoLocally: jest.fn() }));
jest.mock('../libraryAuthService', () => ({ LibraryAuthService: {} }));
jest.mock('../lmsAuthService', () => ({ LmsAuthService: {} }));
jest.mock('../localWatchManager', () => ({ LocalWatchManager: {} }));
jest.mock('../../native/downloads', () => ({}));
jest.mock('../../native/permissions', () => ({}), { virtual: true });
jest.mock('../../reminders/deadlineReminderScheduler', () => ({ DeadlineReminderScheduler: {} }));
jest.mock('../../library/libraryOngoingService', () => ({ LibraryOngoingService: {} }));
jest.mock('../../lms/lmsOngoingService', () => ({ LmsOngoingService: {} }));

const { JSDOM } = jest.requireActual<any>('jsdom');

const LOGIN = 'https://portal.inu.ac.kr:444/enview/user/login.face';
const PORTAL_MAIN = 'https://portal.inu.ac.kr:444/enview/portal/';
const MAP = 'https://fm.inu.ac.kr/icu/reserve_map.jsp';
const STUDENT_ID = '202600001';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const RESERVE = {
  buildingId: '127', floorId: 'FL01', roomId: '102A', date: '2026-12-29',
  start: '13:00', end: '15:00', people: 4, purpose: '스터디 "A"', details: "알고리즘 </script> '스터디'",
};
const ROOM = { buildingId: '127', floorId: 'FL01', roomId: '102A' };

interface Post {
  path: string;
  body: Record<string, string>;
}

/** 모의 공간관리시스템 */
const site = {
  consent: true,
  consentWorks: true,
  reservations: [] as { id: string; status: string; date: string; start: string; end: string }[],
  posts: [] as Post[],
  /** 이 경로의 응답을 영영 주지 않는다. */
  hang: '',
  /** 이 경로를 처리한 직후에 부른다. */
  after: {} as Record<string, () => void>,

  handle(path: string, body: Record<string, string> | null): string {
    if (body) this.posts.push({ path, body });
    const active = this.reservations.filter((r) => r.status !== '취소');
    switch (path) {
      case 'reserve_map.jsp':
        return this.consent ? '✓ 개인정보동의완료' : '개인정보동의 필요';
      case 'reserve_map_privacy_agree_com.jsp':
        if (this.consentWorks) this.consent = true;
        return '';
      case 'reserve_map_popup.jsp': {
        if (!this.consent) return '<script>alert("개인정보 처리 동의 후 이용 가능합니다.");</script>';
        const hidden = { rm_id: '102A', hidden_token: 'keep-me', reserve_time_limit: '3', check_seat: '10', manager_chk: '아니오', phone1: '010-0000-0000', email1: 'a@b.c' };
        const typed = ['date21', 'time_start', 'time_end', 'use_number', 'subject', 'content'];
        return `<form name="form" id="reserveForm" method="post">
          ${Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${k}" value="${v}">`).join('')}
          ${typed.map((k) => `<input name="${k}" value="">`).join('')}</form><script>
          const dateMin = 1; const dateMax = 5; const termStart = "2026-12-26"; const termEnd = "2027-02-28";
          const skipStart = ""; const skipEnd = ""; const reserveLimitCheck = "예약가능";
          var termPeriods = [ ]; var unuseDaysRaw = [ "" ]; var controlPeriods = [ ];
          const reservedSlots = [ ${active.map((r) => `{date:'${r.date}',start:'${r.start}',end:'${r.end}',text:'x'}`).join(',')} ];
          ${DAYS.map((d) => `var allowStart${d}Vac = "09:00"; var allowEnd${d}Vac = "17:00";`).join('')}
          if(form.check_seat.value * 20 / 100 > Number(form.use_number.value)){}</script>`;
      }
      case 'reserve_map_popup_check.jsp':
        this.reservations.push({ id: String(100 + this.reservations.length), status: '신청중', date: body!.date21, start: body!.time_start, end: body!.time_end });
        return '<script>alert("ok")</script>';
      case 'reserve_cancel_my.jsp':
        return `var mydata = [];${this.reservations
          .map((r, i) => `mydata[${i}] = { status:'${r.status}', auto_number:'${r.id}', rm_id:'102A', date_start:'${r.date}', time_start:'${r.start}', time_end:'${r.end}' };`)
          .join('')}`;
      case 'rm_update_secure.jsp':
        return '<form action="rm_update_secure_com.jsp"><input type="text" name="id_check"></form>';
      case 'rm_update_secure_com.jsp': {
        const found = this.reservations.find((r) => r.id === body!.max_number);
        if (found && body!.id_check === STUDENT_ID) found.status = '취소';
        return '';
      }
      default:
        throw new Error(`모의 사이트에 없는 경로: ${path}`);
    }
  },
};

/** 숨김 웹뷰의 문서 하나. 주입 스크립트를 실제로 실행한다. */
function openDocument(props: any) {
  const { window } = new JSDOM('<body></body>', { url: MAP, runScripts: 'outside-only' });
  window.ReactNativeWebView = {
    postMessage: (data: string) => void act(() => props.onMessage({ nativeEvent: { data } })),
  };
  window.TextDecoder = TextDecoder;
  window.fetch = async (url: string, init: any) => {
    const { hostname, pathname } = new URL(url);
    if (hostname !== 'fm.inu.ac.kr') throw new Error(`모의 사이트 밖 요청: ${hostname}`);
    const path = pathname.split('/').pop()!;
    const html = site.handle(path, init.method === 'POST' ? Object.fromEntries([...init.body.entries()]) : null);
    site.after[path]?.();
    if (site.hang === path) await new Promise(() => {});
    return {
      ok: true,
      headers: { get: () => 'text/html; charset=utf-8' },
      arrayBuffer: async () => new TextEncoder().encode(html),
    };
  };
  return window;
}

describe('확인창 없는 공간 예약 전체 경로', () => {
  let view: ReturnType<typeof render>;
  let alertSpy: any;
  let logins = 0;
  const realFetch = global.fetch;
  const networkFetch = jest.fn(() => Promise.reject(new Error('테스트에서 실제 네트워크 요청 금지')));

  /** 웹뷰 마운트는 act가 끝나야 반영되므로 시간을 나눠 흘린다. */
  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5);
      });
    }
  };
  const call = async (instruction: unknown, requestId = 'r1') => {
    const out: { response?: AgentBridgeResponse } = {};
    await act(async () => {
      void handleAgentBridgeMessage(JSON.stringify({ type: 'executeAgentAction', requestId, payload: { instruction } }), (r) => {
        out.response = r;
      });
    });
    await settle();
    return out;
  };
  const postPaths = () => site.posts.map((p) => p.path);

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-26T03:00:00Z') });
    Object.assign(site, { consent: true, consentWorks: true, reservations: [], posts: [], hang: '', after: {} });
    logins = 0;
    networkFetch.mockClear();
    global.fetch = networkFetch as any;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    (PortalSecureStore.getCredentials as any).mockResolvedValue({ studentId: STUDENT_ID, password: 'pw' });

    const documents = new WeakMap<object, any>();
    mockOpen = (props) => {
      expect(props.source.uri).toBe(LOGIN);
      logins += 1;
      setTimeout(() => act(() => props.onLoadEnd({ nativeEvent: { url: LOGIN } })), 1);
    };
    mockRunScript = (script, props) => {
      if (script.includes('enviewLogin')) {
        setTimeout(() => act(() => props.onNavigationStateChange({ url: PORTAL_MAIN, loading: false })), 1);
      } else if (script.includes('__intipSpaceSso')) {
        setTimeout(() => act(() => props.onLoadEnd({ nativeEvent: { url: MAP } })), 1);
      } else {
        if (!documents.has(props.onMessage) || script.includes('PORTAL_READY')) documents.set(props.onMessage, openDocument(props));
        documents.get(props.onMessage).eval(script);
      }
    };
    view = render(React.createElement(AcademicScraperWebView));
  });

  afterEach(() => {
    expect(alertSpy).not.toHaveBeenCalled();
    expect(networkFetch).not.toHaveBeenCalled();
    view.unmount();
    global.fetch = realFetch;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('동의한 계정의 신청은 확인 없이 한 번만 전송하고, 사이트 양식의 숨은 값을 유지한다', async () => {
    const { response } = await call(SpaceAgentTools.reserveRoom(RESERVE));
    expect(response).toMatchObject({ success: true, requestId: 'r1', data: { reservation: { id: '100', finalStatus: '신청중' } } });
    expect(postPaths()).toEqual(['reserve_map_popup_check.jsp']);
    expect(site.posts[0].body).toMatchObject({
      hidden_token: 'keep-me', date21: RESERVE.date, time_start: '13:00', time_end: '15:00',
      use_number: '4', subject: RESERVE.purpose, content: RESERVE.details,
    });
    expect(logins).toBe(1);
  });

  it('미동의 계정의 신청은 동의 → 재로그인 → 신청으로 이어지고 각각 한 번만 전송한다', async () => {
    site.consent = false;
    const { response } = await call(SpaceAgentTools.reserveRoom(RESERVE));
    expect(response).toMatchObject({ success: true });
    expect(postPaths()).toEqual(['reserve_map_privacy_agree_com.jsp', 'reserve_map_popup_check.jsp']);
    expect(site.posts[0].body).toEqual({ agree: 'Y' });
    expect(logins).toBe(3);
  });

  it('미동의 계정은 빈 시간 조회만으로도 동의가 제출되지만 예약은 생기지 않는다', async () => {
    site.consent = false;
    const { response } = await call(SpaceAgentTools.getRoomAvailability(ROOM, RESERVE.date));
    expect(response).toMatchObject({ success: true });
    expect(postPaths()).toEqual(['reserve_map_privacy_agree_com.jsp']);
    expect(site.reservations).toEqual([]);
  });

  it('동의와 무관한 조회는 미동의 계정이어도 아무것도 제출하지 않는다', async () => {
    site.consent = false;
    expect((await call(SpaceAgentTools.getMyReservations())).response).toMatchObject({ success: true });
    expect(site.posts).toEqual([]);
  });

  it('동의가 반영되지 않으면 신청을 보내지 않는다', async () => {
    Object.assign(site, { consent: false, consentWorks: false });
    const { response } = await call(SpaceAgentTools.reserveRoom(RESERVE));
    expect(response).toMatchObject({ success: false, errorCode: 'NOT_CONFIRMED' });
    expect(postPaths()).toEqual(['reserve_map_privacy_agree_com.jsp']);
  });

  it('취소는 대상 예약만 바꾸고 최종 요청을 한 번만 보낸다', async () => {
    const other = { id: '8', status: '승인', date: '2026-12-30', start: '10:00', end: '11:00' };
    site.reservations = [other, { ...other, id: '9' }];
    const { response } = await call(SpaceAgentTools.cancelReservation('9'));
    expect(response).toMatchObject({ success: true, data: { cancelled: true, reservationId: '9' } });
    expect(postPaths()).toEqual(['rm_update_secure.jsp', 'rm_update_secure_com.jsp']);
    expect(site.reservations.map((r) => r.status)).toEqual(['승인', '취소']);
  });

  it('버튼을 연달아 눌러도, 끝난 뒤 다시 눌러도 신청은 한 번만 전송된다', async () => {
    const first = SpaceAgentTools.reserveRoom(RESERVE);
    site.after['reserve_map_popup.jsp'] = () => {
      site.after = {};
      void handleAgentBridgeMessage(JSON.stringify({ type: 'executeAgentAction', requestId: 'dup', payload: { instruction: first } }), (r) => {
        duplicate = r;
      });
    };
    let duplicate: AgentBridgeResponse | undefined;
    expect((await call(first)).response).toMatchObject({ success: true });
    expect(duplicate).toMatchObject({ success: false, errorCode: 'IN_PROGRESS', requestId: 'dup' });
    expect((await call(first)).response).toMatchObject({ success: false, errorCode: 'SLOT_UNAVAILABLE' });
    expect(postPaths()).toEqual(['reserve_map_popup_check.jsp']);
  });

  it('신청을 보낸 뒤 응답이 없으면 결과를 모른다고 답하고 다시 보내지 않는다', async () => {
    site.hang = 'reserve_map_popup_check.jsp';
    const out = await call(SpaceAgentTools.reserveRoom(RESERVE));
    expect(out.response).toBeUndefined();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(36000);
    });
    expect(out.response).toMatchObject({ success: false, errorCode: 'RESULT_UNKNOWN' });
    expect(out.response?.errorMessage).toContain('내 예약');
    expect(postPaths()).toEqual(['reserve_map_popup_check.jsp']);
  });

  it('신청을 보낸 직후 다른 조회가 끼어들면 결과를 모른다고 답한다', async () => {
    site.hang = 'reserve_map_popup_check.jsp';
    const out = await call(SpaceAgentTools.reserveRoom(RESERVE));
    const next = await call(SpaceAgentTools.getMyReservations(), 'r2');
    expect(out.response).toMatchObject({ success: false, errorCode: 'RESULT_UNKNOWN' });
    expect(next.response).toMatchObject({ success: true, data: { reservations: [{ id: '100' }] } });
    expect(postPaths()).toEqual(['reserve_map_popup_check.jsp']);
  });

  it('신청을 보내기 전에 다른 조회가 끼어들면 신청은 전송되지 않는다', async () => {
    site.hang = 'reserve_map_popup.jsp';
    const out = await call(SpaceAgentTools.reserveRoom(RESERVE));
    await call(SpaceAgentTools.getMyReservations(), 'r2');
    expect(out.response).toMatchObject({ success: false, errorCode: 'NETWORK_EXCEPTION' });
    expect(site.posts).toEqual([]);
  });

  it('자동 동의 결과를 모르면 신청을 보내지 않고, 예약이 아니라 동의 상태를 확인하라고 안내한다', async () => {
    Object.assign(site, { consent: false, hang: 'reserve_map_privacy_agree_com.jsp' });
    const out = await call(SpaceAgentTools.reserveRoom(RESERVE));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(36000);
    });
    expect(out.response).toMatchObject({ success: false, errorCode: 'RESULT_UNKNOWN' });
    expect(postPaths()).toEqual(['reserve_map_privacy_agree_com.jsp']);
    expect(out.response?.errorMessage).toContain('동의');
    expect(out.response?.errorMessage).not.toContain('내 예약');
  });

  it('허용하지 않은 주소나 형식은 로그인조차 하지 않는다', async () => {
    const scrape = jest.spyOn(AcademicScraperManager, 'executeErpAction');
    const base = SpaceAgentTools.reserveRoom(RESERVE);
    for (const request of [
      { ...base.request, url: 'https://evil.example/icu/reserve_map_popup_check.jsp' },
      { ...base.request, body: { ...RESERVE, status: '승인' } },
      { ...base.request, body: { ...RESERVE, end: '13:00' } },
      { ...base.request, method: 'DELETE' },
    ]) {
      expect((await call({ ...base, request })).response).toMatchObject({ success: false, errorCode: 'UNAUTHORIZED_TARGET' });
    }
    expect(scrape).not.toHaveBeenCalled();
    expect(logins).toBe(0);
  });
});

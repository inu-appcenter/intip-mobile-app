import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import React from 'react';
import { act, render } from '@testing-library/react-native';
import { AcademicScraperManager, AcademicScraperWebView } from '../AcademicScraperWebView';

let webViewProps: any = null;
const mockInject = jest.fn();
const mockMount = jest.fn();

jest.mock('react-native-webview', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    WebView: ReactActual.forwardRef((props: any, ref: any) => {
      ReactActual.useImperativeHandle(ref, () => ({ injectJavaScript: mockInject }));
      ReactActual.useEffect(() => {
        mockMount();
      }, []);
      webViewProps = props;
      return null;
    }),
  };
});

const creds = { studentId: '202600001', password: 'pw' };

const deliver = (msg: unknown) =>
  act(() => {
    webViewProps.onMessage({ nativeEvent: { data: JSON.stringify(msg) } });
  });

describe('AcademicScraperManager 요청 대체/마운트 대기', () => {
  let logSpy: any;
  let warnSpy: any;

  beforeEach(() => {
    jest.useFakeTimers();
    webViewProps = null;
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('마운트 전에 같은 학번의 다른 액션으로 대체된 요청의 준비 타임아웃이 새 요청을 죽이지 않는다', async () => {
    const first = AcademicScraperManager.executeErpAction({ creds, actionId: 'ACTION_A' });
    const firstSettled = first.then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    const second = AcademicScraperManager.executeErpAction({ creds, actionId: 'ACTION_B' });
    let secondState: string | null = null;
    second.then(
      (v) => (secondState = `resolved:${v}`),
      (e: Error) => (secondState = `rejected:${e.message}`),
    );

    await expect(firstSettled).resolves.toContain('새로운 ERP 조회 요청');

    jest.advanceTimersByTime(1000);
    const view = render(React.createElement(AcademicScraperWebView));
    await act(async () => {});
    expect(webViewProps.source).toEqual({ uri: expect.stringContaining('portal.inu.ac.kr') });

    // 첫 요청의 마운트 대기 타임아웃(15초) 시점을 지나도 두 번째 요청은 살아 있어야 한다.
    await act(async () => {
      jest.advanceTimersByTime(15000);
    });
    expect(secondState).toBeNull();

    deliver({ type: 'ACADEMIC_RESULT', data: 'ok' });
    await act(async () => {});
    expect(secondState).toBe('resolved:ok');

    view.unmount();
  });

  it('같은 수험번호로 성명만 바꾼 신입생 재요청도 이전 요청의 타임아웃에 휘말리지 않는다', async () => {
    const freshman = (name: string) => ({
      creds: { studentId: '12345678', password: '' },
      actionId: 'FRESHMAN_ERP_AUTH',
      target: { params: { examNo: '12345678', name, birthDate: '20070101' } },
    });

    AcademicScraperManager.executeErpAction(freshman('홍길동')).catch(() => {});
    let secondState: string | null = null;
    AcademicScraperManager.executeErpAction(freshman('김길동')).then(
      () => (secondState = 'resolved'),
      (e: Error) => (secondState = `rejected:${e.message}`),
    );

    const view = render(React.createElement(AcademicScraperWebView));
    await act(async () => {});
    expect(webViewProps.source).toEqual({ uri: expect.stringContaining('erp.inu.ac.kr') });

    await act(async () => {
      jest.advanceTimersByTime(15000);
    });
    expect(secondState).toBeNull();

    // 35초 스크레이프 타임아웃은 여전히 동작한다.
    await act(async () => {
      jest.advanceTimersByTime(20000);
    });
    expect(secondState).toBe('rejected:포털 ERP 정보 조회 시간 초과 (35초)');

    view.unmount();
  });

  it('앞 작업이 끝나자마자 시작한 작업도 웹뷰를 새로 열어 로그인 페이지로 이동한다', async () => {
    const view = render(React.createElement(AcademicScraperWebView));
    let first: Promise<unknown> = Promise.resolve();
    await act(async () => {
      first = AcademicScraperManager.executeErpAction({ creds, actionId: 'FIRST' }).catch(() => {
        AcademicScraperManager.executeErpAction({ creds, actionId: 'NEXT' }).catch(() => {});
      });
    });
    mockMount.mockClear();
    await act(async () => {
      webViewProps.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ERROR', message: 'x' }) } });
      await first;
    });
    expect(mockMount).toHaveBeenCalledTimes(1);
    expect(webViewProps.source).toEqual({ uri: expect.stringContaining('portal.inu.ac.kr') });
    view.unmount();
  });

  describe('공간관리시스템 SSO', () => {
    const PORTAL_MAIN = 'https://portal.inu.ac.kr:444/enview/portal/';
    const target = 'https://fm.inu.ac.kr/icu/reserve_cancel_my.jsp';
    const loadEnd = (url: string) => act(() => webViewProps.onLoadEnd({ nativeEvent: { url } }));

    const twoPages = async (fetchPage: any) => [await fetchPage({ url: target }), await fetchPage({ url: `${target}?2` })];
    const lastId = () => Number(/result\.id = (\d+)/.exec(String(mockInject.mock.calls.at(-1)?.[0]))?.[1]);

    const reachQuery = async (spaceTask: any = twoPages) => {
      const promise = AcademicScraperManager.executeErpAction({ creds, actionId: `SPACE:${target}`, spaceTask });
      const settled = promise.then((v) => `resolved:${v}`, (e: Error) => `rejected:${e.message}`);
      const view = render(React.createElement(AcademicScraperWebView));
      await act(async () => {});
      act(() => webViewProps.onNavigationStateChange({ url: PORTAL_MAIN, loading: false }));
      mockInject.mockClear();
      deliver({ type: 'PORTAL_READY', studentId: '' });
      expect(mockInject).toHaveBeenLastCalledWith(expect.stringContaining('공간관리시스템'));

      // SSO 중간 페이지에서는 아직 조회하지 않는다.
      mockInject.mockClear();
      loadEnd('https://fm.inu.ac.kr/quni/index_com.jsp?mem_pwd=secret');
      expect(mockInject).not.toHaveBeenCalled();
      loadEnd('https://fm.inu.ac.kr/icu/reserve_map.jsp');
      expect(mockInject).toHaveBeenCalledWith(expect.stringContaining(target));
      return { settled, view };
    };

    it('한 세션에서 페이지를 차례로 받아 작업 결과를 돌려주고, 늦게 온 응답은 무시한다', async () => {
      const { settled, view } = await reachQuery();
      const first = lastId();
      await act(async () => webViewProps.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'SPACE_RESULT', id: first, data: 'A' }) } }));
      expect(lastId()).toBe(first + 1);
      deliver({ type: 'SPACE_RESULT', id: first, data: 'late' });
      deliver({ type: 'SPACE_RESULT', id: first + 1, data: 'B' });
      await expect(settled).resolves.toBe('resolved:["A","B"]');
      view.unmount();
    });

    it('다른 요청으로 대체된 작업은 더 이상 페이지를 요청하지 않는다', async () => {
      const { settled, view } = await reachQuery();
      const id = lastId();
      AcademicScraperManager.executeErpAction({ creds, actionId: 'OTHER' }).catch(() => {});
      await expect(settled).resolves.toContain('rejected:');
      await act(async () => {});
      mockInject.mockClear();
      await act(async () => webViewProps.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'SPACE_RESULT', id, data: 'A' }) } }));
      expect(mockInject).not.toHaveBeenCalled();
      view.unmount();
    });

    it('HTTP 200으로 온 NPE 페이지를 실패로 처리하고 SSO 쿼리를 로그에 남기지 않는다', async () => {
      const { settled, view } = await reachQuery();
      act(() => webViewProps.onNavigationStateChange({ url: 'https://fm.inu.ac.kr/quni/index_com.jsp?mem_pwd=secret', loading: true }));
      deliver({ type: 'SPACE_RESULT', id: lastId(), data: 'java.lang.NullPointerException' });
      await expect(settled).resolves.toContain('rejected:공간관리시스템 로그인 세션');
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain('secret');
      view.unmount();
    });
  });
});

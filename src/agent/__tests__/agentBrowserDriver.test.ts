import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import React from 'react';
import { act, render } from '@testing-library/react-native';
import {
  AGENT_BROWSER_CAPABILITIES,
  AGENT_BROWSER_VIEWER_CAPABILITY,
  AGENT_PAGE_RESULT_MESSAGE,
} from '@inu-appcenter/inu-action-core';
import {
  AgentBrowserDriverController,
  AgentBrowserWebView,
  IDLE_CLOSE_MS,
  NAV_START_GRACE_MS,
  RENDER_SETTLE_MS,
  SCRIPT_TIMEOUT_MS,
  isAllowedAgentWebViewRequest,
} from '../AgentBrowserWebView';
import { handleAgentBridgeMessage } from '../agentBridgeHandler';
import { PortalSecureStore } from '../secureStore';

let capturedWebViewProps: any = null;
const mockGoBack = jest.fn();
const mockInjectJavaScript = jest.fn();

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('../agentActionExecutor', () => ({ executeAgentAction: jest.fn() }));
jest.mock('../localWatchManager', () => ({ LocalWatchManager: {} }));
jest.mock('../scrapeCache', () => ({ ScrapeCache: {} }));
jest.mock('../../reminders/deadlineReminderScheduler', () => ({ DeadlineReminderScheduler: {} }));
jest.mock('../../library/libraryOngoingService', () => ({ LibraryOngoingService: {} }));
jest.mock('../../lms/lmsOngoingService', () => ({ LmsOngoingService: {} }));
jest.mock('../../native/permissions', () => ({
  getOsNotificationPermissionStatus: jest.fn(),
  openOsNotificationSettings: jest.fn(),
}));
jest.mock('react-native-webview', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  return {
    WebView: ReactActual.forwardRef((props: any, ref: any) => {
      capturedWebViewProps = props;
      if (ref) {
        ref.current = {
          goBack: mockGoBack,
          injectJavaScript: mockInjectJavaScript,
        };
      }
      return null;
    }),
  };
});

function extractCallId(script: string): string {
  const match = script.match(/callId:"([^"]+)"/);
  if (!match) throw new Error(`callId not found in script: ${script.slice(0, 120)}`);
  return match[1];
}

describe('AgentBrowserDriverController', () => {
  let controller: AgentBrowserDriverController;
  let injectedScripts: string[];
  let urls: Array<string | null>;
  let goBackCount: number;

  beforeEach(() => {
    jest.useFakeTimers();
    controller = new AgentBrowserDriverController();
    injectedScripts = [];
    urls = [];
    goBackCount = 0;
    controller.attachHost({
      setUrl: (u) => urls.push(u),
      injectJavaScript: (s) => injectedScripts.push(s),
      goBack: () => {
        goBackCount += 1;
      },
    });
  });

  afterEach(() => {
    controller.detachHost();
    jest.useRealTimers();
  });

  it('createPage, hasPage, navigate, currentUrl, goBack 기본 흐름이 동작한다', async () => {
    expect(await controller.hasPage('t1')).toBe(false);

    await controller.createPage('t1');
    expect(await controller.hasPage('t1')).toBe(true);

    const navPromise = controller.navigate('t1', 'https://starinu.inu.ac.kr/main.do');
    expect(urls).toEqual(['https://starinu.inu.ac.kr/main.do']);

    controller.handleLoadStart('https://starinu.inu.ac.kr/main.do');
    controller.handleLoadEnd('https://starinu.inu.ac.kr/main.do');
    await jest.advanceTimersByTimeAsync(RENDER_SETTLE_MS);
    await navPromise;

    expect(await controller.currentUrl('t1')).toBe('https://starinu.inu.ac.kr/main.do');

    const backPromise = controller.goBack('t1');
    expect(goBackCount).toBe(1);
    controller.handleLoadEnd('https://www.inu.ac.kr/');
    await jest.advanceTimersByTimeAsync(RENDER_SETTLE_MS);
    await backPromise;
    expect(await controller.currentUrl('t1')).toBe('https://www.inu.ac.kr/');
  });

  it('작업 화면: 보여 주기, 넘겨받기 동안 거절 신호, 돌려주기, 닫으면 closed 알림', async () => {
    const states: any[] = [];
    const unsubscribe = controller.subscribeViewer((st) => states.push(st));
    expect(controller.showViewer('t1')).toBe(false);
    expect(states.at(-1)).toMatchObject({ taskId: 't1', closed: true, visible: false });

    await controller.createPage('t1');
    expect(controller.highlightDelayMs()).toBe(0);
    expect(controller.showViewer('t1')).toBe(true);
    expect(controller.getViewerState()).toMatchObject({ taskId: 't1', visible: true, expanded: true, controller: 'agent' });
    expect(controller.highlightDelayMs()).toBeGreaterThan(0);

    controller.handleProgress({ tabKey: 't1', phase: 'start', op: 'click', url: '', label: '신청하기 · 누릅니다' });
    expect(controller.getViewerState().step).toBe('신청하기 · 누릅니다');

    expect(controller.setController('t1', 'user')).toBe(true);
    expect(controller.isUserInControl('t1')).toBe(true);
    expect(controller.isUserInControl('t2')).toBe(false);
    expect(injectedScripts.at(-1)).toContain('__inuUserControl=true');
    // 학생이 보는 동안에는 오래 안 써도 닫지 않는다
    await jest.advanceTimersByTimeAsync(IDLE_CLOSE_MS + 1000);
    expect(await controller.hasPage('t1')).toBe(true);

    expect(controller.setController('t1', 'agent')).toBe(true);
    expect(controller.isUserInControl('t1')).toBe(false);
    expect(injectedScripts.at(-1)).toContain('__inuUserControl=false');

    controller.closePage();
    expect(states.at(-1)).toMatchObject({ taskId: 't1', closed: true, controller: 'agent' });
    unsubscribe();
  });

  it('작업 화면 닫기(hide)는 넘겨받은 상태를 에이전트에게 돌려준다', async () => {
    await controller.createPage('t1');
    controller.setController('t1', 'user');
    controller.hideViewer();
    expect(controller.getViewerState()).toMatchObject({ visible: false, controller: 'agent' });
  });

  it('학교 밖 도메인 이동을 차단한다', async () => {
    await controller.createPage('t1');
    await expect(controller.navigate('t1', 'https://evil.example.com/phish')).rejects.toThrow('공식 도메인');
    expect(isAllowedAgentWebViewRequest('https://evil.example.com/phish')).toBe(false);
    expect(isAllowedAgentWebViewRequest('https://starinu.inu.ac.kr/login.do')).toBe(true);
    expect(isAllowedAgentWebViewRequest('about:blank')).toBe(true);
  });

  it('runScript(wait=none)은 callId로 결과를 매칭해 반환한다', async () => {
    await controller.createPage('t1');
    const runPromise = controller.runScript('t1', 'snapshot', [30000, 400], 'none');
    expect(injectedScripts).toHaveLength(1);
    const callId = extractCallId(injectedScripts[0]);

    const fakeSnap = {
      url: 'https://starinu.inu.ac.kr/',
      title: 'STARinU',
      text: '내용',
      elements: [],
      forms: [],
      dialogs: [],
      loginWall: false,
    };
    const handled = controller.handleMessage(
      JSON.stringify({
        type: AGENT_PAGE_RESULT_MESSAGE,
        callId,
        ok: true,
        value: fakeSnap,
      }),
    );
    expect(handled).toBe(true);
    await expect(runPromise).resolves.toEqual(fakeSnap);
  });

  it('runScript(wait=maybe)는 이동이 없으면 grace 시간 뒤 반환하고, 이동이 시작되면 loadEnd까지 기다린다', async () => {
    await controller.createPage('t1');

    // 1. 이동 없음
    const noNavPromise = controller.runScript('t1', 'performOp', ['click', 'e1', null, null, false, false], 'maybe');
    const id1 = extractCallId(injectedScripts[0]);
    controller.handleMessage(JSON.stringify({ type: AGENT_PAGE_RESULT_MESSAGE, callId: id1, ok: true, value: { ok: true } }));

    let settled1 = false;
    void noNavPromise.then(() => {
      settled1 = true;
    });
    await jest.advanceTimersByTimeAsync(NAV_START_GRACE_MS + RENDER_SETTLE_MS);
    expect(settled1).toBe(true);

    // 2. 이동 시작됨
    const withNavPromise = controller.runScript('t1', 'performOp', ['click', 'e2', null, null, false, false], 'maybe');
    const id2 = extractCallId(injectedScripts[1]);
    controller.handleMessage(JSON.stringify({ type: AGENT_PAGE_RESULT_MESSAGE, callId: id2, ok: true, value: { ok: true } }));
    controller.handleNavigationStateChange({ url: 'https://starinu.inu.ac.kr/next.do', loading: true });

    let settled2 = false;
    void withNavPromise.then(() => {
      settled2 = true;
    });
    await jest.advanceTimersByTimeAsync(NAV_START_GRACE_MS);
    expect(settled2).toBe(false);

    controller.handleLoadEnd('https://starinu.inu.ac.kr/next.do');
    await jest.advanceTimersByTimeAsync(RENDER_SETTLE_MS);
    expect(settled2).toBe(true);
  });

  it('스크립트 오류와 타임아웃을 거부한다', async () => {
    await controller.createPage('t1');
    const errPromise = controller.runScript('t1', 'snapshot', [1000, 10], 'none');
    const id1 = extractCallId(injectedScripts[0]);
    controller.handleMessage(JSON.stringify({ type: AGENT_PAGE_RESULT_MESSAGE, callId: id1, ok: false, error: 'DOM 오류' }));
    await expect(errPromise).rejects.toThrow('DOM 오류');

    const timeoutPromise = controller.runScript('t1', 'snapshot', [1000, 10], 'none');
    const rejected = timeoutPromise.catch((e: Error) => e.message);
    await jest.advanceTimersByTimeAsync(SCRIPT_TIMEOUT_MS);
    await expect(rejected).resolves.toContain('시간이 초과');
  });

  it('유휴 시간이 지나면 페이지를 정리하고 IDLE_SOURCE로 복귀한다', async () => {
    await controller.createPage('t1');
    expect(await controller.hasPage('t1')).toBe(true);

    await jest.advanceTimersByTimeAsync(IDLE_CLOSE_MS);
    expect(await controller.hasPage('t1')).toBe(false);
    expect(urls[urls.length - 1]).toBeNull();
  });
});

describe('AgentBrowserWebView & capability 보고', () => {
  beforeEach(() => {
    capturedWebViewProps = null;
    mockGoBack.mockClear();
    mockInjectJavaScript.mockClear();
  });

  it('AgentBrowserWebView가 IDLE_SOURCE({ html: "" })로 렌더링되고 외부 도메인 네비게이션을 차단한다', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const view = render(React.createElement(AgentBrowserWebView));
    expect(capturedWebViewProps.source).toEqual({ html: '' });
    expect(capturedWebViewProps.injectedJavaScriptBeforeContentLoaded).toContain('installAgentDialogHookInPage');
    expect(capturedWebViewProps.onShouldStartLoadWithRequest({ url: 'https://starinu.inu.ac.kr/' })).toBe(true);
    expect(capturedWebViewProps.onShouldStartLoadWithRequest({ url: 'https://example.com/' })).toBe(false);
    warnSpy.mockRestore();
    view.unmount();
  });

  it('브릿지 checkPortalAccount 및 getAgentCapabilities가 browser_action capability를 보고한다', async () => {
    const spy = jest
      .spyOn(PortalSecureStore, 'getCredentials')
      .mockResolvedValue({ studentId: '202300001', password: 'secret' });
    const responses: any[] = [];

    await handleAgentBridgeMessage(JSON.stringify({ type: 'checkPortalAccount', requestId: 'r1' }), (res) =>
      responses.push(res),
    );
    await handleAgentBridgeMessage(JSON.stringify({ type: 'getAgentCapabilities', requestId: 'r2' }), (res) =>
      responses.push(res),
    );

    expect(responses[0]).toMatchObject({
      type: 'checkPortalAccountResult',
      requestId: 'r1',
      success: true,
      data: {
        linked: true,
        studentId: '202300001',
        capabilities: [...AGENT_BROWSER_CAPABILITIES, AGENT_BROWSER_VIEWER_CAPABILITY],
      },
    });
    expect(responses[1]).toMatchObject({
      type: 'getAgentCapabilitiesResult',
      requestId: 'r2',
      success: true,
      data: { capabilities: [...AGENT_BROWSER_CAPABILITIES, AGENT_BROWSER_VIEWER_CAPABILITY] },
    });
    spy.mockRestore();
  });
});

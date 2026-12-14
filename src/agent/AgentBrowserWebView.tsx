import React, { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from 'react-native-webview';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';
import {
  type AgentBrowserPageDriver,
  type AgentBrowserProgress,
  type AgentNavigationWait,
  type AgentPageScriptMap,
  type AgentPageScriptName,
  buildAgentDialogHookScript,
  buildAgentPageScriptCall,
  buildAgentUserControlFlagScript,
  isAllowedInuBrowseUrl,
  parseAgentPageResultMessage,
} from '@inu-appcenter/inu-action-core';
import { registerOtaReloadBlocker } from '../native/otaUpdate';

export const IDLE_CLOSE_MS = 8 * 60 * 1000;
export const NAV_TIMEOUT_MS = 20_000;
export const NAV_START_GRACE_MS = 1_000;
export const RENDER_SETTLE_MS = 800;
export const SCRIPT_TIMEOUT_MS = 15_000;
export const MOUNT_TIMEOUT_MS = 15_000;

/**
 * iOS WebKit은 `about:blank` URI에 대해 `loadFileURL:` 분기를 타며
 * `NSInvalidArgumentException`으로 크래시가 발생하므로 빈 HTML 소스를 사용한다.
 */
const IDLE_SOURCE = { html: '' } as const;

export interface AgentBrowserWebViewHost {
  setUrl: (url: string | null) => void;
  injectJavaScript: (script: string) => void;
  goBack: () => void;
  /** 학생이 넘겨받으면 true: 새 페이지마다 알림창을 가로채지 않도록 표시를 먼저 심는다. */
  setUserControl?: (on: boolean) => void;
}

/** 강조 표시를 보여 준 뒤 실제 조작까지 기다리는 시간(학생이 작업 화면을 보고 있을 때만) */
export const VIEWER_HIGHLIGHT_DELAY_MS = 700;

export type AgentViewerController = 'agent' | 'user';

/**
 * 작업 화면 보기 상태. 화면은 이 앱 안에서만 보여 주고, 웹에는 이 상태만 알린다(서버로 보내지 않음).
 */
export interface AgentViewerState {
  /** 지금 작업 화면을 쓰는 작업(= 서버 Task ID). 화면이 없으면 null */
  taskId: string | null;
  visible: boolean;
  expanded: boolean;
  controller: AgentViewerController;
  url: string;
  title: string;
  /** 지금 하는 일 (예: "신청하기 · 누릅니다") */
  step: string;
  closed: boolean;
}

const OP_TEXT: Record<string, string> = {
  open: '페이지를 여는 중',
  click: '누르는 중',
  type: '입력하는 중',
  select: '고르는 중',
  back: '이전 페이지로 가는 중',
  read: '화면을 다시 확인하는 중',
};

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface MountWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 에이전트 브라우저(BROWSER_ACTION) 숨은 WebView 드라이버 컨트롤러.
 * React Native WebView와 분리해 단위 테스트가 가능하도록 구성했다.
 */
export class AgentBrowserDriverController implements AgentBrowserPageDriver {
  private host: AgentBrowserWebViewHost | null = null;
  private activeTabKey: string | null = null;
  private pageOpen = false;
  private currentTargetUrl: string | null = null;
  private lastUrl = '';
  private callSeq = 0;
  private navStarted = false;

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCalls = new Map<string, PendingCall>();
  private navCompleteWaiters: Array<() => void> = [];
  private navStartWaiters: Array<() => void> = [];
  private mountWaiters: MountWaiter[] = [];

  private lastTitle = '';
  private viewer: { visible: boolean; expanded: boolean; controller: AgentViewerController; step: string } = {
    visible: false,
    expanded: false,
    controller: 'agent',
    step: '',
  };
  private viewerListeners = new Set<(state: AgentViewerState) => void>();

  attachHost(host: AgentBrowserWebViewHost): void {
    this.host = host;
    const waiters = [...this.mountWaiters];
    this.mountWaiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  detachHost(): void {
    this.host = null;
    this.clearIdleTimer();
    this.pageOpen = false;
    this.activeTabKey = null;
    this.currentTargetUrl = null;
    this.lastUrl = '';
    this.rejectAllPending(new Error('에이전트 브라우저가 언마운트되었습니다.'));
    this.resolveNavCompleteWaiters();
    this.resolveNavStartWaiters();
    const mWaiters = [...this.mountWaiters];
    this.mountWaiters = [];
    for (const w of mWaiters) {
      clearTimeout(w.timer);
      w.reject(new Error('에이전트 브라우저가 언마운트되었습니다.'));
    }
  }

  async hasPage(tabKey: string): Promise<boolean> {
    return this.pageOpen && this.activeTabKey === tabKey && this.host !== null;
  }

  async createPage(tabKey: string): Promise<void> {
    await this.waitForMount();
    if (this.activeTabKey && this.activeTabKey !== tabKey) {
      this.closePage();
    }
    this.activeTabKey = tabKey;
    this.pageOpen = true;
    this.lastUrl = '';
    this.resetIdleTimer();
  }

  async navigate(tabKey: string, url: string): Promise<void> {
    this.assertActivePage(tabKey);
    if (!isAllowedInuBrowseUrl(url)) {
      throw new Error('인천대학교 공식 도메인(*.inu.ac.kr)만 열 수 있습니다.');
    }

    this.navStarted = false;
    const loadPromise = this.waitForLoadComplete(NAV_TIMEOUT_MS);
    if (this.currentTargetUrl === url) {
      // 같은 URL 재방문 시 React state 변화가 없어도 실제 페이지 이동이 일어나도록 스크립트로 이동한다.
      this.host!.injectJavaScript(`window.location.href = ${JSON.stringify(url)}; true;`);
    } else {
      this.currentTargetUrl = url;
      this.host!.setUrl(url);
    }

    await loadPromise;
    await delay(RENDER_SETTLE_MS);
    this.resetIdleTimer();
  }

  async goBack(tabKey: string): Promise<void> {
    this.assertActivePage(tabKey);
    this.navStarted = false;
    const loadPromise = this.waitForLoadComplete(NAV_TIMEOUT_MS);
    this.host!.goBack();
    await loadPromise;
    await delay(RENDER_SETTLE_MS);
    this.resetIdleTimer();
  }

  async currentUrl(tabKey: string): Promise<string> {
    if (!(await this.hasPage(tabKey))) return '';
    return this.lastUrl || this.currentTargetUrl || '';
  }

  async runScript<K extends AgentPageScriptName>(
    tabKey: string,
    name: K,
    args: AgentPageScriptMap[K]['args'],
    wait: AgentNavigationWait,
  ): Promise<AgentPageScriptMap[K]['result'] | undefined> {
    this.assertActivePage(tabKey);
    const callId = `ab_${++this.callSeq}_${Date.now()}`;
    this.navStarted = false;

    const resultPromise = new Promise<AgentPageScriptMap[K]['result'] | undefined>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingCalls.delete(callId)) {
          reject(new Error('페이지 스크립트 실행 시간이 초과되었습니다.'));
        }
      }, SCRIPT_TIMEOUT_MS);

      this.pendingCalls.set(callId, {
        resolve: (val) => resolve(val as AgentPageScriptMap[K]['result'] | undefined),
        reject,
        timer,
      });
    });

    const script = buildAgentPageScriptCall(callId, name, args);
    this.host!.injectJavaScript(script);

    const result = await resultPromise;
    if (wait === 'none') {
      this.resetIdleTimer();
      return result;
    }

    if (wait === 'maybe') {
      if (!this.navStarted) {
        await this.waitForNavStart(NAV_START_GRACE_MS);
      }
      if (this.navStarted) {
        await this.waitForLoadComplete(NAV_TIMEOUT_MS);
      }
    } else if (wait === 'expected') {
      await this.waitForLoadComplete(NAV_TIMEOUT_MS);
    }

    await delay(RENDER_SETTLE_MS);
    this.resetIdleTimer();
    return result;
  }

  async touch(tabKey: string): Promise<void> {
    if (this.pageOpen && this.activeTabKey === tabKey) {
      this.resetIdleTimer();
    }
  }

  closePage(): void {
    this.clearIdleTimer();
    const hadPage = this.pageOpen;
    const closingKey = this.activeTabKey;
    if (this.viewer.controller === 'user') this.host?.setUserControl?.(false);
    this.viewer = { visible: false, expanded: false, controller: 'agent', step: '' };
    this.pageOpen = false;
    this.activeTabKey = null;
    this.currentTargetUrl = null;
    this.lastUrl = '';
    this.rejectAllPending(new Error('에이전트 브라우저 페이지가 닫혔습니다.'));
    this.resolveNavCompleteWaiters();
    this.resolveNavStartWaiters();
    this.host?.setUrl(null);
    this.lastTitle = '';
    if (hadPage) this.emitViewer(true, closingKey ?? undefined);
  }

  handleMessage(raw: string): boolean {
    const parsed = parseAgentPageResultMessage(raw);
    if (!parsed) return false;
    const pending = this.pendingCalls.get(parsed.callId);
    if (!pending) return true;

    clearTimeout(pending.timer);
    this.pendingCalls.delete(parsed.callId);
    if (parsed.ok) {
      pending.resolve(parsed.value);
    } else {
      pending.reject(new Error(parsed.error || '페이지 스크립트 실행에 실패했습니다.'));
    }
    return true;
  }

  handleLoadStart(url?: string): void {
    if (!url || url.startsWith('about:') || url.startsWith('data:')) return;
    this.lastUrl = url;
    this.markNavStarted();
  }

  handleNavigationStateChange(navState: Pick<WebViewNavigation, 'url' | 'loading'> & { title?: string }): void {
    const url = navState?.url;
    if (!url || url.startsWith('about:') || url.startsWith('data:')) return;
    if (url !== this.lastUrl || navState.loading) {
      this.markNavStarted();
    }
    this.lastUrl = url;
    if (typeof navState.title === 'string' && navState.title && !navState.title.startsWith('http')) {
      this.lastTitle = navState.title;
    }
  }

  handleLoadEnd(url?: string): void {
    if (url && !url.startsWith('about:') && !url.startsWith('data:')) {
      this.lastUrl = url;
    }
    this.resolveNavCompleteWaiters();
    if (this.pageOpen) {
      // 학생이 조작하는 동안 새 페이지에도 표시를 다시 심는다(알림창을 학생에게 그대로 보여 주기)
      if (this.viewer.controller === 'user') this.host?.injectJavaScript(buildAgentUserControlFlagScript(true));
      this.emitViewer();
    }
  }

  isActive(): boolean {
    return this.pageOpen || this.pendingCalls.size > 0;
  }

  // ------------------------------------------------------------------ 작업 화면 보기
  getViewerState(): AgentViewerState {
    return {
      taskId: this.pageOpen ? this.activeTabKey : null,
      visible: this.pageOpen && this.viewer.visible,
      expanded: this.pageOpen && this.viewer.visible && this.viewer.expanded,
      controller: this.pageOpen ? this.viewer.controller : 'agent',
      url: this.lastUrl || this.currentTargetUrl || '',
      title: this.lastTitle,
      step: this.viewer.step,
      closed: !this.pageOpen,
    };
  }

  subscribeViewer(listener: (state: AgentViewerState) => void): () => void {
    this.viewerListeners.add(listener);
    return () => {
      this.viewerListeners.delete(listener);
    };
  }

  /** 작업 화면을 띄운다. 그 작업의 화면이 없으면 false. */
  showViewer(taskId: string, expanded = true): boolean {
    if (!this.pageOpen || this.activeTabKey !== taskId) {
      this.emitViewer(true, taskId);
      return false;
    }
    this.viewer = { ...this.viewer, visible: true, expanded };
    this.emitViewer();
    return true;
  }

  setViewerExpanded(expanded: boolean): void {
    if (!this.pageOpen || !this.viewer.visible) return;
    this.viewer = { ...this.viewer, expanded };
    this.emitViewer();
  }

  /** 작업 화면을 숨긴다. 학생이 조작 중이었으면 에이전트에게 돌려준다. */
  hideViewer(): void {
    if (this.viewer.controller === 'user' && this.activeTabKey) {
      this.setController(this.activeTabKey, 'agent');
    }
    this.viewer = { ...this.viewer, visible: false, expanded: false };
    this.emitViewer();
  }

  /** 넘겨받기(user) / 돌려주기(agent). 학생이 조작하는 동안 에이전트 지시는 USER_IN_CONTROL로 거절된다. */
  setController(taskId: string, controller: AgentViewerController): boolean {
    if (!this.pageOpen || this.activeTabKey !== taskId || !this.host) {
      this.emitViewer(true, taskId);
      return false;
    }
    if (this.viewer.controller === controller) {
      this.emitViewer();
      return true;
    }
    this.viewer = {
      ...this.viewer,
      controller,
      visible: controller === 'user' ? true : this.viewer.visible,
      expanded: controller === 'user' ? true : this.viewer.expanded,
      step: controller === 'user' ? '' : this.viewer.step,
    };
    this.host.setUserControl?.(controller === 'user');
    this.host.injectJavaScript(buildAgentUserControlFlagScript(controller === 'user'));
    if (controller === 'user') {
      // 학생이 보는 동안에는 화면을 닫지 않는다
      this.clearIdleTimer();
    } else {
      this.resetIdleTimer();
    }
    this.emitViewer();
    return true;
  }

  isUserInControl(tabKey: string): boolean {
    return this.pageOpen && this.activeTabKey === tabKey && this.viewer.controller === 'user';
  }

  /** 공용 실행기의 진행 알림 → 상단 문구 */
  handleProgress(event: AgentBrowserProgress): void {
    if (event.tabKey !== this.activeTabKey && event.op !== 'open') return;
    if (event.phase !== 'start') return;
    const step = event.label || OP_TEXT[event.op] || '';
    if (step === this.viewer.step) return;
    this.viewer = { ...this.viewer, step };
    this.emitViewer();
  }

  highlightDelayMs(): number {
    return this.pageOpen && this.viewer.visible ? VIEWER_HIGHLIGHT_DELAY_MS : 0;
  }

  /** 승인 대상 요소를 작업 화면에서 강조한다. */
  async highlight(taskId: string, ref: string, label?: string): Promise<boolean> {
    if (!this.pageOpen || this.activeTabKey !== taskId) return false;
    try {
      return Boolean(await this.runScript(taskId, 'highlight', [ref, label ?? null], 'none'));
    } catch {
      return false;
    }
  }

  private emitViewer(closed = false, taskId?: string): void {
    const state = closed
      ? { ...this.getViewerState(), taskId: taskId ?? this.activeTabKey, visible: false, expanded: false, closed: true }
      : this.getViewerState();
    for (const listener of [...this.viewerListeners]) {
      try {
        listener(state);
      } catch {
        // 구독자 오류는 무시
      }
    }
  }

  private assertActivePage(tabKey: string): void {
    if (!this.pageOpen || this.activeTabKey !== tabKey || !this.host) {
      throw new Error('에이전트 브라우저 페이지가 열려 있지 않습니다.');
    }
  }

  private waitForMount(): Promise<void> {
    if (this.host) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter: MountWaiter = {
        resolve: () => resolve(),
        reject: (err) => reject(err),
        timer: setTimeout(() => {
          this.mountWaiters = this.mountWaiters.filter((w) => w !== waiter);
          reject(new Error('에이전트 브라우저 준비 시간이 초과되었습니다.'));
        }, MOUNT_TIMEOUT_MS),
      };
      this.mountWaiters.push(waiter);
    });
  }

  private waitForLoadComplete(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.navCompleteWaiters = this.navCompleteWaiters.filter((w) => w !== done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.navCompleteWaiters.push(done);
    });
  }

  private waitForNavStart(timeoutMs: number): Promise<void> {
    if (this.navStarted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.navStartWaiters = this.navStartWaiters.filter((w) => w !== done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.navStartWaiters.push(done);
    });
  }

  private markNavStarted(): void {
    this.navStarted = true;
    this.resolveNavStartWaiters();
  }

  private resolveNavStartWaiters(): void {
    const waiters = [...this.navStartWaiters];
    this.navStartWaiters = [];
    for (const w of waiters) w();
  }

  private resolveNavCompleteWaiters(): void {
    const waiters = [...this.navCompleteWaiters];
    this.navCompleteWaiters = [];
    for (const w of waiters) w();
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.viewer.controller === 'user') return;
    this.idleTimer = setTimeout(() => {
      this.closePage();
    }, IDLE_CLOSE_MS);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pendingCalls) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingCalls.clear();
  }
}

export const agentBrowserDriver = new AgentBrowserDriverController();

export function isAllowedAgentWebViewRequest(url: string): boolean {
  if (!url || url.startsWith('about:') || url.startsWith('data:')) {
    return true;
  }
  return isAllowedInuBrowseUrl(url);
}

function siteName(url: string): string {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/\.inu\.ac\.kr$/, '');
  } catch {
    return '학교 사이트';
  }
  if (host === 'starinu') return 'STARinU';
  if (host === 'portal' || host === 'erp') return '포털';
  if (host === 'lms') return '이러닝';
  if (host === 'lib') return '도서관';
  if (host === 'job') return '취업경력개발원';
  if (host === 'www') return '학교 홈페이지';
  return host || '학교 사이트';
}

function useViewerState(): AgentViewerState {
  const [state, setState] = useState<AgentViewerState>(() => agentBrowserDriver.getViewerState());
  useEffect(() => agentBrowserDriver.subscribeViewer(setState), []);
  return state;
}

const BAR_HEIGHT = 104;
const MINI_SCALE = 0.34;
const MINI_BAR_HEIGHT = 30;

/**
 * 에이전트 브라우저(BROWSER_ACTION) 전용 WebView 컴포넌트.
 * 학적/ERP 스크레이퍼 WebView와 분리해 세션·상태 간섭을 막는다.
 *
 * 평소에는 화면 밖에 실제 크기로 숨어 있고(페이지 레이아웃이 실제 휴대폰과 같도록),
 * 학생이 "실시간 보기"를 누르면 같은 WebView를 그대로 띄운다(다시 불러오지 않음).
 * - 전체 화면: 상단 바(사이트·지금 하는 일·직접 할게요/돌려주기) + 실제 화면
 * - 작은 창: 오른쪽 아래에 축소해 띄우고, 누르면 전체 화면
 * 에이전트가 조작하는 동안에는 화면 위 투명 막이 터치를 막고, 학생이 넘겨받으면 막을 걷는다.
 */
export const AgentBrowserWebView: React.FC = () => {
  const webViewRef = useRef<WebView>(null);
  const [targetUrl, setTargetUrl] = useState<string | null>(null);
  const [userControl, setUserControl] = useState(false);
  const dialogHookScript = useMemo(() => buildAgentDialogHookScript(), []);
  const beforeContentScript = useMemo(
    () => (userControl ? `${buildAgentUserControlFlagScript(true)}\n${dialogHookScript}` : dialogHookScript),
    [dialogHookScript, userControl],
  );
  const viewer = useViewerState();
  const { width, height } = useWindowDimensions();
  // SafeAreaProvider 밖(테스트 등)에서도 동작하도록 값이 없으면 0으로 둔다
  const insets = useContext(SafeAreaInsetsContext) ?? { top: 0, bottom: 0, left: 0, right: 0 };

  useLayoutEffect(() => {
    agentBrowserDriver.attachHost({
      setUrl: setTargetUrl,
      injectJavaScript: (script) => {
        webViewRef.current?.injectJavaScript(script);
      },
      goBack: () => {
        webViewRef.current?.goBack();
      },
      setUserControl,
    });
    const unregisterBlocker = registerOtaReloadBlocker(() => agentBrowserDriver.isActive());
    return () => {
      unregisterBlocker();
      agentBrowserDriver.detachHost();
    };
  }, []);

  const onShouldStartLoadWithRequest = (request: ShouldStartLoadRequest) => {
    const url = request?.url || '';
    if (isAllowedAgentWebViewRequest(url)) {
      return true;
    }
    console.warn('[AgentBrowserWebView] Blocked navigation to unauthorized URL:', url);
    return false;
  };

  const handleMessage = (event: WebViewMessageEvent) => {
    agentBrowserDriver.handleMessage(event.nativeEvent.data);
  };

  // 페이지 크기는 모드와 상관없이 같게 유지한다(모드를 바꿔도 페이지 레이아웃·요소 번호가 흔들리지 않게)
  const pageWidth = Math.max(320, Math.round(width));
  const pageHeight = Math.max(480, Math.round(height - insets.top - insets.bottom - BAR_HEIGHT));
  const mode: 'hidden' | 'mini' | 'full' = !viewer.visible ? 'hidden' : viewer.expanded ? 'full' : 'mini';
  const agentDriving = viewer.controller === 'agent';
  const taskId = viewer.taskId;
  const site = siteName(viewer.url);
  const stepText = agentDriving ? viewer.step || '에이전트가 이 화면을 쓰고 있어요' : '직접 조작하고 있어요. 다 하면 돌려주세요.';

  const containerStyle =
    mode === 'full'
      ? [styles.full, { paddingTop: insets.top, paddingBottom: insets.bottom }]
      : mode === 'mini'
        ? [styles.mini, { width: pageWidth * MINI_SCALE, bottom: insets.bottom + 96 }]
        : [styles.hidden, { width: pageWidth, height: pageHeight, left: -pageWidth * 3 }];
  const clipStyle =
    mode === 'mini'
      ? { width: pageWidth * MINI_SCALE, height: pageHeight * MINI_SCALE, overflow: 'hidden' as const }
      : { width: pageWidth, height: pageHeight, overflow: 'hidden' as const };
  const pageStyle =
    mode === 'mini'
      ? {
          width: pageWidth,
          height: pageHeight,
          transform: [
            { translateX: -(pageWidth - pageWidth * MINI_SCALE) / 2 },
            { translateY: -(pageHeight - pageHeight * MINI_SCALE) / 2 },
            { scale: MINI_SCALE },
          ],
        }
      : { width: pageWidth, height: pageHeight };

  return (
    <View
      style={containerStyle}
      pointerEvents={mode === 'hidden' ? 'none' : 'box-none'}
      accessibilityElementsHidden={mode === 'hidden'}
      importantForAccessibility={mode === 'hidden' ? 'no-hide-descendants' : 'auto'}
    >
      {/* 전체 화면 상단 바 */}
      <View style={[styles.bar, mode !== 'full' && styles.gone]}>
        <View style={styles.barRow}>
          <Text style={styles.barTitle} numberOfLines={1}>
            {site} {viewer.title ? `· ${viewer.title}` : ''}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="작은 창으로"
            onPress={() => agentBrowserDriver.setViewerExpanded(false)}
            style={styles.textButton}
          >
            <Text style={styles.textButtonLabel}>작게</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="작업 화면 닫기"
            onPress={() => agentBrowserDriver.hideViewer()}
            style={styles.textButton}
          >
            <Text style={styles.textButtonLabel}>닫기</Text>
          </Pressable>
        </View>
        <View style={styles.barRow}>
          <View style={[styles.badge, agentDriving ? styles.badgeAgent : styles.badgeUser]}>
            <Text style={[styles.badgeText, agentDriving ? styles.badgeTextAgent : styles.badgeTextUser]}>
              {agentDriving ? '에이전트 조작 중' : '직접 조작 중'}
            </Text>
          </View>
          <Text style={styles.stepText} numberOfLines={1}>
            {stepText}
          </Text>
          {taskId && (
            <Pressable
              accessibilityRole="button"
              onPress={() => agentBrowserDriver.setController(taskId, agentDriving ? 'user' : 'agent')}
              style={[styles.pill, agentDriving ? styles.pillTonal : styles.pillFilled]}
            >
              <Text style={[styles.pillLabel, agentDriving ? styles.pillLabelTonal : styles.pillLabelFilled]}>
                {agentDriving ? '직접 할게요' : '에이전트에게 돌려주기'}
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      {/* 작은 창 머리 */}
      <Pressable
        style={[styles.miniBar, mode !== 'mini' && styles.gone]}
        accessibilityRole="button"
        accessibilityLabel="작업 화면 크게 보기"
        onPress={() => agentBrowserDriver.setViewerExpanded(true)}
      >
        <View style={[styles.dot, agentDriving ? styles.dotAgent : styles.dotUser]} />
        <Text style={styles.miniBarText} numberOfLines={1}>
          {site}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="작업 화면 닫기"
          hitSlop={8}
          onPress={() => agentBrowserDriver.hideViewer()}
        >
          <Text style={styles.miniClose}>✕</Text>
        </Pressable>
      </Pressable>

      <View style={clipStyle}>
        <View style={pageStyle}>
          <WebView
            ref={webViewRef}
            injectedJavaScriptBeforeContentLoaded={beforeContentScript}
            source={targetUrl ? { uri: targetUrl } : IDLE_SOURCE}
            style={styles.webView}
            javaScriptEnabled={true}
            domStorageEnabled={true}
            sharedCookiesEnabled={true}
            thirdPartyCookiesEnabled={true}
            cacheEnabled={true}
            onMessage={handleMessage}
            onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
            onLoadStart={(e) => agentBrowserDriver.handleLoadStart(e?.nativeEvent?.url)}
            onLoadEnd={(e) => agentBrowserDriver.handleLoadEnd(e?.nativeEvent?.url)}
            onError={() => agentBrowserDriver.handleLoadEnd()}
            onNavigationStateChange={(nav) => agentBrowserDriver.handleNavigationStateChange(nav)}
            userAgent="Mozilla/5.0 (Linux; Android 10; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
          />
        </View>
        {/* 에이전트가 조작하는 동안(또는 작은 창) 학생의 터치를 막는다. 작은 창에서는 누르면 크게 */}
        <Pressable
          style={StyleSheet.absoluteFill}
          pointerEvents={mode === 'mini' || (mode === 'full' && agentDriving) ? 'auto' : 'none'}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          onPress={() => {
            if (mode === 'mini') agentBrowserDriver.setViewerExpanded(true);
          }}
        />
      </View>
    </View>
  );
};

const INU_BLUE = '#01499B';

const styles = StyleSheet.create({
  hidden: {
    position: 'absolute',
    top: 0,
    opacity: 0,
  },
  full: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#FFFFFF',
    zIndex: 1000,
    elevation: 1000,
  },
  mini: {
    position: 'absolute',
    right: 12,
    borderRadius: 14,
    overflow: 'hidden',
    backgroundColor: '#FFFFFF',
    zIndex: 1000,
    elevation: 12,
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  gone: {
    display: 'none',
  },
  bar: {
    height: BAR_HEIGHT,
    paddingHorizontal: 12,
    paddingVertical: 8,
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#D0D4DB',
    backgroundColor: '#FFFFFF',
  },
  barRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  barTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: '700',
    color: '#1A1C1E',
  },
  textButton: {
    minHeight: 40,
    paddingHorizontal: 10,
    justifyContent: 'center',
  },
  textButtonLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: INU_BLUE,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  badgeAgent: { backgroundColor: '#D7E3FF' },
  badgeUser: { backgroundColor: '#FFE0B2' },
  badgeText: { fontSize: 12, fontWeight: '700' },
  badgeTextAgent: { color: INU_BLUE },
  badgeTextUser: { color: '#7A4A00' },
  stepText: {
    flex: 1,
    fontSize: 13,
    color: '#44474E',
  },
  pill: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 999,
    justifyContent: 'center',
  },
  pillTonal: { backgroundColor: '#D7E3FF' },
  pillFilled: { backgroundColor: INU_BLUE },
  pillLabel: { fontSize: 14, fontWeight: '700' },
  pillLabelTonal: { color: INU_BLUE },
  pillLabelFilled: { color: '#FFFFFF' },
  miniBar: {
    height: MINI_BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    backgroundColor: '#FFFFFF',
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  dotAgent: { backgroundColor: INU_BLUE },
  dotUser: { backgroundColor: '#FDAF17' },
  miniBarText: { flex: 1, fontSize: 12, fontWeight: '700', color: '#1A1C1E' },
  miniClose: { fontSize: 14, color: '#44474E', paddingHorizontal: 4 },
  webView: {
    flex: 1,
  },
});

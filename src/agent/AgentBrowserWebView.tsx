import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from 'react-native-webview';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';
import {
  type AgentBrowserPageDriver,
  type AgentNavigationWait,
  type AgentPageScriptMap,
  type AgentPageScriptName,
  buildAgentDialogHookScript,
  buildAgentPageScriptCall,
  isAllowedInuBrowseUrl,
  parseAgentPageResultMessage,
} from '@inu-appcenter/inu-action-core';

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
}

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
    this.pageOpen = false;
    this.activeTabKey = null;
    this.currentTargetUrl = null;
    this.lastUrl = '';
    this.rejectAllPending(new Error('에이전트 브라우저 페이지가 닫혔습니다.'));
    this.resolveNavCompleteWaiters();
    this.resolveNavStartWaiters();
    this.host?.setUrl(null);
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

  handleNavigationStateChange(navState: Pick<WebViewNavigation, 'url' | 'loading'>): void {
    const url = navState?.url;
    if (!url || url.startsWith('about:') || url.startsWith('data:')) return;
    if (url !== this.lastUrl || navState.loading) {
      this.markNavStarted();
    }
    this.lastUrl = url;
  }

  handleLoadEnd(url?: string): void {
    if (url && !url.startsWith('about:') && !url.startsWith('data:')) {
      this.lastUrl = url;
    }
    this.resolveNavCompleteWaiters();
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

/**
 * 에이전트 브라우저(BROWSER_ACTION) 전용 숨은 WebView 컴포넌트.
 * 학적/ERP 스크레이퍼 WebView와 분리해 세션·상태 간섭을 막는다.
 */
export const AgentBrowserWebView: React.FC = () => {
  const webViewRef = useRef<WebView>(null);
  const [targetUrl, setTargetUrl] = useState<string | null>(null);
  const dialogHookScript = useMemo(() => buildAgentDialogHookScript(), []);

  useLayoutEffect(() => {
    agentBrowserDriver.attachHost({
      setUrl: setTargetUrl,
      injectJavaScript: (script) => {
        webViewRef.current?.injectJavaScript(script);
      },
      goBack: () => {
        webViewRef.current?.goBack();
      },
    });
    return () => {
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

  return (
    <View style={styles.hiddenContainer} pointerEvents="none">
      <WebView
        ref={webViewRef}
        injectedJavaScriptBeforeContentLoaded={dialogHookScript}
        source={targetUrl ? { uri: targetUrl } : IDLE_SOURCE}
        style={styles.hiddenWebView}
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
  );
};

const styles = StyleSheet.create({
  hiddenContainer: {
    width: 1,
    height: 1,
    position: 'absolute',
    top: -1000,
    left: -1000,
    opacity: 0,
  },
  hiddenWebView: {
    width: 1,
    height: 1,
  },
});

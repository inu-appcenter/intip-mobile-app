import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';
import { PortalCredentials } from './secureStore';
import { registerOtaReloadBlocker } from '../native/otaUpdate';
import {
  FRESHMAN_AUTH_ACTION_ID,
  FRESHMAN_AUTH_URL,
  buildFreshmanAuthScript,
  freshmanAuthRequestSchema,
  isFreshmanAuthUrl,
  isPortalLoginUrl,
  parseFreshmanAuthMessage,
} from './freshmanAuth';
import {
  SPACE_ACTION_PREFIX,
  SPACE_HOST,
  SPACE_SSO_SCRIPT,
  buildSpaceFetchScript,
  isSpaceDocument,
  isSpaceSessionMissing,
  redactUrl,
  SpaceError,
  SpaceNpeError,
  type SpaceFetchPage,
} from './spaceReservation';

const PORTAL_LOGIN_URL = 'https://portal.inu.ac.kr:444/enview/user/login.face';
const ERP_SSO_URL = 'http://erp.inu.ac.kr:8881/com/SsoCtr/initPageWork.do?loginGbn=sso';
const SCRAPE_TIMEOUT_MS = 35000;
const MIN_SCRAPER_VIEW_SIZE = 1;

/**
 * 스크레이퍼 웹뷰가 접근 가능한 대학교 공식 호스트 화이트리스트.
 * 포트 444, 7780, 8881, 8443 등 SSO 리다이렉트 체인 상의 모든 포트를 정상 수용하면서
 * 외부 악성 피싱/오픈리다이렉트 도메인 이탈을 차단합니다.
 */
const ALLOWED_SCRAPER_HOSTS = new Set([
  'portal.inu.ac.kr',
  'erp.inu.ac.kr',
  SPACE_HOST,
]);
/**
 * The idle (nothing-to-scrape) source.
 *
 * NOT `{ uri: 'about:blank' }`: react-native-webview's iOS `visitSource` picks
 * `loadRequest` vs `loadFileURL` by whether the URL has a *host*, and
 * `about:blank` has none — so it calls `loadFileURL:` with a non-file URL and
 * WebKit raises `NSInvalidArgumentException: about:blank is not a file URL`,
 * which is an uncaught ObjC exception and takes the whole app down. An empty
 * `html` source hits the static-HTML branch instead (which itself uses
 * `about:blank` as the base URL), and leaves the WebView just as blank.
 */
const IDLE_SOURCE = { html: '' } as const;
const SESSION_CAPTURE = `
  (function() {
    window.__erpMetadata = {};
    var send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function(body) {
      if (typeof body === 'string' && body.indexOf('WMONID=') >= 0) {
        body.split('Dataset:')[0].split(String.fromCharCode(30)).forEach(function(part) {
          var i = part.indexOf('=');
          if (i > 0) window.__erpMetadata[part.slice(0,i)] = part.slice(i+1);
        });
      }
      return send.apply(this, arguments);
    };
  })(); true;
`;

export interface ErpActionOptions {
  creds: PortalCredentials;
  actionId?: string;
  /** 공간관리시스템 세션이 열린 뒤 실행할 작업. 결과는 JSON 문자열로 돌려준다. */
  spaceTask?: (fetchPage: SpaceFetchPage) => Promise<unknown>;
  target?: {
    url?: string;
    downloadUrl?: string;
    method?: string;
    headers?: Record<string, string>;
    params?: Record<string, string | number | boolean>;
    bodyTemplate?: any;
    body?: any;
  };
}

const isSpaceAction = (options: ErpActionOptions | null) =>
  Boolean(options?.actionId?.startsWith(SPACE_ACTION_PREFIX));

/** 로그인 후 도착하는 포털 메인 문서 */
const isPortalMainUrl = (url: string) =>
  url.includes('/enview/portal/') || url.includes('/main/main.face') || url.includes('portal.face');

type ScrapeResolver = {
  resolve: (data: string) => void;
  reject: (err: Error) => void;
};

let activeScrapePromise: Promise<string> | null = null;
let activeResolvers: ScrapeResolver[] = [];
let activeCreds: PortalCredentials | null = null;
let activeOptions: ErpActionOptions | null = null;
let activeTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
let triggerComponentScrape: ((options: ErpActionOptions) => void) | null = null;
let cancelComponentScrape: (() => void) | null = null;
// 마운트 전에 들어온 요청이 여러 개일 수 있으므로 대기자를 모두 보관한다.
// (단일 슬롯이면 나중 요청이 앞 요청의 resolver를 덮어써, 앞 요청이 15초 뒤
// 준비 시간 초과로 reject 되면서 진행 중인 나중 요청까지 정리해 버렸다.)
const scraperMountWaiters = new Set<() => void>();

function waitForScraperMount(timeoutMs = 15000): Promise<void> {
  if (triggerComponentScrape) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      scraperMountWaiters.delete(onMounted);
      reject(new Error('포털 시스템 조회 준비 시간이 초과되었습니다.'));
    }, timeoutMs);

    const onMounted = () => {
      clearTimeout(timeout);
      resolve();
    };
    scraperMountWaiters.add(onMounted);
  });
}

function notifyScraperMounted() {
  const waiters = [...scraperMountWaiters];
  scraperMountWaiters.clear();
  waiters.forEach((w) => w());
}

/**
 * 진행 중인 요청과 "같은 요청"인지 판별한다. 신입생 인증은 수험번호가 같아도
 * 성명/생년월일이 다르면 다른 요청이므로 결과를 재사용하면 안 된다.
 */
function isSameInFlightRequest(options: ErpActionOptions): boolean {
  if (!activeScrapePromise || !activeOptions) return false;
  if (activeCreds?.studentId !== options.creds.studentId) return false;
  if (activeOptions.actionId !== options.actionId) return false;
  if (options.actionId === FRESHMAN_AUTH_ACTION_ID) {
    return JSON.stringify(activeOptions.target?.params ?? null) === JSON.stringify(options.target?.params ?? null);
  }
  return true;
}

export const AcademicScraperManager = {
  executeScrape(creds: PortalCredentials): Promise<string> {
    return this.executeErpAction({ creds, actionId: 'PORTAL_GET_ACADEMIC_RECORD' });
  },

  async downloadAuthenticatedFile(creds: PortalCredentials, url: string): Promise<{ base64: string }> {
    const raw = await this.executeErpAction({
      creds,
      actionId: 'PORTAL_BINARY_DOWNLOAD',
      target: { url, downloadUrl: url },
    });
    const parsed = JSON.parse(raw);
    if (!parsed?.base64) {
      throw new Error('인증된 파일 데이터를 받아오지 못했습니다.');
    }
    return { base64: String(parsed.base64) };
  },

  executeErpAction(options: ErpActionOptions): Promise<string> {
    const { creds, actionId } = options;

    // 동일한 학번 및 액션에 대해 이미 진행 중인 Promise가 있으면 재사용
    if (activeScrapePromise && isSameInFlightRequest(options)) {
      console.log('[AcademicScraper] Reusing in-flight scrape promise for action:', actionId);
      return activeScrapePromise;
    }

    // 다른 요청인 경우 이전 작업 정리
    if (activeResolvers.length > 0) {
      activeResolvers.forEach((r) => r.reject(new Error('새로운 ERP 조회 요청으로 이전 작업이 취소되었습니다.')));
      activeResolvers = [];
      if (activeTimeoutTimer) {
        clearTimeout(activeTimeoutTimer);
        activeTimeoutTimer = null;
      }
    }

    activeCreds = creds;
    activeOptions = options;
    activeScrapePromise = new Promise<string>((resolve, reject) => {
      activeResolvers.push({ resolve, reject });

      // 아래 콜백들은 "이 요청이 아직 활성 요청인가"를 options 객체 동일성으로 판별한다.
      // 학번만 비교하면 같은 학번의 다른 액션/다른 신입생 입력으로 대체된 이전 요청이
      // 새 요청을 트리거하거나 reject 해 버린다.
      waitForScraperMount()
        .then(() => {
          if (activeOptions !== options) return;
          triggerComponentScrape?.(options);

          if (activeTimeoutTimer) clearTimeout(activeTimeoutTimer);
          activeTimeoutTimer = setTimeout(() => {
            if (activeOptions === options && activeResolvers.length > 0) {
              const err = new Error('포털 ERP 정보 조회 시간 초과 (35초)');
              activeResolvers.forEach((r) => r.reject(err));
              activeResolvers = [];
              activeScrapePromise = null;
              activeCreds = null;
              activeOptions = null;
              // 타임아웃 후에도 히든 웹뷰가 자격증명을 쥔 채 로딩/주입을 이어가지 않도록 정리한다.
              cancelComponentScrape?.();
            }
          }, SCRAPE_TIMEOUT_MS);
        })
        .catch((error: Error) => {
          if (activeOptions === options) {
            activeResolvers.forEach((r) => r.reject(error));
            activeResolvers = [];
            activeScrapePromise = null;
            activeCreds = null;
            activeOptions = null;
          }
        });
    });

    return activeScrapePromise;
  },
};

export const AcademicScraperWebView: React.FC = () => {
  const webViewRef = useRef<WebView>(null);
  // `null` = idle; see `IDLE_SOURCE`.
  const [targetUrl, setTargetUrl] = useState<string | null>(null);
  // 작업마다 웹뷰를 새로 만든다. 앞 작업이 끝나자마자 다음 작업이 오면 주소의
  // null → 로그인 URL 변경이 한 번에 합쳐져, 같은 주소로 보고 이동하지 않는다.
  const [runId, setRunId] = useState(0);
  const credsRef = useRef<PortalCredentials | null>(null);
  const optionsRef = useRef<ErpActionOptions | null>(null);
  const stepRef = useRef<'IDLE' | 'LOGIN' | 'ERP_REDIRECT' | 'ERP_QUERY' | 'FRESHMAN_LOGIN' | 'SPACE_REDIRECT' | 'SPACE_QUERY'>('IDLE');
  // The login page is the only page the login script belongs on, but `onLoadEnd`
  // also fires for the post-login portal main page while the step is still
  // `LOGIN` (the step only advances on the `PORTAL_READY` message). Without
  // this the script was injected a second time there, hunting for id/pw inputs
  // that no longer exist.
  const loginScriptInjectedRef = useRef(false);

  const spacePageRef = useRef<{ id: number; resolve: (html: string) => void; reject: (err: Error) => void } | null>(null);
  const spacePageSeqRef = useRef(0);

  const finishScrapeSuccess = useCallback((result: string) => {
    if (activeTimeoutTimer) {
      clearTimeout(activeTimeoutTimer);
      activeTimeoutTimer = null;
    }
    const resolvers = [...activeResolvers];
    activeResolvers = [];
    activeScrapePromise = null;
    activeCreds = null;
    activeOptions = null;
    resolvers.forEach((r) => r.resolve(result));

    stepRef.current = 'IDLE';
    credsRef.current = null;
    optionsRef.current = null;
    setTargetUrl(null);
  }, []);

  const finishScrapeError = useCallback((err: Error) => {
    if (activeTimeoutTimer) {
      clearTimeout(activeTimeoutTimer);
      activeTimeoutTimer = null;
    }
    const resolvers = [...activeResolvers];
    activeResolvers = [];
    activeScrapePromise = null;
    activeCreds = null;
    activeOptions = null;
    resolvers.forEach((r) => r.reject(err));

    stepRef.current = 'IDLE';
    credsRef.current = null;
    optionsRef.current = null;
    setTargetUrl(null);
  }, []);

  // Register synchronously after the native tree commits, before the hosted
  // portal can issue its first bridge request.
  useLayoutEffect(() => {
    triggerComponentScrape = (options: ErpActionOptions) => {
      credsRef.current = options.creds;
      optionsRef.current = options;
      loginScriptInjectedRef.current = false;
      setRunId((id) => id + 1);
      if (options.actionId === FRESHMAN_AUTH_ACTION_ID) {
        // 수험번호/성명/생년월일은 로그에 남기지 않는다.
        stepRef.current = 'FRESHMAN_LOGIN';
        console.log('[AcademicScraper] Starting freshman auth scraper');
        setTargetUrl(FRESHMAN_AUTH_URL);
      } else {
        stepRef.current = 'LOGIN';
        console.log('[AcademicScraper] Starting scraper for student:', options.creds.studentId, 'action:', options.actionId || 'DEFAULT');
        setTargetUrl(PORTAL_LOGIN_URL);
      }
    };
    cancelComponentScrape = () => {
      stepRef.current = 'IDLE';
      credsRef.current = null;
      optionsRef.current = null;
      loginScriptInjectedRef.current = false;
      setTargetUrl(null);
    };
    notifyScraperMounted();
    const unregisterBlocker = registerOtaReloadBlocker(() => activeScrapePromise !== null);

    return () => {
      unregisterBlocker();
      triggerComponentScrape = null;
      cancelComponentScrape = null;
      if (activeTimeoutTimer) {
        clearTimeout(activeTimeoutTimer);
        activeTimeoutTimer = null;
      }
      if (activeResolvers.length > 0) {
        activeResolvers.forEach((r) => r.reject(new Error('스크레이퍼 언마운트됨')));
        activeResolvers = [];
        activeScrapePromise = null;
        activeCreds = null;
        activeOptions = null;
      }
    };
  }, []);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    const raw = event.nativeEvent.data;
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'FRESHMAN_AUTH_DEBUG') {
        console.log('[AcademicScraper][FreshmanDebug]', msg.step, JSON.stringify(msg.detail ?? {}));
        return;
      }
      console.log('[AcademicScraper] Received message type:', msg?.type);

      if (msg.type === 'PORTAL_READY') {
        if (stepRef.current !== 'LOGIN' || !credsRef.current) return;
        if (typeof msg.studentId === 'string' && msg.studentId) credsRef.current = {...credsRef.current, studentId: msg.studentId};
        if (isSpaceAction(optionsRef.current)) {
          stepRef.current = 'SPACE_REDIRECT';
          webViewRef.current?.injectJavaScript(SPACE_SSO_SCRIPT);
          return;
        }
        stepRef.current = 'ERP_REDIRECT';
        setTargetUrl(ERP_SSO_URL);
      } else if (msg.type === 'FRESHMAN_AUTH_SUCCESS' || msg.type === 'FRESHMAN_AUTH_FAIL') {
        // 신입생 인증 단계에서만 유효한 메시지. 다른 단계(포털 로그인/ERP 조회)에서
        // 올라온 동일 type 메시지는 무시해 진행 중인 다른 스크레이프를 가로채지 못하게 한다.
        if (stepRef.current !== 'FRESHMAN_LOGIN') return;
        const expectedExamNo = String(optionsRef.current?.target?.params?.examNo ?? '');
        const parsed = parseFreshmanAuthMessage(msg, expectedExamNo);
        if (!parsed) return;
        if (parsed.ok) {
          console.log('[AcademicScraper] Freshman auth succeeded');
          finishScrapeSuccess(JSON.stringify(parsed.data));
        } else {
          console.warn('[AcademicScraper] Freshman auth failed');
          finishScrapeError(new Error(parsed.message));
        }
      } else if (msg.type === 'ALERT') {
        const text = String(msg.message || '');
        console.warn('[AcademicScraper] Web alert detected:', text);
        if (text.includes('비밀번호') || text.includes('아이디') || text.includes('오류') || text.includes('틀렸습니다') || text.includes('휴면')) {
          finishScrapeError(new Error(text || '포털 로그인에 실패했습니다.'));
        }
      } else if (msg.type === 'ACADEMIC_RESULT') {
        console.log('[AcademicScraper] Academic data successfully extracted, length:', msg.data?.length);
        finishScrapeSuccess(msg.data);
      } else if (msg.type === 'SPACE_RESULT') {
        if (stepRef.current !== 'SPACE_QUERY') return;
        const pending = spacePageRef.current;
        if (!pending || pending.id !== msg.id) return;
        spacePageRef.current = null;
        const html = String(msg.data ?? '');
        if (msg.error) pending.reject(new Error(String(msg.error)));
        else if (isSpaceSessionMissing(html)) pending.reject(new SpaceNpeError('공간관리시스템 로그인 세션을 확인하지 못했습니다.'));
        else pending.resolve(html);
      } else if (msg.type === 'ERROR') {
        console.warn('[AcademicScraper] Scraper execution error:', msg.message);
        finishScrapeError(new Error(msg.message || 'ERP 조회 중 오류 발생'));
      }
    } catch {
      // Ignored non-json message
    }
  }, [finishScrapeError, finishScrapeSuccess]);

  const onShouldStartLoadWithRequest = useCallback((request: ShouldStartLoadRequest) => {
    const target = request?.url || '';
    if (!target || target.startsWith('about:') || target.startsWith('data:')) {
      return true;
    }

    try {
      const parsed = new URL(target);
      if (ALLOWED_SCRAPER_HOSTS.has(parsed.hostname)) {
        return true;
      }
    } catch {
      return false;
    }

    console.warn('[AcademicScraper] Blocked navigation to unauthorized host:', redactUrl(target));
    return false;
  }, []);

  const runSpaceTask = useCallback(() => {
    const options = optionsRef.current;
    if (!options?.spaceTask) {
      finishScrapeError(new SpaceError('INVALID_REQUEST', '공간관리시스템 작업이 없습니다.'));
      return;
    }
    // 시간 초과나 다른 요청으로 대체되면 이 작업의 결과가 새 요청을 끝내지 않게 한다.
    const isCurrent = () => optionsRef.current === options;
    const fetchPage: SpaceFetchPage = (request) =>
      new Promise((resolve, reject) => {
        if (!isCurrent()) {
          reject(new Error('공간관리시스템 작업이 중단되었습니다.'));
          return;
        }
        const id = ++spacePageSeqRef.current;
        spacePageRef.current = { id, resolve, reject };
        webViewRef.current?.injectJavaScript(buildSpaceFetchScript(id, request));
      });
    options.spaceTask(fetchPage).then(
      (result) => {
        if (isCurrent()) finishScrapeSuccess(JSON.stringify(result));
      },
      (error: Error) => {
        if (isCurrent()) finishScrapeError(error);
      }
    );
  }, [finishScrapeError, finishScrapeSuccess]);

  const handleLoadEnd = useCallback((syntheticEvent?: any) => {
    if (stepRef.current === 'IDLE' || !credsRef.current) return;

    if (stepRef.current === 'FRESHMAN_LOGIN') {
      const currentUrl = syntheticEvent?.nativeEvent?.url || targetUrl || '';
      // 신입생 정보는 https ERP 로그인 문서에만 주입한다 (부분 문자열 매칭 금지).
      if (!isFreshmanAuthUrl(currentUrl)) return;
      if (loginScriptInjectedRef.current) return;

      const params = optionsRef.current?.target?.params;
      const parsedRequest = freshmanAuthRequestSchema.safeParse({
        examNo: params?.examNo,
        name: params?.name,
        birthDate: params?.birthDate,
      });
      if (!parsedRequest.success) {
        finishScrapeError(new Error('수험번호, 성명, 생년월일 형식이 올바르지 않습니다.'));
        return;
      }
      loginScriptInjectedRef.current = true;

      console.log('[AcademicScraper] Injecting freshman script');
      webViewRef.current?.injectJavaScript(buildFreshmanAuthScript(parsedRequest.data));
      return;
    }

    if (stepRef.current === 'SPACE_REDIRECT') {
      const currentUrl = syntheticEvent?.nativeEvent?.url || '';
      if (isSpaceDocument(currentUrl)) {
        stepRef.current = 'SPACE_QUERY';
        runSpaceTask();
      } else if (isPortalMainUrl(currentUrl)) {
        // 포털 메인이 다시 로드되면 앞서 넣은 스크립트가 사라진다. 스크립트는 문서당 한 번만 동작한다.
        webViewRef.current?.injectJavaScript(SPACE_SSO_SCRIPT);
      }
      return;
    }

    if (stepRef.current === 'LOGIN') {
      const currentUrl = syntheticEvent?.nativeEvent?.url || targetUrl || '';
      // 포털 로그인 페이지(portal.inu.ac.kr ... login.face)일 때만 계정 입력 스크립트 실행
      if (!isPortalLoginUrl(currentUrl)) {
        return;
      }

      if (loginScriptInjectedRef.current) return;
      loginScriptInjectedRef.current = true;
      const { studentId, password } = credsRef.current;
      console.log('[AcademicScraper] Injecting login script at:', redactUrl(currentUrl));

      const loginScript = `
        (function() {
          window.alert = function(msg) {
            window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ALERT', message: msg }));
          };

          var checkLogin = function() {
            var idInput = document.getElementById('id') || document.querySelector('input[name="userIdI"]');
            var pwInput = document.getElementById('pw') || document.querySelector('input[name="passwordI"]');

            if (idInput && pwInput) {
              idInput.value = ${JSON.stringify(studentId)};
              pwInput.value = ${JSON.stringify(password)};

              setTimeout(function() {
                if (typeof enviewLogin === 'function') {
                  enviewLogin();
                } else {
                  var form = document.getElementById('LoginForm');
                  if (form) form.submit();
                }
              }, 400);
            }
          };

          if (document.readyState === 'complete' || document.readyState === 'interactive') {
            checkLogin();
          } else {
            window.addEventListener('DOMContentLoaded', checkLogin);
          }
        })();
        true;
      `;
      webViewRef.current?.injectJavaScript(loginScript);
    }
  }, [targetUrl, finishScrapeError, runSpaceTask]);

  const handleNavigationStateChange = useCallback((navState: { url: string; loading: boolean }) => {
    const { url, loading } = navState;
    if (stepRef.current === 'IDLE') return;

    console.log('[AcademicScraper] Nav state change:', redactUrl(url), 'loading:', loading);

    // 1단계 -> 2단계: 포털 로그인 후 메인 또는 enpass 리다이렉트 완료 감지
    if (stepRef.current === 'LOGIN') {
      if (isPortalMainUrl(url)) {
        if (!loading) console.log('[AcademicScraper] Portal login succeeded. Continuing to target SSO...');
        if (!loading) webViewRef.current?.injectJavaScript(`window.ReactNativeWebView.postMessage(JSON.stringify({type:'PORTAL_READY', studentId: window.temp_user_id || ''})); true;`);
      }
    }

    // 2단계 -> 3단계: ERP 메인 도달 감지
    if (stepRef.current === 'ERP_REDIRECT') {
      // SSO can temporarily load portal.inu.ac.kr:7780 with the ERP URL in
      // its query string. A substring match mistakes that blocked redirect
      // page for an ERP document, where document.cookie is inaccessible.
      let isHttpsErpDocument = false;
      try {
        const currentUrl = new URL(url);
        isHttpsErpDocument = currentUrl.hostname === 'erp.inu.ac.kr'
          && (currentUrl.port === '8443' || currentUrl.pathname.includes('/com/SsoCtr/') || currentUrl.pathname.startsWith('/nx/'));
      } catch {
        // Keep waiting for a valid ERP navigation.
      }

      if (isHttpsErpDocument) {
        if (!loading) {
          console.log('[AcademicScraper] ERP session reached. Injecting ERP query script...');
          stepRef.current = 'ERP_QUERY';
          const studentId = credsRef.current?.studentId || '';

          const queryScript = `
            (async function() {
              try {
                var metadata = window.__erpMetadata || {};
                var wmonid = metadata.WMONID || '';
                try {
                  var m = document.cookie.match(/WMONID=([^;]+)/);
                  if (m) wmonid = m[1];
                } catch (cookieError) {
                  // Some transition documents deny cookie reads.
                }
                if (!wmonid && window.WMONID) wmonid = window.WMONID;
                if (!wmonid && window.wmonid) wmonid = window.wmonid;
                try { if (!wmonid) wmonid = sessionStorage.getItem('WMONID') || localStorage.getItem('WMONID') || ''; } catch (_) {}
                if (!wmonid) wmonid = 'wmon_mobile';

                var RS = String.fromCharCode(30);
                var US = String.fromCharCode(31);
                var NULL = String.fromCharCode(3);
                var base = 'SSV:utf-8' + RS + 'WMONID=' + wmonid + RS + '_ba_exist=' + (metadata._ba_exist || 'true') + RS + 'login_domain=' + (metadata.login_domain || 'inu.ac.kr') + RS + 'requestTimeStr=' + Date.now() + RS;
                ['_clck', '_clsk'].forEach(function(key) { if (metadata[key]) base += key + '=' + metadata[key] + RS; });

                var actionId = ${JSON.stringify(optionsRef.current?.actionId || 'PORTAL_GET_ACADEMIC_RECORD')};
                var upperActionId = String(actionId || '').toUpperCase();
                var target = ${JSON.stringify(optionsRef.current?.target || {})};
                var targetUrl = String((target && target.url) || '');

                if (
                  upperActionId.indexOf('PORTAL_GET_STUDENT_TIMETABLE') >= 0 ||
                  upperActionId.indexOf('PORTAL_GET_GRADE_REPORT') >= 0 ||
                  upperActionId.indexOf('PORTAL_GET_FULL_ACADEMIC_RECORD') >= 0 ||
                  upperActionId.indexOf('PORTAL_GET_CREDIT') >= 0 ||
                  upperActionId.indexOf('PORTAL_GET_GRADUATION') >= 0 ||
                  targetUrl.indexOf('findStdSukangAplyList') >= 0 ||
                  targetUrl.indexOf('findTlsnAplyDetaCtntList') >= 0 ||
                  targetUrl.indexOf('findCptnGbnClsfMrksOne') >= 0 ||
                  targetUrl.indexOf('findSustGrdtCtntList') >= 0 ||
                  targetUrl.indexOf('findTmClsfMrksList') >= 0
                ) {
                  // M002043 (개인학적조회) 메뉴 권한 확인
                  var menuId = 'M002043';
                  var pgmId = 'P001878';
                  try {
                    await fetch('/com/PermCtr/findMenuGrdOne.do?menuId=' + menuId + '&pgmId=' + pgmId, {
                      method: 'POST',
                      headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'REQFOUNDATAION': 'nexacro' },
                      body: base + 'menuId=' + menuId + RS
                    });
                  } catch(e) {}

                  // 현재 연도 및 학기 산출 (파라미터 우선)
                  var now = new Date();
                  var currentYy = String((target && target.data && target.data.yy) || (target && target.params && target.params.yy) || (target && target.yy) || now.getFullYear());
                  var currentMonth = now.getMonth() + 1;
                  var defaultTm = (currentMonth >= 2 && currentMonth <= 6) ? '10' : (currentMonth >= 8 && currentMonth <= 12) ? '20' : (currentMonth === 7) ? '30' : '40';
                  var currentTmGbn = String((target && target.data && target.data.tmGbn) || (target && target.params && target.params.tmGbn) || (target && target.tmGbn) || defaultTm);

                  // 0. 인증 세션 기반 파일 다운로드 (강의계획서 PDF 등)
                  if (target && target.downloadUrl) {
                    var dlRes = await fetch(target.downloadUrl, {
                      method: 'GET',
                      credentials: 'include'
                    });
                    if (!dlRes.ok) {
                      throw new Error('파일 다운로드 실패 (HTTP ' + dlRes.status + ')');
                    }
                    var dlBlob = await dlRes.blob();
                    var dataUrl = await new Promise(function(resolveBlob, rejectBlob) {
                      var reader = new FileReader();
                      reader.onloadend = function() { resolveBlob(String(reader.result || '')); };
                      reader.onerror = function() { rejectBlob(new Error('파일 인코딩에 실패했습니다.')); };
                      reader.readAsDataURL(dlBlob);
                    });
                    var commaPos = dataUrl.indexOf(',');
                    var base64Payload = commaPos >= 0 ? dataUrl.slice(commaPos + 1) : dataUrl;
                    window.ReactNativeWebView.postMessage(JSON.stringify({
                      type: 'ACADEMIC_RESULT',
                      data: JSON.stringify({
                        actionId: actionId,
                        status: dlRes.status,
                        base64: base64Payload
                      })
                    }));
                    return;
                  }

                  // 1. 범용 다중 요청(batchRequests)이 웹에서 전달된 경우: 앱은 순수 브라우저 익스큐터 역할만 수행
                  if (target && Array.isArray(target.batchRequests) && target.batchRequests.length > 0) {
                    var menuId = (target && target.params && target.params.menuId) || 'M002043';
                    var pgmId = (target && target.params && target.params.pgmId) || 'P001878';
                    try {
                      await fetch('/com/PermCtr/findMenuGrdOne.do?menuId=' + menuId + '&pgmId=' + pgmId, {
                        method: 'POST',
                        headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'REQFOUNDATAION': 'nexacro' },
                        body: base + 'menuId=' + menuId + RS
                      });
                    } catch(e) {}

                    var resultMap = {};
                    var fetchPromises = target.batchRequests.map(function(item) {
                      var reqBody = base + (item.body || '');
                      var reqUrl = item.url;
                      if (reqUrl.indexOf('?') < 0 && (item.menuId || menuId)) {
                        reqUrl += '?menuId=' + (item.menuId || menuId) + '&pgmId=' + (item.pgmId || pgmId);
                      }
                      return fetch(reqUrl, {
                        method: item.method || 'POST',
                        headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'REQFOUNDATAION': 'nexacro' },
                        body: reqBody
                      }).then(function(r) { return r.text(); })
                        .then(function(text) { resultMap[item.key] = text; })
                        .catch(function() { resultMap[item.key] = ''; });
                    });

                    await Promise.all(fetchPromises);

                    window.ReactNativeWebView.postMessage(JSON.stringify({
                      type: 'ACADEMIC_RESULT',
                      data: JSON.stringify(Object.assign({
                        actionId: actionId,
                        yy: currentYy,
                        tmGbn: currentTmGbn,
                        ssv: resultMap.timetableSsv || resultMap.ssv || '',
                      }, resultMap))
                    }));
                  } else {
                    // Fallback: 기본 사전 정의된 개인학적조회 일괄 조회
                    var sid = ${JSON.stringify(studentId)};
                    var bodyCond = 'Dataset:DS_COND' + RS +
                      '_RowType_' + US + 'stuno' + US + 'korNm' + US + 'gbn' + US + 'colgGrscCd' + US + 'colgCd' + US + 'earnMintStom' + RS +
                      'N' + US + sid + US + NULL + US + NULL + US + NULL + US + NULL + US + '1' + RS;

                    var bodyCond02 = 'Dataset:DS_COND02' + RS +
                      '_RowType_' + US + 'stuno' + US + 'yy' + US + 'tmGbn' + RS +
                      'N' + US + sid + US + currentYy + US + currentTmGbn + RS;

                    var bodyCond02All = 'Dataset:DS_COND02' + RS +
                      '_RowType_' + US + 'stuno' + US + 'yy' + US + 'tmGbn' + RS +
                      'N' + US + sid + US + '' + US + '' + RS;

                    var postOpts = function(body) {
                      return {
                        method: 'POST',
                        headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'REQFOUNDATAION': 'nexacro' },
                        body: base + body
                      };
                    };

                    var [rTimetable, rTmMrks, rScMrks, rCptn, rTmCnt, rScal, rGrdt] = await Promise.all([
                      fetch('/uni/sreg/TsimCtr/findTlsnAplyDetaCtntList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond02)).catch(function() { return null; }),
                      fetch('/uni/sreg/TsimCtr/findTmClsfMrksList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; }),
                      fetch('/uni/sreg/TsimCtr/findScClsfMrksList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond02All)).catch(function() { return null; }),
                      fetch('/uni/sreg/TsimCtr/findCptnGbnClsfMrksOne.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; }),
                      fetch('/uni/sreg/TsimCtr/findTmCntOne.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; }),
                      fetch('/uni/sreg/TsimCtr/findScalCtntList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; }),
                      fetch('/uni/sreg/TsimCtr/findSustGrdtCtntList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; })
                    ]);

                    var textTimetable = rTimetable ? await rTimetable.text() : '';
                    var textTmMrks = rTmMrks ? await rTmMrks.text() : '';
                    var textScMrks = rScMrks ? await rScMrks.text() : '';
                    var textCptn = rCptn ? await rCptn.text() : '';
                    var textTmCnt = rTmCnt ? await rTmCnt.text() : '';
                    var textScal = rScal ? await rScal.text() : '';
                    var textGrdt = rGrdt ? await rGrdt.text() : '';

                    window.ReactNativeWebView.postMessage(JSON.stringify({
                      type: 'ACADEMIC_RESULT',
                      data: JSON.stringify({
                        actionId: actionId,
                        ssv: textTimetable,
                        timetableSsv: textTimetable,
                        semesterGradesSsv: textTmMrks,
                        courseGradesSsv: textScMrks,
                        creditSummarySsv: textCptn,
                        semesterCountSsv: textTmCnt,
                        scholarshipSsv: textScal,
                        graduationSsv: textGrdt,
                        yy: currentYy,
                        tmGbn: currentTmGbn
                      })
                    }));
                  }
                } else {
                  // 기본 학적 정보 조회 (PORTAL_GET_ACADEMIC_RECORD)
                  try {
                    await fetch('/com/PermCtr/findMenuGrdOne.do?menuId=M002043&pgmId=P001878', {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'text/plain; charset=UTF-8',
                        'REQFOUNDATAION': 'nexacro',
                      },
                      body: 'SSV:utf-8' + RS + 'WMONID=' + wmonid + RS + '_ba_exist=true' + RS + 'login_domain=inu.ac.kr' + RS + 'menuId=M002043' + RS
                    });
                  } catch(e) {}

                  // 학적 기본 정보 조회
                  var body = 'SSV:utf-8' + RS +
                    'WMONID=' + wmonid + RS +
                    '_ba_exist=true' + RS +
                    'login_domain=inu.ac.kr' + RS +
                    'Dataset:DS_COND' + RS +
                    '_RowType_' + US + 'stuno' + US + 'korNm' + US + 'gbn' + US + 'colgGrscCd' + US + 'colgCd' + US + 'earnMintStom' + RS +
                    'U' + US + ${JSON.stringify(studentId)} + US + NULL + US + NULL + US + NULL + US + NULL + US + '1' + RS +
                    'O' + US + NULL + US + NULL + US + NULL + US + NULL + US + NULL + US + '1' + RS;

                  var res = await fetch('/uni/sreg/TsimCtr/findBaseSchregInfoOne.do?menuId=M002043&pgmId=P001878', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'text/plain; charset=UTF-8',
                      'REQFOUNDATAION': 'nexacro',
                    },
                    body: body
                  });

                  var text = await res.text();
                  if (!res.ok) throw new Error('ERP 학적 조회 HTTP 오류');
                  // Strip oversized base64 photo fields (phtFile1/phtFile2) so Android Binder injectJavaScript does not fail on huge payloads
                  try {
                    if (text && (text.indexOf('phtFile') >= 0 || text.length > 50000)) {
                      var ssvRecords = text.split(RS);
                      var ssvCols = null;
                      var ssvHasRowType = false;
                      var ssvInDataset = false;
                      text = ssvRecords.map(function(rec) {
                        if (!rec) return rec;
                        if (rec.indexOf('Dataset:') === 0) {
                          ssvInDataset = true;
                          ssvCols = null;
                          ssvHasRowType = false;
                          return rec;
                        }
                        if (!ssvInDataset || rec.indexOf('ErrorCode') === 0 || rec.indexOf('ErrorMsg') === 0 || rec.indexOf('_Const_') === 0 || rec.indexOf('ConstColumnInfo') === 0) {
                          return rec;
                        }
                        var tokens = rec.split(US);
                        if (ssvCols === null) {
                          var parsedCols = tokens.filter(Boolean).map(function(p) { return p.split(':')[0]; });
                          if (parsedCols.length > 0) {
                            ssvHasRowType = parsedCols[0] === '_RowType_';
                            ssvCols = ssvHasRowType ? parsedCols.slice(1) : parsedCols;
                          }
                          return rec;
                        }
                        var startIdx = (ssvHasRowType || tokens.length === ssvCols.length + 1) ? 1 : 0;
                        var modified = false;
                        var nextTokens = tokens.map(function(val, idx) {
                          var colIdx = idx - startIdx;
                          var colName = (colIdx >= 0 && colIdx < ssvCols.length) ? ssvCols[colIdx] : '';
                          if ((colName === 'phtFile1' || colName === 'phtFile2' || colName === 'photo' || colName === 'phtImg') && val.length > 0) {
                            modified = true;
                            return '';
                          }
                          if (val.length > 1500 && /^[A-Za-z0-9+/=]+$/.test(val)) {
                            modified = true;
                            return '';
                          }
                          return val;
                        });
                        return modified ? nextTokens.join(US) : rec;
                      }).join(RS);
                    }
                  } catch (_) {}
                  var base = 'SSV:utf-8' + RS + 'WMONID=' + wmonid + RS + '_ba_exist=' + (metadata._ba_exist || 'true') + RS + 'login_domain=' + (metadata.login_domain || 'inu.ac.kr') + RS + 'requestTimeStr=' + Date.now() + RS;
                  ['_clck', '_clsk'].forEach(function(key) { if (metadata[key]) base += key + '=' + metadata[key] + RS; });
                  async function codeRequest(path, body) {
                    var response = await fetch(path + '?menuId=M002043&pgmId=P001878', {
                      method: 'POST', credentials: 'include',
                      headers: {'Content-Type': 'text/plain; charset=UTF-8', 'REQFOUNDATAION': 'nexacro'}, body: body
                    });
                    if (!response.ok) throw new Error('ERP 코드 조회 실패');
                    return response.text();
                  }
                  var commonCodes = '', departments = {};
                  try {
                    commonCodes = await codeRequest('/com/CodeCtr/findCodeComboList.do', base +
                      'rpstCd=A0013|CA001|UB026|UB006|UB007|UB008|UB001|UB002|UB003|UB004|UB010' + RS +
                      'useYn=1|1|1|1|1|1|1|1|1|1|1' + RS + 'textMode=N|N|N|N|N|N|N|N|N|N|N' + RS +
                      'dataSet=DS_GEN_GBN|DS_NAT_GBN|DS_HY_SEQ_GBN|DS_CORS_GBN|DS_SCHREG_ST_GBN|DS_SCHREG_MOD_GBN|DS_ENTR_GBN|DS_ENTR_CLSF_GBN|DS_CAPA_IO_GBN|DS_SKIL_STD_GBN|DS_MIL_FINISH_GBN' + RS);
                  } catch (_) {}
                  try {
                    var xml = new DOMParser().parseFromString(await codeRequest('/uni/sreg/BaimCtr/findDeptCdList1.do', base), 'text/xml');
                    Array.from(xml.getElementsByTagName('Row')).forEach(function(row) {
                      var code = row.querySelector('Col[id="deptCd"]');
                      var name = row.querySelector('Col[id="deptNm"]');
                      if (code && name) departments[code.textContent.trim()] = name.textContent.trim();
                    });
                  } catch (_) {}
                  window.ReactNativeWebView.postMessage(JSON.stringify({
                    type: 'ACADEMIC_RESULT',
                    data: JSON.stringify({ actionId: actionId, ssv: text, commonCodes: commonCodes, departments: departments })
                  }));
                }
              } catch(err) {
                window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ERROR', message: err.message }));
              }
            })();
            true;
          `;

          setTimeout(() => {
            webViewRef.current?.injectJavaScript(queryScript);
          }, 1500);
        }
      }
    }
  }, []);

  return (
    <View style={styles.hiddenContainer} pointerEvents="none">
      <WebView
        ref={webViewRef}
        injectedJavaScriptBeforeContentLoaded={SESSION_CAPTURE}
        key={runId}
        source={targetUrl ? { uri: targetUrl } : IDLE_SOURCE}
        style={styles.hiddenWebView}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        sharedCookiesEnabled={true}
        thirdPartyCookiesEnabled={true}
        cacheEnabled={true}
        onMessage={handleMessage}
        onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
        onLoadEnd={handleLoadEnd}
        onNavigationStateChange={handleNavigationStateChange}
        userAgent="Mozilla/5.0 (Linux; Android 10; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
      />
    </View>
  );
};

const styles = StyleSheet.create({
  hiddenContainer: {
    // Android may defer layout/loading for a zero-sized WebView. Keep it
    // invisible and offscreen, but give the SSO WebView a real render surface.
    width: MIN_SCRAPER_VIEW_SIZE,
    height: MIN_SCRAPER_VIEW_SIZE,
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

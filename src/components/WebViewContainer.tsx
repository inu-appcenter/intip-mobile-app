/**
 * A single INTIP WebView container — the unit of the native multi-WebView stack.
 * The root portal (`mode="root"`) hosts the main-tab SPA and is the
 * always-mounted launch screen; every sub-page is a pushed instance
 * (`mode="sub"`) on its own expo-router native-stack screen, so it gets the
 * slide-in animation and swipe-back **natively** from react-native-screens.
 *
 * This replaces the Tier 3 custom `WebViewHost` (persistent layer + Reanimated
 * slide + warm pool). That design existed to reuse warmed WebView instances,
 * but its real-world hit rate was near-zero and driving a live Android WebView
 * with a JS transform flickered (half-white flash on push/pop). Native-stack
 * transitions are OS-composited, so that flicker is gone; the trade-off is no
 * warm reuse (every sub-page cold-loads), which the measurements showed costs
 * little.
 *
 * Both modes share the full JS <-> Native bridge. The root additionally owns the
 * push-notification lifecycle, the native-stack navigator registration (for the
 * dev controller / `restoreSession`), and the launch cache-purge overlay.
 */
import {
  useFocusEffect,
  useNavigationContainerRef,
  useRouter,
} from "expo-router";
import { useShareIntentContext } from "expo-share-intent";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  AppState,
  BackHandler,
  Linking,
  Platform,
  StyleSheet,
  ToastAndroid,
  useColorScheme,
  View,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useKeyboardState } from "react-native-keyboard-controller";
import {
  SafeAreaView,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import WebView, {
  type WebViewMessageEvent,
  type WebViewNavigation,
} from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";

// Shared bridge is vendored as a git submodule under packages/intip-bridge and
// compiled from source (no npm package / registry). See AGENTS.md.
import { nativeAlert } from "../../modules/intip-native-dialog";
import {
  canMuteWebViewHaptics,
  muteWebViewHaptics,
  unmuteWebViewHaptics,
  useSystemGestureBand,
} from "../../modules/intip-system-gestures";
import { createNativeChannel } from "../../packages/intip-bridge/src/adapters/native";
import { PROTOCOL_VERSION, type TokenInfoPayload } from "../../packages/intip-bridge/src/messages";
import { clearCacheAndReload } from "../native/cache";
import { saveDownload } from "../native/downloads";
import {
  deferLaunchApply,
  getOtaSnapshot,
  markLaunchRevealed,
  useOtaSnapshot,
} from "../native/otaUpdate";
import { isItsmeLink } from "../itsme/itsmeLink";
import { openItsmeLink } from "../itsme/openItsme";
import { ensureLocationPermission } from "../native/permissions";
import { handleAgentBridgeMessage, toWebViewerState } from "../agent/agentBridgeHandler";
import { agentBrowserDriver } from "../agent/AgentBrowserWebView";
import { handleTimetableBridgeMessage } from "../timetable/timetableBridgeHandler";
import { clearTokenInfo, readTokenInfo, saveTokenInfo } from "../native/secureTokenStore";
import { readGrantedPosition } from "../native/location";
import { shareContent } from "../native/share";
import { flushPendingFcmToken } from "../push/fcmTokenSync";
import { syncLiveActivityStartToken } from "../timetable/liveActivityPushToStart";
import {
  getFcmTokenWithRetry,
  getInitialNavIntent,
  setupForegroundNotifications,
  subscribeNotificationOpen,
  type NavIntent,
} from "../push/messaging";
import { resolveGradeShareIntent } from "../share/gradeShareIntent";
import { backgroundColorFor, INDICATOR_COLOR } from "../theme";
import { resolveBackAction } from "../webview/backPolicy";
import { parseTokenProbe, resolveWebToken, TOKEN_PROBE_SCRIPT } from "../webview/tokenProbe";
import { refreshScheduleWidgets } from "../widgets/refresh";
import {
  APP_UA_SUFFIX,
  isMainTabPath,
  NATIVE_FEATURES,
  PORTAL_HOST,
  ROOT_URL,
  STRINGS,
} from "../webview/constants";
import {
  buildBridgeShimScript,
  buildEdgeGuardBandScript,
  buildEdgeGuardDiagnosticsScript,
  buildEdgeLongPressGuardScript,
  buildSafeAreaInsetsScript,
  INJECTED_SCRIPT,
  isGeoPermissionRequest,
} from "../webview/injectedScript";
import { openSubPageDepth } from "../webview/subPageStack";
import {
  relayWebConsoleMessage,
  WEB_CONSOLE_SCRIPT,
} from "../webview/webConsole";
import {
  nextWebViewSeq,
  useWebViewRegistry,
  type WebViewHandle,
} from "../webview/WebViewContext";
import SplashArt from "./SplashArt";

/** Extensions we treat as downloads on Android (iOS uses onFileDownload). */
const DOWNLOAD_EXTENSIONS = [
  ".pdf",
  ".hwp",
  ".hwpx",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".zip",
  ".csv",
  ".txt",
  ".png",
  ".jpg",
  ".jpeg",
];

/** Hard cap on how long the root launch overlay waits for web readiness (bridgeReady) before safety dismissal. */
const LAUNCH_OVERLAY_TIMEOUT_MS = 6000;

/** Hard cap on how long a sub-page holds its reveal overlay waiting for load. */
const REVEAL_OVERLAY_TIMEOUT_MS = 4000;

/** Cross-fade used to reveal the WebView once its content is ready. */
const OVERLAY_FADE_MS = 250;

/**
 * Travel (dp) that commits a touch to being a swipe rather than a tap. Kept
 * well under gesture-handler's default pan slop (10dp) so a *slow* back swipe
 * still hands the touch to the guard early, before the WebView's long-press
 * timer can fire (issue #25).
 */
const EDGE_GUARD_SLOP_DP = 4;

/**
 * How long a back press waits for the page's `backResult` before the shell
 * decides on its own. The web answers from a message handler, so a healthy
 * page replies in tens of milliseconds; this budget only covers a page that is
 * mid-load or whose JS thread is blocked. Long enough not to pre-empt a busy
 * page, short enough that a dead one still feels like a button press.
 */
const BACK_DELEGATION_TIMEOUT_MS = 350;

/**
 * Camera/location permission priming happens at most once per app session —
 * module-scoped, not per `WebViewContainer` instance. `INJECTED_SCRIPT` posts
 * `loginSuccess` unconditionally on every page load whenever a token is
 * already in localStorage (not just on a fresh login), so every freshly
 * pushed sub-page's own `loginSuccess` handler would otherwise re-prime on
 * its first load — surfacing as a permission dialog popping up out of
 * nowhere when entering e.g. the timetable edit page.
 * Location permission priming happens at most once per app session —
 * module-scoped, not per `WebViewContainer` instance — and is triggered
 * lazily by `GEO_REQUEST_MARKER` (the first time *any* mounted page actually
 * calls `navigator.geolocation`), not by `loginSuccess`. `INJECTED_SCRIPT`
 * posts `loginSuccess` unconditionally on every page load whenever a token is
 * already in localStorage (not just on a fresh login), so tying priming to it
 * used to re-prime on every freshly pushed sub-page's first load — surfacing
 * as a permission dialog popping up out of nowhere on pages that never touch
 * location (e.g. the timetable edit page). Camera needs no priming at all:
 * both WebView engines request it from the OS on demand (see permissions.ts).
 */
let locationPermissionPrimed = false;

/** Bridge shim is platform-specific (see injectedScript.ts). */
const BRIDGE_SHIM_SCRIPT = buildBridgeShimScript(
  Platform.OS === "ios" ? "ios" : "android",
);

/** Dev builds and dev variant also relay the web's console.* to the Metro log (webConsole.ts). */
const isDevHost = __DEV__ || ROOT_URL.includes("pages.dev");
const BEFORE_CONTENT_SCRIPT = isDevHost
  ? BRIDGE_SHIM_SCRIPT + WEB_CONSOLE_SCRIPT
  : BRIDGE_SHIM_SCRIPT;

function looksLikeDownload(url: string): boolean {
  const path = url.split("?")[0].toLowerCase();
  return DOWNLOAD_EXTENSIONS.some((ext) => path.endsWith(ext));
}

function serializeForInjectedJs(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

type Props = {
  /** Absolute URL this container loads. */
  url: string;
  /** Root portal hosts the main tabs; sub-pages are pushed on top. */
  mode: "root" | "sub";
};

export default function WebViewContainer({ url, mode }: Props) {
  const webViewRef = useRef<WebView>(null);
  // PlatformChannel over the single react-native-webview channel. `onMessage`
  // is wired to the WebView prop; Web->Native handlers are registered below.
  //
  // The cast below papers over a duplicate-install quirk, not a real type
  // mismatch: the bridge submodule (packages/intip-bridge) has its own
  // node_modules/react-native-webview (13.17.0) separate from the app's root
  // one (13.16.1), so TS resolves two structurally-different `WebView`
  // classes (their default generic differs: `{}` vs `undefined`) for what is
  // the exact same runtime ref at build/run time.
  const nativeChannelRef = webViewRef as unknown as Parameters<
    typeof createNativeChannel
  >[0];
  const bridge = useMemo(
    // eslint-disable-next-line react-hooks/refs
    () => createNativeChannel(nativeChannelRef),
    [nativeChannelRef],
  );

  // Prime location (campus map) permission lazily — the first time any
  // mounted page actually calls `navigator.geolocation` (see
  // `GEO_REQUEST_MARKER`), not eagerly on login. At most once per app
  // session (see `locationPermissionPrimed` above). Camera needs no
  // equivalent: both WebView engines request it from the OS on demand.
  // Reconcile the native token with the web's, then refresh the schedule
  // widgets if anything changed — they are the ones that need a session. See
  // `webview/tokenProbe.ts` for why this exists at all (a web session restored
  // from localStorage never sends `syncTokenInfo`) and for the keep/adopt/clear
  // rules.
  const adoptWebToken = useCallback(async (webToken: TokenInfoPayload | null) => {
    const action = resolveWebToken(webToken, await readTokenInfo());
    if (action === "keep") return;
    if (action === "adopt" && webToken) {
      await saveTokenInfo(webToken);
    } else {
      await clearTokenInfo();
    }
    void refreshScheduleWidgets();
  }, []);

  const primeLocationPermission = useCallback(() => {
    if (locationPermissionPrimed) return;
    locationPermissionPrimed = true;
    void ensureLocationPermission();
  }, []);

  // Dev builds also peel relayed web console messages off before the bridge
  // channel parses the stream (they're not part of the intip-bridge
  // contract); the geo-priming ping is intercepted the same way in every
  // build.
  const onWebViewMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const raw = event.nativeEvent.data;
      if (__DEV__) {
        let tag = url;
        try {
          tag = new URL(url).pathname;
        } catch {}
        if (relayWebConsoleMessage(raw, tag)) return;
      }
      if (isGeoPermissionRequest(raw)) {
        primeLocationPermission();
        return;
      }
      const probe = parseTokenProbe(raw);
      if (probe) {
        void adoptWebToken(probe.token);
        return;
      }

      // React Native pools this event object: `nativeEvent` is nulled out as
      // soon as the handler returns, and both bridge handlers below are async,
      // so anything past their first `await` sees `event.nativeEvent === null`.
      // Passing the pooled `event` into `bridge.onMessage` from inside a
      // `.then()` threw `TypeError: Cannot read property 'data' of null` (the
      // adapter reads `event.nativeEvent.data`) — an unhandled rejection that
      // silently dropped every ordinary bridge message on app start. The
      // payload is already captured in `raw`, so hand the channel a snapshot.
      const relayedEvent = { nativeEvent: { data: raw } } as WebViewMessageEvent;

      // AI Agent: Portal account & Academic info messages
      handleAgentBridgeMessage(raw, (response) => {
        const script = `
          window.dispatchEvent(new CustomEvent('intipAgentResult', {
            detail: ${serializeForInjectedJs(response)}
          }));
          true;
        `;
        webViewRef.current?.injectJavaScript(script);
      }).then((handledAgent) => {
        if (handledAgent) return;

        // Timetable: NowBar & Ongoing Activity messages
        handleTimetableBridgeMessage(raw, (response) => {
          const script = `
            window.dispatchEvent(new CustomEvent('intipTimetableResult', {
              detail: ${serializeForInjectedJs(response)}
            }));
            true;
          `;
          webViewRef.current?.injectJavaScript(script);
        }).then((handledTimetable) => {
          if (!handledTimetable) {
            bridge.onMessage(relayedEvent);
          }
        });
      });
    },
    [bridge, url, primeLocationPermission, adoptWebToken],
  );
  const router = useRouter();
  // Read-only access to the live navigation state (push-tap dedupe below).
  // Stable across renders — expo-router hands out the store's single ref.
  const navigationRef = useNavigationContainerRef();
  const scheme = useColorScheme();
  const backgroundColor = backgroundColorFor(scheme);
  const isRoot = mode === "root";
  // Root reserves no inset natively (the web owns all four via
  // env(safe-area-inset-*) + the injected --native-safe-area-inset-* below).
  // Sub-pages still let native reserve left/right (notch/landscape), but never
  // the top — every pushed page now pads its own header itself, the same way
  // the migrated pages used to (see the insets injection below).
  const insets = useSafeAreaInsets();
  // Combined with the static bridge-shim script so the very first paint
  // already has the native insets available as CSS vars — before content
  // loads, ahead of the page's own layout. Re-injected live below whenever
  // insets change (rotation, foldable), since this only re-runs on a fresh
  // navigation, not a live prop change. `insets` is reference-stable across
  // no-op re-renders (react-native-safe-area-context only swaps the object
  // when a value actually changes), so depending on it directly is safe.
  const beforeContentScript = useMemo(
    () => BEFORE_CONTENT_SCRIPT + buildSafeAreaInsetsScript(insets),
    [insets],
  );

  // 문서 끝 스크립트와 시스템 백 제스처 영역 가드를 구성한다.
  const gestureBand = useSystemGestureBand();

  // 가드는 안드로이드 전용이다. WKWebView는 롱프레스 햅틱 문제가 없고,
  // 가장자리 touchstart를 preventDefault하면 인터랙티브 백 스와이프가 씹힌다.
  const edgeGuardEnabled = Platform.OS === "android";

  // 페이지를 새로 불러올 때마다 다시 실행되므로 현재 폭을 담아야 한다. 이미
  // 떠 있는 페이지에는 아래 effect가 변경된 폭을 주입한다.
  const documentEndScript = useMemo(
    () =>
      INJECTED_SCRIPT +
      (edgeGuardEnabled
        ? buildEdgeLongPressGuardScript(
            gestureBand.left,
            gestureBand.right,
            !canMuteWebViewHaptics,
          ) +
          (__DEV__ ? buildEdgeGuardDiagnosticsScript() : "")
        : ""),
    [edgeGuardEnabled, gestureBand.left, gestureBand.right],
  );

  // Connect this container to the WebView orchestrator (shared dev controller).
  const registry = useWebViewRegistry();
  const [id] = useState(() => `${mode}-${nextWebViewSeq()}`);

  const [currentPath, setCurrentPath] = useState<string>("/");
  const canGoBackRef = useRef(false);
  const lastBackPressRef = useRef(0);
  const pendingNavRef = useRef<string | null>(null);
  // `onLoadEnd` does not guarantee the web app has registered its NativeToWeb
  // handlers. Wait for its explicit `bridgeReady` acknowledgement instead.
  const webBridgeReadyRef = useRef(false);
  const pendingNotificationOpenedRef = useRef<{
    fcmMessageId: number;
    path?: string;
    notificationType?: string;
    campaignId?: string;
    sentAt?: string;
  } | null>(null);
  // Dev controller "load full URL": the URL a developer asked to load in place.
  // Lets `onShouldStartLoadWithRequest` allow that one navigation even off-portal
  // (which the security guard would otherwise divert to the system browser).
  const devLoadUrlRef = useRef<string | null>(null);

  // Reveal overlay: a flat themed screen held over the WebView until its
  // content is ready, then cross-faded out. Without it a pushed sub-page slides
  // in as a bare background-coloured card and the page *pops* in whenever the
  // cold load happens to finish — the visible "black (dark) / white (light)
  // flash" during the native-stack transition. Root reuses the same overlay to
  // additionally mask the launch service-worker/cache purge.
  //  - root: lifted by `onLaunchWebCleanupFinished` (or CLEANUP_OVERLAY_TIMEOUT_MS)
  //  - sub:  lifted by `onLoadEnd` (or REVEAL_OVERLAY_TIMEOUT_MS)
  const [overlayVisible, setOverlayVisible] = useState(true);
  const [overlayOpacity] = useState(() => new Animated.Value(1));
  const overlayDismissedRef = useRef(false);
  const dismissRequestedRef = useRef(false);
  const { holdingSplash } = useOtaSnapshot();

  // --- Native -> Web helpers -------------------------------------------------
  const postFcmToken = useCallback(async () => {
    const token = await getFcmTokenWithRetry();
    if (token) {
      bridge.channel.send("receiveFcmToken", token);
      registry.mergeSession({ fcmToken: token });
    }
    flushPendingFcmToken();
    // Same survival points (login success etc.) — the push-to-start token
    // needs a session to register, just like the FCM token.
    void syncLiveActivityStartToken();
  }, [bridge, registry]);

  const navigateSpa = useCallback(
    (path: string) => {
      bridge.channel.send("navigate", path);
      // 브릿지 채널 수신 타이밍 문제나 렌더 지연을 방지하기 위해 웹뷰에 직접 pushState 및 popstate를 함께 발송
      const script = `
        (function() {
          try {
            if (window.location.pathname !== ${JSON.stringify(path)}) {
              window.history.pushState({}, '', ${JSON.stringify(path)});
              window.dispatchEvent(new PopStateEvent('popstate'));
            }
          } catch (e) {}
        })();
        true;
      `;
      webViewRef.current?.injectJavaScript(script);
    },
    [bridge],
  );

  const flushPendingNotificationOpened = useCallback(() => {
    if (!webBridgeReadyRef.current || !pendingNotificationOpenedRef.current)
      return;
    bridge.channel.send(
      "notificationOpened",
      pendingNotificationOpenedRef.current,
    );
    pendingNotificationOpenedRef.current = null;
  }, [bridge]);

  const notifyNotificationOpened = useCallback(
    (intent: NavIntent) => {
      if (intent.fcmMessageId === undefined) return;
      pendingNotificationOpenedRef.current = {
        fcmMessageId: intent.fcmMessageId,
        path: intent.kind === "external" ? intent.url : intent.path,
        notificationType: intent.notificationType,
        campaignId: intent.campaignId,
        sentAt: intent.sentAt,
      };
      flushPendingNotificationOpened();
    },
    [flushPendingNotificationOpened],
  );

  const fadeOut = useCallback(() => {
    if (overlayDismissedRef.current) return;
    overlayDismissedRef.current = true;
    Animated.timing(overlayOpacity, {
      toValue: 0,
      duration: OVERLAY_FADE_MS,
      useNativeDriver: true,
    }).start(() => {
      setOverlayVisible(false);
      if (isRoot) markLaunchRevealed();
    });
  }, [isRoot, overlayOpacity]);

  // Idempotent: the load signal and the safety timeout race, and whichever
  // lands first owns the fade.
  const dismissOverlay = useCallback(() => {
    dismissRequestedRef.current = true;
    if (isRoot && getOtaSnapshot().holdingSplash) return;
    fadeOut();
  }, [fadeOut, isRoot]);

  // A dismissal that arrived while the OTA hold was on runs once it lifts.
  useEffect(() => {
    if (isRoot && !holdingSplash && dismissRequestedRef.current) fadeOut();
  }, [fadeOut, holdingSplash, isRoot]);

  // Collapse the native sub-stack back to root, then drive root's SPA to a
  // main-tab path. Root is always mounted (the index screen), so `driveRoot`
  // works whether or not any sub-pages are currently on top of it.
  const goHome = useCallback(
    (path: string) => {
      if (router.canGoBack()) {
        try {
          router.dismissAll();
        } catch {
          while (router.canGoBack()) router.back();
        }
      }
      registry.driveRoot(path);
    },
    [registry, router],
  );

  // 1. push 인텐트를 임시 저장할 Ref 추가
  const pendingPushRef = useRef<NavIntent | null>(null);

  // Nav-intent routing (root only): push-notification tap / cold-start, and
  // (below) an incoming OS Share Sheet grade-import. Both resolve to the same
  // `NavIntent` union, so they share this one dispatcher.
  const handleNavIntent = useCallback(
    (intent: NavIntent) => {
      // Launched by a notification tap or a share: an OTA restart now would
      // drop this one-shot intent. No-op once the splash is gone.
      deferLaunchApply();
      notifyNotificationOpened(intent);
      if (intent.kind === "external") {
        WebBrowser.openBrowserAsync(intent.url).catch(() => {});
      } else if (intent.kind === "push") {
        const isReady =
          navigationRef.isReady() && !!navigationRef.getCurrentRoute();
        if (!isReady) {
          pendingPushRef.current = intent; // 네비게이션이 준비될 때까지 대기
          return;
        }
        // Land ON TOP of whatever is open (don't collapse the user's stack) —
        // but never stack a second copy of a page that is already open. Chat
        // notifications for one room arrive as separate notifications with
        // separate ids, so `pendingIntent`'s id dedupe doesn't cover this:
        // without the stack lookup, tapping n of them opened n identical chat
        // screens the user then had to back out of one by one.
        const depth = navigationRef.isReady()
          ? openSubPageDepth(navigationRef.getRootState(), intent.url)
          : null;
        if (depth === null) {
          router.push({
            pathname: "/webview",
            params: { url: intent.url, path: intent.path },
          });
        } else if (depth > 0) {
          // Already open underneath: come back to it instead of duplicating it.
          router.dismiss(depth);
        }
        // depth === 0: it is the top-most screen already — nothing to do.
      } else {
        // spa: a main-tab destination — collapse to root and drive it there.
        // Also queue for the cold-start case where root's SPA hasn't loaded
        // yet; the queued path is flushed in onLoadEnd.
        goHome(intent.path);
        pendingNavRef.current = intent.path;
      }
    },
    [goHome, navigationRef, notifyNotificationOpened, router],
  );

  // OS Share Sheet grade-import (Android only for now — app.json's
  // `disableIOS` skips building the iOS share extension, so `hasShareIntent`
  // never turns true there). The hook itself resolves both a cold-start
  // launch (app opened via the share) and a live share while already
  // running, so — unlike push notifications — there's no separate
  // `getInitial…` to poll here.
  const { hasShareIntent, shareIntent, resetShareIntent } =
    useShareIntentContext();
  useEffect(() => {
    if (!isRoot || !hasShareIntent) return;
    const intent = resolveGradeShareIntent(shareIntent);
    // Consume it either way — a share with nothing usable (e.g. blank text)
    // shouldn't be re-offered on the next render.
    resetShareIntent();
    if (intent) handleNavIntent(intent);
  }, [handleNavIntent, hasShareIntent, isRoot, resetShareIntent, shareIntent]);

  // --- 에이전트 작업 화면 상태를 웹(에이전트 화면)에 알린다 -------------------
  // 누가 조작 중인지·어느 페이지인지만 보내고, 화면 자체는 보내지 않는다.
  useEffect(
    () =>
      agentBrowserDriver.subscribeViewer((state) => {
        if (!state.taskId) return;
        const script = `
          window.dispatchEvent(new CustomEvent('intipAgentResult', {
            detail: ${serializeForInjectedJs({ type: "agentBrowserState", data: toWebViewerState(state) })}
          }));
          true;
        `;
        webViewRef.current?.injectJavaScript(script);
      }),
    [],
  );

  // --- Lifecycle: cache + notifications (root only) --------------------------
  useEffect(() => {
    if (!isRoot) return;
    // We preserve the HTTP disk cache on launch so the WebView reuses cached Vite
    // chunks instead of cold-downloading bundles every time. On-demand cache
    // clear is still available via `clearCacheAndReload`.

    const unsubForeground = setupForegroundNotifications();
    const unsubOpen = subscribeNotificationOpen(handleNavIntent);
    // Cold-start deep link: same branching as a live tap.
    void getInitialNavIntent().then((intent) => {
      if (intent) handleNavIntent(intent);
    });
    // Re-post the FCM token whenever the app returns to the foreground.
    const appStateSub = AppState.addEventListener("change", (state) => {
      if (state === "active") void postFcmToken();
    });
    // Safety net: never leave the overlay stuck if the web never signals bridgeReady.
    const timeout = setTimeout(dismissOverlay, LAUNCH_OVERLAY_TIMEOUT_MS);
    return () => {
      unsubForeground();
      unsubOpen();
      appStateSub.remove();
      clearTimeout(timeout);
    };
  }, [dismissOverlay, handleNavIntent, isRoot, postFcmToken]);

  // 3. 네비게이션 준비 상태를 관찰하는 useEffect
  useEffect(() => {
    if (!isRoot) return;

    const checkPendingPush = () => {
      const isReady =
        navigationRef.isReady() && !!navigationRef.getCurrentRoute();
      if (pendingPushRef.current && isReady) {
        const intent = pendingPushRef.current;
        pendingPushRef.current = null;
        handleNavIntent(intent);
      }
    };

    // 마운트 직후 이미 준비 완료된 상태일 수 있으므로 즉시 검사
    checkPendingPush();

    // 네비게이션 상태 변화 감지 리스너 등록
    const unsub = navigationRef.addListener("state", checkPendingPush);
    return unsub;
  }, [isRoot, navigationRef, handleNavIntent]);

  // Sub-pages lift the reveal overlay from `onLoadEnd`; this is the safety net
  // for a load that errors out or never ends (root has its own above).
  useEffect(() => {
    if (isRoot) return;
    const timeout = setTimeout(dismissOverlay, REVEAL_OVERLAY_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [dismissOverlay, isRoot]);

  // Same shape as the insets push below: the guard bakes in the band it was
  // injected with, so a later change (navigation mode, sensitivity slider) has
  // to be pushed. Skipping the first run avoids re-sending what the injected
  // script already carries.
  const skipFirstBandPushRef = useRef(true);
  useEffect(() => {
    if (skipFirstBandPushRef.current) {
      skipFirstBandPushRef.current = false;
      return;
    }
    if (!edgeGuardEnabled) return;
    webViewRef.current?.injectJavaScript(
      buildEdgeGuardBandScript(gestureBand.left, gestureBand.right),
    );
  }, [edgeGuardEnabled, gestureBand.left, gestureBand.right]);

  // Keep the page's safe-area CSS vars current across an insets change after
  // the initial load (rotation, foldable fold/unfold). The initial value is
  // covered by `beforeContentScript` above, so skip the redundant first run.
  const skipFirstInsetsPushRef = useRef(true);
  useEffect(() => {
    if (skipFirstInsetsPushRef.current) {
      skipFirstInsetsPushRef.current = false;
      return;
    }
    webViewRef.current?.injectJavaScript(buildSafeAreaInsetsScript(insets));
  }, [insets]);

  // --- Orchestrator: register this container + expose its imperative handle --
  useEffect(() => {
    const handle: WebViewHandle = {
      reload: () => webViewRef.current?.reload(),
      reloadClearCache: () => clearCacheAndReload(webViewRef),
      goBackSpa: () => webViewRef.current?.goBack(),
      navigateSpa: (path) => navigateSpa(path),
      // Dev-only: navigate this WebView to a full URL (not an SPA hop). Records
      // the target so the off-portal guard lets it through this once.
      loadUrl: (target) => {
        if (!__DEV__) return;
        devLoadUrlRef.current = target;
        webViewRef.current?.injectJavaScript(
          `window.location.href = ${JSON.stringify(target)}; true;`,
        );
      },
      refreshFcmToken: () => void postFcmToken(),
      sendTokenInfo: (tokenInfo) =>
        bridge.channel.send("tokenInfoUpdated", tokenInfo),
    };
    registry.registerWebView({ id, mode, url, path: "/" }, handle);
    return () => registry.unregisterWebView(id);
  }, [id, mode, url, registry, navigateSpa, postFcmToken, bridge]);

  // The root owns the expo-router stack, so it registers native-stack navigation
  // (push/pop/popToRoot) the controller uses to restore a saved session.
  useEffect(() => {
    if (!isRoot) return;
    registry.registerNavigator({
      push: (target, path) =>
        router.push({ pathname: "/webview", params: { url: target, path } }),
      pop: () => {
        if (router.canGoBack()) router.back();
      },
      popToRoot: () => {
        try {
          if (router.canGoBack()) router.dismissAll();
        } catch {
          while (router.canGoBack()) router.back();
        }
      },
    });
    return () => registry.registerNavigator(null);
  }, [isRoot, registry, router]);

  // --- Android system back (only while this screen is focused) ---------------
  //
  // The shell never decides a back press on its own. Android's system back is
  // "the app's back", so it asks the page first (`checkBack`) and acts only on
  // the answer — the page is the only side that knows about its own
  // `pushState`-backed modals (image viewer, filter overlay, search overlay),
  // which is exactly what used to get skipped: a sub-page popped the whole
  // native screen while the web only wanted its modal closed (issue #15).
  //
  // Returns `true` (handled) / `false` (nothing left to undo) / `null` when the
  // page never answered — mid-load or a blocked JS thread.
  const askWebToHandleBack = useCallback(async (): Promise<boolean | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        // A late rejection (the channel's own 10s request timeout) is absorbed
        // by the already-settled race — no unhandled rejection.
        bridge.channel.request("checkBack"),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), BACK_DELEGATION_TIMEOUT_MS);
        }),
      ]);
      if (!reply) return null;
      // An old web build without the `checkBack` handler can't reply at all, so
      // anything other than `backResult` is treated as "no answer".
      return reply.event === "backResult" ? reply.value.handled : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }, [bridge]);

  // Guards the async gap: hammering the back button must not queue up one
  // screen pop per press.
  const backInFlightRef = useRef(false);

  const handleSystemBack = useCallback(async () => {
    if (backInFlightRef.current) return;
    backInFlightRef.current = true;
    try {
      const action = resolveBackAction({
        handled: await askWebToHandleBack(),
        isRoot,
        webViewCanGoBack: canGoBackRef.current,
      });
      switch (action) {
        case "none":
          return;
        case "webViewGoBack":
          webViewRef.current?.goBack();
          return;
        case "popScreen":
          if (router.canGoBack()) router.back();
          return;
        case "exitPrompt": {
          const now = Date.now();
          if (now - lastBackPressRef.current < 2000) {
            BackHandler.exitApp();
            return;
          }
          lastBackPressRef.current = now;
          ToastAndroid.show(
            "뒤로 가기를 한 번 더 누르면 종료됩니다.",
            ToastAndroid.SHORT,
          );
        }
      }
    } finally {
      backInFlightRef.current = false;
    }
  }, [askWebToHandleBack, isRoot, router]);

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") return;
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        // Always consume it: the real decision lands once the page answers.
        void handleSystemBack();
        return true;
      });
      return () => sub.remove();
    }, [handleSystemBack]),
  );

  // --- Bridge: Web -> Native -------------------------------------------------
  useEffect(() => {
    const { channel } = bridge;
    const offs = [
      channel.on("bridgeReady", () => {
        webBridgeReadyRef.current = true;
        // Lift the launch overlay now that the SPA bundle has executed and is ready to paint.
        if (isRoot) {
          dismissOverlay();
        }
        // Ask the web for its stored token — see `adoptWebToken`. Root only:
        // every WebView shares the same storage, so one probe per launch is
        // enough, and pushed sub-pages would only repeat it.
        if (isRoot) webViewRef.current?.injectJavaScript(TOKEN_PROBE_SCRIPT);
        flushPendingNotificationOpened();
        // Resolve any queued notification deep-link now the SPA is ready.
        if (isRoot && pendingNavRef.current) {
          navigateSpa(pendingNavRef.current);
          pendingNavRef.current = null;
        }
        // Advertise what this shell supports. The web can't rely on a
        // request() timeout to detect `share` support (the share sheet can
        // stay open for minutes), so this is sent unprompted right after
        // `bridgeReady` — an old shell that never sends this at all is the
        // signal for "supports none of these".
        channel.send("bridgeCapabilities", {
          protocol: PROTOCOL_VERSION,
          features: [...NATIVE_FEATURES],
        });
      }),
      // Push a new native sub-page screen (spec §3.B/§4). The web only emits
      // this for non-main-tab destinations.
      channel.on("navigateTo", ({ path, url: target }) => {
        router.push({ pathname: "/webview", params: { url: target, path } });
      }),
      // Pop the top-most screen (spec §3.C). No-op on the root.
      channel.on("goBack", () => {
        if (router.canGoBack()) router.back();
      }),
      // Return to a home-tab path — collapse the stack to root and drive root
      // there, regardless of which page (root or a sub) sent it.
      channel.on("goHome", ({ path }) => {
        goHome(path);
      }),
      channel.on("loginSuccess", () => {
        void postFcmToken();
        registry.mergeSession({ loggedIn: true, loginAt: Date.now() });
      }),
      // Mirror the web's JWT into SecureStore so the shell can call
      // authenticated backend endpoints on its own (background FCM token
      // registration) without a live WebView. An empty accessToken is the
      // web's logout signal — clear the native copy too.
      channel.on("syncTokenInfo", (tokenInfo) => {
        // Refresh the schedule widgets once the native copy is written, so a
        // login shows the timetable — and a logout removes it — right away
        // rather than on the next trip to the background.
        void (tokenInfo.accessToken
          ? saveTokenInfo(tokenInfo)
          : clearTokenInfo()
        ).then(() => refreshScheduleWidgets());
      }),
      channel.on("routeChange", (path) => {
        setCurrentPath(path || "/");
        registry.updateWebView(id, { path: path || "/" });
      }),
      channel.on("requestAppUpdate", () => {
        nativeAlert(STRINGS.appUpdate.title, STRINGS.appUpdate.message, [
          { text: STRINGS.appUpdate.cancel, style: "cancel" },
          {
            text: STRINGS.appUpdate.confirm,
            onPress: () => clearCacheAndReload(webViewRef),
          },
        ]);
      }),
      channel.on("openAppSettings", () => {
        Linking.openSettings().catch(() => {});
      }),
      channel.on("requestPermissionSettings", () => {
        Linking.openSettings().catch(() => {});
      }),
      channel.on("logWebDiagnostics", (diag) => {
        console.log("[web-diagnostics]", diag);
      }),
      // Cleanup loop done: reveal the WebView (spec §5.B step 4).
      channel.on("onLaunchWebCleanupFinished", () => {
        dismissOverlay();
      }),
      channel.on("jsAlert", (message) => {
        // Web `alert()` has no title, so this is message-only.
        nativeAlert("", message, [{ text: STRINGS.common.confirm }]);
      }),
      // Web-initiated OS Share Sheet. `shareContent` never rejects, but guard
      // `reply` too (it throws on outgoing schema validation) so a bug here
      // can't escape into the injected-code exception blackhole (see
      // channel.ts's `handleRaw` comment).
      channel.on("share", (value, msg) => {
        void shareContent(value)
          .then((result) => channel.reply(msg, "shareResult", result))
          .catch((error) => console.warn("[bridge] share reply failed", error));
      }),
      // Current position for the web, only if location is already allowed —
      // never prompts, so a page may ask on its own (e.g. to pick a tab).
      channel.on("getLocation", (_value, msg) => {
        void readGrantedPosition()
          .catch((error) => {
            console.warn("[bridge] position unavailable", error);
            return null;
          })
          .then((coords) => channel.reply(msg, "locationResult", { coords }))
          .catch((error) => console.warn("[bridge] location reply failed", error));
      }),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [
    bridge,
    dismissOverlay,
    flushPendingNotificationOpened,
    goHome,
    id,
    postFcmToken,
    registry,
    router,
  ]);

  // --- External links + Android downloads ------------------------------------
  const onShouldStartLoadWithRequest = useCallback(
    (request: ShouldStartLoadRequest) => {
      const { url: target } = request;
      // Allow sub-frame / resource loads (iOS reports these too).
      if (request.isTopFrame === false) return true;

      // Dev controller "load full URL": let the exact URL a developer asked to
      // load navigate in place, even if off-portal (the guard below would send it
      // to the system browser). One-shot; cleared once consumed.
      if (__DEV__ && devLoadUrlRef.current === target) {
        devLoadUrlRef.current = null;
        return true;
      }

      // 잇츠미(학식 식권 앱) 링크: 그냥 openURL 하면 꺼져 있던 잇츠미가 검은
      // 화면에 멈추므로, 런처 실행 → 딥링크 순서로 연다 (src/itsme/openItsme.ts).
      if (isItsmeLink(target)) {
        void openItsmeLink(target);
        return false;
      }

      let host = "";
      try {
        host = new URL(target).host;
      } catch {
        // Non-standard scheme (mailto:, tel:, intent:, market:, blob:) -> hand off.
        if (!/^https?:/i.test(target)) {
          Linking.openURL(target).catch(() => {});
          return false;
        }
      }

      // Android downloads are not surfaced via onFileDownload — catch them here.
      if (Platform.OS === "android" && looksLikeDownload(target)) {
        void saveDownload(target);
        return false;
      }

      // Any off-portal navigation opens in the system browser (spec §6.4).
      if (host && host !== PORTAL_HOST) {
        Linking.openURL(target).catch(() => {});
        return false;
      }
      return true;
    },
    [],
  );

  const onNavigationStateChange = useCallback(
    (nav: WebViewNavigation) => {
      canGoBackRef.current = nav.canGoBack;
      registry.updateWebView(id, { canGoBack: nav.canGoBack, url: nav.url });
    },
    [id, registry],
  );

  const onLoadEnd = useCallback(() => {
    // Push the FCM token into the web context after every page load (spec §5.A).
    void postFcmToken();

    if (!isRoot) {
      // Sub-page: the document is loaded, so the page has (or is one frame from)
      // its first paint — cross-fade the reveal overlay away instead of letting
      // the content pop in on top of the slide-in transition.
      dismissOverlay();
    }
    // Root overlay dismissal is driven by `bridgeReady` when the SPA has executed.
  }, [dismissOverlay, isRoot, postFcmToken]);

  const onLoadStart = useCallback(() => {
    if (isRoot) webBridgeReadyRef.current = false;
  }, [isRoot]);

  // Jetsam recovery (iOS content-process termination / Android render-process
  // gone): a visible container just reloads itself in place.
  const onContentProcessDied = useCallback(() => {
    webViewRef.current?.reload();
  }, []);

  // Soft-keyboard avoidance (Android). The app runs edge-to-edge, and under
  // edge-to-edge Android stops honouring `adjustResize`: the window keeps its
  // full height when the IME opens, so the WebView viewport never shrinks and
  // the keyboard simply covers whatever input sits at the bottom of the page.
  //
  // `KeyboardProvider` (see `app/_layout.tsx`) reports the real IME inset, and
  // padding the container by it reproduces what `adjustResize` used to do:
  // the WebView gets shorter, so the engine scrolls the focused input into the
  // remaining viewport by itself.
  //
  // iOS is deliberately left at 0 — WKWebView already insets its own scroll
  // view for the keyboard, so shrinking the host view too would double-count
  // and push the focused input a keyboard's height too far up.
  const keyboardHeight = useKeyboardState((state) => state.height);
  const keyboardInset = Platform.OS === "android" ? keyboardHeight : 0;

  // Root sits on the main tabs -> no WebView-level swipe-back; sub-pages let the
  // native stack own the swipe so it pops the screen (spec §3.C.2 / §6.5).
  const webViewSwipeBack = isRoot && !isMainTabPath(currentPath);

  // 시스템 백 제스처 영역의 터치를 네이티브 제스처로 먼저 처리한다.
  const backGestureGuard = useMemo(() => {
    const trace = <T extends { onStart: (cb: () => void) => T }>(
      gesture: T & { runOnJS: (value: boolean) => T },
      label: string,
    ): T =>
      __DEV__
        ? gesture
            .runOnJS(true)
            .onStart(() => console.log(`[edge-diag] native ${label} activated`))
        : gesture;

    const guard = (edge: "left" | "right") => {
      const width = edge === "left" ? gestureBand.left : gestureBand.right;
      return trace(
        Gesture.Pan()
          .hitSlop(
            edge === "left" ? { left: 0, width } : { right: 0, width },
          )
          .activeOffsetX(
            edge === "left" ? EDGE_GUARD_SLOP_DP : -EDGE_GUARD_SLOP_DP,
          )
          .failOffsetY([-EDGE_GUARD_SLOP_DP, EDGE_GUARD_SLOP_DP])
          // 영역에서 시작한 터치 동안 웹뷰 롱프레스 햅틱을 끈다. 시스템이
          // 백 제스처를 가져가면 이 가드는 바로 취소되므로, 되돌리는 시점은
          // unmuteWebViewHaptics가 최소 시간 뒤로 미룬다.
          .runOnJS(true)
          .onBegin(muteWebViewHaptics)
          .onFinalize(unmuteWebViewHaptics)
          // iOS와 버튼 내비게이션에서는 가드를 사용하지 않는다.
          .enabled(Platform.OS === "android" && width > 0),
        `pan/${edge}`,
      );
    };
    return Gesture.Race(guard("left"), guard("right"));
  }, [gestureBand.left, gestureBand.right]);

  const webView = (
    <WebView
      hideKeyboardAccessoryView
      ref={webViewRef}
      source={{ uri: url }}
      style={[styles.fill, { backgroundColor }]}
      // Identify as the official app so the web enables multi-WebView routing.
      applicationNameForUserAgent={APP_UA_SUFFIX}
      // Cache: ON. Freshness is enforced *once per launch* — the root clears the
      // HTTP cache on mount and the cleanup script purges service workers +
      // CacheStorage — so nothing stale survives a launch. Keeping the HTTP
      // cache disabled for the whole session instead made every pushed sub-page
      // re-download the entire SPA bundle over the network, which is what
      // stretched the blank reveal gap on push (spec §5.B still holds).
      cacheEnabled
      // Dev builds only: chrome://inspect (Android) / Safari Web Inspector (iOS).
      webviewDebuggingEnabled={isDevHost}
      // Bridge wiring: shims + alert override before content, observers after.
      onMessage={onWebViewMessage}
      injectedJavaScriptBeforeContentLoaded={beforeContentScript}
      injectedJavaScript={documentEndScript}
      onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
      onNavigationStateChange={onNavigationStateChange}
      onLoadStart={onLoadStart}
      onLoadEnd={onLoadEnd}
      onContentProcessDidTerminate={onContentProcessDied}
      onRenderProcessGone={onContentProcessDied}
      decelerationRate={1.2}
      onFileDownload={({ nativeEvent }) =>
        saveDownload(nativeEvent.downloadUrl)
      }
      // Inline media — videos must not auto-fullscreen (spec §6.3).
      allowsInlineMediaPlayback
      mediaPlaybackRequiresUserAction
      mediaCapturePermissionGrantType="grantIfSameHostElseDeny"
      allowsBackForwardNavigationGestures={webViewSwipeBack}
      contentInsetAdjustmentBehavior="never"
      geolocationEnabled
      allowsFullscreenVideo={false}
      originWhitelist={["https://*", "http://*", "about:*"]}
      pullToRefreshEnabled={false}
    />
  );

  // The guard wraps the WebView in its own host view rather than attaching to
  // the WebView directly, so gesture-handler's ref does not fight `webViewRef`.
  const guardedWebView = (
    <GestureDetector gesture={backGestureGuard}>
      <View style={styles.fill} collapsable={false}>
        {webView}
      </View>
    </GestureDetector>
  );

  return (
    // Fill the screen; ignore the bottom inset so content reaches the edge —
    // except for the soft keyboard, which the container gives up room to.
    <View
      style={[styles.fill, { backgroundColor, paddingBottom: keyboardInset }]}
    >
      {isRoot ? (
        // Root goes fully edge-to-edge on every side; the web owns all four
        // insets via env(safe-area-inset-*) / the injected CSS vars above.
        guardedWebView
      ) : (
        // Sub-pages keep native left/right (notch/landscape) reservation, but
        // no longer reserve the top inset — every pushed page pads its own
        // header itself using the safe-area values injected above.
        <SafeAreaView style={styles.fill} edges={["left", "right"]}>
          {guardedWebView}
        </SafeAreaView>
      )}

      {overlayVisible && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.overlay,
            { opacity: overlayOpacity },
            // Root paints its own background inside SplashArt.
            isRoot ? null : { backgroundColor },
          ]}
        >
          {isRoot ? (
            // Root's overlay *is* the launch screen: it continues the system
            // splash (same background, same logo at the same fixed dp) and adds
            // the artwork the system splash cannot draw, then cross-fades away
            // once the web signals the launch cleanup is done. A spinner here
            // would read as a second, unbranded loading screen.
            <SplashArt />
          ) : (
            <ActivityIndicator size="large" color={INDICATOR_COLOR} />
          )}
        </Animated.View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  overlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  },
});

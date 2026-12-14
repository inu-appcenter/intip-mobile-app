import { Stack } from "expo-router";
import { ShareIntentProvider } from "expo-share-intent";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { AppState, useColorScheme } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";

import UpdateToast from "../components/UpdateToast";
import WebViewControllerPanel from "../components/WebViewControllerPanel";
import { AcademicScraperWebView } from "../agent/AcademicScraperWebView";
import { AgentBrowserWebView } from "../agent/AgentBrowserWebView";
import { LocalWatchManager } from "../agent/localWatchManager";
import { DeadlineReminderScheduler } from "../reminders/deadlineReminderScheduler";
import { TimetableScheduler } from "../timetable/timetableScheduler";
import {
  registerLiveActivityPushToStart,
  syncLiveActivityStartToken,
} from "../timetable/liveActivityPushToStart";
import { startOtaUpdates } from "../native/otaUpdate";
import { requestNotificationPermission } from "../push/messaging";
import { backgroundColorFor } from "../theme";
import { WebViewProvider } from "../webview/WebViewContext";
import { refreshAllWidgets, watchAppLifecycleForWidgets } from "../widgets/refresh";

// Hold the system splash until SplashArt has actually drawn its artwork, so it
// hands straight over instead of flashing the bare window background in
// between. SplashArt itself calls `hideAsync` once its images report they are
// on screen. Both calls here must run in global scope, before the first
// render.
void SplashScreen.preventAutoHideAsync();
SplashScreen.setOptions({ duration: 250, fade: true });

function isFloatingExpandRoute(params?: { path?: string; url?: string }): boolean {
  const candidates = [params?.path, params?.url];
  return candidates.some((candidate) => {
    if (typeof candidate !== "string" || !candidate.includes("from=floating")) {
      return false;
    }
    try {
      const parsed = new URL(candidate, "https://placeholder.local");
      return parsed.searchParams.get("from") === "floating";
    } catch {
      return /(?:^|[?&])from=floating(?:&|$)/.test(candidate);
    }
  });
}

export default function RootLayout() {
  const scheme = useColorScheme();
  // Native-stack's own screen background — without this, a pop transition can
  // reveal the bare Android window background (unstyled, reads as black) for
  // a frame before our content paints over it.
  const contentBackgroundColor = backgroundColorFor(scheme);

  useEffect(() => {
    // Ask for notification permission on first launch (alert + badge + sound).
    void requestNotificationPermission();
    // OTA 업데이트: 묻지 않고 받아서 적용한다(적용 시점은 otaUpdate가 고른다).
    startOtaUpdates();
    // Restore active local watch jobs (library seat / study room snipers).
    void LocalWatchManager.restoreActiveJobs();
    // LMS 마감·도서관 예약 리마인더: 캐시 갱신 구독 + 오래됐으면 원본 재조회 후 로컬 알림 재예약.
    DeadlineReminderScheduler.start();

    // Fetch each widget's data and push it. Fire-and-forget on purpose: the
    // widgets already have whatever they were last given, so nothing here
    // blocks the first render, and every failure inside is handled per-widget
    // (see refresh.ts).
    //
    // App launch is only one of the moments this should run — a session
    // arriving from the web login is the other, and neither covers a device
    // that has been idle all morning. iOS partly answers that on its own: the
    // schedule and cafeteria widgets are handed future-dated timeline entries
    // here and walk through the rest of the day without the app. Android's
    // answer is the refresh hook in expo-widgets-glance.
    //
    // NOTE (iOS): the expo-widgets plugin is on in app.json, but the App
    // Group / provisioning profile wiring iOS widgets need for shared storage
    // hasn't been set up — these calls are expected to no-op on a real iOS
    // build until that's done.
    void refreshAllWidgets();

    // Sync and restore the timetable Ongoing Activity / Now Bar.
    void TimetableScheduler.syncSchedule(undefined, { fromAppResume: true });

    // iOS: register the ActivityKit push-to-start token so the server's
    // pre-class alert can start the timetable Live Activity while the app is
    // closed (see liveActivityPushToStart.ts).
    const unregisterPushToStart = registerLiveActivityPushToStart();

    const appStateSub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void TimetableScheduler.syncSchedule(undefined, { fromAppResume: true });
        void syncLiveActivityStartToken();
      } else if (state === "background") {
        void TimetableScheduler.syncSchedule(undefined, { fromAppBackground: true });
      }
    });

    return () => {
      appStateSub.remove();
      unregisterPushToStart();
    };
  }, []);

  // Refresh every widget when the app goes to the background — the moment
  // the home screen comes into view — and poll the bus widget while the app
  // is open. See `watchAppLifecycleForWidgets`.
  useEffect(() => watchAppLifecycleForWidgets(), []);

  return (
    // GestureHandlerRootView wraps the tree so gesture-handler based components
    // (the dev controller panel) work; native-stack transitions/swipe-back are
    // handled natively by react-native-screens and don't depend on it.
    <GestureHandlerRootView style={{ flex: 1 }}>
      {/* The app runs edge-to-edge (`edgeToEdgeEnabled=true`), so Android no
          longer resizes the window for the soft keyboard — `adjustResize` in
          the manifest is effectively a no-op there and the IME just covers the
          bottom of the WebView. KeyboardProvider reports the real IME insets
          instead, which `WebViewContainer` turns into bottom padding so the
          WebView viewport shrinks like `adjustResize` used to.
          The three Android flags below tell it the app already draws behind
          the status/navigation bars, so it must not re-apply those insets. */}
      <KeyboardProvider
        statusBarTranslucent
        navigationBarTranslucent
        preserveEdgeToEdge
      >
        {/* Must wrap everything else (per expo-share-intent's own docs) so the
          native module's deep-link-triggered cold start is caught before any
          other provider mounts. Android only for now — the plugin config
          (app.json) sets `disableIOS`, so this is a no-op on iOS. */}
        <ShareIntentProvider>
          {/* WebViewProvider orchestrates every WebView container (root + pushed
            sub-pages) and backs the debug controller (dev menu + panel). */}
          <WebViewProvider>
            <StatusBar style="auto" />
            <Stack
              screenOptions={{
                headerShown: false,
                contentStyle: { backgroundColor: contentBackgroundColor },
              }}
            >
              {/* Root portal: main tabs live here via SPA routing. Swipe-back is
              disabled so it never conflicts with the bottom tab navigation. */}
              <Stack.Screen name="index" options={{ gestureEnabled: false }} />
              <Stack.Screen
                name="webview"
                options={({ route }) => ({
                  animation: isFloatingExpandRoute(
                    route.params as { path?: string; url?: string } | undefined,
                  )
                    ? "fade_from_bottom"
                    : "default",
                  gestureEnabled: true,
                })}
              />
            </Stack>
            {/* Debug-only GUI controller, rendered above the whole stack. */}
            <WebViewControllerPanel />
            {/* Hidden WebView for background portal SSO & academic scraping */}
            <AcademicScraperWebView />
            {/* Hidden WebView for background agent browser actions */}
            <AgentBrowserWebView />
            {/* OTA 적용 후 첫 화면에서 한 번 띄우는 완료 안내 */}
            <UpdateToast />
          </WebViewProvider>
        </ShareIntentProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

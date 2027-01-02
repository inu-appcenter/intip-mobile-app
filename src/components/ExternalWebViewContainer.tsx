import { useFocusEffect, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Linking,
  Platform,
  StyleSheet,
  useColorScheme,
  View,
} from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { SafeAreaView } from "react-native-safe-area-context";
import WebView, { type WebViewNavigation } from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";

import { backgroundColorFor, INDICATOR_COLOR } from "../theme";
import { isSameHost } from "../webview/hostPolicy";

interface ExternalWebViewContainerProps {
  url: string;
}

/**
 * 신뢰된 외부 인앱 웹 앱 전용 격리 컨테이너.
 *
 * 포털 브릿지(intip-bridge), 토큰 프로브, FCM 동기화 스크립트를 일체 주입하지 않아
 * 외부 출처로 포털 세션 정보가 노출되는 것을 차단한다.
 * 뒤로가기는 웹뷰 자체 히스토리를 우선 사용하므로 브릿지 타임아웃 없이 동작한다.
 */
export default function ExternalWebViewContainer({
  url,
}: ExternalWebViewContainerProps) {
  const router = useRouter();
  const navigation = useNavigation();
  const scheme = useColorScheme();
  const backgroundColor = backgroundColorFor(scheme);

  const webViewRef = useRef<WebView>(null);
  const canGoBackRef = useRef(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [isLoading, setIsLoading] = useState(true);

  const keyboardHeight = useKeyboardState((state) => state.height);
  const keyboardInset = Platform.OS === "android" ? keyboardHeight : 0;

  // iOS: 내부 히스토리가 남아 있으면 네이티브 스택 pop 제스처를 끄고
  // WKWebView의 좌측 스와이프 뒤로가기가 동작하도록 전환한다.
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    navigation.setOptions({ gestureEnabled: !canGoBack });
    return () => {
      navigation.setOptions({ gestureEnabled: true });
    };
  }, [canGoBack, navigation]);

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") return;
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        if (canGoBackRef.current) {
          webViewRef.current?.goBack();
          return true;
        }
        if (router.canGoBack()) {
          router.back();
          return true;
        }
        return false;
      });
      return () => sub.remove();
    }, [router]),
  );

  const onNavigationStateChange = useCallback((nav: WebViewNavigation) => {
    canGoBackRef.current = nav.canGoBack;
    setCanGoBack(nav.canGoBack);
  }, []);

  const onShouldStartLoadWithRequest = useCallback(
    (request: ShouldStartLoadRequest) => {
      if (request.isTopFrame === false) return true;
      if (isSameHost(url, request.url)) return true;

      Linking.openURL(request.url).catch(() => {});
      return false;
    },
    [url],
  );

  const onLoadEnd = useCallback(() => {
    setIsLoading(false);
  }, []);

  const onContentProcessDied = useCallback(() => {
    webViewRef.current?.reload();
  }, []);

  return (
    <SafeAreaView
      edges={["top", "left", "right"]}
      style={[styles.fill, { backgroundColor, paddingBottom: keyboardInset }]}
    >
      <WebView
        ref={webViewRef}
        source={{ uri: url }}
        style={[styles.fill, { backgroundColor }]}
        cacheEnabled
        onNavigationStateChange={onNavigationStateChange}
        onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
        onLoadEnd={onLoadEnd}
        onContentProcessDidTerminate={onContentProcessDied}
        onRenderProcessGone={onContentProcessDied}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction
        allowsBackForwardNavigationGestures={canGoBack}
        contentInsetAdjustmentBehavior="never"
        originWhitelist={["https://*", "http://*", "about:*"]}
        pullToRefreshEnabled={false}
      />
      {isLoading && (
        <View pointerEvents="none" style={[styles.overlay, { backgroundColor }]}>
          <ActivityIndicator size="large" color={INDICATOR_COLOR} />
        </View>
      )}
    </SafeAreaView>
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

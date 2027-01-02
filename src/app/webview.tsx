/**
 * A pushed sub-page in the native multi-WebView stack (spec §3). Reached when
 * the web calls `navigateTo(path, url)` from a non-main-tab destination; the
 * native stack (react-native-screens) gives it the slide-in animation and
 * swipe-back gesture for free — no custom transform, so no Android flicker.
 */
import { useEffect } from 'react';
import { Linking } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import ExternalWebViewContainer from '../components/ExternalWebViewContainer';
import WebViewContainer from '../components/WebViewContainer';
import { classifyWebViewUrl } from '../webview/hostPolicy';

export default function WebViewScreen() {
  const router = useRouter();
  const { url } = useLocalSearchParams<{ url?: string; path?: string }>();
  const target = typeof url === 'string' ? url : '';
  const kind = classifyWebViewUrl(target);

  // Defence in depth: navigateTo should only ever pass portal or allowlisted
  // external URLs. Any other URL falls back to the system browser and pops.
  useEffect(() => {
    if (kind === 'off-app') {
      if (target) Linking.openURL(target).catch(() => {});
      if (router.canGoBack()) router.back();
    }
  }, [kind, router, target]);

  if (kind === 'off-app') return null;
  if (kind === 'external-in-app') {
    return <ExternalWebViewContainer url={target} />;
  }
  return <WebViewContainer mode="sub" url={target} />;
}

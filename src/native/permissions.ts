/**
 * Runtime permission helpers (react-native-permissions).
 *
 * The portal's WebView uses the camera (photo upload) and location (campus map).
 * Both `react-native-webview`'s Android `WebChromeClient` and iOS WKWebView's
 * `mediaCapturePermissionGrantType` already request the OS permission
 * themselves, on demand, the moment `getUserMedia` is actually called — so
 * `ensureCameraPermission` is not called proactively; the WebView engine
 * handles camera entirely on its own on both platforms.
 *
 * Location is the one exception: iOS WKWebView's geolocation relies on the
 * *app's* Core Location authorization and will NOT prompt on its own, so the
 * app must request it. `WebViewContainer` calls `ensureLocationPermission`
 * lazily — the first time a page actually calls `navigator.geolocation`
 * (see `GEO_REQUEST_MARKER` in `webview/injectedScript.ts`) — rather than
 * eagerly on every login, so the OS dialog only ever appears on a page that
 * genuinely needs location.
 *
 * Notifications: Android 13+ (API 33) requires an explicit POST_NOTIFICATIONS
 * runtime grant; older Android grants it implicitly.
 */
import { Linking, Platform } from 'react-native';
import notifee, { AuthorizationStatus } from '@notifee/react-native';
import {
  check,
  request,
  requestNotifications,
  PERMISSIONS,
  RESULTS,
  type Permission,
} from 'react-native-permissions';

function pick(ios: Permission, android: Permission): Permission {
  return Platform.OS === 'ios' ? ios : android;
}

/** Check, then request if undetermined. Returns true when usable. */
async function ensure(permission: Permission): Promise<boolean> {
  try {
    const status = await check(permission);
    if (status === RESULTS.GRANTED || status === RESULTS.LIMITED) return true;
    if (status === RESULTS.BLOCKED || status === RESULTS.UNAVAILABLE) return false;
    const result = await request(permission);
    return result === RESULTS.GRANTED || result === RESULTS.LIMITED;
  } catch (err) {
    console.warn('[permissions] failed for', permission, err);
    return false;
  }
}

export function ensureCameraPermission(): Promise<boolean> {
  return ensure(pick(PERMISSIONS.IOS.CAMERA, PERMISSIONS.ANDROID.CAMERA));
}

export function ensureLocationPermission(): Promise<boolean> {
  return ensure(
    pick(PERMISSIONS.IOS.LOCATION_WHEN_IN_USE, PERMISSIONS.ANDROID.ACCESS_FINE_LOCATION),
  );
}

/**
 * Explicit Android 13+ POST_NOTIFICATIONS request.
 * `requestNotifications` maps to POST_NOTIFICATIONS on Android 13+ and resolves
 * as granted on older Android. No-op (returns true) on iOS, where the APNs
 * permission flow is owned by `push/messaging.ts`.
 */
export async function ensureAndroidPostNotifications(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  if (typeof Platform.Version === 'number' && Platform.Version < 33) return true;
  const { status } = await requestNotifications(['alert', 'badge', 'sound']);
  return status === RESULTS.GRANTED || status === RESULTS.LIMITED;
}

export interface OsNotificationPermissionStatus {
  granted: boolean;
  status: 'granted' | 'denied' | 'not_determined';
  platform: string;
}

/**
 * 팝업을 띄우지 않고 현재 OS 알림 권한 상태만 조회한다.
 */
export async function getOsNotificationPermissionStatus(): Promise<OsNotificationPermissionStatus> {
  try {
    const settings = await notifee.getNotificationSettings();
    const auth = settings.authorizationStatus;
    if (auth === AuthorizationStatus.AUTHORIZED || auth === AuthorizationStatus.PROVISIONAL) {
      return { granted: true, status: 'granted', platform: Platform.OS };
    }
    if (auth === AuthorizationStatus.NOT_DETERMINED) {
      return { granted: false, status: 'not_determined', platform: Platform.OS };
    }
    return { granted: false, status: 'denied', platform: Platform.OS };
  } catch {
    return { granted: true, status: 'granted', platform: Platform.OS };
  }
}

/**
 * OS 앱 알림 설정 화면을 연다.
 */
export async function openOsNotificationSettings(): Promise<void> {
  if (Platform.OS === 'android') {
    await notifee.openNotificationSettings();
  } else {
    await Linking.openSettings();
  }
}

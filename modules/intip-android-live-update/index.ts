import { Platform } from 'react-native';
import IntipAndroidLiveUpdateModule, {
  CompletedWatchEvent,
  LiveUpdateOptions,
  LiveUpdateResult,
  LiveUpdateSegment,
  LiveUpdateSessionType,
} from './src/IntipAndroidLiveUpdateModule';

export {
  CompletedWatchEvent,
  LiveUpdateOptions,
  LiveUpdateResult,
  LiveUpdateSegment,
  LiveUpdateSessionType,
};

export const IntipAndroidLiveUpdate = {
  /**
   * Android 16 (API 36+) 및 Samsung One UI 8 Live Update Notification(Now Bar) 지원 여부
   */
  isSupported(): boolean {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return false;
    }
    try {
      return IntipAndroidLiveUpdateModule.isSupported();
    } catch {
      return false;
    }
  },

  /**
   * 사용자의 승격 알림 허용 여부
   */
  canPostPromoted(): boolean {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return false;
    }
    try {
      return IntipAndroidLiveUpdateModule.canPostPromoted();
    } catch {
      return false;
    }
  },

  /**
   * Live Update Notification 시작 또는 상태 갱신
   */
  startOrUpdateLiveUpdate(options: LiveUpdateOptions): LiveUpdateResult {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return { success: false, error: 'Not supported on this platform' };
    }
    try {
      return IntipAndroidLiveUpdateModule.startOrUpdateLiveUpdate(options);
    } catch (e: any) {
      return { success: false, error: e?.message || String(e) };
    }
  },

  /**
   * Live Update Notification 취소
   */
  stopLiveUpdate(id: number): boolean {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return false;
    }
    try {
      return IntipAndroidLiveUpdateModule.stopLiveUpdate(id);
    } catch {
      return false;
    }
  },

  /**
   * 시스템의 실시간 알림(Live Update / Now Bar) 설정 화면으로 직접 이동
   */
  openPromotionSettings(): boolean {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return false;
    }
    try {
      return IntipAndroidLiveUpdateModule.openPromotionSettings();
    } catch {
      return false;
    }
  },

  /**
   * 상단바에서 사용자가 지운 상태 초기화
   */
  resetDismissed(): boolean {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return false;
    }
    try {
      return IntipAndroidLiveUpdateModule.resetDismissed();
    } catch {
      return false;
    }
  },

  /**
   * 사용자가 현재 실시간 알림을 상단바에서 지웠음을 기록
   */
  markDismissed(sessionKey: string): boolean {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return false;
    }
    try {
      return IntipAndroidLiveUpdateModule.markDismissed(sessionKey);
    } catch {
      return false;
    }
  },

  /**
   * Android 네이티브 Foreground Service + AlarmManager 기반 실시간 알림 사용 가능 여부 (API 26+)
   */
  isNativeServiceAvailable(): boolean {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return false;
    }
    try {
      return IntipAndroidLiveUpdateModule.isNativeServiceAvailable?.() ?? false;
    } catch {
      return false;
    }
  },

  /**
   * 현재 네이티브에 등록된 활성 세션 ID 목록 조회
   */
  getActiveSessionIds(): number[] {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return [];
    }
    try {
      return IntipAndroidLiveUpdateModule.getActiveSessionIds?.() ?? [];
    } catch {
      return [];
    }
  },

  /**
   * 네이티브 폴러에서 완료/만료/취소 처리된 감시 이벤트 큐 소비
   */
  consumeCompletedWatchEvents(): CompletedWatchEvent[] {
    if (Platform.OS !== 'android' || !IntipAndroidLiveUpdateModule) {
      return [];
    }
    try {
      return IntipAndroidLiveUpdateModule.consumeCompletedWatchEvents?.() ?? [];
    } catch {
      return [];
    }
  },
};

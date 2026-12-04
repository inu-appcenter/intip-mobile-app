import { NativeModule, requireOptionalNativeModule } from 'expo';

export interface LiveUpdateSegment {
  length: number;
  color?: string;
}

export type LiveUpdateSessionType =
  | 'TIMETABLE'
  | 'LIBRARY_WATCH'
  | 'LIBRARY_SEAT_SESSION'
  | 'GENERIC';

export interface CompletedWatchEvent {
  jobId: string;
  status: 'NOTIFIED' | 'EXPIRED' | 'CANCELLED';
  timestamp: number;
}

export interface LiveUpdateOptions {
  id?: number;
  channelId?: string;
  channelName?: string;
  title: string;
  text: string;
  subText?: string; // 타이틀 밑 / 헤더 서브텍스트 (예: "14분 남음", "45분 남음")
  shortCriticalText?: string; // 7자 이내 (상태 칩 / 캡슐 텍스트)
  progress?: number; // 0 ~ 100
  segments?: LiveUpdateSegment[];
  targetTimestamp?: number; // ms
  startTimestamp?: number; // ms
  endTimestamp?: number; // ms
  durationMinutes?: number;
  leadTimeMinutes?: number;
  phase?: 'UPCOMING' | 'ONGOING' | 'NONE';
  courseTitle?: string;
  details?: string;
  timeRange?: string;
  locationAndProf?: string;
  showChronometer?: boolean;
  showWhen?: boolean;
  ongoing?: boolean;
  ongoingEnabled?: boolean;
  silent?: boolean;
  sessionType?: LiveUpdateSessionType;
  jobId?: string;
  watchType?: 'SPECIFIC_SEAT_SNIPER' | 'STUDY_ROOM_SNIPER';
  roomId?: number;
  roomName?: string;
  seatId?: number;
  seatNo?: string;
  hopeDate?: string;
  targetHour?: number;
  targetName?: string;
  authToken?: string;
  pollCount?: number;
  deepLinkPath?: string;
  accentColor?: string;
}

export interface LiveUpdateResult {
  success: boolean;
  promotable?: boolean;
  isSupported?: boolean;
  error?: string;
}

declare class IntipAndroidLiveUpdateModule extends NativeModule {
  isSupported(): boolean;
  isNativeServiceAvailable(): boolean;
  canPostPromoted(): boolean;
  getActiveSessionIds(): number[];
  consumeCompletedWatchEvents(): CompletedWatchEvent[];
  startOrUpdateLiveUpdate(options: LiveUpdateOptions): LiveUpdateResult;
  stopLiveUpdate(id: number): boolean;
  resetDismissed(): boolean;
  markDismissed(sessionKey: string): boolean;
  openPromotionSettings(): boolean;
}

export default requireOptionalNativeModule<IntipAndroidLiveUpdateModule>(
  'IntipAndroidLiveUpdate',
);

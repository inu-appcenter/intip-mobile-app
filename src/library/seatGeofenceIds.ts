/**
 * 좌석 이탈 알림의 id 상수. messaging.ts 같은 곳에서 위치·태스크 모듈(expo-location 등)을
 * 끌어오지 않고 쓸 수 있게 따로 둔다.
 */
export const SEAT_AWAY_CATEGORY_ID = 'library_seat_away';
export const SEAT_AWAY_NOTIFICATION_ID = 'library_seat_away';
/** Android 알림 채널 (이탈 알림은 진행 알림과 달리 소리·헤드업이 필요해 채널을 따로 둔다) */
export const SEAT_AWAY_CHANNEL_ID = 'library_seat_away';
/** 기존 Android 좌석 알림 액션과 같은 id */
export const SEAT_RETURN_ACTION_ID = 'library_return_seat';
export const SEAT_KEEP_ACTION_ID = 'library_keep_seat';

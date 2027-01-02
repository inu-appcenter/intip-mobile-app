/**
 * 좌석 지오펜스 이벤트 백그라운드 태스크 등록. TaskManager.defineTask는 번들 평가 시점의
 * 최상위 부수효과여야 하므로 index.js에서 import 한다(React 트리 안에서는 늦다).
 *
 * 이벤트가 오면 상태를 갱신하고, 벗어났으면 알림을 띄운 뒤 좌석 Live Activity에
 * "도서관/학교 밖" 상태를 반영한다. 위치 값은 버린다(저장·전송 없음).
 */
import * as TaskManager from 'expo-task-manager';
import { SEAT_GEOFENCE_TASK, handleSeatGeofenceEvent } from './seatGeofence';

TaskManager.defineTask(SEAT_GEOFENCE_TASK, async ({ data, error }) => {
  if (error) return;
  try {
    const result = await handleSeatGeofenceEvent(data as Parameters<typeof handleSeatGeofenceEvent>[0]);
    if (result) {
      // 순환 import 방지: 콜백 시점에 지연 로드
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { LibraryOngoingService } = require('./libraryOngoingService');
      await LibraryOngoingService.updateSeatAway(result.session, result.awayFrom);
    }
  } catch (e) {
    console.warn('[SeatGeofenceTask] event failed:', e);
  }
});

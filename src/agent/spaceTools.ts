import type { ClientActionInstruction } from './agentActionExecutor';
import {
  SPACE_CANCEL_URL,
  SPACE_CONSENT_SUBMIT_URL,
  SPACE_CONSENT_URL,
  SPACE_RESERVE_URL,
  type SpaceReserveRequest,
} from './spaceMutations';
import {
  SPACE_AVAILABILITY_URL,
  SPACE_DETAIL_URL,
  SPACE_JEMULPO_ROOMS_URL,
  SPACE_MICHUHOL_ROOMS_URL,
  SPACE_MY_RESERVATIONS_URL,
  SPACE_ROOMS_URL,
  SPACE_ROOM_SCHEDULE_URL,
} from './spaceReservation';

/** getRooms에 넣을 수 있는, 2026-12 기준 예약 공간이 있는 송도캠퍼스 건물 */
export const SPACE_SONGDO_BUILDINGS: Record<string, string> = {
  '01': '대학본부',
  '05': '자연과학대학·생명과학기술대학',
  '07': '정보기술대학',
  '11': '복지회관',
  '13': '사회과학대학',
  '14': '동북아경제·경영',
  '15': '인문대학',
  '16': '예술체육대학',
  '17': '학생회관',
  '19': '국제교류관',
  '20': '스포츠센터',
  '21': '체육관',
  '27': '스터디룸 및 세미나실',
  '28': '스터디룸 및 세미나실',
  '29': '스터디룸',
  '92': '테니스장',
  '93': '운동장',
};

/**
 * 공간관리시스템(fm.inu.ac.kr) AI 에이전트 도구 빌더.
 * 신청·취소·동의는 앱이 다시 묻지 않으므로 호출하기 전에 웹에서 확인을 받아야 한다.
 */
export const SpaceAgentTools = {
  /**
   * 1. 송도캠퍼스 건물의 예약 가능 공간 목록 조회
   * @param building 호관 번호 두 자리 ('07', '27', '18-1'). '107' 같은 내부 코드를 넣으면 빈 목록이 온다.
   */
  getRooms(building: string): ClientActionInstruction {
    return {
      actionId: `act_space_rooms_${building}_${Date.now()}`,
      authDomain: 'SPACE',
      request: { method: 'GET', url: SPACE_ROOMS_URL, params: { building } },
    };
  },

  /**
   * 2. 공간 하나의 한 달 예약/수업 현황 조회. 식별자는 getRooms 결과를 그대로 쓴다.
   * @param month 'YYYY-MM'. 생략하면 이번 달.
   */
  getRoomSchedule(
    room: { buildingId: string; floorId: string; roomId: string },
    month?: string
  ): ClientActionInstruction {
    return {
      actionId: `act_space_schedule_${room.roomId}_${Date.now()}`,
      authDomain: 'SPACE',
      request: {
        method: 'GET',
        url: SPACE_ROOM_SCHEDULE_URL,
        params: {
          bl_id: room.buildingId,
          fl_id: room.floorId,
          rm_id: room.roomId,
          ...(month ? { date: `${month}-01` } : {}),
        },
      },
    };
  },

  /**
   * 3. 공간 하나의 주간 빈 시간 조회. 방학 허용시간과 예약 불가 기간까지 반영한다.
   * @param date 'YYYY-MM-DD'. 이 날짜가 속한 일~토 한 주가 온다. 생략하면 이번 주.
   */
  getRoomAvailability(
    room: { buildingId: string; floorId: string; roomId: string },
    date?: string
  ): ClientActionInstruction {
    return {
      actionId: `act_space_availability_${room.roomId}_${Date.now()}`,
      authDomain: 'SPACE',
      request: {
        method: 'GET',
        url: SPACE_AVAILABILITY_URL,
        params: {
          bl_id: room.buildingId,
          fl_id: room.floorId,
          rm_id: room.roomId,
          ...(date ? { date } : {}),
        },
      },
    };
  },

  /**
   * 4. 미추홀/제물포캠퍼스의 예약 가능 공간 전체 조회
   */
  getCampusRooms(campus: 'michuhol' | 'jemulpo'): ClientActionInstruction {
    return {
      actionId: `act_space_campus_${campus}_${Date.now()}`,
      authDomain: 'SPACE',
      request: {
        method: 'GET',
        url: campus === 'michuhol' ? SPACE_MICHUHOL_ROOMS_URL : SPACE_JEMULPO_ROOMS_URL,
      },
    };
  },

  /**
   * 5. 내 공간 예약 목록 조회
   */
  getMyReservations(): ClientActionInstruction {
    return {
      actionId: `act_space_my_${Date.now()}`,
      authDomain: 'SPACE',
      request: { method: 'GET', url: SPACE_MY_RESERVATIONS_URL },
    };
  },

  /**
   * 6. 예약 상세 조회. 번호는 내 예약이나 월간 현황의 id를 쓴다.
   */
  getReservationDetail(reservationId: string): ClientActionInstruction {
    return {
      actionId: `act_space_detail_${reservationId}_${Date.now()}`,
      authDomain: 'SPACE',
      request: { method: 'GET', url: SPACE_DETAIL_URL, params: { auto_number: reservationId } },
    };
  },

  /**
   * 7. 예약 신청. 30분 단위이며, 최소 인원·최대 시간은 공간마다 다르다.
   */
  reserveRoom(reservation: SpaceReserveRequest): ClientActionInstruction {
    return {
      actionId: `act_space_reserve_${reservation.roomId}_${Date.now()}`,
      authDomain: 'SPACE',
      actionType: 'MUTATION',
      request: { method: 'POST', url: SPACE_RESERVE_URL, body: reservation },
    };
  },

  /**
   * 8. 내 예약 취소
   */
  cancelReservation(reservationId: string): ClientActionInstruction {
    return {
      actionId: `act_space_cancel_${reservationId}_${Date.now()}`,
      authDomain: 'SPACE',
      actionType: 'MUTATION',
      request: { method: 'POST', url: SPACE_CANCEL_URL, body: { reservationId } },
    };
  },

  /**
   * 9. 이번 학기 개인정보 동의 여부와 동의 안내문 조회
   */
  getPrivacyConsent(): ClientActionInstruction {
    return {
      actionId: `act_space_consent_${Date.now()}`,
      authDomain: 'SPACE',
      request: { method: 'GET', url: SPACE_CONSENT_URL },
    };
  },

  /**
   * 10. 개인정보 처리 동의 (학기마다 1회, 동의해야 예약할 수 있다)
   */
  givePrivacyConsent(): ClientActionInstruction {
    return {
      actionId: `act_space_consent_give_${Date.now()}`,
      authDomain: 'SPACE',
      actionType: 'MUTATION',
      request: { method: 'POST', url: SPACE_CONSENT_SUBMIT_URL },
    };
  },
};

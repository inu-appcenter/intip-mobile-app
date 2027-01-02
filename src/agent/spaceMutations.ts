/**
 * 공간관리시스템 신청·취소·개인정보 동의.
 *
 * - 신청 규칙은 예약 창의 `check()`를 옮긴 것이다. 서버로 보내기 전에 같은 검사를 한다.
 * - 성공 여부는 사이트 응답 문구가 아니라 "내 예약" 목록을 다시 읽어 판정한다.
 * - 전송한 뒤에 끊기면 접수 여부를 알 수 없다. `progress.submitted`로 구분해
 *   호출한 쪽이 실패로 오해하고 다시 신청하지 않게 한다.
 */
import { z } from 'zod';
import { parseSpaceAvailability } from './spaceAvailability';
import {
  SPACE_AVAILABILITY_URL,
  SPACE_MAP_URL,
  SPACE_MY_RESERVATIONS_URL,
  SpaceError,
  decodeEntities,
  htmlToText,
  parseSpaceMyReservations,
  type SpaceFetchPage,
  type SpaceMyReservation,
} from './spaceReservation';

const SPACE_BASE_URL = SPACE_MAP_URL.replace(/\/[^/]*$/, '');
export const SPACE_RESERVE_URL = `${SPACE_BASE_URL}/reserve_map_popup_check.jsp`;
export const SPACE_CANCEL_URL = `${SPACE_BASE_URL}/rm_update_secure.jsp`;
const SPACE_CANCEL_CONFIRM_URL = `${SPACE_BASE_URL}/rm_update_secure_com.jsp`;
export const SPACE_CONSENT_URL = `${SPACE_BASE_URL}/reserve_map_privacy_agree.jsp`;
export const SPACE_CONSENT_SUBMIT_URL = `${SPACE_BASE_URL}/reserve_map_privacy_agree_com.jsp`;

/** 사이트의 취소 양식이 보내는 고정 사유 */
const CANCEL_REASON = '신청자 개인 사정으로 직접 취소함';

export interface SpaceProgress {
  submitted: boolean;
}

export const spaceReserveSchema = z
  .object({
    buildingId: z.string().regex(/^[\w-]{1,10}$/),
    floorId: z.string().regex(/^[\w-]{1,10}$/),
    roomId: z.string().regex(/^[\w-]{1,20}$/),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    start: z.string().regex(/^\d{2}:(?:00|30)$/),
    end: z.string().regex(/^\d{2}:(?:00|30)$/),
    people: z.number().int().min(1).max(9999),
    purpose: z.string().trim().min(1).max(100),
    details: z.string().trim().min(1).max(1000),
  })
  .strict()
  .refine((v) => v.start < v.end);
export type SpaceReserveRequest = z.infer<typeof spaceReserveSchema>;

export const spaceCancelSchema = z.object({ reservationId: z.string().regex(/^\d{1,12}$/) }).strict();

function readInput(html: string, name: string): string | null {
  for (const [tag] of html.matchAll(/<input\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi)) {
    if (!new RegExp(`\\sname\\s*=\\s*["']?${name}["'\\s>]`, 'i').test(tag)) continue;
    const value = tag.match(/\svalue\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    return decodeEntities(value?.[1] ?? value?.[2] ?? '').trim();
  }
  return null;
}

/** 응답 스크립트의 alert 문구. 실패 이유를 사용자에게 그대로 전하는 데만 쓴다. */
function siteMessage(html: string): string {
  const m = html.match(/alert\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/);
  const text = (m?.[1] ?? m?.[2] ?? '').replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
  // 글자셋을 밝히지 않은 EUC-KR 응답은 깨져 오므로 보여 주지 않는다.
  return text.includes('\uFFFD') ? '' : htmlToText(text).slice(0, 200);
}

const withSiteMessage = (message: string, html: string) => {
  const detail = siteMessage(html);
  return detail ? `${message} 사이트 안내: ${detail}` : message;
};

export const isSpaceConsentGiven = (mapHtml: string) => mapHtml.includes('개인정보동의완료');

/** 동의 전에는 예약 창이 양식과 시간표 대신 안내 alert만 준다. */
export function assertSpaceConsent(popupHtml: string): void {
  if (!popupHtml.includes('id="reserveForm"') && siteMessage(popupHtml).includes('개인정보 처리 동의')) {
    throw new SpaceError('CONSENT_REQUIRED', '이번 학기 개인정보 처리 동의가 필요합니다.');
  }
}

const isCancelled = (r: SpaceMyReservation) => r.finalStatus.includes('취소');

const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** 예약 창의 `check()`와 같은 조건. 어긋나면 이유를 담아 던진다. */
export function assertReservable(html: string, request: SpaceReserveRequest, now: number = Date.now()): void {
  const invalid = (message: string) => new SpaceError('INVALID_REQUEST', message);
  const required = (name: string) => {
    const value = readInput(html, name);
    if (value === null) throw new SpaceError('SITE_CHANGED', '공간 예약 양식을 해석하지 못했습니다.');
    return value;
  };

  const availability = parseSpaceAvailability(html, request.date, now);
  if (availability.limitStatus.includes('초과')) {
    throw new SpaceError('LIMIT_EXCEEDED', `예약 한도를 넘었습니다: ${availability.limitStatus}`);
  }
  const day = availability.days.find((d) => d.date === request.date);
  if (!day) throw invalid('예약 날짜가 올바르지 않습니다.');
  if (day.closedReason) throw invalid(`${request.date}: ${day.closedReason}`);
  if (!day.free.some((f) => f.start <= request.start && request.end <= f.end)) {
    throw new SpaceError('SLOT_UNAVAILABLE', `${request.date} ${request.start}~${request.end}은 예약할 수 없는 시간입니다.`);
  }

  const maxHours = Number(required('reserve_time_limit')) || 0;
  if (maxHours && toMinutes(request.end) - toMinutes(request.start) > maxHours * 60) {
    throw invalid(`이 공간은 한 번에 ${maxHours}시간까지만 예약할 수 있습니다.`);
  }

  const seats = Number(required('check_seat')) || 0;
  if (!seats) throw invalid('좌석수가 0이라 예약할 수 없는 공간입니다.');
  const percent = html.match(/check_seat\.value\s*\*\s*(\d+)\s*\/\s*100/);
  const minPeople = percent ? Math.ceil((seats * Number(percent[1])) / 100) : 1;
  if (request.people < minPeople) throw invalid(`이 공간은 ${minPeople}명 이상이어야 예약할 수 있습니다.`);

  if (required('manager_chk') === '예비승인필요') {
    throw new SpaceError(
      'MANAGER_REQUIRED',
      '예비승인 담당자를 지정해야 하는 공간입니다. 공간관리시스템에서 직접 신청해 주세요.'
    );
  }
  if (!required('phone1') || !required('email1')) {
    throw new SpaceError('PROFILE_INCOMPLETE', '포털에 휴대전화와 이메일이 등록되어 있어야 예약할 수 있습니다.');
  }
}

export async function reserveSpace(
  request: SpaceReserveRequest,
  fetchPage: SpaceFetchPage,
  progress: SpaceProgress
): Promise<{ reservation: SpaceMyReservation }> {
  const { buildingId, floorId, roomId, date, start, end } = request;
  const formHtml = await fetchPage({
    url: `${SPACE_AVAILABILITY_URL}?bl_id=${buildingId}&fl_id=${floorId}&rm_id=${roomId}&date=${date}`,
  });
  assertSpaceConsent(formHtml);
  if (!formHtml.includes('id="reserveForm"')) {
    throw new SpaceError('SITE_CHANGED', withSiteMessage('공간 예약 양식을 열지 못했습니다.', formHtml));
  }
  assertReservable(formHtml, request);

  const isMine = (r: SpaceMyReservation) =>
    r.roomId === roomId && r.date === date && r.start === start && r.end === end && !isCancelled(r);

  progress.submitted = true;
  const response = await fetchPage({
    url: SPACE_RESERVE_URL,
    // 바로 앞에서 받은 예약 창의 양식을 그대로 쓰고 사용자가 입력하는 칸만 채운다.
    lastPageForm: {
      selector: '#reserveForm',
      fields: {
        date21: date,
        time_start: start,
        time_end: end,
        use_number: String(request.people),
        subject: request.purpose,
        content: request.details,
      },
    },
  });
  const reservation = parseSpaceMyReservations(await fetchPage({ url: SPACE_MY_RESERVATIONS_URL })).find(isMine);
  if (!reservation) {
    throw new SpaceError('NOT_CONFIRMED', withSiteMessage('신청한 예약이 내 예약에 나타나지 않았습니다.', response));
  }
  return { reservation };
}

export async function cancelSpaceReservation(
  reservationId: string,
  studentId: string,
  fetchPage: SpaceFetchPage,
  progress: SpaceProgress
): Promise<{ cancelled: true; reservationId: string }> {
  const find = async () =>
    parseSpaceMyReservations(await fetchPage({ url: SPACE_MY_RESERVATIONS_URL })).find((r) => r.id === reservationId);

  const before = await find();
  if (!before) throw new SpaceError('NOT_FOUND', '내 예약에서 해당 예약을 찾지 못했습니다.');
  if (isCancelled(before)) throw new SpaceError('ALREADY_CANCELLED', '이미 취소된 예약입니다.');

  // 첫 요청은 포털 ID를 묻는 확인 화면만 준다. 취소는 두 번째 요청에서 된다.
  const body = { cancel_text: CANCEL_REASON, max_number: reservationId };
  const confirmPage = await fetchPage({ url: SPACE_CANCEL_URL, body });
  if (readInput(confirmPage, 'id_check') === null) {
    throw new SpaceError('SITE_CHANGED', withSiteMessage('예약 취소 화면을 열지 못했습니다.', confirmPage));
  }
  progress.submitted = true;
  const response = await fetchPage({ url: SPACE_CANCEL_CONFIRM_URL, body: { ...body, id_check: studentId } });
  const after = await find();
  if (after && !isCancelled(after)) {
    throw new SpaceError('NOT_CONFIRMED', withSiteMessage('예약이 취소되지 않았습니다.', response));
  }
  return { cancelled: true, reservationId };
}

export async function getSpaceConsent(fetchPage: SpaceFetchPage): Promise<{ consent: { given: boolean; notice: string } }> {
  const given = isSpaceConsentGiven(await fetchPage({ url: SPACE_MAP_URL }));
  const page = await fetchPage({ url: SPACE_CONSENT_URL });
  const body = page.match(/<body[^>]*>([\s\S]*)/i)?.[1] ?? page;
  return { consent: { given, notice: htmlToText(body.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')) } };
}

export async function giveSpaceConsent(
  fetchPage: SpaceFetchPage,
  progress: SpaceProgress
): Promise<{ consent: { given: true } }> {
  if (isSpaceConsentGiven(await fetchPage({ url: SPACE_MAP_URL }))) return { consent: { given: true } };
  progress.submitted = true;
  const response = await fetchPage({ url: SPACE_CONSENT_SUBMIT_URL, body: { agree: 'Y' } });
  if (!isSpaceConsentGiven(await fetchPage({ url: SPACE_MAP_URL }))) {
    throw new SpaceError('NOT_CONFIRMED', withSiteMessage('개인정보 동의가 반영되지 않았습니다.', response));
  }
  return { consent: { given: true } };
}

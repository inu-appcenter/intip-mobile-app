/**
 * 공간관리(공간예약) 시스템 `fm.inu.ac.kr` 페이지 형식과 포털 SSO.
 *
 * - 포털 바로가기의 "공간관리시스템"을 거쳐야만 세션이 생긴다. 세션이 없으면 로그인
 *   화면이 아니라 HTTP 200 본문에 `java.lang.NullPointerException`이 섞여 온다.
 *   상태 코드로는 실패를 알 수 없어 본문으로 판정한다(`isSpaceSessionMissing`).
 * - SSO URL의 쿼리에는 계정 값이 실린다. 앱에서 조립하지 않고 포털의 링크를 그대로
 *   누르며, 이동 URL은 `redactUrl`로 쿼리를 지운 뒤에만 로그에 남긴다.
 * - 허용하는 요청 목록은 `spaceRequest.ts`, 신청·취소는 `spaceMutations.ts`에 있다.
 */
export const SPACE_HOST = 'fm.inu.ac.kr';
const SPACE_BASE_URL = `https://${SPACE_HOST}/icu`;
export const SPACE_ACTION_PREFIX = 'SPACE:';

export const SPACE_MAP_URL = `${SPACE_BASE_URL}/reserve_map.jsp`;
/** 예약 상세. EUC-KR로 온다. */
export const SPACE_DETAIL_URL = `${SPACE_BASE_URL}/reserve_map_my_reserve.jsp`;
export const SPACE_ROOMS_URL = `${SPACE_BASE_URL}/reserve_map_so.jsp`;
/** 다른 캠퍼스는 건물 선택 없이 캠퍼스 전체 공간이 한 페이지에 온다. */
export const SPACE_MICHUHOL_ROOMS_URL = `${SPACE_BASE_URL}/reserve_map_mi.jsp`;
export const SPACE_JEMULPO_ROOMS_URL = `${SPACE_BASE_URL}/reserve_map_je.jsp`;
/** 예약 창. 여는 것만으로는 신청되지 않으며 주간 빈 시간 계산에만 쓴다. */
export const SPACE_AVAILABILITY_URL = `${SPACE_BASE_URL}/reserve_map_popup.jsp`;
export const SPACE_ROOM_SCHEDULE_URL = `${SPACE_BASE_URL}/reserve_map_status_month.jsp`;
export const SPACE_MY_RESERVATIONS_URL = `${SPACE_BASE_URL}/reserve_cancel_my.jsp`;

export interface SpaceRoom {
  /** 예약 현황 조회에 그대로 쓰는 식별자 */
  buildingId: string;
  floorId: string;
  roomId: string;
  name: string;
  capacity: number | null;
  hours: string;
  closedDays: string;
  approval: string;
  notice: string;
}

export interface SpaceEvent {
  id: string;
  title: string;
  date: string;
  start: string;
  end: string;
  /** 수업 | 예약 */
  type: string;
}

export interface SpaceMyReservation {
  id: string;
  building: string;
  roomId: string;
  roomName: string;
  date: string;
  start: string;
  end: string;
  title: string;
  preliminaryStatus: string;
  finalStatus: string;
  approval: string;
}

export interface SpaceReservationDetail {
  id: string;
  building: string;
  room: string;
  date: string;
  time: string;
  people: string;
  purpose: string;
  details: string;
  status: string;
  preliminaryApprover: string;
  finalApprover: string;
  attachment: string;
  notice: string;
}

/** 공간관리시스템 문서 안에서 실행할 요청 하나 */
export interface SpacePageRequest {
  url: string;
  /** 있으면 urlencoded POST */
  body?: Record<string, string>;
  /** 있으면 직전에 받은 페이지의 양식에 값을 채워 multipart POST */
  lastPageForm?: { selector: string; fields: Record<string, string> };
}
export type SpaceFetchPage = (request: SpacePageRequest) => Promise<string>;

/** 사용자에게 이유를 그대로 보여 줄 수 있는, 결과가 확정된 실패 */
export class SpaceError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? all;
    const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

export function htmlToText(html: string): string {
  // 소스의 줄바꿈은 공백일 뿐이고, 줄은 <br>과 블록 요소에서만 바뀐다.
  return decodeEntities(
    html
      .replace(/\s+/g, ' ')
      .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]*>/g, '')
  )
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** `<td class="label">이름</td><td class="value">값</td>` */
function cellAfterLabel(html: string, label: string): string {
  const m = html.match(new RegExp(`>\\s*${label}\\s*</td>\\s*<td[^>]*>([\\s\\S]*?)</td>`));
  return m ? htmlToText(m[1]) : '';
}

export function parseSpaceRooms(html: string): SpaceRoom[] {
  // 방이 없는 건물도 안내용 room-card가 하나 오므로 예약현황 버튼이 있는 카드만 방으로 본다.
  return html
    .split(/<div[^>]*class="room-card/)
    .slice(1)
    .flatMap((card) => {
      const ids = card.match(/openStatusPopup\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*\)/);
      if (!ids) return [];
      const capacity = cellAfterLabel(card, '수용인원').match(/\d+/);
      return [
        {
          buildingId: ids[1],
          floorId: ids[2],
          roomId: ids[3],
          name: htmlToText(card.match(/<span[^>]*>([\s\S]*?)<\/span>/)?.[1] ?? ''),
          capacity: capacity ? Number(capacity[0]) : null,
          hours: cellAfterLabel(card, '이용시간'),
          closedDays: cellAfterLabel(card, '통제요일'),
          approval: cellAfterLabel(card, '승인필요여부'),
          notice: htmlToText(card.match(/class="notice-scroll"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? ''),
        },
      ];
    });
}

export function parseSpaceEvents(html: string): SpaceEvent[] {
  const m = html.match(/const\s+events\s*=\s*(\[[\s\S]*?\])\s*;\s*(?:\/\/|const\b|let\b|var\b|function\b|<\/script)/);
  if (!m) throw new Error('공간 예약 현황 형식을 해석하지 못했습니다.');
  const rows: Record<string, unknown>[] = JSON.parse(m[1]);
  return rows.map((e) => ({
    id: String(e.auto_number ?? ''),
    title: htmlToText(String(e.event ?? '')),
    date: String(e.date ?? ''),
    start: String(e.start ?? ''),
    end: String(e.end ?? ''),
    type: String(e.reserve_type ?? ''),
  }));
}

export function parseSpaceMyReservations(html: string): SpaceMyReservation[] {
  if (!/mydata\s*=\s*\[/.test(html)) throw new Error('내 공간 예약 형식을 해석하지 못했습니다.');
  return [...html.matchAll(/mydata\[\d+\]\s*=\s*\{((?:'(?:\\.|[^'\\])*'|[^'}])*)\}/g)].map((record) => {
    const row: Record<string, string> = {};
    for (const [, key, value] of record[1].matchAll(/(\w+)\s*:\s*'((?:\\.|[^'\\])*)'/g)) {
      row[key] = htmlToText(value.replace(/\\(.)/g, '$1'));
    }
    // 신청자 이름·전화번호(option1)는 조회에 필요 없으므로 웹으로 넘기지 않는다.
    return {
      id: row.auto_number ?? '',
      building: row.bl_name ?? '',
      roomId: row.rm_id ?? '',
      roomName: row.rm_reserve_name ?? '',
      date: row.date_start ?? '',
      start: row.time_start ?? '',
      end: row.time_end ?? '',
      title: row.event ?? '',
      preliminaryStatus: row.status_manager ?? '',
      finalStatus: row.status ?? '',
      approval: row.reserve_approve ?? '',
    };
  });
}

/**
 * 예약 상세. 이름표 칸 바로 다음 칸이 값이다.
 * 신청자의 이름·연락처·이메일·학번 칸은 웹으로 넘기지 않는다.
 */
export function parseSpaceDetail(html: string): SpaceReservationDetail {
  const cells = [...html.matchAll(/<td\b[^>]*>((?:(?!<td\b|<\/td>)[\s\S])*)<\/td>/gi)].map((m) => htmlToText(m[1]));
  const labels = cells.map((c) => c.replace(/\s+/g, ''));
  const after = (label: string) => {
    const i = labels.indexOf(label);
    return i < 0 ? '' : (cells[i + 1] ?? '');
  };
  const id = after('예약번호').match(/^\d+/)?.[0];
  if (!id) throw new SpaceError('NOT_FOUND', '예약 상세를 찾지 못했습니다.');
  return {
    id,
    building: after('건물명'),
    room: after('실번호(실명)'),
    date: after('일자'),
    time: after('시간'),
    people: after('사용인원'),
    purpose: after('사용목적'),
    details: after('사용내용'),
    status: after('승인상태'),
    preliminaryApprover: after('예비승인자'),
    finalApprover: after('최종승인자'),
    attachment: after('첨부파일'),
    notice: after('주의사항'),
  };
}

/** 세션이 없거나, 상세 페이지처럼 대상이 없을 때 사이트가 내는 NPE */
export class SpaceNpeError extends Error {}

export function isSpaceSessionMissing(html: string): boolean {
  return html.includes('java.lang.NullPointerException');
}

/** SSO 중간 페이지(`/quni/…`)를 지나 실제 서비스 문서에 도착했는지 */
export function isSpaceDocument(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === SPACE_HOST && parsed.pathname.startsWith('/icu/');
  } catch {
    return false;
  }
}

/** 로그용: 계정 값이 실릴 수 있는 쿼리와 해시를 지운다. */
export function redactUrl(url: string): string {
  return url.replace(/[?#].*$/s, '?…');
}

/**
 * 포털 메인에서 "공간관리시스템" 바로가기를 누른다. 포털은 숨은 폼(`mobile_post`)을
 * 새 창으로 제출하는데, 숨은 웹뷰에는 새 창이 없으므로 같은 창으로 돌린다.
 */
export const SPACE_SSO_SCRIPT = `
  (function() {
    if (window.__intipSpaceSso) return;
    window.__intipSpaceSso = true;
    var tries = 0;
    var timer = setInterval(function() {
      var link = Array.prototype.filter.call(document.querySelectorAll('a'), function(a) {
        return (a.textContent || '').indexOf('공간관리시스템') >= 0;
      })[0];
      var form = document.forms['mobile_post'];
      if (link && form) {
        clearInterval(timer);
        window.open = function() { return window; };
        form.submit = function() {
          form.target = '_self';
          HTMLFormElement.prototype.submit.call(form);
        };
        link.click();
      } else if (++tries >= 20) {
        clearInterval(timer);
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'ERROR', message: '포털에서 공간관리시스템 바로가기를 찾지 못했습니다.'
        }));
      }
    }, 500);
  })(); true;
`;

/**
 * 공간관리시스템 문서 안에서 요청 하나를 보내고 본문을 돌려주는 스크립트.
 * 예약 상세는 EUC-KR이라 `res.text()`(항상 UTF-8)로 읽으면 한글이 깨진다.
 */
export function buildSpaceFetchScript(id: number, request: SpacePageRequest): string {
  return `
    (async function() {
      var reply = function(result) {
        result.type = 'SPACE_RESULT';
        result.id = ${id};
        window.ReactNativeWebView.postMessage(JSON.stringify(result));
      };
      try {
        var request = ${JSON.stringify(request)};
        var init = { method: 'GET', credentials: 'include' };
        if (request.lastPageForm) {
          var page = new DOMParser().parseFromString(window.__intipSpaceLastPage || '', 'text/html');
          var form = page.querySelector(request.lastPageForm.selector);
          if (!form) throw new Error('공간 예약 양식을 찾지 못했습니다.');
          var fields = request.lastPageForm.fields;
          Object.keys(fields).forEach(function(name) {
            var inputs = form.querySelectorAll('[name="' + name + '"]');
            if (!inputs.length) throw new Error('공간 예약 양식의 항목이 바뀌었습니다: ' + name);
            inputs.forEach(function(input) { input.value = fields[name]; });
          });
          init.method = 'POST';
          init.body = new FormData(form);
        } else if (request.body) {
          init.method = 'POST';
          init.body = new URLSearchParams(request.body);
        }
        var res = await fetch(request.url, init);
        if (!res.ok) throw new Error('공간관리시스템 요청 실패 (HTTP ' + res.status + ')');
        var type = (res.headers.get('content-type') || '').toLowerCase();
        var charset = type.indexOf('euc-kr') >= 0 ? 'euc-kr' : 'utf-8';
        var html = new TextDecoder(charset).decode(await res.arrayBuffer());
        window.__intipSpaceLastPage = html;
        reply({ data: html });
      } catch (err) {
        reply({ error: err.message });
      }
    })(); true;
  `;
}

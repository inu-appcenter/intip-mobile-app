/**
 * 공간관리시스템에 보낼 수 있는 요청 전부. 여기 없는 경로·메서드·파라미터는 거부한다.
 */
import type { ZodType } from 'zod';
import { parseSpaceAvailability } from './spaceAvailability';
import {
  SPACE_CANCEL_URL,
  SPACE_CONSENT_SUBMIT_URL,
  SPACE_CONSENT_URL,
  SPACE_RESERVE_URL,
  assertSpaceConsent,
  cancelSpaceReservation,
  getSpaceConsent,
  giveSpaceConsent,
  reserveSpace,
  spaceCancelSchema,
  spaceReserveSchema,
  type SpaceProgress,
} from './spaceMutations';
import {
  SPACE_AVAILABILITY_URL,
  SPACE_DETAIL_URL,
  SPACE_JEMULPO_ROOMS_URL,
  SPACE_MICHUHOL_ROOMS_URL,
  SPACE_MY_RESERVATIONS_URL,
  SPACE_ROOMS_URL,
  SPACE_ROOM_SCHEDULE_URL,
  SpaceError,
  SpaceNpeError,
  parseSpaceDetail,
  parseSpaceEvents,
  parseSpaceMyReservations,
  parseSpaceRooms,
  type SpaceFetchPage,
} from './spaceReservation';

export interface ResolvedSpaceRequest {
  /** 진행 중인 같은 요청을 알아보는 키. 로그에 남으므로 사용자가 쓴 글은 넣지 않는다. */
  key: string;
  /** 같은 쓰기가 겹쳐 전송되지 않게 막는 데 쓴다. */
  isWrite?: boolean;
  run: (fetchPage: SpaceFetchPage, progress: SpaceProgress, studentId: string) => Promise<unknown>;
}

interface SpaceRequestInput {
  method?: string;
  url: string;
  params?: Record<string, unknown>;
  body?: unknown;
}

type ParamRules = Record<string, { pattern: RegExp; optional?: boolean }>;

interface SpaceEndpoint {
  params: ParamRules;
  run: (url: string, params: Record<string, string>, fetchPage: SpaceFetchPage) => Promise<unknown>;
}

const ROOM_PARAMS: ParamRules = {
  bl_id: { pattern: /^[\w-]{1,10}$/ },
  fl_id: { pattern: /^[\w-]{1,10}$/ },
  rm_id: { pattern: /^[\w-]{1,20}$/ },
  date: { pattern: /^\d{4}-\d{2}-\d{2}$/, optional: true },
};

const page =
  (parse: (html: string, params: Record<string, string>) => unknown): SpaceEndpoint['run'] =>
  async (url, params, fetchPage) =>
    parse(await fetchPage({ url }), params);
const rooms = page((html) => ({ rooms: parseSpaceRooms(html) }));

const GET_ENDPOINTS = new Map<string, SpaceEndpoint>([
  [SPACE_ROOMS_URL, { params: { building: { pattern: /^\d{2}(?:-\d)?$/ } }, run: rooms }],
  [SPACE_MICHUHOL_ROOMS_URL, { params: {}, run: rooms }],
  [SPACE_JEMULPO_ROOMS_URL, { params: {}, run: rooms }],
  [
    SPACE_AVAILABILITY_URL,
    { params: ROOM_PARAMS, run: page((html, p) => {
        assertSpaceConsent(html);
        return { availability: parseSpaceAvailability(html, p.date) };
      }),
    },
  ],
  [SPACE_ROOM_SCHEDULE_URL, { params: ROOM_PARAMS, run: page((html) => ({ events: parseSpaceEvents(html) })) }],
  [
    SPACE_MY_RESERVATIONS_URL,
    { params: {}, run: page((html) => ({ reservations: parseSpaceMyReservations(html) })) },
  ],
  [
    SPACE_DETAIL_URL,
    {
      params: { auto_number: { pattern: /^\d{1,12}$/ } },
      run: async (url, _params, fetchPage) => {
        try {
          return { reservation: parseSpaceDetail(await fetchPage({ url })) };
        } catch (error) {
          // 세션은 지도 페이지에서 이미 확인됐으므로 여기서의 NPE는 없는 예약번호라는 뜻이다.
          if (error instanceof SpaceNpeError) throw new SpaceError('NOT_FOUND', '예약 상세를 찾지 못했습니다.');
          throw error;
        }
      },
    },
  ],
  [SPACE_CONSENT_URL, { params: {}, run: (_url, _params, fetchPage) => getSpaceConsent(fetchPage) }],
]);

function mutation<T>(
  schema: ZodType<T>,
  build: (body: T) => ResolvedSpaceRequest
): (body: unknown) => ResolvedSpaceRequest | null {
  return (body) => {
    const parsed = schema.safeParse(body);
    return parsed.success ? build(parsed.data) : null;
  };
}

export const SPACE_CONSENT_REQUEST = {
  key: 'consent',
  isWrite: true,
  run: giveSpaceConsent,
} satisfies ResolvedSpaceRequest;

const POST_ENDPOINTS = new Map<string, (body: unknown) => ResolvedSpaceRequest | null>([
  [
    SPACE_RESERVE_URL,
    mutation(spaceReserveSchema, (body) => ({
      key: `reserve:${body.buildingId}/${body.roomId}/${body.date}/${body.start}-${body.end}`,
      isWrite: true,
      run: (fetchPage, progress) => reserveSpace(body, fetchPage, progress),
    })),
  ],
  [
    SPACE_CANCEL_URL,
    mutation(spaceCancelSchema, ({ reservationId }) => ({
      key: `cancel:${reservationId}`,
      isWrite: true,
      run: (fetchPage, progress, studentId) =>
        cancelSpaceReservation(reservationId, studentId, fetchPage, progress),
    })),
  ],
  [SPACE_CONSENT_SUBMIT_URL, () => SPACE_CONSENT_REQUEST],
]);

export function resolveSpaceRequest(request: SpaceRequestInput): ResolvedSpaceRequest | null {
  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const baseUrl = `${parsed.origin}${parsed.pathname}`;
  const given: Record<string, string> = {};
  parsed.searchParams.forEach((value, key) => {
    given[key] = value;
  });
  for (const [key, value] of Object.entries(request.params ?? {})) {
    if (value !== undefined && value !== null) given[key] = String(value);
  }

  const method = (request.method || 'GET').toUpperCase();
  if (method === 'POST') {
    return Object.keys(given).length ? null : (POST_ENDPOINTS.get(baseUrl)?.(request.body) ?? null);
  }
  const endpoint = method === 'GET' ? GET_ENDPOINTS.get(baseUrl) : undefined;
  if (!endpoint) return null;
  if (Object.keys(given).some((key) => !Object.prototype.hasOwnProperty.call(endpoint.params, key))) return null;

  const query: string[] = [];
  for (const [key, rule] of Object.entries(endpoint.params)) {
    const value = given[key];
    if (value === undefined) {
      if (rule.optional) continue;
      return null;
    }
    if (!rule.pattern.test(value)) return null;
    query.push(`${key}=${encodeURIComponent(value)}`);
  }
  const url = query.length ? `${baseUrl}?${query.join('&')}` : baseUrl;
  return { key: url, run: (fetchPage) => endpoint.run(url, given, fetchPage) };
}

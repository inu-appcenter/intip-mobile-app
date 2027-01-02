import {
  createAgentActionExecutor,
  type ClientActionInstruction as CoreClientActionInstruction,
  type ClientActionResult,
} from '@inu-appcenter/inu-action-core';
import { LibraryAuthService } from './libraryAuthService';
import { LmsAuthService } from './lmsAuthService';
import { PortalSecureStore } from './secureStore';
import { AcademicScraperManager } from './AcademicScraperWebView';
import { agentBrowserDriver } from './AgentBrowserWebView';
import { FRESHMAN_AUTH_ACTION_ID } from './freshmanAuth';
import { SPACE_ACTION_PREFIX, SpaceError } from './spaceReservation';
import {
  SPACE_CONSENT_REQUEST,
  resolveSpaceRequest,
  type ResolvedSpaceRequest,
} from './spaceRequest';
import { saveBase64DownloadOrThrow, saveDownloadOrThrow } from '../native/downloads';
import { ScrapeCache, type CachePolicy, type CachedActionResult } from './scrapeCache';

export type { ClientActionResult };

export type ClientActionInstruction = Omit<CoreClientActionInstruction, 'authDomain'> & {
  /** `SPACE`(공간관리시스템)는 공용 코어에 없는 앱 전용 도메인이다. */
  authDomain: CoreClientActionInstruction['authDomain'] | 'SPACE';
  /**
   * 로컬 캐시 사용 방식 (scrapeCache.ts). 기본값은 규칙의 TTL을 따른다.
   * - `network-only`: 당겨서 새로고침처럼 항상 원본을 받는다(받은 값은 캐시에 저장).
   * - `cache-first`: TTL이 지났어도 캐시가 있으면 그걸 쓴다.
   */
  cachePolicy?: CachePolicy;
};

/**
 * 범용 클라이언트 액션 실행 엔진 (Agent Action Executor)
 * @inu-appcenter/inu-action-core 공통 실행기에 INTIP RN 어댑터(히든 웹뷰, SecureStore, 도서관·LMS 인증, 네이티브 다운로드)를 연결합니다.
 */
const executeCoreAction = createAgentActionExecutor({
  driver: AcademicScraperManager,
  credentialStore: PortalSecureStore,
  domainAuthProviders: {
    LIBRARY: LibraryAuthService,
    LMS: LmsAuthService,
  },
  blockedActionIds: new Set([FRESHMAN_AUTH_ACTION_ID]),
  downloader: {
    download: async (url, suggestedFileName) => {
      const parsedHost = new URL(url).hostname.toLowerCase();
      if (parsedHost === 'erp.inu.ac.kr' || parsedHost === 'portal.inu.ac.kr') {
        const creds = await PortalSecureStore.getCredentials();
        if (!creds) {
          throw new Error('포털 로그인이 필요합니다.');
        }
        const { base64 } = await AcademicScraperManager.downloadAuthenticatedFile(creds, url);
        await saveBase64DownloadOrThrow(base64, suggestedFileName);
        return;
      }
      await saveDownloadOrThrow(url, suggestedFileName);
    },
  },
  allowSessionOnlyPortalAuth: false,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 INTIP-Mobile',
  agentBrowser: agentBrowserDriver,
  // 작업 화면 보기: 학생이 넘겨받으면 거절, 진행 문구 갱신, 화면을 보고 있으면 강조 표시를 잠깐 보여 줌
  agentBrowserViewer: {
    isUserInControl: (tabKey) => agentBrowserDriver.isUserInControl(tabKey),
    onProgress: (event) => agentBrowserDriver.handleProgress(event),
    highlightDelayMs: () => agentBrowserDriver.highlightDelayMs(),
  },
});

/** 처리 중인 쓰기. 같은 신청이 두 번 나가지 않게 한다. */
const activeSpaceWrites = new Set<string>();

type SpaceCredentials = NonNullable<Awaited<ReturnType<typeof PortalSecureStore.getCredentials>>>;

async function runSpaceRequest(request: ResolvedSpaceRequest, creds: SpaceCredentials): Promise<unknown> {
  const progress = { submitted: false };
  try {
    const result = await AcademicScraperManager.executeErpAction({
      creds,
      // 스크래퍼는 actionId가 같으면 진행 중인 결과를 재사용하므로 요청 내용까지 넣어 구분한다.
      actionId: `${SPACE_ACTION_PREFIX}${request.key}`,
      spaceTask: (fetchPage) => request.run(fetchPage, progress, creds.studentId),
    });
    return JSON.parse(result);
  } catch (error) {
    if (error instanceof SpaceError || !progress.submitted) throw error;
    throw new SpaceError(
      'RESULT_UNKNOWN',
      request.key === SPACE_CONSENT_REQUEST.key
        ? '개인정보 동의를 제출했지만 반영됐는지 확인하지 못했습니다. 동의 상태를 확인한 뒤 다시 시도해 주세요.'
        : '요청을 보냈지만 결과를 확인하지 못했습니다. 다시 시도하기 전에 내 예약을 확인해 주세요.'
    );
  }
}

/**
 * 동의 전이라 막힌 작업이면 동의를 제출하고 한 번만 다시 한다. 막힌 작업은 아무것도 전송하지 않은 상태다.
 * 개인정보 처리 동의는 웹 UI에서 이미 받았다고 전제하며, 앱은 다시 묻지 않는다.
 */
async function runSpaceRequestWithConsent(request: ResolvedSpaceRequest, creds: SpaceCredentials): Promise<unknown> {
  try {
    return await runSpaceRequest(request, creds);
  } catch (error) {
    if (!(error instanceof SpaceError) || error.code !== 'CONSENT_REQUIRED') throw error;
    await runSpaceRequest(SPACE_CONSENT_REQUEST, creds);
    return runSpaceRequest(request, creds);
  }
}

/**
 * 공간관리시스템 조회·신청·취소. 포털 SSO를 거친 숨김 웹뷰에서 실행한다.
 * 신청·취소·동의의 사용자 확인은 요청하는 웹 UI의 몫이고, 앱은 받은 요청을 바로 전송한다.
 */
async function executeSpaceAction(instruction: ClientActionInstruction): Promise<ClientActionResult> {
  const { actionId } = instruction;
  const fail = (errorCode: string, errorMessage: string) => ({ actionId, success: false, errorCode, errorMessage });

  const resolved = resolveSpaceRequest(instruction.request);
  if (!resolved) return fail('UNAUTHORIZED_TARGET', '허용되지 않은 공간관리시스템 요청입니다.');
  const creds = await PortalSecureStore.getCredentials();
  if (!creds) return fail('AUTH_REQUIRED', '인천대학교 포털 계정 연동이 필요합니다.');

  if (resolved.isWrite) {
    if (activeSpaceWrites.has(resolved.key)) return fail('IN_PROGRESS', '같은 요청을 이미 처리하고 있습니다.');
    activeSpaceWrites.add(resolved.key);
  }
  try {
    return { actionId, success: true, statusCode: 200, data: await runSpaceRequestWithConsent(resolved, creds) };
  } catch (error: any) {
    if (error instanceof SpaceError) return fail(error.code, error.message);
    return fail('NETWORK_EXCEPTION', error?.message || '공간관리시스템 요청 중 오류가 발생했습니다.');
  } finally {
    if (resolved.isWrite) activeSpaceWrites.delete(resolved.key);
  }
}

/** 캐시 없이 실제 요청을 수행한다. */
export async function executeAgentActionUncached(instruction: ClientActionInstruction): Promise<ClientActionResult> {
  if (instruction.authDomain === 'SPACE') return executeSpaceAction(instruction);
  return executeCoreAction(instruction as CoreClientActionInstruction);
}

/**
 * 캐시 가치가 높은 GET(LMS 마감 일정·강좌 정보, 도서관 내 예약 등)은 로컬 캐시를 거친다.
 */
export async function executeAgentAction(
  instruction: ClientActionInstruction,
  opts: { cachePolicy?: CachePolicy } = {}
): Promise<CachedActionResult> {
  // 신입생 인증은 캐시/무효화 경로를 타지 않고 바로 거부되게 한다.
  if (instruction.actionId === FRESHMAN_AUTH_ACTION_ID) return executeAgentActionUncached(instruction);
  const policy = opts.cachePolicy ?? instruction.cachePolicy ?? 'default';
  return ScrapeCache.run(instruction, executeAgentActionUncached, policy);
}

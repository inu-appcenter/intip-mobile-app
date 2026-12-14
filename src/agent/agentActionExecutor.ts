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
import { saveBase64DownloadOrThrow, saveDownloadOrThrow } from '../native/downloads';
import { ScrapeCache, type CachePolicy, type CachedActionResult } from './scrapeCache';

export type { ClientActionResult };

export type ClientActionInstruction = CoreClientActionInstruction & {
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
/** 캐시 없이 실제 요청을 수행한다. */
export const executeAgentActionUncached = createAgentActionExecutor({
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

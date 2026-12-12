import {
  createAgentActionExecutor,
  type ClientActionInstruction,
  type ClientActionResult,
} from '@inu-appcenter/inu-action-core';
import { LibraryAuthService } from './libraryAuthService';
import { LmsAuthService } from './lmsAuthService';
import { PortalSecureStore } from './secureStore';
import { AcademicScraperManager } from './AcademicScraperWebView';
import { agentBrowserDriver } from './AgentBrowserWebView';
import { FRESHMAN_AUTH_ACTION_ID } from './freshmanAuth';
import { saveBase64DownloadOrThrow, saveDownloadOrThrow } from '../native/downloads';

export type { ClientActionInstruction, ClientActionResult };

/**
 * 범용 클라이언트 액션 실행 엔진 (Agent Action Executor)
 * @inu-appcenter/inu-action-core 공통 실행기에 INTIP RN 어댑터(히든 웹뷰, SecureStore, 도서관·LMS 인증, 네이티브 다운로드)를 연결합니다.
 */
export const executeAgentAction = createAgentActionExecutor({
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

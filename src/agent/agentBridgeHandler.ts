import { Linking } from 'react-native';
import { router } from 'expo-router';
import { AGENT_BROWSER_CAPABILITIES, AGENT_BROWSER_VIEWER_CAPABILITY } from '@inu-appcenter/inu-action-core';
import { agentBrowserDriver } from './AgentBrowserWebView';
import { PortalSecureStore } from './secureStore';
import { fetchAcademicInfoLocally } from './academicWorker';
import { LibraryAuthService } from './libraryAuthService';
import { LmsAuthService } from './lmsAuthService';
import { executeAgentAction } from './agentActionExecutor';
import { LocalWatchManager } from './localWatchManager';
import { LibraryOngoingService } from '../library/libraryOngoingService';
import { parseLibraryTime } from '../library/seatSession';
import { LmsOngoingService } from '../lms/lmsOngoingService';
import { AcademicScraperManager } from './AcademicScraperWebView';
import { FRESHMAN_AUTH_ACTION_ID, freshmanAuthRequestSchema } from './freshmanAuth';
import { ScrapeCache } from './scrapeCache';
import { DeadlineReminderScheduler } from '../reminders/deadlineReminderScheduler';
import {
  getOsNotificationPermissionStatus,
  openOsNotificationSettings,
} from '../native/permissions';

export interface AgentBridgeResponse {
  type: string;
  requestId?: string;
  success: boolean;
  data?: any;
  errorCode?: string;
  errorMessage?: string;
  /** 로컬 캐시에서 응답했는지 (scrapeCache.ts). 웹은 `stale`이면 "마지막 업데이트" 표시 가능 */
  cache?: { hit: boolean; stale: boolean; cachedAt: number; rule: string };
}

/**
 * AI 에이전트 관련 브릿지 메시지 핸들러
 * 메시지가 에이전트 액션인 경우 처리 후 true 반환, 아니면 false 반환
 */
/** 웹(에이전트 화면)에 알리는 작업 화면 상태. 화면 자체가 아니라 상태만 보낸다. */
export function toWebViewerState(
  state: ReturnType<typeof agentBrowserDriver.getViewerState>,
  fallbackTaskId?: string,
) {
  return {
    taskId: state.taskId || fallbackTaskId || '',
    visible: state.visible,
    controller: state.controller,
    url: state.url,
    title: state.title,
    step: state.step,
    closed: state.closed || (Boolean(fallbackTaskId) && state.taskId !== fallbackTaskId),
  };
}

export async function handleAgentBridgeMessage(
  raw: string,
  sendResponse: (res: AgentBridgeResponse) => void
): Promise<boolean> {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }

  if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
    return false;
  }

  const { type, payload } = parsed;
  const targetRequestId = parsed.requestId || payload?.instruction?.actionId;

  // 모든 응답에 요청 고유 ID(requestId)를 동기화하여 다중 비동기 브릿지 호출 시 충돌/혼선 방지
  const sendWrappedResponse = (res: AgentBridgeResponse) => {
    sendResponse({
      ...res,
      ...(targetRequestId ? { requestId: targetRequestId } : {}),
    });
  };

  switch (type) {
    case 'requestFreshmanAuth': {
      // 수험번호/성명/생년월일은 민감 정보: 로그/에러 메시지에 값을 싣지 않는다.
      const validated = freshmanAuthRequestSchema.safeParse(payload);
      if (!validated.success) {
        sendWrappedResponse({
          type: 'requestFreshmanAuthResult',
          success: false,
          errorCode: 'INVALID_REQUEST',
          errorMessage: '수험번호, 성명, 생년월일(8자리) 형식이 올바르지 않습니다.',
        });
        return true;
      }
      const { examNo, name, birthDate } = validated.data;

      try {
        const rawResult = await AcademicScraperManager.executeErpAction({
          creds: { studentId: examNo, password: '' },
          actionId: FRESHMAN_AUTH_ACTION_ID,
          target: { params: { examNo, name, birthDate } },
        });

        sendWrappedResponse({
          type: 'requestFreshmanAuthResult',
          success: true,
          data: JSON.parse(rawResult),
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'requestFreshmanAuthResult',
          success: false,
          errorMessage: err?.message || '신입생 전산망 인증 중 오류가 발생했습니다.',
        });
      }
      return true;
    }
    case 'checkPortalAccount': {
      try {
        const creds = await PortalSecureStore.getCredentials();
        sendWrappedResponse({
          type: 'checkPortalAccountResult',
          success: true,
          data: {
            linked: creds !== null,
            studentId: creds?.studentId || '',
            capabilities: [...AGENT_BROWSER_CAPABILITIES, AGENT_BROWSER_VIEWER_CAPABILITY],
          },
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'checkPortalAccountResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'getAgentCapabilities': {
      sendWrappedResponse({
        type: 'getAgentCapabilitiesResult',
        success: true,
        data: { capabilities: [...AGENT_BROWSER_CAPABILITIES, AGENT_BROWSER_VIEWER_CAPABILITY] },
      });
      return true;
    }

    case 'agentBrowserViewer': {
      // 에이전트 작업 화면 보기·넘겨받기. 화면은 앱 안에서만 보여 주고 상태만 웹에 알린다.
      const cmd = (payload || {}) as { action?: string; taskId?: string; controller?: string; ref?: string; label?: string };
      const taskId = typeof cmd.taskId === 'string' ? cmd.taskId : '';
      let ok = false;
      if (cmd.action === 'show') ok = agentBrowserDriver.showViewer(taskId, true);
      else if (cmd.action === 'hide') {
        agentBrowserDriver.hideViewer();
        ok = true;
      } else if (cmd.action === 'control' && (cmd.controller === 'user' || cmd.controller === 'agent')) {
        ok = agentBrowserDriver.setController(taskId, cmd.controller);
      } else if (cmd.action === 'highlight' && typeof cmd.ref === 'string') {
        ok = await agentBrowserDriver.highlight(taskId, cmd.ref, typeof cmd.label === 'string' ? cmd.label : undefined);
      }
      sendWrappedResponse({
        type: 'agentBrowserViewerResult',
        success: ok,
        data: { state: toWebViewerState(agentBrowserDriver.getViewerState(), taskId) },
        ...(ok ? {} : { errorCode: 'NO_AGENT_PAGE', errorMessage: '이 작업의 화면이 열려 있지 않습니다.' }),
      });
      return true;
    }

    case 'savePortalAccount': {
      try {
        const { studentId, password } = payload || {};
        const prev = await PortalSecureStore.getCredentials().catch(() => null);
        if (prev?.studentId && prev.studentId !== studentId) {
          // 다른 학번으로 바꿨다면 이전 사람의 캐시·예약 알림을 남기지 않는다.
          await ScrapeCache.clearAll().catch(() => {});
          await DeadlineReminderScheduler.cancelAll().catch(() => {});
        }
        await PortalSecureStore.saveCredentials({ studentId, password });
        // 백그라운드에서 LMS 및 도서관 토큰도 즉시 선발급 시도 (1회 등록으로 올패스 연동)
        LmsAuthService.login({ username: studentId, password }).catch(() => {});
        LibraryAuthService.login({ loginId: studentId, password }).catch(() => {});
        sendWrappedResponse({
          type: 'savePortalAccountResult',
          success: true,
          data: { linked: true },
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'savePortalAccountResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'deletePortalAccount': {
      try {
        await PortalSecureStore.clearCredentials();
        await LmsAuthService.clear().catch(() => {});
        await LibraryAuthService.clear().catch(() => {});
        // 연동 해제 후 이전 계정의 과제·예약 정보와 예약된 알림이 남지 않게 한다.
        await ScrapeCache.clearAll().catch(() => {});
        await DeadlineReminderScheduler.cancelAll().catch(() => {});
        sendWrappedResponse({
          type: 'deletePortalAccountResult',
          success: true,
          data: { linked: false },
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'deletePortalAccountResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'fetchAcademicInfo': {
      try {
        const result = await fetchAcademicInfoLocally();
        sendWrappedResponse({
          type: 'fetchAcademicInfoResult',
          success: result.success,
          data: result.rawSsv ? { rawSsv: result.rawSsv } : undefined,
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'fetchAcademicInfoResult',
          success: false,
          errorCode: 'NETWORK_ERROR',
          errorMessage: err?.message || '학적 정보 조회 실패',
        });
      }
      return true;
    }

    case 'saveLibraryAccount': {
      try {
        const { loginId, password } = payload || {};
        const prevLib = await LibraryAuthService.getCredentials().catch(() => null);
        if (prevLib?.loginId && prevLib.loginId !== loginId) {
          await ScrapeCache.clearDomain('LIBRARY').catch(() => {});
        }
        const loginRes = await LibraryAuthService.login({ loginId, password });
        sendWrappedResponse({
          type: 'saveLibraryAccountResult',
          success: loginRes.success,
          data: loginRes.user,
          errorMessage: loginRes.errorMessage,
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'saveLibraryAccountResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'checkLibraryAccount': {
      try {
        let token = await LibraryAuthService.getToken();
        if (!token) {
          const autoLogin = await LibraryAuthService.login();
          if (autoLogin.success) {
            token = autoLogin.token || null;
          }
        }
        const user = await LibraryAuthService.getUserInfo();
        sendWrappedResponse({
          type: 'checkLibraryAccountResult',
          success: true,
          data: { linked: Boolean(token), user },
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'checkLibraryAccountResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'saveLmsAccount': {
      try {
        const { username, password } = payload || {};
        const prevLms = await LmsAuthService.getCredentials().catch(() => null);
        if (prevLms?.username && prevLms.username !== username) {
          await ScrapeCache.clearDomain('LMS').catch(() => {});
        }
        const loginRes = await LmsAuthService.login({ username, password });
        sendWrappedResponse({
          type: 'saveLmsAccountResult',
          success: loginRes.success,
          data: loginRes.user,
          errorMessage: loginRes.errorMessage,
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'saveLmsAccountResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'checkLmsAccount': {
      try {
        let token = await LmsAuthService.getToken();
        if (!token) {
          const autoLogin = await LmsAuthService.login();
          if (autoLogin.success) {
            token = autoLogin.token || null;
          }
        }
        const user = await LmsAuthService.getUserInfo();
        sendWrappedResponse({
          type: 'checkLmsAccountResult',
          success: true,
          data: { linked: Boolean(token), user },
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'checkLmsAccountResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'executeAgentAction': {
      try {
        const instruction = payload?.instruction;
        if (!instruction) {
          throw new Error('instruction 파라미터가 누락되었습니다.');
        }
        const actionResult = await executeAgentAction(instruction);
        sendWrappedResponse({
          type: 'executeAgentActionResult',
          success: actionResult.success,
          data: actionResult.data !== undefined ? actionResult.data : actionResult,
          errorCode: actionResult.errorCode,
          errorMessage: actionResult.errorMessage,
          ...(actionResult.cache ? { cache: actionResult.cache } : {}),
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'executeAgentActionResult',
          success: false,
          errorCode: 'EXECUTION_ERROR',
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'getDeadlineReminderSettings': {
      try {
        sendWrappedResponse({
          type: 'getDeadlineReminderSettingsResult',
          success: true,
          // exactAlarmAllowed=false(Android)면 알림이 최대 1시간 늦을 수 있다 → openExactAlarmSettings 안내
          data: await DeadlineReminderScheduler.getStatus(),
        });
      } catch (err: any) {
        sendWrappedResponse({ type: 'getDeadlineReminderSettingsResult', success: false, errorMessage: err?.message });
      }
      return true;
    }

    case 'saveDeadlineReminderSettings': {
      try {
        const settings = await DeadlineReminderScheduler.saveSettings(payload || {});
        sendWrappedResponse({ type: 'saveDeadlineReminderSettingsResult', success: true, data: settings });
      } catch (err: any) {
        sendWrappedResponse({ type: 'saveDeadlineReminderSettingsResult', success: false, errorMessage: err?.message });
      }
      return true;
    }

    case 'openExactAlarmSettings': {
      try {
        await DeadlineReminderScheduler.openExactAlarmSettings();
        sendWrappedResponse({ type: 'openExactAlarmSettingsResult', success: true });
      } catch (err: any) {
        sendWrappedResponse({ type: 'openExactAlarmSettingsResult', success: false, errorMessage: err?.message });
      }
      return true;
    }

    case 'getOsNotificationPermission': {
      try {
        sendWrappedResponse({
          type: 'getOsNotificationPermissionResult',
          success: true,
          data: await getOsNotificationPermissionStatus(),
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'getOsNotificationPermissionResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'openOsNotificationSettings': {
      try {
        await openOsNotificationSettings();
        sendWrappedResponse({ type: 'openOsNotificationSettingsResult', success: true });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'openOsNotificationSettingsResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'refreshDeadlineReminders': {
      try {
        // 웹의 "새로고침" 등: 캐시를 건너뛰고 원본을 받아 알림을 다시 맞춘다.
        await DeadlineReminderScheduler.refresh({ force: Boolean(payload?.force) });
        sendWrappedResponse({ type: 'refreshDeadlineRemindersResult', success: true });
      } catch (err: any) {
        sendWrappedResponse({ type: 'refreshDeadlineRemindersResult', success: false, errorMessage: err?.message });
      }
      return true;
    }

    case 'getLocalWatchJobs': {
      try {
        const jobs = await LocalWatchManager.getJobs();
        sendWrappedResponse({
          type: 'getLocalWatchJobsResult',
          success: true,
          data: jobs,
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'getLocalWatchJobsResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'registerLocalWatchJob': {
      try {
        const { watchType, roomId, roomName, hopeDate, targetHour, durationMinutes, seatName, seatNo, seatId, endTime } = payload || {};
        let job;
        if (watchType === 'STUDY_ROOM_SNIPER') {
          if (!roomId || !targetHour) {
            throw new Error('roomId 및 targetHour 파라미터가 필요합니다.');
          }
          job = await LocalWatchManager.registerStudyRoomSniper({
            roomId: Number(roomId),
            roomName: roomName || `${roomId}호`,
            hopeDate: hopeDate || new Date().toISOString().split('T')[0],
            targetHour: Number(targetHour),
            durationMinutes: durationMinutes ? Number(durationMinutes) : 60,
          });
        } else if (watchType === 'SPECIFIC_SEAT_SNIPER') {
          if (!roomId || (!seatNo && !seatId)) {
            throw new Error('roomId 및 seatNo(또는 seatId) 파라미터가 필요합니다.');
          }
          job = await LocalWatchManager.registerSpecificSeatSniper({
            roomId: Number(roomId),
            roomName: roomName || `${roomId}번 열람실`,
            seatId: seatId ? Number(seatId) : undefined,
            seatNo: String(seatNo || seatId),
            durationMinutes: durationMinutes ? Number(durationMinutes) : 90,
          });
        } else if (watchType === 'ROOM_ANY_SEAT') {
          if (!roomId) {
            throw new Error('roomId 파라미터가 필요합니다.');
          }
          job = await LocalWatchManager.registerRoomAnySeat({
            roomId: Number(roomId),
            roomName: roomName || `${roomId}번 열람실`,
            durationMinutes: durationMinutes ? Number(durationMinutes) : 120,
          });
        } else if (watchType === 'SEAT_EXPIRATION') {
          if (!seatName || !endTime) {
            throw new Error('seatName 및 endTime 파라미터가 필요합니다.');
          }
          job = await LocalWatchManager.registerSeatExpirationReminder({
            seatName,
            endTime,
          });
        } else if (watchType === 'ASSIGNMENT_REMINDER') {
          if (!seatName || !endTime) {
            throw new Error('assignmentName 및 dueTime 파라미터가 필요합니다.');
          }
          job = await LocalWatchManager.registerAssignmentReminder({
            assignmentName: seatName,
            dueTime: endTime,
          });
        } else {
          throw new Error(`지원하지 않는 로컬 감시 타입입니다: ${watchType}`);
        }

        sendWrappedResponse({
          type: 'registerLocalWatchJobResult',
          success: true,
          data: job,
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'registerLocalWatchJobResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'cancelLocalWatchJob': {
      try {
        const { id } = payload || {};
        if (!id) {
          throw new Error('job id가 필요합니다.');
        }
        const cancelled = await LocalWatchManager.cancelJob(id);
        sendWrappedResponse({
          type: 'cancelLocalWatchJobResult',
          success: cancelled,
          data: { id, cancelled },
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'cancelLocalWatchJobResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'startLibrarySeatSession': {
      try {
        const { seatId, seatNo, roomName, roomId, startTime, endTime, totalMinutes } = payload || {};
        if (!seatNo || !endTime) {
          throw new Error('seatNo 및 endTime 파라미터가 필요합니다.');
        }
        await LibraryOngoingService.renderActiveSeatSession({
          seatId: seatId ? Number(seatId) : undefined,
          seatNo: String(seatNo),
          roomName: roomName || '열람실',
          roomId: roomId ? Number(roomId) : undefined,
          // 도서관 시각은 시간대 없는 KST 문자열("2026-12-11 18:00:00")로 온다. 시작 시각이 없으면 서비스가 정한다.
          startTime: startTime ? parseLibraryTime(startTime) : undefined,
          endTime: parseLibraryTime(endTime),
          totalMinutes: totalMinutes ? Number(totalMinutes) : undefined,
        });
        sendWrappedResponse({
          type: 'startLibrarySeatSessionResult',
          success: true,
          data: { seatNo, roomName },
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'startLibrarySeatSessionResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'cancelLibrarySeatSession': {
      try {
        await LibraryOngoingService.cancelActiveSeatSession();
        sendWrappedResponse({
          type: 'cancelLibrarySeatSessionResult',
          success: true,
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'cancelLibrarySeatSessionResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'startLmsDeadlineOngoing': {
      try {
        const { courseName, itemName, dueTime } = payload || {};
        if (!itemName || !dueTime) {
          throw new Error('itemName 및 dueTime 파라미터가 필요합니다.');
        }
        const assignmentName = courseName ? `[${courseName}] ${itemName}` : String(itemName);
        const job = await LocalWatchManager.registerAssignmentReminder({
          assignmentName,
          dueTime: String(dueTime),
        });
        sendWrappedResponse({
          type: 'startLmsDeadlineOngoingResult',
          success: true,
          data: { itemName, jobId: job.id },
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'startLmsDeadlineOngoingResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'cancelLmsDeadlineOngoing': {
      try {
        await LmsOngoingService.cancel();
        sendWrappedResponse({
          type: 'cancelLmsDeadlineOngoingResult',
          success: true,
        });
      } catch (err: any) {
        sendWrappedResponse({
          type: 'cancelLmsDeadlineOngoingResult',
          success: false,
          errorMessage: err?.message,
        });
      }
      return true;
    }

    case 'openUrl':
    case 'OPEN_URL':
    case 'NAVIGATE': {
      const targetUrl = payload?.url || parsed?.url || payload?.path || parsed?.path;
      if (typeof targetUrl === 'string' && targetUrl.trim()) {
        const cleanUrl = targetUrl.trim();
        console.log('[agentBridgeHandler] Handling navigation/openUrl:', cleanUrl);
        try {
          if (cleanUrl.startsWith('tel:') || cleanUrl.startsWith('mailto:')) {
            await Linking.openURL(cleanUrl);
          } else if (cleanUrl.startsWith('http://') || cleanUrl.startsWith('https://')) {
            await Linking.openURL(cleanUrl);
          } else {
            router.push(cleanUrl as any);
          }
          sendWrappedResponse({
            type: `${type}Result`,
            success: true,
            data: { url: cleanUrl },
          });
        } catch (err: any) {
          console.warn('[agentBridgeHandler] Failed to open URL:', cleanUrl, err);
          sendWrappedResponse({
            type: `${type}Result`,
            success: false,
            errorMessage: err?.message || '링크 이동 실패',
          });
        }
      }
      return true;
    }

    default:
      return false;
  }
}

/**
 * OTA(EAS Update) 자동 적용.
 *
 * 사용자에게 묻지 않고 새 번들을 받아 적용한다. 적용 시점만 고른다.
 *  - 실행 직후, 스플래시가 떠 있는 동안 받아지면 스플래시에 진행 문구를 띄우고 바로 다시 시작한다.
 *    실행 직후의 확인·다운로드는 expo-updates 네이티브가 스스로 하므로(checkAutomatically 기본값
 *    ON_LOAD) JS는 그 진행 상태를 따라가기만 한다(followNativeStartup).
 *  - 늦게 받아지면 사용 중에는 건드리지 않고, 앱이 백그라운드에 오래(RESUME_APPLY_MIN_BACKGROUND_MS)
 *    있다가 돌아올 때 다시 시작한다. 짧은 이탈은 건드리지 않는다: Android는 파일 선택 창·카메라·
 *    권한 요청 창이 떠도 background가 되므로, 사진을 첨부하고 돌아온 순간 쓰던 글이 날아갈 수 있다.
 *    그 전에 앱을 완전히 끄면 expo-updates 기본 동작대로 다음 실행 때 적용된다.
 *  - 포털 스크레이핑이나 에이전트 브라우저 작업처럼 끊기면 안 되는 작업 중에는 다시 시작을 미룬다.
 *
 * 다시 시작하면 JS 메모리가 모두 사라지므로, 적용 직전 상태를 SecureStore에 남겼다가
 * 다음 실행에서 성공 여부를 판정하고, 적용된 실행에서는 완료 토스트를 띄운다.
 */
import * as SecureStore from 'expo-secure-store';
import * as Updates from 'expo-updates';
import { useSyncExternalStore } from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';

import { SPLASH_BACKGROUND } from '../theme';

/** 실행 후 이 시간까지는 업데이트 확인이 끝나기를 기다리며 스플래시를 붙잡는다. */
export const LAUNCH_HOLD_WINDOW_MS = 3000;
/** 스플래시를 붙잡고 다운로드를 기다리는 최대 시간. 넘기면 스플래시를 풀고 다음 복귀 때 적용한다. */
export const LAUNCH_DOWNLOAD_BUDGET_MS = 8000;
/**
 * 받아 둔 업데이트를 복귀 시 적용하려면 이 시간 이상 백그라운드에 있어야 한다.
 * 다른 앱에 잠깐 다녀오거나 파일 선택 창·카메라에서 돌아온 경우(Android)는 사용 흐름이
 * 이어지므로 다시 시작하지 않는다.
 */
export const RESUME_APPLY_MIN_BACKGROUND_MS = 5 * 60 * 1000;
/** 앱 복귀 시 업데이트를 다시 확인하는 최소 간격. */
export const RESUME_CHECK_INTERVAL_MS = 30 * 60 * 1000;

const PENDING_APPLY_KEY = 'intip.ota.pendingApply';
const LAST_UPDATE_ID_KEY = 'intip.ota.lastUpdateId';

export type OtaPhase = 'idle' | 'checking' | 'downloading' | 'applying';
export type ApplyTrigger = 'launch' | 'resume' | 'cold_start';

export type OtaSnapshot = {
  phase: OtaPhase;
  /** 실행 직후 받은 업데이트를 바로 적용하려고 스플래시를 붙잡아 두는 중. */
  holdingSplash: boolean;
  /** 실행 화면(스플래시)이 걷혔다. */
  launchRevealed: boolean;
  /** 이번 실행이 방금 적용된 새 번들이다. 완료 토스트를 한 번 띄운다. */
  justUpdated: boolean;
};

type ReadyUpdate = {
  toUpdateId: string | null;
  rollBackToEmbedded: boolean;
  downloadMs: number;
};

type PendingApplyRecord = {
  fromUpdateId: string | null;
  toUpdateId: string | null;
  rollBackToEmbedded: boolean;
  trigger: ApplyTrigger;
  downloadMs: number;
};

const INITIAL_SNAPSHOT: OtaSnapshot = {
  phase: 'idle',
  holdingSplash: false,
  launchRevealed: false,
  justUpdated: false,
};

let snapshot: OtaSnapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();

let started = false;
let launchedAt = 0;
let lastCheckAt = 0;
let readyUpdate: ReadyUpdate | null = null;
let nativeStateSub: { remove: () => void } | null = null;
/** 직전 실행에서 적용하지 못한 업데이트. 실행 직후 다시 걸면 재시작이 반복될 수 있어 건너뛴다. */
let failedApplyUpdateId: string | null = null;
/** 이번 실행에서는 실행 직후 적용을 하지 않는다(알림·공유로 켠 경우). */
let launchApplyDeferred = false;
let releaseSplashTimer: ReturnType<typeof setTimeout> | null = null;
/** 마지막으로 background가 된 시각. 포그라운드에 있으면 null. */
let backgroundedAt: number | null = null;
let appStateSub: { remove: () => void } | null = null;
const reloadBlockers = new Set<() => boolean>();

/** 개발 빌드(development 채널)에서만 OTA 판단 과정을 logcat/콘솔에 남긴다. */
function otaDebug(message: string, data?: Record<string, unknown>): void {
  if (Updates.channel !== 'development') return;
  console.log(`[ota] ${message}`, data ? JSON.stringify(data) : '');
}

// ---------------------------------------------------------------------------
// 상태 구독 (UI)
// ---------------------------------------------------------------------------

function setSnapshot(patch: Partial<OtaSnapshot>): void {
  const next = { ...snapshot, ...patch };
  if (
    next.phase === snapshot.phase &&
    next.holdingSplash === snapshot.holdingSplash &&
    next.launchRevealed === snapshot.launchRevealed &&
    next.justUpdated === snapshot.justUpdated
  ) {
    return;
  }
  snapshot = next;
  listeners.forEach((listener) => listener());
}

export function getOtaSnapshot(): OtaSnapshot {
  return snapshot;
}

export function subscribeOta(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useOtaSnapshot(): OtaSnapshot {
  return useSyncExternalStore(subscribeOta, getOtaSnapshot, getOtaSnapshot);
}

/** 실행 화면이 걷혔다. 붙잡고 있던 스플래시도 놓는다. */
export function markLaunchRevealed(): void {
  otaDebug('launch revealed', { holdingSplash: snapshot.holdingSplash, phase: snapshot.phase });
  setSnapshot({ launchRevealed: true, holdingSplash: false });
}

/**
 * 알림이나 공유로 앱을 켰다. 그 정보는 한 번 읽으면 사라져서, 바로 다시 시작하면 열려던 화면 대신
 * 홈이 뜬다. 업데이트는 받아만 두고 다음 복귀나 다음 실행 때 적용한다.
 */
export function deferLaunchApply(): void {
  if (snapshot.launchRevealed || snapshot.phase === 'applying') return;
  launchApplyDeferred = true;
  otaDebug('launch apply deferred (intent)');
  clearReleaseSplashTimer();
  setSnapshot({ holdingSplash: false });
}

/** 완료 토스트를 띄웠다. */
export function consumeJustUpdated(): void {
  setSnapshot({ justUpdated: false });
}

/**
 * true를 돌려주는 동안에는 다시 시작하지 않도록 블로커를 등록한다(예: 포털 스크레이핑, 에이전트 작업).
 * 반환된 함수를 호출하면 등록을 해제한다.
 */
export function registerOtaReloadBlocker(blocker: () => boolean): () => void {
  reloadBlockers.add(blocker);
  return () => {
    reloadBlockers.delete(blocker);
  };
}

function isReloadBlocked(): boolean {
  for (const blocker of reloadBlockers) {
    try {
      if (blocker()) return true;
    } catch (error) {
      console.warn('[ota] reload blocker threw', error);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 업데이트 흐름
// ---------------------------------------------------------------------------

function isOtaSupported(): boolean {
  return Platform.OS !== 'web' && !__DEV__ && Updates.isEnabled;
}

function errorMessage(error: unknown): string {
  // 네이티브 상태에 담긴 오류는 Error가 아니라 { message } 객체로 온다.
  const message = (error as { message?: unknown } | null | undefined)?.message;
  if (typeof message === 'string') return message;
  return String(error ?? 'unknown');
}

function manifestId(manifest: unknown): string | null {
  const id = (manifest as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id : null;
}

function clearReleaseSplashTimer(): void {
  if (releaseSplashTimer) {
    clearTimeout(releaseSplashTimer);
    releaseSplashTimer = null;
  }
}

async function readPendingApply(): Promise<PendingApplyRecord | null> {
  try {
    const raw = await SecureStore.getItemAsync(PENDING_APPLY_KEY);
    if (!raw) return null;
    await SecureStore.deleteItemAsync(PENDING_APPLY_KEY);
    const parsed = JSON.parse(raw) as PendingApplyRecord;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    console.warn('[ota] pending apply read failed', error);
    return null;
  }
}

/** 직전 실행에서 적용을 걸었는지, 또는 기본 동작으로 새 번들이 실행됐는지 판정한다. */
async function reconcileLaunch(): Promise<void> {
  const current = Updates.updateId ?? null;
  const pending = await readPendingApply();

  let lastUpdateId: string | null = null;
  try {
    lastUpdateId = await SecureStore.getItemAsync(LAST_UPDATE_ID_KEY);
    if (current) await SecureStore.setItemAsync(LAST_UPDATE_ID_KEY, current);
  } catch (error) {
    console.warn('[ota] last update id access failed', error);
  }

  if (pending) {
    const applied = pending.rollBackToEmbedded
      ? Updates.isEmbeddedLaunch
      : current !== null && current === pending.toUpdateId;
    if (applied) {
      setSnapshot({ justUpdated: true });
    } else {
      failedApplyUpdateId = pending.toUpdateId;
      console.warn('[ota] apply failed after reload', {
        fromUpdateId: pending.fromUpdateId,
        toUpdateId: pending.toUpdateId,
        runningUpdateId: current,
        trigger: pending.trigger,
        emergencyLaunch: Updates.isEmergencyLaunch,
        reason: Updates.emergencyLaunchReason ?? '다시 시작 후 새 번들이 실행되지 않음',
      });
    }
    return;
  }

  // 적용을 걸지 않았는데 번들이 바뀌었다: 이전 실행에서 expo-updates가 받아 두었다가
  // 이번 콜드 스타트에 적용한 경우. 스토어 업데이트(내장 번들 실행)는 OTA가 아니므로 제외한다.
  if (
    lastUpdateId &&
    current &&
    lastUpdateId !== current &&
    !Updates.isEmbeddedLaunch &&
    !Updates.isEmergencyLaunch
  ) {
    setSnapshot({ justUpdated: true });
  }
}

/** 스플래시를 ms 동안 붙잡는다. 이미 걷혔거나 적용을 미룬 실행이면 붙잡지 않는다. */
function holdSplashFor(ms: number): void {
  clearReleaseSplashTimer();
  otaDebug('hold splash', { ms, launchRevealed: snapshot.launchRevealed, launchApplyDeferred });
  if (snapshot.launchRevealed || launchApplyDeferred || ms <= 0) {
    setSnapshot({ holdingSplash: false });
    return;
  }
  setSnapshot({ holdingSplash: true });
  releaseSplashTimer = setTimeout(() => {
    releaseSplashTimer = null;
    otaDebug('hold splash timer expired');
    setSnapshot({ holdingSplash: false });
  }, ms);
}

/**
 * 실행 직후 expo-updates 네이티브가 스스로 돌리는 확인·다운로드를 따라간다.
 *
 * 여기서 checkForUpdateAsync를 부르면 안 된다. 네이티브는 작업을 한 줄로 처리해서, JS가 건 확인은
 * 네이티브의 다운로드가 끝난 뒤에야 시작된다. 그러면 스플래시가 이미 걷혀 있어 첫 실행에는 적용하지
 * 못하고 항상 다음 실행으로 밀린다.
 */
function followNativeStartup(): void {
  lastCheckAt = Date.now();
  let downloadStartedAt: number | null = null;
  let settled = false;

  const finish = () => {
    settled = true;
    nativeStateSub?.remove();
    nativeStateSub = null;
    clearReleaseSplashTimer();
  };

  let lastLoggedContext = '';
  const onContext = (context: Updates.UpdatesNativeStateMachineContext) => {
    if (settled) return;
    // 다운로드 진행률 이벤트마다 찍히지 않도록 판단에 쓰는 값이 바뀔 때만 남긴다.
    const logged = JSON.stringify({
      running: context.isStartupProcedureRunning,
      available: context.isUpdateAvailable,
      pending: context.isUpdatePending,
      latestId: manifestId(context.latestManifest),
      downloadedId: manifestId(context.downloadedManifest),
    });
    if (logged !== lastLoggedContext) {
      lastLoggedContext = logged;
      otaDebug('native context', { ...JSON.parse(logged), currentId: Updates.updateId ?? null });
    }

    // 네이티브의 실행 절차는 "내장 번들로 되돌리기"를 적용하지 않는다. 끝난 뒤 직접 처리한다.
    if (context.rollback) {
      if (context.isStartupProcedureRunning) return;
      finish();
      setSnapshot({ phase: 'idle', holdingSplash: false });
      void checkAndDownload('launch');
      return;
    }

    const targetId = manifestId(context.downloadedManifest ?? context.latestManifest);
    const hasUpdate =
      (context.isUpdateAvailable || context.isUpdatePending) &&
      targetId !== (Updates.updateId ?? null);

    if (hasUpdate && downloadStartedAt === null) {
      downloadStartedAt = Date.now();
      setSnapshot({ phase: 'downloading' });
      const retryingFailed = targetId !== null && targetId === failedApplyUpdateId;
      holdSplashFor(retryingFailed ? 0 : LAUNCH_DOWNLOAD_BUDGET_MS);
    }

    if (hasUpdate && context.isUpdatePending) {
      const startedAt = downloadStartedAt ?? Date.now();
      finish();
      readyUpdate = {
        toUpdateId: targetId,
        rollBackToEmbedded: false,
        downloadMs: Date.now() - startedAt,
      };
      if (snapshot.holdingSplash) {
        void applyReadyUpdate('launch');
      } else {
        otaDebug('download done after splash released; apply on resume');
        // 이미 사용 중이다. 다음에 앱으로 돌아올 때 적용한다.
        setSnapshot({ phase: 'idle' });
      }
      return;
    }

    if (context.isStartupProcedureRunning) return;

    // 새 업데이트 없이 끝났거나 받다가 실패했다.
    const startedAt = downloadStartedAt;
    finish();
    if (startedAt !== null) {
      console.warn('[ota] native download failed', {
        updateId: targetId,
        durationMs: Date.now() - startedAt,
        error: errorMessage(context.downloadError),
      });
    }
    setSnapshot({ phase: 'idle', holdingSplash: false });
  };

  setSnapshot({ phase: 'checking' });
  // 확인은 보통 웹 화면이 뜨기 전에 끝난다. 늦어져도 실행 후 LAUNCH_HOLD_WINDOW_MS까지만 기다린다.
  holdSplashFor(launchedAt + LAUNCH_HOLD_WINDOW_MS - Date.now());
  nativeStateSub = Updates.addUpdatesStateChangeListener((event) => onContext(event.context));
  onContext(Updates.latestContext);
}

async function checkAndDownload(trigger: 'launch' | 'resume'): Promise<void> {
  if (snapshot.phase !== 'idle' || readyUpdate) return;
  lastCheckAt = Date.now();
  setSnapshot({ phase: 'checking' });

  let check: Updates.UpdateCheckResult;
  try {
    check = await Updates.checkForUpdateAsync();
  } catch (error) {
    // 오프라인 등 확인 실패는 흔하고 사용자 영향이 없어 경고만 남긴다.
    console.warn('[ota] check failed', error);
    if (trigger === 'launch') clearReleaseSplashTimer();
    setSnapshot(trigger === 'launch' ? { phase: 'idle', holdingSplash: false } : { phase: 'idle' });
    return;
  }

  if (!check.isAvailable && !check.isRollBackToEmbedded) {
    // 실행 직후 붙잡아 둔 스플래시는 받을 게 없으면 바로 놓는다.
    if (trigger === 'launch') clearReleaseSplashTimer();
    setSnapshot(trigger === 'launch' ? { phase: 'idle', holdingSplash: false } : { phase: 'idle' });
    return;
  }

  const targetId = check.isAvailable ? manifestId(check.manifest) : null;
  const holdSplash =
    trigger === 'launch' &&
    !snapshot.launchRevealed &&
    (targetId === null || targetId !== failedApplyUpdateId) &&
    Date.now() - launchedAt < LAUNCH_HOLD_WINDOW_MS;
  setSnapshot({ phase: 'downloading' });
  holdSplashFor(holdSplash ? LAUNCH_DOWNLOAD_BUDGET_MS : 0);

  const downloadStartedAt = Date.now();
  let fetched: Updates.UpdateFetchResult;
  try {
    fetched = await Updates.fetchUpdateAsync();
  } catch (error) {
    clearReleaseSplashTimer();
    console.warn('[ota] download failed', {
      updateId: targetId,
      trigger,
      durationMs: Date.now() - downloadStartedAt,
      error: errorMessage(error),
    });
    setSnapshot({ phase: 'idle', holdingSplash: false });
    return;
  }
  clearReleaseSplashTimer();

  if (!fetched.isNew && !fetched.isRollBackToEmbedded) {
    setSnapshot({ phase: 'idle', holdingSplash: false });
    return;
  }

  readyUpdate = {
    toUpdateId: fetched.isRollBackToEmbedded ? null : manifestId(fetched.manifest) ?? targetId,
    rollBackToEmbedded: fetched.isRollBackToEmbedded,
    downloadMs: Date.now() - downloadStartedAt,
  };

  if (snapshot.holdingSplash) {
    await applyReadyUpdate('launch');
  } else {
    // 이미 사용 중이다. 다음에 앱으로 돌아올 때 적용한다.
    setSnapshot({ phase: 'idle' });
  }
}

async function applyReadyUpdate(trigger: 'launch' | 'resume'): Promise<void> {
  const ready = readyUpdate;
  if (!ready) return;

  otaDebug('apply ready update', { trigger, toUpdateId: ready.toUpdateId, blocked: isReloadBlocked() });
  if (isReloadBlocked()) {
    // 끊기면 안 되는 작업 중이다. 다음 복귀 때 다시 시도한다.
    setSnapshot({ phase: 'idle', holdingSplash: false });
    return;
  }

  setSnapshot({ phase: 'applying' });
  const record: PendingApplyRecord = {
    fromUpdateId: Updates.updateId ?? null,
    toUpdateId: ready.toUpdateId,
    rollBackToEmbedded: ready.rollBackToEmbedded,
    trigger,
    downloadMs: ready.downloadMs,
  };

  try {
    await SecureStore.setItemAsync(PENDING_APPLY_KEY, JSON.stringify(record));
    await Updates.reloadAsync({
      reloadScreenOptions: {
        backgroundColor: SPLASH_BACKGROUND,
        fade: true,
        spinner: { enabled: true, color: '#FFFFFF', size: 'medium' },
      },
    });
  } catch (error) {
    readyUpdate = null;
    try {
      await SecureStore.deleteItemAsync(PENDING_APPLY_KEY);
    } catch {}
    console.warn('[ota] reloadAsync failed', {
      fromUpdateId: record.fromUpdateId,
      toUpdateId: record.toUpdateId,
      trigger,
      error: errorMessage(error),
    });
    setSnapshot({ phase: 'idle', holdingSplash: false });
  }
}

function handleAppStateChange(next: AppStateStatus): void {
  if (next === 'background') {
    backgroundedAt ??= Date.now();
    return;
  }
  // iOS의 inactive(알림 센터, 권한 알림 등)는 이탈로 보지 않는다.
  if (next !== 'active' || backgroundedAt === null) return;
  const awayMs = Date.now() - backgroundedAt;
  backgroundedAt = null;

  if (readyUpdate) {
    if (awayMs >= RESUME_APPLY_MIN_BACKGROUND_MS) void applyReadyUpdate('resume');
  } else if (Date.now() - lastCheckAt >= RESUME_CHECK_INTERVAL_MS) {
    void checkAndDownload('resume');
  }
}

/** 앱 실행 시 한 번 호출한다. */
export function startOtaUpdates(): void {
  if (started) return;
  started = true;
  if (!isOtaSupported()) return;
  otaDebug('start', { updateId: Updates.updateId ?? null, channel: Updates.channel });

  launchedAt = Date.now();
  appStateSub = AppState.addEventListener('change', handleAppStateChange);
  // 스플래시부터 동기로 붙잡는다. reconcileLaunch의 SecureStore 접근은 첫 실행에서 느릴 수 있어서,
  // 그걸 기다린 뒤에 붙잡으면 그 사이 웹이 준비돼 스플래시가 먼저 걷히고 적용이 다음 실행으로 밀린다.
  holdSplashFor(LAUNCH_HOLD_WINDOW_MS);
  void (async () => {
    await reconcileLaunch();
    const { isStartupProcedureRunning, isUpdatePending } = Updates.latestContext;
    otaDebug('launch reconciled', {
      sinceLaunchMs: Date.now() - launchedAt,
      isStartupProcedureRunning,
      isUpdatePending,
      snapshot,
    });
    if (isStartupProcedureRunning || isUpdatePending) {
      followNativeStartup();
    } else {
      // 네이티브 절차가 이미 끝났다(방금 다시 시작한 실행 포함). 직접 확인한다.
      await checkAndDownload('launch');
    }
  })();
}

/** 테스트 전용: 모듈 상태를 처음으로 되돌린다. */
export function __resetOtaForTests(): void {
  appStateSub?.remove();
  appStateSub = null;
  nativeStateSub?.remove();
  nativeStateSub = null;
  failedApplyUpdateId = null;
  launchApplyDeferred = false;
  clearReleaseSplashTimer();
  snapshot = INITIAL_SNAPSHOT;
  listeners.clear();
  started = false;
  launchedAt = 0;
  lastCheckAt = 0;
  readyUpdate = null;
  backgroundedAt = null;
  reloadBlockers.clear();
}

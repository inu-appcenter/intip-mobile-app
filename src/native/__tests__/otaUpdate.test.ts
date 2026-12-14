import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as SecureStore from 'expo-secure-store';
import { AppState, type AppStateStatus } from 'react-native';

type NativeContext = {
  isStartupProcedureRunning: boolean;
  isUpdateAvailable: boolean;
  isUpdatePending: boolean;
  latestManifest?: { id: string };
  downloadedManifest?: { id: string };
  rollback?: { commitTime: string };
  downloadError?: { message: string };
};

type NativeListener = (event: { context: NativeContext }) => void;

type MockUpdates = {
  latestContext: NativeContext;
  addUpdatesStateChangeListener: jest.Mock<(listener: NativeListener) => { remove: () => void }>;
  isEnabled: boolean;
  updateId: string | null;
  channel: string;
  runtimeVersion: string;
  isEmbeddedLaunch: boolean;
  isEmergencyLaunch: boolean;
  emergencyLaunchReason: string | null;
  checkForUpdateAsync: jest.Mock<() => Promise<unknown>>;
  fetchUpdateAsync: jest.Mock<() => Promise<unknown>>;
  reloadAsync: jest.Mock<(options?: unknown) => Promise<void>>;
};

// `__esModule` keeps `import * as Updates` pointing at this same object, so the
// tests can change launch state (updateId 등) after the module is imported.
jest.mock('expo-updates', () => ({
  __esModule: true,
  isEnabled: true,
  updateId: 'bundle-old',
  channel: 'production',
  runtimeVersion: '3.0.18',
  isEmbeddedLaunch: false,
  isEmergencyLaunch: false,
  emergencyLaunchReason: null,
  latestContext: {},
  addUpdatesStateChangeListener: jest.fn(),
  checkForUpdateAsync: jest.fn(),
  fetchUpdateAsync: jest.fn(),
  reloadAsync: jest.fn(),
}));
const mockUpdates = jest.requireMock('expo-updates') as MockUpdates;

// eslint-disable-next-line import/first
import {
  __resetOtaForTests,
  consumeJustUpdated,
  deferLaunchApply,
  getOtaSnapshot,
  LAUNCH_DOWNLOAD_BUDGET_MS,
  markLaunchRevealed,
  registerOtaReloadBlocker,
  RESUME_APPLY_MIN_BACKGROUND_MS,
  RESUME_CHECK_INTERVAL_MS,
  startOtaUpdates,
} from '../otaUpdate';

const PENDING_KEY = 'intip.ota.pendingApply';
const LAST_KEY = 'intip.ota.lastUpdateId';

let store: Map<string, string>;
let appStateHandler: ((state: AppStateStatus) => void) | null;
let nativeListeners: Set<(event: { context: NativeContext }) => void>;

const NATIVE_IDLE: NativeContext = {
  isStartupProcedureRunning: false,
  isUpdateAvailable: false,
  isUpdatePending: false,
};
const NATIVE_CHECKING: NativeContext = { ...NATIVE_IDLE, isStartupProcedureRunning: true };
const nativeDownloading = (id: string): NativeContext => ({
  ...NATIVE_CHECKING,
  isUpdateAvailable: true,
  latestManifest: { id },
});
const nativeDownloaded = (id: string): NativeContext => ({
  ...nativeDownloading(id),
  isUpdatePending: true,
  downloadedManifest: { id },
});

function emitNative(context: NativeContext) {
  mockUpdates.latestContext = context;
  [...nativeListeners].forEach((listener) => listener({ context }));
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function goBackgroundAndReturn(awayMs = RESUME_APPLY_MIN_BACKGROUND_MS) {
  appStateHandler?.('background');
  jest.setSystemTime(Date.now() + awayMs);
  appStateHandler?.('active');
}

const available = (id: string) => ({ isAvailable: true, isRollBackToEmbedded: false, manifest: { id } });
const fetched = (id: string) => ({ isNew: true, isRollBackToEmbedded: false, manifest: { id } });

beforeEach(() => {
  __resetOtaForTests();
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => {});

  store = new Map();
  (SecureStore.getItemAsync as jest.Mock<(key: string) => Promise<string | null>>).mockImplementation(
    async (key: string) => store.get(key) ?? null,
  );
  (SecureStore.setItemAsync as jest.Mock<(key: string, value: string) => Promise<void>>).mockImplementation(
    async (key: string, value: string) => {
      store.set(key, value);
    },
  );
  (SecureStore.deleteItemAsync as jest.Mock<(key: string) => Promise<void>>).mockImplementation(
    async (key: string) => {
      store.delete(key);
    },
  );

  appStateHandler = null;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
    appStateHandler = handler as (state: AppStateStatus) => void;
    return { remove: jest.fn() } as unknown as ReturnType<typeof AppState.addEventListener>;
  });

  Object.assign(mockUpdates, {
    updateId: 'bundle-old',
    isEmbeddedLaunch: false,
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
    latestContext: NATIVE_IDLE,
  });
  nativeListeners = new Set();
  mockUpdates.addUpdatesStateChangeListener.mockReset().mockImplementation((listener) => {
    nativeListeners.add(listener);
    return { remove: () => nativeListeners.delete(listener) };
  });
  mockUpdates.checkForUpdateAsync.mockReset().mockResolvedValue({ isAvailable: false, isRollBackToEmbedded: false });
  mockUpdates.fetchUpdateAsync.mockReset();
  mockUpdates.reloadAsync.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  (globalThis as { __DEV__?: boolean }).__DEV__ = true;
});

describe('otaUpdate', () => {
  it('네이티브 스타트업으로 업데이트 다운로드가 완료되면 스플래시를 붙잡고 바로 재시작한다', async () => {
    mockUpdates.latestContext = NATIVE_CHECKING;
    startOtaUpdates();
    await flush();

    expect(mockUpdates.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(getOtaSnapshot()).toMatchObject({ phase: 'checking', holdingSplash: true });

    emitNative(nativeDownloading('bundle-new'));
    expect(getOtaSnapshot()).toMatchObject({ phase: 'downloading', holdingSplash: true });

    emitNative(nativeDownloaded('bundle-new'));
    await flush();

    expect(getOtaSnapshot()).toMatchObject({ phase: 'applying', holdingSplash: true });
    expect(mockUpdates.reloadAsync).toHaveBeenCalledWith({
      reloadScreenOptions: expect.objectContaining({ backgroundColor: expect.any(String) }),
    });
    expect(JSON.parse(store.get(PENDING_KEY)!)).toMatchObject({
      fromUpdateId: 'bundle-old',
      toUpdateId: 'bundle-new',
      trigger: 'launch',
    });
  });

  it('SecureStore 판정이 늦어져도 실행 즉시 스플래시를 붙잡아, 그 사이 받은 업데이트를 바로 적용한다', async () => {
    const slowRead = deferred<string | null>();
    (SecureStore.getItemAsync as jest.Mock<(key: string) => Promise<string | null>>).mockImplementationOnce(
      () => slowRead.promise,
    );
    mockUpdates.latestContext = NATIVE_CHECKING;
    startOtaUpdates();

    // 판정을 기다리는 중에도 스플래시는 이미 붙잡혀 있어야 한다(웹 bridgeReady가 먼저 와도 걷히지 않게).
    expect(getOtaSnapshot().holdingSplash).toBe(true);

    // 판정이 끝나기 전에 네이티브가 다운로드를 마쳤다.
    mockUpdates.latestContext = nativeDownloaded('bundle-new');
    slowRead.resolve(null);
    await flush();

    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
    expect(getOtaSnapshot()).toMatchObject({ phase: 'applying', holdingSplash: true });
  });

  it('네이티브 절차가 끝난 뒤 직접 확인해 업데이트가 없으면 붙잡은 스플래시를 바로 놓는다', async () => {
    startOtaUpdates();
    expect(getOtaSnapshot().holdingSplash).toBe(true);
    await flush();
    expect(mockUpdates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
    expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });
  });

  it('재시작 후 새 번들이 실행되면 justUpdated가 켜지고 consumeJustUpdated로 소비된다', async () => {
    store.set(
      PENDING_KEY,
      JSON.stringify({
        fromUpdateId: 'bundle-old',
        toUpdateId: 'bundle-new',
        rollBackToEmbedded: false,
        trigger: 'launch',
        downloadMs: 420,
      }),
    );
    mockUpdates.updateId = 'bundle-new';

    startOtaUpdates();
    await flush();

    expect(getOtaSnapshot().justUpdated).toBe(true);
    expect(store.has(PENDING_KEY)).toBe(false);
    expect(store.get(LAST_KEY)).toBe('bundle-new');

    consumeJustUpdated();
    expect(getOtaSnapshot().justUpdated).toBe(false);
  });

  it('재시작 후에도 이전 번들이 실행되면 실패로 판정하고 같은 번들로 스플래시를 다시 붙잡지 않는다', async () => {
    store.set(
      PENDING_KEY,
      JSON.stringify({
        fromUpdateId: 'bundle-old',
        toUpdateId: 'bundle-new',
        rollBackToEmbedded: false,
        trigger: 'launch',
        downloadMs: 300,
      }),
    );
    mockUpdates.updateId = 'bundle-old';
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    const download = deferred<ReturnType<typeof fetched>>();
    mockUpdates.fetchUpdateAsync.mockReturnValue(download.promise);

    startOtaUpdates();
    await flush();

    expect(getOtaSnapshot().justUpdated).toBe(false);
    expect(getOtaSnapshot().holdingSplash).toBe(false);

    download.resolve(fetched('bundle-new'));
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
  });

  it('pendingApply 없이 콜드 스타트로 번들이 바뀌면 justUpdated를 켜고, 내장 번들(스토어 업데이트)은 제외한다', async () => {
    store.set(LAST_KEY, 'bundle-old');
    mockUpdates.updateId = 'bundle-new';
    mockUpdates.isEmbeddedLaunch = false;

    startOtaUpdates();
    await flush();
    expect(getOtaSnapshot().justUpdated).toBe(true);

    __resetOtaForTests();
    store.set(LAST_KEY, 'bundle-old');
    mockUpdates.updateId = 'bundle-store';
    mockUpdates.isEmbeddedLaunch = true;

    startOtaUpdates();
    await flush();
    expect(getOtaSnapshot().justUpdated).toBe(false);
  });

  it('다운로드 예산(8초)을 넘기면 스플래시를 풀고, 5분 이상 백그라운드 이탈 후 복귀할 때만 적용한다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    const download = deferred<ReturnType<typeof fetched>>();
    mockUpdates.fetchUpdateAsync.mockReturnValue(download.promise);

    startOtaUpdates();
    await flush();
    expect(getOtaSnapshot()).toMatchObject({ phase: 'downloading', holdingSplash: true });

    jest.advanceTimersByTime(LAUNCH_DOWNLOAD_BUDGET_MS);
    expect(getOtaSnapshot().holdingSplash).toBe(false);

    download.resolve(fetched('bundle-new'));
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
    expect(getOtaSnapshot().phase).toBe('idle');

    // 5분 미만 짧은 이탈은 무시
    goBackgroundAndReturn(RESUME_APPLY_MIN_BACKGROUND_MS - 1000);
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();

    // 5분 이상 이탈 후 복귀 시 적용
    goBackgroundAndReturn(RESUME_APPLY_MIN_BACKGROUND_MS);
    await flush();
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('deferLaunchApply 호출 시 스플래시를 즉시 풀고 실행 직후 재시작하지 않는다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    const download = deferred<ReturnType<typeof fetched>>();
    mockUpdates.fetchUpdateAsync.mockReturnValue(download.promise);

    startOtaUpdates();
    await flush();
    expect(getOtaSnapshot().holdingSplash).toBe(true);

    deferLaunchApply();
    expect(getOtaSnapshot().holdingSplash).toBe(false);

    download.resolve(fetched('bundle-new'));
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
  });

  it('등록된 reloadBlocker 중 하나라도 true면 재시작을 미루고, 해제 후 복귀 시 적용한다', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue(available('bundle-new'));
    mockUpdates.fetchUpdateAsync.mockResolvedValue(fetched('bundle-new'));

    let scraperBusy = false;
    let agentBusy = true;
    const unregScraper = registerOtaReloadBlocker(() => scraperBusy);
    const unregAgent = registerOtaReloadBlocker(() => agentBusy);

    startOtaUpdates();
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
    expect(getOtaSnapshot()).toMatchObject({ phase: 'idle', holdingSplash: false });

    agentBusy = false;
    scraperBusy = true;
    goBackgroundAndReturn(RESUME_APPLY_MIN_BACKGROUND_MS);
    await flush();
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();

    unregScraper();
    unregAgent();
    goBackgroundAndReturn(RESUME_APPLY_MIN_BACKGROUND_MS);
    await flush();
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('markLaunchRevealed는 launchRevealed를 켜고 holdingSplash를 끈다', async () => {
    mockUpdates.latestContext = NATIVE_CHECKING;
    startOtaUpdates();
    await flush();
    expect(getOtaSnapshot().holdingSplash).toBe(true);

    markLaunchRevealed();
    expect(getOtaSnapshot()).toMatchObject({ launchRevealed: true, holdingSplash: false });
  });

  it('백그라운드에서 30분 이상 지나 복귀하면 업데이트를 다시 확인한다', async () => {
    startOtaUpdates();
    await flush();
    expect(mockUpdates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

    goBackgroundAndReturn(RESUME_CHECK_INTERVAL_MS);
    await flush();
    expect(mockUpdates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  });
});

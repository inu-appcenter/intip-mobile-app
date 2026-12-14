import { test, expect, jest, beforeEach, afterEach } from '@jest/globals';
/**
 * scrapeCache: TTL 적중, 시간창 재사용, 오프라인 대체, 쓰기 후 무효화, 동시 요청 합치기.
 * 파일 저장소는 메모리 Map으로 흉내 낸다.
 */
const mockFiles = new Map<string, string>();

jest.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    constructor(...parts: any[]) {
      this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
    }
    get exists() {
      return true;
    }
    create() {}
    delete() {
      for (const k of [...mockFiles.keys()]) if (k.startsWith(this.uri + '/')) mockFiles.delete(k);
    }
  }
  class File {
    uri: string;
    constructor(...parts: any[]) {
      this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
    }
    get exists() {
      return mockFiles.has(this.uri);
    }
    async text() {
      return mockFiles.get(this.uri) ?? '';
    }
    write(s: string) {
      mockFiles.set(this.uri, s);
    }
    delete() {
      mockFiles.delete(this.uri);
    }
  }
  return { Directory, File, Paths: { document: new Directory('doc') } };
});

import { ScrapeCache } from '../scrapeCache';
import type { ClientActionInstruction, ClientActionResult } from '../agentActionExecutor';

const LMS = 'https://lms.inu.ac.kr/webservice/rest/server.php';
const NOW_SEC = 1_800_000_000;

function calendar(from: number, to: number, limit = 25): ClientActionInstruction {
  return {
    actionId: `a_${Math.random()}`,
    authDomain: 'LMS',
    request: {
      method: 'GET',
      url: LMS,
      params: { wsfunction: 'core_calendar_get_action_events_by_timesort', timesortfrom: from, timesortto: to, limitnum: limit },
    },
  };
}

const events = [
  { id: 1, name: 'A', timesort: NOW_SEC + 3600 },
  { id: 2, name: 'B', timesort: NOW_SEC + 86400 * 3 },
  { id: 3, name: 'C', timesort: NOW_SEC + 86400 * 10 },
];

const ok = (data: any) =>
  jest.fn(async (i: ClientActionInstruction): Promise<ClientActionResult> => ({ actionId: i.actionId, success: true, statusCode: 200, data }));

beforeEach(() => {
  mockFiles.clear();
  ScrapeCache.__resetForTests();
  jest.spyOn(Date, 'now').mockReturnValue(NOW_SEC * 1000);
});
afterEach(() => {
  jest.restoreAllMocks();
});

test('uncached request types pass straight through', async () => {
  const net = ok({ list: [] });
  const instr: ClientActionInstruction = {
    actionId: 'x',
    authDomain: 'LIBRARY',
    request: { method: 'GET', url: 'https://lib.inu.ac.kr/pyxis-api/1/api/rooms/12/seats' },
  };
  await ScrapeCache.run(instr, net);
  const res = await ScrapeCache.run(instr, net);
  expect(net).toHaveBeenCalledTimes(2);
  expect(res.cache).toBeUndefined();
});

test('serves upcoming deadlines from cache within TTL, keeping the caller actionId', async () => {
  const net = ok({ events });
  await ScrapeCache.run(calendar(NOW_SEC - 172800, NOW_SEC + 86400 * 14), net);

  // 몇 초 뒤 시간창이 조금 밀린 같은 요청
  (Date.now as jest.Mock).mockReturnValue((NOW_SEC + 30) * 1000);
  const second = calendar(NOW_SEC + 30 - 172800, NOW_SEC + 30 + 86400 * 14);
  const res = await ScrapeCache.run(second, net);

  expect(net).toHaveBeenCalledTimes(1);
  expect(res.actionId).toBe(second.actionId);
  expect(res.cache).toMatchObject({ hit: true, stale: false, rule: 'lms.upcoming' });
  expect(res.data.events).toHaveLength(3);
});

test('narrower window is served from the wider cache, trimmed to window and limit', async () => {
  await ScrapeCache.run(calendar(NOW_SEC - 172800, NOW_SEC + 86400 * 14), ok({ events }));
  const net = ok({ events: [] });
  const res = await ScrapeCache.run(calendar(NOW_SEC - 86400, NOW_SEC + 86400 * 5, 10), net);
  expect(net).not.toHaveBeenCalled();
  expect(res.data.events.map((e: any) => e.id)).toEqual([1, 2]);
});

test('a wider window than cached goes to the network', async () => {
  await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 3), ok({ events: events.slice(0, 2) }));
  const net = ok({ events });
  await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 30), net);
  expect(net).toHaveBeenCalledTimes(1);
});

test('a limit-truncated cache is not reused past its last event', async () => {
  await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14, 2), ok({ events: events.slice(0, 2) }));
  const net = ok({ events });
  await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14, 25), net);
  expect(net).toHaveBeenCalledTimes(1);
});

test('after TTL, refetches; on network failure falls back to the stale copy', async () => {
  await ScrapeCache.run(calendar(NOW_SEC - 172800, NOW_SEC + 86400 * 14), ok({ events }));
  (Date.now as jest.Mock).mockReturnValue((NOW_SEC + 3600) * 1000);

  const fail = jest.fn(async (i: ClientActionInstruction): Promise<ClientActionResult> => ({
    actionId: i.actionId,
    success: false,
    errorCode: 'NETWORK_EXCEPTION',
  }));
  const res = await ScrapeCache.run(calendar(NOW_SEC + 3600 - 172800, NOW_SEC + 3600 + 86400 * 14), fail);
  expect(fail).toHaveBeenCalledTimes(1);
  expect(res.success).toBe(true);
  expect(res.cache).toMatchObject({ hit: true, stale: true });
});

test('does not mask non-recoverable errors with stale data', async () => {
  await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14), ok({ events }));
  (Date.now as jest.Mock).mockReturnValue((NOW_SEC + 3600) * 1000);
  const res = await ScrapeCache.run(
    calendar(NOW_SEC + 3600, NOW_SEC + 3600 + 86400 * 14),
    jest.fn(async (i: ClientActionInstruction): Promise<ClientActionResult> => ({ actionId: i.actionId, success: false, statusCode: 400, errorCode: 'invalidparameter' }))
  );
  expect(res.success).toBe(false);
});

test('network-only bypasses a fresh cache but still stores the result', async () => {
  await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14), ok({ events }));
  const net = ok({ events: events.slice(0, 1) });
  const res = await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14), net, 'network-only');
  expect(net).toHaveBeenCalledTimes(1);
  expect(res.cache?.hit).toBe(false);
  const again = await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14), ok({}));
  expect(again.data.events).toHaveLength(1);
});

test('a successful library mutation invalidates my reservations cache', async () => {
  const list: ClientActionInstruction = {
    actionId: 'l',
    authDomain: 'LIBRARY',
    request: { method: 'GET', url: 'https://lib.inu.ac.kr/pyxis-api/1/api/room-charges' },
  };
  const net = ok({ list: [{ id: 1 }] });
  await ScrapeCache.run(list, net);
  await ScrapeCache.run(list, net);
  expect(net).toHaveBeenCalledTimes(1);

  await ScrapeCache.run(
    { actionId: 'd', authDomain: 'LIBRARY', request: { method: 'DELETE', url: 'https://lib.inu.ac.kr/pyxis-api/1/api/room-charges/1' } },
    ok({ success: true })
  );
  await ScrapeCache.run(list, net);
  expect(net).toHaveBeenCalledTimes(2);
});

test('concurrent identical requests share one network call', async () => {
  let resolve!: (r: ClientActionResult) => void;
  const net = jest.fn((i: ClientActionInstruction) => new Promise<ClientActionResult>((r) => (resolve = r)));
  const a = calendar(NOW_SEC, NOW_SEC + 86400 * 14);
  const b = calendar(NOW_SEC, NOW_SEC + 86400 * 14);
  const pa = ScrapeCache.run(a, net);
  const pb = ScrapeCache.run(b, net);
  await new Promise((r) => setTimeout(r, 0));
  resolve({ actionId: a.actionId, success: true, data: { events } });
  const [ra, rb] = await Promise.all([pa, pb]);
  expect(net).toHaveBeenCalledTimes(1);
  expect(ra.actionId).toBe(a.actionId);
  expect(rb.actionId).toBe(b.actionId);
});

test('persists across process restarts and clearAll wipes it', async () => {
  await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14), ok({ events }));
  ScrapeCache.__resetForTests(); // 메모리만 비움 = 앱 재시작
  const net = ok({ events: [] });
  const res = await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14), net);
  expect(net).not.toHaveBeenCalled();
  expect(res.data.events).toHaveLength(3);
  expect((await ScrapeCache.latestByRule('lms.upcoming'))?.data.events).toHaveLength(3);

  await ScrapeCache.clearAll();
  ScrapeCache.__resetForTests();
  expect(await ScrapeCache.latestByRule('lms.upcoming')).toBeNull();
});

test('notifies subscribers when a fresh response is stored', async () => {
  const listener = jest.fn();
  ScrapeCache.subscribe(listener);
  await ScrapeCache.run(calendar(NOW_SEC, NOW_SEC + 86400 * 14), ok({ events }));
  expect(listener).toHaveBeenCalledWith('lms.upcoming', expect.objectContaining({ rule: 'lms.upcoming' }));
});

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { redirectSystemPath } from '../../app/+native-intent';
import { __resetForTests, consumePending } from '../../push/pendingIntent';

describe('redirectSystemPath', () => {
  beforeEach(() => {
    __resetForTests();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(['intipmobileappdev:///', 'intipmobileapp:///', '/'])(
    '홈 화면 실행의 루트 URL(%s)은 인텐트를 쌓지 않는다(OTA 적용이 미뤄지지 않게)',
    (path) => {
      expect(redirectSystemPath({ path, initial: true })).toBe('/');
      expect(consumePending()).toBeNull();
    },
  );

  it('콜드 스타트 딥링크는 그대로 인텐트를 쌓는다', () => {
    expect(redirectSystemPath({ path: 'intipmobileapp://home/menu', initial: true })).toBe('/');
    expect(consumePending()).not.toBeNull();
  });

  it('실행 중에 받은 루트 링크는 기존처럼 다음 틱에 전달한다', () => {
    expect(redirectSystemPath({ path: 'intipmobileapp:///', initial: false })).toBe('/');
    jest.runAllTimers();
    expect(consumePending()).toMatchObject({ kind: 'spa', path: '/' });
  });
});

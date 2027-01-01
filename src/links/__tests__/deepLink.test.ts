import { describe, it, expect } from '@jest/globals';
import { resolveDeepLink } from '../deepLink';
import { ROOT_URL } from '../../webview/constants';

describe('resolveDeepLink', () => {
  it('routes a main-tab path through the root WebView (spa)', () => {
    expect(resolveDeepLink('https://intip.inuappcenter.kr/home')).toEqual({
      kind: 'spa',
      path: '/home',
    });
  });

  it('treats the /m mobile prefix as the same main tab', () => {
    expect(resolveDeepLink('https://intip.inuappcenter.kr/m/home')).toEqual({
      kind: 'spa',
      path: '/m/home',
    });
  });

  it('pushes a native sub-page for everything else, query string intact', () => {
    expect(
      resolveDeepLink('https://intip.inuappcenter.kr/councilnoticedetail?id=456'),
    ).toEqual({
      kind: 'push',
      path: '/councilnoticedetail?id=456',
      url: `${ROOT_URL}/councilnoticedetail?id=456`,
    });
  });

  it('normalizes the origin: a link on the other portal host still opens on ROOT_URL', () => {
    // Both hosts are claimed, but the two WebViews share the login token
    // through one origin's localStorage — a sub-page on the other host would
    // come up logged out.
    const intent = resolveDeepLink('https://intip-test.pages.dev/friend/invite/ABC123');
    expect(intent).toEqual({
      kind: 'push',
      path: '/friend/invite/ABC123',
      url: `${ROOT_URL}/friend/invite/ABC123`,
    });
  });

  it('keeps the fragment on the pushed URL', () => {
    expect(resolveDeepLink('https://intip.inuappcenter.kr/phonebook#top')).toEqual({
      kind: 'push',
      path: '/phonebook#top',
      url: `${ROOT_URL}/phonebook#top`,
    });
  });

  it('hands the static legal pages back to a browser', () => {
    const url = 'https://intip.inuappcenter.kr/privacy-policy.html';
    expect(resolveDeepLink(url)).toEqual({ kind: 'external', url });
    const terms = 'https://intip.inuappcenter.kr/terms-of-use.html';
    expect(resolveDeepLink(terms)).toEqual({ kind: 'external', url: terms });
  });

  it('hands the domain-association files back to a browser', () => {
    const url = 'https://intip.inuappcenter.kr/.well-known/assetlinks.json';
    expect(resolveDeepLink(url)).toEqual({ kind: 'external', url });
  });

  it('opens a widget link on its portal path, main tab or sub-page', () => {
    expect(resolveDeepLink('intipmobileapp://widget/timetable')).toEqual({ kind: 'spa', path: '/timetable' });
    expect(resolveDeepLink('intipmobileapp://widget/bus')).toEqual({ kind: 'spa', path: '/bus' });

    const category = encodeURIComponent('학생식당');
    expect(resolveDeepLink(`intipmobileapp://widget/home/menu?category=${category}`)).toEqual({
      kind: 'push',
      path: `/home/menu?category=${category}`,
      url: `${ROOT_URL}/home/menu?category=${category}`,
    });
  });

  it('accepts a widget link handed over as a bare path', () => {
    // The router may pass the hook just the path of a custom-scheme URL.
    expect(resolveDeepLink('/widget/timetable')).toEqual({ kind: 'spa', path: '/timetable' });
    expect(resolveDeepLink('intipmobileapp://widget')).toEqual({ kind: 'spa', path: '/' });
  });

  it('routes relative paths and custom scheme paths as portal paths', () => {
    expect(resolveDeepLink('/home')).toEqual({
      kind: 'spa',
      path: '/home',
    });
    expect(resolveDeepLink('/services/library')).toEqual({
      kind: 'push',
      path: '/services/library',
      url: `${ROOT_URL}/services/library`,
    });
    expect(resolveDeepLink('intipmobileapp://home/notice/123')).toEqual({
      kind: 'push',
      path: '/home/notice/123',
      url: `${ROOT_URL}/home/notice/123`,
    });
  });

  it('does not strip the prefix off a widget look-alike', () => {
    // `widget` only counts as the widget prefix on a path boundary; anything
    // else is just another portal path, not a widget link.
    expect(resolveDeepLink('intipmobileapp://widgets/timetable')).toEqual({
      kind: 'push',
      path: '/widgets/timetable',
      url: `${ROOT_URL}/widgets/timetable`,
    });
    expect(resolveDeepLink('/widgetfoo')).toEqual({
      kind: 'push',
      path: '/widgetfoo',
      url: `${ROOT_URL}/widgetfoo`,
    });
  });

  it('opens a schedule-poll join link as a sub-page, token intact', () => {
    // The server mints `/schedule-polls/join/{token}` and people pass it around
    // in chat and through the share sheet. The token is URL-safe Base64 (mixed
    // case, `-`, `_`), so the path has to reach the web untouched.
    const token = 'Q2x5_Xh0b2-Ic2VrVnJ0bQ';
    expect(
      resolveDeepLink(`https://intip.inuappcenter.kr/schedule-polls/join/${token}`),
    ).toEqual({
      kind: 'push',
      path: `/schedule-polls/join/${token}`,
      url: `${ROOT_URL}/schedule-polls/join/${token}`,
    });
  });

  it('opens the schedule-poll path a final-result push carries', () => {
    // The "final result" push carries `/schedule-polls/{pollId}`, which is the
    // poll's status page on the web.
    expect(resolveDeepLink('/schedule-polls/812')).toEqual({
      kind: 'push',
      path: '/schedule-polls/812',
      url: `${ROOT_URL}/schedule-polls/812`,
    });
  });

  it('ignores other hosts, unrecognised schemes and invalid URLs', () => {
    expect(resolveDeepLink('https://inu.ac.kr/notice/1')).toBeNull();
    expect(resolveDeepLink('https://evil.example.com/home')).toBeNull();
    // A look-alike subdomain must not match either — the host list is exact.
    expect(resolveDeepLink('https://intip.inuappcenter.kr.evil.com/home')).toBeNull();
    expect(resolveDeepLink('//evil.example.com/home')).toBeNull();
    expect(resolveDeepLink('/\\evil.example.com/home')).toBeNull();
    expect(resolveDeepLink('')).toBeNull();
  });
});

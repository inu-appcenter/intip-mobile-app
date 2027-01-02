import { PORTAL_HOST } from "./constants";

/**
 * 포털 외에 네이티브 웹뷰로 직접 열기를 허용하는 신뢰 호스트 목록.
 * 포털 브릿지·토큰 없이 ExternalWebViewContainer에서 격리 실행된다.
 */
export const IN_APP_EXTERNAL_HOSTS = [
  "ultimate-sugang-web.inuappcenter.kr",
] as const;

export type WebViewUrlKind = "portal" | "external-in-app" | "off-app";

/** URL을 포털 / 신뢰 외부 인앱 웹 / 외부 브라우저 대상으로 분류한다. */
export function classifyWebViewUrl(url: string): WebViewUrlKind {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "off-app";
    }
    if (parsed.host === PORTAL_HOST) return "portal";
    if ((IN_APP_EXTERNAL_HOSTS as readonly string[]).includes(parsed.host)) {
      return "external-in-app";
    }
    return "off-app";
  } catch {
    return "off-app";
  }
}

/** 대상 URL이 기준 URL과 같은 호스트의 HTTP(S) 문서인지 판별한다. */
export function isSameHost(baseUrl: string, targetUrl: string): boolean {
  try {
    const base = new URL(baseUrl);
    const target = new URL(targetUrl);
    return (
      (target.protocol === "https:" || target.protocol === "http:") &&
      base.host === target.host
    );
  } catch {
    return false;
  }
}

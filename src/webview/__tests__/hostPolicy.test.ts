import { describe, expect, it } from "@jest/globals";
import { PORTAL_HOST } from "../constants";
import {
  classifyWebViewUrl,
  IN_APP_EXTERNAL_HOSTS,
  isSameHost,
} from "../hostPolicy";

describe("classifyWebViewUrl", () => {
  it("포털 호스트 URL은 portal로 분류한다", () => {
    expect(classifyWebViewUrl(`https://${PORTAL_HOST}/home?tab=1`)).toBe(
      "portal",
    );
    expect(classifyWebViewUrl(`http://${PORTAL_HOST}/timetable`)).toBe(
      "portal",
    );
  });

  it("허용된 외부 인앱 호스트는 external-in-app으로 분류한다", () => {
    for (const host of IN_APP_EXTERNAL_HOSTS) {
      expect(classifyWebViewUrl(`https://${host}`)).toBe("external-in-app");
      expect(classifyWebViewUrl(`https://${host}/mobile/cart?mode=dev`)).toBe(
        "external-in-app",
      );
    }
  });

  it("허용되지 않은 외부 도메인 및 서브도메인 스푸핑은 off-app으로 분류한다", () => {
    expect(classifyWebViewUrl("https://example.com")).toBe("off-app");
    expect(
      classifyWebViewUrl("https://ultimate-sugang-web.inuappcenter.kr.evil.com"),
    ).toBe("off-app");
    expect(
      classifyWebViewUrl("https://evil-ultimate-sugang-web.inuappcenter.kr"),
    ).toBe("off-app");
  });

  it("비-HTTP 스킴과 잘못된 URL은 off-app으로 분류한다", () => {
    expect(classifyWebViewUrl("javascript:alert(1)")).toBe("off-app");
    expect(classifyWebViewUrl("tel:01012345678")).toBe("off-app");
    expect(classifyWebViewUrl("mailto:test@inu.ac.kr")).toBe("off-app");
    expect(classifyWebViewUrl("not-a-url")).toBe("off-app");
    expect(classifyWebViewUrl("")).toBe("off-app");
  });
});

describe("isSameHost", () => {
  it("같은 호스트의 HTTP(S) 경로 이동은 허용한다", () => {
    expect(
      isSameHost(
        "https://ultimate-sugang-web.inuappcenter.kr",
        "https://ultimate-sugang-web.inuappcenter.kr/mobile/sugang",
      ),
    ).toBe(true);
  });

  it("다른 호스트, 비-HTTP 스킴, 잘못된 URL은 차단한다", () => {
    expect(
      isSameHost(
        "https://ultimate-sugang-web.inuappcenter.kr",
        "https://example.com",
      ),
    ).toBe(false);
    expect(
      isSameHost(
        "https://ultimate-sugang-web.inuappcenter.kr",
        "javascript:void(0)",
      ),
    ).toBe(false);
    expect(
      isSameHost("https://ultimate-sugang-web.inuappcenter.kr", "invalid"),
    ).toBe(false);
  });
});

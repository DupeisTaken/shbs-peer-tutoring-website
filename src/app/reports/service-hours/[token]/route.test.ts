import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import type * as SchoolHoursPublicModule from "~/server/school-hours-public";
import { schoolHoursResponseHeaders } from "~/server/school-hours-public";

const mocks = vi.hoisted(() => ({
  retrieve: vi.fn(),
  getRecipient: vi.fn(),
  postRecipient: vi.fn(),
  database: {},
}));

vi.mock("~/server/db", () => ({ db: mocks.database }));
vi.mock("~/server/school-hours-recipient-route", () => ({
  getSchoolHoursRecipientResponse: mocks.getRecipient,
  postSchoolHoursRecipientResponse: mocks.postRecipient,
}));
vi.mock("~/server/school-hours-public", async (importOriginal) => {
  const actual = await importOriginal<typeof SchoolHoursPublicModule>();
  return {
    ...actual,
    retrieveSchoolHoursReport: mocks.retrieve,
  };
});

import { GET, HEAD } from "./route";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  resetRateLimitsForTest();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
});

const VALID_SIG = Buffer.alloc(32, 0xab).toString("base64url");
const validToken = (id: string) => `v1.${id}.1.${VALID_SIG}`;

const req = (ip = "198.51.100.11", lang?: "en" | "zh") =>
  new Request(
    `https://school.example.test/reports/service-hours/v1-token${lang ? `?lang=${lang}` : ""}`,
    {
      headers: { "x-signup-client-ip": ip },
    },
  );

it("rate limits v1 report reads per IP with Retry-After and security headers before DB lookup", async () => {
  mocks.retrieve.mockResolvedValue({ status: "unavailable" });
  for (let i = 0; i < 60; i++) {
    const res = await GET(req("203.0.113.9"), {
      params: Promise.resolve({ token: validToken(`legacy-${i}`) }),
    });
    expect(res.status).toBe(404);
  }
  mocks.retrieve.mockClear();
  const blocked = await GET(req("203.0.113.9", "en"), {
    params: Promise.resolve({ token: validToken("legacy-61") }),
  });
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(blocked.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(blocked.headers.get("content-language")).toBe("en");
  for (const [key, value] of Object.entries(schoolHoursResponseHeaders)) {
    expect(blocked.headers.get(key)).toBe(value);
  }
  const enHtml = await blocked.text();
  expect(enHtml).toContain('<html lang="en">');
  expect(enHtml).toContain("Please try again");
  expect(enHtml).toContain("Your saved report has not changed.");
  expect(mocks.retrieve).not.toHaveBeenCalled();

  const blockedZh = await GET(req("203.0.113.9", "zh"), {
    params: Promise.resolve({ token: validToken("legacy-61-zh") }),
  });
  expect(blockedZh.status).toBe(429);
  expect(blockedZh.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(blockedZh.headers.get("content-language")).toBe("zh");
  const zhHtml = await blockedZh.text();
  expect(zhHtml).toContain('<html lang="zh">');
  expect(zhHtml).toContain("请重试");
  expect(zhHtml).toContain("请稍后重试，已保存的报告未改变。");

  const headBlocked = await HEAD(req("203.0.113.9", "zh"), {
    params: Promise.resolve({ token: validToken("legacy-62") }),
  });
  expect(headBlocked.status).toBe(429);
  expect(headBlocked.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(headBlocked.headers.get("content-language")).toBe("zh");
  expect(await headBlocked.text()).toBe("");
  expect(mocks.retrieve).not.toHaveBeenCalled();
});

it("rejects malformed tokens after per-IP rate limiting without charging the global recipient read bucket", async () => {
  mocks.retrieve.mockResolvedValue({ status: "unavailable" });
  for (let i = 0; i < 650; i++) {
    const res = await GET(req(`192.0.2.${(i % 250) + 1}`), {
      params: Promise.resolve({ token: `malformed-${i}` }),
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  }
  expect(mocks.retrieve).not.toHaveBeenCalled();

  // Global read quota remains intact for a valid-format token from another IP.
  const healthyToken = validToken("healthy-report");
  const healthy = await GET(req("198.51.100.99"), {
    params: Promise.resolve({ token: healthyToken }),
  });
  expect(healthy.status).toBe(404);
  expect(mocks.retrieve).toHaveBeenCalledWith(mocks.database, healthyToken);

  // Per-IP rate limiting still blocks a single IP spamming malformed tokens.
  for (let i = 0; i < 60; i++) {
    const res = await GET(req("203.0.113.44"), {
      params: Promise.resolve({ token: `bad-${i}` }),
    });
    expect(res.status).toBe(404);
  }
  const ipBlocked = await GET(req("203.0.113.44"), {
    params: Promise.resolve({ token: "bad-overflow" }),
  });
  expect(ipBlocked.status).toBe(429);
});

it("rate limits v1 report reads globally across distinct IPs before DB lookup", async () => {
  mocks.retrieve.mockResolvedValue({ status: "unavailable" });
  for (let i = 0; i < 600; i++) {
    const res = await GET(req(`192.0.2.${(i % 250) + 1}`), {
      params: Promise.resolve({ token: validToken(`legacy-${i}`) }),
    });
    expect(res.status).toBe(404);
  }
  mocks.retrieve.mockClear();
  const blocked = await GET(req("198.51.100.250"), {
    params: Promise.resolve({ token: validToken("legacy-overflow") }),
  });
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(blocked.headers.get("referrer-policy")).toBe("no-referrer");
  expect(mocks.retrieve).not.toHaveBeenCalled();
});

it("checks per-IP limits before the global bucket so one blocked IP cannot exhaust global quota", async () => {
  mocks.retrieve.mockResolvedValue({ status: "unavailable" });
  for (let i = 0; i < 650; i++) {
    const res = await GET(req("203.0.113.77"), {
      params: Promise.resolve({ token: validToken(`flood-${i}`) }),
    });
    expect(res.status).toBe(i < 60 ? 404 : 429);
  }
  const healthyToken = validToken("healthy-token");
  const otherIp = await GET(req("198.51.100.88"), {
    params: Promise.resolve({ token: healthyToken }),
  });
  expect(otherIp.status).toBe(404);
  expect(mocks.retrieve).toHaveBeenCalledWith(mocks.database, healthyToken);
});

it.each([
  {
    locale: "en",
    title: "Please try again",
    copy: "Please try again shortly. Your saved report has not changed.",
  },
  {
    locale: "zh",
    title: "请重试",
    copy: "请稍后重试，已保存的报告未改变。",
  },
] as const)(
  "fails closed with localized $locale HTML 503 on GET and bodyless 503 on HEAD when v1 retrieval throws",
  async ({ locale, title, copy }) => {
    mocks.retrieve.mockRejectedValue(new Error("DB offline"));
    const getRes = await GET(req("198.51.100.55", locale), {
      params: Promise.resolve({ token: validToken(`legacy-error-${locale}`) }),
    });
    expect(getRes.status).toBe(503);
    expect(getRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(getRes.headers.get("content-language")).toBe(locale);
    for (const [key, value] of Object.entries(schoolHoursResponseHeaders)) {
      expect(getRes.headers.get(key)).toBe(value);
    }
    const html = await getRes.text();
    expect(html).toContain(`<html lang="${locale}">`);
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain(copy);

    const headRes = await HEAD(req("198.51.100.56", locale), {
      params: Promise.resolve({ token: validToken(`legacy-error-${locale}`) }),
    });
    expect(headRes.status).toBe(503);
    expect(headRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(headRes.headers.get("content-language")).toBe(locale);
    expect(await headRes.text()).toBe("");
    for (const [key, value] of Object.entries(schoolHoursResponseHeaders)) {
      expect(headRes.headers.get(key)).toBe(value);
    }
  },
);

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";
import type * as SchoolHoursRecipientModule from "~/server/school-hours-recipient";
import type * as SchoolHoursPublicModule from "~/server/school-hours-public";
import { schoolHoursResponseHeaders } from "~/server/school-hours-public";

const mocks = vi.hoisted(() => ({
  retrieve: vi.fn(),
  recipientState: vi.fn(),
  database: {},
}));

vi.mock("~/server/db", () => ({ db: mocks.database }));
vi.mock("~/server/school-hours-recipient", async (importOriginal) => {
  const actual = await importOriginal<typeof SchoolHoursRecipientModule>();
  return {
    ...actual,
    getSchoolHoursRecipientState: mocks.recipientState,
  };
});
vi.mock("~/server/school-hours-public", async (importOriginal) => {
  const actual = await importOriginal<typeof SchoolHoursPublicModule>();
  return {
    ...actual,
    retrieveSchoolHoursReport: mocks.retrieve,
  };
});

import { GET } from "./route";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});

const VALID_SIG = Buffer.alloc(32, 7).toString("base64url");
const v1Token = (id: string) => `v1.${id}.1.${VALID_SIG}`;
const v2Token = (id: string) => `v2.${id}.1.${VALID_SIG}`;

const req = (token: string, ip = "198.51.100.20", query = "") =>
  new Request(
    `https://school.example.test/reports/service-hours/${token}/csv${query}`,
    {
      headers: { "x-signup-client-ip": ip },
    },
  );

it.each([
  {
    locale: "en",
    query: "?lang=en",
    title: "Please try again",
    copy: "Please try again shortly. Your saved report has not changed.",
  },
  {
    locale: "zh",
    query: "?lang=zh",
    title: "请重试",
    copy: "请稍后重试，已保存的报告未改变。",
  },
] as const)(
  "returns localized $locale HTML 503 with full schoolHoursResponseHeaders on v2 CSV errors",
  async ({ locale, query, title, copy }) => {
    mocks.recipientState.mockRejectedValue(new Error("DB offline"));
    const token = v2Token(`synthetic-token-${locale}`);
    const res = await GET(req(token, "198.51.100.20", query), {
      params: Promise.resolve({ token }),
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-language")).toBe(locale);
    for (const [key, value] of Object.entries(schoolHoursResponseHeaders)) {
      expect(res.headers.get(key)).toBe(value);
    }
    const html = await res.text();
    expect(html).toContain(`<html lang="${locale}">`);
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain(copy);
  },
);

it.each([
  {
    locale: "en",
    query: "",
    title: "Please try again",
    copy: "Please try again shortly. Your saved report has not changed.",
  },
  {
    locale: "zh",
    query: "?lang=zh",
    title: "请重试",
    copy: "请稍后重试，已保存的报告未改变。",
  },
] as const)(
  "fails closed with localized $locale HTML 503 and full schoolHoursResponseHeaders when v1 CSV retrieval throws",
  async ({ locale, query, title, copy }) => {
    mocks.retrieve.mockRejectedValue(new Error("DB offline"));
    const token = v1Token(`legacy-error-token-${locale}`);
    const res = await GET(req(token, "198.51.100.55", query), {
      params: Promise.resolve({ token }),
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-language")).toBe(locale);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe(
      schoolHoursResponseHeaders["Cache-Control"],
    );
    expect(res.headers.get("x-robots-tag")).toBe(
      schoolHoursResponseHeaders["X-Robots-Tag"],
    );
    expect(res.headers.get("content-security-policy")).toBe(
      schoolHoursResponseHeaders["Content-Security-Policy"],
    );
    for (const [key, value] of Object.entries(schoolHoursResponseHeaders)) {
      expect(res.headers.get(key)).toBe(value);
    }
    const html = await res.text();
    expect(html).toContain(`<html lang="${locale}">`);
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain(copy);
  },
);

it("rejects malformed v1 and v2 tokens before decrementing global read quota or hitting the DB", async () => {
  mocks.retrieve.mockResolvedValue({ status: "unavailable" });
  for (let i = 0; i < 650; i++) {
    const malformed = i % 2 === 0 ? `legacy-${i}` : `v2.malformed-${i}`;
    const res = await GET(req(malformed, `192.0.2.${(i % 250) + 1}`), {
      params: Promise.resolve({ token: malformed }),
    });
    expect(res.status).toBe(404);
  }
  expect(mocks.retrieve).not.toHaveBeenCalled();
  expect(mocks.recipientState).not.toHaveBeenCalled();

  // Global read quota remains intact for a well-formed token from another IP.
  const valid = v1Token("healthy-after-malformed");
  const res = await GET(req(valid, "198.51.100.90"), {
    params: Promise.resolve({ token: valid }),
  });
  expect(res.status).toBe(404);
  expect(mocks.retrieve).toHaveBeenCalledWith(mocks.database, valid);
});

it.each([v1Token("legacy-token"), v2Token("recipient-token")])(
  "rate limits %s CSV reads per IP before DB lookup",
  async (token) => {
    mocks.retrieve.mockResolvedValue({ status: "unavailable" });
    mocks.recipientState.mockRejectedValue(new Error("unexpected"));
    for (let i = 0; i < 60; i++) {
      await GET(req(token, "203.0.113.42"), {
        params: Promise.resolve({ token }),
      });
    }
    mocks.retrieve.mockClear();
    mocks.recipientState.mockClear();
    const blocked = await GET(req(token, "203.0.113.42"), {
      params: Promise.resolve({ token }),
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    for (const [key, value] of Object.entries(schoolHoursResponseHeaders)) {
      expect(blocked.headers.get(key)).toBe(value);
    }
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.recipientState).not.toHaveBeenCalled();
  },
);

it("rate limits CSV reads globally across distinct IPs before DB lookup", async () => {
  mocks.retrieve.mockResolvedValue({ status: "unavailable" });
  for (let i = 0; i < 600; i++) {
    const token = v1Token(`legacy-${i}`);
    await GET(req(token, `192.0.2.${(i % 250) + 1}`), {
      params: Promise.resolve({ token }),
    });
  }
  mocks.retrieve.mockClear();
  const overflow = v2Token("overflow");
  const blocked = await GET(req(overflow, "198.51.100.250"), {
    params: Promise.resolve({ token: overflow }),
  });
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(mocks.retrieve).not.toHaveBeenCalled();
  expect(mocks.recipientState).not.toHaveBeenCalled();
});

it("checks per-IP limits before the global bucket so one blocked IP cannot exhaust global quota", async () => {
  mocks.retrieve.mockResolvedValue({ status: "unavailable" });
  for (let i = 0; i < 650; i++) {
    const token = v1Token(`flood-${i}`);
    const res = await GET(req(token, "203.0.113.77"), {
      params: Promise.resolve({ token }),
    });
    expect(res.status).toBe(i < 60 ? 404 : 429);
  }
  const healthy = v1Token("healthy-token");
  const otherIp = await GET(req(healthy, "198.51.100.88"), {
    params: Promise.resolve({ token: healthy }),
  });
  expect(otherIp.status).toBe(404);
  expect(mocks.retrieve).toHaveBeenCalledWith(mocks.database, healthy);
});

it.each([
  {
    locale: "en",
    query: "?lang=en",
    title: "Please try again",
    copy: "Please try again shortly. Your saved report has not changed.",
  },
  {
    locale: "zh",
    query: "?lang=zh",
    title: "请重试",
    copy: "请稍后重试，已保存的报告未改变。",
  },
] as const)(
  "returns localized $locale HTML 429 responses on per-IP and global CSV rate limits",
  async ({ locale, query, title, copy }) => {
    mocks.retrieve.mockResolvedValue({ status: "unavailable" });
    const token = v1Token(`localized-${locale}`);

    // Exhaust per-IP limit.
    for (let i = 0; i < 60; i++) {
      await GET(req(token, "203.0.113.10", query), {
        params: Promise.resolve({ token }),
      });
    }
    const ipBlocked = await GET(req(token, "203.0.113.10", query), {
      params: Promise.resolve({ token }),
    });
    expect(ipBlocked.status).toBe(429);
    expect(ipBlocked.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(ipBlocked.headers.get("content-language")).toBe(locale);
    expect(Number(ipBlocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
    for (const [key, value] of Object.entries(schoolHoursResponseHeaders)) {
      expect(ipBlocked.headers.get(key)).toBe(value);
    }
    const ipHtml = await ipBlocked.text();
    expect(ipHtml).toContain(`<html lang="${locale}">`);
    expect(ipHtml).toContain(`<title>${title}</title>`);
    expect(ipHtml).toContain(copy);

    // Exhaust global limit across distinct IPs.
    resetRateLimitsForTest();
    for (let i = 0; i < 600; i++) {
      const t = v1Token(`global-${locale}-${i}`);
      await GET(req(t, `192.0.2.${(i % 250) + 1}`, query), {
        params: Promise.resolve({ token: t }),
      });
    }
    const globalBlocked = await GET(req(token, "198.51.100.251", query), {
      params: Promise.resolve({ token }),
    });
    expect(globalBlocked.status).toBe(429);
    expect(globalBlocked.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(globalBlocked.headers.get("content-language")).toBe(locale);
    expect(
      Number(globalBlocked.headers.get("retry-after")),
    ).toBeGreaterThanOrEqual(1);
    for (const [key, value] of Object.entries(schoolHoursResponseHeaders)) {
      expect(globalBlocked.headers.get(key)).toBe(value);
    }
    const globalHtml = await globalBlocked.text();
    expect(globalHtml).toContain(`<html lang="${locale}">`);
    expect(globalHtml).toContain(`<title>${title}</title>`);
    expect(globalHtml).toContain(copy);
  },
);

it("tracks in-flight requests during CSV GET and returns count to 0 after settlement", async () => {
  let release: (() => void) | undefined;
  mocks.retrieve.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        expect(getInFlightRequestCount()).toBe(1);
        release = () => resolve({ status: "unavailable" });
      }),
  );
  const token = v1Token("inflight-csv");
  const pending = GET(req(token, "198.51.100.70"), {
    params: Promise.resolve({ token }),
  });
  try {
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(getInFlightRequestCount()).toBe(1);
    release!();
    release = undefined;
    expect((await pending).status).toBe(404);
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    release?.();
    await Promise.allSettled([pending]);
  }
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HelpArticle, HelpAudience } from "~/lib/help/types";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";

const mock = vi.hoisted(() => {
  const t = (en: string, zh = en) => ({ en, zh });
  const makeArticle = (
    slug: string,
    audience: HelpAudience,
    stepBody: string,
  ): HelpArticle => ({
    slug,
    audience,
    title: t(`Title ${slug}`, `标题 ${slug}`),
    summary: t(`Summary ${slug}`, `摘要 ${slug}`),
    route: `/route/${slug}`,
    prerequisites: [t(`Prereq ${slug}`)],
    steps: [{ title: t(`Step ${slug}`), body: t(stepBody) }],
    expected: t(`Expected ${slug}`),
    explanation: [t(`Explanation ${slug}`)],
    troubleshooting: [
      { problem: t(`Problem ${slug}`), solution: t(`Solution ${slug}`) },
    ],
    covers: [`cover-${slug}`],
    sources: ["synthetic.ts"],
  });
  return {
    auth: vi.fn(),
    access: vi.fn(),
    articles: [
      makeArticle("public-guide", "public", "Public body token"),
      makeArticle("tutor-guide", "tutor", "Tutor secret token"),
      makeArticle("staff-guide", "staff", "Staff operations token"),
      makeArticle("head-guide", "head", "Head-only governance token"),
    ],
  };
});

vi.mock("~/server/auth", () => ({ auth: mock.auth }));
vi.mock("~/server/help/access", () => ({ getHelpAccess: mock.access }));
vi.mock("~/lib/help/catalogue", () => ({
  helpArticles: mock.articles,
}));
vi.mock("~/server/help/assets", () => ({
  helpPrivateHeaders: {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Cookie",
  },
}));

import { GET } from "./route";

function expectPrivateHeaders(response: Response) {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toBe("Cookie");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest("public-endpoints");
  resetRateLimitsForTest("authenticated");
  resetShutdownStateForTest();
  mock.auth.mockResolvedValue(null);
  mock.access.mockResolvedValue({
    audiences: ["public"] as HelpAudience[],
    downloadableAudiences: ["public"] as HelpAudience[],
    canDownload: false,
    authenticated: false,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest("public-endpoints");
  resetRateLimitsForTest("authenticated");
  resetShutdownStateForTest();
});

it("filters strictly by live access.audiences (NEVER downloadableAudiences) with private no-store headers", async () => {
  mock.auth.mockResolvedValue({ user: { id: "staff-1" } });
  mock.access.mockResolvedValue({
    // Staff can download tutor handbooks for training, but does NOT have tutor guide audience.
    audiences: ["public", "staff"] as HelpAudience[],
    downloadableAudiences: ["public", "tutor", "staff", "head"] as HelpAudience[],
    canDownload: true,
    authenticated: true,
  });

  const res = await GET(
    new Request("https://school.example/api/help/search-index?locale=en"),
  );
  expect(res.status).toBe(200);
  expectPrivateHeaders(res);
  const body = (await res.json()) as {
    locale: string;
    index: Record<string, string>;
  };
  expect(body.locale).toBe("en");
  expect(Object.keys(body.index).sort()).toEqual(["public-guide", "staff-guide"]);
  expect(body.index["public-guide"]).toContain("public body token");
  expect(body.index["staff-guide"]).toContain("staff operations token");
  expect(body.index["tutor-guide"]).toBeUndefined();
  expect(body.index["head-guide"]).toBeUndefined();
});

it("immediately reflects live account downgrade on subsequent requests", async () => {
  mock.auth.mockResolvedValue({ user: { id: "user-1" } });
  mock.access.mockResolvedValueOnce({
    audiences: ["public", "tutor", "head"] as HelpAudience[],
    downloadableAudiences: ["public", "tutor", "head"] as HelpAudience[],
    canDownload: true,
    authenticated: true,
  });

  const before = await GET(
    new Request("https://school.example/api/help/search-index?locale=en"),
  );
  expect(before.status).toBe(200);
  const beforeBody = (await before.json()) as { index: Record<string, string> };
  expect(Object.keys(beforeBody.index)).toContain("head-guide");

  // Session downgraded / suspended -> only public audience remains.
  mock.access.mockResolvedValueOnce({
    audiences: ["public"] as HelpAudience[],
    downloadableAudiences: ["public"] as HelpAudience[],
    canDownload: false,
    authenticated: false,
  });
  const after = await GET(
    new Request("https://school.example/api/help/search-index?locale=en"),
  );
  expect(after.status).toBe(200);
  expectPrivateHeaders(after);
  const afterBody = (await after.json()) as { index: Record<string, string> };
  expect(Object.keys(afterBody.index)).toEqual(["public-guide"]);
  expect(afterBody.index["head-guide"]).toBeUndefined();
  expect(afterBody.index["tutor-guide"]).toBeUndefined();
});

it("rejects unsupported locales with 400 and tracks in-flight shutdown barrier", async () => {
  const bad = await GET(
    new Request("https://school.example/api/help/search-index?locale=fr"),
  );
  expect(bad.status).toBe(400);
  expectPrivateHeaders(bad);

  let releaseAuth!: (value: unknown) => void;
  mock.auth.mockReturnValueOnce(
    new Promise((resolve) => {
      releaseAuth = resolve;
    }),
  );
  const pending = GET(
    new Request("https://school.example/api/help/search-index?locale=zh"),
  );
  expect(getInFlightRequestCount()).toBe(1);
  releaseAuth(null);
  const res = await pending;
  expect(res.status).toBe(200);
  expect(getInFlightRequestCount()).toBe(0);
  const body = (await res.json()) as { locale: string; index: Record<string, string> };
  expect(body.locale).toBe("zh");
  expect(body.index["public-guide"]).toContain("标题 public-guide");
});

it("returns 503 with private no-store headers on unexpected access lookup failure", async () => {
  mock.access.mockRejectedValueOnce(new Error("DB unavailable"));
  const res = await GET(
    new Request("https://school.example/api/help/search-index?locale=en"),
  );
  expect(res.status).toBe(503);
  expectPrivateHeaders(res);
});

it("enforces per-IP and per-user rate limits with 429, Retry-After, private headers, and bucket isolation", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  // 1. Per-IP cap (60/min) blocks the 61st request with 429 + Retry-After before hitting auth/access.
  for (let i = 0; i < 60; i++) {
    const res = await GET(
      new Request("https://school.example/api/help/search-index?locale=en", {
        headers: { "x-signup-client-ip": "192.0.2.40" },
      }),
    );
    expect(res.status).toBe(200);
  }
  mock.auth.mockClear();
  const ipLimited = await GET(
    new Request("https://school.example/api/help/search-index?locale=en", {
      headers: { "x-signup-client-ip": "192.0.2.40" },
    }),
  );
  expect(ipLimited.status).toBe(429);
  expectPrivateHeaders(ipLimited);
  expect(Number(ipLimited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(mock.auth).not.toHaveBeenCalled();

  // 2. Different IP is unaffected; authenticated per-user cap (60/min) is isolated per user across IPs.
  mock.auth.mockResolvedValue({ user: { id: "user-rl-1" } });
  mock.access.mockResolvedValue({
    audiences: ["public", "account"] as HelpAudience[],
    downloadableAudiences: ["public", "account"] as HelpAudience[],
    canDownload: false,
    authenticated: true,
  });
  for (let i = 0; i < 60; i++) {
    const res = await GET(
      new Request("https://school.example/api/help/search-index?locale=en", {
        headers: { "x-signup-client-ip": `192.0.2.${100 + (i % 20)}` },
      }),
    );
    expect(res.status).toBe(200);
  }
  const userLimited = await GET(
    new Request("https://school.example/api/help/search-index?locale=en", {
      headers: { "x-signup-client-ip": "192.0.2.201" },
    }),
  );
  expect(userLimited.status).toBe(429);
  expectPrivateHeaders(userLimited);
  expect(Number(userLimited.headers.get("retry-after"))).toBeGreaterThanOrEqual(
    1,
  );

  // Another authenticated user on a fresh IP succeeds independently.
  mock.auth.mockResolvedValue({ user: { id: "user-rl-2" } });
  const otherUser = await GET(
    new Request("https://school.example/api/help/search-index?locale=en", {
      headers: { "x-signup-client-ip": "192.0.2.202" },
    }),
  );
  expect(otherUser.status).toBe(200);
});

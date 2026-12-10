import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  rateLimitEntryCountForTest,
  resetRateLimitsForTest,
} from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";
const mock = vi.hoisted(() => ({ feed: vi.fn(), database: {} }));
vi.mock("~/server/db", () => ({ db: mock.database }));
vi.mock("~/server/session-planning-calendar", () => ({ sessionCalendarFeed: mock.feed }));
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
const validToken = (label = "synthetic") =>
  `${label}-${"A".repeat(43)}`.slice(0, 43);
const DEFAULT_TOKEN = validToken("synthetic-token");
const request = (ip = "198.51.100.10", token = DEFAULT_TOKEN) =>
  new Request(`https://school.example.test/api/session-calendar/${token}`, {
    headers: { "x-signup-client-ip": ip },
  });
const context = (token = DEFAULT_TOKEN) => ({
  params: Promise.resolve({ token }),
});

it("serves a private, non-cacheable calendar without interactive cookie authorization", async () => {
  mock.feed.mockResolvedValue("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  const response = await GET(request(), context());
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-robots-tag")).toContain("noindex");
  expect(response.headers.get("etag")).toMatch(/^"[a-f0-9]{32}"$/);
  expect(mock.feed).toHaveBeenCalledWith(mock.database, DEFAULT_TOKEN);
});

it("returns 304 Not Modified when If-None-Match matches the calendar ETag while still rejecting revoked tokens", async () => {
  mock.feed.mockResolvedValue("BEGIN:VCALENDAR\r\nSUMMARY:Test\r\nEND:VCALENDAR\r\n");
  const initial = await GET(request(), context());
  expect(initial.status).toBe(200);
  const etag = initial.headers.get("etag")!;
  expect(etag).toMatch(/^"[a-f0-9]{32}"$/);

  const conditional = (ifNoneMatch: string) =>
    new Request(`https://school.example.test/api/session-calendar/${DEFAULT_TOKEN}`, {
      headers: { "x-signup-client-ip": "198.51.100.10", "if-none-match": ifNoneMatch },
    });

  const exactMatch = await GET(conditional(etag), context());
  expect(exactMatch.status).toBe(304);
  expect(exactMatch.headers.get("etag")).toBe(etag);
  expect(exactMatch.headers.get("cache-control")).toBe("private, no-store");
  expect(await exactMatch.text()).toBe("");

  const weakListMatch = await GET(conditional(`"other", W/${etag}`), context());
  expect(weakListMatch.status).toBe(304);

  const mismatch = await GET(conditional(`"00000000000000000000000000000000"`), context());
  expect(mismatch.status).toBe(200);
  expect(await mismatch.text()).toContain("SUMMARY:Test");

  mock.feed.mockResolvedValueOnce(null);
  const revoked = await GET(conditional(etag), context());
  expect(revoked.status).toBe(404);
});

it("reveals no identity or token for revoked and unavailable subscriptions", async () => {
  mock.feed.mockResolvedValue(null);
  const invalid = await GET(request(), context());
  expect(invalid.status).toBe(404);
  mock.feed.mockRejectedValue(new Error("PRIVATE TOKEN AND IDENTITY"));
  const failed = await GET(request(), context());
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain("PRIVATE");
  expect(await invalid.text()).not.toContain(DEFAULT_TOKEN);
});

it("rejects malformed tokens before allocating token or global rate-limit buckets", async () => {
  mock.feed.mockResolvedValue("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  for (let i = 0; i < 650; i++) {
    const malformed = i % 3 === 0 ? `short-${i}` : i % 3 === 1 ? "bad token!@#$" : "x".repeat(129);
    const res = await GET(
      request(`192.0.2.${(i % 250) + 1}`, malformed),
      context(malformed),
    );
    expect(res.status).toBe(404);
  }
  expect(mock.feed).not.toHaveBeenCalled();

  const healthy = await GET(request("198.51.100.88"), context(validToken("healthy")));
  expect(healthy.status).toBe(200);
});

it("rate limits per token hash with Retry-After and private headers before DB lookup and global quota", async () => {
  mock.feed.mockResolvedValue("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  const hotToken = validToken("shared-token");
  for (let i = 0; i < 650; i++) {
    const res = await GET(
      request(`198.51.100.${(i % 250) + 1}`, hotToken),
      context(hotToken),
    );
    expect(res.status).toBe(i < 30 ? 200 : 429);
  }
  mock.feed.mockClear();
  const blocked = await GET(request("198.51.100.251", hotToken), context(hotToken));
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(blocked.headers.get("cache-control")).toBe("private, no-store");
  expect(blocked.headers.get("referrer-policy")).toBe("no-referrer");
  expect(blocked.headers.get("x-robots-tag")).toContain("noindex");
  expect(mock.feed).not.toHaveBeenCalled();

  // A hot token blocked by per-token rate limit must not exhaust the global bucket.
  const otherToken = validToken("other-healthy");
  const other = await GET(request("198.51.100.252", otherToken), context(otherToken));
  expect(other.status).toBe(200);
});

it("rate limits per IP across rotating tokens before DB lookup", async () => {
  mock.feed.mockResolvedValue(null);
  for (let i = 0; i < 60; i++) {
    const tok = validToken(`token-${i}`);
    const res = await GET(request("203.0.113.5", tok), context(tok));
    expect(res.status).toBe(404);
  }
  mock.feed.mockClear();
  const tok61 = validToken("token-61");
  const blocked = await GET(request("203.0.113.5", tok61), context(tok61));
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(blocked.headers.get("referrer-policy")).toBe("no-referrer");
  expect(mock.feed).not.toHaveBeenCalled();
});

it("rate limits globally across distinct IPs and tokens", async () => {
  mock.feed.mockResolvedValue(null);
  for (let i = 0; i < 600; i++) {
    const tok = validToken(`global-${i}`);
    const res = await GET(
      request(`192.0.2.${(i % 250) + 1}`, tok),
      context(tok),
    );
    expect(res.status).toBe(404);
  }
  mock.feed.mockClear();
  const overflow = validToken("global-overflow");
  const blocked = await GET(request("198.51.100.250", overflow), context(overflow));
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(mock.feed).not.toHaveBeenCalled();
});

it("checks per-IP limits before the global bucket so one blocked IP cannot exhaust global quota", async () => {
  mock.feed.mockResolvedValue("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  for (let i = 0; i < 650; i++) {
    const tok = validToken(`flood-${i}`);
    const res = await GET(request("203.0.113.77", tok), context(tok));
    expect(res.status).toBe(i < 60 ? 200 : 429);
  }
  const healthy = validToken("healthy-token");
  const otherIp = await GET(request("198.51.100.88", healthy), context(healthy));
  expect(otherIp.status).toBe(200);
});

it("rejects 32-42 and 44-128 char tokens with 404 before allocating token or global buckets", async () => {
  mock.feed.mockResolvedValue("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  const wrongLengths = [
    "a".repeat(32),
    "b".repeat(42),
    "c".repeat(44),
    "d".repeat(64),
    "e".repeat(128),
  ];
  for (const token of wrongLengths) {
    const res = await GET(request("198.51.100.40", token), context(token));
    expect(res.status).toBe(404);
  }
  expect(mock.feed).not.toHaveBeenCalled();
  // Only the single IP bucket was recorded — zero token or global entries allocated.
  expect(rateLimitEntryCountForTest("session-calendar")).toBe(1);

  const valid = validToken("exact-43");
  const ok = await GET(request("198.51.100.41", valid), context(valid));
  expect(ok.status).toBe(200);
});

it("does not allocate per-token buckets once globalLimit is saturated and recovers immediately after window reset", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(100_000);
    mock.feed.mockResolvedValue("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");

    // First 600 distinct 43-char tokens across 200 IPs saturate the global limit.
    for (let i = 0; i < 600; i++) {
      const tok = validToken(`sat-${i}`);
      const res = await GET(
        request(`198.51.100.${(i % 200) + 1}`, tok),
        context(tok),
      );
      expect(res.status).toBe(200);
    }
    const entriesAtSaturation = rateLimitEntryCountForTest("session-calendar");
    // 200 IP buckets + 1 global bucket + 600 token buckets = 801 entries.
    expect(entriesAtSaturation).toBe(801);

    // Late in the window, flood >10,000 distinct random 43-char tokens across the same 200 IPs
    // (staying under 60/min per IP so requests reach the global check).
    vi.setSystemTime(150_000);
    mock.feed.mockClear();
    for (let i = 0; i < 10_400; i++) {
      const ipIndex = (i % 200) + 1;
      const tok = validToken(`flood-${i}`);
      const res = await GET(
        request(`198.51.100.${ipIndex}`, tok),
        context(tok),
      );
      expect(res.status).toBe(429);
    }
    expect(mock.feed).not.toHaveBeenCalled();
    // Zero new session-calendar:token:* entries were allocated past global saturation.
    expect(rateLimitEntryCountForTest("session-calendar")).toBe(
      entriesAtSaturation,
    );

    // Once the 60s window from t=100_000 expires, a legitimate subscriber on a fresh IP succeeds immediately.
    vi.setSystemTime(160_001);
    const subscriber = validToken("legit-subscriber");
    const recovered = await GET(
      request("203.0.113.200", subscriber),
      context(subscriber),
    );
    expect(recovered.status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a single hot token capped at 30/min without draining the remaining 570 global slots", async () => {
  mock.feed.mockResolvedValue("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  const hot = validToken("hot-token");
  for (let i = 0; i < 120; i++) {
    const res = await GET(
      request(`192.0.2.${(i % 200) + 1}`, hot),
      context(hot),
    );
    expect(res.status).toBe(i < 30 ? 200 : 429);
  }

  // Remaining 570 global requests for distinct tokens must still be admitted.
  for (let i = 0; i < 570; i++) {
    const tok = validToken(`other-${i}`);
    const res = await GET(
      request(`203.0.113.${(i % 200) + 1}`, tok),
      context(tok),
    );
    expect(res.status).toBe(200);
  }

  // The 601st global request is now rejected.
  const over = validToken("over-limit");
  const blocked = await GET(request("198.51.100.250", over), context(over));
  expect(blocked.status).toBe(429);
});

it("tracks in-flight requests during calendar GET and returns count to 0 after settlement", async () => {
  let release: (() => void) | undefined;
  mock.feed.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        expect(getInFlightRequestCount()).toBe(1);
        release = () => resolve("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
      }),
  );
  const pending = GET(request("198.51.100.90"), context());
  try {
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(getInFlightRequestCount()).toBe(1);
    release!();
    release = undefined;
    expect((await pending).status).toBe(200);
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    release?.();
    await Promise.allSettled([pending]);
  }
});

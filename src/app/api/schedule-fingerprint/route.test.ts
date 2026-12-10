import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  readSchedulePollFingerprint: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/db", () => ({ db: { synthetic: true } }));
vi.mock("~/server/shutdown", () => ({
  withInFlightRequest: <T,>(fn: () => Promise<T>) => fn(),
}));
vi.mock("~/server/session-planning/poll-fingerprint", () => ({
  readSchedulePollFingerprint: mocks.readSchedulePollFingerprint,
}));

import { GET } from "./route";

describe("GET /api/schedule-fingerprint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({
      user: { id: "user-1" },
      tutorId: "tutor-1",
      historyAccessRevision: 2,
    });
    mocks.readSchedulePollFingerprint.mockResolvedValue({
      agenda: "aaaa1111bbbb",
      calendar: "cccc2222dddd",
      interviews: "eeee3333ffff",
      meetings: "000044449999",
    });
  });

  it("returns compact JSON with ETag and 304 Not Modified (0-byte body) when If-None-Match matches", async () => {
    const first = await GET(
      new Request(
        "http://localhost/api/schedule-fingerprint?role=tutor&r=1&i=1&m=1",
      ),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const etag = first.headers.get("etag");
    expect(etag).toBe(
      '"aaaa1111bbbb.cccc2222dddd.eeee3333ffff.000044449999"',
    );
    expect(await first.json()).toEqual({
      a: "aaaa1111bbbb",
      c: "cccc2222dddd",
      i: "eeee3333ffff",
      m: "000044449999",
    });

    const second = await GET(
      new Request(
        "http://localhost/api/schedule-fingerprint?role=tutor&r=1&i=1&m=1",
        { headers: { "if-none-match": `W/${etag}` } },
      ),
    );
    expect(second.status).toBe(304);
    expect(second.headers.get("cache-control")).toBe("private, no-store");
    expect(second.headers.get("etag")).toBe(etag);
    expect(await second.text()).toBe("");
  });

  it("returns 401 when unauthenticated or when historyAccessRevision is stale, and 403 when forbidden", async () => {
    mocks.auth.mockResolvedValueOnce(null);
    const unauth = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutor"),
    );
    expect(unauth.status).toBe(401);

    mocks.readSchedulePollFingerprint.mockRejectedValueOnce(
      new TRPCError({ code: "UNAUTHORIZED" }),
    );
    const stale = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutor"),
    );
    expect(stale.status).toBe(401);

    mocks.readSchedulePollFingerprint.mockRejectedValueOnce(
      new TRPCError({ code: "FORBIDDEN" }),
    );
    const forbidden = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutee"),
    );
    expect(forbidden.status).toBe(403);
  });
});

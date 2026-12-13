import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  peekRateLimit,
  resetRateLimitsForTest,
} from "~/server/rate-limit";
import { sessionPlanningRouter } from "~/server/api/routers/session-planning";
import { readSchedulePollFingerprint } from "./poll-fingerprint";

function baseRow(overrides: Record<string, unknown> = {}) {
  return {
    accountAlive: true,
    accountVerified: true,
    accountOk: true,
    tutorExists: true,
    tutorRevoked: false,
    tutorStatus: "ACTIVE",
    tuteeMember: true,
    hasTutorId: true,
    hasTuteePolicy: true,
    timeZone: "Asia/Shanghai",
    cohortCount: 4n,
    cohortMaxUpdatedAt: new Date("2026-10-26T00:00:00.000Z"),
    cohortVersionSum: 4n,
    cohortEndedScheduledCount: 0n,
    cohortStartedScheduledCount: 1n,
    participantCount: 4n,
    participantMaxUpdatedAt: new Date("2026-10-26T00:00:00.000Z"),
    participantVersionSum: 4n,
    sessionCount: 0n,
    sessionMaxUpdatedAt: null,
    requestCount: 1n,
    requestOpenCount: 1n,
    requestMaxUpdatedAt: new Date("2026-10-26T01:00:00.000Z"),
    requestVersionSum: 1n,
    responseCount: 2n,
    responsePendingCount: 1n,
    responseMaxDeliveredAt: new Date("2026-10-26T01:05:00.000Z"),
    responseMaxRespondedAt: null,
    responseMaxDeadline: new Date("2026-10-27T01:05:00.000Z"),
    suggestionCount: 0n,
    suggestionUnusedCount: 0n,
    suggestionMaxCreatedAt: null,
    suggestionMaxUsedAt: null,
    suggestionVersionSum: 0n,
    noticeCount: 10n,
    noticeActionableCount: 0n,
    noticeMaxUpdatedAt: new Date("2026-10-25T10:00:00.000Z"),
    executionCount: 0n,
    executionRevisionSum: 0n,
    schoolCalCount: 5n,
    schoolCalMaxUpdatedAt: new Date("2026-10-20T00:00:00.000Z"),
    schoolCalVersionSum: 5n,
    schoolCalRevSum: 5n,
    programCalCount: 1n,
    programCalMaxUpdatedAt: new Date("2026-10-20T00:00:00.000Z"),
    programCalVersionSum: 1n,
    refreshCount: 0n,
    refreshMaxUpdatedAt: null,
    refreshVersionSum: 0n,
    roomCount: 10n,
    roomHashSum: 12345n,
    pairingCount: 2n,
    pairingRoomVersionSum: 2n,
    pairingHashSum: 9999n,
    interviewFeatureEnabled: true,
    serviceHoursFeatureEnabled: true,
    interviewAssignmentCount: 1n,
    interviewHeadCount: 0n,
    interviewAppMaxUpdatedAt: new Date("2026-10-26T02:00:00.000Z"),
    interviewCompletedMaxAt: null,
    interviewValidCount: 1n,
    interviewPastOpenCount: 0n,
    interviewUnscheduledCount: 0n,
    interviewVoteCount: 0n,
    interviewVoteHashSum: 0n,
    interviewPendingApprovalCount: 0n,
    interviewPendingApprovalMaxAt: null,
    meetingsFeatureEnabled: true,
    meetingCount: 1n,
    meetingMaxDate: new Date("2026-10-30T07:00:00.000Z"),
    meetingUpcomingCount: 1n,
    meetingExcusableCount: 1n,
    meetingHashSum: 777n,
    meetingAttendanceCount: 1n,
    meetingAttendanceMaxExcusedAt: null,
    meetingAttendanceHashSum: 555n,
    ...overrides,
  };
}

describe("readSchedulePollFingerprint", () => {
  it("returns stable 12-char digests in one SQL query and omits unrequested buckets", async () => {
    const db = { $queryRaw: vi.fn().mockResolvedValue([baseRow()]) };
    const now = new Date("2026-10-26T08:00:00.000Z");

    const first = await readSchedulePollFingerprint(
      db as never,
      { id: "user-1", tutorId: "tutor-1" },
      { role: "tutor", includeInterviews: true, includeMeetings: true },
      now,
    );
    const second = await readSchedulePollFingerprint(
      db as never,
      { id: "user-1", tutorId: "tutor-1" },
      { role: "tutor", includeInterviews: true, includeMeetings: true },
      now,
    );

    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    expect(first).toEqual(second);
    expect(first.agenda).toMatch(/^[0-9a-f]{12}$/);
    expect(first.calendar).toMatch(/^[0-9a-f]{12}$/);
    expect(first.interviews).toMatch(/^[0-9a-f]{12}$/);
    expect(first.meetings).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(first).length).toBeLessThan(120);

    const tutee = await readSchedulePollFingerprint(
      db as never,
      { id: "user-1" },
      { role: "tutee", includeInterviews: true, includeMeetings: true },
      now,
    );
    expect(tutee.interviews).toBeUndefined();
    expect(tutee.meetings).toBeUndefined();
  });

  it("changes only the affected bucket when data changes", async () => {
    const now = new Date("2026-10-26T08:00:00.000Z");
    const dbA = { $queryRaw: vi.fn().mockResolvedValue([baseRow()]) };
    const dbB = {
      $queryRaw: vi
        .fn()
        .mockResolvedValue([baseRow({ meetingAttendanceHashSum: 556n })]),
    };

    const a = await readSchedulePollFingerprint(
      dbA as never,
      { id: "user-1", tutorId: "tutor-1" },
      { role: "tutor", includeInterviews: true, includeMeetings: true },
      now,
    );
    const b = await readSchedulePollFingerprint(
      dbB as never,
      { id: "user-1", tutorId: "tutor-1" },
      { role: "tutor", includeInterviews: true, includeMeetings: true },
      now,
    );

    expect(b.meetings).not.toBe(a.meetings);
    expect(b.agenda).toBe(a.agenda);
    expect(b.calendar).toBe(a.calendar);
    expect(b.interviews).toBe(a.interviews);
  });

  it("fails closed with UNAUTHORIZED or FORBIDDEN when account or role access is revoked", async () => {
    const staleRevDb = {
      $queryRaw: vi.fn().mockResolvedValue([baseRow({ accountAlive: false })]),
    };
    await expect(
      readSchedulePollFingerprint(
        staleRevDb as never,
        { id: "user-1", tutorId: "tutor-1", historyAccessRevision: 1 },
        { role: "tutor" },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const revokedDb = {
      $queryRaw: vi.fn().mockResolvedValue([baseRow({ accountOk: false })]),
    };
    await expect(
      readSchedulePollFingerprint(
        revokedDb as never,
        { id: "user-1", tutorId: "tutor-1" },
        { role: "tutor" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const noTuteePolicyDb = {
      $queryRaw: vi
        .fn()
        .mockResolvedValue([baseRow({ hasTuteePolicy: false })]),
    };
    await expect(
      readSchedulePollFingerprint(
        noTuteePolicyDb as never,
        { id: "user-1" },
        { role: "tutee" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("sessionPlanning.pollFingerprint live-poll rate-limit gating", () => {
  beforeEach(() => {
    resetRateLimitsForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetRateLimitsForTest();
  });

  it("rejects unauthenticated pollFingerprint calls without consuming live-poll:fp:global", async () => {
    vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fakeDb = {
      $queryRaw: vi.fn().mockResolvedValue([baseRow()]),
    };

    // 2,500 unauthenticated calls across 5 IPs (> 2,400 global cap) must NOT consume live-poll:fp:global.
    for (let ip = 1; ip <= 5; ip++) {
      const unauthCaller = sessionPlanningRouter.createCaller({
        db: fakeDb as never,
        session: null,
        headers: new Headers({ "x-signup-client-ip": `198.51.100.${ip}` }),
      });
      for (let j = 0; j < 500; j++) {
        await expect(
          unauthCaller.pollFingerprint({ role: "tutor" }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      }
    }
    expect(fakeDb.$queryRaw).not.toHaveBeenCalled();
    expect(
      peekRateLimit("live-poll:fp:global", { max: 2_400, windowMs: 60_000 }),
    ).toEqual({ ok: true, remaining: 2_400, retryAfterMs: 0 });

    // An authenticated caller succeeds and consumes exactly 1 hit from live-poll:fp:global.
    const authedCaller = sessionPlanningRouter.createCaller({
      db: fakeDb as never,
      session: {
        user: { id: "user-1" },
        tutorId: "tutor-1",
        historyAccessRevision: 0,
        expires: new Date(Date.now() + 60_000).toISOString(),
      } as never,
      headers: new Headers({ "x-signup-client-ip": "203.0.113.52" }),
    });
    const fp = await authedCaller.pollFingerprint({ role: "tutor" });
    expect(fp.agenda).toMatch(/^[a-f0-9]{12}$/);
    expect(fakeDb.$queryRaw).toHaveBeenCalledTimes(1);
    expect(
      peekRateLimit("live-poll:fp:global", { max: 2_400, windowMs: 60_000 })
        .remaining,
    ).toBe(2_399);
  });
});

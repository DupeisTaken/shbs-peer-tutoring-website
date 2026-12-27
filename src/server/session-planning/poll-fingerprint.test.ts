import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
    accountRole: "TUTOR",
    accountVerified: true,
    accountOk: true,
    tutorExists: true,
    tutorRevoked: false,
    tutorStatus: "ACTIVE",
    tuteeMember: true,
    hasTutorId: true,
    hasTuteePolicy: true,
    timeZone: "Asia/Shanghai",
    meetingExcuseCutoffMinutes: 45,
    tuteeSessionExcuseCutoffDays: 1,
    tuteeSessionExcuseCutoffTimeEnabled: true,
    tuteeSessionExcuseCutoffMinutes: 1320,
    cohortCount: 4n,
    cohortMaxUpdatedAt: new Date("2026-10-26T00:00:00.000Z"),
    cohortVersionSum: 4n,
    cohortEndedScheduledCount: 0n,
    cohortStartedScheduledCount: 1n,
    cohortPastTuteeExcuseCutoffCount: 0n,
    excuseCount: 0n,
    excuseMaxUpdatedAt: null,
    excuseVersionSum: 0n,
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

    for (const override of [
      { tuteeSessionExcuseCutoffDays: 2 },
      { tuteeSessionExcuseCutoffTimeEnabled: false },
      { tuteeSessionExcuseCutoffMinutes: 1260 },
      { cohortPastTuteeExcuseCutoffCount: 1n },
    ]) {
      const dbChanged = {
        $queryRaw: vi.fn().mockResolvedValue([baseRow(override)]),
      };
      const changed = await readSchedulePollFingerprint(
        dbChanged as never,
        { id: "user-1", tutorId: "tutor-1" },
        { role: "tutor", includeInterviews: true, includeMeetings: true },
        now,
      );
      expect(changed.agenda).not.toBe(a.agenda);
      expect(changed.calendar).toBe(a.calendar);
      expect(changed.interviews).toBe(a.interviews);
      expect(changed.meetings).toBe(a.meetings);
    }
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

    // Expired or missing authTime under cookie fast-path fails closed with UNAUTHORIZED.
    const now = new Date("2026-12-27T00:00:00.000Z");
    const tutorDb = {
      $queryRaw: vi.fn().mockResolvedValue([baseRow({ accountRole: "TUTOR" })]),
    };
    await expect(
      readSchedulePollFingerprint(
        tutorDb as never,
        {
          id: "user-1",
          tutorId: "tutor-1",
          sessionVersion: 1,
          authTime: now.getTime() - 31 * 24 * 60 * 60_000,
          requireAuthTime: true,
        },
        { role: "tutor" },
        now,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const adminDb = {
      $queryRaw: vi.fn().mockResolvedValue([baseRow({ accountRole: "ADMIN" })]),
    };
    await expect(
      readSchedulePollFingerprint(
        adminDb as never,
        {
          id: "admin-1",
          tutorId: "tutor-1",
          sessionVersion: 1,
          authTime: now.getTime() - 8 * 24 * 60 * 60_000,
          requireAuthTime: true,
        },
        { role: "tutor" },
        now,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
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

  it("references only valid Prisma schema tables and columns and preserves policy_owners guards", async () => {
    const capturedQueries: string[] = [];
    const fakeDb = {
      $queryRaw: vi.fn(
        async (query: TemplateStringsArray | { strings: readonly string[] }) => {
          const sql = Array.isArray(query)
            ? query.join("?")
            : (query as { strings: readonly string[] }).strings.join("?");
          capturedQueries.push(sql);
          return [baseRow()];
        },
      ),
    };

    await readSchedulePollFingerprint(
      fakeDb as never,
      { id: "user-1", tutorId: "tutor-1" },
      {
        role: "tutor",
        includeRecurringSchedule: true,
        includeInterviews: true,
        includeMeetings: true,
      },
      new Date("2026-10-26T08:00:00.000Z"),
    );

    await readSchedulePollFingerprint(
      fakeDb as never,
      { id: "user-1", tutorId: "tutor-1" },
      { role: "tutee" },
      new Date("2026-10-26T08:00:00.000Z"),
    );

    const tutorSql = capturedQueries[0] ?? "";
    const tuteeSql = capturedQueries[1] ?? "";
    const capturedSql = `${tutorSql}\n${tuteeSql}`;

    // Tutor path skips unused tutee retirement/policy CTEs while tutee path preserves them.
    expect(tutorSql).not.toContain("retirement_family");
    expect(tuteeSql).toContain('r."sourceUserId"');
    expect(tuteeSql).toContain('r."readerUserId"');
    expect(tuteeSql).toContain("r.state = 'ASSIGNED'");
    expect(tuteeSql).toContain(
      'JOIN retirement_family f ON f.id = r."sourceUserId"',
    );
    expect(tuteeSql).toContain('src."mergedIntoId" IS NOT NULL');
    expect(tuteeSql).toContain('src."recoveryVoidedAt" IS NULL');
    expect(capturedSql).not.toContain("retiredUserId");
    expect(capturedSql).not.toContain("ownerUserId");

    // #1374: cohortPastTuteeExcuseCutoffCount must compare timestamptz against a single
    // resolved cutoff instant (`AT TIME ZONE c."timeZone"`), never projecting `${now}`
    // into a naive local wall-clock timestamp that jumps backwards on DST fall-back.
    expect(capturedSql).not.toMatch(
      /::timestamptz\s+AT\s+TIME\s+ZONE\s+(?:sp|c)\."timeZone"/i,
    );
    expect(capturedSql).toContain(
      '>= ((c.date::date - tc."tuteeSessionExcuseCutoffDays" + 1)::timestamp',
    );
    expect(capturedSql).toContain(
      '+ make_interval(mins => tc."tuteeSessionExcuseCutoffMinutes"))',
    );
    expect(capturedSql).toContain('AT TIME ZONE c."timeZone"');

    // Parse every Prisma model and its fields from prisma/schema.prisma.
    const schema = readFileSync(
      resolve(process.cwd(), "prisma/schema.prisma"),
      "utf8",
    );
    const models = new Map<string, Set<string>>();
    for (const match of schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
      const fields = new Set<string>();
      for (const line of match[2]!.split(/\r?\n/)) {
        const field = /^\s+(\w+)\s+/.exec(line);
        if (field && !field[1]!.startsWith("@") && !field[1]!.startsWith("/")) {
          fields.add(field[1]!);
        }
      }
      models.set(match[1]!, fields);
    }

    // Every referenced quoted table in the SQL must exist in prisma/schema.prisma.
    const tableRefs = [
      ...capturedSql.matchAll(/(?:FROM|JOIN)\s+"(\w+)"(?:\s+(\w+))?/g),
    ];
    expect(tableRefs.length).toBeGreaterThan(20);
    const sqlKeywords = new Set([
      "ON",
      "WHERE",
      "LEFT",
      "RIGHT",
      "INNER",
      "CROSS",
      "UNION",
      "SELECT",
    ]);

    // Validate every subquery/CTE scope independently (innermost parenthesized
    // subqueries first, then CTEs and the outer SELECT) so shared short aliases
    // like `pa` (`PolicyAcceptance` inside EXISTS vs `participant_agg` outside)
    // are checked strictly against the table(s) bound in their own scope.
    const validateScope = (scopeSql: string) => {
      const aliases = new Map<string, Set<string>>();
      for (const m of scopeSql.matchAll(
        /(?:FROM|JOIN)\s+"(\w+)"(?:\s+(\w+))?/g,
      )) {
        const table = m[1]!;
        expect(
          models.has(table),
          `Missing model ${table} in schema.prisma`,
        ).toBe(true);
        const alias = m[2];
        if (alias && !sqlKeywords.has(alias.toUpperCase())) {
          if (!aliases.has(alias)) aliases.set(alias, new Set());
          aliases.get(alias)!.add(table);
        }
      }
      for (const m of scopeSql.matchAll(
        /\b(\w+)\."(\w+)"|\b(\w+)\.([a-z][a-zA-Z0-9_]*)\b/g,
      )) {
        const alias = m[1] ?? m[3]!;
        const col = m[2] ?? m[4]!;
        const tables = aliases.get(alias);
        if (!tables) continue;
        const valid = [...tables].some((t) => models.get(t)?.has(col));
        expect(
          valid,
          `Column ${alias}.${col} does not exist on ${[...tables].join(", ")}`,
        ).toBe(true);
      }
    };

    // Extract balanced parenthesized subqueries (innermost first) so each CTE
    // and subquery validates aliases strictly against its own FROM/JOIN tables
    // without leaking aliases across sibling CTEs or derived-table wrappers.
    const extractBalancedScopes = (sql: string): string[] => {
      const scopes: string[] = [];
      let text = sql;
      for (;;) {
        const stack: number[] = [];
        let found: [number, number] | null = null;
        for (let i = 0; i < text.length; i++) {
          if (text[i] === "(") {
            stack.push(i);
          } else if (text[i] === ")" && stack.length > 0) {
            const start = stack.pop()!;
            const inner = text.slice(start + 1, i);
            if (/^\s*SELECT\b/i.test(inner)) {
              found = [start, i];
              break;
            }
          }
        }
        if (!found) break;
        const [start, end] = found;
        scopes.push(text.slice(start + 1, end));
        text = `${text.slice(0, start)}(/*validated*/)${text.slice(end + 1)}`;
      }
      scopes.push(text);
      return scopes;
    };

    for (const scope of extractBalancedScopes(capturedSql)) {
      validateScope(scope);
    }
  });
});

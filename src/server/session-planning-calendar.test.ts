import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TuteeExcuseStatus } from "~/lib/tutee-excuse";
import type { DomainDb, TransactionOptions } from "./transactions";

const ownership = vi.hoisted(() => ({ ids: vi.fn() }));
vi.mock("~/server/student-ownership", () => ({ ownedStudentIds: ownership.ids }));
import {
  revokeSessionCalendarTokens,
  rotateSessionCalendarToken,
  sessionCalendarFeed,
  sessionCalendarStatus,
} from "./session-planning-calendar";

const now = new Date("2026-10-29T04:00:00Z");
const DAY_MS = 86_400_000;
const token = "S".repeat(43);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

type CohortRow = {
  planId: string;
  plan: { id: string; tutorId: string; termId: string };
  refreshSuppressed: boolean;
  sessions: { id: string }[];
  participants: { id: string; tuteeId: string; status: string }[];
  id: string;
  roomId: string | null;
  online: boolean;
  status: string;
  version: number;
  startsAt: Date;
  endsAt: Date;
  updatedAt: Date;
};

type ExcuseRow = {
  cohortId: string;
  tuteeId: string;
  status: TuteeExcuseStatus;
  version: number;
  updatedAt: Date;
  cohort: { planId: string };
};

type PolicyAcceptanceRow = {
  id: string;
  userId: string;
  slug: string;
  acceptedAt: Date;
};

type ParticipantRow = {
  id: string;
  tuteeId: string;
  status: string;
  version: number;
  updatedAt: Date;
  cohort: CohortRow | null;
};

type CohortWhere = {
  status?: string | { in: string[] };
  startsAt?: { gte: Date };
  updatedAt?: { gte: Date };
  plan?: { OR: [{ tutorId: string }, { id: { in: string[] } }] };
  OR?: CohortWhere[];
  AND?: CohortWhere[];
};

type ParticipantWhere = {
  status?: string | { in: string[] };
  tuteeId?: { in: string[] };
  id?: { in: string[] };
  updatedAt?: { gte: Date };
  cohort?: { is: CohortWhere } | CohortWhere;
  OR?: ParticipantWhere[];
  AND?: ParticipantWhere[];
};

function matchesStatus(value: string, filter: string | { in: string[] }) {
  return typeof filter === "string" ? value === filter : filter.in.includes(value);
}

function matchesCohortWhere(row: CohortRow, where: CohortWhere): boolean {
  if (where.status && !matchesStatus(row.status, where.status)) return false;
  if (where.startsAt && row.startsAt.getTime() < where.startsAt.gte.getTime()) return false;
  if (where.updatedAt && row.updatedAt.getTime() < where.updatedAt.gte.getTime()) return false;
  if (where.plan) {
    const [byTutor, byId] = where.plan.OR;
    if (row.plan.tutorId !== byTutor.tutorId && !byId.id.in.includes(row.plan.id)) {
      return false;
    }
  }
  if (where.OR && !where.OR.some((clause) => matchesCohortWhere(row, clause))) return false;
  if (where.AND && !where.AND.every((clause) => matchesCohortWhere(row, clause))) return false;
  return true;
}

function matchesParticipantWhere(
  row: ParticipantRow,
  where: ParticipantWhere,
): boolean {
  if (where.status && !matchesStatus(row.status, where.status)) return false;
  if (where.tuteeId && !where.tuteeId.in.includes(row.tuteeId)) return false;
  if (where.id && !where.id.in.includes(row.id)) return false;
  if (where.updatedAt && row.updatedAt.getTime() < where.updatedAt.gte.getTime()) return false;
  if (where.cohort) {
    if (!row.cohort) return false;
    const cohortWhere = "is" in where.cohort ? where.cohort.is : where.cohort;
    if (!matchesCohortWhere(row.cohort, cohortWhere)) return false;
  }
  if (where.OR && !where.OR.some((clause) => matchesParticipantWhere(row, clause))) return false;
  if (where.AND && !where.AND.every((clause) => matchesParticipantWhere(row, clause))) return false;
  return true;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  ownership.ids.mockResolvedValue(["owned-student"]);
});
afterEach(() => vi.unstubAllEnvs());

function fixture(tutor = false) {
  const user = {
    id: "user-1",
    role: tutor ? "TUTOR" : "STUDENT",
    tutorId: tutor ? "owned-tutor" : null,
    tutor: tutor ? { status: "ACTIVE" } : null,
    tutorAccessRevoked: false,
    tuteeMember: !tutor,
    suspendedAt: null as Date | null,
    mergedIntoId: null as string | null,
    recoveryVoidedAt: null as Date | null,
    emailVerifiedAt: now as Date | null,
    mustChangePassword: false,
    schoolDeparture: null as {
      reason: string | null;
      observerRevoked: boolean;
      tutorDerived: boolean;
    } | null,
  };
  type Token = { id: string; userId: string; tokenHash: string; revokedAt: Date | null; createdAt: Date };
  const tokens: Token[] = [{ id: "token-1", userId: user.id, tokenHash: digest(token), revokedAt: null, createdAt: now }];
  const cohort: CohortRow = {
    planId: "plan-1",
    plan: { id: "plan-1", tutorId: "owned-tutor", termId: "term-1" },
    refreshSuppressed: false,
    sessions: [],
    participants: [],
    id: "cohort-1",
    roomId: "room-1",
    online: false,
    status: "SCHEDULED",
    version: 1,
    startsAt: new Date("2026-11-02T04:00:00Z"),
    endsAt: new Date("2026-11-02T04:45:00Z"),
    updatedAt: now,
  };
  const cohorts: CohortRow[] = [cohort];
  const participant: ParticipantRow = {
    id: "participant-1",
    tuteeId: "owned-student",
    status: "SCHEDULED",
    version: 1,
    updatedAt: now,
    cohort,
  };
  cohort.participants.push(participant);
  const participants: ParticipantRow[] = [participant];
  const planExecutions: { planId: string; tutorId: string }[] = [];
  const participantExecutions: { participantId: string; tuteeId: string }[] = [];
  const refreshSchedules: { sourceTermId: string; state: string; executeAt: Date; version: number; updatedAt: Date }[] = [];
  const tuteeExcuses: ExcuseRow[] = [];
  const policyAcceptances: PolicyAcceptanceRow[] = [];
  const retiredHistoryOwnerships: { readerUserId: string; sourceUserId: string; state: string }[] = [];
  const extraUsers: { id: string; mergedIntoId: string | null; recoveryVoidedAt: Date | null }[] = [];
  const findUserById = (id: string) =>
    id === user.id ? user : (extraUsers.find((row) => row.id === id) ?? null);
  const txClient = {
    $executeRaw: vi.fn(async () => 1),
    user: {
      findUnique: vi.fn(async ({ where }: { where?: { id?: string } } = {}) =>
        where?.id ? findUserById(where.id) : user,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = findUserById(where.id);
        if (!found) throw new Error(`User ${where.id} not found`);
        return found;
      }),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: {
            id?: { in: string[] };
            mergedIntoId?: { not: null };
            recoveryVoidedAt?: null;
          };
        }) => {
          const all = [user, ...extraUsers];
          return all.filter((row) => {
            if (where.id && !where.id.in.includes(row.id)) return false;
            if (where.mergedIntoId?.not === null && row.mergedIntoId === null)
              return false;
            if (where.recoveryVoidedAt === null && row.recoveryVoidedAt !== null)
              return false;
            return true;
          });
        },
      ),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(
        async ({ where }: { where: { readerUserId: string; state: string } }) =>
          retiredHistoryOwnerships.filter(
            (row) =>
              row.readerUserId === where.readerUserId &&
              row.state === where.state,
          ),
      ),
    },
    policyAcceptance: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { userId: { in: string[] }; slug: string };
        }) =>
          policyAcceptances
            .filter(
              (row) =>
                where.userId.in.includes(row.userId) && row.slug === where.slug,
            )
            .sort((a, b) => b.acceptedAt.getTime() - a.acceptedAt.getTime())[0] ??
          null,
      ),
    },
    scheduledProgramRefresh: { findMany: vi.fn(async () => refreshSchedules) },
    tutee: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id })),
      ),
    },
    auditLog: { create: vi.fn(async () => ({})) },
    sessionCalendarToken: {
      findUnique: vi.fn(async ({ where }: { where: { tokenHash: string } }) => tokens.find((item) => item.tokenHash === where.tokenHash) ?? null),
      findFirst: vi.fn(async () => tokens.find((item) => !item.revokedAt) ?? null),
      updateMany: vi.fn(async ({ where, data }: { where: { userId: string }; data: { revokedAt: Date } }) => {
        const matches = tokens.filter((item) => item.userId === where.userId && !item.revokedAt);
        for (const item of matches) item.revokedAt = data.revokedAt;
        return { count: matches.length };
      }),
      create: vi.fn(async ({ data }: { data: { userId: string; tokenHash: string } }) => {
        const created = { ...data, id: `token-${tokens.length + 1}`, createdAt: now, revokedAt: null };
        tokens.push(created);
        return created;
      }),
    },
    sessionPlanExecution: {
      findMany: vi.fn(async ({ where }: { where: { tutorId?: string; planId?: { in: string[] } } }) =>
        planExecutions.filter((row) => (where.planId ? where.planId.in.includes(row.planId) : row.tutorId === where.tutorId)),
      ),
    },
    sessionParticipantExecution: {
      findMany: vi.fn(async ({ where }: { where: { tuteeId?: { in: string[] }; participantId?: { in: string[] } } }) =>
        participantExecutions.filter((row) => (where.participantId ? where.participantId.in.includes(row.participantId) : where.tuteeId?.in.includes(row.tuteeId))),
      ),
    },
    sessionPlanCohort: {
      findMany: vi.fn(async ({ where }: { where: CohortWhere }) =>
        cohorts.filter((row) => matchesCohortWhere(row, where)),
      ),
    },
    sessionPlanParticipant: {
      findMany: vi.fn(async ({ where }: { where: ParticipantWhere }) =>
        participants.filter((row) => matchesParticipantWhere(row, where)),
      ),
    },
    sessionTuteeExcuse: {
      findMany: vi.fn(
        async ({ where }: { where: { cohort: { planId: { in: string[] } } } }) =>
          tuteeExcuses.filter((row) =>
            where.cohort.planId.in.includes(row.cohort.planId),
          ),
      ),
    },
    room: { findMany: vi.fn(async () => [{ id: "room-1", name: "Room 101" }]) },
  };
  const database = {
    ...txClient,
    $transaction: vi.fn(
      async <T>(
        fn: (tx: typeof txClient) => Promise<T>,
        _options?: TransactionOptions,
      ) => fn(txClient),
    ),
  };
  return {
    user,
    extraUsers,
    tokens,
    cohort,
    cohorts,
    participant,
    participants,
    refreshSchedules,
    tuteeExcuses,
    policyAcceptances,
    retiredHistoryOwnerships,
    planExecutions,
    participantExecutions,
    raw: database,
    database: database as unknown as DomainDb,
  };
}

it("stores only a token digest, rotates the previous URL and exposes no recoverable secret in status/audit", async () => {
  const f = fixture();
  const result = await rotateSessionCalendarToken(f.database, f.user.id);
  const plaintext = result.url.split("/").at(-1)!;
  expect(plaintext).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(f.tokens[0]?.revokedAt).toBeInstanceOf(Date);
  expect(f.tokens[1]?.tokenHash).toBe(digest(plaintext));
  expect(f.tokens[1]?.tokenHash).not.toBe(plaintext);
  expect(JSON.stringify(f.raw.auditLog.create.mock.calls)).not.toContain(plaintext);
  expect(await sessionCalendarFeed(f.database, token, now)).toBeNull();
  expect(await sessionCalendarFeed(f.database, plaintext, now)).toContain("BEGIN:VCALENDAR");
  expect(await sessionCalendarStatus(f.database, f.user.id)).toEqual({ active: true, createdAt: now, available: true });
});

it("revokes all subscriptions and denies valid tokens after live access/ownership loss", async () => {
  const f = fixture();
  expect(await sessionCalendarFeed(f.database, token, now)).toContain("UID:commitment-participant-1@");
  f.user.suspendedAt = now;
  expect(await sessionCalendarFeed(f.database, token, now)).toBeNull();
  f.user.suspendedAt = null;
  ownership.ids.mockResolvedValue([]);
  expect(await sessionCalendarFeed(f.database, token, now)).toBeNull();
  ownership.ids.mockResolvedValue(["owned-student"]);
  expect(await revokeSessionCalendarTokens(f.database, f.user.id)).toEqual({ revoked: 1 });
  expect(await sessionCalendarFeed(f.database, token, now)).toBeNull();
  expect(await sessionCalendarFeed(f.database, "malformed", now)).toBeNull();
});

it("uses ownership-scoped commitment UIDs and preserves identity when moved or cancelled", async () => {
  const f = fixture();
  const before = await sessionCalendarFeed(f.database, token, now);
  expect(f.raw.sessionPlanParticipant.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({
      AND: expect.arrayContaining([
        { OR: [{ tuteeId: { in: ["owned-student"] } }, { id: { in: [] } }] },
      ]) as unknown,
    }) as unknown,
  }));
  expect(before).not.toContain("owned-student");
  expect(before).not.toContain("ATTENDEE");
  f.cohort.startsAt = new Date("2026-11-03T04:00:00Z");
  f.cohort.endsAt = new Date("2026-11-03T04:45:00Z");
  f.participant.version++;
  const moved = await sessionCalendarFeed(f.database, token, now);
  expect(moved).toContain("UID:commitment-participant-1@shbs-session\r\nSEQUENCE:2");
  expect(moved).not.toContain("DTSTART:20261102");
  f.participant.status = "CANCELLED";
  f.participant.version++;
  const cancelled = await sessionCalendarFeed(f.database, token, now);
  expect(cancelled).toContain("UID:commitment-participant-1@shbs-session\r\nSEQUENCE:3");
  expect(cancelled).toContain("STATUS:CANCELLED");
});

it.each(["SCHEDULED", "RECORDED"] as const)(
  "emits individual participant cancellation tombstones within the 120-day window even when the %s cohort started before `since`",
  async (cohortStatus) => {
    const f = fixture();
    const since = new Date(now.getTime() - 120 * DAY_MS);
    const oldStart = new Date(since.getTime() - 30 * DAY_MS);
    f.cohort.status = cohortStatus;
    f.cohort.startsAt = oldStart;
    f.cohort.endsAt = new Date(oldStart.getTime() + 45 * 60_000);
    f.cohort.updatedAt = oldStart;

    // A non-cancelled commitment before `since` is outside the publication window.
    expect(await sessionCalendarFeed(f.database, token, now)).not.toContain("BEGIN:VEVENT");

    // Cancelling the individual participant within the 120-day window (including exact boundary)
    // must emit a STATUS:CANCELLED tombstone even though the parent cohort stayed active.
    f.participant.status = "CANCELLED";
    f.participant.version = 4;
    f.participant.updatedAt = since;
    const atBoundary = await sessionCalendarFeed(f.database, token, now);
    expect(atBoundary).toContain("UID:commitment-participant-1@shbs-session\r\nSEQUENCE:4");
    expect(atBoundary).toContain("STATUS:CANCELLED");

    f.participant.updatedAt = new Date(now.getTime() - 2 * DAY_MS);
    const recent = await sessionCalendarFeed(f.database, token, now);
    expect(recent).toContain("UID:commitment-participant-1@shbs-session\r\nSEQUENCE:4");
    expect(recent).toContain("STATUS:CANCELLED");
    expect(recent).toContain("LAST-MODIFIED:20261027T040000Z");

    // Once the individual cancellation ages past 120 days, the tombstone expires.
    f.participant.updatedAt = new Date(since.getTime() - 1);
    expect(await sessionCalendarFeed(f.database, token, now)).not.toContain("BEGIN:VEVENT");
  },
);

it("excludes individually cancelled participants whose cohort is pending or missing", async () => {
  const f = fixture();
  f.participant.status = "CANCELLED";
  f.participant.updatedAt = now;
  f.cohort.status = "PENDING";
  expect(await sessionCalendarFeed(f.database, token, now)).not.toContain("BEGIN:VEVENT");
  f.participant.cohort = null;
  expect(await sessionCalendarFeed(f.database, token, now)).not.toContain("BEGIN:VEVENT");
});

it.each([
  ["unverified email", { emailVerifiedAt: null }],
  ["mustChangePassword", { mustChangePassword: true }],
  ["recoveryVoidedAt", { recoveryVoidedAt: now }],
  ["mergedIntoId", { mergedIntoId: "survivor-user" }],
] as const)(
  "denies feed reads, status availability, token rotation, and token revocation for %s accounts",
  async (_label, patch) => {
    const f = fixture();
    Object.assign(f.user, patch);
    expect(await sessionCalendarFeed(f.database, token, now)).toBeNull();
    expect(await sessionCalendarStatus(f.database, f.user.id)).toEqual({
      active: true,
      createdAt: now,
      available: false,
    });
    await expect(rotateSessionCalendarToken(f.database, f.user.id)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(revokeSessionCalendarTokens(f.database, f.user.id)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(f.raw.user.findUnique).toHaveBeenLastCalledWith({
      where: { id: f.user.id },
      select: expect.objectContaining({
        mergedIntoId: true,
        recoveryVoidedAt: true,
        emailVerifiedAt: true,
        mustChangePassword: true,
      }) as unknown,
    });
    expect(f.tokens[0]?.revokedAt).toBeNull();
  },
);

it("still lets a verified departed owner revoke existing tokens after participant access ends", async () => {
  const f = fixture();
  f.user.schoolDeparture = { reason: "GRADUATED", observerRevoked: false, tutorDerived: false };
  expect(await sessionCalendarFeed(f.database, token, now)).toBeNull();
  expect(await sessionCalendarStatus(f.database, f.user.id)).toEqual({
    active: true,
    createdAt: now,
    available: false,
  });
  await expect(rotateSessionCalendarToken(f.database, f.user.id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await revokeSessionCalendarTokens(f.database, f.user.id)).toEqual({ revoked: 1 });
  expect(f.tokens[0]?.revokedAt).toBeInstanceOf(Date);
});

it("reads calendar feeds in RepeatableRead without an exclusive advisory lock while retaining locks on token mutations", async () => {
  const f = fixture();
  const feed = await sessionCalendarFeed(f.database, token, now);
  expect(feed).toContain("UID:commitment-participant-1@shbs-session");
  expect(f.raw.$transaction).toHaveBeenCalledTimes(1);
  expect(f.raw.$transaction).toHaveBeenLastCalledWith(
    expect.any(Function),
    expect.objectContaining({ isolationLevel: "RepeatableRead" }),
  );
  expect(f.raw.$executeRaw).not.toHaveBeenCalled();

  await rotateSessionCalendarToken(f.database, f.user.id);
  expect(f.raw.$executeRaw).toHaveBeenCalledTimes(1);
  expect(f.raw.$executeRaw.mock.calls.every((call) => String(call).includes("pg_advisory_xact_lock"))).toBe(true);

  f.raw.$executeRaw.mockClear();
  await revokeSessionCalendarTokens(f.database, f.user.id);
  expect(f.raw.$executeRaw).toHaveBeenCalledTimes(1);
  expect(f.raw.$executeRaw.mock.calls.every((call) => String(call).includes("pg_advisory_xact_lock"))).toBe(true);
});

it("exports separate stable tutor cohort identities and no peer roster data", async () => {
  const f = fixture(true);
  const calendar = await sessionCalendarFeed(f.database, token, now);
  expect(f.raw.sessionPlanCohort.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ plan: { OR: [{ tutorId: "owned-tutor" }, { id: { in: [] } }] } }) as unknown,
  }));
  expect(calendar).toContain("UID:cohort-cohort-1@shbs-session");
  expect(calendar).not.toContain("commitment-participant");
  expect(f.raw.sessionPlanParticipant.findMany).not.toHaveBeenCalled();
  expect(calendar).toContain("LOCATION:Room 101");
  expect(calendar).not.toContain("owned-tutor");
});

it.each([false, true])("projects refresh cancellation and increasing revisions before maintenance without writes (tutor: %s)", async (tutor) => {
  const f = fixture(tutor);
  const before = await sessionCalendarFeed(f.database, token, now);
  expect(before).toContain("SEQUENCE:1");
  f.refreshSchedules.push({ sourceTermId: "term-1", state: "SCHEDULED", executeAt: f.cohort.startsAt, version: 1, updatedAt: now });
  const cancelled = await sessionCalendarFeed(f.database, token, now);
  expect(cancelled).toContain("SEQUENCE:2");
  expect(cancelled).toContain("STATUS:CANCELLED");
  f.refreshSchedules[0]!.state = "CANCELLED";
  f.refreshSchedules[0]!.version = 2;
  const restored = await sessionCalendarFeed(f.database, token, now);
  expect(restored).toContain("SEQUENCE:3");
  expect(restored).toContain("STATUS:CONFIRMED");
  expect(f.cohort.status).toBe("SCHEDULED");
  expect(f.participant.status).toBe("SCHEDULED");
  expect(f.raw.$executeRaw).not.toHaveBeenCalled();
});

it.each([false, true])("retains exact-end, started and recorded calendar commitments across a refresh cutoff (tutor: %s)", async (tutor) => {
  const f = fixture(tutor);
  const refresh = { sourceTermId: "term-1", state: "SCHEDULED", executeAt: f.cohort.endsAt, version: 1, updatedAt: now };
  f.refreshSchedules.push(refresh);
  expect(await sessionCalendarFeed(f.database, token, now)).toContain("STATUS:CONFIRMED");
  refresh.executeAt = new Date(f.cohort.endsAt.getTime() - 1);
  expect(await sessionCalendarFeed(f.database, token, now)).toContain("STATUS:CANCELLED");
  expect(await sessionCalendarFeed(f.database, token, f.cohort.endsAt)).toContain("STATUS:CANCELLED");
  refresh.updatedAt = f.cohort.startsAt;
  expect(await sessionCalendarFeed(f.database, token, f.cohort.startsAt)).toContain("STATUS:CONFIRMED");
  f.cohort.sessions.push({ id: "recorded-evidence" });
  expect(await sessionCalendarFeed(f.database, token, now)).toContain("STATUS:CONFIRMED");
  f.cohort.refreshSuppressed = true;
  f.cohort.sessions.length = 0;
  refresh.state = "CANCELLED";
  expect(await sessionCalendarFeed(f.database, token, now)).toContain("STATUS:CANCELLED");
});

it.each([false, true])("retains transferred event UIDs only for the exact execution owner (tutor: %s)", async (tutor) => {
  const f = fixture(tutor);
  const before = await sessionCalendarFeed(f.database, token, now);
  f.cohort.plan.tutorId = "original-tutor";
  f.participant.tuteeId = "original-student";
  f.planExecutions.push({ planId: "plan-1", tutorId: "unrelated-tutor" });
  f.participantExecutions.push({ participantId: "participant-1", tuteeId: "unrelated-student" });
  expect(await sessionCalendarFeed(f.database, token, now)).not.toContain("BEGIN:VEVENT");

  f.planExecutions[0]!.tutorId = "owned-tutor";
  f.participantExecutions[0]!.tuteeId = "owned-student";
  expect(await sessionCalendarFeed(f.database, token, now)).toBe(before);
  if (tutor) {
    expect(f.raw.sessionPlanCohort.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ plan: { OR: [{ tutorId: "owned-tutor" }, { id: { in: ["plan-1"] } }] } }) as unknown,
    }));
  } else {
    expect(f.raw.sessionPlanParticipant.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: expect.arrayContaining([
          { OR: [{ tuteeId: { in: ["owned-student"] } }, { id: { in: ["participant-1"] } }] },
        ]) as unknown,
      }) as unknown,
    }));
  }
});

it("resolves multi-row plan and participant execution authorities accurately in one RepeatableRead snapshot", async () => {
  const f = fixture(true);
  f.user.tuteeMember = true;
  f.policyAcceptances.push({
    id: "pa-tutee",
    userId: f.user.id,
    slug: "tutee-policy",
    acceptedAt: now,
  });
  ownership.ids.mockResolvedValue(["owned-student", "owned-student-2"]);

  const makeCohort = (id: string, planId: string, tutorId: string, offsetDays: number): CohortRow => ({
    ...f.cohort,
    id,
    planId,
    plan: { id: planId, tutorId, termId: "term-1" },
    startsAt: new Date(f.cohort.startsAt.getTime() + offsetDays * DAY_MS),
    endsAt: new Date(f.cohort.endsAt.getTime() + offsetDays * DAY_MS),
  });

  const cOriginal = makeCohort("cohort-orig", "plan-orig", "owned-tutor", 0);
  const cOwnedExec = makeCohort("cohort-owned-exec", "plan-owned-exec", "owned-tutor", 1);
  const cForeignExec = makeCohort("cohort-foreign-exec", "plan-foreign-exec", "owned-tutor", 2);
  const cTransferredIn = makeCohort("cohort-xfer-in", "plan-xfer-in", "other-tutor", 3);
  f.cohorts.splice(0, f.cohorts.length, cOriginal, cOwnedExec, cForeignExec, cTransferredIn);
  f.planExecutions.push(
    { planId: "plan-owned-exec", tutorId: "owned-tutor" },
    { planId: "plan-foreign-exec", tutorId: "other-tutor" },
    { planId: "plan-xfer-in", tutorId: "owned-tutor" },
  );

  const pOriginal: ParticipantRow = { ...f.participant, id: "p-orig", tuteeId: "owned-student", cohort: cOriginal };
  const pOwnedExec: ParticipantRow = { ...f.participant, id: "p-owned-exec", tuteeId: "owned-student", cohort: cOwnedExec };
  const pForeignExec: ParticipantRow = { ...f.participant, id: "p-foreign-exec", tuteeId: "owned-student", cohort: cForeignExec };
  const pTransferredIn: ParticipantRow = { ...f.participant, id: "p-xfer-in", tuteeId: "other-student", cohort: cTransferredIn };
  f.participants.splice(0, f.participants.length, pOriginal, pOwnedExec, pForeignExec, pTransferredIn);
  f.participantExecutions.push(
    { participantId: "p-owned-exec", tuteeId: "owned-student-2" },
    { participantId: "p-foreign-exec", tuteeId: "other-student" },
    { participantId: "p-xfer-in", tuteeId: "owned-student-2" },
  );

  const calendar = await sessionCalendarFeed(f.database, token, now);
  expect(calendar?.match(/BEGIN:VEVENT/g)).toHaveLength(6);
  expect(calendar).toContain("UID:cohort-cohort-orig@shbs-session");
  expect(calendar).toContain("UID:cohort-cohort-owned-exec@shbs-session");
  expect(calendar).not.toContain("UID:cohort-cohort-foreign-exec@shbs-session");
  expect(calendar).toContain("UID:cohort-cohort-xfer-in@shbs-session");
  expect(calendar).toContain("UID:commitment-p-orig@shbs-session");
  expect(calendar).toContain("UID:commitment-p-owned-exec@shbs-session");
  expect(calendar).not.toContain("UID:commitment-p-foreign-exec@shbs-session");
  expect(calendar).toContain("UID:commitment-p-xfer-in@shbs-session");
  expect(f.raw.$transaction).toHaveBeenCalledTimes(1);
  expect(f.raw.$executeRaw).not.toHaveBeenCalled();
});

it("keeps original tutor identity for remaining students when another confirmed cohort splits off", async () => {
  const f = fixture(true);
  const moved = { ...f.cohort, id: "cohort-split", startsAt: new Date("2026-11-03T05:00:00Z"), endsAt: new Date("2026-11-03T05:45:00Z") };
  f.raw.sessionPlanCohort.findMany.mockResolvedValue([f.cohort, moved]);
  const calendar = await sessionCalendarFeed(f.database, token, now);
  expect(calendar?.match(/BEGIN:VEVENT/g)).toHaveLength(2);
  expect(calendar).toContain("UID:cohort-cohort-1@shbs-session");
  expect(calendar).toContain("UID:cohort-cohort-split@shbs-session");
  expect(calendar).toContain("DTSTART:20261102T040000Z");
  expect(calendar).toContain("DTSTART:20261103T050000Z");
});

it("retains a recorded lesson as a confirmed calendar event after attendance", async () => {
  const f = fixture();
  f.cohort.status = "RECORDED";
  const calendar = await sessionCalendarFeed(f.database, token, now);
  expect(calendar).toContain("UID:commitment-participant-1@shbs-session");
  expect(calendar).toContain("STATUS:CONFIRMED");
});

it("excludes pending extra cohorts from the feed instead of presenting proposed times as confirmed", async () => {
  const f = fixture();
  f.cohort.status = "PENDING";
  expect(await sessionCalendarFeed(f.database, token, now)).not.toContain("BEGIN:VEVENT");
});

it.each([false, true])("does not let restored original profile access override a different execution owner (tutor: %s)", async (tutor) => {
  const f = fixture(tutor);
  const before = await sessionCalendarFeed(f.database, token, now);
  // Keep original profile ownership and ACTIVE audience intact: it is the
  // conflicting execution authority, not an inactive source, that must deny.
  const planAuthority = { planId: f.cohort.planId, tutorId: "other-active-tutor" };
  const participantAuthority = { participantId: f.participant.id, tuteeId: "other-active-student" };
  f.planExecutions.push(planAuthority);
  f.participantExecutions.push(participantAuthority);
  const elsewhere = await sessionCalendarFeed(f.database, token, now);
  expect(elsewhere).toContain("BEGIN:VCALENDAR");
  expect(elsewhere).not.toContain("BEGIN:VEVENT");
  if (tutor) expect(f.raw.sessionPlanExecution.findMany).toHaveBeenLastCalledWith({ where: { planId: { in: [f.cohort.planId] } }, select: { planId: true, tutorId: true } });
  else expect(f.raw.sessionParticipantExecution.findMany).toHaveBeenLastCalledWith({ where: { participantId: { in: [f.participant.id] } }, select: { participantId: true, tuteeId: true } });
  planAuthority.tutorId = "owned-tutor";
  participantAuthority.tuteeId = "owned-student";
  expect(await sessionCalendarFeed(f.database, token, now)).toBe(before);
});

function parseVEvent(feed: string | null, uid: string) {
  expect(feed).not.toBeNull();
  const block = feed!
    .split("BEGIN:VEVENT\r\n")
    .find((part) => part.includes(`UID:${uid}\r\n`));
  expect(block).toBeDefined();
  const sequence = Number(/SEQUENCE:(\d+)/.exec(block!)?.[1]);
  const status = /STATUS:([A-Z]+)/.exec(block!)?.[1];
  const dtstamp = /DTSTAMP:([0-9TZ]+)/.exec(block!)?.[1];
  const lastModified = /LAST-MODIFIED:([0-9TZ]+)/.exec(block!)?.[1];
  const dtstart = /DTSTART:([0-9TZ]+)/.exec(block!)?.[1];
  return { block: block!, sequence, status, dtstamp, lastModified, dtstart };
}

it.each([
  ["EXCUSED", true],
  ["APPROVED", true],
  ["PENDING_TUTOR", false],
  ["REJECTED", false],
  ["CANCELLED", false],
] as const)(
  "cancels single-tutee ICS events only for effective excuse statuses (%s -> cancelled=%s)",
  async (excuseStatus, shouldCancel) => {
    for (const isTutor of [false, true]) {
      const f = fixture(isTutor);
      f.tuteeExcuses.push({
        cohortId: f.cohort.id,
        tuteeId: f.participant.tuteeId,
        status: excuseStatus,
        version: 1,
        updatedAt: new Date(now.getTime() + 60_000),
        cohort: { planId: f.cohort.planId },
      });
      const feed = await sessionCalendarFeed(f.database, token, now);
      const uid = isTutor
        ? `cohort-${f.cohort.id}@shbs-session`
        : `commitment-${f.participant.id}@shbs-session`;
      const event = parseVEvent(feed, uid);
      expect(event.status).toBe(shouldCancel ? "CANCELLED" : "CONFIRMED");
    }
  },
);

it("keeps tutor cohort CONFIRMED for partially excused multi-tutee cohorts, cancels when all scheduled tutees are excused, and isolates peer SEQUENCE", async () => {
  const f = fixture(true);
  f.user.tuteeMember = true;
  f.policyAcceptances.push({
    id: "pa-dual",
    userId: f.user.id,
    slug: "tutee-policy",
    acceptedAt: now,
  });
  ownership.ids.mockResolvedValue(["student-a", "student-b"]);

  const pA: ParticipantRow = {
    id: "part-a",
    tuteeId: "student-a",
    status: "SCHEDULED",
    version: 1,
    updatedAt: now,
    cohort: f.cohort,
  };
  const pB: ParticipantRow = {
    id: "part-b",
    tuteeId: "student-b",
    status: "SCHEDULED",
    version: 1,
    updatedAt: now,
    cohort: f.cohort,
  };
  f.cohort.participants.splice(0, f.cohort.participants.length, pA, pB);
  f.participants.splice(0, f.participants.length, pA, pB);

  const initial = await sessionCalendarFeed(f.database, token, now);
  expect(parseVEvent(initial, "cohort-cohort-1@shbs-session").status).toBe("CONFIRMED");
  expect(parseVEvent(initial, "commitment-part-a@shbs-session").status).toBe("CONFIRMED");
  const initialB = parseVEvent(initial, "commitment-part-b@shbs-session");
  expect(initialB.status).toBe("CONFIRMED");

  // Only student-a excuses (EXCUSED); student-b has PENDING_TUTOR (not effective)
  const t1 = new Date(now.getTime() + 60_000);
  f.tuteeExcuses.push(
    {
      cohortId: f.cohort.id,
      tuteeId: "student-a",
      status: "EXCUSED",
      version: 1,
      updatedAt: t1,
      cohort: { planId: f.cohort.planId },
    },
    {
      cohortId: f.cohort.id,
      tuteeId: "student-b",
      status: "PENDING_TUTOR",
      version: 1,
      updatedAt: t1,
      cohort: { planId: f.cohort.planId },
    },
  );
  const partial = await sessionCalendarFeed(f.database, token, now);
  expect(partial).not.toContain("student-a");
  expect(partial).not.toContain("student-b");
  const tutorPartial = parseVEvent(partial, "cohort-cohort-1@shbs-session");
  expect(tutorPartial.status).toBe("CONFIRMED");
  expect(parseVEvent(partial, "commitment-part-a@shbs-session").status).toBe("CANCELLED");
  expect(parseVEvent(partial, "commitment-part-b@shbs-session").status).toBe("CONFIRMED");

  // Approve student-b's late excuse -> ALL scheduled tutees now have effective excuses
  const t2 = new Date(now.getTime() + 120_000);
  f.tuteeExcuses[1]!.status = "APPROVED";
  f.tuteeExcuses[1]!.version = 2;
  f.tuteeExcuses[1]!.updatedAt = t2;
  const allExcused = await sessionCalendarFeed(f.database, token, now);
  const tutorAllExcused = parseVEvent(allExcused, "cohort-cohort-1@shbs-session");
  expect(tutorAllExcused.status).toBe("CANCELLED");
  expect(tutorAllExcused.sequence).toBeGreaterThan(tutorPartial.sequence);
  expect(parseVEvent(allExcused, "commitment-part-a@shbs-session").status).toBe("CANCELLED");
  expect(parseVEvent(allExcused, "commitment-part-b@shbs-session").status).toBe("CANCELLED");

  // Cancel student-a's excuse -> tutor and student-a revert to CONFIRMED with higher SEQUENCE
  const t3 = new Date(now.getTime() + 180_000);
  f.tuteeExcuses[0]!.status = "CANCELLED";
  f.tuteeExcuses[0]!.version = 2;
  f.tuteeExcuses[0]!.updatedAt = t3;
  const restoredPartial = await sessionCalendarFeed(f.database, token, now);
  const tutorRestored = parseVEvent(restoredPartial, "cohort-cohort-1@shbs-session");
  expect(tutorRestored.status).toBe("CONFIRMED");
  expect(tutorRestored.sequence).toBeGreaterThan(tutorAllExcused.sequence);
  expect(parseVEvent(restoredPartial, "commitment-part-a@shbs-session").status).toBe("CONFIRMED");
  expect(parseVEvent(restoredPartial, "commitment-part-b@shbs-session").status).toBe("CANCELLED");

  // If student-a is dropped (participant status CANCELLED), only scheduled student-b remains
  // and student-b is APPROVED -> tutor cohort cancels again!
  pA.status = "CANCELLED";
  f.cohort.version++;
  const onlyExcusedRemaining = await sessionCalendarFeed(f.database, token, now);
  const tutorOnlyExcused = parseVEvent(onlyExcusedRemaining, "cohort-cohort-1@shbs-session");
  expect(tutorOnlyExcused.status).toBe("CANCELLED");
  expect(tutorOnlyExcused.sequence).toBeGreaterThan(tutorRestored.sequence);
});

it("does not bump an unexcused peer's SEQUENCE when another tutee excuses in a multi-tutee cohort", async () => {
  const f = fixture(false);
  ownership.ids.mockResolvedValue(["student-b"]);
  const pA: ParticipantRow = {
    id: "part-a",
    tuteeId: "student-a",
    status: "SCHEDULED",
    version: 1,
    updatedAt: now,
    cohort: f.cohort,
  };
  const pB: ParticipantRow = {
    id: "part-b",
    tuteeId: "student-b",
    status: "SCHEDULED",
    version: 1,
    updatedAt: now,
    cohort: f.cohort,
  };
  f.cohort.participants.splice(0, f.cohort.participants.length, pA, pB);
  f.participants.splice(0, f.participants.length, pA, pB);

  const before = parseVEvent(
    await sessionCalendarFeed(f.database, token, now),
    "commitment-part-b@shbs-session",
  );
  f.tuteeExcuses.push({
    cohortId: f.cohort.id,
    tuteeId: "student-a",
    status: "EXCUSED",
    version: 1,
    updatedAt: new Date(now.getTime() + 60_000),
    cohort: { planId: f.cohort.planId },
  });
  const after = parseVEvent(
    await sessionCalendarFeed(f.database, token, now),
    "commitment-part-b@shbs-session",
  );
  expect(after.status).toBe("CONFIRMED");
  expect(after.sequence).toBe(before.sequence);
});

it.each(["original-student", "owned-student"] as const)(
  "matches effective excuses on execution-transferred tutees whether keyed by original or transferred ID (%s)",
  async (excuseTuteeId) => {
    for (const isTutor of [false, true]) {
      const f = fixture(isTutor);
      f.participant.tuteeId = "original-student";
      f.participantExecutions.push({
        participantId: f.participant.id,
        tuteeId: "owned-student",
      });
      f.tuteeExcuses.push({
        cohortId: f.cohort.id,
        tuteeId: excuseTuteeId,
        status: "APPROVED",
        version: 1,
        updatedAt: new Date(now.getTime() + 60_000),
        cohort: { planId: f.cohort.planId },
      });
      const feed = await sessionCalendarFeed(f.database, token, now);
      const uid = isTutor
        ? `cohort-${f.cohort.id}@shbs-session`
        : `commitment-${f.participant.id}@shbs-session`;
      expect(parseVEvent(feed, uid).status).toBe("CANCELLED");

      // Non-effective status on transferred tutee must not cancel
      f.tuteeExcuses[0]!.status = "REJECTED";
      f.tuteeExcuses[0]!.version = 2;
      const afterReject = await sessionCalendarFeed(f.database, token, now);
      expect(parseVEvent(afterReject, uid).status).toBe("CONFIRMED");
    }
  },
);

it.each([false, true])(
  "strictly increments ICS SEQUENCE and advances DTSTAMP/LAST-MODIFIED across publish -> excuse -> cancel -> re-excuse -> reschedule -> split (tutor: %s)",
  async (isTutor) => {
    const f = fixture(isTutor);
    const uid = isTutor
      ? `cohort-${f.cohort.id}@shbs-session`
      : `commitment-${f.participant.id}@shbs-session`;

    // 1. Publish
    const s1 = parseVEvent(await sessionCalendarFeed(f.database, token, now), uid);
    expect(s1.status).toBe("CONFIRMED");
    expect(s1.sequence).toBe(1);

    // 2. Excuse (in-place row created v=1; deliberately omit cohort.version bump to verify excuse.version alone suffices)
    const t1 = new Date(now.getTime() + 60_000);
    const excuse: ExcuseRow = {
      cohortId: f.cohort.id,
      tuteeId: f.participant.tuteeId,
      status: "EXCUSED",
      version: 1,
      updatedAt: t1,
      cohort: { planId: f.cohort.planId },
    };
    f.tuteeExcuses.push(excuse);
    const s2 = parseVEvent(await sessionCalendarFeed(f.database, token, now), uid);
    expect(s2.status).toBe("CANCELLED");
    expect(s2.sequence).toBeGreaterThan(s1.sequence);
    expect(s2.dtstamp! > s1.dtstamp!).toBe(true);
    expect(s2.lastModified).toBe(s2.dtstamp);

    // 3. Cancel excuse (same row updated in place -> CANCELLED, v=2)
    const t2 = new Date(now.getTime() + 120_000);
    excuse.status = "CANCELLED";
    excuse.version = 2;
    excuse.updatedAt = t2;
    const s3 = parseVEvent(await sessionCalendarFeed(f.database, token, now), uid);
    expect(s3.status).toBe("CONFIRMED");
    expect(s3.sequence).toBeGreaterThan(s2.sequence);
    expect(s3.dtstamp! > s2.dtstamp!).toBe(true);

    // 4. Re-excuse (same row updated in place -> EXCUSED, v=3)
    const t3 = new Date(now.getTime() + 180_000);
    excuse.status = "EXCUSED";
    excuse.version = 3;
    excuse.updatedAt = t3;
    const s4 = parseVEvent(await sessionCalendarFeed(f.database, token, now), uid);
    expect(s4.status).toBe("CANCELLED");
    expect(s4.sequence).toBeGreaterThan(s3.sequence);
    expect(s4.dtstamp! > s3.dtstamp!).toBe(true);

    // 5. Cohort rescheduled in place
    const t4 = new Date(now.getTime() + 240_000);
    f.cohort.startsAt = new Date("2026-11-04T04:00:00Z");
    f.cohort.endsAt = new Date("2026-11-04T04:45:00Z");
    f.cohort.version++;
    f.cohort.updatedAt = t4;
    f.participant.version++;
    f.participant.updatedAt = t4;
    const s5 = parseVEvent(await sessionCalendarFeed(f.database, token, now), uid);
    expect(s5.sequence).toBeGreaterThan(s4.sequence);
    expect(s5.dtstart).toBe("20261104T040000Z");
    expect(s5.dtstamp! > s4.dtstamp!).toBe(true);

    // 6. For tutees, splitting/moving onto a fresh cohort on the same plan must never regress SEQUENCE
    if (!isTutor) {
      const t5 = new Date(now.getTime() + 300_000);
      const splitCohort: CohortRow = {
        ...f.cohort,
        id: "cohort-split-new",
        version: 1,
        startsAt: new Date("2026-11-05T05:00:00Z"),
        endsAt: new Date("2026-11-05T05:45:00Z"),
        updatedAt: t5,
        participants: [f.participant],
      };
      f.cohorts.push(splitCohort);
      f.participant.cohort = splitCohort;
      f.participant.version++;
      f.participant.updatedAt = t5;
      const s6 = parseVEvent(await sessionCalendarFeed(f.database, token, now), uid);
      expect(s6.status).toBe("CONFIRMED");
      expect(s6.sequence).toBeGreaterThan(s5.sequence);
      expect(s6.dtstart).toBe("20261105T050000Z");
    }
  },
);

it("gates dual-role tutor+tutee accounts on tutee-policy acceptance across feed, status, and token rotation", async () => {
  // Active dual-role WITHOUT tutee-policy (even when tutor-policy IS accepted):
  // keeps tutor events and token eligibility, but withholds all tutee ICS events.
  const f = fixture(true);
  f.user.tuteeMember = true;
  f.policyAcceptances.push({
    id: "pa-tutor-only",
    userId: f.user.id,
    slug: "tutor-policy",
    acceptedAt: now,
  });

  const tutorOnlyFeed = await sessionCalendarFeed(f.database, token, now);
  expect(tutorOnlyFeed).toContain("UID:cohort-cohort-1@shbs-session");
  expect(tutorOnlyFeed).not.toContain("UID:commitment-participant-1@shbs-session");
  expect(ownership.ids).not.toHaveBeenCalled();
  expect(f.raw.sessionPlanParticipant.findMany).not.toHaveBeenCalled();
  expect(await sessionCalendarStatus(f.database, f.user.id)).toEqual({
    active: true,
    createdAt: now,
    available: true,
  });
  const rotated = await rotateSessionCalendarToken(f.database, f.user.id);
  const rotatedToken = rotated.url.split("/").at(-1)!;
  expect(await sessionCalendarFeed(f.database, rotatedToken, now)).toContain(
    "UID:cohort-cohort-1@shbs-session",
  );

  // Dual-role with revoked tutor access and NO tutee-policy:
  // cannot access feed, cannot rotate token, and status reports unavailable.
  f.user.tutorAccessRevoked = true;
  expect(await sessionCalendarFeed(f.database, rotatedToken, now)).toBeNull();
  expect(await sessionCalendarStatus(f.database, f.user.id)).toEqual({
    active: true,
    createdAt: now,
    available: false,
  });
  await expect(rotateSessionCalendarToken(f.database, f.user.id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });

  // Same when tutor access is not revoked but tutor profile status is INACTIVE
  f.user.tutorAccessRevoked = false;
  f.user.tutor = { status: "INACTIVE" };
  expect(await sessionCalendarFeed(f.database, rotatedToken, now)).toBeNull();
  expect(await sessionCalendarStatus(f.database, f.user.id)).toEqual({
    active: true,
    createdAt: now,
    available: false,
  });
  await expect(rotateSessionCalendarToken(f.database, f.user.id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });

  // Once tutee-policy is accepted, inactive/revoked tutor still unlocks tutee calendar & token
  f.policyAcceptances.push({
    id: "pa-tutee",
    userId: f.user.id,
    slug: "tutee-policy",
    acceptedAt: new Date(now.getTime() + 60_000),
  });
  expect(await sessionCalendarStatus(f.database, f.user.id)).toEqual({
    active: true,
    createdAt: now,
    available: true,
  });
  const tuteeOnlyFeed = await sessionCalendarFeed(f.database, rotatedToken, now);
  expect(tuteeOnlyFeed).not.toContain("UID:cohort-cohort-1@shbs-session");
  expect(tuteeOnlyFeed).toContain("UID:commitment-participant-1@shbs-session");
  await expect(rotateSessionCalendarToken(f.database, f.user.id)).resolves.toMatchObject({
    createdAt: now,
  });

  // Active tutor + accepted tutee-policy gets both tutor and tutee events
  f.user.tutor = { status: "ACTIVE" };
  const bothToken = (await rotateSessionCalendarToken(f.database, f.user.id)).url
    .split("/")
    .at(-1)!;
  const bothFeed = await sessionCalendarFeed(f.database, bothToken, now);
  expect(bothFeed).toContain("UID:cohort-cohort-1@shbs-session");
  expect(bothFeed).toContain("UID:commitment-participant-1@shbs-session");
});

it("honors tutee-policy acceptance inherited through a valid retired-account ownership chain", async () => {
  const f = fixture(true);
  f.user.tuteeMember = true;
  f.user.tutorAccessRevoked = true;
  f.extraUsers.push({
    id: "retired-user-1",
    mergedIntoId: f.user.id,
    recoveryVoidedAt: null,
  });
  f.retiredHistoryOwnerships.push({
    readerUserId: f.user.id,
    sourceUserId: "retired-user-1",
    state: "ASSIGNED",
  });
  f.policyAcceptances.push({
    id: "pa-retired",
    userId: "retired-user-1",
    slug: "tutee-policy",
    acceptedAt: now,
  });

  const feed = await sessionCalendarFeed(f.database, token, now);
  expect(feed).toContain("UID:commitment-participant-1@shbs-session");
  expect(await sessionCalendarStatus(f.database, f.user.id)).toEqual({
    active: true,
    createdAt: now,
    available: true,
  });
});

import { describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "~/server/db";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

import { createCallerFactory, createTRPCRouter } from "~/server/api/trpc";
import { tutorRouter } from "./tutor";

const createTutorCaller = createCallerFactory(
  createTRPCRouter({ tutor: tutorRouter }),
);

type LockEntry =
  | { kind: "advisory"; key: string }
  | { kind: "row"; sql: string; values: unknown[] };

function makeTutorDb(options: {
  supersededIds?: string[];
  recoveryVoidedAt?: Date | null;
  features?: Partial<Record<"INTERVIEWS" | "MEETINGS" | "DISCIPLINE", boolean>>;
  pairingFound?: boolean;
  pairingTuteeFound?: boolean;
  lockedAccountRecoveryVoidedAt?: Date | null;
}) {
  const locks: LockEntry[] = [];
  const superseded = new Set(options.supersededIds ?? []);
  const features = {
    INTERVIEWS: true,
    MEETINGS: true,
    DISCIPLINE: true,
    ...options.features,
  };
  let userFindCalls = 0;

  const baseUser = {
    id: "tutor-user-1",
    name: "Tutor User",
    username: "tutor1",
    email: "tutor1@example.test",
    role: "TUTOR" as const,
    tutorId: "tutor-1",
    tuteeId: null,
    crewStatus: "NONE" as const,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: options.recoveryVoidedAt ?? null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    tutorAccessRevoked: false,
    tuteeAccessRevoked: false,
    crewAccessRevoked: false,
    translatorAccess: false,
    observerAccess: false,
    canManageUsers: false,
    schoolDepartures: [],
    tutor: { id: "tutor-1", status: "ACTIVE" as const },
    tutee: null,
  };

  const pairingRecord = {
    id: "pairing-1",
    tutorId: "tutor-1",
    termId: "term-1",
    subject: "Mathematics",
    dayOfWeek: 1,
    startMin: 540,
    endMin: 585,
    timeSlotId: "slot-1",
    scheduleConfirmed: true,
    roomId: "room-1",
    roomMode: "AUTOMATIC" as const,
    roomNeedsAssignment: false,
    roomShortageKey: null,
    roomVersion: 1,
    groupId: null,
    group: null,
    tutees: [{ tuteeId: "tutee-1", tutee: { status: "ACTIVE" as const } }],
    term: { schoolYear: "26-27", quarter: "Q1", active: true },
  };

  const client = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock") && typeof values[0] === "string") {
          locks.push({ kind: "advisory", key: values[0] });
        }
        return 0;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?").replace(/\s+/g, " ").trim();
        locks.push({ kind: "row", sql, values });
        return [{ id: "tutor-user-1" }];
      },
    ),
    user: {
      findUnique: vi.fn(async () => {
        userFindCalls += 1;
        return baseUser;
      }),
      findUniqueOrThrow: vi.fn(async () => ({
        ...baseUser,
        recoveryVoidedAt:
          options.lockedAccountRecoveryVoidedAt !== undefined
            ? options.lockedAccountRecoveryVoidedAt
            : baseUser.recoveryVoidedAt,
      })),
      findMany: vi.fn(async () => [baseUser]),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        timeZone: "Asia/Shanghai",
      })),
    },
    tutor: {
      findUnique: vi.fn(async () => ({
        id: "tutor-1",
        status: "ACTIVE" as const,
        englishName: "Tutor User",
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "tutor-1",
        status: "ACTIVE" as const,
        englishName: "Tutor User",
      })),
    },
    term: {
      findFirst: vi.fn(async () => ({ id: "term-1", active: true })),
    },
    studentContinuationAssignment: {
      findMany: vi.fn(
        async (args?: { select?: { surveyId?: boolean } }) =>
          args?.select?.surveyId ? [{ surveyId: "survey-1" }] : [],
      ),
    },
    studentSurvey: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => [
        { id: "survey-1", email: "student@example.test" },
      ]),
    },
    session: {
      findUnique: vi.fn(
        async (): Promise<{
          id: string;
          month: string;
          shCount: number;
          submissionPayloadHash: string;
        } | null> => null,
      ),
      create: vi.fn(async () => ({ id: "session-1" })),
    },
    room: {
      findUnique: vi.fn(async () => ({ id: "room-1", name: "101" })),
    },
    policyDocument: {
      findMany: vi.fn(async () => [
        {
          slug: "tutor-policy",
          locale: "en",
          version: "v1",
          title: "Tutor Policy",
          body: "Policy text",
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ]),
    },
    policyAcceptance: {
      findUnique: vi.fn(async () => ({ id: "acc-1", version: "v1" })),
      findFirst: vi.fn(async () => ({ id: "acc-1", version: "v1" })),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    programSetting: {
      findUnique: vi.fn(async () => null),
    },
    programFeature: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => ({
        key: where.key,
        enabled:
          features[where.key as keyof typeof features] !== undefined
            ? features[where.key as keyof typeof features]
            : true,
      })),
      findMany: vi.fn(async () =>
        Object.entries(features).map(([key, enabled]) => ({ key, enabled })),
      ),
    },
    pairingExecutionSuccessor: {
      findUnique: vi.fn(
        async ({ where }: { where: { sourcePairingId: string } }) =>
          superseded.has(where.sourcePairingId)
            ? {
                sourcePairingId: where.sourcePairingId,
                targetPairingId: "pairing-live",
              }
            : null,
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { sourcePairingId?: { in?: string[] } };
        } = {}) => {
          const requested = where?.sourcePairingId?.in;
          const ids = requested
            ? requested.filter((id) => superseded.has(id))
            : [...superseded];
          return ids.map((sourcePairingId) => ({ sourcePairingId }));
        },
      ),
    },
    pairing: {
      findFirst: vi.fn(async () =>
        options.pairingFound === false ? null : pairingRecord,
      ),
      findMany: vi.fn(async () =>
        options.pairingFound === false ? [] : [pairingRecord],
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    pairingTutee: {
      findFirst: vi.fn(async () =>
        options.pairingTuteeFound === false ? null : { tuteeId: "tutee-1" },
      ),
    },
    timeSlot: {
      findMany: vi.fn(async () => [{ id: "slot-1" }]),
    },
    tutorAvailability: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    tutorContinuationRequest: {
      findMany: vi.fn(async () => []),
    },
    schoolDeparture: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
    },
    tuteeRemovalRequest: {
      findFirst: vi.fn(async () => null),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    personCombineReceipt: {
      findMany: vi.fn(async () => []),
    },
    personPartitionReceipt: {
      findMany: vi.fn(async () => []),
    },
    personParticipationTransferReceipt: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    personHistoryCorrectionReceipt: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    interviewAssignment: {
      findMany: vi.fn(async () => []),
    },
    tutorMeeting: {
      findMany: vi.fn(async () => []),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
    $transaction: vi.fn(
      async <T>(work: (tx: typeof client) => Promise<T>): Promise<T> =>
        work(client),
    ),
  };

  const session: Session = {
    user: {
      id: "tutor-user-1",
      name: "Tutor User",
      email: "tutor1@example.test",
    },
    role: "TUTOR",
    tutorId: "tutor-1",
    historyAccessRevision: 0,
    expires: "2099-01-01",
  };

  const caller = createTutorCaller({
    db: client as unknown as typeof database,
    headers: new Headers(),
    session,
  }).tutor;

  return { caller, client, locks, getUserFindCalls: () => userFindCalls };
}

describe("#1100 tutor router rejects superseded historical pairings", () => {
  it("rejects superseded pairing in tutor.setPairingSlot with CONFLICT before mutating", async () => {
    const { caller, client } = makeTutorDb({ supersededIds: ["pairing-1"] });

    await expect(
      caller.setPairingSlot({
        pairingId: "pairing-1",
        slotId: null,
        expectedRoomVersion: 1,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("transferred") as string,
    });

    expect(client.pairing.updateMany).not.toHaveBeenCalled();
  });

  it("rejects superseded pairing in tutor.requestTuteeRemoval with CONFLICT", async () => {
    const { caller, client } = makeTutorDb({
      supersededIds: ["cm00000000000000000000001"],
    });

    await expect(
      caller.requestTuteeRemoval({
        tuteeId: "cm00000000000000000000002",
        pairingId: "cm00000000000000000000001",
        reason: "Schedule mismatch",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("transferred") as string,
    });

    expect(client.tuteeRemovalRequest.findFirst).not.toHaveBeenCalled();
  });

  it("rejects superseded pairing in non-cohort tutor.submitAttendance with CONFLICT", async () => {
    const { caller, client } = makeTutorDb({ supersededIds: ["pairing-1"] });

    await expect(
      caller.submitAttendance({
        pairingId: "pairing-1",
        date: new Date("2026-10-12T00:00:00Z"),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: "tutee-1", status: "PRESENT" }],
        online: false,
        comments: "Reviewed algebra equations",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("transferred") as string,
    });

    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("rejects superseded merged pairing in non-cohort tutor.submitAttendance with CONFLICT", async () => {
    const { caller, client } = makeTutorDb({ supersededIds: ["pairing-2"] });
    client.pairing.findMany.mockResolvedValueOnce([
      {
        id: "pairing-1",
        tutorId: "tutor-1",
        termId: "term-1",
        subject: "Mathematics",
        dayOfWeek: 1,
        startMin: 540,
        endMin: 585,
        timeSlotId: "slot-1",
        scheduleConfirmed: true,
        roomId: "room-1",
        roomMode: "AUTOMATIC",
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: 1,
        groupId: null,
        group: null,
        tutees: [{ tuteeId: "tutee-1", tutee: { status: "ACTIVE" } }],
        term: { schoolYear: "26-27", quarter: "Q1", active: true },
      },
      {
        id: "pairing-2",
        tutorId: "tutor-1",
        termId: "term-1",
        subject: "Physics",
        dayOfWeek: 1,
        startMin: 540,
        endMin: 585,
        timeSlotId: "slot-1",
        scheduleConfirmed: true,
        roomId: "room-1",
        roomMode: "AUTOMATIC",
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: 1,
        groupId: null,
        group: null,
        tutees: [{ tuteeId: "tutee-1", tutee: { status: "ACTIVE" } }],
        term: { schoolYear: "26-27", quarter: "Q1", active: true },
      },
    ]);

    await expect(
      caller.submitAttendance({
        pairingId: "pairing-1",
        mergePairingIds: ["pairing-2"],
        date: new Date("2026-10-12T00:00:00Z"),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: "tutee-1", status: "PRESENT" }],
        online: false,
        comments: "Reviewed algebra and physics",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("transferred") as string,
    });

    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("preserves idempotent receipt replay in non-cohort tutor.submitAttendance even if pairing is later superseded", async () => {
    const { caller, client } = makeTutorDb({ supersededIds: ["pairing-1"] });
    const { createHash } = await import("node:crypto");
    const inputPayload = {
      pairingId: "pairing-1",
      date: new Date("2026-10-12T00:00:00Z"),
      tutorStatus: "PRESENT" as const,
      tutees: [{ tuteeId: "tutee-1", status: "PRESENT" as const }],
      online: false,
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
      comments: "Reviewed algebra equations",
    };
    const payloadHash = createHash("sha256")
      .update(JSON.stringify(inputPayload))
      .digest("hex");
    client.session.findUnique.mockResolvedValueOnce({
      id: "sess-existing",
      month: "2026-10",
      shCount: 1,
      submissionPayloadHash: payloadHash,
    });

    const replayed = await caller.submitAttendance(inputPayload);

    expect(replayed).toEqual({
      id: "sess-existing",
      month: "2026-10",
      shCount: 1,
    });
    expect(client.session.create).not.toHaveBeenCalled();
  });
});

describe("#1128 tutor.setAvailability canonical lock order and recoveryVoidedAt guard", () => {
  it("acquires account-profile before catalogue, session-planning, and continuation locks", async () => {
    const { caller, locks } = makeTutorDb({});

    const res = await caller.setAvailability({ slotIds: ["slot-1"] });
    expect(res).toEqual({ ok: true, count: 1, released: 0 });

    const advisoryKeys = locks
      .filter((entry): entry is Extract<LockEntry, { kind: "advisory" }> => entry.kind === "advisory")
      .map((entry) => entry.key);

    const periodIdx = advisoryKeys.indexOf("program:period");
    const usernameIdx = advisoryKeys.indexOf("identity:username-namespace");
    const profileIdx = advisoryKeys.indexOf("account-profile:tutor-user-1");
    const catalogueIdx = advisoryKeys.indexOf("course-catalogue");
    const roomScheduleIdx = advisoryKeys.indexOf("planned-room-schedule");
    const planningIdx = advisoryKeys.indexOf("session-planning");
    const continuationIdx = advisoryKeys.indexOf(
      "student-survey:student@example.test",
    );

    expect(periodIdx).toBeGreaterThanOrEqual(0);
    expect(usernameIdx).toBeGreaterThan(periodIdx);
    expect(profileIdx).toBeGreaterThan(usernameIdx);
    expect(catalogueIdx).toBeGreaterThan(profileIdx);
    expect(roomScheduleIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomScheduleIdx);
    expect(continuationIdx).toBeGreaterThan(planningIdx);
  });

  it("rejects recovery-voided accounts after acquiring locks in tutor.setAvailability", async () => {
    const { caller, client } = makeTutorDb({
      recoveryVoidedAt: null,
      lockedAccountRecoveryVoidedAt: new Date("2026-10-01T00:00:00Z"),
    });

    await expect(
      caller.setAvailability({ slotIds: ["slot-1"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(client.tutorAvailability.deleteMany).not.toHaveBeenCalled();
    expect(client.tutorAvailability.createMany).not.toHaveBeenCalled();
  });
});

describe("#1129 feature gates on tutor interview and meeting queries", () => {
  it("rejects tutor.myInterviews when INTERVIEWS feature is disabled", async () => {
    const { caller, client } = makeTutorDb({
      features: { INTERVIEWS: false },
    });

    await expect(caller.myInterviews()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(client.interviewAssignment.findMany).not.toHaveBeenCalled();
  });

  it("rejects tutor.meetingPeriods, tutor.meetingRecords, and tutor.myMeetings when MEETINGS feature is disabled", async () => {
    const { caller, client } = makeTutorDb({
      features: { MEETINGS: false },
    });

    await expect(caller.meetingPeriods()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.meetingRecords({ period: "current" }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(caller.myMeetings()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(client.tutorMeeting.findMany).not.toHaveBeenCalled();
  });
});

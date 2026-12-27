import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../../generated/prisma";
import type * as NotificationsCreateModule from "~/server/notifications/create";
import type * as QualificationsModule from "~/server/qualifications";
import type * as StudentSurveyModule from "~/server/student-survey";
import type { TransactionDb } from "~/server/transactions";

const state = vi.hoisted(() => ({
  events: [] as string[],
  onEvent: null as null | ((event: string) => void),
  users: new Map<string, Record<string, unknown>>(),
  tutors: new Map<string, Record<string, unknown>>(),
  subjects: new Map<string, Record<string, unknown>>(),
  surveys: new Map<string, Record<string, unknown>>(),
  terms: new Map<string, Record<string, unknown>>(),
  applications: new Map<string, Record<string, unknown>>(),
  pairings: new Map<string, Record<string, unknown>>(),
  policyAcceptedUsers: new Set<string>(),
  qualificationGrantCount: 0,
  writes: {
    willingnessUpsert: vi.fn(),
    auditLogCreate: vi.fn(),
    confirmationDeleteMany: vi.fn(),
    confirmationCreate: vi.fn(),
    applicationUpdate: vi.fn(),
    notificationCreateMany: vi.fn(),
  },
  reads: {
    tutorFindUnique: vi.fn(),
    subjectFindUnique: vi.fn(),
    pairingFindUniqueOrThrow: vi.fn(),
    qualificationGrantCount: vi.fn(),
    surveyFindUniqueOrThrow: vi.fn(),
    applicationFindUniqueOrThrow: vi.fn(),
  },
  resendSurveyResult: vi.fn<
    (...args: unknown[]) => Promise<{ emailSent: boolean | null }>
  >(),
  approveQualification: vi.fn<(...args: unknown[]) => Promise<{ id: string }>>(),
  requireParticipantSourceParticipation: vi.fn<
    (...args: unknown[]) => Promise<{ blockers: unknown[] }>
  >(),
}));

function record(event: string) {
  state.events.push(event);
  state.onEvent?.(event);
}

const mockDb: { current: unknown } = vi.hoisted(() => ({ current: null }));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  get db() {
    return mockDb.current;
  },
}));
vi.mock("~/server/student-request-state", () => ({
  expireStudentRequests: vi.fn(async () => undefined),
}));
vi.mock("~/server/student-survey", async (importOriginal) => {
  const actual = await importOriginal<typeof StudentSurveyModule>();
  return {
    ...actual,
    resendSurveyResult: (...args: unknown[]) => {
      record("call:resendSurveyResult");
      return state.resendSurveyResult(...args);
    },
    surveyLimit: vi.fn(),
  };
});
vi.mock("~/server/participant-source-restrictions", () => ({
  requireParticipantSourceParticipation: (...args: unknown[]) =>
    state.requireParticipantSourceParticipation(...args),
}));
vi.mock("~/server/qualifications", async (importOriginal) => {
  const actual = await importOriginal<typeof QualificationsModule>();
  return {
    ...actual,
    approveQualification: (...args: unknown[]) =>
      state.approveQualification(...args),
  };
});
vi.mock("~/server/notifications/create", async (importOriginal) => {
  const actual = await importOriginal<typeof NotificationsCreateModule>();
  return {
    ...actual,
    notifyTutors: vi.fn(async () => undefined),
    notifyAdmins: vi.fn(async () => undefined),
  };
});

import "~/server/api/root";
import { createTRPCRouter } from "~/server/api/trpc";
import { assignmentRouter } from "~/server/api/routers/assignment";
import { studentWorkflowRouter } from "~/server/api/routers/student-workflow";
import { subjectAvailabilityRouter } from "~/server/api/routers/subject-availability";
import { decideQualificationApplication } from "~/server/qualification-applications";

const router = createTRPCRouter({
  subjectAvailability: subjectAvailabilityRouter,
  assignment: assignmentRouter,
  studentWorkflow: studentWorkflowRouter,
});

function seedUser(
  id: string,
  overrides: Partial<{
    role: Session["role"];
    name: string;
    username: string;
    tutorId: string | null;
    tutorAccessRevoked: boolean;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
    schoolDeparture: {
      reason: string | null;
      observerRevoked: boolean;
      tutorDerived: boolean;
    } | null;
  }> = {},
) {
  state.users.set(id, {
    id,
    role: "ADMIN",
    name: `User ${id}`,
    email: `${id}@example.test`,
    username: id,
    canTranslate: false,
    crewStatus: "NONE",
    tuteeMember: false,
    studentId: null,
    tutorId: null,
    tutorAccessRevoked: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    schoolDeparture: null,
    ...overrides,
  });
}

function makeDb() {
  const findUser = async ({
    where,
  }: {
    where: { id?: string; tutorId?: string };
  }) => {
    let row: Record<string, unknown> | undefined;
    if (where.id) row = state.users.get(where.id);
    else if (where.tutorId) {
      row = [...state.users.values()].find(
        (candidate) => candidate.tutorId === where.tutorId,
      );
    }
    if (!row) return null;
    const tutor =
      typeof row.tutorId === "string"
        ? (state.tutors.get(row.tutorId) ?? null)
        : null;
    return { ...row, tutor };
  };

  const tx = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock")) {
          record(`advisory:${String(values[0])}`);
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          record(`row:User:FOR SHARE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (sql.includes('FROM "Tutor"') && sql.includes("FOR SHARE")) {
          record(`row:Tutor:FOR SHARE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        return [];
      },
    ),
    historyRowOwnership: {
      findMany: vi.fn(async () => []),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    user: {
      findUnique: vi.fn(findUser),
      findUniqueOrThrow: vi.fn(async (args: { where: { id?: string } }) => {
        const row = await findUser(args);
        if (!row) throw new Error(`Missing user ${args.where.id}`);
        return row;
      }),
      findMany: vi.fn(async () => []),
      count: vi.fn(async ({ where }: { where: { id?: string; tutorId?: string } }) => {
        const row = where.id ? state.users.get(where.id) : null;
        return row && row.tutorId === where.tutorId ? 1 : 0;
      }),
    },
    tutor: {
      findUnique: state.reads.tutorFindUnique,
    },
    subject: {
      findUnique: state.reads.subjectFindUnique,
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id?: string } }) => {
        const row = where.id ? state.subjects.get(where.id) : null;
        if (!row) throw new Error(`Missing subject ${where.id}`);
        return { ...row };
      }),
      findMany: vi.fn(async ({ where }: { where?: { id?: { in?: string[] } } }) => {
        const ids = where?.id?.in ?? [];
        return ids
          .map((id) => state.subjects.get(id))
          .filter((row): row is Record<string, unknown> => Boolean(row));
      }),
    },
    tutorSubjectWillingness: {
      upsert: state.writes.willingnessUpsert,
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    pairing: {
      findUniqueOrThrow: state.reads.pairingFindUniqueOrThrow,
    },
    tutee: {
      findUnique: vi.fn(async () => null),
    },
    qualificationGrant: {
      count: state.reads.qualificationGrantCount,
      findMany: vi.fn(async () => [
        { tutorId: "tutor-applicant", subjectId: "sub-math" },
      ]),
    },
    studentActionConfirmation: {
      deleteMany: state.writes.confirmationDeleteMany,
      create: state.writes.confirmationCreate,
    },
    tutorApplication: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) => {
        const row = where.id ? state.applications.get(where.id) : null;
        return row ? { ...row } : null;
      }),
      findUniqueOrThrow: state.reads.applicationFindUniqueOrThrow,
      update: state.writes.applicationUpdate,
    },
    studentSurvey: {
      findUnique: state.reads.surveyFindUniqueOrThrow,
      findUniqueOrThrow: state.reads.surveyFindUniqueOrThrow,
    },
    term: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) => {
        const row = where.id ? state.terms.get(where.id) : null;
        return row ? { ...row } : null;
      }),
    },
    policyDocument: {
      findMany: vi.fn(async () => [
        {
          id: "pol-1",
          slug: "tutor-policy",
          locale: "en",
          title: "Tutor Policy",
          body: "Synthetic tutor policy",
          version: "1",
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ]),
    },
    policyAcceptance: {
      findFirst: vi.fn(async ({ where }: { where?: { userId?: string | { in?: string[] } } }) => {
        const ids =
          typeof where?.userId === "string"
            ? [where.userId]
            : (where?.userId?.in ?? []);
        return ids.some((id) => state.policyAcceptedUsers.has(id))
          ? { id: "acc-1" }
          : null;
      }),
    },
    auditLog: {
      create: state.writes.auditLogCreate,
    },
    notification: {
      createMany: state.writes.notificationCreateMany,
    },
  };

  return {
    ...tx,
    $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => {
      record("tx:begin");
      try {
        const result = await work(tx);
        record("tx:commit");
        return result;
      } catch (error) {
        record("tx:rollback");
        throw error;
      }
    }),
  };
}

function callerFor(id: string) {
  const user = state.users.get(id)!;
  return router.createCaller({
    db: mockDb.current as PrismaClient,
    headers: new Headers(),
    session: {
      user: {
        id,
        name: String(user.name),
        email: String(user.email),
      },
      role: user.role as Session["role"],
      tutorId: (user.tutorId as string | null) ?? null,
      historyAccessRevision: Number(user.historyAccessRevision ?? 0),
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

type StaffRevocation = {
  label: string;
  mutate: (id: string) => void;
};

const ADMIN_REVOCATIONS: readonly StaffRevocation[] = [
  {
    label: "demoted to COORDINATOR",
    mutate: (id) => {
      state.users.get(id)!.role = "COORDINATOR";
    },
  },
  {
    label: "demoted to TUTOR",
    mutate: (id) => {
      state.users.get(id)!.role = "TUTOR";
    },
  },
  {
    label: "suspended",
    mutate: (id) => {
      state.users.get(id)!.suspendedAt = new Date("2026-06-01T00:00:00Z");
    },
  },
  {
    label: "merged",
    mutate: (id) => {
      state.users.get(id)!.mergedIntoId = "clsurvivor000000000000001";
    },
  },
  {
    label: "recovery-voided",
    mutate: (id) => {
      state.users.get(id)!.recoveryVoidedAt = new Date("2026-06-01T00:00:00Z");
    },
  },
  {
    label: "deleted",
    mutate: (id) => {
      state.users.delete(id);
    },
  },
];

const STAFF_REVOCATIONS: readonly StaffRevocation[] = [
  {
    label: "demoted to TUTOR",
    mutate: (id) => {
      state.users.get(id)!.role = "TUTOR";
    },
  },
  {
    label: "demoted to VIEWER",
    mutate: (id) => {
      state.users.get(id)!.role = "VIEWER";
    },
  },
  {
    label: "suspended",
    mutate: (id) => {
      state.users.get(id)!.suspendedAt = new Date("2026-06-01T00:00:00Z");
    },
  },
  {
    label: "merged",
    mutate: (id) => {
      state.users.get(id)!.mergedIntoId = "clsurvivor000000000000001";
    },
  },
  {
    label: "recovery-voided",
    mutate: (id) => {
      state.users.get(id)!.recoveryVoidedAt = new Date("2026-06-01T00:00:00Z");
    },
  },
  {
    label: "deleted",
    mutate: (id) => {
      state.users.delete(id);
    },
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  state.events = [];
  state.onEvent = null;
  state.users.clear();
  state.tutors.clear();
  state.subjects.clear();
  state.surveys.clear();
  state.terms.clear();
  state.applications.clear();
  state.pairings.clear();
  state.policyAcceptedUsers.clear();
  state.qualificationGrantCount = 0;

  state.tutors.set("tutor-1", {
    id: "tutor-1",
    englishName: "Ada Tutor",
    status: "ACTIVE",
    user: null,
  });
  state.tutors.set("tutor-applicant", {
    id: "tutor-applicant",
    englishName: "Applicant Tutor",
    status: "ACTIVE",
    user: {
      id: "user-applicant",
      role: "TUTOR",
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      schoolDeparture: null,
    },
  });
  state.subjects.set("sub-math", {
    id: "sub-math",
    name: "Mathematics",
    active: true,
    level: { name: "Standard", active: true },
  });
  state.subjects.set("sub-inactive", {
    id: "sub-inactive",
    name: "Archived Subject",
    active: false,
    level: { name: "Standard", active: true },
  });
  state.terms.set("term-active", {
    id: "term-active",
    name: "2026-2027 Q1",
    active: true,
  });
  state.surveys.set("survey-open", {
    id: "survey-open",
    email: "student@example.test",
    intakeTermId: "term-active",
    state: "OPEN",
    confirmedAt: null,
    invalidatedAt: null,
    verificationDueAt: new Date("2099-01-01T00:00:00Z"),
  });
  state.surveys.set("survey-confirmed", {
    id: "survey-confirmed",
    email: "confirmed@example.test",
    intakeTermId: "term-active",
    state: "OPEN",
    confirmedAt: new Date("2026-02-01T00:00:00Z"),
    invalidatedAt: null,
    verificationDueAt: new Date("2099-01-01T00:00:00Z"),
  });
  state.surveys.set("survey-invalid", {
    id: "survey-invalid",
    email: "invalid@example.test",
    intakeTermId: "term-active",
    state: "OPEN",
    confirmedAt: null,
    invalidatedAt: new Date("2026-02-01T00:00:00Z"),
    verificationDueAt: new Date("2099-01-01T00:00:00Z"),
  });

  state.reads.tutorFindUnique.mockImplementation(
    async ({ where }: { where: { id?: string } }) => {
      record(`read:tutor:${String(where.id)}`);
      const row = where.id ? state.tutors.get(where.id) : null;
      return row ? { ...row } : null;
    },
  );
  state.reads.subjectFindUnique.mockImplementation(
    async ({ where }: { where: { id?: string; name?: string } }) => {
      record(`read:subject:${String(where.id ?? where.name)}`);
      const row = where.id
        ? state.subjects.get(where.id)
        : where.name
          ? [...state.subjects.values()].find((s) => s.name === where.name)
          : null;
      return row ? { ...row } : null;
    },
  );
  state.reads.pairingFindUniqueOrThrow.mockImplementation(
    async ({ where }: { where: { id?: string } }) => {
      record(`read:pairing:${String(where.id)}`);
      const row = where.id ? state.pairings.get(where.id) : null;
      if (!row) {
        const err = new Error("Record not found");
        (err as { code?: string }).code = "P2025";
        throw err;
      }
      return { ...row };
    },
  );
  state.reads.qualificationGrantCount.mockImplementation(async () => {
    record("read:qualificationGrant");
    return state.qualificationGrantCount;
  });
  state.reads.surveyFindUniqueOrThrow.mockImplementation(
    async ({ where }: { where: { id?: string } }) => {
      record(`read:studentSurvey:${String(where.id)}`);
      const row = where.id ? state.surveys.get(where.id) : null;
      if (!row) {
        const err = new Error("Record not found");
        (err as { code?: string }).code = "P2025";
        throw err;
      }
      return { ...row };
    },
  );
  state.reads.applicationFindUniqueOrThrow.mockImplementation(
    async ({ where }: { where: { id?: string } }) => {
      record(`read:tutorApplication:${String(where.id)}`);
      const row = where.id ? state.applications.get(where.id) : null;
      if (!row) {
        const err = new Error("Record not found");
        (err as { code?: string }).code = "P2025";
        throw err;
      }
      return { ...row };
    },
  );

  state.writes.willingnessUpsert.mockImplementation(
    async ({ create }: { create: Record<string, unknown> }) => ({
      ...create,
    }),
  );
  state.writes.auditLogCreate.mockResolvedValue({ id: "audit-1" });
  state.writes.confirmationDeleteMany.mockResolvedValue({ count: 0 });
  state.writes.confirmationCreate.mockResolvedValue({
    id: "ticket-1",
    readyAt: new Date("2026-06-01T00:00:02Z"),
    expiresAt: new Date("2026-06-01T00:05:00Z"),
  });
  state.writes.applicationUpdate.mockResolvedValue({ id: "app-1" });
  state.writes.notificationCreateMany.mockResolvedValue({ count: 0 });
  state.resendSurveyResult.mockResolvedValue({ emailSent: true });
  state.approveQualification.mockResolvedValue({ id: "qual-1" });
  state.requireParticipantSourceParticipation.mockResolvedValue({
    blockers: [],
  });

  mockDb.current = makeDb();
});

describe("#1440 subjectAvailability.setWillingness and setMine canonical lock & live actor guards", () => {
  it.each(["ADMIN", "HEAD"] as const)(
    "acquires username-namespace -> User FOR SHARE -> course-catalogue -> subject-willingness for active %s",
    async (role) => {
      const actorId = "clstaff000000000000000001";
      seedUser(actorId, { role });

      await expect(
        callerFor(actorId).subjectAvailability.setWillingness({
          tutorId: "tutor-1",
          subjectId: "sub-math",
          willing: true,
        }),
      ).resolves.toMatchObject({
        tutorId: "tutor-1",
        subjectId: "sub-math",
        willing: true,
      });

      const lockEvents = state.events.filter(
        (e) => e.startsWith("advisory:") || e.startsWith("row:"),
      );
      expect(lockEvents).toEqual([
        "advisory:identity:username-namespace",
        `row:User:FOR SHARE:${actorId}`,
        "advisory:course-catalogue",
        "advisory:subject-willingness:tutor-1:sub-math",
      ]);
      expect(state.writes.willingnessUpsert).toHaveBeenCalledTimes(1);
    },
  );

  it.each(ADMIN_REVOCATIONS)(
    "rejects subjectAvailability.setWillingness with FORBIDDEN without target oracle when actor is $label during lock wait",
    async ({ mutate }) => {
      const actorId = "clstaff000000000000000002";
      seedUser(actorId, { role: "ADMIN" });

      state.onEvent = (event) => {
        if (event === "advisory:identity:username-namespace") {
          mutate(actorId);
        }
      };

      // Non-existent tutor + archived subject would otherwise trigger NOT_FOUND / BAD_REQUEST.
      await expect(
        callerFor(actorId).subjectAvailability.setWillingness({
          tutorId: "missing-tutor",
          subjectId: "sub-inactive",
          willing: true,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const lockEvents = state.events.filter(
        (e) => e.startsWith("advisory:") || e.startsWith("row:"),
      );
      expect(lockEvents).toEqual([
        "advisory:identity:username-namespace",
        `row:User:FOR SHARE:${actorId}`,
      ]);
      expect(state.reads.tutorFindUnique).not.toHaveBeenCalled();
      expect(state.reads.subjectFindUnique).not.toHaveBeenCalled();
      expect(state.writes.willingnessUpsert).not.toHaveBeenCalled();
    },
  );

  it("preserves tutor self-service setMine with canonical lock order username-namespace -> User FOR SHARE -> policy:tutor-policy -> course-catalogue -> subject-willingness", async () => {
    const tutorUserId = "cltutoru00000000000000001";
    seedUser(tutorUserId, { role: "TUTOR", tutorId: "tutor-1" });
    state.policyAcceptedUsers.add(tutorUserId);

    await expect(
      callerFor(tutorUserId).subjectAvailability.setMine({
        subjectId: "sub-math",
        willing: true,
      }),
    ).resolves.toMatchObject({
      tutorId: "tutor-1",
      subjectId: "sub-math",
      willing: true,
    });

    const lockEvents = state.events.filter(
      (e) => e.startsWith("advisory:") || e.startsWith("row:"),
    );
    expect(lockEvents).toEqual([
      "advisory:identity:username-namespace",
      `row:User:FOR SHARE:${tutorUserId}`,
      "advisory:policy:tutor-policy",
      "advisory:course-catalogue",
      "advisory:subject-willingness:tutor-1:sub-math",
    ]);
    expect(state.writes.willingnessUpsert).toHaveBeenCalledTimes(1);
  });

  it("rejects tutor self-service setMine with FORBIDDEN when tutor departs or loses access during lock wait", async () => {
    const tutorUserId = "cltutoru00000000000000002";
    seedUser(tutorUserId, { role: "TUTOR", tutorId: "tutor-1" });
    state.policyAcceptedUsers.add(tutorUserId);

    state.onEvent = (event) => {
      if (event === "advisory:identity:username-namespace") {
        state.users.get(tutorUserId)!.schoolDeparture = {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: true,
        };
      }
    };

    await expect(
      callerFor(tutorUserId).subjectAvailability.setMine({
        subjectId: "sub-inactive",
        willing: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(state.events).not.toContain("advisory:course-catalogue");
    expect(state.reads.subjectFindUnique).not.toHaveBeenCalled();
    expect(state.writes.willingnessUpsert).not.toHaveBeenCalled();
  });

  it("writes live post-lock userName and actorRole on TutorSubjectWillingness audit rows for setWillingness and setMine", async () => {
    const staffId = "clstaff000000000000000009";
    seedUser(staffId, { role: "ADMIN", name: "Stale Admin Name", username: "staffhandle" });

    state.onEvent = (event) => {
      if (event === "advisory:identity:username-namespace") {
        const row = state.users.get(staffId)!;
        row.name = "Live Promoted Head";
        row.role = "HEAD";
      }
    };

    await callerFor(staffId).subjectAvailability.setWillingness({
      tutorId: "tutor-1",
      subjectId: "sub-math",
      willing: true,
    });

    const staffAuditCall = state.writes.auditLogCreate.mock.calls.find(
      (call) =>
        (call[0] as { data?: { entity?: string } } | undefined)?.data
          ?.entity === "TutorSubjectWillingness",
    );
    expect(staffAuditCall?.[0]).toMatchObject({
      data: {
        userId: staffId,
        userName: "Live Promoted Head",
        entity: "TutorSubjectWillingness",
        details: { actorRole: "HEAD" },
      },
    });

    // Self-service setMine: renamed tutor (null name falls back to live username) + live role.
    state.writes.auditLogCreate.mockClear();
    const tutorUserId = "cltutoru00000000000000009";
    seedUser(tutorUserId, {
      role: "TUTOR",
      name: "Stale Tutor Name",
      username: "live-tutor-handle",
      tutorId: "tutor-1",
    });
    state.policyAcceptedUsers.add(tutorUserId);

    state.onEvent = (event) => {
      if (event === "advisory:identity:username-namespace") {
        const row = state.users.get(tutorUserId)!;
        row.name = null;
        row.username = "renamed-tutor-handle";
        row.role = "COORDINATOR";
      }
    };

    await callerFor(tutorUserId).subjectAvailability.setMine({
      subjectId: "sub-math",
      willing: false,
    });

    const selfAuditCall = state.writes.auditLogCreate.mock.calls.find(
      (call) =>
        (call[0] as { data?: { entity?: string } } | undefined)?.data
          ?.entity === "TutorSubjectWillingness",
    );
    expect(selfAuditCall?.[0]).toMatchObject({
      data: {
        userId: tutorUserId,
        userName: "renamed-tutor-handle",
        entity: "TutorSubjectWillingness",
        details: { actorRole: "COORDINATOR" },
      },
    });
  });
});

describe("#1440 assignment.prepare (prepareAssignmentOverride) canonical lock & live staff guards", () => {
  const preparePayload = {
    operation: "admin.createPairing" as const,
    payload: {
      tutorId: "tutor-1",
      subjectId: "sub-math",
      subject: "Mathematics",
      timeSlotId: "slot-1",
      tuteeIds: [],
    },
  };

  it.each(["COORDINATOR", "ADMIN", "HEAD"] as const)(
    "acquires username-namespace -> User FOR SHARE -> course-catalogue -> assignment-confirmation for active %s",
    async (role) => {
      const actorId = "classign00000000000000001";
      seedUser(actorId, { role });

      const result = await callerFor(actorId).assignment.prepare(preparePayload);
      expect(result.mismatches).toHaveLength(1);
      expect(result.ticket?.id).toBe("ticket-1");

      const lockEvents = state.events.filter(
        (e) => e.startsWith("advisory:") || e.startsWith("row:"),
      );
      expect(lockEvents).toEqual([
        "advisory:identity:username-namespace",
        `row:User:FOR SHARE:${actorId}`,
        "advisory:course-catalogue",
        `advisory:assignment-confirmation:${actorId}`,
      ]);
      expect(state.writes.confirmationCreate).toHaveBeenCalledTimes(1);
    },
  );

  it.each(STAFF_REVOCATIONS)(
    "rejects assignment.prepare with FORBIDDEN without probing qualification grants or minting tickets when actor is $label during lock wait",
    async ({ mutate }) => {
      const actorId = "classign00000000000000002";
      seedUser(actorId, { role: "COORDINATOR" });

      state.onEvent = (event) => {
        if (event === "advisory:identity:username-namespace") {
          mutate(actorId);
        }
      };

      // Inactive subject + missing tutor would otherwise throw BAD_REQUEST.
      await expect(
        callerFor(actorId).assignment.prepare({
          operation: "admin.createPairing",
          payload: {
            tutorId: "missing-tutor",
            subjectId: "sub-inactive",
            subject: "Archived Subject",
            timeSlotId: "slot-1",
            tuteeIds: [],
          },
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const lockEvents = state.events.filter(
        (e) => e.startsWith("advisory:") || e.startsWith("row:"),
      );
      expect(lockEvents).toEqual([
        "advisory:identity:username-namespace",
        `row:User:FOR SHARE:${actorId}`,
      ]);
      expect(state.reads.tutorFindUnique).not.toHaveBeenCalled();
      expect(state.reads.subjectFindUnique).not.toHaveBeenCalled();
      expect(state.reads.qualificationGrantCount).not.toHaveBeenCalled();
      expect(state.writes.confirmationDeleteMany).not.toHaveBeenCalled();
      expect(state.writes.confirmationCreate).not.toHaveBeenCalled();
    },
  );
});

describe("#1440 decideQualificationApplication post-lock actor verification before target oracles", () => {
  const expectedUpdatedAt = new Date("2026-05-01T00:00:00Z");

  const oracleTargets = [
    {
      targetLabel: "missing application (would otherwise throw NOT_FOUND)",
      appId: "app-missing",
      seed: () => undefined,
    },
    {
      targetLabel: "INITIAL application (would otherwise throw BAD_REQUEST)",
      appId: "app-initial",
      seed: () => {
        state.applications.set("app-initial", {
          id: "app-initial",
          type: "INITIAL",
          status: "PENDING",
          requestedTutorId: null,
          requestedSubjectId: null,
          invalidatedAt: null,
          updatedAt: expectedUpdatedAt,
          interviewers: [],
        });
      },
    },
    {
      targetLabel:
        "invalidated application (would otherwise throw PRECONDITION_FAILED)",
      appId: "app-invalidated",
      seed: () => {
        state.applications.set("app-invalidated", {
          id: "app-invalidated",
          type: "ADDITIONAL_SUBJECT",
          status: "PENDING",
          requestedTutorId: "tutor-applicant",
          requestedSubjectId: "sub-math",
          invalidatedAt: new Date("2026-05-02T00:00:00Z"),
          updatedAt: expectedUpdatedAt,
          interviewers: [],
        });
      },
    },
    {
      targetLabel:
        "already-decided REJECTED application (would otherwise throw CONFLICT)",
      appId: "app-decided",
      seed: () => {
        state.applications.set("app-decided", {
          id: "app-decided",
          type: "ADDITIONAL_SUBJECT",
          status: "REJECTED",
          requestedTutorId: "tutor-applicant",
          requestedSubjectId: "sub-math",
          invalidatedAt: null,
          updatedAt: expectedUpdatedAt,
          interviewers: [],
        });
      },
    },
  ] as const;

  it.each(
    oracleTargets.flatMap((target) =>
      ADMIN_REVOCATIONS.map((revocation) => ({
        ...target,
        revocationLabel: revocation.label,
        mutate: revocation.mutate,
      })),
    ),
  )(
    "returns FORBIDDEN on $targetLabel when actor is $revocationLabel during lock wait (no oracle, no catalogue/review lock)",
    async ({ appId, seed, mutate }) => {
      const actorId = "clqual0000000000000000001";
      seedUser(actorId, { role: "ADMIN", tutorId: "tutor-1" });
      seedUser("user-applicant", { role: "TUTOR", tutorId: "tutor-applicant" });
      seed();

      state.onEvent = (event) => {
        if (event === "advisory:identity:username-namespace") {
          mutate(actorId);
        }
      };

      await expect(
        decideQualificationApplication(
          mockDb.current as TransactionDb,
          { id: actorId, role: "ADMIN", tutorId: "tutor-1" },
          {
            id: appId,
            accept: true,
            comment: "Reviewed",
            expectedUpdatedAt,
          },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(state.events).toContain("advisory:identity:username-namespace");
      expect(state.events).toContain(`row:User:FOR SHARE:${actorId}`);
      expect(state.events).not.toContain("advisory:course-catalogue");
      expect(state.events).not.toContain(`advisory:interview:${appId}`);
      expect(state.reads.applicationFindUniqueOrThrow).not.toHaveBeenCalled();
      expect(state.writes.applicationUpdate).not.toHaveBeenCalled();
      expect(state.approveQualification).not.toHaveBeenCalled();
    },
  );

  it("returns FORBIDDEN on accept=false (direct reject) when actor is demoted during lock wait without leaking PRECONDITION_FAILED oracle", async () => {
    const actorId = "clqual0000000000000000003";
    seedUser(actorId, { role: "ADMIN", tutorId: "tutor-1" });
    seedUser("user-applicant", { role: "TUTOR", tutorId: "tutor-applicant" });
    state.applications.set("app-direct-reject", {
      id: "app-direct-reject",
      name: "Applicant Tutor",
      type: "ADDITIONAL_SUBJECT",
      status: "PENDING",
      requestedTutorId: "tutor-applicant",
      requestedSubjectId: "sub-math",
      invalidatedAt: null,
      updatedAt: expectedUpdatedAt,
      interviewers: [],
    });

    state.onEvent = (event) => {
      if (event === "advisory:identity:username-namespace") {
        state.users.get(actorId)!.role = "COORDINATOR";
      }
    };

    await expect(
      decideQualificationApplication(
        mockDb.current as TransactionDb,
        { id: actorId, role: "ADMIN", tutorId: "tutor-1" },
        {
          id: "app-direct-reject",
          accept: false,
          comment: "Rejected",
          expectedUpdatedAt,
        },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(state.events).toContain("advisory:identity:username-namespace");
    expect(state.events).toContain(`row:User:FOR SHARE:${actorId}`);
    expect(state.events).not.toContain("advisory:course-catalogue");
    expect(state.events).not.toContain("advisory:interview:app-direct-reject");
    expect(state.reads.applicationFindUniqueOrThrow).not.toHaveBeenCalled();
    expect(state.writes.applicationUpdate).not.toHaveBeenCalled();
  });

  it("approves valid request in canonical lock order for an active ADMIN", async () => {
    const actorId = "clqual0000000000000000002";
    seedUser(actorId, { role: "ADMIN", tutorId: "tutor-1" });
    seedUser("user-applicant", { role: "TUTOR", tutorId: "tutor-applicant" });
    state.applications.set("app-open", {
      id: "app-open",
      name: "Applicant Tutor",
      type: "ADDITIONAL_SUBJECT",
      status: "PENDING",
      requestedTutorId: "tutor-applicant",
      requestedSubjectId: "sub-math",
      invalidatedAt: null,
      updatedAt: expectedUpdatedAt,
      interviewers: [],
    });

    await expect(
      decideQualificationApplication(
        mockDb.current as TransactionDb,
        { id: actorId, role: "ADMIN", tutorId: "tutor-1" },
        {
          id: "app-open",
          accept: true,
          comment: "Approved",
          expectedUpdatedAt,
        },
      ),
    ).resolves.toEqual({ ok: true });

    const lockEvents = state.events.filter(
      (e) => e.startsWith("advisory:") || e.startsWith("row:"),
    );
    const sortedUserLocks = [actorId, "user-applicant"]
      .sort()
      .map((id) => `row:User:FOR SHARE:${id}`);
    expect(lockEvents).toEqual([
      "advisory:identity:username-namespace",
      ...sortedUserLocks,
      "advisory:course-catalogue",
      "advisory:interview:app-open",
      "row:Tutor:FOR SHARE:tutor-applicant",
    ]);
    expect(state.approveQualification).toHaveBeenCalledTimes(1);
    expect(state.writes.applicationUpdate).toHaveBeenCalledTimes(1);
  });
});

describe("#1461 studentWorkflow.resend transactional lock order, live staff guard, and post-commit delivery", () => {
  it.each(["COORDINATOR", "ADMIN", "HEAD"] as const)(
    "acquires program:period -> username-namespace -> User FOR SHARE before querying survey and calls resendSurveyResult for active %s",
    async (role) => {
      const actorId = "clresend00000000000000001";
      seedUser(actorId, { role });

      await expect(
        callerFor(actorId).studentWorkflow.resend({ id: "survey-open" }),
      ).resolves.toEqual({ emailSent: true });

      const ordered = state.events.filter(
        (e) =>
          e.startsWith("advisory:") ||
          e.startsWith("row:") ||
          e.startsWith("read:studentSurvey:") ||
          e === "call:resendSurveyResult",
      );
      expect(ordered).toEqual([
        "advisory:program:period",
        "advisory:identity:username-namespace",
        `row:User:FOR SHARE:${actorId}`,
        "read:studentSurvey:survey-open",
        "call:resendSurveyResult",
      ]);
      expect(state.resendSurveyResult).toHaveBeenCalledTimes(1);
      expect(state.resendSurveyResult).toHaveBeenCalledWith(
        expect.anything(),
        "student@example.test",
      );
    },
  );

  it.each(
    (["advisory:program:period", "advisory:identity:username-namespace"] as const).flatMap(
      (barrierLock) =>
        STAFF_REVOCATIONS.map((revocation) => ({
          barrierLock,
          revocationLabel: revocation.label,
          mutate: revocation.mutate,
        })),
    ),
  )(
    "rejects studentWorkflow.resend with FORBIDDEN without querying StudentSurvey or sending email when actor is $revocationLabel while waiting on $barrierLock",
    async ({ barrierLock, mutate }) => {
      const actorId = "clresend00000000000000002";
      seedUser(actorId, { role: "COORDINATOR" });

      state.onEvent = (event) => {
        if (event === barrierLock) {
          mutate(actorId);
        }
      };

      // Missing survey ID would otherwise throw NOT_FOUND (P2025).
      await expect(
        callerFor(actorId).studentWorkflow.resend({ id: "survey-missing" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const lockEvents = state.events.filter(
        (e) => e.startsWith("advisory:") || e.startsWith("row:"),
      );
      expect(lockEvents).toEqual([
        "advisory:program:period",
        "advisory:identity:username-namespace",
        `row:User:FOR SHARE:${actorId}`,
      ]);
      expect(state.reads.surveyFindUniqueOrThrow).not.toHaveBeenCalled();
      expect(state.resendSurveyResult).not.toHaveBeenCalled();
    },
  );

  it.each(["survey-confirmed", "survey-invalid"] as const)(
    "does not leak PRECONDITION_FAILED / invalidity oracle on %s when actor is suspended during lock wait",
    async (surveyId) => {
      const actorId = "clresend00000000000000003";
      seedUser(actorId, { role: "ADMIN" });

      state.onEvent = (event) => {
        if (event === "advisory:program:period") {
          state.users.get(actorId)!.suspendedAt = new Date(
            "2026-06-01T00:00:00Z",
          );
        }
      };

      await expect(
        callerFor(actorId).studentWorkflow.resend({ id: surveyId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(state.reads.surveyFindUniqueOrThrow).not.toHaveBeenCalled();
      expect(state.resendSurveyResult).not.toHaveBeenCalled();
    },
  );
});

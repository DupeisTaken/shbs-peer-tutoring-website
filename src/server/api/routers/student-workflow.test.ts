import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCallerFactory, createTRPCRouter } from "~/server/api/trpc";

const routerMocks = vi.hoisted(() => ({
  expireStudentRequests: vi.fn(async () => 0),
}));

vi.mock("~/server/student-request-state", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    expireStudentRequests: routerMocks.expireStudentRequests,
  };
});

import { studentWorkflowRouter } from "./student-workflow";

beforeEach(() => {
  routerMocks.expireStudentRequests.mockClear();
});

describe("studentWorkflowRouter.editAvailability input contract (#1218)", () => {
  it("rejects calls omitting expectedVersion so callers cannot bypass optimistic concurrency", async () => {
    const db = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "student-1",
          role: "STUDENT",
          name: "Alex Student",
          username: "alex",
          tutorId: null,
          tutorAccessRevoked: false,
          crewStatus: null,
          canTranslate: false,
          sessionVersion: 0,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          historyAccessRevision: 0,
          mustChangePassword: false,
          emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
          tuteeMember: true,
          schoolDeparture: null,
        }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: "audit-1" }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    const caller = createCallerFactory(studentWorkflowRouter)({
      db: db as never,
      headers: new Headers(),
      session: {
        user: { id: "student-1" },
        role: "STUDENT",
        tutorId: null,
        expires: "2099-01-01",
      },
    });

    await expect(
      caller.editAvailability({
        id: "req-1",
        slotIds: ["slot-1"],
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("studentWorkflowRouter.tutorRoster contact details", () => {
  it("passes tutee phone, preferred contact, email, and missing-phone status for active tutees while redacting inactive ones", async () => {
    const slot = {
      id: "slot-1",
      label: "Mon A",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
      active: true,
      createdAt: new Date(0),
    };
    const db = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "tutor-user-1",
          role: "TUTOR",
          name: "Tutor One",
          username: "tutor1",
          tutorId: "tutor-1",
          tutorAccessRevoked: false,
          crewStatus: null,
          canTranslate: false,
          sessionVersion: 0,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          historyAccessRevision: 0,
          mustChangePassword: false,
          emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
          tuteeMember: false,
          schoolDeparture: null,
        }),
      },
      studentSurvey: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
      },
      pairing: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairingExecutionSuccessor: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      participantExecutionSuccessor: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairingTutee: {
        findMany: vi.fn().mockResolvedValue([
          {
            pairingId: "pairing-1",
            tuteeId: "tutee-active",
            pairing: { termId: "term-1" },
            tutee: {
              id: "tutee-active",
              status: "ACTIVE",
              email: "signup@example.test",
              phone: "555-234-5678",
              preferredContact: "text me after 4pm",
              user: { email: "account@example.test" },
              availabilities: [{ slot }],
            },
          },
          {
            pairingId: "pairing-2",
            tuteeId: "tutee-missing-phone",
            pairing: { termId: "term-1" },
            tutee: {
              id: "tutee-missing-phone",
              status: "ACTIVE",
              email: "nophone@example.test",
              phone: null,
              preferredContact: "text me",
              user: null,
              availabilities: [{ slot }],
            },
          },
          {
            pairingId: "pairing-3",
            tuteeId: "tutee-inactive",
            pairing: { termId: "term-1" },
            tutee: {
              id: "tutee-inactive",
              status: "INACTIVE",
              email: "removed@example.test",
              phone: "555-000-1111",
              preferredContact: "call me",
              user: { email: "removed-account@example.test" },
              availabilities: [{ slot }],
            },
          },
        ]),
      },
      studentRequestReview: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentRequestExecutionAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      participantTransition: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      programSettings: {
        findUnique: vi.fn().mockResolvedValue({
          id: "default",
          signupFields: null,
          secondaryEmailBindingEnabled: false,
        }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    const caller = createCallerFactory(studentWorkflowRouter)({
      db: db as never,
      headers: new Headers(),
      session: {
        user: { id: "tutor-user-1" },
        role: "TUTOR",
        tutorId: "tutor-1",
        expires: "2099-01-01",
      },
    });

    const rows = await caller.tutorRoster();
    expect(rows).toEqual([
      expect.objectContaining({
        tuteeId: "tutee-active",
        email: "account@example.test",
        phone: "555-234-5678",
        contact: "text me after 4pm",
        contactMissingPhone: false,
        slots: [slot],
      }),
      expect.objectContaining({
        tuteeId: "tutee-missing-phone",
        email: "nophone@example.test",
        phone: null,
        contact: "text me",
        contactMissingPhone: true,
        slots: [slot],
      }),
      expect.objectContaining({
        tuteeId: "tutee-inactive",
        email: null,
        phone: null,
        contact: null,
        contactMissingPhone: false,
        slots: [],
      }),
    ]);

    // Inactive tutors must also have tutee contact details and slots redacted.
    db.tutor.findUnique.mockResolvedValueOnce({ status: "OPTED_OUT" });
    const inactiveTutorRows = await caller.tutorRoster();
    expect(inactiveTutorRows[0]).toEqual(
      expect.objectContaining({
        tuteeId: "tutee-active",
        email: null,
        phone: null,
        contact: null,
        contactMissingPhone: false,
        slots: [],
      }),
    );
  });
});

describe("studentWorkflowRouter middleware guards & pre-transaction expiry (#1289)", () => {
  const mountedRouter = createTRPCRouter({
    studentWorkflow: studentWorkflowRouter,
  });

  function makeMiddlewareFixture(
    overrides: Partial<{
      id: string;
      role: "STUDENT" | "TUTOR" | "VIEWER" | "ADMIN";
      tutorId: string | null;
      tuteeMember: boolean;
      schoolDeparture: { reason: string } | null;
      hasTuteePolicy: boolean;
    }> = {},
  ) {
    const events: string[] = [];
    const userId = overrides.id ?? "user-1";
    const role = overrides.role ?? "STUDENT";
    const tutorId = overrides.tutorId ?? null;
    const tuteeMember = overrides.tuteeMember ?? true;
    const schoolDeparture = overrides.schoolDeparture ?? null;
    const hasTuteePolicy = overrides.hasTuteePolicy ?? true;

    routerMocks.expireStudentRequests.mockImplementation(async () => {
      events.push("expireStudentRequests");
      return 0;
    });

    const userRow = {
      id: userId,
      role,
      name: "Test User",
      username: "testuser",
      tutorId,
      tutorAccessRevoked: false,
      crewStatus: null,
      canTranslate: false,
      sessionVersion: 0,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      historyAccessRevision: 0,
      mustChangePassword: false,
      emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
      tuteeMember,
      schoolDeparture,
    };

    const $queryRaw = vi.fn(async () => {
      events.push("$queryRaw");
      return [];
    });
    const $executeRaw = vi.fn(async () => {
      events.push("$executeRaw");
      return 1;
    });
    const $transaction = vi.fn(
      async (fn: (tx: unknown) => Promise<unknown>) => {
        events.push("$transaction");
        return fn(db);
      },
    );

    const db = {
      user: {
        findUnique: vi.fn(async () => userRow),
        findUniqueOrThrow: vi.fn(async () => userRow),
        findMany: vi.fn(async () => []),
      },
      studentSurvey: {
        findUnique: vi.fn(async () => null),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => []),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn(async () => []),
      },
      policyAcceptance: {
        findFirst: vi.fn(async () =>
          hasTuteePolicy ? { id: "acc-1" } : null,
        ),
      },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-1" })),
      },
      $queryRaw,
      $executeRaw,
      $transaction,
    };

    const caller = createCallerFactory(mountedRouter)({
      db: db as never,
      headers: new Headers(),
      session: {
        user: { id: userId },
        role,
        tutorId,
        expires: "2099-01-01",
      },
    });

    return { caller, db, events };
  }

  it.each([
    {
      label: "VIEWER",
      overrides: { role: "VIEWER" as const, tuteeMember: false },
      expectedCode: "FORBIDDEN",
      expectedMessage: "Accept the tutee policy before entering the tutee area.",
    },
    {
      label: "non-tuteeMember student",
      overrides: { role: "STUDENT" as const, tuteeMember: false },
      expectedCode: "FORBIDDEN",
      expectedMessage: "Accept the tutee policy before entering the tutee area.",
    },
    {
      label: "departed student",
      overrides: {
        role: "STUDENT" as const,
        tuteeMember: true,
        schoolDeparture: { reason: "GRADUATED" },
      },
      expectedCode: "FORBIDDEN",
      expectedMessage:
        "School departure is confirmed. Ask Admin or Head to review your return.",
    },
    {
      label: "tutor without tutee-policy acceptance",
      overrides: {
        role: "TUTOR" as const,
        tutorId: "tutor-1",
        tuteeMember: true,
        hasTuteePolicy: false,
      },
      expectedCode: "PRECONDITION_FAILED",
      expectedMessage: "Accept the tutee policy before participating.",
    },
  ])(
    "rejects $label at middleware level for applySubjectDrop and reopenDroppedSubject without opening a transaction or acquiring locks",
    async ({ overrides, expectedCode, expectedMessage }) => {
      const dropFixture = makeMiddlewareFixture(overrides);
      await expect(
        dropFixture.caller.studentWorkflow.applySubjectDrop({
          id: "foreign-survey-1",
          pairingId: "pairing-1",
          ticket: "ticket-1",
          reason: "Schedule issue",
        }),
      ).rejects.toMatchObject({
        code: expectedCode,
        message: expectedMessage,
      });
      expect(dropFixture.db.$transaction).not.toHaveBeenCalled();
      expect(dropFixture.db.$queryRaw).not.toHaveBeenCalled();
      expect(dropFixture.db.$executeRaw).not.toHaveBeenCalled();
      expect(dropFixture.db.studentSurvey.findUnique).not.toHaveBeenCalled();
      expect(routerMocks.expireStudentRequests).not.toHaveBeenCalled();

      const reopenFixture = makeMiddlewareFixture(overrides);
      await expect(
        reopenFixture.caller.studentWorkflow.reopenDroppedSubject({
          id: "foreign-survey-1",
          reviewId: "review-1",
          ticket: "ticket-1",
        }),
      ).rejects.toMatchObject({
        code: expectedCode,
        message: expectedMessage,
      });
      expect(reopenFixture.db.$transaction).not.toHaveBeenCalled();
      expect(reopenFixture.db.$queryRaw).not.toHaveBeenCalled();
      expect(reopenFixture.db.$executeRaw).not.toHaveBeenCalled();
      expect(reopenFixture.db.studentSurvey.findUnique).not.toHaveBeenCalled();
      expect(routerMocks.expireStudentRequests).not.toHaveBeenCalled();
    },
  );

  it("rejects departed callers at middleware level for recall before acquiring locks", async () => {
    const f = makeMiddlewareFixture({
      role: "STUDENT",
      tuteeMember: true,
      schoolDeparture: { reason: "TRANSFERRED" },
    });
    await expect(
      f.caller.studentWorkflow.recall({
        id: "foreign-survey-1",
        ticket: "ticket-1",
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message:
        "School departure is confirmed. Ask Admin or Head to review your return.",
    });
    expect(f.db.$transaction).not.toHaveBeenCalled();
    expect(f.db.$queryRaw).not.toHaveBeenCalled();
    expect(routerMocks.expireStudentRequests).not.toHaveBeenCalled();
  });

  it("runs eager expireStudentRequests BEFORE opening the audited mutation transaction for applySubjectDrop and reopenDroppedSubject", async () => {
    const dropFixture = makeMiddlewareFixture();
    await expect(
      dropFixture.caller.studentWorkflow.applySubjectDrop({
        id: "nonexistent-survey",
        pairingId: "pairing-1",
        ticket: "ticket-1",
        reason: "Schedule issue",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dropFixture.events.indexOf("expireStudentRequests")).toBe(0);
    expect(dropFixture.events.indexOf("$transaction")).toBeGreaterThan(0);

    const reopenFixture = makeMiddlewareFixture();
    await expect(
      reopenFixture.caller.studentWorkflow.reopenDroppedSubject({
        id: "nonexistent-survey",
        reviewId: "review-1",
        ticket: "ticket-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(reopenFixture.events.indexOf("expireStudentRequests")).toBe(0);
    expect(reopenFixture.events.indexOf("$transaction")).toBeGreaterThan(0);
  });
});

describe("studentWorkflowRouter.prepareAction & cancelAction access gates", () => {
  const mountedRouter = createTRPCRouter({
    studentWorkflow: studentWorkflowRouter,
  });

  function makeActionCaller(
    overrides: Partial<{
      id: string;
      role: "STUDENT" | "TUTOR" | "CREW" | "VIEWER" | "COORDINATOR" | "ADMIN" | "HEAD";
      tutorId: string | null;
      tutorAccessRevoked: boolean;
      tutorStatus: string | null;
      tuteeMember: boolean;
      schoolDeparture: { reason: string | null; observerRevoked: boolean; tutorDerived: boolean } | null;
    }> = {},
  ) {
    const userId = overrides.id ?? "actor-1";
    const role = overrides.role ?? "STUDENT";
    const tutorId = overrides.tutorId ?? null;
    const tutorAccessRevoked = overrides.tutorAccessRevoked ?? false;
    const tutorStatus = overrides.tutorStatus ?? (tutorId ? "ACTIVE" : null);
    const tuteeMember = overrides.tuteeMember ?? false;
    const schoolDeparture = overrides.schoolDeparture ?? null;

    const userRow = {
      id: userId,
      role,
      name: "Action User",
      username: "actionuser",
      tutorId,
      tutorAccessRevoked,
      crewStatus: role === "CREW" ? "ACTIVE" : null,
      canTranslate: false,
      sessionVersion: 0,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      historyAccessRevision: 0,
      mustChangePassword: false,
      emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
      tuteeMember,
      schoolDeparture,
    };

    const deleteMany = vi.fn(async () => ({ count: 1 }));
    const create = vi.fn(async () => ({
      id: "ticket-created-1",
      readyAt: new Date("2026-09-01T00:00:10Z"),
      expiresAt: new Date("2026-09-01T00:30:00Z"),
    }));

    const db = {
      user: {
        findUnique: vi.fn(async () => userRow),
      },
      tutor: {
        findUnique: vi.fn(async () =>
          tutorStatus ? { status: tutorStatus } : null,
        ),
      },
      studentActionConfirmation: {
        deleteMany,
        create,
      },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-1" })),
      },
      $queryRaw: vi.fn(async () => []),
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn(db),
      ),
    };

    const caller = createCallerFactory(mountedRouter)({
      db: db as never,
      headers: new Headers(),
      session: {
        user: { id: userId },
        role,
        tutorId: role === "VIEWER" || tutorAccessRevoked ? null : tutorId,
        expires: "2099-01-01",
      },
    });

    return { caller, db, create, deleteMany };
  }

  it.each([
    {
      label: "confirmed SchoolDeparture student",
      overrides: {
        id: "departed-student",
        role: "STUDENT" as const,
        tuteeMember: true,
        schoolDeparture: {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: false,
        },
      },
      actions: ["RECALL", "ABORT", "POLICY", "SCHEDULE", "ASSIGN"] as const,
    },
    {
      label: "VIEWER",
      overrides: {
        id: "viewer-actor",
        role: "VIEWER" as const,
        tuteeMember: false,
      },
      actions: ["RECALL", "ABORT", "POLICY", "SCHEDULE", "ASSIGN"] as const,
    },
  ])(
    "blocks $label from prepareAction and cancelAction without creating or deleting tickets",
    async ({ overrides, actions }) => {
      const { caller, create, deleteMany } = makeActionCaller(overrides);
      for (const action of actions) {
        await expect(
          caller.studentWorkflow.prepareAction({ action, target: "target-1" }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      await expect(
        caller.studentWorkflow.cancelAction({ ticket: "ticket-1" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(create).not.toHaveBeenCalled();
      expect(deleteMany).not.toHaveBeenCalled();
    },
  );

  it("blocks REVOKED_TUTOR (without tuteeMember) from tutor, tutee, staff, and tutor-policy prepareAction calls", async () => {
    const { caller, create } = makeActionCaller({
      id: "revoked-tutor",
      role: "TUTOR",
      tutorId: "tutor-revoked",
      tutorAccessRevoked: true,
      tutorStatus: "ACTIVE",
      tuteeMember: false,
    });

    for (const [action, target] of [
      ["SCHEDULE", "pairing-1"],
      ["RECALL", "survey-1"],
      ["ABORT", "survey-1"],
      ["SURVEY_ABORT", "survey-1"],
      ["SUBJECT_DROP", "survey-1"],
      ["SUBJECT_REOPEN", "survey-1"],
      ["ASSIGN", "survey-1"],
      ["APPROVE", "review-1"],
      ["DENY", "review-1"],
      ["SIGNUP_EDIT", "survey-1"],
      ["SIGNUP_UNASSIGN", "survey-1"],
      ["SIGNUP_APPEAL", "appeal-1"],
      ["POLICY", "tutor-policy:rev-1"],
    ] as const) {
      await expect(
        caller.studentWorkflow.prepareAction({ action, target }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("blocks non-staff from staff actions and allows legitimate staff, active tutor, and tutee callers", async () => {
    const student = makeActionCaller({
      id: "active-tutee",
      role: "STUDENT",
      tuteeMember: true,
    });
    await expect(
      student.caller.studentWorkflow.prepareAction({
        action: "ASSIGN",
        target: "survey-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      student.caller.studentWorkflow.prepareAction({
        action: "SCHEDULE",
        target: "pairing-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      student.caller.studentWorkflow.prepareAction({
        action: "RECALL",
        target: "survey-1",
      }),
    ).resolves.toMatchObject({ id: "ticket-created-1" });
    await expect(
      student.caller.studentWorkflow.cancelAction({ ticket: "ticket-created-1" }),
    ).resolves.toEqual({ count: 1 });

    const activeTutor = makeActionCaller({
      id: "active-tutor",
      role: "TUTOR",
      tutorId: "tutor-active",
      tutorStatus: "ACTIVE",
      tuteeMember: false,
    });
    await expect(
      activeTutor.caller.studentWorkflow.prepareAction({
        action: "SCHEDULE",
        target: "pairing-1",
      }),
    ).resolves.toMatchObject({ id: "ticket-created-1" });
    await expect(
      activeTutor.caller.studentWorkflow.prepareAction({
        action: "POLICY",
        target: "tutor-policy:rev-1",
      }),
    ).resolves.toMatchObject({ id: "ticket-created-1" });

    const admin = makeActionCaller({
      id: "active-admin",
      role: "ADMIN",
      tuteeMember: false,
    });
    await expect(
      admin.caller.studentWorkflow.prepareAction({
        action: "ASSIGN",
        target: "survey-1",
      }),
    ).resolves.toMatchObject({ id: "ticket-created-1" });
  });
});

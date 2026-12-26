import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "./transactions";

vi.mock("~/server/audit/record", () => ({
  recordAudit: vi.fn(async () => undefined),
}));
vi.mock("~/server/email/request-notice", () => ({
  queueRequestNotice: vi.fn(async () => undefined),
}));
vi.mock("./student-signup-appeals", () => ({
  enqueueSignupNotice: vi.fn(async () => null),
  deliverSignupNotice: vi.fn(async () => undefined),
}));

import {
  setApplicationInvalidity,
  setSignupInvalidity,
  setStudentRequestInvalidity,
} from "./request-invalidity";
import {
  isIdentityApprovalOperation,
  isPeriodIdentityApprovalOperation,
} from "./api/routers/approval";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("request-invalidity under-lock live-actor verification", () => {
  const input = {
    id: "record-1",
    invalid: true,
    reason: "Duplicate public submission",
    expectedInvalidityVersion: 0,
  };

  it.each([
    { label: "missing actor", actor: null },
    {
      label: "TUTOR role",
      actor: {
        name: "Tutor",
        username: "tutor1",
        role: "TUTOR",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    },
    {
      label: "STUDENT role",
      actor: {
        name: "Student",
        username: "student1",
        role: "STUDENT",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    },
    {
      label: "VIEWER role",
      actor: {
        name: "Viewer",
        username: "viewer1",
        role: "VIEWER",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    },
    {
      label: "COORDINATOR role",
      actor: {
        name: "Coordinator",
        username: "coord_live",
        role: "COORDINATOR",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    },
    {
      label: "suspended ADMIN",
      actor: {
        name: "Admin",
        username: "admin1",
        role: "ADMIN",
        suspendedAt: new Date("2026-10-01T00:00:00Z"),
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    },
    {
      label: "merged HEAD",
      actor: {
        name: "Head",
        username: "head1",
        role: "HEAD",
        suspendedAt: null,
        mergedIntoId: "other-user",
        recoveryVoidedAt: null,
      },
    },
    {
      label: "recovery-voided COORDINATOR",
      actor: {
        name: "Coordinator",
        username: "coord1",
        role: "COORDINATOR",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: new Date("2026-10-01T00:00:00Z"),
      },
    },
  ])(
    "rejects $label under lock across all three invalidity writers",
    async ({ actor }) => {
      const appUpdate = vi.fn();
      const surveyUpdate = vi.fn();
      const signupUpsert = vi.fn();
      const tx = {
        $executeRaw: vi.fn(async () => 1),
        $queryRaw: vi.fn(async () => []),
        user: { findUnique: vi.fn(async () => actor) },
        tutorApplication: {
          findUnique: vi.fn(async () => ({
            id: "record-1",
            type: "INITIAL",
            invalidatedAt: null,
            invalidityVersion: 0,
            email: "a@example.test",
            createdAt: new Date(),
          })),
          update: appUpdate,
        },
        studentSurvey: {
          findUnique: vi.fn(async () => ({
            id: "record-1",
            intakeTermId: "term-1",
            tuteeId: null,
            email: "a@example.test",
            state: "OPEN",
            invalidatedAt: null,
            invalidityVersion: 0,
            submittedAt: new Date(),
          })),
          findUniqueOrThrow: vi.fn(),
          count: vi.fn(async () => 0),
          update: surveyUpdate,
        },
        tutee: {
          findUnique: vi.fn(async () => ({
            id: "record-1",
            signupSource: "SELF_SERVICE",
            status: "PENDING",
            email: "a@example.test",
            signupSubmittedAt: new Date(),
          })),
          update: vi.fn(),
        },
        tuteeRequestInvalidity: {
          findUnique: vi.fn(async () => null),
          upsert: signupUpsert,
        },
      };
      const db = {
        $transaction: vi.fn(
          async (work: (client: unknown) => Promise<unknown>) => work(tx),
        ),
      } as unknown as DomainDb;

      await expect(
        setApplicationInvalidity(db, input, { id: "actor-1" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(appUpdate).not.toHaveBeenCalled();

      await expect(
        setStudentRequestInvalidity(db, input, { id: "actor-1" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(surveyUpdate).not.toHaveBeenCalled();

      await expect(
        setSignupInvalidity(db, input, { id: "actor-1" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(signupUpsert).not.toHaveBeenCalled();
    },
  );

  it("B3-T19-1: setSignupInvalidity locks identity:username-namespace and User FOR SHARE before lock:tutee:<id> and canonicalActor, and is registered in IDENTITY_APPROVAL_OPERATIONS", async () => {
    expect(isIdentityApprovalOperation("admin.setSignupInvalidity")).toBe(true);
    expect(isIdentityApprovalOperation("admin.setApplicationInvalidity")).toBe(
      true,
    );

    const events: string[] = [];
    const activeAdmin = {
      name: "Live Admin",
      username: "admin1",
      role: "ADMIN",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    };
    const tx = {
      $executeRaw: vi.fn(async (parts: TemplateStringsArray, key?: string) => {
        const sql = parts.join("?");
        if (sql.includes("pg_advisory_xact_lock") && key) {
          events.push(`lock:${key}`);
        } else if (sql.includes("UsernameNamespaceGuard")) {
          events.push("guard:username-namespace");
        }
        return 1;
      }),
      $queryRaw: vi.fn(async (parts: TemplateStringsArray, id?: string) => {
        const sql = parts.join("?");
        if (sql.includes('"User"') && sql.includes("FOR SHARE")) {
          events.push(`user:FOR_SHARE:${id}`);
        } else if (sql.includes('"Tutee"') && sql.includes("FOR UPDATE")) {
          events.push(`tutee:FOR_UPDATE:${id}`);
        }
        return [{ id }];
      }),
      user: {
        findUnique: vi.fn(async () => {
          events.push("canonicalActor");
          return activeAdmin;
        }),
      },
      tutee: {
        findUnique: vi.fn(async () => ({
          id: "tutee-42",
          signupSource: "SELF_SERVICE",
          status: "PENDING",
          email: "student@example.test",
          signupSubmittedAt: new Date("2026-09-01T00:00:00Z"),
        })),
        update: vi.fn(async () => ({ id: "tutee-42" })),
      },
      studentSurvey: {
        count: vi.fn(async () => 0),
      },
      tuteeRequestInvalidity: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({})),
      },
    };
    const db = {
      $transaction: vi.fn(
        async (work: (client: unknown) => Promise<unknown>) => work(tx),
      ),
    } as unknown as DomainDb;

    const result = await setSignupInvalidity(
      db,
      {
        id: "tutee-42",
        invalid: true,
        reason: "Duplicate legacy signup",
        expectedInvalidityVersion: 0,
      },
      { id: "actor-admin" },
    );
    expect(result).toEqual({ ok: true, invalidityVersion: 1 });
    expect(events).toEqual([
      "lock:identity:username-namespace",
      "guard:username-namespace",
      "user:FOR_SHARE:actor-admin",
      "lock:tutee:tutee-42",
      "tutee:FOR_UPDATE:tutee-42",
      "canonicalActor",
    ]);
  });

  it("B3-T20-3: setApplicationInvalidity locks identity:username-namespace and User FOR SHARE before lockApplicationReview and canonicalActor", async () => {
    expect(isIdentityApprovalOperation("admin.setApplicationInvalidity")).toBe(
      true,
    );

    const events: string[] = [];
    const activeAdmin = {
      name: "Live Admin",
      username: "admin1",
      role: "ADMIN",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    };
    const tx = {
      $executeRaw: vi.fn(async (parts: TemplateStringsArray, key?: string) => {
        const sql = parts.join("?");
        if (sql.includes("pg_advisory_xact_lock") && key) {
          events.push(`lock:${key}`);
        } else if (sql.includes("UsernameNamespaceGuard")) {
          events.push("guard:username-namespace");
        }
        return 1;
      }),
      $queryRaw: vi.fn(async (parts: TemplateStringsArray, id?: string) => {
        const sql = parts.join("?");
        if (sql.includes('"User"') && sql.includes("FOR SHARE")) {
          events.push(`user:FOR_SHARE:${id}`);
        } else if (
          sql.includes('"TutorApplication"') &&
          sql.includes("FOR UPDATE")
        ) {
          events.push(`application:FOR_UPDATE:${id}`);
        }
        return [{ id }];
      }),
      user: {
        findUnique: vi.fn(async () => {
          events.push("canonicalActor");
          return activeAdmin;
        }),
      },
      tutorApplication: {
        findUnique: vi.fn(async () => ({
          id: "app-42",
          type: "INITIAL",
          invalidatedAt: null,
          invalidityVersion: 0,
          email: "applicant@example.test",
          createdAt: new Date("2026-09-01T00:00:00Z"),
        })),
        update: vi.fn(async () => ({ id: "app-42" })),
      },
    };
    const db = {
      $transaction: vi.fn(
        async (work: (client: unknown) => Promise<unknown>) => work(tx),
      ),
    } as unknown as DomainDb;

    const result = await setApplicationInvalidity(
      db,
      {
        id: "app-42",
        invalid: true,
        reason: "Duplicate public application",
        expectedInvalidityVersion: 0,
      },
      { id: "actor-admin" },
    );
    expect(result).toEqual({ ok: true, invalidityVersion: 1 });
    expect(events).toEqual([
      "lock:identity:username-namespace",
      "guard:username-namespace",
      "user:FOR_SHARE:actor-admin",
      "lock:interview:app-42",
      "application:FOR_UPDATE:app-42",
      "canonicalActor",
    ]);
  });

  it("B3-T20-3: setStudentRequestInvalidity locks program:period, identity:username-namespace and User FOR SHARE before lockStudentRequestReview and canonicalActor", async () => {
    expect(
      isIdentityApprovalOperation("studentWorkflow.setRequestInvalidity"),
    ).toBe(true);
    expect(
      isPeriodIdentityApprovalOperation("studentWorkflow.setRequestInvalidity"),
    ).toBe(true);

    const events: string[] = [];
    const activeAdmin = {
      name: "Live Admin",
      username: "admin1",
      role: "ADMIN",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    };
    const surveyRow = {
      id: "survey-42",
      intakeTermId: "term-1",
      tuteeId: null,
      email: "student@example.test",
      state: "OPEN",
      invalidatedAt: null,
      invalidityVersion: 0,
      submittedAt: new Date("2026-09-01T00:00:00Z"),
    };
    const tx = {
      $executeRaw: vi.fn(async (parts: TemplateStringsArray, key?: string) => {
        const sql = parts.join("?");
        if (sql.includes("pg_advisory_xact_lock") && key) {
          events.push(`lock:${key}`);
        } else if (sql.includes("UsernameNamespaceGuard")) {
          events.push("guard:username-namespace");
        }
        return 1;
      }),
      $queryRaw: vi.fn(async (parts: TemplateStringsArray, id?: string) => {
        const sql = parts.join("?");
        if (sql.includes('"User"') && sql.includes("FOR SHARE")) {
          events.push(`user:FOR_SHARE:${id}`);
        } else if (
          sql.includes('"StudentSurvey"') &&
          sql.includes("FOR UPDATE")
        ) {
          events.push(`survey:FOR_UPDATE:${id}`);
        }
        return [{ id }];
      }),
      user: {
        findUnique: vi.fn(async () => {
          events.push("canonicalActor");
          return activeAdmin;
        }),
      },
      studentSurvey: {
        findUnique: vi.fn(async () => surveyRow),
        findUniqueOrThrow: vi.fn(async () => surveyRow),
        update: vi.fn(async () => ({ ...surveyRow, invalidityVersion: 1 })),
      },
    };
    const db = {
      $transaction: vi.fn(
        async (work: (client: unknown) => Promise<unknown>) => work(tx),
      ),
    } as unknown as DomainDb;

    const result = await setStudentRequestInvalidity(
      db,
      {
        id: "survey-42",
        invalid: true,
        reason: "Duplicate public student request",
        expectedInvalidityVersion: 0,
      },
      { id: "actor-admin" },
    );
    expect(result).toEqual({ ok: true, invalidityVersion: 1 });
    expect(events).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "guard:username-namespace",
      "user:FOR_SHARE:actor-admin",
      "lock:course-catalogue",
      "lock:student-survey:student@example.test",
      "survey:FOR_UPDATE:survey-42",
      "canonicalActor",
    ]);
  });

  it.each(["REJECTED", "RECALLED"] as const)(
    "blocks flagging a %s tutor application while permitting clearing (#1017)",
    async (status) => {
      const appUpdate = vi.fn(async () => ({ id: "app-terminal" }));
      const makeDb = (invalidatedAt: Date | null, invalidityVersion: number) =>
        ({
          $transaction: vi.fn(
            async (work: (client: unknown) => Promise<unknown>) =>
              work({
                $executeRaw: vi.fn(async () => 1),
                $queryRaw: vi.fn(async () => [{ id: "app-terminal" }]),
                user: {
                  findUnique: vi.fn(async () => ({
                    name: "Live Admin",
                    username: "admin1",
                    role: "ADMIN",
                    suspendedAt: null,
                    mergedIntoId: null,
                    recoveryVoidedAt: null,
                  })),
                },
                tutorApplication: {
                  findUnique: vi.fn(async () => ({
                    id: "app-terminal",
                    type: "INITIAL",
                    status,
                    invalidatedAt,
                    invalidityVersion,
                    email: "applicant@example.test",
                    createdAt: new Date("2026-09-01T00:00:00Z"),
                  })),
                  update: appUpdate,
                },
              }),
          ),
        }) as unknown as DomainDb;

      await expect(
        setApplicationInvalidity(
          makeDb(null, 0),
          {
            id: "app-terminal",
            invalid: true,
            reason: "Terminal application should not be flagged",
            expectedInvalidityVersion: 0,
          },
          { id: "actor-admin" },
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(appUpdate).not.toHaveBeenCalled();

      const cleared = await setApplicationInvalidity(
        makeDb(new Date("2026-09-02T00:00:00Z"), 1),
        {
          id: "app-terminal",
          invalid: false,
          reason: "Clear historical flag",
          expectedInvalidityVersion: 1,
        },
        { id: "actor-admin" },
      );
      expect(cleared).toEqual({ ok: true, invalidityVersion: 2 });
      expect(appUpdate).toHaveBeenCalledTimes(1);
    },
  );
});

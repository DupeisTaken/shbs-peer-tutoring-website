import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { DomainDb, TransactionDb } from "~/server/transactions";

const events: string[] = [];

vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: vi.fn(async () => {
    events.push("lockUsernameNamespace");
  }),
}));

vi.mock("~/server/qualifications", () => ({
  lockCatalogue: vi.fn(async () => {
    events.push("lockCatalogue");
  }),
}));

vi.mock("~/server/request-invalidity", () => ({
  lockStudentRequestReview: vi.fn(async () => {
    events.push("lockStudentRequestReview");
  }),
}));
vi.mock("~/server/request-review", () => ({
  lockStudentRequestReview: vi.fn(async () => {
    events.push("lockStudentRequestReview");
  }),
}));

vi.mock("~/server/policy-acceptance", () => ({
  requirePolicy: vi.fn(async () => {
    events.push("requirePolicy");
  }),
}));

vi.mock("~/server/school-departure", () => ({
  requireSchoolParticipation: vi.fn(async () => {
    events.push("requireSchoolParticipation");
  }),
}));

vi.mock("~/server/student-ownership", () => ({
  ownedStudentIds: vi.fn(async () => ["tutee-1"]),
}));

vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: vi.fn(async (db: DomainDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
      fn(db),
    ),
    lockEntity: vi.fn(async (_tx: TransactionDb, key: string) => {
      events.push(`lockEntity:${key}`);
    }),
  };
});

import { requirePolicy } from "./policy-acceptance";
import { requireSchoolParticipation } from "./school-departure";
import {
  appealStudentSignup,
  resolveStudentSignupAppeal,
  retrySignupNotices,
} from "./student-signup-appeals";

const validKey = "11111111-1111-4111-8111-111111111111";

function makeTx(options: {
  actor?: Record<string, unknown> | null;
  appeal?: Record<string, unknown> | null;
  survey?: Record<string, unknown> | null;
}) {
  return {
    $queryRaw: vi.fn(async () => {
      events.push("User:FOR_SHARE");
      return [];
    }),
    user: {
      findUnique: vi.fn(async () => {
        events.push("user.findUnique");
        return options.actor ?? null;
      }),
    },
    studentSignupAppeal: {
      findUnique: vi.fn(async () => {
        events.push("studentSignupAppeal.findUnique");
        return options.appeal ?? null;
      }),
    },
    studentSurvey: {
      findUnique: vi.fn(async () => {
        events.push("studentSurvey.findUnique");
        return options.survey ?? null;
      }),
      findUniqueOrThrow: vi.fn(async () => {
        events.push("studentSurvey.findUniqueOrThrow");
        return options.survey;
      }),
    },
  };
}

describe("student-signup-appeals actor guards and locking (#1115)", () => {
  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
  });

  it("authorizes and locks admin FOR SHARE before reading studentSignupAppeal, and maps missing appeal to NOT_FOUND", async () => {
    const voidedTx = makeTx({
      actor: {
        id: "admin-1",
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: new Date(),
      },
      appeal: null,
    });
    await expect(
      resolveStudentSignupAppeal(voidedTx as unknown as DomainDb, "admin-1", {
        id: "missing-appeal",
        approve: true,
        expectedInvalidityVersion: 1,
        clientKey: validKey,
        signedTicket: "ticket-1",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(voidedTx.studentSignupAppeal.findUnique).not.toHaveBeenCalled();
    expect(events).toEqual([
      "lockEntity:program:period",
      "lockUsernameNamespace",
      "User:FOR_SHARE",
      "user.findUnique",
    ]);

    events.length = 0;
    const activeAdminTx = makeTx({
      actor: {
        id: "admin-1",
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      appeal: null,
    });
    await expect(
      resolveStudentSignupAppeal(
        activeAdminTx as unknown as DomainDb,
        "admin-1",
        {
          id: "missing-appeal",
          approve: true,
          expectedInvalidityVersion: 1,
          clientKey: validKey,
          signedTicket: "ticket-1",
        },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(events).toEqual([
      "lockEntity:program:period",
      "lockUsernameNamespace",
      "User:FOR_SHARE",
      "user.findUnique",
      "studentSignupAppeal.findUnique",
    ]);
  });

  it.each([
    ["recoveryVoidedAt", { id: "u1", role: "STUDENT", tuteeMember: true, suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: new Date() }],
    ["VIEWER", { id: "u1", role: "VIEWER", tuteeMember: true, suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: null }],
    ["non-tuteeMember", { id: "u1", role: "STUDENT", tuteeMember: false, suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: null }],
    ["suspended", { id: "u1", role: "STUDENT", tuteeMember: true, suspendedAt: new Date(), mergedIntoId: null, recoveryVoidedAt: null }],
  ])("appealStudentSignup owned path rejects %s before locking survey", async (_label, actor) => {
    const tx = makeTx({ actor });
    await expect(
      appealStudentSignup(
        tx as unknown as DomainDb,
        {
          id: "survey-1",
          expectedInvalidityVersion: 1,
          reason: "Please reconsider",
          clientKey: validKey,
        },
        "u1",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tx.studentSurvey.findUnique).not.toHaveBeenCalled();
    expect(events).toEqual(["user.findUnique"]);
  });

  it("appealStudentSignup owned path rejects foreign/nonexistent probes with zero locks and locks canonically for owned appeals (#1465)", async () => {
    const activeStudent = {
      id: "u1",
      role: "STUDENT",
      tuteeMember: true,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    };
    const foreignTx = makeTx({
      actor: activeStudent,
      survey: { id: "survey-foreign", tuteeId: "tutee-other", email: "other@example.test", invalidityVersion: 1 },
    });
    await expect(
      appealStudentSignup(
        foreignTx as unknown as DomainDb,
        {
          id: "survey-foreign",
          expectedInvalidityVersion: 1,
          reason: "Probe",
          clientKey: validKey,
        },
        "u1",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
    expect(events).toEqual([
      "user.findUnique",
      "requireSchoolParticipation",
      "requirePolicy",
      "studentSurvey.findUnique",
    ]);

    events.length = 0;
    const ownedTx = makeTx({
      actor: activeStudent,
      survey: { id: "survey-1", tuteeId: "tutee-1", email: "u1@example.test", invalidityVersion: 2 },
    });
    await expect(
      appealStudentSignup(
        ownedTx as unknown as DomainDb,
        {
          id: "survey-1",
          expectedInvalidityVersion: 1,
          reason: "Valid owned appeal (stale version stops after lock)",
          clientKey: validKey,
        },
        "u1",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(events.indexOf("lockEntity:program:period")).toBeGreaterThan(
      events.indexOf("studentSurvey.findUnique"),
    );
    expect(events.indexOf("lockUsernameNamespace")).toBeGreaterThan(
      events.indexOf("lockEntity:program:period"),
    );
    expect(events.indexOf("User:FOR_SHARE")).toBeGreaterThan(
      events.indexOf("lockUsernameNamespace"),
    );
    expect(events.indexOf("lockCatalogue")).toBeGreaterThan(
      events.indexOf("User:FOR_SHARE"),
    );
    expect(events.indexOf("lockStudentRequestReview")).toBeGreaterThan(
      events.indexOf("lockCatalogue"),
    );
  });

  it("appealStudentSignup owned path enforces school participation and tutee-policy before lockedSource", async () => {
    const activeStudent = {
      id: "u1",
      role: "STUDENT",
      tuteeMember: true,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    };
    vi.mocked(requireSchoolParticipation).mockRejectedValueOnce(
      new TRPCError({ code: "FORBIDDEN", message: "Departed" }),
    );
    const tx1 = makeTx({ actor: activeStudent });
    await expect(
      appealStudentSignup(
        tx1 as unknown as DomainDb,
        {
          id: "survey-1",
          expectedInvalidityVersion: 1,
          reason: "Please reconsider",
          clientKey: validKey,
        },
        "u1",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tx1.studentSurvey.findUnique).not.toHaveBeenCalled();

    events.length = 0;
    vi.mocked(requirePolicy).mockRejectedValueOnce(
      new TRPCError({ code: "PRECONDITION_FAILED", message: "Policy required" }),
    );
    const tx2 = makeTx({ actor: activeStudent });
    await expect(
      appealStudentSignup(
        tx2 as unknown as DomainDb,
        {
          id: "survey-1",
          expectedInvalidityVersion: 1,
          reason: "Please reconsider",
          clientKey: validKey,
        },
        "u1",
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(requirePolicy).toHaveBeenCalledWith(tx2, "u1", "tutee-policy");
    expect(tx2.studentSurvey.findUnique).not.toHaveBeenCalled();
  });

  it("retrySignupNotices locks actor FOR SHARE inside tx and rejects recovery-voided/unauthorized actors", async () => {
    const tx = makeTx({
      actor: {
        id: "coord-1",
        role: "COORDINATOR",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: new Date(),
      },
    });
    await expect(
      retrySignupNotices(tx as unknown as DomainDb, "survey-1", "coord-1"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tx.studentSurvey.findUnique).not.toHaveBeenCalled();
    expect(events).toEqual([
      "lockEntity:program:period",
      "lockUsernameNamespace",
      "User:FOR_SHARE",
      "user.findUnique",
    ]);
  });
});

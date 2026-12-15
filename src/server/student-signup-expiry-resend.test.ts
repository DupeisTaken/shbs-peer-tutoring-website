import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage } from "./email/sender";
import type { DomainDb } from "./transactions";

const mocks = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
  expireStudentRequests: vi.fn<() => Promise<number>>(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mocks.send },
  isEmailDeliveryAvailable: () => true,
  isEmailConfigured: () => true,
}));
vi.mock("~/server/rate-limit", () => ({ rateLimit: () => ({ ok: true }) }));
vi.mock("~/server/program/time-zone-reader", () => ({
  getProgramTimeZone: vi.fn(async () => "Asia/Shanghai"),
}));
vi.mock("~/server/program/time-zone", () => ({
  getProgramTimeZone: vi.fn(async () => "Asia/Shanghai"),
}));
vi.mock("~/server/email/urls", () => ({
  emailOrigin: () => "https://school.example.test",
}));
vi.mock("~/server/student-request-state", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    expireStudentRequests: mocks.expireStudentRequests,
  };
});

import { resendSurvey, resendSurveyResult } from "./student-survey";
import { resendStudentSignupIntent } from "./student-signup-intents";
import { studentRequestRows } from "./student-workflow";
import { tryWithSignupLease } from "./signup-admission";

/** Minimal in-memory 1-slot lease stub backing `$transaction`/`$executeRaw` for zero-DB concurrency tests. */
function makeLeasePrimitives() {
  const held = new Map<string, string>();
  const tx = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('INSERT INTO "SignupLease"')) {
          const lane = String(values[0]);
          const owner = String(values[1]);
          const slot = `${lane}:1`;
          if (held.has(slot)) return [];
          held.set(slot, owner);
          return [{ slot }];
        }
        return [];
      },
    ),
  };
  return {
    held,
    $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) =>
      fn(tx),
    ),
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('DELETE FROM "SignupLease"')) {
          const slot = String(values[0]);
          const owner = String(values[1]);
          if (held.get(slot) === owner) held.delete(slot);
        }
        return 1;
      },
    ),
  };
}

describe("Issue #1013 zero-DB unit tests: resend guards, <24h clamp, single-flight lease, and canAppeal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.send.mockResolvedValue(undefined);
    mocks.expireStudentRequests.mockResolvedValue(0);
  });

  it("sendSurveyReplacement refuses pre-send delivery when verificationDueAt <= now", async () => {
    const overdueRow = {
      id: "survey-overdue",
      email: "student@example.test",
      emailLocale: "en",
      intakeTermId: "term-1",
      state: "OPEN",
      confirmedAt: null,
      invalidatedAt: null,
      tuteeId: null,
      payload: {},
      tokenHash: "a".repeat(64),
      emailCodeVersion: 1,
      verificationDueAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    const updateMany = vi.fn<
      (args: { data: { expiresAt: Date } }) => Promise<{ count: number }>
    >(async () => ({ count: 1 }));
    const lease = makeLeasePrimitives();
    const txClient = {
      $executeRaw: vi.fn(async () => 0),
      $queryRaw: vi.fn(async () => []),
      term: { findFirst: vi.fn(async () => ({ id: "term-1", active: true })) },
      studentSurvey: {
        findFirst: vi.fn(async () => overdueRow),
        updateMany,
      },
    };
    const db = {
      ...lease,
      $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => {
        const probe = {
          ...txClient,
          $queryRaw: vi.fn(
            async (strings: TemplateStringsArray, ...values: unknown[]) => {
              if (strings.join("?").includes('INSERT INTO "SignupLease"')) {
                return lease.$transaction(async (ltx) =>
                  (
                    ltx as { $queryRaw: (...a: unknown[]) => Promise<unknown> }
                  ).$queryRaw(strings, ...values),
                );
              }
              return [];
            },
          ),
        };
        return fn(probe);
      }),
      studentSurvey: { updateMany },
    } as unknown as DomainDb;

    expect(await resendSurvey(db, "student@example.test", false)).toBe(true);
    expect(await resendSurveyResult(db, "student@example.test", false)).toEqual(
      {
        emailSent: false,
      },
    );
    expect(mocks.send).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("sendSurveyReplacement clamps persisted expiresAt and omits 24-hour copy when <24h remain", async () => {
    const dueSoon = new Date(Date.now() + 2 * 3_600_000);
    const liveRow = {
      id: "survey-soon",
      email: "soon@example.test",
      emailLocale: "en",
      intakeTermId: "term-1",
      state: "OPEN",
      confirmedAt: null,
      invalidatedAt: null,
      tuteeId: null,
      payload: {},
      tokenHash: "b".repeat(64),
      emailCodeVersion: 1,
      verificationDueAt: dueSoon,
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    const updateMany = vi.fn<
      (args: { data: { expiresAt: Date } }) => Promise<{ count: number }>
    >(async () => ({ count: 1 }));
    const db = {
      $executeRaw: vi.fn(async () => 0),
      $queryRaw: vi.fn(async () => []),
      term: { findFirst: vi.fn(async () => ({ id: "term-1", active: true })) },
      studentSurvey: {
        findFirst: vi.fn(async () => liveRow),
        updateMany,
      },
    } as unknown as DomainDb;

    expect(await resendSurvey(db, "soon@example.test", false)).toBe(true);
    expect(mocks.send).toHaveBeenCalledOnce();
    const sent = mocks.send.mock.calls[0]![0];
    expect(sent.text).not.toContain("24 hours");
    expect(sent.text).toContain("Code expires:");
    expect(sent.text).toContain("Verification deadline:");
    const persisted = updateMany.mock.calls[0]?.[0];
    expect(persisted).toBeDefined();
    expect(persisted!.data.expiresAt.getTime()).toBeLessThanOrEqual(
      dueSoon.getTime(),
    );
  });

  it("tryWithSignupLease serializes concurrent resends and releases the slot on completion", async () => {
    const lease = makeLeasePrimitives();
    const db = lease as unknown as DomainDb;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let allowExit!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      allowExit = resolve;
    });
    const first = tryWithSignupLease(
      db,
      "survey-resend:test-lane",
      async () => {
        releaseFirst();
        await firstHold;
        return "winner";
      },
      1,
    );
    await firstEntered;
    const second = await tryWithSignupLease(
      db,
      "survey-resend:test-lane",
      async () => "should-not-run",
      1,
    );
    expect(second).toEqual({ acquired: false });
    allowExit();
    expect(await first).toEqual({ acquired: true, value: "winner" });
    expect(lease.held.size).toBe(0);
    // After release, a subsequent resend acquires cleanly.
    expect(
      await tryWithSignupLease(
        db,
        "survey-resend:test-lane",
        async () => "next",
        1,
      ),
    ).toEqual({ acquired: true, value: "next" });
  });

  it("resendStudentSignupIntent rejects wrong email even when another resend holds the lease", async () => {
    const intentRow = {
      id: "intent-1",
      email: "owner@example.test",
      emailLocale: "en",
      accountId: null,
      sessionVersion: null,
      surveyId: "survey-1",
      expectedVersion: 0,
      tokenHash: "c".repeat(64),
      emailCodeVersion: 1,
      attempts: 0,
      expiresAt: new Date(Date.now() + 3_600_000),
      completedAt: null,
    };
    const surveyRow = {
      id: "survey-1",
      email: "owner@example.test",
      intakeTermId: "term-1",
      state: "OPEN",
      confirmedAt: null,
      invalidatedAt: null,
      verificationDueAt: null,
      currentVersion: 0,
    };
    const db = {
      $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) =>
        fn({
          $executeRaw: vi.fn(async () => 0),
          $queryRaw: vi.fn(async () => []),
        }),
      ),
      $executeRaw: vi.fn(async () => 0),
      studentSignupIntent: { findUnique: vi.fn(async () => intentRow) },
      studentSurvey: { findUniqueOrThrow: vi.fn(async () => surveyRow) },
      term: { findUnique: vi.fn(async () => ({ active: true })) },
      user: { findFirst: vi.fn(async () => null) },
    } as unknown as DomainDb;

    // Simulate busy lease by returning [] from SignupLease INSERT.
    await expect(
      resendStudentSignupIntent(db, "intent-1", "wrong@example.test"),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "INVITATION_INVALID",
    });
    expect(
      await resendStudentSignupIntent(db, "intent-1", "owner@example.test"),
    ).toEqual({ emailSent: false });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("studentRequestRows marks canAppeal: false for overdue unconfirmed invalidated surveys", async () => {
    const basePayload = {
      englishName: "Alex Student",
      email: "alex@example.test",
      preferredContact: "Email",
      firstChoiceId: "subj-1",
      slotIds: ["slot-1"],
      signatureName: "Alex Student",
      agreed: true,
      policyRevision: "rev-1",
    };
    const makeSurvey = (
      id: string,
      overrides: { confirmedAt: Date | null; verificationDueAt: Date | null },
    ) => ({
      id,
      email: "alex@example.test",
      intakeTermId: "term-1",
      payload: basePayload,
      currentPayload: null,
      currentVersion: 0,
      submittedAt: new Date("2026-10-01T00:00:00Z"),
      priorityAt: null,
      state: "OPEN",
      confirmedAt: overrides.confirmedAt,
      editedAt: null,
      firstAssignedAt: new Date("2026-10-02T00:00:00Z"),
      verificationDueAt: overrides.verificationDueAt,
      lastLinkSentAt: null,
      tuteeId: null,
      invalidatedAt: new Date("2026-10-03T00:00:00Z"),
      invalidReason: "Needs clarification",
      invalidatedById: "admin-1",
      invalidatedByName: "Admin",
      invalidityVersion: 1,
      reviews: [],
      signupAppeals: [],
    });
    const tx = {
      term: { findFirst: vi.fn(async () => ({ id: "term-1", active: true })) },
      studentSurvey: {
        findMany: vi.fn(async () => [
          makeSurvey("overdue-unconfirmed", {
            confirmedAt: null,
            verificationDueAt: new Date(Date.now() - 60_000),
          }),
          makeSurvey("live-unconfirmed", {
            confirmedAt: null,
            verificationDueAt: new Date(Date.now() + 3_600_000),
          }),
          makeSurvey("confirmed-past-due", {
            confirmedAt: new Date("2026-10-02T01:00:00Z"),
            verificationDueAt: new Date(Date.now() - 60_000),
          }),
        ]),
      },
      subject: {
        findMany: vi.fn(async () => [{ id: "subj-1", name: "Math" }]),
      },
      tutee: { findMany: vi.fn(async () => []) },
      timeSlot: {
        findMany: vi.fn(async () => [
          {
            id: "slot-1",
            label: "Mon",
            dayOfWeek: 1,
            startMin: 900,
            endMin: 960,
          },
        ]),
      },
      studentRequestExecutionAssignment: { findMany: vi.fn(async () => []) },
      pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
      participantConsolidation: { findMany: vi.fn(async () => []) },
      pairingTutee: { findMany: vi.fn(async () => []) },
      programSettings: { findUnique: vi.fn(async () => null) },
    } as unknown as DomainDb;

    const rows = await studentRequestRows(tx, undefined, undefined, true);
    expect(rows.map((r) => ({ id: r.id, canAppeal: r.canAppeal }))).toEqual([
      { id: "overdue-unconfirmed", canAppeal: false },
      { id: "live-unconfirmed", canAppeal: true },
      { id: "confirmed-past-due", canAppeal: true },
    ]);
  });
});

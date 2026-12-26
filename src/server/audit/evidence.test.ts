import { TRPCError } from "@trpc/server";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../generated/prisma";
import { UsernameSnapshotConflict } from "~/server/auth/username-snapshot";
import {
  afterCommitDatabase,
  databaseScope,
  deferUntilCommit,
  scopedDatabase,
} from "~/server/db-scope";
import { inTransaction } from "~/server/transactions";
import { runAuditedMutation, safeAuditSnapshot } from "./evidence";

const actor = { id: "head", name: "Head", role: "HEAD" };
it("records the nonsecret email language without admitting account secrets", () => {
  expect(
    safeAuditSnapshot(
      {
        id: "account",
        emailLocale: "zh",
        passwordHash: "PRIVATE",
        code: "PRIVATE",
      },
      "User",
    ),
  ).toEqual({ id: "account", emailLocale: "zh" });
});
type State = {
  status: string;
  reviewNote: string | null;
  attempts: number;
  consumedAt: Date | null;
  audits: Array<Record<string, unknown>>;
};

/** A rollback-capable double, rather than a no-op transaction mock, proves the
 * evidence failure cannot leave a committed domain change behind. */
function fixture(failAudit = false) {
  const state: State = {
    status: "ACTIVE",
    reviewNote: null,
    attempts: 0,
    consumedAt: null,
    audits: [],
  };
  let transactions = 0;
  const client = (current: State) => ({
    tutee: {
      findUnique: vi.fn(async () => ({
        id: "student",
        status: current.status,
        passwordHash: "NEVER_STORE",
      })),
      findMany: vi.fn(async () => [{ id: "student", status: current.status }]),
      update: vi.fn(async (input: { data: { status: string } }) => {
        current.status = input.data.status;
        return { id: "student", status: current.status };
      }),
    },
    auditLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (failAudit && data.kind !== "ATTEMPT")
          throw new Error("Private provider failure");
        current.audits.push(data);
        return { id: "audit", ...data };
      }),
    },
    emailVerificationCode: {
      findMany: async () => [
        {
          id: "proof",
          attempts: current.attempts,
          consumedAt: current.consumedAt,
        },
      ],
      updateMany: async ({
        data,
      }: {
        data: { attempts?: { increment: number }; consumedAt?: Date };
      }) => {
        if (data.attempts) current.attempts += data.attempts.increment;
        if (data.consumedAt) current.consumedAt = data.consumedAt;
        return { count: 1 };
      },
    },
    sessionTutee: {
      createMany: async ({ data }: { data: unknown[] }) => ({
        count: data.length,
      }),
    },
    disciplinaryCard: {
      findUnique: async () => ({
        id: "card",
        reason: "Repeated missed sessions",
        reviewNote: current.reviewNote,
      }),
      update: async ({ data }: { data: { reviewNote: string } }) => {
        current.reviewNote = data.reviewNote;
        return { id: "card" }; // Evidence must reread even a partial return projection.
      },
    },
  });
  const base = {
    ...client(state),
    $transaction: async (work: (tx: PrismaClient) => Promise<unknown>) => {
      transactions++;
      const draft: State = structuredClone(state);
      const value = await work(client(draft) as unknown as PrismaClient);
      Object.assign(state, draft);
      return value;
    },
  } as unknown as PrismaClient;
  return {
    state,
    base,
    shared: scopedDatabase(base),
    transactions: () => transactions,
  };
}

describe("transactional mutation evidence", () => {
  it("settles result receipts after commit through the owner's root client", async () => {
    const f = fixture();
    const receipt: { emailSent: boolean | null } = { emailSent: null };
    const result = await runAuditedMutation(
      f.shared,
      actor,
      "studentWorkflow.resend",
      async (tx) => {
        const deliveryDb = afterCommitDatabase(tx);
        expect(deliveryDb).toBe(f.shared);
        expect(
          deferUntilCommit(async () => {
            expect(databaseScope.getStore()).toBeUndefined();
            expect(f.state.status).toBe("INACTIVE");
            receipt.emailSent = true;
          }),
        ).toBe(true);
        await tx.tutee.update({
          where: { id: "student" },
          data: { status: "INACTIVE" },
        });
        expect(receipt.emailSent).toBeNull();
        return { ok: true, data: receipt };
      },
    );
    expect(result.data).toBe(receipt);
    expect(result.data.emailSent).toBe(true);
    expect(f.transactions()).toBe(1);
  });

  it("rolls back domain writes when evidence cannot be persisted", async () => {
    const f = fixture(true);
    await expect(
      runAuditedMutation(f.shared, actor, "admin.reviewCard", async (tx) => {
        await tx.tutee.update({
          where: { id: "student" },
          data: { status: "INACTIVE" },
        });
        return { ok: true };
      }),
    ).rejects.toThrow("Private provider failure");
    expect(f.state.status).toBe("ACTIVE");
    expect(f.state.audits).toMatchObject([
      { kind: "ATTEMPT", details: { outcome: "FAILED", applied: false } },
    ]);
    expect(JSON.stringify(f.state.audits)).not.toContain(
      "Private provider failure",
    );
  });

  it("captures safe before/after from imported shared db and composes helper transactions", async () => {
    const f = fixture();
    await runAuditedMutation(
      f.shared,
      actor,
      "admin.setTuteeStatus",
      async () => {
        await inTransaction(f.shared, async (tx) => {
          await tx.tutee.update({
            where: { id: "student" },
            data: { status: "INACTIVE" },
          });
        });
        return { ok: true };
      },
    );
    expect(f.transactions()).toBe(1);
    expect(f.state.status).toBe("INACTIVE");
    expect(f.state.audits).toMatchObject([
      {
        details: {
          actorRole: "HEAD",
          outcome: "APPLIED",
          changes: [
            {
              entity: "Tutee",
              before: [{ status: "ACTIVE" }],
              after: [{ status: "INACTIVE" }],
              affectedCount: 1,
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(f.state.audits)).not.toContain("NEVER_STORE");
  });

  it("preserves failed resolver responses while rollback and denied evidence remain independent", async () => {
    const f = fixture();
    const error = { code: "FORBIDDEN", message: "PRIVATE_INPUT" };
    const result = await runAuditedMutation(
      f.shared,
      actor,
      "admin.setTuteeStatus",
      async (tx) => {
        await tx.tutee.update({
          where: { id: "student" },
          data: { status: "INACTIVE" },
        });
        return { ok: false, error };
      },
    );
    expect(result).toEqual({ ok: false, error });
    expect(f.state.status).toBe("ACTIVE");
    expect(f.state.audits).toMatchObject([
      {
        details: { outcome: "DENIED", errorCode: "FORBIDDEN", applied: false },
      },
    ]);
    expect(JSON.stringify(f.state.audits)).not.toContain("PRIVATE_INPUT");
  });

  it("discards queued external effects on rollback and runs effects only after success commits", async () => {
    const failed = fixture(true);
    const delivery = vi.fn(async () => undefined);
    await expect(
      runAuditedMutation(
        failed.shared,
        actor,
        "admin.setTuteeStatus",
        async (tx) => {
          await tx.tutee.update({
            where: { id: "student" },
            data: { status: "INACTIVE" },
          });
          expect(deferUntilCommit(delivery)).toBe(true);
          return { ok: true };
        },
      ),
    ).rejects.toThrow();
    expect(delivery).not.toHaveBeenCalled();
    const passed = fixture();
    await runAuditedMutation(
      passed.shared,
      actor,
      "admin.setTuteeStatus",
      async (tx) => {
        await tx.tutee.update({
          where: { id: "student" },
          data: { status: "INACTIVE" },
        });
        deferUntilCommit(async () => {
          expect(passed.state.status).toBe("INACTIVE");
          expect(databaseScope.getStore()).toBeUndefined();
          await delivery();
        });
        return { ok: true };
      },
    );
    expect(delivery).toHaveBeenCalledOnce();
  });

  it("keeps compound unique selectors on findUnique", async () => {
    const f = fixture();
    const unique = vi.fn(async () => ({ status: f.state.status }));
    const many = vi.fn(async () => {
      throw new Error("Compound selectors must not use findMany");
    });
    (f.base as unknown as { $transaction: unknown }).$transaction = async (
      work: (tx: unknown) => Promise<unknown>,
    ) =>
      work({
        tutorQualification: {
          findUnique: unique,
          findMany: many,
          update: async () => ({ status: "APPROVED" }),
        },
        auditLog: { create: async () => ({}) },
      });
    await runAuditedMutation(
      f.shared,
      actor,
      "admin.setQualification",
      async (tx) => {
        await tx.tutorQualification.update({
          where: { tutorId_subjectId: { tutorId: "t", subjectId: "s" } },
          data: {},
        });
        return { ok: true };
      },
    );
    expect(unique).toHaveBeenCalledTimes(2);
    expect(many).not.toHaveBeenCalled();
  });

  it("retains every safe before/after record and submitted relationship in bulk writes exceeding fifty rows", async () => {
    const f = fixture();
    const records = Array.from({ length: 75 }, (_, index) => ({
      id: `subject-${index}`,
      name: `Subject ${index}`,
      active: true,
    }));
    const expectedBefore = records.map((row) => ({ ...row }));
    const expectedAfter = records.map((row) => ({ ...row, active: false }));
    const finder = vi.fn(
      async (args: {
        where: { active?: boolean; id?: { in: string[] } };
        take?: number;
      }) =>
        records
          .filter((row) =>
            args.where.id
              ? args.where.id.in.includes(row.id)
              : args.where.active === undefined ||
                row.active === args.where.active,
          )
          .slice(0, args.take)
          .map((row) => ({ ...row, body: "PRIVATE_CATALOGUE_TEXT" })),
    );
    (f.base as unknown as { $transaction: unknown }).$transaction = async (
      work: (tx: unknown) => Promise<unknown>,
    ) =>
      work({
        subject: {
          findMany: finder,
          updateMany: async () => {
            for (const row of records) row.active = false;
            return { count: records.length };
          },
          deleteMany: async () => {
            const count = records.length;
            records.length = 0;
            return { count };
          },
        },
        sessionTutee: {
          createMany: async ({ data }: { data: unknown[] }) => ({
            count: data.length,
          }),
        },
        auditLog: f.base.auditLog,
      });
    const relationships = records.map((row) => ({
      sessionId: "session",
      tuteeId: row.id,
      status: "PRESENT" as const,
      absenceReason: "PRIVATE_ABSENCE_REASON",
    }));
    await runAuditedMutation(
      f.shared,
      actor,
      "admin.updateSubjects",
      async (tx) => {
        // Omitted where intentionally means every catalogue row, as in refresh flows.
        await tx.subject.updateMany({ data: { active: false } });
        await tx.sessionTutee.createMany({ data: relationships });
        await tx.subject.deleteMany();
        return { ok: true };
      },
    );
    expect(f.state.audits).toMatchObject([
      {
        details: {
          changes: [
            {
              entity: "Subject",
              affectedCount: 75,
              before: expectedBefore,
              after: expectedAfter,
            },
            {
              entity: "SessionTutee",
              affectedCount: 75,
              submittedSafeFields: relationships.map(
                ({ sessionId, tuteeId, status }) => ({
                  sessionId,
                  tuteeId,
                  status,
                }),
              ),
            },
            {
              entity: "Subject",
              affectedCount: 75,
              before: expectedAfter,
              after: [],
            },
          ],
        },
      },
    ]);
    expect(finder).toHaveBeenCalledTimes(3);
    expect(finder.mock.calls.every(([args]) => args.take === undefined)).toBe(
      true,
    );
    expect(JSON.stringify(f.state.audits)).not.toContain("PRIVATE_");
    expect(JSON.stringify(f.state.audits)).not.toContain("truncated");
  });

  it("uses an allowlist for sensitive payloads and ignores nested private data", () => {
    expect(
      safeAuditSnapshot({
        id: "code",
        role: "ADMIN",
        code: "RAW_CODE",
        password: "PASSWORD",
        token: "TOKEN",
        ticket: "TICKET",
        body: "MESSAGE",
        email: "PRIVATE_EMAIL",
        payload: { id: "nested" },
        expiresAt: new Date("2026-10-09T00:00:00Z"),
      }),
    ).toEqual({
      id: "code",
      role: "ADMIN",
      expiresAt: "2026-10-09T00:00:00.000Z",
    });
  });

  it("records established roster contact changes while excluding challenge recipients", () => {
    const contact = {
      email: "student@example.test",
      phone: "12345",
      preferredContact: "Phone",
      codeHash: "PRIVATE_HASH",
      body: "PRIVATE_MESSAGE",
    };
    expect(safeAuditSnapshot(contact, "Tutee")).toEqual({
      email: "student@example.test",
      phone: "12345",
      preferredContact: "Phone",
    });
    expect(safeAuditSnapshot(contact, "RegistrationCode")).toEqual({});
    expect(safeAuditSnapshot(contact, "EmailVerificationCode")).toEqual({});
  });

  it("captures exact management decision notes without exposing participant or credential text", async () => {
    const reviewNote =
      "Invalidated after reviewing the corrected attendance record.";
    const f = fixture();
    await runAuditedMutation(
      f.shared,
      actor,
      "admin.reviewCard",
      async (tx) => {
        await tx.disciplinaryCard.update({
          where: { id: "card" },
          data: { reviewNote },
          select: { id: true },
        });
        return { ok: true };
      },
    );
    expect(f.state.audits).toMatchObject([
      {
        details: {
          changes: [
            {
              entity: "DisciplinaryCard",
              before: [
                { reason: "Repeated missed sessions", reviewNote: null },
              ],
              after: [{ reason: "Repeated missed sessions", reviewNote }],
            },
          ],
        },
      },
    ]);
    expect(
      safeAuditSnapshot({ decisionNote: reviewNote }, "SessionFlag"),
    ).toEqual({ decisionNote: reviewNote });
    expect(
      safeAuditSnapshot(
        { decision: reviewNote, body: "PRIVATE_APPEAL" },
        "StudentAppeal",
      ),
    ).toEqual({ decision: reviewNote });
    expect(
      safeAuditSnapshot(
        { reason: reviewNote, excusedAt: null },
        "MeetingAttendance",
      ),
    ).toEqual({ reason: reviewNote, excusedAt: null });
    expect(
      safeAuditSnapshot(
        {
          reason: "PRIVATE_EXCUSE",
          excusedAt: new Date("2026-10-09T00:00:00Z"),
        },
        "MeetingAttendance",
      ),
    ).toEqual({ excusedAt: "2026-10-09T00:00:00.000Z" });
    const privateText = {
      body: "PRIVATE_MESSAGE",
      reason: "PRIVATE_REASON",
      decisionNote: "PRIVATE_NOTE",
      reviewNote: "PRIVATE_NOTE",
      code: "PRIVATE_CODE",
      codeHash: "PRIVATE_HASH",
      email: "PRIVATE_RECIPIENT",
    };
    expect(safeAuditSnapshot(privateText, "DirectMessage")).toEqual({});
    expect(safeAuditSnapshot(privateText, "EmailVerificationCode")).toEqual({});
  });

  it("retains attendance relationships, actual clock and hours without private commentary", async () => {
    expect(
      safeAuditSnapshot({
        sessionId: "session",
        roomId: "room",
        timeSlotId: "slot",
        mergeGroupId: "primary",
        startMin: 600,
        endMin: 660,
        durationMin: 60,
        shCount: 1,
        tutorStatus: "PRESENT",
        comments: "PRIVATE_COMMENT",
      }),
    ).toEqual({
      sessionId: "session",
      roomId: "room",
      timeSlotId: "slot",
      mergeGroupId: "primary",
      startMin: 600,
      endMin: 660,
      durationMin: 60,
      shCount: 1,
      tutorStatus: "PRESENT",
    });
    const f = fixture();
    await runAuditedMutation(
      f.shared,
      actor,
      "tutor.submitAttendance",
      async (tx) => {
        await tx.sessionTutee.createMany({
          data: [
            {
              sessionId: "session",
              tuteeId: "student",
              status: "PRESENT",
              absenceReason: "PRIVATE_REASON",
            },
          ],
        });
        return { ok: true };
      },
    );
    expect(f.state.audits).toMatchObject([
      {
        details: {
          changes: [
            {
              entity: "SessionTutee",
              affectedCount: 1,
              submittedSafeFields: [
                { sessionId: "session", tuteeId: "student", status: "PRESENT" },
              ],
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(f.state.audits)).not.toContain("PRIVATE_REASON");
  });

  it.each([
    "account.confirmSecondaryEmail",
    "account.changePassword",
    "tutor.changePassword",
  ])(
    "retains %s proof counters despite a rejected resolver result",
    async (operation) => {
      const f = fixture();
      const result = await runAuditedMutation(
        f.shared,
        actor,
        operation,
        async (tx) => {
          await tx.$transaction(async (owned) => {
            await owned.emailVerificationCode.updateMany({
              where: { id: "proof" },
              data: { attempts: { increment: 1 } },
            });
          });
          return { ok: false, error: { code: "BAD_REQUEST" } };
        },
      );
      expect(result.ok).toBe(false);
      expect(f.state.attempts).toBe(1);
      expect(f.state.audits).toMatchObject([
        {
          details: {
            outcome: "AUTH_STATE_RECORDED",
            change: { before: [{ attempts: 0 }], after: [{ attempts: 1 }] },
          },
        },
        { kind: "ATTEMPT", details: { applied: false } },
      ]);
    },
  );

  it.each(["account.changePassword", "tutor.changePassword"])(
    "keeps a consumed %s proof burned when the later password write fails",
    async (operation) => {
      const f = fixture();
      const now = new Date();
      await expect(
        runAuditedMutation(f.shared, actor, operation, async (tx) => {
          await tx.emailVerificationCode.updateMany({
            where: { id: "proof" },
            data: { consumedAt: now },
          });
          throw Object.assign(new Error("Credentials changed"), {
            code: "CONFLICT",
          });
        }),
      ).rejects.toThrow("Credentials changed");
      expect(f.state.consumedAt).toEqual(now);
      expect(f.state.audits).toMatchObject([
        {
          details: {
            outcome: "AUTH_STATE_RECORDED",
            change: { after: [{ consumedAt: now.toISOString() }] },
          },
        },
        { kind: "ATTEMPT", details: { errorCode: "CONFLICT", applied: false } },
      ]);
      expect(f.transactions()).toBe(1);
    },
  );

  it("retains patrolOrder including zero without admitting private fields", async () => {
    expect(
      safeAuditSnapshot(
        {
          id: "room-a",
          name: "Room 101",
          patrolOrder: 0,
          passwordHash: "PRIVATE",
          code: "PRIVATE",
        },
        "Room",
      ),
    ).toEqual({ id: "room-a", name: "Room 101", patrolOrder: 0 });
    expect(
      safeAuditSnapshot(
        { id: "room-b", name: "Room 102", patrolOrder: 2, notes: "PRIVATE" },
        "Room",
      ),
    ).toEqual({ id: "room-b", name: "Room 102", patrolOrder: 2 });
    expect(
      safeAuditSnapshot({ id: "room-c", name: "Legacy Room" }, "Room"),
    ).toEqual({ id: "room-c", name: "Legacy Room" });
  });

  it("flushes replay effects at an owned decision commit before its post-commit delivery code", async () => {
    const f = fixture();
    const effect = vi.fn(async () => {
      expect(f.state.status).toBe("INACTIVE");
    });
    await runAuditedMutation(f.shared, actor, "approval.decide", async (tx) => {
      await tx.$transaction(async (owned) => {
        await owned.tutee.update({
          where: { id: "student" },
          data: { status: "INACTIVE" },
        });
        await owned.auditLog.create({
          data: {
            userId: "head",
            action: "Applied decision",
            entity: "ApprovalRequest",
          },
        });
        expect(deferUntilCommit(effect)).toBe(true);
        expect(effect).not.toHaveBeenCalled();
      });
      expect(effect).toHaveBeenCalledOnce();
      expect(deferUntilCommit(effect)).toBe(false);
      return { ok: true };
    });
    expect(f.transactions()).toBe(1);
    expect(f.state.audits).toMatchObject([
      { details: { actorRole: "HEAD", outcome: "APPLIED" } },
    ]);
  });

  it("orders bulk before/after reads deterministically by model identityFields and aligns updateManyAndReturn (#1168)", async () => {
    const f = fixture();
    const subjectFinder = vi.fn(async (_args?: Record<string, unknown>) => [
      { id: "s-1", name: "Algebra", active: true },
      { id: "s-2", name: "Biology", active: true },
    ]);
    const willingnessFinder = vi.fn(async (_args?: Record<string, unknown>) => [
      { tutorId: "t-1", subjectId: "s-1", willing: true },
      { tutorId: "t-2", subjectId: "s-2", willing: true },
    ]);
    (f.base as unknown as { $transaction: unknown }).$transaction = async (
      work: (tx: unknown) => Promise<unknown>,
    ) =>
      work({
        subject: {
          findMany: subjectFinder,
          updateMany: async () => ({ count: 2 }),
        },
        tutorSubjectWillingness: {
          findMany: willingnessFinder,
          updateManyAndReturn: async () => [
            // Simulate PostgreSQL MVCC RETURNING rows in reversed heap order.
            { tutorId: "t-2", subjectId: "s-2", willing: false },
            { tutorId: "t-1", subjectId: "s-1", willing: false },
          ],
        },
        auditLog: f.base.auditLog,
      });

    await runAuditedMutation(
      f.shared,
      actor,
      "admin.updateSubjects",
      async (tx) => {
        await tx.subject.updateMany({
          where: { active: true },
          data: { active: false },
        });
        await tx.tutorSubjectWillingness.updateManyAndReturn({
          where: { willing: true },
          data: { willing: false },
        });
        return { ok: true };
      },
    );

    expect(subjectFinder).toHaveBeenCalledTimes(2);
    expect(subjectFinder.mock.calls[0]?.[0]).toMatchObject({
      orderBy: [{ id: "asc" }],
    });
    expect(subjectFinder.mock.calls[1]?.[0]).toMatchObject({
      orderBy: [{ id: "asc" }],
    });
    expect(willingnessFinder.mock.calls[0]?.[0]).toMatchObject({
      orderBy: [{ tutorId: "asc" }, { subjectId: "asc" }],
    });
    expect(f.state.audits).toMatchObject([
      {
        details: {
          outcome: "APPLIED",
          changes: [
            { entity: "Subject", affectedCount: 2 },
            {
              entity: "TutorSubjectWillingness",
              before: [
                { tutorId: "t-1", subjectId: "s-1", willing: true },
                { tutorId: "t-2", subjectId: "s-2", willing: true },
              ],
              after: [
                { tutorId: "t-1", subjectId: "s-1", willing: false },
                { tutorId: "t-2", subjectId: "s-2", willing: false },
              ],
            },
          ],
        },
      },
    ]);
  });

  it("re-reads single-row after snapshots by primary key across optimistic-lock updatedAt and mutated unique keys (#1168)", async () => {
    const f = fixture();
    const t0 = new Date("2026-10-09T00:00:00.000Z");
    const t1 = new Date("2026-10-09T01:00:00.000Z");
    const tuteeRow = { id: "st-1", status: "ACTIVE", updatedAt: t0 };
    const userRow = {
      id: "u-1",
      email: "old@example.test",
      name: "Tutor",
      updatedAt: t0,
    };
    const tuteeFindUnique = vi.fn(
      async ({ where }: { where: { id?: string; updatedAt?: Date } }) => {
        if (where.id !== tuteeRow.id) return null;
        if (
          where.updatedAt &&
          where.updatedAt.getTime() !== tuteeRow.updatedAt.getTime()
        )
          return null;
        return { ...tuteeRow };
      },
    );
    const userFindUnique = vi.fn(
      async ({ where }: { where: { id?: string; email?: string } }) => {
        if (where.id && where.id === userRow.id) return { ...userRow };
        if (where.email && where.email === userRow.email) return { ...userRow };
        return null;
      },
    );
    (f.base as unknown as { $transaction: unknown }).$transaction = async (
      work: (tx: unknown) => Promise<unknown>,
    ) =>
      work({
        tutee: {
          findUnique: tuteeFindUnique,
          update: async ({
            data,
          }: {
            data: { status: string };
            select?: unknown;
          }) => {
            tuteeRow.status = data.status;
            tuteeRow.updatedAt = t1;
            return { id: tuteeRow.id }; // Partial projection!
          },
        },
        user: {
          findUnique: userFindUnique,
          update: async ({
            data,
          }: {
            data: { email: string };
            select?: unknown;
          }) => {
            userRow.email = data.email;
            userRow.updatedAt = t1;
            return { id: userRow.id }; // Partial projection!
          },
        },
        auditLog: f.base.auditLog,
      });

    await runAuditedMutation(
      f.shared,
      actor,
      "admin.updateAccountProfile",
      async (tx) => {
        await tx.tutee.update({
          where: { id: "st-1", updatedAt: t0 },
          data: { status: "INACTIVE" },
          select: { id: true },
        });
        await tx.user.update({
          where: { email: "old@example.test" },
          data: { email: "new@example.test" },
          select: { id: true },
        });
        return { ok: true };
      },
    );

    // Post-update reads queried by primary key `{ id }`, never stale `updatedAt` or old `email`.
    expect(tuteeFindUnique).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: { id: "st-1" } }),
    );
    expect(userFindUnique).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: { id: "u-1" } }),
    );
    expect(f.state.audits).toMatchObject([
      {
        details: {
          outcome: "APPLIED",
          changes: [
            {
              entity: "Tutee",
              before: [{ id: "st-1", status: "ACTIVE", updatedAt: t0.toISOString() }],
              after: [{ id: "st-1", status: "INACTIVE", updatedAt: t1.toISOString() }],
            },
            {
              entity: "User",
              before: [{ id: "u-1", email: "old@example.test", name: "Tutor" }],
              after: [{ id: "u-1", email: "new@example.test", name: "Tutor" }],
            },
          ],
        },
      },
    ]);
  });

  it("extracts sanitized upsert submittedSafeFields from create or update branch without leaking secrets (#1168)", async () => {
    const f = fixture();
    let stored: { id: string; status: string; englishName: string } | null =
      null;
    (f.base as unknown as { $transaction: unknown }).$transaction = async (
      work: (tx: unknown) => Promise<unknown>,
    ) =>
      work({
        tutee: {
          findUnique: async () => (stored ? { ...stored } : null),
          upsert: async ({
            create,
            update,
          }: {
            create: { id: string; status: string; englishName: string };
            update: { status: string };
          }) => {
            stored = stored ? { ...stored, ...update } : { ...create };
            return { ...stored };
          },
        },
        auditLog: f.base.auditLog,
      });

    await runAuditedMutation(
      f.shared,
      actor,
      "admin.upsertTutee",
      async (tx) => {
        await tx.tutee.upsert({
          where: { id: "st-up" },
          create: {
            id: "st-up",
            status: "PENDING",
            englishName: "Alice",
            notes: "PRIVATE_CREATE_NOTE",
          } as never,
          update: {
            status: "ACTIVE",
            notes: "PRIVATE_UPDATE_NOTE",
          } as never,
        });
        await tx.tutee.upsert({
          where: { id: "st-up" },
          create: {
            id: "st-up",
            status: "PENDING",
            englishName: "Alice",
            notes: "PRIVATE_CREATE_NOTE",
          } as never,
          update: {
            status: "ACTIVE",
            notes: "PRIVATE_UPDATE_NOTE",
          } as never,
        });
        return { ok: true };
      },
    );

    expect(f.state.audits).toMatchObject([
      {
        details: {
          outcome: "APPLIED",
          changes: [
            {
              write: "upsert",
              before: [],
              after: [{ id: "st-up", status: "PENDING", englishName: "Alice" }],
              submittedSafeFields: [
                { id: "st-up", status: "PENDING", englishName: "Alice" },
              ],
            },
            {
              write: "upsert",
              before: [{ id: "st-up", status: "PENDING", englishName: "Alice" }],
              after: [{ id: "st-up", status: "ACTIVE", englishName: "Alice" }],
              submittedSafeFields: [{ status: "ACTIVE" }],
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(f.state.audits)).not.toContain("PRIVATE_");
  });

  it("marks zero-row bulk writes as NO_CHANGE without pushing spurious change entries (#1168)", async () => {
    const f = fixture();
    (f.base as unknown as { $transaction: unknown }).$transaction = async (
      work: (tx: unknown) => Promise<unknown>,
    ) =>
      work({
        subject: {
          findMany: async () => [],
          updateMany: async () => ({ count: 0 }),
          deleteMany: async () => ({ count: 0 }),
          createMany: async () => ({ count: 0 }),
          createManyAndReturn: async () => [],
          updateManyAndReturn: async () => [],
        },
        auditLog: f.base.auditLog,
      });

    await runAuditedMutation(
      f.shared,
      actor,
      "admin.batchUpdateSubjects",
      async (tx) => {
        await tx.subject.updateMany({
          where: { id: "missing" },
          data: { active: false },
        });
        await tx.subject.deleteMany({ where: { id: "missing" } });
        await tx.subject.createMany({ data: [] });
        await tx.subject.createManyAndReturn({ data: [] });
        await tx.subject.updateManyAndReturn({
          where: { id: "missing" },
          data: { active: false },
        });
        return { ok: true };
      },
    );

    expect(f.state.audits).toMatchObject([
      {
        details: {
          outcome: "NO_CHANGE",
          changes: [],
        },
      },
    ]);
  });

  it("lets tutee.submitSignedInSurvey and tutee.signedInSignupReceipt own Serializable/RepeatableRead boundaries while keeping other tutee.* mutations wrapped (#1284)", async () => {
    const f = fixture();
    const seenIsolations: Array<string | undefined> = [];
    const origTx = f.base.$transaction.bind(f.base);
    (f.base as unknown as { $transaction: unknown }).$transaction = async (
      work: (tx: PrismaClient) => Promise<unknown>,
      options?: { isolationLevel?: string },
    ) => {
      seenIsolations.push(options?.isolationLevel);
      return origTx(work as never);
    };

    // submitSignedInSurvey owns a Serializable write tx followed by a RepeatableRead receipt lookup.
    await runAuditedMutation(
      f.shared,
      actor,
      "tutee.submitSignedInSurvey",
      async (db) => {
        await inTransaction(
          db,
          async (tx) => {
            await inTransaction(tx, async () => undefined, {
              isolationLevel: "Serializable",
            });
            await tx.auditLog.create({
              data: {
                userId: actor.id,
                action: "Submitted signed-in tutoring request",
                entity: "StudentSurvey",
                entityId: "survey-1",
              },
            });
          },
          { isolationLevel: "Serializable" },
        );
        await inTransaction(db, async () => undefined, {
          isolationLevel: "RepeatableRead",
        });
        return { ok: true };
      },
    );

    // signedInSignupReceipt owns a ReadCommitted intent lookup followed by a RepeatableRead draft read.
    await runAuditedMutation(
      f.shared,
      actor,
      "tutee.signedInSignupReceipt",
      async (db) => {
        await inTransaction(db, async () => undefined);
        await inTransaction(db, async () => undefined, {
          isolationLevel: "RepeatableRead",
        });
        return { ok: true };
      },
    );

    expect(seenIsolations).toEqual([
      "Serializable",
      "RepeatableRead",
      undefined,
      "RepeatableRead",
    ]);
    // Explicit domain audit is enriched; signedInSignupReceipt does not emit a spurious NO_CHANGE audit.
    expect(f.state.audits).toHaveLength(1);
    expect(f.state.audits[0]).toMatchObject({
      operation: "tutee.submitSignedInSurvey",
      details: { evidenceVersion: 1, actorRole: "HEAD", outcome: "APPLIED" },
    });

    // Other tutee.* mutations remain wrapped by runAuditedMutation with automatic change capture.
    const beforeOther = f.state.audits.length;
    await runAuditedMutation(
      f.shared,
      actor,
      "tutee.otherProtectedMutation",
      async (tx) => {
        await tx.tutee.update({
          where: { id: "student" },
          data: { status: "INACTIVE" },
        });
        return { ok: true };
      },
    );
    expect(f.state.audits).toHaveLength(beforeOther + 1);
    expect(f.state.audits.at(-1)).toMatchObject({
      operation: "tutee.otherProtectedMutation",
      details: {
        outcome: "APPLIED",
        changes: [
          {
            entity: "Tutee",
            before: [{ status: "ACTIVE" }],
            after: [{ status: "INACTIVE" }],
          },
        ],
      },
    });
  });

  it("preserves Pairing.scheduleEffectiveFrom in safe snapshots and automatic audit before/after diffs (#1467)", async () => {
    expect(
      safeAuditSnapshot(
        {
          id: "pairing-1",
          subject: "Calculus",
          dayOfWeek: 2,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: "2026-12-14",
          passwordHash: "PRIVATE",
        },
        "Pairing",
      ),
    ).toEqual({
      id: "pairing-1",
      subject: "Calculus",
      dayOfWeek: 2,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: "2026-12-14",
    });

    expect(
      safeAuditSnapshot(
        {
          id: "pairing-1",
          scheduleEffectiveFrom: null,
        },
        "Pairing",
      ),
    ).toEqual({
      id: "pairing-1",
      scheduleEffectiveFrom: null,
    });

    let effectiveFrom: string | null = null;
    const audits: unknown[] = [];
    const findUnique = vi.fn(
      async (_args: { where: unknown; select?: Record<string, boolean> }) => ({
        id: "pairing-1",
        subject: "Calculus",
        scheduleConfirmed: true,
        scheduleEffectiveFrom: effectiveFrom,
      }),
    );
    const tx = {
      pairing: {
        findUnique,
        update: async ({
          data,
        }: {
          data: { scheduleEffectiveFrom: string | null };
        }) => {
          effectiveFrom = data.scheduleEffectiveFrom;
          return { id: "pairing-1" };
        },
      },
      auditLog: {
        create: async ({ data }: { data: unknown }) => {
          audits.push(data);
          return {};
        },
      },
    };
    const client = {
      ...tx,
      $transaction: async (work: (tx: object) => Promise<unknown>) => work(tx),
    } as unknown as PrismaClient;

    await runAuditedMutation(
      client,
      actor,
      "admin.updatePairingSchedule",
      async (db) => {
        await db.pairing.update({
          where: { id: "pairing-1" },
          data: { scheduleEffectiveFrom: "2026-12-14" },
        });
        return { ok: true };
      },
    );

    expect(findUnique).toHaveBeenCalledTimes(2);
    expect(findUnique.mock.calls[0]?.[0]).toMatchObject({
      select: { scheduleEffectiveFrom: true },
    });
    expect(audits).toMatchObject([
      {
        details: {
          outcome: "APPLIED",
          changes: [
            {
              entity: "Pairing",
              before: [{ id: "pairing-1", scheduleEffectiveFrom: null }],
              after: [{ id: "pairing-1", scheduleEffectiveFrom: "2026-12-14" }],
              submittedSafeFields: [{ scheduleEffectiveFrom: "2026-12-14" }],
            },
          ],
        },
      },
    ]);
  });

  it("retries UsernameSnapshotConflict returned inside tRPC resolver results and resets per-attempt state (Bug 4)", async () => {
    const audits: unknown[] = [];
    let attempts = 0;
    const tx = {
      auditLog: {
        create: async ({ data }: { data: unknown }) => {
          audits.push(data);
          return {};
        },
      },
    };
    const txSpy = vi.fn(async (work: (t: object) => Promise<unknown>) =>
      work(tx),
    );
    const client = {
      ...tx,
      $transaction: txSpy,
    } as unknown as PrismaClient;

    const result = await runAuditedMutation(
      client,
      actor,
      "admin.updateRoom",
      async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            ok: false as const,
            error: new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              cause: new UsernameSnapshotConflict(new Error("40001")),
            }),
          };
        }
        return { ok: true as const };
      },
    );

    expect(result).toEqual({ ok: true });
    expect(attempts).toBe(2);
    expect(txSpy).toHaveBeenCalledTimes(2);
    expect(audits).toHaveLength(1);
  });

  it("normalizes exhausted UsernameSnapshotConflict retries to CONFLICT and records errorCode CONFLICT (Bug 4)", async () => {
    const audits: Array<{ details?: { errorCode?: string } }> = [];
    const tx = {
      auditLog: {
        create: async ({
          data,
        }: {
          data: { details?: { errorCode?: string } };
        }) => {
          audits.push(data);
          return {};
        },
      },
    };
    const txSpy = vi.fn(async (work: (t: object) => Promise<unknown>) =>
      work(tx),
    );
    const client = {
      ...tx,
      $transaction: txSpy,
    } as unknown as PrismaClient;

    const result = await runAuditedMutation(
      client,
      actor,
      "admin.updateRoom",
      async () => ({
        ok: false as const,
        error: new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          cause: new UsernameSnapshotConflict(new Error("40001")),
        }),
      }),
    );

    expect(txSpy).toHaveBeenCalledTimes(3);
    expect(result.ok).toBe(false);
    expect((result as { error: TRPCError }).error.code).toBe("CONFLICT");
    expect(audits[0]?.details?.errorCode).toBe("CONFLICT");
  });

  it("does NOT retry deliberate domain TRPCError CONFLICT even when its cause is UsernameSnapshotConflict", async () => {
    const audits: Array<{ details?: { errorCode?: string } }> = [];
    const tx = {
      auditLog: {
        create: async ({
          data,
        }: {
          data: { details?: { errorCode?: string } };
        }) => {
          audits.push(data);
          return {};
        },
      },
    };
    const txSpy = vi.fn(async (work: (t: object) => Promise<unknown>) =>
      work(tx),
    );
    const client = {
      ...tx,
      $transaction: txSpy,
    } as unknown as PrismaClient;

    const result = await runAuditedMutation(
      client,
      actor,
      "interviewManagement.complete",
      async () => ({
        ok: false as const,
        error: new TRPCError({
          code: "CONFLICT",
          message: "Interview review changed concurrently.",
          cause: new UsernameSnapshotConflict(new Error("40001")),
        }),
      }),
    );

    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect((result as { error: TRPCError }).error.code).toBe("CONFLICT");
    expect(audits[0]?.details?.errorCode).toBe("CONFLICT");
  });
});

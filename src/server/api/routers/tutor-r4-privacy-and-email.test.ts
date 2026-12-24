import * as fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { PrismaClient } from "../../../../generated/prisma";
import type * as EmailSenderModule from "~/server/email/sender";
import { PROP_RUNS } from "~/test/properties/helpers";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  emailSend: vi.fn(),
  isEmailDeliveryAvailable: vi.fn(),
  notifyTutors: vi.fn(),
  notifyAdmins: vi.fn(),
  notifyUsers: vi.fn(),
  getProgramTimeZone: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", async (importOriginal) => {
  const actual = await importOriginal<typeof EmailSenderModule>();
  return {
    ...actual,
    emailSender: {
      send: async (message: Parameters<typeof actual.emailSender.send>[0]) => {
        // Mirror real emailSender.send's deferUntilCommit behavior so tests prove
        // whether the resolver's try/catch is bypassed or properly post-commit.
        const { deferUntilCommit } = await import("~/server/db-scope");
        if (
          deferUntilCommit(() =>
            mocks.emailSend(message) as Promise<void>,
          )
        ) {
          return;
        }
        await mocks.emailSend(message);
      },
    },
    isEmailDeliveryAvailable: mocks.isEmailDeliveryAvailable,
  };
});
vi.mock("~/server/notifications/create", () => ({
  notifyTutors: mocks.notifyTutors,
  notifyAdmins: mocks.notifyAdmins,
  notifyUsers: mocks.notifyUsers,
}));
vi.mock("~/server/program/time-zone", () => ({
  getProgramTimeZone: mocks.getProgramTimeZone,
}));
vi.mock("~/server/policy-acceptance", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    requirePolicy: vi.fn(async () => undefined),
  };
});

import { createCaller } from "../root";
import { databaseScope } from "~/server/db-scope";
import { EmailDeliveryError } from "~/server/email/sender";
import { projectTutorInterviewPrivacy } from "./tutor";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    user: { id: "user-1", name: "Tutor Chair", email: "chair@example.test" },
    role: "ADMIN",
    tutorId: "tutor-1",
    historyAccessRevision: 0,
    expires: "2099-01-01",
    ...overrides,
  };
}

function makeDb(options: {
  role?: "HEAD" | "ADMIN" | "COORDINATOR" | "TUTOR" | "VIEWER";
  tutorStatus?:
    | "ACTIVE"
    | "PENDING"
    | "OPTED_OUT"
    | "GRADUATED"
    | "TRANSFERRED"
    | "ARCHIVED"
    | null;
  schoolDeparture?: { reason: string | null } | null;
  postLockUserOverrides?: Record<string, unknown>;
  emailNotificationsEnabled?: boolean | null;
  postCommitEmailNotificationsEnabled?: boolean | null;
  application?: {
    id?: string;
    type?: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
    status?: "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
    email?: string;
    emailLocale?: string | null;
    interviewAt?: Date | null;
    invalidatedAt?: Date | null;
    requestedTutorId?: string | null;
  };
  assignments?: unknown[];
  supersededPairingIds?: string[];
  pairings?: unknown[];
  tuteeRemovalRequest?: { tuteeId: string } | null;
  throwAfterTransactionBody?: boolean;
}) {
  const locks: string[] = [];
  const auditLogs: unknown[] = [];
  let inTx = false;
  let committed = false;

  const preLockUser = {
    id: "user-1",
    name: "Tutor Chair",
    username: "chair",
    email: "chair@example.test",
    role: options.role ?? "ADMIN",
    tutorId: "tutor-1",
    tutorAccessRevoked: false,
    suspendedAt: null as Date | null,
    mergedIntoId: null as string | null,
    recoveryVoidedAt: null as Date | null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    canTranslate: false,
    crewStatus: null,
    tuteeMember: false,
    studentId: null,
    schoolDeparture: options.schoolDeparture ?? null,
    tutor:
      options.tutorStatus === null
        ? null
        : { status: options.tutorStatus ?? "ACTIVE" },
  };
  const postLockUser = {
    ...preLockUser,
    ...(options.postLockUserOverrides ?? {}),
  };
  const currentUser = () => (locks.length > 0 ? postLockUser : preLockUser);

  const appData = {
    id: "app-1",
    type: "INITIAL" as const,
    status: "INTERVIEW" as const,
    name: "Applicant One",
    email: "applicant@example.test",
    emailLocale: "en",
    interviewAt: null as Date | null,
    invalidatedAt: null as Date | null,
    updatedAt: new Date("2026-05-01T09:00:00Z"),
    requestedTutorId: null as string | null,
    ...(options.application ?? {}),
  };

  const client = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock")) {
          locks.push(`advisory:${String(values[0])}`);
          mocks.events.push(`advisory:${String(values[0])}`);
        }
        return 0;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('FROM "User"')) {
          const mode = sql.includes("FOR UPDATE") ? "UPDATE" : "SHARE";
          locks.push(`user:${String(values[0])}:${mode}`);
          mocks.events.push(`user:${String(values[0])}:${mode}`);
        }
        return [];
      },
    ),
    $transaction: vi.fn(
      async (fn: (tx: typeof client) => Promise<unknown>) => {
        inTx = true;
        try {
          const res = await fn(client);
          if (options.throwAfterTransactionBody) {
            throw new Error("Simulated commit failure");
          }
          committed = true;
          return res;
        } finally {
          inTx = false;
        }
      },
    ),
    user: {
      findUnique: vi.fn(async () => currentUser()),
    },
    tutor: {
      findUnique: vi.fn(async () =>
        currentUser().tutor
          ? { id: "tutor-1", status: currentUser().tutor!.status }
          : null,
      ),
    },
    programFeature: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => ({
        key: where.key,
        enabled: true,
      })),
      findMany: vi.fn(async () => [{ key: "INTERVIEWS", enabled: true }]),
    },
    programSettings: {
      findUnique: vi.fn(async () => {
        const enabled =
          committed && options.postCommitEmailNotificationsEnabled !== undefined
            ? options.postCommitEmailNotificationsEnabled
            : options.emailNotificationsEnabled;
        if (enabled === null) return null;
        return {
          id: "program",
          emailNotificationsEnabled: enabled ?? false,
          timeZone: "Asia/Shanghai",
        };
      }),
    },
    interviewAssignment: {
      findUnique: vi.fn(async () => ({ isHead: true, tutorId: "tutor-1" })),
      findMany: vi.fn(async () => options.assignments ?? []),
    },
    tutorApplication: {
      findUniqueOrThrow: vi.fn(async () => appData),
      update: vi.fn(async ({ data }: { data: { interviewAt: Date | null } }) => ({
        ...appData,
        interviewAt: data.interviewAt,
      })),
    },
    serviceHourAdjustment: {
      findMany: vi.fn(async () => []),
    },
    approvalRequest: {
      findMany: vi.fn(async () => []),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async () =>
        (options.supersededPairingIds ?? []).map((sourcePairingId) => ({
          sourcePairingId,
        })),
      ),
    },
    pairing: {
      findMany: vi.fn(async (_args?: unknown) => options.pairings ?? []),
    },
    participantConsolidation: {
      findMany: vi.fn(async () => []),
    },
    disciplinaryCard: {
      findMany: vi.fn(async () => []),
    },
    tuteeRemovalRequest: {
      findFirst: vi.fn(async () =>
        options.tuteeRemovalRequest === undefined
          ? { tuteeId: "tutee-1" }
          : options.tuteeRemovalRequest,
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    auditLog: {
      create: vi.fn(async (input: { data: unknown }) => {
        auditLogs.push(input.data);
        return { id: `audit-${auditLogs.length}` };
      }),
    },
  };

  return {
    db: client as unknown as PrismaClient,
    raw: client,
    locks,
    auditLogs,
    isInTx: () => inTx,
    isCommitted: () => committed,
  };
}

describe("Round-4 tutor router fixes (#1267, #1291, #1292, #1314)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.events.length = 0;
    mocks.emailSend.mockResolvedValue(undefined);
    mocks.isEmailDeliveryAvailable.mockReturnValue(true);
    mocks.getProgramTimeZone.mockResolvedValue("Asia/Shanghai");
  });

  describe("#1267 tutor.setInterviewTime email gating & post-commit delivery", () => {
    it("acquires canonical lock order (username-namespace -> email-notifications-setting -> User FOR SHARE -> policy:tutor-policy -> application-review) and suppresses outbound email when emailNotificationsEnabled is false", async () => {
      const f = makeDb({ emailNotificationsEnabled: false });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession(),
      });

      const interviewAt = new Date("2026-05-05T10:00:00Z");
      const saved = await caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt,
      });

      expect(saved.interviewAt).toEqual(interviewAt);
      expect(mocks.emailSend).not.toHaveBeenCalled();

      const nsIdx = f.locks.indexOf("advisory:identity:username-namespace");
      const settingIdx = f.locks.indexOf("advisory:email-notifications-setting");
      const userIdx = f.locks.indexOf("user:user-1:SHARE");
      const policyIdx = f.locks.indexOf("advisory:policy:tutor-policy");
      const reviewIdx = f.locks.indexOf("advisory:interview:app-1");

      expect(nsIdx).toBe(0);
      expect(settingIdx).toBeGreaterThan(nsIdx);
      expect(userIdx).toBeGreaterThan(settingIdx);
      expect(policyIdx).toBeGreaterThan(userIdx);
      expect(reviewIdx).toBeGreaterThan(policyIdx);
    });

    it("suppresses outbound email when ProgramSettings row is missing (defaults to disabled)", async () => {
      const f = makeDb({ emailNotificationsEnabled: null });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession(),
      });

      await caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: new Date("2026-05-05T10:00:00Z"),
      });

      expect(mocks.emailSend).not.toHaveBeenCalled();
    });

    it("delivers INITIAL applicant email strictly after commit when emailNotificationsEnabled is true", async () => {
      const f = makeDb({ emailNotificationsEnabled: true });
      let sawCommitted = false;
      let sawInsideTx = true;
      let sawDatabaseScope = true;
      mocks.emailSend.mockImplementation(async () => {
        sawCommitted = f.isCommitted();
        sawInsideTx = f.isInTx();
        sawDatabaseScope = Boolean(databaseScope.getStore());
      });

      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession(),
      });

      await caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: new Date("2026-05-05T10:00:00Z"),
      });

      expect(mocks.emailSend).toHaveBeenCalledTimes(1);
      expect(mocks.emailSend).toHaveBeenCalledWith(
        expect.objectContaining({
          category: "PROGRAM",
          to: "applicant@example.test",
        }),
      );
      expect(sawCommitted).toBe(true);
      expect(sawInsideTx).toBe(false);
      expect(sawDatabaseScope).toBe(false);
    });

    it("catches post-commit SMTP failures without rejecting or triggering afterCommitScope.onFailure (no DELIVERY_FAILED audit)", async () => {
      const f = makeDb({ emailNotificationsEnabled: true });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      mocks.emailSend.mockRejectedValueOnce(new EmailDeliveryError("SMTP down"));

      try {
        const caller = createCaller({
          db: f.db,
          headers: new Headers(),
          session: makeSession(),
        });

        const interviewAt = new Date("2026-05-05T10:00:00Z");
        await expect(
          caller.tutor.setInterviewTime({
            applicationId: "app-1",
            interviewAt,
          }),
        ).resolves.toMatchObject({ interviewAt });

        expect(mocks.emailSend).toHaveBeenCalledTimes(1);
        expect(
          f.auditLogs.filter(
            (entry) =>
              (entry as { entity?: string }).entity === "EmailDelivery",
          ),
        ).toHaveLength(0);
        expect(errorSpy).toHaveBeenCalledWith(
          "[tutor.setInterviewTime] applicant interview email failed",
          expect.objectContaining({ name: "EmailDeliveryError" }),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("does not send applicant email if emailNotificationsEnabled flips to false before post-commit delivery", async () => {
      const f = makeDb({
        emailNotificationsEnabled: true,
        postCommitEmailNotificationsEnabled: false,
      });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession(),
      });

      await caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: new Date("2026-05-05T10:00:00Z"),
      });

      expect(mocks.emailSend).not.toHaveBeenCalled();
    });

    it("does not send applicant email on rollback, when cleared (null), when unchanged, when non-INITIAL, or when PROGRAM delivery is unavailable", async () => {
      // 1. Rollback
      const rollback = makeDb({
        emailNotificationsEnabled: true,
        throwAfterTransactionBody: true,
      });
      await expect(
        createCaller({
          db: rollback.db,
          headers: new Headers(),
          session: makeSession(),
        }).tutor.setInterviewTime({
          applicationId: "app-1",
          interviewAt: new Date("2026-05-05T10:00:00Z"),
        }),
      ).rejects.toThrow("Simulated commit failure");
      expect(mocks.emailSend).not.toHaveBeenCalled();

      // 2. Cleared interviewAt: null
      const cleared = makeDb({ emailNotificationsEnabled: true });
      await createCaller({
        db: cleared.db,
        headers: new Headers(),
        session: makeSession(),
      }).tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: null,
      });
      expect(mocks.emailSend).not.toHaveBeenCalled();

      // 3. Unchanged interviewAt
      const sameTime = new Date("2026-05-05T10:00:00Z");
      const unchanged = makeDb({
        emailNotificationsEnabled: true,
        application: { interviewAt: sameTime },
      });
      await createCaller({
        db: unchanged.db,
        headers: new Headers(),
        session: makeSession(),
      }).tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: sameTime,
      });
      expect(mocks.emailSend).not.toHaveBeenCalled();

      // 4. Non-INITIAL qualification request
      const qual = makeDb({
        emailNotificationsEnabled: true,
        application: {
          type: "ADDITIONAL_SUBJECT",
          requestedTutorId: "tutor-2",
        },
      });
      await createCaller({
        db: qual.db,
        headers: new Headers(),
        session: makeSession(),
      }).tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: sameTime,
      });
      expect(mocks.emailSend).not.toHaveBeenCalled();

      // 5. PROGRAM email delivery unavailable
      mocks.isEmailDeliveryAvailable.mockReturnValue(false);
      const unavailable = makeDb({ emailNotificationsEnabled: true });
      await createCaller({
        db: unavailable.db,
        headers: new Headers(),
        session: makeSession(),
      }).tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: sameTime,
      });
      expect(mocks.emailSend).not.toHaveBeenCalled();
    });

    it("#1487: treats an unchanged interview time as a no-op after access/version checks without bumping updatedAt or re-notifying panelists or candidates", async () => {
      const initialUpdatedAt = new Date("2026-05-01T09:00:00Z");
      const firstTime = new Date("2026-05-05T10:00:00Z");
      const secondTime = new Date("2026-05-06T11:30:00Z");

      // Stateful mock: mimics real updatedAt and interviewAt persistence across saves.
      let storedInterviewAt: Date | null = null;
      let storedUpdatedAt = initialUpdatedAt;
      const f = makeDb({
        emailNotificationsEnabled: true,
        assignments: [{ tutorId: "panel-2" }, { tutorId: "panel-3" }],
      });
      f.raw.tutorApplication.findUniqueOrThrow.mockImplementation(async () => ({
        id: "app-1",
        type: "INITIAL" as const,
        status: "INTERVIEW" as const,
        name: "Applicant One",
        email: "applicant@example.test",
        emailLocale: "en",
        interviewAt: storedInterviewAt,
        invalidatedAt: null,
        updatedAt: storedUpdatedAt,
        requestedTutorId: null,
      }));
      f.raw.tutorApplication.update.mockImplementation(
        async ({ data }: { data: { interviewAt: Date | null } }) => {
          storedInterviewAt = data.interviewAt;
          storedUpdatedAt = new Date(storedUpdatedAt.getTime() + 1000);
          return {
            id: "app-1",
            type: "INITIAL" as const,
            status: "INTERVIEW" as const,
            name: "Applicant One",
            email: "applicant@example.test",
            emailLocale: "en",
            interviewAt: storedInterviewAt,
            invalidatedAt: null,
            updatedAt: storedUpdatedAt,
            requestedTutorId: null,
          };
        },
      );

      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession(),
      });

      // 0. Saving null when already null is a no-op (no write, no notifications).
      const noopNull = await caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: null,
        expectedUpdatedAt: storedUpdatedAt,
      });
      expect(noopNull.updatedAt).toEqual(initialUpdatedAt);
      expect(f.raw.tutorApplication.update).not.toHaveBeenCalled();
      expect(mocks.notifyTutors).not.toHaveBeenCalled();
      expect(mocks.emailSend).not.toHaveBeenCalled();

      // 1. First genuine schedule notifies panelists once and sends candidate email once.
      const firstSave = await caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: firstTime,
        expectedUpdatedAt: storedUpdatedAt,
      });
      expect(firstSave.interviewAt).toEqual(firstTime);
      expect(firstSave.updatedAt.getTime()).toBeGreaterThan(
        initialUpdatedAt.getTime(),
      );
      expect(f.raw.tutorApplication.update).toHaveBeenCalledTimes(1);
      expect(mocks.notifyTutors).toHaveBeenCalledTimes(1);
      expect(mocks.notifyTutors.mock.calls[0]?.[0]).toEqual([
        "panel-2",
        "panel-3",
      ]);
      expect(mocks.emailSend).toHaveBeenCalledTimes(1);

      // 2. Saving the identical instant again is a no-op: no update, no version bump, no notices.
      const versionAfterFirst = firstSave.updatedAt;
      const identicalSave = await caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: new Date(firstTime.getTime()),
        expectedUpdatedAt: versionAfterFirst,
      });
      expect(identicalSave.updatedAt).toEqual(versionAfterFirst);
      expect(identicalSave.interviewAt).toEqual(firstTime);
      expect(f.raw.tutorApplication.update).toHaveBeenCalledTimes(1);
      expect(mocks.notifyTutors).toHaveBeenCalledTimes(1);
      expect(mocks.emailSend).toHaveBeenCalledTimes(1);

      // 3. Stale expectedUpdatedAt STILL fails with CONFLICT even when the instant is unchanged.
      await expect(
        caller.tutor.setInterviewTime({
          applicationId: "app-1",
          interviewAt: new Date(firstTime.getTime()),
          expectedUpdatedAt: initialUpdatedAt,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 4. Genuine reschedule notifies each panelist once and sends rescheduled candidate email.
      const rescheduled = await caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: secondTime,
        expectedUpdatedAt: versionAfterFirst,
      });
      expect(rescheduled.interviewAt).toEqual(secondTime);
      expect(rescheduled.updatedAt.getTime()).toBeGreaterThan(
        versionAfterFirst.getTime(),
      );
      expect(f.raw.tutorApplication.update).toHaveBeenCalledTimes(2);
      expect(mocks.notifyTutors).toHaveBeenCalledTimes(2);
      expect(mocks.notifyTutors.mock.calls[1]?.[0]).toEqual([
        "panel-2",
        "panel-3",
      ]);
      expect(mocks.emailSend).toHaveBeenCalledTimes(2);
      expect(
        (mocks.emailSend.mock.calls[1]?.[0] as { subject?: string })?.subject,
      ).toMatch(/reschedul/i);

      // 5. Qualification request: unchanged save notifies neither panelists nor applicant; change notifies both.
      mocks.notifyTutors.mockClear();
      let qualTime: Date | null = null;
      let qualUpdatedAt = new Date("2026-05-02T00:00:00Z");
      const q = makeDb({
        emailNotificationsEnabled: true,
        assignments: [{ tutorId: "panel-2" }],
      });
      q.raw.tutorApplication.findUniqueOrThrow.mockImplementation(async () => ({
        id: "qual-1",
        type: "ADDITIONAL_SUBJECT" as const,
        status: "INTERVIEW" as const,
        name: "Qual Applicant",
        email: "qual@example.test",
        emailLocale: "en",
        interviewAt: qualTime,
        invalidatedAt: null,
        updatedAt: qualUpdatedAt,
        requestedTutorId: "applicant-tutor",
      }));
      q.raw.tutorApplication.update.mockImplementation(
        async ({ data }: { data: { interviewAt: Date | null } }) => {
          qualTime = data.interviewAt;
          qualUpdatedAt = new Date(qualUpdatedAt.getTime() + 1000);
          return {
            id: "qual-1",
            type: "ADDITIONAL_SUBJECT" as const,
            status: "INTERVIEW" as const,
            name: "Qual Applicant",
            email: "qual@example.test",
            emailLocale: "en",
            interviewAt: qualTime,
            invalidatedAt: null,
            updatedAt: qualUpdatedAt,
            requestedTutorId: "applicant-tutor",
          };
        },
      );
      const qCaller = createCaller({
        db: q.db,
        headers: new Headers(),
        session: makeSession(),
      });
      await qCaller.tutor.setInterviewTime({
        applicationId: "qual-1",
        interviewAt: firstTime,
      });
      expect(mocks.notifyTutors).toHaveBeenCalledTimes(2);
      expect(mocks.notifyTutors.mock.calls[0]?.[0]).toEqual(["panel-2"]);
      expect(mocks.notifyTutors.mock.calls[1]?.[0]).toEqual([
        "applicant-tutor",
      ]);

      // Identical second save: zero additional notifications and no update.
      await qCaller.tutor.setInterviewTime({
        applicationId: "qual-1",
        interviewAt: new Date(firstTime.getTime()),
      });
      expect(q.raw.tutorApplication.update).toHaveBeenCalledTimes(1);
      expect(mocks.notifyTutors).toHaveBeenCalledTimes(2);

      // Genuine change notifies panelist and applicant again.
      await qCaller.tutor.setInterviewTime({
        applicationId: "qual-1",
        interviewAt: secondTime,
      });
      expect(q.raw.tutorApplication.update).toHaveBeenCalledTimes(2);
      expect(mocks.notifyTutors).toHaveBeenCalledTimes(4);
      expect(mocks.notifyTutors.mock.calls[2]?.[0]).toEqual(["panel-2"]);
      expect(mocks.notifyTutors.mock.calls[3]?.[0]).toEqual([
        "applicant-tutor",
      ]);
    });
  });

  describe("#1291 tutor.myInterviews privacy masking & active canChair gating", () => {
    const sampleAssignment = (overrides: Record<string, unknown> = {}) => ({
      isHead: true,
      application: {
        id: "app-1",
        name: "Jane Applicant",
        type: "INITIAL" as const,
        qualificationReason: "Private qualification essay",
        invalidatedAt: null as Date | null,
        email: "jane@example.test",
        status: "INTERVIEW" as const,
        updatedAt: new Date("2026-05-01T10:00:00Z"),
        interviewAt: new Date("2026-05-03T10:00:00Z"),
        interviewCompletedAt: null,
        interviewDurationMin: null,
        decisionComment: "Confidential chair rationale",
        decidedAt: null,
        decidedByTutor: { englishName: "Tutor Chair" },
        subjectIntents: [
          {
            subjectId: "subj-1",
            taken: true,
            grade: "A+",
            subject: {
              id: "subj-1",
              name: "Calculus",
              active: true,
              level: { name: "AP", active: true },
            },
          },
        ],
        interviewers: [
          {
            tutorId: "tutor-1",
            attended: true,
            isHead: true,
            tutor: { englishName: "Tutor Chair" },
          },
          {
            tutorId: "tutor-2",
            attended: true,
            isHead: false,
            tutor: { englishName: "Other Panelist" },
          },
        ],
        votes: [
          {
            tutorId: "tutor-1",
            accept: true,
            comment: "My own vote note",
            tutor: { englishName: "Tutor Chair" },
          },
          {
            tutorId: "tutor-2",
            accept: false,
            comment: "Other panelist private note",
            tutor: { englishName: "Other Panelist" },
          },
        ],
        ...overrides,
      },
    });

    it("preserves full details and canChair for an active participating ADMIN/HEAD chair on a valid open interview", async () => {
      const f = makeDb({
        role: "HEAD",
        tutorStatus: "ACTIVE",
        assignments: [sampleAssignment()],
      });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession({ role: "HEAD" }),
      });

      const [row] = await caller.tutor.myInterviews();
      expect(row).toMatchObject({
        canChair: true,
        email: "jane@example.test",
        qualificationReason: "Private qualification essay",
        decisionComment: "Confidential chair rationale",
        subjectIntents: [expect.objectContaining({ grade: "A+" })],
        myVote: { accept: true, comment: "My own vote note" },
        votes: [
          expect.objectContaining({
            tutorId: "tutor-1",
            comment: "My own vote note",
          }),
          expect.objectContaining({
            tutorId: "tutor-2",
            comment: "Other panelist private note",
          }),
        ],
      });
    });

    it.each([
      "OPTED_OUT",
      "GRADUATED",
      "TRANSFERRED",
      "ARCHIVED",
      "PENDING",
    ] as const)(
      "masks applicant PII, other panelists' comments, and decisionComment and forces canChair=false for %s tutor",
      async (status) => {
        const f = makeDb({
          role: "HEAD",
          tutorStatus: status,
          assignments: [sampleAssignment()],
        });
        const caller = createCaller({
          db: f.db,
          headers: new Headers(),
          session: makeSession({ role: "HEAD" }),
        });

        const [row] = await caller.tutor.myInterviews();
        expect(row).toMatchObject({
          isHead: true,
          canChair: false,
          email: null,
          qualificationReason: null,
          decisionComment: null,
          subjectIntents: [expect.objectContaining({ taken: true, grade: null })],
          myVote: { accept: true, comment: "My own vote note" },
          votes: [
            expect.objectContaining({
              tutorId: "tutor-1",
              comment: "My own vote note",
            }),
            expect.objectContaining({
              tutorId: "tutor-2",
              comment: null,
            }),
          ],
        });
      },
    );

    it("masks applicant PII/panel comments and forces canChair=false for a school-departed tutor even if tutor.status is ACTIVE", async () => {
      const f = makeDb({
        role: "ADMIN",
        tutorStatus: "ACTIVE",
        schoolDeparture: { reason: "GRADUATED" },
        assignments: [sampleAssignment()],
      });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession({ role: "ADMIN" }),
      });

      const [row] = await caller.tutor.myInterviews();
      expect(row).toMatchObject({
        isHead: true,
        canChair: false,
        email: null,
        qualificationReason: null,
        decisionComment: null,
        subjectIntents: [expect.objectContaining({ grade: null })],
        myVote: { accept: true, comment: "My own vote note" },
        votes: [
          expect.objectContaining({
            tutorId: "tutor-1",
            comment: "My own vote note",
          }),
          expect.objectContaining({
            tutorId: "tutor-2",
            comment: null,
          }),
        ],
      });
    });

    it("masks all private details on invalidated interviews even for an active participating chair", async () => {
      const f = makeDb({
        role: "ADMIN",
        tutorStatus: "ACTIVE",
        assignments: [
          sampleAssignment({ invalidatedAt: new Date("2026-05-02T00:00:00Z") }),
        ],
      });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession({ role: "ADMIN" }),
      });

      const [row] = await caller.tutor.myInterviews();
      expect(row).toMatchObject({
        isInvalid: true,
        email: null,
        qualificationReason: null,
        decisionComment: null,
        subjectIntents: [expect.objectContaining({ grade: null })],
        myVote: { accept: true, comment: "My own vote note" },
        votes: [
          expect.objectContaining({
            tutorId: "tutor-1",
            comment: "My own vote note",
          }),
          expect.objectContaining({
            tutorId: "tutor-2",
            comment: null,
          }),
        ],
      });
    });

    it.each(["ACCEPTED", "REJECTED", "RECALLED"] as const)(
      "masks applicant email on closed (%s) historical interviews for active tutors while keeping historical summary",
      async (status) => {
        const f = makeDb({
          role: "ADMIN",
          tutorStatus: "ACTIVE",
          assignments: [sampleAssignment({ status })],
        });
        const caller = createCaller({
          db: f.db,
          headers: new Headers(),
          session: makeSession({ role: "ADMIN" }),
        });

        const [row] = await caller.tutor.myInterviews();
        expect(row).toMatchObject({
          status,
          email: null,
          name: "Jane Applicant",
          decisionComment: "Confidential chair rationale",
        });
      },
    );

    it("property: projectTutorInterviewPrivacy enforces masking and canChair invariants across all inputs", () => {
      fc.assert(
        fc.property(
          fc.record({
            activeTutor: fc.boolean(),
            myTutorId: fc.constant("tutor-self"),
            role: fc.constantFrom("HEAD", "ADMIN", "COORDINATOR", "TUTOR", "VIEWER"),
            isHead: fc.boolean(),
            isInvalid: fc.boolean(),
            status: fc.constantFrom(
              "PENDING",
              "INTERVIEW",
              "ACCEPTED",
              "REJECTED",
              "RECALLED",
            ),
            email: fc.emailAddress(),
            qualificationReason: fc.option(fc.string({ minLength: 1, maxLength: 40 }), {
              nil: null,
            }),
            decisionComment: fc.option(fc.string({ minLength: 1, maxLength: 40 }), {
              nil: null,
            }),
            subjectIntents: fc.array(
              fc.record({
                subjectId: fc.string({ minLength: 1, maxLength: 10 }),
                grade: fc.option(fc.string({ minLength: 1, maxLength: 10 }), {
                  nil: null,
                }),
              }),
              { maxLength: 4 },
            ),
            votes: fc.array(
              fc.record({
                tutorId: fc.constantFrom("tutor-self", "tutor-other-1", "tutor-other-2"),
                comment: fc.option(fc.string({ minLength: 1, maxLength: 40 }), {
                  nil: null,
                }),
              }),
              { maxLength: 4 },
            ),
          }),
          (input) => {
            const out = projectTutorInterviewPrivacy(input);
            const isOpen =
              input.status === "PENDING" || input.status === "INTERVIEW";

            if (!input.activeTutor) {
              expect(out.canChair).toBe(false);
              expect(out.email).toBeNull();
              expect(out.qualificationReason).toBeNull();
              expect(out.decisionComment).toBeNull();
              for (const intent of out.subjectIntents) {
                expect(intent.grade).toBeNull();
              }
              out.votes.forEach((vote, idx) => {
                if (vote.tutorId === input.myTutorId) {
                  expect(vote.comment).toBe(input.votes[idx]!.comment);
                } else {
                  expect(vote.comment).toBeNull();
                }
              });
            } else {
              expect(out.canChair).toBe(
                input.isHead && (input.role === "ADMIN" || input.role === "HEAD"),
              );
              if (input.isInvalid || !isOpen) {
                expect(out.email).toBeNull();
              } else {
                expect(out.email).toBe(input.email);
              }
              if (input.isInvalid) {
                expect(out.qualificationReason).toBeNull();
                expect(out.decisionComment).toBeNull();
                for (const intent of out.subjectIntents) {
                  expect(intent.grade).toBeNull();
                }
                out.votes.forEach((vote, idx) => {
                  if (vote.tutorId === input.myTutorId) {
                    expect(vote.comment).toBe(input.votes[idx]!.comment);
                  } else {
                    expect(vote.comment).toBeNull();
                  }
                });
              }
            }
          },
        ),
        { numRuns: PROP_RUNS.standard },
      );
    });
  });

  describe("#1292 tutor.myTuteeDiscipline inactive/departed & active-roster filtering", () => {
    it.each([
      "OPTED_OUT",
      "GRADUATED",
      "TRANSFERRED",
      "ARCHIVED",
      "PENDING",
      null,
    ] as const)(
      "returns [] without querying pairings or cards for %s tutor",
      async (status) => {
        const f = makeDb({ tutorStatus: status });
        const caller = createCaller({
          db: f.db,
          headers: new Headers(),
          session: makeSession({ role: "TUTOR" }),
        });

        await expect(caller.tutor.myTuteeDiscipline()).resolves.toEqual([]);
        expect(f.raw.pairing.findMany).not.toHaveBeenCalled();
        expect(f.raw.disciplinaryCard.findMany).not.toHaveBeenCalled();
      },
    );

    it("returns [] without querying tutor/pairings/cards for a school-departed tutor", async () => {
      const f = makeDb({
        tutorStatus: "ACTIVE",
        schoolDeparture: { reason: "TRANSFERRED" },
      });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession({ role: "TUTOR" }),
      });

      await expect(caller.tutor.myTuteeDiscipline()).resolves.toEqual([]);
      expect(f.raw.tutor.findUnique).not.toHaveBeenCalled();
      expect(f.raw.pairing.findMany).not.toHaveBeenCalled();
      expect(f.raw.disciplinaryCard.findMany).not.toHaveBeenCalled();
    });

    it("filters superseded pairings, disbanded rosters via activePairingRosterWhere, and INACTIVE tutees", async () => {
      const f = makeDb({
        tutorStatus: "ACTIVE",
        supersededPairingIds: ["pairing-old"],
        pairings: [],
      });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession({ role: "TUTOR" }),
      });

      await expect(caller.tutor.myTuteeDiscipline()).resolves.toEqual([]);
      const callArg = f.raw.pairing.findMany.mock.calls[0]?.[0] as
        | {
            where?: Record<string, unknown>;
            select?: { tutees?: { where?: Record<string, unknown> } };
          }
        | undefined;
      expect(callArg?.where).toMatchObject({
        id: { notIn: ["pairing-old"] },
        tutorId: "tutor-1",
        term: { active: true },
      });
      expect(Array.isArray(callArg?.where?.OR)).toBe(true);
      expect(callArg?.select?.tutees?.where).toEqual({
        tutee: { status: { not: "INACTIVE" } },
      });
    });
  });

  describe("#1314 tutor.recallTuteeRemoval active-tutor, departure blocklist, and post-lock re-verification", () => {
    const requestId = "cm00000000000000000000099";

    it("blocks school-departed tutors at trpc departed-user mutation blocklist before opening a transaction", async () => {
      const f = makeDb({
        role: "TUTOR",
        tutorStatus: "ACTIVE",
        schoolDeparture: { reason: "GRADUATED" },
      });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession({ role: "TUTOR" }),
      });

      await expect(
        caller.tutor.recallTuteeRemoval({ requestId }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
        message:
          "School departure is confirmed. Ask Admin or Head to review your return.",
      });
      expect(f.raw.tuteeRemovalRequest.findFirst).not.toHaveBeenCalled();
      expect(f.raw.tuteeRemovalRequest.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      "OPTED_OUT",
      "GRADUATED",
      "TRANSFERRED",
      "ARCHIVED",
      "PENDING",
      null,
    ] as const)(
      "blocks %s tutor at activeTutorProcedure before mutating",
      async (status) => {
        const f = makeDb({
          role: "TUTOR",
          tutorStatus: status,
        });
        const caller = createCaller({
          db: f.db,
          headers: new Headers(),
          session: makeSession({ role: "TUTOR" }),
        });

        await expect(
          caller.tutor.recallTuteeRemoval({ requestId }),
        ).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "This action requires an active tutor account.",
        });
        expect(f.raw.tuteeRemovalRequest.updateMany).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["schoolDeparture", { schoolDeparture: { reason: "GRADUATED" } }],
      ["inactive tutor", { tutor: { status: "OPTED_OUT" } }],
      ["tutorAccessRevoked", { tutorAccessRevoked: true }],
      ["suspendedAt", { suspendedAt: new Date("2026-05-01T00:00:00Z") }],
      ["mergedIntoId", { mergedIntoId: "survivor-1" }],
      ["recoveryVoidedAt", { recoveryVoidedAt: new Date("2026-05-01T00:00:00Z") }],
      ["VIEWER role", { role: "VIEWER" }],
      ["relinked tutorId", { tutorId: "tutor-other" }],
    ] as const)(
      "acquires canonical locks (program:period -> username-namespace -> User FOR SHARE) and rejects concurrent %s post-lock",
      async (_label, postLockOverrides) => {
        const f = makeDb({
          role: "TUTOR",
          tutorStatus: "ACTIVE",
          postLockUserOverrides: postLockOverrides,
        });
        const caller = createCaller({
          db: f.db,
          headers: new Headers(),
          session: makeSession({ role: "TUTOR" }),
        });

        await expect(
          caller.tutor.recallTuteeRemoval({ requestId }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        expect(f.locks).toEqual([
          "advisory:program:period",
          "advisory:identity:username-namespace",
          "user:user-1:SHARE",
        ]);
        expect(f.raw.tuteeRemovalRequest.findFirst).not.toHaveBeenCalled();
        expect(f.raw.tuteeRemovalRequest.updateMany).not.toHaveBeenCalled();
      },
    );

    it("acquires canonical lock order (program:period -> username-namespace -> User FOR SHARE -> tutee:*) on active tutor recall", async () => {
      const f = makeDb({
        role: "TUTOR",
        tutorStatus: "ACTIVE",
        tuteeRemovalRequest: { tuteeId: "tutee-77" },
      });
      const caller = createCaller({
        db: f.db,
        headers: new Headers(),
        session: makeSession({ role: "TUTOR" }),
      });

      await expect(
        caller.tutor.recallTuteeRemoval({ requestId }),
      ).resolves.toEqual({ ok: true });

      expect(f.locks).toEqual([
        "advisory:program:period",
        "advisory:identity:username-namespace",
        "user:user-1:SHARE",
        "advisory:tutee:tutee-77",
      ]);
      expect(f.raw.tuteeRemovalRequest.updateMany).toHaveBeenCalledTimes(1);
    });
  });
});

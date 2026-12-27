import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { EmailMessage } from "./email/sender";
import { createHash } from "node:crypto";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
const mail = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
}));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mail.send },
  isEmailDeliveryAvailable: () => true,
  isEmailConfigured: () => true,
}));
import { db } from "./db";
import { deleteAccount, previewDeleteAccount } from "./delete-account";
import { createCaller } from "./api/root";
import { hashPasswordForTest } from "~/test/password-fixture";
import { isSessionCurrent } from "./auth/session-version";
import { verifySigninPassword } from "./auth/credentials";
import { lockUsernameNamespace } from "./auth/username";
import { lockEntity } from "./transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { verifiedStaffInvitation } from "~/test/account-invitation-fixture";
import {
  inspectAccountInvitation,
  consumeInvitationLogin,
} from "./auth/account-invitations";
import { resetPassword } from "./auth/password-reset";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
const password = "Delete-account-375!";
let headId: string;
let targetId: string;
const caller = (id = headId, role: Session["role"] = "HEAD") =>
  createCaller({
    db,
    headers: new Headers(),
    session: { user: { id }, role, tutorId: null, expires: "2099-01-01" },
  });
const input = async (userId = targetId) => ({
  userId,
  confirmPassword: password,
  fingerprint: (await previewDeleteAccount(db, headId, userId)).fingerprint,
});

beforeEach(async () => {
  mail.send.mockReset().mockResolvedValue(undefined);
  await resetTestDatabase(db);
  headId = (
    await db.user.create({
      data: {
        email: "head375@example.test",
        role: "HEAD",
        passwordHash: hashPasswordForTest(password),
        emailVerifiedAt: new Date(),
        username: "head375",
      },
    })
  ).id;
  targetId = (
    await db.user.create({
      data: {
        name: "Casey Brook",
        email: "casey375@example.test",
        role: "STUDENT",
        username: "casey375",
        passwordHash: hashPasswordForTest(password),
        emailVerifiedAt: new Date(),
      },
    })
  ).id;
});
afterAll(() => db.$disconnect());

it("reviews essential scheduling notices as retained blockers instead of failing the User foreign key", async () => {
  await db.sessionNotice.create({
    data: {
      dedupeKey: "delete-account-session-notice",
      recipientUserId: targetId,
      recipientEmail: "casey375@example.test",
      event: "accepted",
      context: { isActionable: false },
    },
  });
  const preview = await previewDeleteAccount(db, headId, targetId);
  expect(preview.blockers).toContain("schedulingHistory");
  expect(preview.retained.sessionNotices).toBe(1);
  await expect(caller().admin.deleteUser(await input())).rejects.toThrow(
    /Scheduling notices must be retained/,
  );
  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
  expect(
    await db.sessionNotice.count({ where: { recipientUserId: targetId } }),
  ).toBe(1);
});

it("preserves scheduling notices on the dedicated crew-only deletion path", async () => {
  await db.user.update({
    where: { id: targetId },
    data: { role: "CREW", crewStatus: "ACTIVE" },
  });
  await db.sessionNotice.create({
    data: {
      dedupeKey: "delete-crew-session-notice",
      recipientUserId: targetId,
      recipientEmail: "casey375@example.test",
      event: "accepted",
      context: {},
    },
  });
  await expect(
    caller().admin.deleteCrewMember(await input()),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    caller().admin.deleteCrewMember(await input()),
  ).rejects.toThrow(/Suspend this account/);
  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
});

it("blocks hard-deleting recovery-voided tombstones in deleteAccount and deleteCrewMember", async () => {
  await db.user.update({
    where: { id: targetId },
    data: { role: "CREW", crewStatus: "ACTIVE", recoveryVoidedAt: new Date() },
  });
  const preview = await previewDeleteAccount(db, headId, targetId);
  expect(preview.blockers).toContain("recoveryVoided");
  const payload = {
    userId: targetId,
    confirmPassword: password,
    fingerprint: preview.fingerprint,
  };
  await expect(caller().admin.deleteUser(payload)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(caller().admin.deleteCrewMember(payload)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
});

it("detects unconfirmed studentSurvey intake via primary user.email when AccountEmail is absent", async () => {
  await db.term.create({
    data: {
      id: "intake",
      name: "Active Intake",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  await db.accountEmail.deleteMany({ where: { userId: targetId } });
  await db.studentSurvey.create({
    data: {
      email: "casey375@example.test",
      intakeTermId: "intake",
      payload: {},
      policyRevision: "original",
      policySnapshot: {},
      tokenHash: "intake375-primary",
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  const preview = await previewDeleteAccount(db, headId, targetId);
  expect(preview.blockers).toContain("intake");
  await expect(caller().admin.deleteUser(await input())).rejects.toMatchObject({
    code: "CONFLICT",
  });
});

it("includes private calendar capabilities in the reviewed credential cascade for an otherwise eligible account", async () => {
  await db.sessionCalendarToken.create({
    data: {
      userId: targetId,
      tokenHash: "synthetic-delete-calendar-capability",
    },
  });
  const preview = await previewDeleteAccount(db, headId, targetId);
  expect(preview.blockers).toEqual([]);
  expect(preview.removed.credentials).toBe(1);
  await caller().admin.deleteUser(await input());
  expect(
    await db.sessionCalendarToken.count({ where: { userId: targetId } }),
  ).toBe(0);
});

it("lets Admin delete an eligible login with a fresh review and their own password", async () => {
  await db.user.update({ where: { id: headId }, data: { role: "ADMIN" } });
  const reviewed = await input();
  await expect(
    caller(headId, "ADMIN").admin.deleteUser({
      ...reviewed,
      confirmPassword: "wrong",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
  await caller(headId, "ADMIN").admin.deleteUser(reviewed);
  expect(await db.user.findUnique({ where: { id: targetId } })).toBeNull();
  expect(await db.approvalRequest.count()).toBe(0);
});

it.each(["COORDINATOR", "STUDENT", "TUTOR", "CREW", "VIEWER"] as const)(
  "denies %s preview and deletion even with a stale Head claim",
  async (role) => {
    await db.user.update({ where: { id: targetId }, data: { role } });
    await expect(
      caller(targetId).admin.previewDeleteUser({ userId: headId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller(targetId).admin.deleteUser(await input()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await db.user.findUnique({ where: { id: targetId } }),
    ).not.toBeNull();
  },
);

it.each([false, true])(
  "deletes a zero-signup login with unfinished credentials=%s and invalidates credentials and action tickets",
  async (unfinished) => {
    if (unfinished)
      await db.user.update({
        where: { id: targetId },
        data: {
          passwordHash: null,
          emailVerifiedAt: null,
          mustChangePassword: true,
        },
      });
    const user = await db.user.findUniqueOrThrow({ where: { id: targetId } });
    await db.passwordResetToken.create({
      data: {
        userId: targetId,
        targetEmail: user.email,
        tokenHash: createHash("sha256").update("reset375").digest("hex"),
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    await db.emailVerificationCode.create({
      data: {
        userId: targetId,
        codeHash: "code375",
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    await db.studentActionConfirmation.create({
      data: {
        userId: targetId,
        action: "TEST",
        target: "TEST",
        readyAt: new Date(),
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    const preview = await caller().admin.previewDeleteUser({
      userId: targetId,
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.removed).toMatchObject({ credentials: 3, emails: 1 });
    expect(JSON.stringify(preview)).not.toContain("passwordHash");
    await caller().admin.deleteUser(await input());
    expect(await db.user.findUnique({ where: { id: targetId } })).toBeNull();
    expect(
      await isSessionCurrent(db, {
        sub: targetId,
        sessionVersion: user.sessionVersion,
      }),
    ).toBe(false);
    expect(
      await db.passwordResetToken.count({ where: { userId: targetId } }),
    ).toBe(0);
    expect(
      await db.emailVerificationCode.count({ where: { userId: targetId } }),
    ).toBe(0);
    expect(
      await db.studentActionConfirmation.count({ where: { userId: targetId } }),
    ).toBe(0);
    expect(await resetPassword("reset375", "Replacement375!")).toBeNull();
    expect(
      await verifySigninPassword(
        "casey375@example.test",
        password,
        "delete375",
      ),
    ).toMatchObject({ ok: false });
    expect(
      await db.auditLog.findFirst({
        where: { operation: "admin.deleteUser", entityId: targetId },
      }),
    ).toMatchObject({ userId: headId });
  },
);

it("rejects the previously verified invitation proof and login exchange after deletion", async () => {
  const invitation = await verifiedStaffInvitation(
    db,
    headId,
    "casey375@example.test",
    () => mail.send.mock.calls.at(-1)![0].presentation!.code!,
  );
  expect(await inspectAccountInvitation(db, invitation)).toBeTruthy();
  await caller().admin.deleteUser(await input());
  await expect(inspectAccountInvitation(db, invitation)).rejects.toThrow();
  expect(
    await consumeInvitationLogin(invitation.invitationId, invitation.proof),
  ).toBeNull();
  expect(await db.user.findUnique({ where: { id: targetId } })).toBeNull();
});

it("names leadership, combined identity and explicit retained ownership blockers", async () => {
  expect((await previewDeleteAccount(db, headId, headId)).blockers).toEqual([
    "self",
    "head",
  ]);
  await expect(
    caller().admin.deleteUser(await input(headId)),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const tutor = await db.tutor.create({
    data: { englishName: "Retained Tutor", status: "ARCHIVED" },
  });
  const student = await db.tutee.create({
    data: { englishName: "Retained Tutee", status: "INACTIVE" },
  });
  await db.tutorProfileOwnership.create({
    data: { tutorId: tutor.id, userId: targetId },
  });
  await db.studentProfileOwnership.create({
    data: { tuteeId: student.id, userId: targetId },
  });
  const preview = await previewDeleteAccount(db, headId, targetId);
  expect(preview.blockers).toEqual(["tutorHistory", "studentHistory"]);
  await expect(caller().admin.deleteUser(await input())).rejects.toThrow(
    /Retained.*history|Retained.*ownership/,
  );
  expect(
    await db.studentProfileOwnership.findUnique({
      where: { tuteeId: student.id },
    }),
  ).toMatchObject({ userId: targetId });
  await db.tutorProfileOwnership.deleteMany();
  await db.studentProfileOwnership.deleteMany();
  await db.user.create({
    data: { email: "retired375@example.test", mergedIntoId: targetId },
  });
  expect((await previewDeleteAccount(db, headId, targetId)).blockers).toEqual([
    "combined",
  ]);
  await expect(caller().admin.deleteUser(await input())).rejects.toThrow(
    /Combined account history/,
  );
});

it("refuses retained tutee ownership without relying on an absent foreign key", async () => {
  const student = await db.tutee.create({
    data: { englishName: "Archived Tutee", status: "INACTIVE" },
  });
  await db.studentProfileOwnership.create({
    data: { tuteeId: student.id, userId: targetId },
  });
  await expect(caller().admin.deleteUser(await input())).rejects.toThrow(
    /Retained tutee ownership/,
  );
  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
});

it("preserves roster and scalar evidence, with explicit cascade consequences", async () => {
  const tutor = await db.tutor.create({
    data: { englishName: "Casey Brook", status: "ACTIVE" },
  });
  await db.user.update({
    where: { id: targetId },
    data: { tutorId: tutor.id, crewStatus: "ACTIVE" },
  });
  const message = await db.directMessage.create({
    data: {
      senderId: headId,
      recipientId: targetId,
      clientKey: "retained375",
      body: "Original evidence",
    },
  });
  const policy = await db.policyAcceptance.create({
    data: {
      userId: targetId,
      slug: "original",
      revision: "1",
      signature: "Original",
      snapshot: {},
    },
  });
  const audit = await db.auditLog.create({
    data: { userId: targetId, entity: "User", action: "Original actor" },
  });
  await db.notification.create({
    data: { userId: targetId, title: "Removed notice" },
  });
  await db.academicProfile.create({ data: { userId: targetId } });
  await db.academicConfirmation.create({
    data: { userId: targetId, status: "REPORTED", source: "SELF_SERVICE" },
  });
  await db.schoolDeparture.create({
    data: { userId: targetId, source: "TEST" },
  });
  await db.schoolDepartureEvent.create({
    data: {
      userId: targetId,
      action: "CONFIRM",
      source: "TEST",
      explanation: "Original",
      revision: 1,
    },
  });
  await db.patrol.create({ data: { crewUserId: targetId, hours: 0.5 } });
  const preview = await previewDeleteAccount(db, headId, targetId);
  expect(preview.removed).toMatchObject({
    notifications: 1,
    academicProfiles: 1,
    academics: 1,
    currentDepartures: 1,
    departures: 1,
    patrols: 1,
  });
  expect(preview.retained).toMatchObject({
    tutors: 1,
    messages: 1,
    policies: 1,
    audits: 1,
  });
  await caller().admin.deleteUser(await input());
  expect(await db.tutor.findUnique({ where: { id: tutor.id } })).not.toBeNull();
  expect(
    await db.directMessage.findUnique({ where: { id: message.id } }),
  ).toEqual(message);
  expect(
    await db.policyAcceptance.findUnique({ where: { id: policy.id } }),
  ).toEqual(policy);
  expect(await db.auditLog.findUnique({ where: { id: audit.id } })).toEqual(
    audit,
  );
  expect(await db.notification.count({ where: { userId: targetId } })).toBe(0);
  expect(
    await db.academicConfirmation.count({ where: { userId: targetId } }),
  ).toBe(0);
  expect(
    await db.schoolDepartureEvent.count({ where: { userId: targetId } }),
  ).toBe(0);
  expect(await db.patrol.count({ where: { crewUserId: targetId } })).toBe(0);
});

it.each(["identity", "credentials", "dependency", "signup"])(
  "rejects a reviewed snapshot changed by %s",
  async (change) => {
    const reviewed = await input();
    if (change === "identity")
      await db.user.update({
        where: { id: targetId },
        data: { name: "Drew Vale" },
      });
    if (change === "credentials")
      await db.user.update({
        where: { id: targetId },
        data: { passwordHash: hashPasswordForTest("New375!") },
      });
    if (change === "dependency")
      await db.notification.create({
        data: { userId: targetId, title: "New dependency" },
      });
    if (change === "signup") {
      const tutee = await db.tutee.create({
        data: { englishName: "Casey Brook" },
      });
      await db.user.update({
        where: { id: targetId },
        data: { studentId: tutee.id },
      });
    }
    await expect(caller().admin.deleteUser(reviewed)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(
      await db.user.findUnique({ where: { id: targetId } }),
    ).not.toBeNull();
  },
);

it("blocks unconfirmed email-bound intake without inventing historical ownership", async () => {
  await db.term.create({
    data: {
      id: "intake",
      name: "Active Intake",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  await db.studentSurvey.create({
    data: {
      email: "casey375@example.test",
      intakeTermId: "intake",
      payload: {},
      policyRevision: "original",
      policySnapshot: {},
      tokenHash: "intake375",
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  expect((await previewDeleteAccount(db, headId, targetId)).blockers).toEqual([
    "intake",
  ]);
  await expect(caller().admin.deleteUser(await input())).rejects.toThrow(
    /unconfirmed tutee intake/,
  );
});

it("does not block account deletion on ended-term or overdue unconfirmed StudentSurvey rows (#1010)", async () => {
  await db.term.createMany({
    data: [
      {
        id: "ended-term",
        name: "Ended Term",
        schoolYear: "25-26",
        quarter: "Q4",
        active: false,
      },
      {
        id: "active-term",
        name: "Active Term",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    ],
  });
  await db.studentSurvey.createMany({
    data: [
      {
        email: "casey375@example.test",
        intakeTermId: "ended-term",
        payload: {},
        policyRevision: "original",
        policySnapshot: {},
        tokenHash: "ended-term-unconfirmed",
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        email: "casey375@example.test",
        intakeTermId: "active-term",
        payload: {},
        policyRevision: "original",
        policySnapshot: {},
        tokenHash: "overdue-active-unconfirmed",
        expiresAt: new Date(Date.now() + 60_000),
        verificationDueAt: new Date(Date.now() - 60_000),
      },
    ],
  });
  const preview = await previewDeleteAccount(db, headId, targetId);
  expect(preview.blockers).toEqual([]);
  await caller().admin.deleteUser(await input());
  expect(await db.user.findUnique({ where: { id: targetId } })).toBeNull();
});

it("rolls back credential cleanup, detachment and deletion when the explicit audit fails", async () => {
  const tutor = await db.tutor.create({ data: { englishName: "Casey Brook" } });
  await db.user.update({
    where: { id: targetId },
    data: { tutorId: tutor.id },
  });
  const original = await db.user.findUniqueOrThrow({ where: { id: targetId } });
  const reset = await db.passwordResetToken.create({
    data: {
      userId: targetId,
      tokenHash: "rollback-reset375",
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  const code = await db.emailVerificationCode.create({
    data: {
      userId: targetId,
      codeHash: "rollback-code375",
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  const ticket = await db.studentActionConfirmation.create({
    data: {
      userId: targetId,
      action: "TEST",
      target: "TEST",
      readyAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  await db.$executeRawUnsafe(
    `CREATE FUNCTION fail_delete375_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.operation = 'admin.deleteUser' AND NEW.action LIKE 'Deleted account%' THEN RAISE EXCEPTION 'delete audit failure'; END IF; RETURN NEW; END $$`,
  );
  await db.$executeRawUnsafe(
    `CREATE TRIGGER fail_delete375_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION fail_delete375_audit()`,
  );
  try {
    await expect(caller().admin.deleteUser(await input())).rejects.toThrow(
      /audit failure/,
    );
  } finally {
    await db.$executeRawUnsafe(
      'DROP TRIGGER fail_delete375_audit ON "AuditLog"',
    );
    await db.$executeRawUnsafe("DROP FUNCTION fail_delete375_audit()");
  }
  expect(await db.user.findUnique({ where: { id: targetId } })).toEqual(
    original,
  );
  expect(
    await db.passwordResetToken.findUnique({ where: { id: reset.id } }),
  ).toEqual(reset);
  expect(
    await db.emailVerificationCode.findUnique({ where: { id: code.id } }),
  ).toEqual(code);
  expect(
    await db.studentActionConfirmation.findUnique({ where: { id: ticket.id } }),
  ).toEqual(ticket);
});

it("rechecks the live actor and current password when the helper is called directly", async () => {
  const reviewed = await input();
  await expect(
    deleteAccount(db, headId, { ...reviewed, confirmPassword: "wrong" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({
    where: { id: headId },
    data: { role: "COORDINATOR" },
  });
  await expect(deleteAccount(db, headId, reviewed)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});

it("waits for concurrent signup ownership before rejecting the old deletion preview", async () => {
  const reviewed = await input();
  let release!: () => void;
  let locked!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    locked = resolve;
  });
  let signupPid!: number;
  const signup = db.$transaction(
    async (tx) => {
      const [backend] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      signupPid = backend!.pid;
      await lockUsernameNamespace(tx);
      await lockEntity(tx, `account-profile:${targetId}`);
      locked();
      await gate;
      const student = await tx.tutee.create({
        data: { englishName: "Casey Brook" },
      });
      await tx.user.update({
        where: { id: targetId },
        data: { studentId: student.id },
      });
      await tx.studentProfileOwnership.create({
        data: { tuteeId: student.id, userId: targetId },
      });
    },
    { timeout: 12_000 },
  );
  await entered;
  const deleting = deleteAccount(db, headId, reviewed).then(
    () => null,
    (error: unknown) => error,
  );
  let observed = false;
  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const rows = await db.$queryRaw<
        { waiting: boolean }[]
      >`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND ${signupPid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
      if (rows[0]?.waiting) {
        observed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    release();
  }
  await signup;
  expect(await deleting).toMatchObject({ code: "CONFLICT" });
  expect(observed).toBe(true);
  expect(
    await db.studentProfileOwnership.count({ where: { userId: targetId } }),
  ).toBe(1);
  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
}, 15_000);

it("admits one concurrent deletion and records one explicit successful audit", async () => {
  const reviewed = await input();
  const results = await Promise.allSettled([
    deleteAccount(db, headId, reviewed),
    deleteAccount(db, headId, reviewed),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    await db.auditLog.count({
      where: {
        operation: "admin.deleteUser",
        action: { startsWith: "Deleted account" },
      },
    }),
  ).toBe(1);
});

it("retains report, recovery, and ordinary EmailDelivery evidence with userId=null across deleteAccount instead of cascading or crashing with P2003", async () => {
  const monthlySchedule = await db.monthlyHoursSchedule.create({
    data: { id: "program" },
  });
  const monthlyReport = await db.monthlyHoursReport.create({
    data: {
      scheduleId: monthlySchedule.id,
      month: "2026-10",
      revision: 1,
      configVersion: 1,
      timeZone: "Asia/Shanghai",
      contentHash: "monthly-hash",
      snapshot: {},
      intendedRecipients: [],
      generationKey: "delete-account-monthly-gen",
      generationHash: "monthly-gen-hash",
    },
  });
  const schoolSchedule = await db.schoolHoursSchedule.create({
    data: { id: "program" },
  });
  const schoolReport = await db.schoolHoursReport.create({
    data: {
      scheduleId: schoolSchedule.id,
      month: "2026-10",
      revision: 1,
      configVersion: 1,
      baselineVersion: 1,
      timeZone: "Asia/Shanghai",
      snapshot: {},
      sourceBaseline: {},
      intendedRecipients: ["casey375@example.test"],
      contentHash: "school-hash",
      generationKey: "delete-account-school-gen",
      generationHash: "school-gen-hash",
      linkTokenHash: "school-token-hash",
    },
  });

  const ordinaryDelivery = await db.emailDelivery.create({
    data: {
      userId: targetId,
      category: "info",
      event: "general_update",
      recipient: "casey375@example.test",
      status: "PENDING",
    },
  });
  const monthlyDelivery = await db.emailDelivery.create({
    data: {
      userId: targetId,
      category: "monthly_hours",
      event: "monthly_hours_report",
      recipient: "casey375@example.test",
      monthlyHoursReportId: monthlyReport.id,
      status: "SENT",
    },
  });
  const recoveryDelivery = await db.emailDelivery.create({
    data: {
      userId: targetId,
      category: "review",
      event: "admission_notice",
      recipient: "casey375@example.test",
      status: "SENT",
    },
  });
  const recoveryAction = await db.recoveryAction.create({
    data: { kind: "ADMISSION", before: {} },
  });
  const recoveryEvent = await db.recoveryEvent.create({
    data: {
      actionId: recoveryAction.id,
      transactionId: "tx-delete-account-delivery",
      kind: "DOMAIN_WRITE",
    },
  });
  await db.recoveryDeliveryEffect.create({
    data: {
      id: "eff-delete-account-delivery",
      actionId: recoveryAction.id,
      eventId: recoveryEvent.id,
      deliveryId: recoveryDelivery.id,
    },
  });

  const schoolInitial = await db.emailDelivery.create({
    data: {
      userId: null,
      category: "school_hours",
      event: "school_hours_report",
      recipient: "casey375@example.test",
      schoolHoursReportId: schoolReport.id,
      schoolHoursSendKey: "initial",
      status: "SENT",
    },
  });
  const schoolReminder = await db.emailDelivery.create({
    data: {
      userId: null,
      category: "school_hours",
      event: "school_hours_reminder",
      recipient: "casey375@example.test",
      schoolHoursReportId: schoolReport.id,
      schoolHoursSendKey: "reminder:1",
      schoolHoursReminderSourceId: schoolInitial.id,
      schoolHoursScheduledFor: new Date(),
      schoolHoursReminderLinkVersion: 1,
      schoolHoursReminderIntentHash: "reminder-intent-hash",
      status: "SENT",
    },
  });
  const requestNotice = await db.emailDelivery.create({
    data: {
      userId: null,
      category: "request_service",
      event: "request_invalidated",
      recipient: "casey375@example.test",
      requestKind: "application",
      requestId: "req-delete-account",
      requestVersion: 1,
      requestInvalid: true,
      requestReason: "Incomplete details",
      requestTimeZone: "Asia/Shanghai",
      status: "SENT",
    },
  });
  const invalidityAppeal = await db.requestInvalidityAppeal.create({
    data: {
      noticeId: requestNotice.id,
      body: "Clarification evidence",
    },
  });

  const preview = await previewDeleteAccount(db, headId, targetId);
  expect(preview.blockers).toEqual([]);
  expect(preview.retained.deliveries).toBe(3);
  expect("deliveries" in preview.removed).toBe(false);

  await caller().admin.deleteUser(await input());

  expect(await db.user.findUnique({ where: { id: targetId } })).toBeNull();
  for (const id of [ordinaryDelivery.id, monthlyDelivery.id, recoveryDelivery.id]) {
    const retained = await db.emailDelivery.findUnique({ where: { id } });
    expect(retained).not.toBeNull();
    expect(retained?.userId).toBeNull();
  }
  expect(
    (await db.emailDelivery.findUnique({ where: { id: ordinaryDelivery.id } }))
      ?.status,
  ).toBe("SKIPPED");
  expect(
    (await db.emailDelivery.findUnique({ where: { id: monthlyDelivery.id } }))
      ?.monthlyHoursReportId,
  ).toBe(monthlyReport.id);
  expect(
    await db.recoveryDeliveryEffect.findUnique({
      where: { id: "eff-delete-account-delivery" },
    }),
  ).toMatchObject({ deliveryId: recoveryDelivery.id });
  expect(
    await db.emailDelivery.findUnique({ where: { id: schoolReminder.id } }),
  ).toMatchObject({ schoolHoursReminderSourceId: schoolInitial.id });
  expect(
    await db.requestInvalidityAppeal.findUnique({
      where: { id: invalidityAppeal.id },
    }),
  ).toMatchObject({ noticeId: requestNotice.id });

  const audit = await db.auditLog.findFirst({
    where: { operation: "admin.deleteUser", entityId: targetId },
  });
  expect(audit?.details).toMatchObject({
    effects: { retained: { deliveries: 3 } },
  });
});

it("retains EmailDelivery rows with userId=null on deleteCrewMember", async () => {
  await db.user.update({
    where: { id: targetId },
    data: { role: "CREW", crewStatus: "ACTIVE" },
  });
  const delivery = await db.emailDelivery.create({
    data: {
      userId: targetId,
      category: "info",
      event: "crew_update",
      recipient: "casey375@example.test",
      status: "SENT",
    },
  });
  await caller().admin.deleteCrewMember(await input());
  expect(await db.user.findUnique({ where: { id: targetId } })).toBeNull();
  expect(
    await db.emailDelivery.findUnique({ where: { id: delivery.id } }),
  ).toMatchObject({ id: delivery.id, userId: null });
});

it("enforces EmailDelivery_request_source_check cross-category isolation after relaxing userId nullability", async () => {
  await expect(
    db.emailDelivery.create({
      data: {
        userId: targetId,
        category: "request_service",
        event: "request_invalidated",
        recipient: "casey375@example.test",
        requestKind: "application",
        requestId: "req-invalid-user",
        requestVersion: 1,
        requestInvalid: true,
        requestReason: "Reason",
        requestTimeZone: "Asia/Shanghai",
      },
    }),
  ).rejects.toThrow();

  await expect(
    db.emailDelivery.create({
      data: {
        userId: null,
        category: "info",
        event: "cross_category_attempt",
        recipient: "casey375@example.test",
        requestKind: "application",
      },
    }),
  ).rejects.toThrow();

  const schoolSchedule = await db.schoolHoursSchedule.create({
    data: { id: "program" },
  });
  const schoolReport = await db.schoolHoursReport.create({
    data: {
      scheduleId: schoolSchedule.id,
      month: "2026-11",
      revision: 1,
      configVersion: 1,
      baselineVersion: 1,
      timeZone: "Asia/Shanghai",
      snapshot: {},
      sourceBaseline: {},
      intendedRecipients: ["casey375@example.test"],
      contentHash: "school-check-hash",
      generationKey: "school-check-gen",
      generationHash: "school-check-gen-hash",
      linkTokenHash: "school-check-token-hash",
    },
  });

  await expect(
    db.emailDelivery.create({
      data: {
        userId: targetId,
        category: "school_hours",
        event: "school_hours_report",
        recipient: "casey375@example.test",
        schoolHoursReportId: schoolReport.id,
      },
    }),
  ).rejects.toThrow();

  await expect(
    db.emailDelivery.create({
      data: {
        userId: null,
        category: "info",
        event: "cross_category_school_report",
        recipient: "casey375@example.test",
        schoolHoursReportId: schoolReport.id,
      },
    }),
  ).rejects.toThrow();
});

async function seedExcuseCohort(suffix: string) {
  const term = await db.term.create({
    data: {
      name: `Excuse Term ${suffix}`,
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  const tutor = await db.tutor.create({
    data: { englishName: `Excuse Tutor ${suffix}`, status: "ACTIVE" },
  });
  const tutee = await db.tutee.create({
    data: { englishName: `Excuse Tutee ${suffix}`, status: "ACTIVE" },
  });
  const plan = await db.sessionPlan.create({
    data: {
      generationKey: `delete-account-excuse-plan-${suffix}`,
      tutorId: tutor.id,
      termId: term.id,
      originalDate: "2026-10-20",
      timeZone: "Asia/Shanghai",
      sourceFingerprint: `fp-${suffix}`,
    },
  });
  const cohort = await db.sessionPlanCohort.create({
    data: {
      planId: plan.id,
      date: "2026-10-20",
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-10-20T07:00:00.000Z"),
      endsAt: new Date("2026-10-20T07:45:00.000Z"),
    },
  });
  return { cohort, tutee };
}

it("counts SessionTuteeExcuse submitter provenance, updates fingerprint, and blocks deletion (#1404)", async () => {
  const { cohort, tutee } = await seedExcuseCohort("submitter");
  const before = await previewDeleteAccount(db, headId, targetId);
  expect(before.blockers).toEqual([]);
  expect(before.retained.sessionExcuses).toBe(0);

  await db.sessionTuteeExcuse.create({
    data: {
      cohortId: cohort.id,
      tuteeId: tutee.id,
      submittedById: targetId,
      status: "EXCUSED",
      reason: "Family appointment",
    },
  });

  const after = await previewDeleteAccount(db, headId, targetId);
  expect(after.retained.sessionExcuses).toBe(1);
  expect(after.blockers).toEqual(["schedulingHistory"]);
  expect(after.fingerprint).not.toBe(before.fingerprint);

  await expect(
    caller().admin.deleteUser({
      userId: targetId,
      confirmPassword: password,
      fingerprint: before.fingerprint,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    caller().admin.deleteUser({
      userId: targetId,
      confirmPassword: password,
      fingerprint: after.fingerprint,
    }),
  ).rejects.toThrow(/Scheduling notices must be retained/);

  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
  expect(
    await db.sessionTuteeExcuse.count({ where: { submittedById: targetId } }),
  ).toBe(1);
});

it("counts SessionTuteeExcuse reviewer provenance, updates fingerprint, deduplicates combined provenance, and blocks deletion (#1404)", async () => {
  const { cohort, tutee } = await seedExcuseCohort("reviewer");
  const before = await previewDeleteAccount(db, headId, targetId);
  expect(before.blockers).toEqual([]);
  expect(before.retained.sessionExcuses).toBe(0);

  const excuse = await db.sessionTuteeExcuse.create({
    data: {
      cohortId: cohort.id,
      tuteeId: tutee.id,
      submittedById: headId,
      reviewedById: targetId,
      reviewedAt: new Date(),
      status: "APPROVED",
      isLate: true,
      reason: "Late clinic visit",
    },
  });

  const after = await previewDeleteAccount(db, headId, targetId);
  expect(after.retained.sessionExcuses).toBe(1);
  expect(after.blockers).toEqual(["schedulingHistory"]);
  expect(after.fingerprint).not.toBe(before.fingerprint);

  await expect(
    caller().admin.deleteUser({
      userId: targetId,
      confirmPassword: password,
      fingerprint: before.fingerprint,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    caller().admin.deleteUser({
      userId: targetId,
      confirmPassword: password,
      fingerprint: after.fingerprint,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  // A single row referencing the account as both submitter and reviewer counts once,
  // and combining with SessionNotice emits the schedulingHistory blocker once.
  await db.sessionTuteeExcuse.update({
    where: { id: excuse.id },
    data: { submittedById: targetId },
  });
  expect(
    (await previewDeleteAccount(db, headId, targetId)).retained.sessionExcuses,
  ).toBe(1);

  await db.sessionNotice.create({
    data: {
      dedupeKey: "delete-account-excuse-and-notice",
      recipientUserId: targetId,
      recipientEmail: "casey375@example.test",
      event: "accepted",
      context: {},
    },
  });
  const combined = await previewDeleteAccount(db, headId, targetId);
  expect(combined.retained.sessionNotices).toBe(1);
  expect(combined.retained.sessionExcuses).toBe(1);
  expect(combined.blockers).toEqual(["schedulingHistory"]);
  expect(combined.fingerprint).not.toBe(after.fingerprint);

  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
  expect(
    await db.sessionTuteeExcuse.count({ where: { reviewedById: targetId } }),
  ).toBe(1);
});

it("locks SessionTuteeExcuse in SHARE ROW EXCLUSIVE MODE and rejects concurrent excuse writes (#1404)", async () => {
  const { cohort, tutee } = await seedExcuseCohort("lock");
  const reviewed = await input();
  let release!: () => void;
  let enteredWrite!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enteredWrite = resolve;
  });

  let excuseWriterPid!: number;
  const excuseWriter = db.$transaction(
    async (tx) => {
      const [backend] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      excuseWriterPid = backend!.pid;
      await tx.sessionTuteeExcuse.create({
        data: {
          cohortId: cohort.id,
          tuteeId: tutee.id,
          submittedById: targetId,
          status: "EXCUSED",
          reason: "Concurrent excuse submission",
        },
      });
      enteredWrite();
      await gate;
    },
    { timeout: 12_000 },
  );

  await entered;
  const deleting = deleteAccount(db, headId, reviewed).then(
    () => null,
    (error: unknown) => error,
  );
  let observedWaitingOnExcuseTable = false;
  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const rows = await db.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
          FROM pg_locks l
          JOIN pg_class c ON c.oid = l.relation
          WHERE l.locktype = 'relation'
            AND c.relname = 'SessionTuteeExcuse'
            AND l.mode = 'ShareRowExclusiveLock'
            AND NOT l.granted
            AND ${excuseWriterPid}::int = ANY(pg_blocking_pids(l.pid))
        ) AS waiting
      `;
      if (rows[0]?.waiting) {
        observedWaitingOnExcuseTable = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    release();
  }

  await excuseWriter;
  expect(await deleting).toMatchObject({ code: "CONFLICT" });
  expect(observedWaitingOnExcuseTable).toBe(true);
  expect(await db.user.findUnique({ where: { id: targetId } })).not.toBeNull();
  expect(
    await db.sessionTuteeExcuse.count({ where: { submittedById: targetId } }),
  ).toBe(1);
}, 15_000);

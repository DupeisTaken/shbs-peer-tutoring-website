import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { EmailMessage } from "./email/sender";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
const mail375 = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
}));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mail375.send },
  isEmailDeliveryAvailable: () => true,
  isEmailConfigured: () => true,
}));
import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { previewCombine } from "./combine-accounts";
import { combinePersonRecords, previewPersonCombine } from "./person-combine";
import { reviewedLoginRetirement } from "~/test/person-combine-fixture";
import { hashPasswordForTest } from "~/test/password-fixture";
import { isSessionCurrent } from "./auth/session-version";
import { verifySigninPassword } from "./auth/credentials";
import { notificationOwnershipWhere, quarterBlockAccountWhere } from "./history-row-ownership";
import { findAccountPolicy } from "./policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { lockAccountProfile } from "./account-profile";
import { lockUsernameNamespace } from "./auth/username";
import { verifiedStaffInvitation } from "~/test/account-invitation-fixture";
import {
  inspectAccountInvitation,
  consumeInvitationLogin,
} from "./auth/account-invitations";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
const password = "Combine-head-password-190!";
let headId: string;
let survivorId: string;
let duplicateId: string;
function caller(id: string, role: Session["role"] = "HEAD") {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id },
      role,
      tutorId: null,
      expires: new Date(Date.now() + 60000).toISOString(),
    },
  });
}
async function reauthenticatedCaller(id: string) {
  // A new login reads the server-owned access epoch; existing sessions stay stale.
  const { role, tutorId, sessionVersion, historyAccessRevision } = await db.user.findUniqueOrThrow({ where: { id } });
  return createCaller({ db, headers: new Headers(), session: {
    user: { id }, role, tutorId, sessionVersion, historyAccessRevision, expires: "2099-01-01",
  } });
}
const pair = () => ({ survivorId, duplicateId });
async function combine() {
  return caller(headId).personCombine.combine(await reviewedLoginRetirement(db, pair(), password));
}
beforeEach(async () => {
  mail375.send.mockReset().mockResolvedValue(undefined);
  await resetTestDatabase(db);
  headId = (
    await db.user.create({
      data: {
        email: "head190@example.test",
        role: "HEAD",
        passwordHash: hashPasswordForTest(password),
        emailVerifiedAt: new Date(),
      },
    })
  ).id;
  survivorId = (
    await db.user.create({
      data: {
        email: "keep190@example.test",
        username: "keep190",
        role: "STUDENT",
        passwordHash: hashPasswordForTest(password),
        emailVerifiedAt: new Date(),
      },
    })
  ).id;
  duplicateId = (
    await db.user.create({
      data: {
        email: "retire190@example.test",
        username: "retire190",
        role: "STUDENT",
        passwordHash: hashPasswordForTest(password),
        emailVerifiedAt: new Date(),
      },
    })
  ).id;
});
afterAll(async () => {
  try {
    // Retired identity guards intentionally reject deletes; isolated fixture cleanup uses TRUNCATE.
    await db.$executeRawUnsafe('TRUNCATE "User" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

it("discovers zero-signup login accounts and distinguishes accountless participant records", async () => {
  const record = await db.tutor.create({
    data: { englishName: "Accountless archive", status: "ARCHIVED" },
  });
  const candidates = await caller(headId).personCombine.candidates({ search: "" });
  expect(
    candidates.filter((row) => row.ref.kind === "USER").map((row) => row.ref.id),
  ).toEqual(expect.arrayContaining([headId, survivorId, duplicateId]));
  expect(
    candidates.find((row) => row.ref.kind === "TUTOR" && row.ref.id === record.id),
  ).toMatchObject({ hasLogin: false });
  expect((await previewCombine(db, pair())).conflicts).toEqual([]);
  await combine();
  expect(
    await db.user.findUnique({ where: { id: duplicateId } }),
  ).toMatchObject({ mergedIntoId: survivorId });
});

it.each(["password", "email", "required-change"])(
  "accepts an unfinished duplicate but requires a ready survivor (%s)",
  async (field) => {
    const unfinished =
      field === "password"
        ? { passwordHash: null }
        : field === "email"
          ? { emailVerifiedAt: null }
          : { mustChangePassword: true };
    await db.user.update({ where: { id: duplicateId }, data: unfinished });
    expect((await previewCombine(db, pair())).conflicts).toEqual([]);
    expect(
      (
        await previewCombine(db, {
          survivorId: duplicateId,
          duplicateId: survivorId,
        })
      ).conflicts.join(" "),
    ).toMatch(/Complete password setup and email verification/);
    await combine();
    expect(
      await isSessionCurrent(db, { sub: duplicateId, sessionVersion: 0 }),
    ).toBe(false);
  },
);

it.each(["survivor", "duplicate"])(
  "requires existing-domain membership resolution for a signup-bearing %s without losing original ownership",
  async (direction) => {
    const ownerId = direction === "survivor" ? survivorId : duplicateId;
    const student = await db.tutee.create({
      data: { englishName: "Signup owner" },
    });
    await db.user.update({
      where: { id: ownerId },
      data: { studentId: student.id, tuteeMember: true },
    });
    await db.studentProfileOwnership.create({
      data: { tuteeId: student.id, userId: ownerId },
    });
    const survey = await db.studentSurvey.create({
      data: {
        email:
          direction === "survivor"
            ? "keep190@example.test"
            : "retire190@example.test",
        intakeTermId: "original-intake",
        payload: {},
        policyRevision: "original",
        policySnapshot: {},
        tokenHash: "confirmed375",
        tuteeId: student.id,
        confirmedAt: new Date(),
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    const reviewed = await reviewedLoginRetirement(db, pair(), password);
    const preview = await previewPersonCombine(db, reviewed);
    expect(preview.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: "CAPABILITY_DIFFERENCE", field: "tuteeMember", blocksRetirement: true }),
    ]));
    await expect(combine()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await db.user.findUnique({ where: { id: survivorId } }),
    ).toMatchObject({ studentId: direction === "survivor" ? student.id : null, tuteeMember: direction === "survivor" });
    expect(
      await db.studentProfileOwnership.findUnique({
        where: { tuteeId: student.id },
      }),
    ).toMatchObject({
      userId: ownerId,
      revision: 1,
    });
    expect(
      await db.studentSurvey.findUnique({ where: { id: survey.id } }),
    ).toEqual(survey);
  },
);

it("invalidates an already verified invitation proof and login exchange when the duplicate retires", async () => {
  const invitation = await verifiedStaffInvitation(
    db,
    headId,
    "retire190@example.test",
    () => mail375.send.mock.calls.at(-1)![0].presentation!.code!,
  );
  expect(await inspectAccountInvitation(db, invitation)).toBeTruthy();
  await combine();
  await expect(inspectAccountInvitation(db, invitation)).rejects.toThrow();
  expect(
    await consumeInvitationLogin(invitation.invitationId, invitation.proof),
  ).toBeNull();
  expect(
    await db.user.findUnique({
      where: { id: duplicateId },
      omit: { passwordHash: false },
    }),
  ).toMatchObject({ mergedIntoId: survivorId, passwordHash: null });
});

it("rejects zero-signup review after an in-flight signup creates ownership", async () => {
  const reviewed = await reviewedLoginRetirement(db, pair(), password);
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
      await lockAccountProfile(tx, duplicateId);
      locked();
      await gate;
      const student = await tx.tutee.create({
        data: { englishName: "Signup during review" },
      });
      await tx.user.update({
        where: { id: duplicateId },
        data: { studentId: student.id, tuteeMember: true },
      });
      await tx.studentProfileOwnership.create({
        data: { tuteeId: student.id, userId: duplicateId },
      });
    },
    { timeout: 12_000 },
  );
  await entered;
  const merging = combinePersonRecords(db, headId, reviewed).then(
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
  expect(await merging).toMatchObject({ code: "CONFLICT" });
  expect(observed).toBe(true);
  expect(
    await db.user.findUnique({ where: { id: duplicateId } }),
  ).toMatchObject({ mergedIntoId: null, tuteeMember: true });
}, 15_000);

it.each(["GRADUATED", "TRANSFERRED", null])(
  "preserves departure history and revocation across a rejected combine (%s)",
  async (reason) => {
    const reviewed = await reviewedLoginRetirement(db, pair(), password);
    await db.schoolDeparture.create({
      data: {
        userId: duplicateId,
        reason,
        source: "TEST",
        observerRevoked: true,
      },
    });
    expect((await previewCombine(db, pair())).conflicts.join(" ")).toContain(
      "school-departure history",
    );
    await expect(
      caller(headId).personCombine.combine(reviewed),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: duplicateId } }))
        .mergedIntoId,
    ).toBeNull();
    expect(
      (
        await db.schoolDeparture.findUniqueOrThrow({
          where: { userId: duplicateId },
        })
      ).observerRevoked,
    ).toBe(true);
  },
);

it("combines historical read and delivery ownership, preserves immutable evidence, and revokes the duplicate", async () => {
  const student = await db.tutee.create({
    data: { englishName: "Combined student", status: "INACTIVE" },
  });
  await db.user.update({
    where: { id: survivorId },
    data: { name: "Retained Person", alternativeNames: "保留姓名", tuteeMember: true },
  });
  await db.user.update({
    where: { id: duplicateId },
    data: { studentId: student.id, tuteeMember: true },
  });
  await db.studentProfileOwnership.create({
    data: { userId: duplicateId, tuteeId: student.id },
  });
  const quarterBlock = await db.studentQuarterBlock.create({
    data: {
      userId: duplicateId,
      email: "retire190@example.test",
      intakeTermId: "old-term",
      legacyTuteeId: student.id,
    },
  });
  const policy = await db.policyAcceptance.create({
    data: {
      userId: duplicateId,
      slug: "tutee-policy",
      revision: "original-revision",
      snapshot: { original: "policy text" },
      signature: "Original signature",
    },
  });
  const audit = await db.auditLog.create({
    data: { userId: duplicateId, entity: "User", action: "Original action" },
  });
  const message = await db.directMessage.create({
    data: {
      senderId: headId,
      recipientId: duplicateId,
      body: "Private preserved message",
      clientKey: "original-message",
    },
  });
  const outgoing = await db.directMessage.create({
    data: {
      senderId: duplicateId,
      recipientId: headId,
      body: "Original reply",
      clientKey: "original-reply",
    },
  });
  const notification = await db.notification.create({
    data: { userId: duplicateId, title: "Preserved notification" },
  });
  await db.passwordResetToken.create({
    data: {
      userId: duplicateId,
      tokenHash: "original-reset",
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  await db.emailVerificationCode.create({
    data: {
      userId: duplicateId,
      purpose: "LOGIN_2FA",
      codeHash: "original-code",
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  await db.accountEmail.create({
    data: {
      email: "old-alias@example.test",
      userId: duplicateId,
      verifiedAt: new Date(),
    },
  });
  const version = (
    await db.user.findUniqueOrThrow({ where: { id: duplicateId } })
  ).sessionVersion;
  expect((await previewCombine(db, pair())).conflicts).toEqual([]);
  await combine();
  expect(
    await db.user.findUniqueOrThrow({ where: { id: survivorId } }),
  ).toMatchObject({
    studentId: null,
    tuteeMember: true,
    username: "keep190",
    email: "keep190@example.test",
  });
  expect(
    await db.tutee.findUniqueOrThrow({ where: { id: student.id } }),
  ).toMatchObject({
    englishName: "Combined student",
    alternativeNames: null,
  });
  expect(
    await db.user.findUniqueOrThrow({
      where: { id: duplicateId },
      omit: { passwordHash: false },
    }),
  ).toMatchObject({
    mergedIntoId: survivorId,
    passwordHash: null,
    studentId: null,
  });
  expect(
    await db.policyAcceptance.findUnique({ where: { id: policy.id } }),
  ).toEqual(policy);
  expect(
    await findAccountPolicy(
      db,
      survivorId,
      "tutee-policy",
      "original-revision",
    ),
  ).toEqual(policy);
  expect(
    await findAccountPolicy(db, survivorId, "tutee-policy", "new-revision"),
  ).toBeNull();
  expect(await db.auditLog.findUnique({ where: { id: audit.id } })).toEqual(
    audit,
  );
  expect(
    await db.directMessage.findUnique({ where: { id: message.id } }),
  ).toEqual(message);
  expect(
    await db.directMessage.findUnique({ where: { id: outgoing.id } }),
  ).toEqual(outgoing);
  expect(
    await db.notification.findUnique({ where: { id: notification.id } }),
  ).toEqual(notification);
  expect(await db.studentQuarterBlock.findUnique({ where: { id: quarterBlock.id } })).toEqual(quarterBlock);
  // Original recipients remain evidence; reviewed history access carries both
  // private notices and restrictions to the retained login without rewriting it.
  expect(await db.notification.count({ where: { id: notification.id, AND: [await notificationOwnershipWhere(db, survivorId)] } })).toBe(1);
  expect(await db.studentQuarterBlock.count({ where: { id: quarterBlock.id, AND: [await quarterBlockAccountWhere(db, survivorId)] } })).toBe(1);
  expect(
    await db.passwordResetToken.count({ where: { userId: duplicateId } }),
  ).toBe(0);
  expect(
    await db.emailVerificationCode.count({ where: { userId: duplicateId } }),
  ).toBe(0);
  expect(
    await isSessionCurrent(db, { sub: duplicateId, sessionVersion: version }),
  ).toBe(false);
  expect(
    await verifySigninPassword(
      "old-alias@example.test",
      password,
      "combine-test",
    ),
  ).toEqual({ ok: false, reason: "invalid" });
  await expect(caller(survivorId, "STUDENT").messaging.inbox()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const survivorCaller = await reauthenticatedCaller(survivorId);
  const inbox = await survivorCaller.messaging.inbox();
  expect(inbox.map((row) => row.id)).toEqual(
    expect.arrayContaining([message.id, outgoing.id]),
  );
  await survivorCaller.messaging.markRead({ id: message.id });
  expect(
    (await db.directMessage.findUniqueOrThrow({ where: { id: message.id } }))
      .readAt,
  ).not.toBeNull();
  expect(
    (await caller(headId).messaging.inbox()).find(
      (row) => row.id === outgoing.id,
    ),
  ).toMatchObject({
    // Attribution stays with the original actor; replies use the reviewed reader.
    senderId: duplicateId,
    recipientId: headId,
    replyRecipientId: survivorId,
    replyRecipient: { id: survivorId },
    canReply: true,
  });
  await expect(
    caller(duplicateId, "STUDENT").messaging.inbox(),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(
    await db.auditLog.findFirst({
      where: { operation: "personCombine.combine" },
    }),
  ).toMatchObject({ userId: headId, entity: "Person" });
  expect(
    await db.accountEmail.findUnique({
      where: { email: "old-alias@example.test" },
    }),
  ).toMatchObject({ userId: duplicateId });
});

it.each([
  "COORDINATOR",
  "TUTOR",
  "STUDENT",
  "VIEWER",
  "CREW",
] as const)(
  "denies %s both preview and mutation even with a stale Head session claim",
  async (role) => {
    const reviewed = await reviewedLoginRetirement(db, pair(), password);
    await db.user.update({ where: { id: survivorId }, data: { role } });
    await expect(
      caller(survivorId).personCombine.preview({
        sources: reviewed.sources,
        retainedUserId: reviewed.retainedUserId,
        retireDuplicateLogins: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller(survivorId).personCombine.combine(reviewed),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);
it("rechecks current management authority and password inside the transaction", async () => {
  const reviewed = await reviewedLoginRetirement(db, pair(), "wrong");
  await expect(
    combinePersonRecords(db, headId, reviewed),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const validReviewed = await reviewedLoginRetirement(db, pair(), password);
  await db.user.update({ where: { id: headId }, data: { role: "COORDINATOR" } });
  await expect(
    combinePersonRecords(db, headId, validReviewed),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("rejects legacy previewCombine fingerprints in personCombine with no identity writes", async () => {
  const oldReview = await previewCombine(db, pair());
  const reviewed = await reviewedLoginRetirement(db, pair(), password);
  const before = await db.user.findMany({ orderBy: { id: "asc" } });
  await expect(
    caller(headId).personCombine.combine({
      ...reviewed,
      fingerprint: oldReview.fingerprint,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.user.findMany({ orderBy: { id: "asc" } })).toEqual(before);
  expect(await db.personCombineReceipt.count()).toBe(0);
  await combine();
  expect((await db.user.findUniqueOrThrow({ where: { id: duplicateId } })).mergedIntoId).toBe(survivorId);
});
it("blocks retiring Head, conflicting ranks and current profile links", async () => {
  expect(
    (
      await previewCombine(db, { survivorId, duplicateId: headId })
    ).conflicts.join(" "),
  ).toMatch(/Transfer leadership/);
  const a = await db.tutor.create({ data: { englishName: "Tutor A" } });
  const b = await db.tutor.create({ data: { englishName: "Tutor B" } });
  await db.user.update({ where: { id: survivorId }, data: { tutorId: a.id } });
  await db.user.update({
    where: { id: duplicateId },
    data: { tutorId: b.id, role: "ADMIN" },
  });
  const preview = await previewCombine(db, pair());
  expect(preview.conflicts.join(" ")).toMatch(/different tutor profiles/);
  expect(preview.conflicts.join(" ")).toMatch(/ranks differ/);
  await expect(combine()).rejects.toMatchObject({ code: "CONFLICT" });
});
it("blocks academic, crew, messaging and identifier conflicts without writes", async () => {
  await db.academicProfile.create({
    data: { userId: survivorId, status: "REPORTED", gradeLevel: 10 },
  });
  await db.academicProfile.create({
    data: { userId: duplicateId, status: "REPORTED", gradeLevel: 11 },
  });
  await db.messageRestriction.create({ data: { userId: duplicateId } });
  await db.user.update({
    where: { id: survivorId },
    data: { crewStatus: "ACTIVE" },
  });
  const tutor = await db.tutor.create({
    data: { englishName: "Linked", username: "unreconciledhandle" },
  });
  await db.tutor.create({
    data: { englishName: "Conflicting", email: "keep190@example.test" },
  });
  await db.user.update({
    where: { id: duplicateId },
    data: { crewStatus: "INACTIVE", tutorId: tutor.id },
  });
  const conflicts = (await previewCombine(db, pair())).conflicts.join(" ");
  expect(conflicts).toMatch(/Academic/);
  expect(conflicts).toMatch(/Crew/);
  expect(conflicts).toMatch(/Messaging/);
  expect(conflicts).toMatch(/email conflicts/);
  expect(conflicts).toMatch(/handle differs/);
});

it("blocks unconfirmed intake that would lose its email-bound confirmation route", async () => {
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
      email: "retire190@example.test",
      intakeTermId: "intake",
      payload: {},
      policyRevision: "original",
      policySnapshot: {},
      tokenHash: "open-intake",
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  expect((await previewCombine(db, pair())).conflicts.join(" ")).toMatch(
    /unconfirmed student intake/,
  );
  await expect(combine()).rejects.toMatchObject({ code: "CONFLICT" });
});

it("does not block previewCombine or combine on ended-term or overdue unconfirmed StudentSurvey rows (#1010)", async () => {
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
        email: "retire190@example.test",
        intakeTermId: "ended-term",
        payload: {},
        policyRevision: "original",
        policySnapshot: {},
        tokenHash: "ended-combine-intake",
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        email: "retire190@example.test",
        intakeTermId: "active-term",
        payload: {},
        policyRevision: "original",
        policySnapshot: {},
        tokenHash: "overdue-combine-intake",
        expiresAt: new Date(Date.now() + 60_000),
        verificationDueAt: new Date(Date.now() - 60_000),
      },
    ],
  });
  expect((await previewCombine(db, pair())).conflicts).toEqual([]);
  await combine();
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: duplicateId } }))
      .mergedIntoId,
  ).toBe(survivorId);
});
it("rejects stale preview, self merge and credential revival while preserving retired families", async () => {
  await expect(
    previewCombine(db, { survivorId, duplicateId: survivorId }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const reviewed = await reviewedLoginRetirement(db, pair(), password);
  await db.user.update({
    where: { id: duplicateId },
    data: { canTranslate: true },
  });
  await expect(
    caller(headId).personCombine.combine(reviewed),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(combine()).rejects.toMatchObject({ code: "CONFLICT" });
  await db.user.update({ where: { id: duplicateId }, data: { canTranslate: false } });
  await combine();
  expect(
    (
      await previewCombine(db, { survivorId, duplicateId: headId })
    ).conflicts.join(" "),
  ).toMatch(/already holds combined history/);
  await expect(
    db.user.update({
      where: { id: duplicateId },
      data: { passwordHash: hashPasswordForTest(password) },
    }),
  ).rejects.toThrow();
  await expect(
    db.user.delete({ where: { id: duplicateId } }),
  ).rejects.toThrow();
  await expect(
    db.passwordResetToken.create({
      data: {
        userId: duplicateId,
        tokenHash: "late-reset",
        expiresAt: new Date(Date.now() + 60000),
      },
    }),
  ).rejects.toThrow();
  await expect(
    db.emailVerificationCode.create({
      data: {
        userId: duplicateId,
        purpose: "PASSWORD_CHANGE",
        codeHash: "late-step-up",
        expiresAt: new Date(Date.now() + 60000),
      },
    }),
  ).rejects.toThrow();
});
it("rolls back links, retirement and ownership when the final audit write fails", async () => {
  const original = await db.user.findUniqueOrThrow({
    where: { id: duplicateId },
  });
  await db.$executeRawUnsafe(
    `CREATE FUNCTION fail_combine_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.operation = 'personCombine.combine' THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END $$`,
  );
  await db.$executeRawUnsafe(
    `CREATE TRIGGER fail_combine_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION fail_combine_audit()`,
  );
  try {
    await expect(combine()).rejects.toThrow();
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER fail_combine_audit ON "AuditLog"');
    await db.$executeRawUnsafe("DROP FUNCTION fail_combine_audit()");
  }
  expect(await db.user.findUnique({ where: { id: duplicateId } })).toEqual(
    original,
  );
  expect(
    await db.auditLog.count({ where: { operation: "personCombine.combine" } }),
  ).toBe(0);
});

it("serializes two identical reviewed intents into one write and the same durable receipt", async () => {
  const input = await reviewedLoginRetirement(db, pair(), password);
  const results = await Promise.all([
    combinePersonRecords(db, headId, input),
    combinePersonRecords(db, headId, input),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(
    await db.auditLog.count({ where: { operation: "personCombine.combine" } }),
  ).toBe(1);
});

it("waits for an in-flight profile writer without lock inversion and rejects its stale preview", async () => {
  const reviewed = await reviewedLoginRetirement(db, pair(), password);
  let releaseWriter!: () => void;
  let signalLocked!: () => void;
  const release = new Promise<void>((resolve) => {
    releaseWriter = resolve;
  });
  const locked = new Promise<void>((resolve) => {
    signalLocked = resolve;
  });
  let writerPid!: number;
  const writer = db.$transaction(
    async (tx) => {
      const [backend] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      writerPid = backend!.pid;
      await lockAccountProfile(tx, duplicateId);
      signalLocked();
      await release;
      await tx.user.update({
        where: { id: duplicateId },
        data: { name: "Changed during review" },
      });
    },
    { timeout: 12_000 },
  );
  await locked;
  const merging = combinePersonRecords(db, headId, reviewed);
  // Observe the real database wait, rather than assume scheduling from a fixed sleep.
  let observed = false;
  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const rows = await db.$queryRaw<
        { waiting: boolean }[]
      >`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND ${writerPid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
      if (rows[0]?.waiting) {
        observed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    releaseWriter();
  }
  await writer;
  await expect(merging).rejects.toMatchObject({ code: "CONFLICT" });
  expect(observed).toBe(true);
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: duplicateId } }))
      .mergedIntoId,
  ).toBeNull();
}, 15_000);

it("retains academic evidence and exposes only the verified merge family's private history", async () => {
  await db.academicProfile.create({
    data: { userId: duplicateId, status: "REPORTED", gradeLevel: 10 },
  });
  // Existing academic correction must establish agreement; combine never copies it.
  await db.academicProfile.create({
    data: { userId: survivorId, status: "REPORTED", gradeLevel: 10 },
  });
  const evidence = await db.academicConfirmation.create({
    data: {
      userId: duplicateId,
      status: "REPORTED",
      gradeLevel: 10,
      source: "SELF_SERVICE",
      actorId: duplicateId,
    },
  });
  const outsider = await db.user.create({
    data: {
      email: "outsider190@example.test",
      role: "STUDENT",
      emailVerifiedAt: new Date(),
    },
  });
  const privateMessage = await db.directMessage.create({
    data: {
      senderId: headId,
      recipientId: duplicateId,
      body: "Private merge history",
      clientKey: "private",
    },
  });
  await combine();
  expect(
    await db.academicConfirmation.findUnique({ where: { id: evidence.id } }),
  ).toEqual(evidence);
  await expect(caller(survivorId, "STUDENT").account.academicHistory()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(await (await reauthenticatedCaller(survivorId)).account.academicHistory()).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: evidence.id })]),
  );
  expect(await caller(outsider.id, "STUDENT").messaging.inbox()).toEqual([]);
  await caller(outsider.id, "STUDENT").messaging.markRead({
    id: privateMessage.id,
  });
  expect(
    (
      await db.directMessage.findUniqueOrThrow({
        where: { id: privateMessage.id },
      })
    ).readAt,
  ).toBeNull();
});

it("blocks combining two committed school-hours beneficiaries with distinct schoolAccountKeys (#1443)", async () => {
  await db.schoolHoursSchedule.upsert({
    where: { id: "program" },
    create: {
      id: "program",
      enabled: true,
      openingBaseline: { people: [], sources: [] },
      openingReviewedAt: new Date(),
    },
    update: {
      enabled: true,
      openingBaseline: { people: [], sources: [] },
      openingReviewedAt: new Date(),
    },
  });
  const head = await db.schoolHoursReport.create({
    data: {
      scheduleId: "program",
      month: "2025-09",
      revision: 1,
      configVersion: 1,
      baselineVersion: 1,
      timeZone: "Asia/Shanghai",
      snapshot: {
        schemaVersion: 1,
        month: "2025-09",
        revision: 1,
        generatedAt: "2025-09-30T04:00:00.000Z",
        timeZone: "Asia/Shanghai",
        predecessorId: null,
        supersedesId: null,
        includeStatistics: false,
        rows: [],
        totals: {
          people: 0,
          tutoringChange: 0,
          crewChange: 0,
          hoursToAdd: 0,
          monthAmount: 0,
        },
      },
      sourceBaseline: {
        people: [
          {
            beneficiaryId: `user:${survivorId}`,
            schoolAccountKey: "S001",
            components: { earned: 0, extras: 0, deductions: 0, crew: 2 },
            carryHours: "0",
            provenanceUserIds: [survivorId],
            provenanceTutorIds: [],
          },
          {
            beneficiaryId: `user:${duplicateId}`,
            schoolAccountKey: "S002",
            components: { earned: 0, extras: 0, deductions: 0, crew: 3 },
            carryHours: "0",
            provenanceUserIds: [duplicateId],
            provenanceTutorIds: [],
          },
        ],
        sources: [],
        consumedOpeningIds: [],
      },
      intendedRecipients: ["school@example.test"],
      contentHash: "a".repeat(64),
      generationKey: `combine-1443-${survivorId}`,
      generationHash: "b".repeat(64),
      linkTokenHash: "c".repeat(64),
    },
  });
  await db.schoolHoursSchedule.update({
    where: { id: "program" },
    data: { headReportId: head.id },
  });

  const preview = await previewCombine(db, pair());
  expect(preview.conflicts).toContain(
    "Both accounts have different school service-hours identifiers. Resolve their school-hours account mapping before combining.",
  );
  const reviewed = await reviewedLoginRetirement(db, pair(), password);
  const groupPreview = await previewPersonCombine(db, reviewed);
  expect(groupPreview.canRetireLogins).toBe(false);
  await expect(
    caller(headId).personCombine.combine(reviewed),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: duplicateId } }))
      .mergedIntoId,
  ).toBeNull();
});

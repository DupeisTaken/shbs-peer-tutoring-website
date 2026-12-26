import { Client } from "pg";
import { assertIsolatedShippingTestDatabase } from "~/test/database-guard";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
const delivery = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: delivery.send },
  isEmailConfigured: () => true,
  isEmailDeliveryAvailable: () => true,
}));
import { db } from "~/server/db";
import { utcDatabaseUrl } from "~/server/database-url";
import { createCaller } from "~/server/api/root";
import { updateAccountProfile } from "~/server/account-profile";
import { historicalAcademicSnapshot } from "~/server/historical-academics";
import { legacyAcademicRecordId } from "~/lib/historical-academics";
import { resetTestDatabase } from "~/test/db-reset";

const caller = (id = "profile-admin", role: Session["role"] = "ADMIN") =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: "Session name", email: `${id}@example.test` },
      role,
      tutorId: null,
      expires: "2099-01-01T00:00:00Z",
    },
  });
const input = {
  userId: "profile-person",
  name: "Alice Chen",
  alternativeNames: "陈爱丽",
  expectedProfileVersion: 0,
};

beforeEach(async () => {
  assertIsolatedShippingTestDatabase(process.env.DATABASE_URL, ["/shbs_account_profiles_test"]);
  await resetTestDatabase(db);
  delivery.send.mockReset();
  await db.tutor.create({
    data: {
      id: "profile-tutor",
      englishName: "Original Person",
      firstName: "Original",
      lastName: "Person",
      email: "person@example.test",
      username: "profileperson",
    },
  });
  await db.tutee.createMany({
    data: [
      {
        id: "profile-tutee",
        englishName: "Original Person",
        email: "person@example.test",
        signatureName: "Original signature",
      },
      {
        id: "profile-unlinked",
        englishName: "Original Person",
        email: "person@example.test",
      },
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: "profile-admin",
        role: "ADMIN",
        name: "Admin",
        email: "admin@example.test",
        emailVerifiedAt: new Date(),
      },
      {
        id: "profile-coordinator",
        role: "COORDINATOR",
        name: "Coordinator",
        email: "coordinator@example.test",
        emailVerifiedAt: new Date(),
      },
      {
        id: "profile-viewer",
        role: "VIEWER",
        name: "Viewer",
        email: "viewer@example.test",
        emailVerifiedAt: new Date(),
      },
      {
        id: "profile-person",
        role: "TUTOR",
        name: "Original Person",
        email: "person@example.test",
        emailVerifiedAt: new Date(),
        username: "profileperson",
        tutorId: "profile-tutor",
        studentId: "profile-tutee",
      },
    ],
  });
});
afterAll(() => db.$disconnect());

it("uses the account profile for both explicit participation links without touching lookalikes or signatures", async () => {
  await caller("profile-person", "TUTOR").account.updateName({
    name: "Lin",
    firstName: "Lin",
    lastName: "",
    alternativeNames: "林",
    expectedProfileVersion: 0,
  });
  expect(
    await db.user.findUnique({ where: { id: "profile-person" } }),
  ).toMatchObject({
    name: "Lin",
    alternativeNames: "林",
    role: "TUTOR",
    tutorId: "profile-tutor",
    studentId: "profile-tutee",
    profileVersion: 1,
  });
  expect(
    await db.tutor.findUnique({ where: { id: "profile-tutor" } }),
  ).toMatchObject({
    englishName: "Lin",
    firstName: "Lin",
    lastName: null,
    alternativeNames: "林",
    username: "profileperson",
  });
  expect(
    await db.tutee.findUnique({ where: { id: "profile-tutee" } }),
  ).toMatchObject({
    englishName: "Lin",
    alternativeNames: "林",
    signatureName: "Original signature",
  });
  expect(
    await db.tutee.findUnique({ where: { id: "profile-unlinked" } }),
  ).toMatchObject({ englishName: "Original Person", alternativeNames: null });
});

it("returns no credential fields and rejects stale simultaneous account edits", async () => {
  // Competing direct Admin writes must still use the profile version guard.
  const results = await Promise.allSettled([
    caller().admin.updateAccountProfile(input),
    caller().admin.updateAccountProfile({ ...input, name: "Different Name" }),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(
    1,
  );
  const success = results.find((result) => result.status === "fulfilled");
  if (success?.status === "fulfilled")
    expect(success.value).toEqual({ profileVersion: 1 });
  const account = await db.user.findUniqueOrThrow({
    where: { id: "profile-person" },
  });
  expect(
    (await db.tutor.findUniqueOrThrow({ where: { id: "profile-tutor" } }))
      .englishName,
  ).toBe(account.name);
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: "profile-tutee" } }))
      .englishName,
  ).toBe(account.name);
});

it("queues Coordinator profile corrections and lets Admin review their complete identity evidence", async () => {
  await expect(
    caller("profile-coordinator", "COORDINATOR").admin.updateAccountProfile(
      input,
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: input.userId } })).name,
  ).toBe("Original Person");
  const proposal = await db.approvalRequest.findFirstOrThrow();
  expect(proposal.targets).toMatchObject({
    User: [
      {
        record: {
          name: "Original Person",
          alternativeNames: null,
          profileVersion: 0,
          tutorId: "profile-tutor",
          studentId: "profile-tutee",
        },
      },
    ],
  });
  expect(JSON.stringify(proposal.targets)).not.toContain("passwordHash");
  await caller().approval.decide({
    id: proposal.id,
    approve: true,
    note: "Profile correction verified",
  });
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: "profile-tutee" } }))
      .englishName,
  ).toBe(input.name);
  expect(
    await db.auditLog.count({
      where: { operation: "admin.updateAccountProfile" },
    }),
  ).toBeGreaterThan(0);
});

it("blocks stale approval after a self-service profile correction", async () => {
  await expect(
    caller("profile-coordinator", "COORDINATOR").admin.updateAccountProfile(input),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const proposal = await db.approvalRequest.findFirstOrThrow();
  await caller("profile-person", "TUTOR").account.updateName({
    name: "Corrected by owner",
  });
  const head = await headCaller();
  await expect(
    head.approval.decide({
      id: proposal.id,
      approve: true,
      note: "Old proposal",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("rejects viewer/tutor admin writes and refuses an outdated participation link", async () => {
  for (const [id, role] of [
    ["profile-viewer", "VIEWER"],
    ["profile-person", "TUTOR"],
  ] as const)
    await expect(
      caller(id, role).admin.updateAccountProfile(input),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    updateAccountProfile(db, "profile-person", {
      name: "Wrong target",
      expectedStudentId: "profile-unlinked",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: "profile-person" } })).name,
  ).toBe("Original Person");
});

it("roster corrections propagate names while preserving verified account email ownership", async () => {
  await headCaller();
  const row = await db.tutee.findUniqueOrThrow({
    where: { id: "profile-tutee" },
  });
  await caller().admin.updateTutee({
    id: row.id,
    expectedUpdatedAt: row.updatedAt,
    englishName: "Updated in roster",
    alternativeNames: "更名",
    status: row.status,
  });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: "profile-person" } })).name,
  ).toBe("Updated in roster");
  const tutor = await db.tutor.findUniqueOrThrow({
    where: { id: "profile-tutor" },
  });
  await caller().admin.updateTutor({
    id: tutor.id,
    expectedUpdatedAt: tutor.updatedAt,
    firstName: "Tutor",
    lastName: "Correction",
    alternativeNames: "改名",
    username: "profileperson",
    status: tutor.status,
  });
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: row.id } })).englishName,
  ).toBe("Tutor Correction");
  await expect(
    caller().admin.updateTutee({
      id: row.id,
      expectedUpdatedAt: row.updatedAt,
      englishName: "Stale",
      status: row.status,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const fresh = await db.tutee.findUniqueOrThrow({ where: { id: row.id } });
  await expect(
    caller().admin.updateTutee({
      id: row.id,
      expectedUpdatedAt: fresh.updatedAt,
      englishName: fresh.englishName,
      status: row.status,
      email: "other@example.test",
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("sends verification only after a staff action to the resolved account, rate limits resend and refuses verified accounts", async () => {
  await db.user.update({
    where: { id: "profile-person" },
    data: { emailVerifiedAt: null },
  });
  expect(delivery.send).not.toHaveBeenCalled();
  await expect(
    caller("profile-viewer", "VIEWER").admin.sendAccountVerification({
      userId: "profile-person",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(delivery.send).not.toHaveBeenCalled();
  // Verification resend is a direct Coordinator duty: it sends an existing
  // account's proof without changing profile ownership, membership or verification.
  await expect(caller(
    "profile-coordinator",
    "COORDINATOR",
  ).admin.sendAccountVerification({ userId: "profile-person" })).resolves.toEqual({ emailed: true });
  expect(await db.approvalRequest.count()).toBe(0);
  expect(await db.passwordResetToken.count({ where: { userId: "profile-person" } })).toBe(1);
  expect(await db.user.findUniqueOrThrow({ where: { id: "profile-person" } })).toMatchObject({
    emailVerifiedAt: null, role: "TUTOR", tutorId: "profile-tutor", studentId: "profile-tutee", profileVersion: 0,
  });
  expect(delivery.send).toHaveBeenCalledTimes(1);
  expect(delivery.send.mock.calls[0]?.[0]).toMatchObject({
    to: "person@example.test",
  });
  await expect(
    caller().admin.sendAccountVerification({ userId: "profile-person" }),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await db.user.update({
    where: { id: "profile-person" },
    data: { emailVerifiedAt: new Date() },
  });
  await expect(
    caller().admin.sendAccountVerification({ userId: "profile-person" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(delivery.send).toHaveBeenCalledTimes(1);
});

async function headCaller() {
  await db.user.update({ where: { id: "profile-admin" }, data: { role: "HEAD" } });
  return caller(); // Deliberately keep the old cookie role.
}
it("allows Admin to rename an account directly despite an outdated Head cookie", async () => {
  await caller("profile-admin", "HEAD").admin.updateAccountUsername({ userId: "profile-person", username: "admincorrection", expectedProfileVersion: 0 });
  expect(await db.user.findUniqueOrThrow({ where: { id: "profile-person" } })).toMatchObject({ username: "admincorrection", profileVersion: 1 });
  expect(await db.approvalRequest.count()).toBe(0);
});
it.each(["profile-admin", "profile-person", "profile-viewer", "profile-coordinator"])("Head renames %s with current permissions and preserves identity without leaking passwordHash", async (userId) => {
  const head = await headCaller();
  const before = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      role: true,
      email: true,
      passwordHash: true,
      tutorId: true,
      studentId: true,
    },
  });
  const updated = await head.admin.updateAccountUsername({ userId, username: "  NewHandle93  ", expectedProfileVersion: 0 });
  expect(updated).toEqual({ id: userId, username: "newhandle93", profileVersion: 1 });
  expect(updated).not.toHaveProperty("passwordHash");
  const persisted = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      role: true,
      email: true,
      passwordHash: true,
      tutorId: true,
      studentId: true,
      profileVersion: true,
    },
  });
  expect(persisted).toMatchObject({ id: userId, username: "newhandle93", role: before.role, email: before.email, passwordHash: before.passwordHash, tutorId: before.tutorId, studentId: before.studentId, profileVersion: 1 });
  if (before.tutorId) expect(await db.tutor.findUnique({ where: { id: before.tutorId } })).toMatchObject({ username: "newhandle93" });
  expect(await db.auditLog.findFirst({ where: { operation: "admin.updateAccountUsername" } })).toMatchObject({ userId: "profile-admin", entityId: userId, details: { oldUsername: before.username, newUsername: "newhandle93" } });
  const noop = await head.admin.updateAccountUsername({ userId, username: "newhandle93", expectedProfileVersion: 1 });
  expect(noop).toEqual({ id: userId, username: "newhandle93", profileVersion: 1 });
  expect(noop).not.toHaveProperty("passwordHash");
  expect(await db.auditLog.count({ where: { operation: "admin.updateAccountUsername", action: "Updated account username" } })).toBe(1);
  await expect(head.admin.updateAccountUsername({ userId, username: "stale", expectedProfileVersion: 0 })).rejects.toMatchObject({ code: "CONFLICT" });
});
it("blocks non-Head admins from editing Head's username and rejects retired, voided, or suspended targets", async () => {
  await db.user.update({ where: { id: "profile-person" }, data: { role: "HEAD" } });
  await expect(
    caller("profile-admin", "ADMIN").admin.updateAccountUsername({
      userId: "profile-person",
      username: "hijackedhead",
      expectedProfileVersion: 0,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({ where: { id: "profile-person" }, data: { role: "TUTOR", suspendedAt: new Date() } });
  const head = await headCaller();
  await expect(
    head.admin.updateAccountUsername({
      userId: "profile-person",
      username: "suspendedrename",
      expectedProfileVersion: 0,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await db.user.update({ where: { id: "profile-person" }, data: { suspendedAt: null, recoveryVoidedAt: new Date() } });
  await expect(
    head.admin.updateAccountUsername({
      userId: "profile-person",
      username: "voidedrename",
      expectedProfileVersion: 0,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await db.user.update({ where: { id: "profile-person" }, data: { recoveryVoidedAt: null, mergedIntoId: "profile-admin" } });
  await expect(
    head.admin.updateAccountUsername({
      userId: "profile-person",
      username: "retiredrename",
      expectedProfileVersion: 0,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});
it.each(["profile-coordinator", "profile-person", "profile-viewer"])("uses current authority for rename by %s despite a Head cookie", async (id) => {
  await expect(caller(id, "HEAD").admin.updateAccountUsername({ userId: "profile-person", username: "forbidden", expectedProfileVersion: 0 })).rejects.toMatchObject({ code: id === "profile-coordinator" ? "PRECONDITION_FAILED" : "FORBIDDEN" });
  expect((await db.user.findUniqueOrThrow({ where: { id: "profile-person" } })).username).toBe("profileperson");
  expect(await db.approvalRequest.count()).toBe(id === "profile-coordinator" ? 1 : 0);
});
it("rejects invalid and colliding usernames in both tables without partial changes", async () => {
  const head = await headCaller();
  for (const username of ["", "a@b", "a-b", "a b", "爱丽", "a".repeat(65)]) {
    await expect(head.admin.updateAccountUsername({ userId: "profile-person", username, expectedProfileVersion: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  await db.user.update({ where: { id: "profile-viewer" }, data: { username: "takenuser" } });
  await db.tutor.create({ data: { englishName: "Unlinked", username: "takentutor" } });
  for (const username of ["TakenUser", "TakenTutor"]) await expect(head.admin.updateAccountUsername({ userId: "profile-person", username, expectedProfileVersion: 0 })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.user.findUnique({ where: { id: "profile-person" } })).toMatchObject({ username: "profileperson", profileVersion: 0 });
});
it("renaming removes the old tutor sign-in alias and preserves email and credentials", async () => {
  const { hashPassword } = await import("~/server/auth/password");
  const { verifySigninPassword } = await import("~/server/auth/credentials");
  const head = await headCaller();
  await db.user.update({ where: { id: "profile-person" }, data: { passwordHash: hashPassword("Password123!") } });
  await head.admin.updateAccountUsername({ userId: "profile-person", username: "renamed93", expectedProfileVersion: 0 });
  expect(await verifySigninPassword("profileperson", "Password123!", "rename-test")).toMatchObject({ ok: false });
  for (const identifier of [" RENAMED93 ", "person@example.test"]) expect(await verifySigninPassword(identifier, "Password123!", "rename-test")).toMatchObject({ ok: true, user: { id: "profile-person" } });
});

it("ordinary tutor profile edits preserve handles and reject the legacy rename path", async () => {
  await headCaller();
  await expect(caller().admin.updateTutor({ id: "profile-tutor", firstName: "New", lastName: "Name", username: "bypass", status: "ACTIVE" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await caller().admin.updateTutor({ id: "profile-tutor", firstName: "New", lastName: "Name", status: "ACTIVE" });
  expect(await db.user.findUnique({ where: { id: "profile-person" } })).toMatchObject({ username: "profileperson" });
  expect(await db.tutor.findUnique({ where: { id: "profile-tutor" } })).toMatchObject({ username: "profileperson", englishName: "New Name" });
});

it("edits an unlinked archived tutor without creating a login, sending mail or reactivating", async () => {
  const head = await headCaller();
  const tutor = await db.tutor.create({ data: { id: "profile-past", englishName: "Past Tutor", username: "pasttutor", status: "ARCHIVED" } });
  const recordId = legacyAcademicRecordId("TUTOR", tutor.id);
  const { original } = await historicalAcademicSnapshot(db, recordId);
  // Historical academics use the reviewed correction workflow; ordinary identity
  // edits remain available even when the original grade is unknown.
  await expect(head.admin.updateTutor({ id: tutor.id, expectedUpdatedAt: tutor.updatedAt,
    firstName: "Not Saved", lastName: "Tutor", gradeLevel: 10, status: "ARCHIVED" })).rejects.toThrow("HISTORICAL_EDITOR_REQUIRED");
  expect(await db.tutor.findUnique({ where: { id: tutor.id } })).toEqual(tutor);
  const saved = await head.admin.updateTutor({ id: tutor.id, expectedUpdatedAt: tutor.updatedAt,
    firstName: "Corrected", lastName: "Tutor", username: "Corrected93", email: "corrected@example.test", status: "ARCHIVED" });
  expect(saved).toMatchObject({ englishName: "Corrected Tutor", username: "corrected93", email: "corrected@example.test", gradeLevel: null, status: "ARCHIVED" });
  expect((await historicalAcademicSnapshot(db, recordId)).original).toEqual(original);
  expect(await db.historicalAcademicRecord.count({ where: { id: recordId } })).toBe(0);
  expect(await db.user.findUnique({ where: { tutorId: tutor.id } })).toBeNull();
  expect(delivery.send).not.toHaveBeenCalled();
  expect((await head.admin.accounts()).rows.find((row) => row.tutorId === tutor.id)).toMatchObject({ account: "none", tutorHasEmail: true });
  await expect(head.admin.updateTutor({ id: tutor.id, expectedUpdatedAt: tutor.updatedAt, firstName: "Stale", lastName: "Tutor", status: "ARCHIVED" })).rejects.toMatchObject({ code: "CONFLICT" });
});

it("queues Coordinator identifier corrections, permits Admin direct changes and reports conflicts atomically", async () => {
  const head = await headCaller();
  const tutor = await db.tutor.create({ data: { id: "profile-past", englishName: "Past Tutor", username: "pasttutor", status: "ARCHIVED" } });
  const input = { id: tutor.id, firstName: "Past", lastName: "Tutor", status: "ARCHIVED" as const };
  // Queued identity evidence remains immutable while an eligible Admin reviews it.
  await expect(caller("profile-coordinator", "COORDINATOR").admin.updateTutor({ ...input, email: "past@example.test" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect((await db.tutor.findUniqueOrThrow({ where: { id: tutor.id } })).email).toBeNull();
  const request = await db.approvalRequest.findFirstOrThrow();
  await head.approval.decide({ id: request.id, approve: true, note: "Verified archived tutor contact correction" });
  await db.user.update({ where: { id: "profile-coordinator" }, data: { role: "ADMIN" } });
  await caller("profile-coordinator", "ADMIN").admin.updateTutor({ ...input, username: "changed" });
  expect((await db.tutor.findUniqueOrThrow({ where: { id: tutor.id } })).username).toBe("changed");
  for (const username of ["profileperson", "ProfilePerson"]) {
    await expect(head.admin.updateTutor({ ...input, firstName: "Not Saved", username })).rejects.toMatchObject({ code: "CONFLICT" });
  }
  await db.tutor.create({ data: { englishName: "Other", username: "otherpast", email: "other@example.test" } });
  await db.accountEmail.create({ data: { email: "secondary@example.test", userId: "profile-person", verifiedAt: new Date() } });
  await expect(head.admin.updateTutor({ ...input, username: "otherpast" })).rejects.toMatchObject({ code: "CONFLICT" });
  for (const email of ["person@example.test", "other@example.test", "Secondary@example.test"])
    await expect(head.admin.updateTutor({ ...input, email })).rejects.toMatchObject({ code: "CONFLICT" });
  for (const username of ["", "bad-name", "a".repeat(65)])
    await expect(head.admin.updateTutor({ ...input, username })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.tutor.findUnique({ where: { id: tutor.id } })).toMatchObject({ englishName: "Past Tutor", username: "changed", email: "past@example.test", status: "ARCHIVED" });
  expect(await db.user.findUnique({ where: { tutorId: tutor.id } })).toBeNull();
  expect(delivery.send).not.toHaveBeenCalled();
});
it("suspended Head cannot rename an account", async () => {
  const head = await headCaller();
  await db.user.update({ where: { id: "profile-admin" }, data: { suspendedAt: new Date() } });
  await expect(head.admin.updateAccountUsername({ userId: "profile-person", username: "denied", expectedProfileVersion: 0 })).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("rejects self-service account.updateName after a concurrent suspension behind identity locks while keeping management edits working", async () => {
  const holder = new Client({
    connectionString: utcDatabaseUrl(process.env.DATABASE_URL!),
    connectionTimeoutMillis: 3_000,
    query_timeout: 3_000,
  });
  let open = false;
  let updating: Promise<PromiseSettledResult<unknown>> | undefined;
  try {
    await holder.connect();
    await holder.query("BEGIN");
    open = true;
    await holder.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      ["identity:username-namespace"],
    );
    const holderPid = (
      await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0]!.pid;
    updating = caller("profile-person", "TUTOR")
      .account.updateName({
        name: "Suspended Rename",
        firstName: "Suspended",
        lastName: "Rename",
        expectedProfileVersion: 0,
      })
      .then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
    await vi.waitUntil(
      async () => {
        const rows = await holder.query<{ pid: number }>(
          `SELECT waiter.pid FROM pg_locks waiter
           JOIN pg_locks held ON waiter.locktype = held.locktype
             AND waiter.database IS NOT DISTINCT FROM held.database
             AND waiter.classid IS NOT DISTINCT FROM held.classid
             AND waiter.objid IS NOT DISTINCT FROM held.objid
             AND waiter.objsubid IS NOT DISTINCT FROM held.objsubid
           WHERE held.pid = $1::int AND held.locktype = 'advisory' AND held.granted
             AND NOT waiter.granted AND $1::int = ANY(pg_blocking_pids(waiter.pid))
           LIMIT 1`,
          [holderPid],
        );
        return rows.rows.length > 0;
      },
      { timeout: 5_000, interval: 20 },
    );
    await holder.query(
      'UPDATE "User" SET "suspendedAt" = CURRENT_TIMESTAMP WHERE id = $1',
      ["profile-person"],
    );
    await holder.query("COMMIT");
    open = false;
    expect(await updating).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN" },
    });
  } finally {
    if (open) await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end().catch(() => undefined);
    if (updating) await updating;
  }

  expect(
    await db.user.findUniqueOrThrow({ where: { id: "profile-person" } }),
  ).toMatchObject({ name: "Original Person", profileVersion: 0 });
  expect(
    await db.tutor.findUniqueOrThrow({ where: { id: "profile-tutor" } }),
  ).toMatchObject({ englishName: "Original Person" });
  expect(
    await db.tutee.findUniqueOrThrow({ where: { id: "profile-tutee" } }),
  ).toMatchObject({ englishName: "Original Person" });

  await expect(
    caller("profile-admin", "ADMIN").admin.updateAccountProfile({
      userId: "profile-person",
      name: "Admin Edit",
      alternativeNames: null,
      expectedProfileVersion: 0,
    }),
  ).resolves.toEqual({ profileVersion: 1 });
}, 35_000);

import assert from "node:assert/strict";

export const DEMO_PASSWORD = "Password123!";

export const E2E_ACCOUNTS = {
  tutorAlice: {
    identifier: "alice@example.edu",
    password: DEMO_PASSWORD,
    expectedRole: "TUTOR",
  },
  tuteeEmma: {
    identifier: "emma@example.test",
    password: DEMO_PASSWORD,
    expectedRole: "STUDENT",
  },
  coordinatorCarol: {
    identifier: "carol@example.edu",
    password: DEMO_PASSWORD,
    expectedRole: "COORDINATOR",
  },
  adminMorgan: {
    identifier: "manager@example.test",
    password: DEMO_PASSWORD,
    expectedRole: "ADMIN",
  },
  headAdmin: {
    identifier: "admin@example.edu",
    password: DEMO_PASSWORD,
    expectedRole: "HEAD",
  },
  crewBen: {
    identifier: "crew@example.edu",
    password: DEMO_PASSWORD,
    expectedRole: "CREW",
  },
  viewerParent: {
    identifier: "parent@example.edu",
    password: DEMO_PASSWORD,
    expectedRole: "VIEWER",
  },
  translatorStudent: {
    identifier: "translator@example.test",
    password: DEMO_PASSWORD,
    expectedRole: "STUDENT",
  },
  tutorBob: {
    identifier: "bob@example.edu",
    password: DEMO_PASSWORD,
    expectedRole: "TUTOR",
  },
  adminChair: {
    identifier: "chair@example.test",
    password: DEMO_PASSWORD,
    expectedRole: "ADMIN",
  },
};

/**
 * Prepare narrow, deterministic preconditions in the disposable E2E database:
 * 1. Verify expected demo accounts and roles (never substituting HEAD for ADMIN).
 * 2. Enable synthetic `ProgramSettings.emailNotificationsEnabled = true` and
 *    seed Alice's `messages` email opt-in so the two-tab preference race (#1485)
 *    exercises a real unlocked opted-in category.
 * 3. Ensure Alice's `Tutor.workloadPreferenceVersion >= 1` so dashboard dialogs
 *    aren't blocked by initial onboarding modals.
 */
export async function prepareE2eFixtures(db) {
  const emails = Object.values(E2E_ACCOUNTS).map((a) => a.identifier);
  const usersRes = await db.query(
    `SELECT id, email, role, "tutorId", "studentId" FROM "User" WHERE email = ANY($1::text[])`,
    [emails],
  );
  const byEmail = new Map(usersRes.rows.map((r) => [r.email, r]));

  for (const [key, acct] of Object.entries(E2E_ACCOUNTS)) {
    const row = byEmail.get(acct.identifier);
    assert.ok(
      row,
      `Seeded E2E account ${key} (${acct.identifier}) is missing.`,
    );
    assert.equal(
      row.role,
      acct.expectedRole,
      `Seeded E2E account ${key} expected role ${acct.expectedRole}, got ${row.role}.`,
    );
  }

  // Enable program-level email notifications in the synthetic disposable DB
  // (no real SMTP transport is configured, so outbound delivery cannot fire).
  await db.query(
    `UPDATE "ProgramSettings" SET "emailNotificationsEnabled" = true WHERE id = 'program'`,
  );

  const alice = byEmail.get(E2E_ACCOUNTS.tutorAlice.identifier);
  await db.query(`UPDATE "User" SET "emailLocale" = 'en' WHERE id = $1`, [
    alice.id,
  ]);
  await db.query(
    `INSERT INTO "NotificationPreference" ("userId", category, "badgeEnabled", "emailEnabled")
     VALUES ($1, 'messages', true, true)
     ON CONFLICT ("userId", category) DO UPDATE SET "emailEnabled" = true, "badgeEnabled" = true`,
    [alice.id],
  );

  const tutorIds = [...byEmail.values()].map((u) => u.tutorId).filter(Boolean);
  if (tutorIds.length > 0) {
    await db.query(
      `UPDATE "Tutor" SET "workloadPreferenceVersion" = GREATEST("workloadPreferenceVersion", 1) WHERE id = ANY($1::text[])`,
      [tutorIds],
    );
  }

  // Ensure E2E actor accounts satisfy required AcademicProfile fields so
  // operational scenarios are not intercepted by initial onboarding modals.
  const activeTermRes = await db.query(
    `SELECT id, "schoolYear", quarter FROM "Term" WHERE active = true LIMIT 1`,
  );
  const activeTermId = activeTermRes.rows[0]?.id ?? null;
  const schoolYear = activeTermRes.rows[0]?.schoolYear ?? "26-27";
  const activeQuarter = activeTermRes.rows[0]?.quarter ?? 1;
  for (const user of byEmail.values()) {
    await db.query(
      `INSERT INTO "AcademicProfile" ("userId", status, "gradeLevel", "schoolYear", "confirmedAt", "reconfirmRequired")
       VALUES ($1, 'REPORTED', 11, $2, NOW(), false)
       ON CONFLICT ("userId") DO UPDATE
       SET status = CASE WHEN "AcademicProfile".status = 'UNKNOWN' THEN 'REPORTED'::"AcademicStatus" ELSE "AcademicProfile".status END,
           "gradeLevel" = COALESCE("AcademicProfile"."gradeLevel", 11),
           "schoolYear" = COALESCE("AcademicProfile"."schoolYear", $2),
           "confirmedAt" = COALESCE("AcademicProfile"."confirmedAt", NOW()),
           "reconfirmRequired" = false`,
      [user.id, schoolYear],
    );
  }

  const bob = byEmail.get(E2E_ACCOUNTS.tutorBob.identifier);
  const emma = byEmail.get(E2E_ACCOUNTS.tuteeEmma.identifier);
  return {
    aliceId: alice.id,
    aliceTutorId: alice.tutorId,
    bobId: bob.id,
    bobTutorId: bob.tutorId,
    carolId: byEmail.get(E2E_ACCOUNTS.coordinatorCarol.identifier).id,
    morganId: byEmail.get(E2E_ACCOUNTS.adminMorgan.identifier).id,
    headId: byEmail.get(E2E_ACCOUNTS.headAdmin.identifier).id,
    emmaId: emma.id,
    emmaStudentId: emma.studentId,
    crewId: byEmail.get(E2E_ACCOUNTS.crewBen.identifier).id,
    viewerId: byEmail.get(E2E_ACCOUNTS.viewerParent.identifier).id,
    translatorId: byEmail.get(E2E_ACCOUNTS.translatorStudent.identifier).id,
    chairId: byEmail.get(E2E_ACCOUNTS.adminChair.identifier).id,
    activeTermId,
    activeSchoolYear: schoolYear,
    activeQuarter,
  };
}

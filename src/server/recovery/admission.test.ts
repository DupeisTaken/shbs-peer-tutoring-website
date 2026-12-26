import { afterAll, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "~/server/db";
import { assertIsolatedShippingTestDatabase } from "~/test/database-guard";
import {
  beginAdmissionRecoveryCapture,
  finishAdmissionRecoveryCapture,
} from "./capture";
import {
  applyAdmissionRecovery,
  applyAdmissionRecoveryFromOperator,
  inspectAdmissionRecovery,
} from "./admission";
import { reconcileApplication } from "~/server/tutors/application-status";
import {
  completeRegistration,
  hashCode,
  registrationCompletionProof,
} from "~/server/auth/registration";
import { stampStudentAssignment } from "~/server/student-request-state";
import { updateAccountProfile } from "~/server/account-profile";
import { ensureSessionPlanningWindow } from "~/server/session-planning";
import { readNextRecruitment } from "~/server/program/next-recruitment";
import { scheduleProgramRefresh } from "~/server/program/scheduled-refresh";
import { resetTestDatabase } from "~/test/db-reset";
import {
  RECOVERY_EVIDENCE,
  recoveryEventPrefix,
} from "~/lib/recovery-evidence";

beforeEach(async () => {
  assertIsolatedShippingTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  await db.term.create({
    data: {
      id: "term",
      name: "Recovery Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  await db.user.createMany({
    data: [
      { id: "admin", role: "ADMIN", email: "admin@example.test" },
      { id: "head", role: "HEAD", email: "head@example.test" },
      {
        id: "coordinator",
        role: "COORDINATOR",
        email: "coordinator@example.test",
      },
    ],
  });
});
afterAll(() => db.$disconnect());

it("keeps rebuildable scheduling metadata outside causal admission evidence without a prefix exemption", async () => {
  const source = await admission();
  const before = await inspectAdmissionRecovery(db, source);
  expect(before.coverage).toBe("COMPLETE");
  const changes = await db.recoveryChange.count({ where: { actionId: source.actionId } });
  const fence = await db.recoveryFence.findUnique({ where: { actionId: source.actionId } });
  await db.$executeRaw`
    INSERT INTO "SchedulingMaintenanceState" (id,"publicationVersion") VALUES ('program',1)
    ON CONFLICT (id) DO UPDATE SET "publicationVersion"=1`;
  await db.$executeRaw`
    INSERT INTO "SchedulingDirtyEvent" ("sourceTable") VALUES ('Pairing')`;
  const after = await inspectAdmissionRecovery(db, source);
  expect(after.coverage).toBe("COMPLETE");
  expect(after.fingerprint).toBe(before.fingerprint);
  expect(await db.recoveryChange.count({ where: { actionId: source.actionId } })).toBe(changes);
  expect(await db.recoveryFence.findUnique({ where: { actionId: source.actionId } })).toEqual(fence);

  // Only the two reviewed table names are exempt. A similarly named domain
  // table still blocks recovery until its explicit coverage is implemented.
  const rollback = new Error("Rollback synthetic coverage table");
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`CREATE TABLE "SchedulingDirtyEventUnreviewed" (id text PRIMARY KEY)`;
    const unknown = await inspectAdmissionRecovery(tx, source);
    expect(unknown.coverage).toBe("UNKNOWN");
    expect(unknown.blockers.join(" ")).toContain("SchedulingDirtyEventUnreviewed");
    throw rollback;
  }).catch((error: unknown) => {
    if (error !== rollback) throw error;
  });
});

it("journals and preserves independent notification preferences through admission recovery", async () => {
  const source = await admission({ existingStudent: true });
  const user = await db.user.findUniqueOrThrow({ where: { id: "prior-user" } });
  await db.notificationPreference.create({
    data: {
      userId: user.id,
      category: "tutoring",
      badgeEnabled: true,
      emailEnabled: false,
    },
  });
  await db.notificationPreference.update({
    where: { userId_category: { userId: user.id, category: "tutoring" } },
    data: { badgeEnabled: false, emailEnabled: true },
  });
  await db.notificationPreference.create({
    data: { userId: user.id, category: "messages" },
  });
  await db.notificationPreference.delete({
    where: { userId_category: { userId: user.id, category: "messages" } },
  });
  await db.user.update({
    where: { id: user.id },
    data: { emailReviewRequests: true, emailEventReminders: true, emailLocale: "zh" },
  });
  const journal = await db.recoveryChange.findMany({
    where: { actionId: source.actionId, entity: "NotificationPreference" },
  });
  expect(journal.map((row) => row.operation)).toEqual(
    expect.arrayContaining(["INSERT", "UPDATE", "DELETE"]),
  );
  expect(
    journal.some((row) =>
      JSON.stringify(row.recordKey).includes('"category":"tutoring"'),
    ),
  ).toBe(true);
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan.coverage).toBe("COMPLETE");
  await applyAdmissionRecoveryFromOperator(db, intent(plan), { id: "admin" });
  expect(
    await db.notificationPreference.findMany({ where: { userId: user.id } }),
  ).toEqual([
    {
      userId: user.id,
      category: "tutoring",
      badgeEnabled: false,
      emailEnabled: true,
    },
  ]);
  expect(
    await db.user.findUniqueOrThrow({ where: { id: user.id } }),
  ).toMatchObject({ emailReviewRequests: true, emailEventReminders: true, emailLocale: "zh" });
});

async function admission(
  options: {
    existingStudent?: boolean;
    planningDuringAdmission?: boolean;
    reportingDuringAdmission?: boolean;
    unrelatedAccountDuringAdmission?: boolean;
  } = {},
) {
  if (options.existingStudent) {
    await db.tutee.create({
      data: {
        id: "prior-student",
        englishName: "Prior Candidate",
        status: "ACTIVE",
      },
    });
    await db.user.create({
      data: {
        id: "prior-user",
        role: "STUDENT",
        email: "candidate@example.test",
        firstName: "Synthetic",
        lastName: "Candidate",
        name: "Synthetic Candidate",
        studentId: "prior-student",
        tuteeMember: true,
        emailVerifiedAt: new Date(),
        passwordHash: "unchanged-independent-credential",
      },
    });
  }
  const application = await db.tutorApplication.create({
    data: {
      name: "Synthetic Candidate",
      firstName: "Synthetic",
      lastName: "Candidate",
      email: "candidate@example.test",
      status: "INTERVIEW",
      interviewCompletedAt: new Date("2026-09-18T03:00:00Z"),
      interviewDurationMin: 45,
    },
  });
  const actionId = await db.$transaction(async (tx) => {
    const action = await beginAdmissionRecoveryCapture(tx, application.id);
    await tx.tutorApplication.update({
      where: { id: application.id },
      data: {
        status: "ACCEPTED",
        decidedAt: new Date(),
        decisionComment: "Approved",
      },
    });
    await reconcileApplication(tx, application.id);
    if (options.planningDuringAdmission) {
      const admitted = await tx.tutorApplication.findUniqueOrThrow({
        where: { id: application.id },
        select: { promotedTutorId: true },
      });
      if (!admitted.promotedTutorId)
        throw new Error("Synthetic admission did not establish a tutor");
      await tx.sessionPlan.create({
        data: {
          ...planData(admitted.promotedTutorId, "mixed-admission"),
          cohorts: { create: cohortData },
        },
      });
    }
    if (options.reportingDuringAdmission) {
      await tx.monthlyHoursSchedule.create({ data: { id: "program" } });
      await tx.monthlyHoursReport.create({ data: monthlyReportData("admin") });
    }
    if (options.unrelatedAccountDuringAdmission) {
      await tx.user.update({
        where: { id: "head" },
        data: { canTranslate: true },
      });
    }
    await finishAdmissionRecoveryCapture(tx, action);
    return action!;
  });
  const current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: application.id },
  });
  return {
    actionId,
    applicationId: application.id,
    tutorId: current.promotedTutorId!,
  };
}

async function register(applicationId: string) {
  const pending = await db.registrationCode.findFirstOrThrow({
    where: { applicationId, usedAt: null, expiresAt: { gt: new Date() } },
  });
  const verifiedAt = new Date();
  const row = await db.registrationCode.update({
    where: { id: pending.id },
    data: {
      pendingEmail: "candidate@example.test",
      emailCodeHash: hashCode("0123"),
      emailCodeExpiresAt: new Date(Date.now() + 600000),
      emailVerifiedAt: verifiedAt,
    },
  });
  const recipient = await db.user.findUnique({
    where: { email: "candidate@example.test" },
    select: { id: true },
  });
  const result = await completeRegistration(
    row,
    {
      firstName: "Synthetic",
      lastName: "Candidate",
      password: "SyntheticPassword123!",
      gradeLevel: null,
      completionProof: registrationCompletionProof(
        "invitation",
        row.id,
        row.emailCodeHash!,
        verifiedAt,
      ),
      // The production invitation wrapper resolves the mailbox-proved recipient
      // and supplies this internal account identity, including unfinished logins.
      authenticatedUserId: recipient?.id,
    },
    db,
  );
  expect(result.ok).toBe(true);
  return db.user.findUniqueOrThrow({
    where: { email: "candidate@example.test" },
    omit: { passwordHash: false },
  });
}

async function assignment(
  tutorId: string,
  suffix = "one",
  tuteeId?: string,
  scheduled = false,
) {
  const student = tuteeId ?? "student-" + suffix;
  if (!tuteeId)
    await db.tutee.create({
      data: {
        id: student,
        englishName: "Independent student " + suffix,
        status: "ACTIVE",
      },
    });
  const pairing = await db.$transaction((tx) =>
    tx.pairing.create({
      data: {
        tutorId,
        termId: "term",
        subject: "Synthetic Mathematics",
        roomMode: "NONE",
        dayOfWeek: 1,
        startMin: 600,
        endMin: scheduled ? 645 : 660,
        scheduleConfirmed: scheduled,
        tutees: { create: { tuteeId: student } },
      },
    }),
  );
  return { pairingId: pairing.id, tuteeId: student };
}
const intent = (
  plan: Awaited<ReturnType<typeof inspectAdmissionRecovery>>,
) => ({
  actionId: plan.actionId,
  expectedFingerprint: plan.fingerprint,
  clientKey: randomUUID(),
  reason: "Voiding mistaken initial admission",
});

const planningTables = [
  "SessionPlan",
  "SessionPlanAssignment",
  "SessionPlanCohort",
  "SessionPlanParticipant",
  "SessionTuteeExcuse",
  "SessionPlanningSuggestion",
  "SessionPlanningRequest",
  "SessionPlanningOffer",
  "SessionPlanningResponse",
  "SessionPlanningReceipt",
  "SessionNotice",
  "SessionCalendarToken",
];
const monthlyReportData = (generatedById: string, revision = 1) => ({
  scheduleId: "program",
  month: "2026-09",
  revision,
  configVersion: 0,
  timeZone: "Asia/Shanghai",
  generatedById,
  contentHash: "synthetic-content-hash",
  generationKey: randomUUID(),
  generationHash: "synthetic-generation-hash",
  snapshot: { privateName: "PRIVATE SNAPSHOT SENTINEL" },
  intendedRecipients: [{ email: "private-recipient@example.test" }],
  reason: "PRIVATE REASON SENTINEL",
});

it.each([
  "MonthlyHoursSchedule",
  "MonthlyHoursReport",
  "SchoolHoursSchedule",
  "SchoolHoursReport",
  "PersonPartitionReceipt",
  "RetiredHistoryOwnership",
  "HistoryRowOwnership",
  "PersonHistoryCorrectionReceipt",
  "ParticipantConsolidation",
  "PairingExecutionSuccessor",
  "SessionPlanExecution",
  "SessionParticipantExecution",
  "SessionResponseExecution",
  "QualificationTransferGrant",
  "PersonParticipationTransferReceipt",
  "StudentRequestExecutionAssignment",
])(
  "requires %s recovery coverage even while the table is empty",
  async (table) => {
    const source = await admission();
    const complete = await inspectAdmissionRecovery(db, source);
    expect(complete, complete.blockers.join(" ")).toMatchObject({
      coverage: "COMPLETE",
      websiteEligible: true,
    });
    // The table name comes only from the fixed test cases above.
    await db.$executeRawUnsafe(
      `ALTER TABLE "${table}" DISABLE TRIGGER recovery_change_journal`,
    );
    try {
      const plan = await inspectAdmissionRecovery(db, source);
      expect(plan).toMatchObject({
        coverage: "UNKNOWN",
        websiteEligible: false,
      });
      expect(plan.blockers.join(" ")).toContain(table);
    } finally {
      await db.$executeRawUnsafe(
        `ALTER TABLE "${table}" ENABLE TRIGGER recovery_change_journal`,
      );
    }
  },
);

it.each([
  ["HistoryRowOwnership", "recovery_capture_identity_authority"],
  ["StudentRequestExecutionAssignment", "recovery_capture_identity_authority"],
  ["PersonPartitionReceipt", "recovery_capture_person_partition"],
])(
  "rejects generic journal substitution for typed %s coverage",
  async (table, expectedFunction) => {
    const source = await admission();
    const [trigger] = await db.$queryRaw<
      Array<{ definition: string; functionName: string }>
    >`
    SELECT pg_get_triggerdef(t.oid) AS definition, p.proname AS "functionName"
    FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE t.tgrelid=format('%I',${table}::text)::regclass AND t.tgname='recovery_change_journal'`;
    expect(trigger?.functionName).toBe(expectedFunction);
    await db.$executeRawUnsafe(
      `DROP TRIGGER recovery_change_journal ON "${table}"`,
    );
    try {
      await db.$executeRawUnsafe(
        `CREATE TRIGGER recovery_change_journal AFTER INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH ROW EXECUTE FUNCTION recovery_capture_change()`,
      );
      const plan = await inspectAdmissionRecovery(db, source);
      expect(plan).toMatchObject({
        coverage: "UNKNOWN",
        websiteEligible: false,
      });
      expect(plan.blockers.join(" ")).toContain(table);
      for (const apply of [
        applyAdmissionRecovery,
        applyAdmissionRecoveryFromOperator,
      ])
        await expect(
          apply(db, intent(plan), { id: "admin" }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(await db.recoveryReceipt.count()).toBe(0);
    } finally {
      await db.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS recovery_change_journal ON "${table}"`,
      );
      await db.$executeRawUnsafe(trigger!.definition);
    }
    expect((await inspectAdmissionRecovery(db, source)).coverage).toBe(
      "COMPLETE",
    );
  },
);

it.each([
  "recovery_capture_identity_authority",
  "recovery_capture_person_partition",
])(
  "reports missing named %s coverage without throwing a regprocedure lookup error",
  async (functionName) => {
    const source = await admission();
    // Renaming preserves attached trigger OIDs, proving that coverage requires
    // the registered function identity rather than any still-working trigger.
    await db.$executeRawUnsafe(
      `ALTER FUNCTION ${functionName}() RENAME TO ${functionName}_unregistered_test`,
    );
    try {
      const plan = await inspectAdmissionRecovery(db, source);
      expect(plan).toMatchObject({
        coverage: "UNKNOWN",
        websiteEligible: false,
      });
      expect(plan.blockers.join(" ")).toContain(
        functionName === "recovery_capture_person_partition"
          ? "PersonPartitionReceipt"
          : "HistoryRowOwnership",
      );
    } finally {
      await db.$executeRawUnsafe(
        `ALTER FUNCTION ${functionName}_unregistered_test() RENAME TO ${functionName}`,
      );
    }
    expect((await inspectAdmissionRecovery(db, source)).coverage).toBe(
      "COMPLETE",
    );
  },
);

it("keeps unrelated monthly reports independent and records related reporting without private content", async () => {
  const source = await admission({ existingStudent: true });
  await db.monthlyHoursSchedule.create({ data: { id: "program" } });
  await db.monthlyHoursReport.create({ data: monthlyReportData("admin") });
  const unrelated = await inspectAdmissionRecovery(db, source);
  expect(unrelated, unrelated.blockers.join(" ")).toMatchObject({
    coverage: "COMPLETE",
    websiteEligible: true,
    dependentEventCount: 0,
  });
  const report = await db.monthlyHoursReport.create({
    data: monthlyReportData("prior-user", 2),
  });
  const change = await db.recoveryChange.findFirstOrThrow({
    where: {
      actionId: source.actionId,
      entity: "MonthlyHoursReport",
      operation: "INSERT",
    },
  });
  expect(change.recordKey).toMatchObject({
    id: report.id,
    scheduleId: "program",
    generatedById: "prior-user",
  });
  expect(JSON.stringify(change.after)).not.toMatch(
    /PRIVATE|private-recipient|synthetic.*hash/,
  );
  expect(change.after).not.toHaveProperty("snapshot");
  expect(change.after).not.toHaveProperty("intendedRecipients");
  expect(change.after).not.toHaveProperty("generationKey");
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({ coverage: "UNKNOWN", websiteEligible: false });
  expect(plan.blockers).toContain("Unsupported dependent event: UNSUPPORTED.");
  await expect(
    applyAdmissionRecoveryFromOperator(db, intent(plan), { id: "admin" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    await db.monthlyHoursReport.findUniqueOrThrow({ where: { id: report.id } }),
  ).toEqual(report);
});

it("does not hide reporting in an original admission transaction", async () => {
  const source = await admission({ reportingDuringAdmission: true });
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "UNKNOWN",
    websiteEligible: false,
    dependentEventCount: 0,
  });
  expect(plan.blockers).toContain("Unsupported dependent event: UNSUPPORTED.");
});

it("preserves school-report lineage IDs in the journal projection without report content or link capabilities", async () => {
  const ids = {
    id: "report",
    scheduleId: "program",
    predecessorId: "prior",
    supersedesId: "revised",
    supersededById: "replacement",
    generatedById: "operator",
  };
  const input = {
    ...ids,
    snapshot: { privateName: "PRIVATE SNAPSHOT" },
    sourceBaseline: { privateBalance: 12 },
    intendedRecipients: ["private@example.test"],
    reason: "PRIVATE REASON",
    linkTokenHash: "PRIVATE LINK HASH",
    contentHash: "PRIVATE CONTENT HASH",
    generationKey: "PRIVATE CAPABILITY",
    generationHash: "PRIVATE GENERATION HASH",
  };
  const [row] = await db.$queryRaw<{ projected: unknown }[]>`
    SELECT recovery_safe_row(${JSON.stringify(input)}::jsonb) AS projected
  `;
  expect(row?.projected).toEqual(ids);
});
const planData = (tutorId: string, suffix: string) => ({
  generationKey: `recovery-synthetic:${suffix}`,
  tutorId,
  termId: "term",
  originalDate: "2026-11-02",
  timeZone: "Asia/Shanghai",
  sourceFingerprint: "synthetic-roster",
});
const cohortData = {
  date: "2026-11-02",
  startMin: 600,
  endMin: 645,
  startsAt: new Date("2026-11-02T02:00:00Z"),
  endsAt: new Date("2026-11-02T02:45:00Z"),
};

it("covers every scheduling table without making empty or unrelated tables block admission recovery", async () => {
  const triggers = await db.$queryRaw<
    { tableName: string }[]
  >`SELECT c.relname AS "tableName" FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relname=ANY(${planningTables}::text[]) AND t.tgname='recovery_change_journal' AND t.tgenabled IN ('O','A') AND t.tgtype=29 AND t.tgfoid='recovery_capture_change()'::regprocedure`;
  expect(triggers.map((row) => row.tableName).sort()).toEqual(
    [...planningTables].sort(),
  );
  const source = await admission();
  await db.tutor.create({
    data: {
      id: "independent-planning-tutor",
      englishName: "Independent tutor",
      status: "ACTIVE",
    },
  });
  await db.sessionPlan.create({
    data: planData("independent-planning-tutor", "unrelated"),
  });
  expect(await inspectAdmissionRecovery(db, source)).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 0,
    websiteEligible: true,
  });
});

it("accepts exact continuation journal coverage and blocks only related consent without leaking receipt capabilities", async () => {
  const tables = [
    "StudentContinuationReceipt",
    "StudentContinuationAssignment",
    "StudentContinuationPairing",
    "SessionPlanContinuationMember",
  ];
  const triggers = await db.$queryRaw<{ tableName: string }[]>`
    SELECT c.relname AS "tableName" FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    WHERE c.relname=ANY(${tables}::text[]) AND t.tgname='recovery_change_journal'
      AND t.tgenabled IN ('O','A') AND t.tgtype=29
      AND t.tgfoid='recovery_capture_continuation_change()'::regprocedure`;
  expect(triggers.map((x) => x.tableName).sort()).toEqual([...tables].sort());
  const source = await admission({ existingStudent: true });
  const privateKey = randomUUID();
  await db.studentContinuationReceipt.create({
    data: {
      userId: "admin",
      clientKey: randomUUID(),
      surveyId: "independent-request",
      inputHash: "synthetic-private-input",
      result: { signature: "Synthetic private signature" },
    },
  });
  expect(await inspectAdmissionRecovery(db, source)).toMatchObject({
    coverage: "COMPLETE",
    websiteEligible: true,
  });
  await db.studentContinuationReceipt.create({
    data: {
      userId: "prior-user",
      clientKey: privateKey,
      surveyId: "related-request",
      inputHash: "synthetic-private-input",
      result: { signature: "Synthetic private signature" },
    },
  });
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan.websiteEligible).toBe(false);
  expect(plan.blockers).toContain("Unsupported dependent event: UNSUPPORTED.");
  const change = await db.recoveryChange.findFirstOrThrow({
    where: {
      actionId: source.actionId,
      entity: "StudentContinuationReceipt",
    },
  });
  const journal = JSON.stringify(change, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  expect(journal).not.toContain(privateKey);
  expect(journal).not.toContain("synthetic-private-input");
  expect(journal).not.toContain("Synthetic private signature");
  expect(change.after).toMatchObject({
    userId: "prior-user",
    surveyId: "related-request",
  });
});

it("reuses compatible planning journal triggers and refuses replica-only coverage without replacing it", async () => {
  await db.$executeRaw`SELECT recovery_install_planning_journal()`;
  await db.$executeRawUnsafe(
    'ALTER TABLE "SessionPlan" ENABLE REPLICA TRIGGER recovery_change_journal',
  );
  try {
    await expect(
      db.$executeRaw`SELECT recovery_install_planning_journal()`,
    ).rejects.toThrow("incompatible");
    const [trigger] = await db.$queryRaw<
      { enabled: string }[]
    >`SELECT tgenabled::text AS enabled FROM pg_trigger WHERE tgrelid='"SessionPlan"'::regclass AND tgname='recovery_change_journal'`;
    expect(trigger?.enabled).toBe("R");
  } finally {
    await db.$executeRawUnsafe(
      'ALTER TABLE "SessionPlan" ENABLE TRIGGER recovery_change_journal',
    );
  }
});

it("blocks scheduling descendants captured inside the original trusted admission transaction", async () => {
  const source = await admission({ planningDuringAdmission: true });
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "UNKNOWN",
    dependentEventCount: 0,
    websiteEligible: false,
  });
  expect(plan.blockers).toContain("Unsupported dependent event: UNSUPPORTED.");
  const events = await db.recoveryEvent.findMany({
    where: { actionId: source.actionId },
  });
  expect(events).toHaveLength(1);
  const event = events[0];
  if (!event) throw new Error("Synthetic admission event was not captured");
  expect(event.kind).toBe("ADMISSION");
  expect(
    await db.recoveryChange.count({
      where: {
        actionId: source.actionId,
        eventId: event.id,
        entity: "SessionPlan",
      },
    }),
  ).toBe(1);
  await expect(
    applyAdmissionRecoveryFromOperator(db, intent(plan), { id: "admin" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    await db.recoveryReceipt.count({ where: { actionId: source.actionId } }),
  ).toBe(0);
  expect(
    await db.sessionPlanCohort.count({
      where: { plan: { tutorId: source.tutorId }, status: "SCHEDULED" },
    }),
  ).toBe(1);
  expect(
    (
      await db.tutorApplication.findUniqueOrThrow({
        where: { id: source.applicationId },
      })
    ).status,
  ).toBe("ACCEPTED");
});

it("journals published plans and every negotiation descendant without private delivery or capability values", async () => {
  const source = await admission();
  const user = await register(source.applicationId);
  const link = await assignment(source.tutorId, "planned", undefined, true);
  const before = await inspectAdmissionRecovery(db, source);
  expect(before.coverage).toBe("COMPLETE");
  await ensureSessionPlanningWindow(db, new Date("2026-10-26T00:00:00Z"));
  const cohort = await db.sessionPlanCohort.findFirstOrThrow({
    where: { plan: { tutorId: source.tutorId } },
  });
  const request = await db.sessionPlanningRequest.create({
    data: {
      planId: cohort.planId,
      cohortId: cohort.id,
      kind: "RESCHEDULE",
      scope: "ONE",
      participantIds: [link.tuteeId],
    },
  });
  await db.sessionPlanningSuggestion.create({
    data: {
      planId: cohort.planId,
      cohortId: cohort.id,
      tuteeId: link.tuteeId,
      actorUserId: user.id,
      sourceVersion: cohort.version,
      date: "2026-11-03",
      startMin: 600,
    },
  });
  const offer = await db.sessionPlanningOffer.create({
    data: {
      requestId: request.id,
      sequence: 1,
      authorKey: `TUTOR:${user.id}`,
      ...cohortData,
      cutoffAt: cohort.startsAt,
    },
  });
  const response = await db.sessionPlanningResponse.create({
    data: {
      offerId: offer.id,
      actorKey: `TUTOR:${user.id}`,
      actorUserId: user.id,
    },
  });
  const privateEmail = "never-journal-mailbox@example.test",
    privateHash = "never-journal-calendar-token-hash",
    privateContext = "never-journal-delivery-context",
    privateExcuseReason = "never-journal-excuse-reason",
    privateExcuseReviewNote = "never-journal-excuse-review-note";
  await db.sessionTuteeExcuse.create({
    data: {
      cohortId: cohort.id,
      tuteeId: link.tuteeId,
      submittedById: user.id,
      status: "APPROVED",
      isLate: true,
      reason: privateExcuseReason,
      reviewedAt: new Date("2026-10-27T08:00:00Z"),
      reviewedById: user.id,
      reviewNote: privateExcuseReviewNote,
    },
  });
  await db.sessionNotice.create({
    data: {
      dedupeKey: randomUUID(),
      requestId: request.id,
      offerId: offer.id,
      responseId: response.id,
      recipientUserId: user.id,
      recipientEmail: privateEmail,
      event: "proposed",
      context: { privateContext },
      lastError: "never-journal-smtp-error",
    },
  });
  await db.sessionCalendarToken.create({
    data: { userId: user.id, tokenHash: privateHash },
  });
  await db.sessionPlanningReceipt.create({
    data: {
      actorId: user.id,
      clientKey: randomUUID(),
      payloadHash: "never-journal-request-hash",
      result: { privateContext },
    },
  });
  const changes = await db.recoveryChange.findMany({
    where: { actionId: source.actionId, entity: { in: planningTables } },
  });
  expect(new Set(changes.map((row) => row.entity))).toEqual(
    new Set(planningTables),
  );
  const excuseChange = changes.find(
    (row) => row.entity === "SessionTuteeExcuse",
  );
  expect(excuseChange?.after).toMatchObject({
    cohortId: cohort.id,
    tuteeId: link.tuteeId,
    submittedById: user.id,
    status: "APPROVED",
    isLate: true,
    reviewedById: user.id,
    version: 1,
  });
  const serialized = JSON.stringify(changes, (_key, value: unknown) =>
    typeof value === "bigint" ? String(value) : value,
  );
  for (const privateValue of [
    privateEmail,
    privateHash,
    privateContext,
    privateExcuseReason,
    privateExcuseReviewNote,
    "never-journal-smtp-error",
    "never-journal-request-hash",
  ])
    expect(serialized).not.toContain(privateValue);
  const planned = await inspectAdmissionRecovery(db, source);
  expect(planned.fingerprint).not.toBe(before.fingerprint);
  expect(planned.coverage).toBe("UNKNOWN");
  expect(planned.blockers.join(" ")).not.toContain("coverage is missing");
  await expect(
    applyAdmissionRecoveryFromOperator(db, intent(planned), { id: "admin" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } }),
  ).toMatchObject({ status: "SCHEDULED" });
});

it("follows a tutor admission's retained tutee alias and then journals subsequent parent changes", async () => {
  const source = await admission({ existingStudent: true });
  await db.tutee.create({
    data: {
      id: "retained-recovery-alias",
      englishName: "Retained learner",
      status: "ACTIVE",
    },
  });
  await db.studentProfileOwnership.create({
    data: { tuteeId: "retained-recovery-alias", userId: "prior-user" },
  });
  await db.tutor.create({
    data: {
      id: "alias-planning-tutor",
      englishName: "Independent tutor",
      status: "ACTIVE",
    },
  });
  const plan = await db.sessionPlan.create({
    data: planData("alias-planning-tutor", "alias"),
  });
  const cohort = await db.sessionPlanCohort.create({
    data: { planId: plan.id, ...cohortData },
  });
  await db.sessionPlanParticipant.create({
    data: {
      planId: plan.id,
      cohortId: cohort.id,
      tuteeId: "retained-recovery-alias",
    },
  });
  expect(
    await db.recoveryTrackedEntity.count({
      where: {
        actionId: source.actionId,
        entity: "SessionPlan",
        recordId: plan.id,
      },
    }),
  ).toBe(1);
  const before = await inspectAdmissionRecovery(db, source);
  await db.sessionPlanCohort.update({
    where: { id: cohort.id },
    data: {
      status: "CANCELLED",
      sourceInvalidated: true,
      version: { increment: 1 },
    },
  });
  expect(
    await db.recoveryChange.count({
      where: {
        actionId: source.actionId,
        entity: "SessionPlanCohort",
        operation: "UPDATE",
        recordKey: { path: ["id"], equals: cohort.id },
      },
    }),
  ).toBe(1);
  expect((await inspectAdmissionRecovery(db, source)).fingerprint).not.toBe(
    before.fingerprint,
  );
});

it("traces SessionTuteeExcuse writes via recovery_planning_references, excludes private text on INSERT/UPDATE/DELETE, and ignores unrelated cohorts (#1447)", async () => {
  const source = await admission({ existingStudent: true });
  await db.tutee.create({
    data: {
      id: "excuse-retained-alias",
      englishName: "Retained excuse learner",
      status: "ACTIVE",
    },
  });
  await db.tutee.create({
    data: {
      id: "excuse-unrelated-tutee",
      englishName: "Unrelated learner",
      status: "ACTIVE",
    },
  });
  await db.tutor.create({
    data: {
      id: "excuse-independent-tutor",
      englishName: "Independent excuse tutor",
      status: "ACTIVE",
    },
  });
  const independentPlan = await db.sessionPlan.create({
    data: planData("excuse-independent-tutor", "excuse-indep"),
  });
  const independentCohort = await db.sessionPlanCohort.create({
    data: { planId: independentPlan.id, ...cohortData },
  });

  // Unrelated excuse on an independent tutor's cohort must NOT touch source.actionId
  await db.sessionTuteeExcuse.create({
    data: {
      cohortId: independentCohort.id,
      tuteeId: "excuse-unrelated-tutee",
      submittedById: "admin",
      status: "EXCUSED",
      reason: "UNRELATED PRIVATE REASON",
    },
  });
  expect(
    await db.recoveryChange.count({
      where: { actionId: source.actionId, entity: "SessionTuteeExcuse" },
    }),
  ).toBe(0);
  expect(await inspectAdmissionRecovery(db, source)).toMatchObject({
    coverage: "COMPLETE",
    websiteEligible: true,
  });

  // Link retained tutee alias after verifying unrelated excuse isolation
  await db.studentProfileOwnership.create({
    data: { tuteeId: "excuse-retained-alias", userId: "prior-user" },
  });
  const beforeExcuse = await inspectAdmissionRecovery(db, source);

  // Excuse by the admitted tutor's retained tutee alias on an independent plan traces via recovery_planning_references
  const reasonCreate = "PRIVATE EXCUSE CREATE REASON SENTINEL";
  const reasonUpdate = "PRIVATE EXCUSE UPDATE REASON SENTINEL";
  const reviewNoteUpdate = "PRIVATE EXCUSE REVIEW NOTE SENTINEL";
  const excuse = await db.sessionTuteeExcuse.create({
    data: {
      cohortId: independentCohort.id,
      tuteeId: "excuse-retained-alias",
      submittedById: "admin",
      status: "PENDING_TUTOR",
      isLate: true,
      reason: reasonCreate,
    },
  });

  const refs = await db.$queryRaw<Array<{ entity: string; record_id: string }>>`
    SELECT entity, record_id
    FROM public.recovery_planning_references(
      'SessionTuteeExcuse',
      (SELECT to_jsonb(e) FROM "SessionTuteeExcuse" e WHERE e.id = ${excuse.id})
    )
    ORDER BY entity, record_id
  `;
  expect(refs).toEqual(
    expect.arrayContaining([
      { entity: "SessionPlan", record_id: independentPlan.id },
      { entity: "Tutor", record_id: "excuse-independent-tutor" },
      { entity: "Tutee", record_id: "excuse-retained-alias" },
      { entity: "User", record_id: "prior-user" },
      { entity: "User", record_id: "admin" },
    ]),
  );

  expect(
    await db.recoveryTrackedEntity.count({
      where: {
        actionId: source.actionId,
        entity: "SessionPlan",
        recordId: independentPlan.id,
      },
    }),
  ).toBe(1);

  const reviewedAt = new Date("2026-10-28T09:15:00Z");
  const cancelledAt = new Date("2026-10-28T10:30:00Z");
  const adminAlertedAt = new Date("2026-10-28T11:00:00Z");
  await db.sessionTuteeExcuse.update({
    where: { id: excuse.id },
    data: {
      status: "APPROVED",
      reason: reasonUpdate,
      reviewedAt,
      reviewedById: "admin",
      reviewNote: reviewNoteUpdate,
      cancelledAt,
      adminAlertedAt,
      version: { increment: 1 },
    },
  });
  await db.sessionTuteeExcuse.delete({ where: { id: excuse.id } });

  const excuseChanges = await db.recoveryChange.findMany({
    where: { actionId: source.actionId, entity: "SessionTuteeExcuse" },
    orderBy: { id: "asc" },
  });
  expect(excuseChanges.map((row) => row.operation)).toEqual([
    "INSERT",
    "UPDATE",
    "DELETE",
  ]);
  const [inserted, updated, deleted] = excuseChanges;
  expect(inserted?.after).toMatchObject({
    id: excuse.id,
    cohortId: independentCohort.id,
    tuteeId: "excuse-retained-alias",
    submittedById: "admin",
    status: "PENDING_TUTOR",
    isLate: true,
    reviewedAt: null,
    reviewedById: null,
    cancelledAt: null,
    adminAlertedAt: null,
    version: 1,
  });
  expect(updated?.after).toMatchObject({
    id: excuse.id,
    cohortId: independentCohort.id,
    tuteeId: "excuse-retained-alias",
    submittedById: "admin",
    status: "APPROVED",
    isLate: true,
    reviewedById: "admin",
    version: 2,
  });
  expect((updated?.after as Record<string, unknown>).submittedAt).toEqual(
    expect.any(String),
  );
  expect((updated?.after as Record<string, unknown>).reviewedAt).toEqual(
    expect.any(String),
  );
  expect((updated?.after as Record<string, unknown>).cancelledAt).toEqual(
    expect.any(String),
  );
  expect((updated?.after as Record<string, unknown>).adminAlertedAt).toEqual(
    expect.any(String),
  );
  expect((updated?.after as Record<string, unknown>).updatedAt).toEqual(
    expect.any(String),
  );
  expect(deleted?.before).toMatchObject({
    id: excuse.id,
    status: "APPROVED",
    version: 2,
  });
  expect(deleted?.after).toBeNull();
  for (const row of excuseChanges) {
    for (const snapshot of [row.before, row.after]) {
      if (snapshot && typeof snapshot === "object") {
        expect(snapshot).not.toHaveProperty("reason");
        expect(snapshot).not.toHaveProperty("reviewNote");
      }
    }
  }
  const serialized = JSON.stringify(excuseChanges, (_key, value: unknown) =>
    typeof value === "bigint" ? String(value) : value,
  );
  for (const sentinel of [reasonCreate, reasonUpdate, reviewNoteUpdate]) {
    expect(serialized).not.toContain(sentinel);
  }

  const blocked = await inspectAdmissionRecovery(db, source);
  expect(blocked.fingerprint).not.toBe(beforeExcuse.fingerprint);
  expect(blocked).toMatchObject({
    coverage: "UNKNOWN",
    websiteEligible: false,
  });
  expect(blocked.blockers).toContain(recoveryEventPrefix + "UNSUPPORTED.");
});

it("baselines pre-trigger SessionTuteeExcuse rows idempotently without leaking private text (#1447)", async () => {
  const baselineSource = await admission();
  const baselineTutee = await db.tutee.create({
    data: {
      id: "excuse-baseline-tutee",
      englishName: "Baseline excuse learner",
      status: "ACTIVE",
    },
  });
  const baselineExcuse = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('shbs.recovery_compensating',${baselineSource.actionId},true)`;
    const plan = await tx.sessionPlan.create({
      data: {
        ...planData(baselineSource.tutorId, "excuse-baseline"),
        cohorts: { create: cohortData },
      },
      include: { cohorts: true },
    });
    return tx.sessionTuteeExcuse.create({
      data: {
        cohortId: plan.cohorts[0]!.id,
        tuteeId: baselineTutee.id,
        submittedById: "admin",
        status: "EXCUSED",
        isLate: false,
        reason: "NEVER BASELINE PRIVATE REASON",
        reviewNote: "NEVER BASELINE PRIVATE REVIEW NOTE",
      },
    });
  });
  expect((await inspectAdmissionRecovery(db, baselineSource)).coverage).toBe(
    "COMPLETE",
  );
  await db.$executeRaw`SELECT recovery_register_planning_baseline()`;
  const baselineChanges = await db.recoveryChange.findMany({
    where: {
      actionId: baselineSource.actionId,
      entity: "SessionTuteeExcuse",
      operation: "BASELINE",
    },
  });
  expect(baselineChanges).toHaveLength(1);
  expect(baselineChanges[0]?.after).toMatchObject({
    id: baselineExcuse.id,
    tuteeId: baselineTutee.id,
    status: "EXCUSED",
    isLate: false,
  });
  expect(baselineChanges[0]?.after).not.toHaveProperty("reason");
  expect(baselineChanges[0]?.after).not.toHaveProperty("reviewNote");
  const baselineSerialized = JSON.stringify(
    baselineChanges,
    (_key, value: unknown) => (typeof value === "bigint" ? String(value) : value),
  );
  expect(baselineSerialized).not.toContain("NEVER BASELINE PRIVATE REASON");
  expect(baselineSerialized).not.toContain("NEVER BASELINE PRIVATE REVIEW NOTE");
  expect((await inspectAdmissionRecovery(db, baselineSource)).coverage).toBe(
    "UNKNOWN",
  );
  await db.$executeRaw`SELECT recovery_register_planning_baseline()`;
  expect(
    await db.recoveryChange.count({
      where: {
        actionId: baselineSource.actionId,
        entity: "SessionTuteeExcuse",
        operation: "BASELINE",
      },
    }),
  ).toBe(1);
});

it("baselines pre-trigger related plans idempotently without inventing historical event order", async () => {
  const source = await admission();
  const plan = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('shbs.recovery_compensating',${source.actionId},true)`;
    return tx.sessionPlan.create({
      data: {
        ...planData(source.tutorId, "legacy"),
        cohorts: { create: cohortData },
      },
    });
  });
  expect((await inspectAdmissionRecovery(db, source)).coverage).toBe(
    "COMPLETE",
  );
  await db.$executeRaw`SELECT recovery_register_planning_baseline()`;
  const changes = await db.recoveryChange.findMany({
    where: { actionId: source.actionId, operation: "BASELINE" },
  });
  expect(
    changes.some(
      (change) =>
        change.entity === "SessionPlan" &&
        typeof change.recordKey === "object" &&
        change.recordKey &&
        "id" in change.recordKey &&
        change.recordKey.id === plan.id,
    ),
  ).toBe(true);
  expect((await inspectAdmissionRecovery(db, source)).coverage).toBe("UNKNOWN");
  await db.$executeRaw`SELECT recovery_register_planning_baseline()`;
  expect(
    await db.recoveryChange.count({
      where: { actionId: source.actionId, operation: "BASELINE" },
    }),
  ).toBe(changes.length);
});

it("rejects stale new publication after an admission was voided", async () => {
  const source = await admission();
  await applyAdmissionRecovery(
    db,
    intent(await inspectAdmissionRecovery(db, source)),
    { id: "admin" },
  );
  await expect(
    db.sessionPlan.create({ data: planData(source.tutorId, "after-void") }),
  ).rejects.toThrow();
  expect(
    await db.sessionPlan.count({ where: { tutorId: source.tutorId } }),
  ).toBe(0);
});

it("serializes concurrent publication and recovery without cancelling a published commitment or reviving a voided tutor", async () => {
  const source = await admission();
  await register(source.applicationId);
  await assignment(source.tutorId, "publication-race", undefined, true);
  const preview = await inspectAdmissionRecovery(db, source);
  expect(preview.coverage).toBe("COMPLETE");
  const results = await Promise.allSettled([
    ensureSessionPlanningWindow(db, new Date("2026-10-26T00:00:00Z")),
    applyAdmissionRecoveryFromOperator(db, intent(preview), { id: "admin" }),
  ]);
  expect(results.some((result) => result.status === "fulfilled")).toBe(true);
  const plans = await db.sessionPlan.count({
    where: { tutorId: source.tutorId },
  });
  const receipts = await db.recoveryReceipt.count({
    where: { actionId: source.actionId },
  });
  if (plans) {
    expect(receipts).toBe(0);
    expect((await inspectAdmissionRecovery(db, source)).coverage).toBe(
      "UNKNOWN",
    );
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: source.tutorId } }))
        .status,
    ).toBe("ACTIVE");
  } else {
    expect(receipts).toBe(1);
    expect(await db.pairing.count({ where: { tutorId: source.tutorId } })).toBe(
      0,
    );
  }
});

it("preserves a real later profile edit and its mirrors without keeping private values in the journal", async () => {
  const source = await admission({ existingStudent: true });
  await updateAccountProfile(
    db,
    "prior-user",
    { firstName: "Corrected", lastName: "Candidate" },
    { management: true },
  );
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 1,
    websiteEligible: true,
  });
  expect(plan.events.at(-1)?.disposition).toBe("PRESERVED");
  const changes = await db.recoveryChange.findMany({
    where: { actionId: source.actionId, entity: "User", operation: "UPDATE" },
  });
  expect(
    changes.some(
      (change) =>
        Array.isArray(change.changedFields) &&
        change.changedFields.includes("firstName"),
    ),
  ).toBe(true);
  expect(
    JSON.stringify(changes, (_key, value: unknown) =>
      typeof value === "bigint" ? String(value) : value,
    ),
  ).not.toContain("Corrected");
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  expect(
    await db.user.findUniqueOrThrow({
      where: { id: "prior-user" },
      omit: { passwordHash: false },
    }),
  ).toMatchObject({
    firstName: "Corrected",
    role: "STUDENT",
    passwordHash: "unchanged-independent-credential",
  });
  expect(
    await db.tutee.findUniqueOrThrow({ where: { id: "prior-student" } }),
  ).toMatchObject({ firstName: "Corrected" });
});

it("preserves independent staff access, security changes and suspension after registration", async () => {
  const source = await admission();
  const user = await register(source.applicationId);
  const suspendedAt = new Date("2026-10-27T01:00:00Z");
  await db.user.update({
    where: { id: user.id },
    data: {
      role: "COORDINATOR",
      passwordHash: "new-independent-password",
      canTranslate: true,
      suspendedAt,
      twoFactorEnabled: true,
    },
  });
  const independentEpoch = (
    await db.user.findUniqueOrThrow({ where: { id: user.id } })
  ).refreshAuthorityRevision;
  expect(independentEpoch).toBeGreaterThan(user.refreshAuthorityRevision);
  expect(
    await db.recoveryChange.findFirst({
      where: {
        actionId: source.actionId,
        entity: "User",
        changedFields: { array_contains: ["refreshAuthorityRevision"] },
      },
    }),
  ).not.toBeNull();
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 2,
    websiteEligible: false,
  });
  await expect(
    applyAdmissionRecovery(db, intent(plan), { id: "admin" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await applyAdmissionRecoveryFromOperator(db, intent(plan), { id: "admin" });
  expect(
    await db.user.findUniqueOrThrow({
      where: { id: user.id },
      omit: { passwordHash: false },
    }),
  ).toMatchObject({
    role: "COORDINATOR",
    passwordHash: "new-independent-password",
    canTranslate: true,
    suspendedAt,
    twoFactorEnabled: true,
    tutorAccessRevoked: true,
    recoveryVoidedAt: null,
    refreshAuthorityRevision: independentEpoch,
  });
});

it("requires the schedule table journal even when no schedule rows exist", async () => {
  const source = await admission();
  expect(await inspectAdmissionRecovery(db, source)).toMatchObject({
    coverage: "COMPLETE",
    websiteEligible: true,
  });
  await db.$executeRawUnsafe(
    'ALTER TABLE "ScheduledProgramRefresh" DISABLE TRIGGER recovery_change_journal',
  );
  try {
    const plan = await inspectAdmissionRecovery(db, source);
    expect(plan).toMatchObject({ coverage: "UNKNOWN", websiteEligible: false });
    expect(plan.blockers.join(" ")).toContain("ScheduledProgramRefresh");
  } finally {
    await db.$executeRawUnsafe(
      'ALTER TABLE "ScheduledProgramRefresh" ENABLE TRIGGER recovery_change_journal',
    );
  }
});

it("journals a related approved schedule as unsupported work instead of compensating past it", async () => {
  const source = await admission({ existingStudent: true });
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: "head" }, data: { role: "ADMIN" } });
    await tx.user.update({
      where: { id: "prior-user" },
      data: { role: "HEAD" },
    });
  });
  const snapshot = await readNextRecruitment(db);
  const scheduled = await scheduleProgramRefresh(
    db,
    {
      confirm: "REFRESH",
      expectedTermId: "term",
      expectedPreparation: snapshot.refreshEvidence,
      expectedScheduleVersion: 0,
      executeAt: new Date(Date.now() + 3_600_000),
    },
    { id: "prior-user" },
  );
  const change = await db.recoveryChange.findFirstOrThrow({
    where: {
      actionId: source.actionId,
      entity: "ScheduledProgramRefresh",
      operation: "INSERT",
    },
  });
  expect(change.recordKey).toMatchObject({
    id: scheduled.id,
    authorizedById: "prior-user",
  });
  expect(change.after).not.toHaveProperty("expectedPreparation");
  expect(change.after).not.toHaveProperty("authorizedByName");
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({ coverage: "UNKNOWN", websiteEligible: false });
  await expect(
    applyAdmissionRecoveryFromOperator(db, intent(plan), { id: "admin" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    (
      await db.scheduledProgramRefresh.findUniqueOrThrow({
        where: { id: scheduled.id },
      })
    ).state,
  ).toBe("SCHEDULED");
});

it("voids admission-only credentials even after an independent password change", async () => {
  const source = await admission();
  const user = await register(source.applicationId);
  await db.user.update({
    where: { id: user.id },
    data: { passwordHash: "replacement-admission-password" },
  });
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan.coverage).toBe("COMPLETE");
  await applyAdmissionRecoveryFromOperator(db, intent(plan), { id: "admin" });
  const voided = await db.user.findUniqueOrThrow({
    where: { id: user.id },
    omit: { passwordHash: false },
  });
  expect(voided.passwordHash).toBeNull();
  expect(voided.recoveryVoidedAt).not.toBeNull();
});

it("preserves a later tutee account edit without treating that login as admission access", async () => {
  const source = await admission();
  await db.tutee.create({
    data: { id: "independent-learner", englishName: "Learner" },
  });
  await db.user.create({
    data: {
      id: "learner-login",
      email: "learner@example.test",
      role: "STUDENT",
      studentId: "independent-learner",
      tuteeMember: true,
      passwordHash: "learner-password",
    },
  });
  await assignment(source.tutorId, "learner", "independent-learner");
  await db.user.update({
    where: { id: "learner-login" },
    data: { name: "Corrected Learner", emailMessages: true },
  });
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan.coverage).toBe("COMPLETE");
  expect(plan.effects.accountIds).not.toContain("learner-login");
  await applyAdmissionRecoveryFromOperator(db, intent(plan), { id: "admin" });
  expect(
    await db.user.findUniqueOrThrow({
      where: { id: "learner-login" },
      omit: { passwordHash: false },
    }),
  ).toMatchObject({
    name: "Corrected Learner",
    emailMessages: true,
    passwordHash: "learner-password",
    recoveryVoidedAt: null,
  });
});

it("accepts an already revoked source code without restoring its authorization", async () => {
  const source = await admission();
  const code = await db.registrationCode.findFirstOrThrow({
    where: { applicationId: source.applicationId },
  });
  await db.registrationCode.update({
    where: { id: code.id },
    data: { expiresAt: new Date(0) },
  });
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 1,
    websiteEligible: true,
  });
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  expect(
    (
      await db.registrationCode.findUniqueOrThrow({ where: { id: code.id } })
    ).expiresAt.getTime(),
  ).toBe(0);
});

it("refuses an independently extended authorization and mixed unsupported edits", async () => {
  const source = await admission();
  const code = await db.registrationCode.findFirstOrThrow({
    where: { applicationId: source.applicationId },
  });
  await db.registrationCode.update({
    where: { id: code.id },
    data: { expiresAt: new Date(code.expiresAt.getTime() + 86400000) },
  });
  expect((await inspectAdmissionRecovery(db, source)).coverage).toBe("UNKNOWN");
  await db.$transaction(async (tx) => {
    await tx.tutor.update({
      where: { id: source.tutorId },
      data: { englishName: "Corrected", status: "PENDING" },
    });
  });
  const plan = await inspectAdmissionRecovery(db, source);
  await expect(
    applyAdmissionRecoveryFromOperator(db, intent(plan), { id: "admin" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.recoveryReceipt.count()).toBe(0);
});

it("keeps preference changes in history while enforcing the inactive tutor workload rule", async () => {
  const source = await admission();
  await db.tutor.update({
    where: { id: source.tutorId },
    data: {
      preferredAssignedBlocks: 3,
      workloadPreferenceVersion: { increment: 1 },
    },
  });
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({ coverage: "COMPLETE", dependentEventCount: 1 });
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  expect(
    await db.tutor.findUniqueOrThrow({ where: { id: source.tutorId } }),
  ).toMatchObject({ status: "ARCHIVED", preferredAssignedBlocks: 0 });
  expect(
    await db.recoveryChange.count({
      where: {
        actionId: source.actionId,
        after: { path: ["preferredAssignedBlocks"], equals: 3 },
      },
    }),
  ).toBeGreaterThan(0);
});

it("voids a zero-descendant admission, retaining interview facts and expiring its exact codes", async () => {
  const source = await admission();
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "COMPLETE",
    websiteEligible: true,
    dependentEventCount: 0,
  });
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  expect(
    await db.tutorApplication.findUniqueOrThrow({
      where: { id: source.applicationId },
    }),
  ).toMatchObject({
    status: "INTERVIEW",
    interviewDurationMin: 45,
    decisionComment: null,
  });
  expect(
    await db.tutor.findUniqueOrThrow({ where: { id: source.tutorId } }),
  ).toMatchObject({ status: "ARCHIVED" });
  expect(
    (
      await db.registrationCode.findFirstOrThrow({
        where: { applicationId: source.applicationId },
      })
    ).expiresAt.getTime(),
  ).toBe(0);
  expect(await db.recoveryReceipt.count()).toBe(1);
});

it("voids one real registration event, permanently fences its new login and preserves immutable evidence", async () => {
  const source = await admission();
  const user = await register(source.applicationId);
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 1,
    websiteEligible: true,
  });
  expect(JSON.stringify(plan)).not.toContain(user.passwordHash);
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  const voided = await db.user.findUniqueOrThrow({
    where: { id: user.id },
    omit: { passwordHash: false },
  });
  expect(voided.passwordHash).toBeNull();
  expect(voided.recoveryVoidedAt).not.toBeNull();
  expect(voided.sessionVersion).toBeGreaterThan(user.sessionVersion);
  await expect(
    db.user.update({
      where: { id: user.id },
      data: { passwordHash: "cannot-revive" },
    }),
  ).rejects.toThrow();
  await expect(
    db.user.update({
      where: { id: user.id },
      data: { recoveryVoidedAt: null },
    }),
  ).rejects.toThrow();
  await expect(db.recoveryReceipt.deleteMany()).rejects.toThrow();
  expect(
    await db.auditLog.count({ where: { operation: "recovery.voidAdmission" } }),
  ).toBe(1);
});

it("restores existing student access while preserving its credentials, membership and account", async () => {
  const source = await admission({ existingStudent: true });
  const plan = await inspectAdmissionRecovery(db, source);
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  expect(
    await db.user.findUniqueOrThrow({
      where: { id: "prior-user" },
      omit: { passwordHash: false },
    }),
  ).toMatchObject({
    role: "STUDENT",
    studentId: "prior-student",
    tuteeMember: true,
    tutorId: null,
    recoveryVoidedAt: null,
    passwordHash: "unchanged-independent-credential",
  });
});

it("counts a multirow assignment as one event and preserves an independently assigned student's ACTIVE state", async () => {
  const source = await admission();
  await db.tutor.create({
    data: {
      id: "independent-tutor",
      englishName: "Other tutor",
      status: "ACTIVE",
    },
  });
  const other = await assignment("independent-tutor", "shared");
  await db.user.create({
    data: {
      id: "student-account",
      role: "STUDENT",
      email: "student@example.test",
      studentId: other.tuteeId,
      tuteeMember: true,
      passwordHash: "student-password",
    },
  });
  const own = await assignment(source.tutorId, "own", other.tuteeId);
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({ coverage: "COMPLETE", dependentEventCount: 1 });
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  expect(
    await db.pairingTutee.count({ where: { pairingId: own.pairingId } }),
  ).toBe(0);
  expect(
    await db.pairingTutee.count({ where: { pairingId: other.pairingId } }),
  ).toBe(1);
  expect(
    await db.messageTutorAssignment.count({
      where: { tuteeId: other.tuteeId, tutorId: source.tutorId },
    }),
  ).toBe(0);
  expect(
    await db.messageTutorAssignment.count({
      where: { tuteeId: other.tuteeId, tutorId: "independent-tutor" },
    }),
  ).toBe(1);
  expect(
    await db.tutee.findUniqueOrThrow({ where: { id: other.tuteeId } }),
  ).toMatchObject({ status: "ACTIVE" });
  expect(
    await db.user.findUniqueOrThrow({
      where: { id: "student-account" },
      omit: { passwordHash: false },
    }),
  ).toMatchObject({ passwordHash: "student-password", recoveryVoidedAt: null });
});

it("requires the trusted operator route for two logical descendants even when input forges a CLI flag", async () => {
  const source = await admission();
  await register(source.applicationId);
  await assignment(source.tutorId);
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 2,
    websiteEligible: false,
  });
  const input = { ...intent(plan), cli: true };
  await expect(
    applyAdmissionRecovery(db, input, { id: "admin" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.recoveryReceipt.count()).toBe(0);
  await applyAdmissionRecoveryFromOperator(db, input, { id: "admin" });
  expect((await db.recoveryReceipt.findFirstOrThrow()).channel).toBe(
    "OPERATOR",
  );
});

it("invalidates a preview when a new descendant commits", async () => {
  const source = await admission();
  const plan = await inspectAdmissionRecovery(db, source);
  await assignment(source.tutorId);
  await expect(
    applyAdmissionRecovery(db, intent(plan), { id: "admin" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.recoveryReceipt.count()).toBe(0);
});

it("observes change-away-and-back and blocks unsupported downstream history", async () => {
  const source = await admission();
  const before = await inspectAdmissionRecovery(db, source);
  await db.tutor.update({
    where: { id: source.tutorId },
    data: { status: "PENDING" },
  });
  await db.tutor.update({
    where: { id: source.tutorId },
    data: { status: "ACTIVE" },
  });
  const after = await inspectAdmissionRecovery(db, source);
  expect(after.fingerprint).not.toBe(before.fingerprint);
  expect(after.coverage).toBe("UNKNOWN");
  await expect(
    applyAdmissionRecoveryFromOperator(db, intent(after), { id: "head" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});

it("replays the durable receipt after response loss and rejects key reuse with another intent", async () => {
  const source = await admission();
  const input = intent(await inspectAdmissionRecovery(db, source));
  const applied = await applyAdmissionRecovery(db, input, { id: "admin" });
  expect(await applyAdmissionRecovery(db, input, { id: "admin" })).toEqual({
    ...applied,
    replayed: true,
  });
  await expect(
    applyAdmissionRecovery(
      db,
      { ...input, reason: "A changed reason cannot reuse this key" },
      { id: "admin" },
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.recoveryReceipt.count()).toBe(1);
});

it("rolls back both compensation and receipt on a transaction failure, permitting a safe retry", async () => {
  const source = await admission();
  const input = intent(await inspectAdmissionRecovery(db, source));
  await expect(
    db.$transaction(async (tx) => {
      await applyAdmissionRecovery(tx, input, { id: "admin" });
      throw new Error("synthetic transaction failure");
    }),
  ).rejects.toThrow("synthetic transaction failure");
  expect(await db.recoveryReceipt.count()).toBe(0);
  expect(
    (
      await db.tutorApplication.findUniqueOrThrow({
        where: { id: source.applicationId },
      })
    ).status,
  ).toBe("ACCEPTED");
  await applyAdmissionRecovery(db, input, { id: "admin" });
});

it("checks current authority rather than accepting a coordinator or demoted account", async () => {
  const source = await admission();
  const input = intent(await inspectAdmissionRecovery(db, source));
  await expect(
    applyAdmissionRecovery(db, input, { id: "coordinator" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({ where: { id: "admin" }, data: { role: "VIEWER" } });
  await expect(
    applyAdmissionRecoveryFromOperator(db, input, { id: "admin" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("does not fabricate provenance for legacy admissions", async () => {
  await expect(
    inspectAdmissionRecovery(db, { actionId: "legacy-audit-id" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("allows a fresh independent admission generation to reauthorize retained credentials without restoring the old password", async () => {
  const first = await admission();
  const oldUser = await register(first.applicationId);
  await applyAdmissionRecovery(
    db,
    intent(await inspectAdmissionRecovery(db, first)),
    { id: "admin" },
  );
  const second = await admission();
  const restored = await register(second.applicationId);
  expect(restored.id).toBe(oldUser.id);
  expect(restored.recoveryVoidedAt).toBeNull();
  expect(restored.passwordHash).not.toBeNull();
  expect(restored.passwordHash).not.toBe(oldUser.passwordHash);
  expect(restored.sessionVersion).toBeGreaterThan(oldUser.sessionVersion);
  const plan = await inspectAdmissionRecovery(db, second);
  expect(plan.coverage).toBe("COMPLETE");
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: oldUser.id } }))
      .recoveryVoidedAt,
  ).not.toBeNull();
});

it("serializes competing applies into a single compensation and immutable receipt", async () => {
  const source = await admission();
  const input = intent(await inspectAdmissionRecovery(db, source));
  const results = await Promise.allSettled([
    applyAdmissionRecovery(db, input, { id: "admin" }),
    applyAdmissionRecovery(db, input, { id: "admin" }),
  ]);
  expect(results.some((result) => result.status === "fulfilled")).toBe(true);
  expect(await db.recoveryReceipt.count()).toBe(1);
  expect(
    await db.auditLog.count({ where: { operation: "recovery.voidAdmission" } }),
  ).toBe(1);
  expect(
    (
      await db.tutorApplication.findUniqueOrThrow({
        where: { id: source.applicationId },
      })
    ).status,
  ).toBe("INTERVIEW");
});

it("does not poison a preserved student's future independent assignments after void", async () => {
  const source = await admission();
  const own = await assignment(source.tutorId);
  await applyAdmissionRecovery(
    db,
    intent(await inspectAdmissionRecovery(db, source)),
    { id: "admin" },
  );
  await db.tutor.create({
    data: {
      id: "future-tutor",
      englishName: "Future independent tutor",
      status: "ACTIVE",
    },
  });
  await assignment("future-tutor", "future", own.tuteeId);
  expect(await db.pairingTutee.count({ where: { tuteeId: own.tuteeId } })).toBe(
    1,
  );
});

it("keeps finalized source and monotonic journal evidence immutable", async () => {
  const source = await admission();
  await expect(
    db.recoveryAction.update({
      where: { id: source.actionId },
      data: { before: { fabricated: true } },
    }),
  ).rejects.toThrow();
  await expect(
    db.recoveryAction.update({
      where: { id: source.actionId },
      data: { after: { fabricated: true } },
    }),
  ).rejects.toThrow();
  await expect(
    db.recoveryEvent.deleteMany({ where: { actionId: source.actionId } }),
  ).rejects.toThrow();
  await expect(
    db.recoveryChange.deleteMany({ where: { actionId: source.actionId } }),
  ).rejects.toThrow();
  await expect(
    db.recoveryTrackedEntity.deleteMany({
      where: { actionId: source.actionId },
    }),
  ).rejects.toThrow();
});

it("legacy reconciliation does not confuse an additional qualification with an independent initial admission", async () => {
  const source = await admission();
  await db.subject.create({
    data: { id: "additional-subject", name: "Independent subject" },
  });
  await db.tutorApplication.create({
    data: {
      name: "Independent subject review",
      email: "candidate@example.test",
      type: "ADDITIONAL_SUBJECT",
      requestedTutorId: source.tutorId,
      requestedSubjectId: "additional-subject",
      qualificationReason: "Independent subject qualification",
      status: "ACCEPTED",
      qualificationDecidedById: "head",
      qualificationSnapshot: {},
      decidedAt: new Date(),
      decisionComment: "Approved subject",
    },
  });
  const link = await assignment(source.tutorId);
  await db.$transaction(async (tx) => {
    await tx.tutorApplication.update({
      where: { id: source.applicationId },
      data: { status: "INTERVIEW" },
    });
    await reconcileApplication(tx, source.applicationId);
  });
  expect(
    (await db.tutor.findUniqueOrThrow({ where: { id: source.tutorId } }))
      .status,
  ).toBe("ARCHIVED");
  expect(
    await db.pairingTutee.count({ where: { pairingId: link.pairingId } }),
  ).toBe(0);
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: link.tuteeId } })).status,
  ).toBe("PENDING");
});

it("legacy reconciliation preserves ACTIVE students with another qualifying current assignment", async () => {
  const source = await admission();
  await db.tutor.create({
    data: {
      id: "other-active",
      englishName: "Independent tutor",
      status: "ACTIVE",
    },
  });
  const own = await assignment(source.tutorId);
  const other = await assignment("other-active", "other", own.tuteeId);
  await db.$transaction(async (tx) => {
    await tx.tutorApplication.update({
      where: { id: source.applicationId },
      data: { status: "INTERVIEW" },
    });
    await reconcileApplication(tx, source.applicationId);
  });
  expect(
    await db.pairingTutee.count({ where: { pairingId: own.pairingId } }),
  ).toBe(0);
  expect(
    await db.pairingTutee.count({ where: { pairingId: other.pairingId } }),
  ).toBe(1);
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: own.tuteeId } })).status,
  ).toBe("ACTIVE");
});

it("restores the first-assignment verification clock only when its causal assignments are all released", async () => {
  const source = await admission();
  await db.tutee.create({
    data: {
      id: "clock-student",
      englishName: "Clock student",
      status: "ACTIVE",
    },
  });
  await db.studentSurvey.create({
    data: {
      id: "clock-survey",
      tuteeId: "clock-student",
      email: "clock@example.test",
      intakeTermId: "term",
      payload: {},
      policyRevision: "synthetic",
      policySnapshot: {},
      tokenHash: "synthetic-clock-token",
      expiresAt: new Date(Date.now() + 86400000),
    },
  });
  await db.$transaction(async (tx) => {
    await tx.pairing.create({
      data: {
        tutorId: source.tutorId,
        termId: "term",
        subject: "Clock test",
        roomMode: "NONE",
        dayOfWeek: 1,
        startMin: 600,
        endMin: 660,
        tutees: { create: { tuteeId: "clock-student" } },
      },
    });
    await stampStudentAssignment(tx, "clock-student");
  });
  expect(
    (
      await db.studentSurvey.findUniqueOrThrow({
        where: { id: "clock-survey" },
      })
    ).firstAssignedAt,
  ).not.toBeNull();
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 1,
    effects: { verificationClockIds: ["clock-survey"] },
  });
  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });
  expect(
    await db.studentSurvey.findUniqueOrThrow({ where: { id: "clock-survey" } }),
  ).toMatchObject({ firstAssignedAt: null, verificationDueAt: null });
});

it("binds same-application reapproval to its fresh authorization generation", async () => {
  const source = await admission();
  const user = await register(source.applicationId);
  const oldCode = await db.registrationCode.findFirstOrThrow({
    where: { applicationId: source.applicationId },
  });
  await applyAdmissionRecovery(
    db,
    intent(await inspectAdmissionRecovery(db, source)),
    { id: "admin" },
  );
  const nextActionId = await db.$transaction(async (tx) => {
    const actionId = await beginAdmissionRecoveryCapture(
      tx,
      source.applicationId,
    );
    await tx.tutorApplication.update({
      where: { id: source.applicationId },
      data: { status: "ACCEPTED" },
    });
    await reconcileApplication(tx, source.applicationId);
    await finishAdmissionRecoveryCapture(tx, actionId);
    return actionId!;
  });
  const nextPlan = await inspectAdmissionRecovery(db, {
    actionId: nextActionId,
  });
  expect(nextPlan.effects.registrationCodeCount).toBe(1);
  const restored = await register(source.applicationId);
  expect(restored.id).toBe(user.id);
  const registered = await inspectAdmissionRecovery(db, {
    actionId: nextActionId,
  });
  expect(registered).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 1,
  });
  await assignment(source.tutorId, "readmission");
  const assigned = await inspectAdmissionRecovery(db, {
    actionId: nextActionId,
  });
  expect(assigned).toMatchObject({
    coverage: "COMPLETE",
    dependentEventCount: 2,
  });
  await applyAdmissionRecoveryFromOperator(db, intent(assigned), {
    id: "admin",
  });
  expect(
    (
      await db.registrationCode.findUniqueOrThrow({ where: { id: oldCode.id } })
    ).usedAt?.toISOString(),
  ).toBe(oldCode.usedAt?.toISOString());
});

it("journals transitions INTO tracked identities using new foreign keys as well as old ones", async () => {
  await db.tutor.create({
    data: { id: "unrelated", englishName: "Unrelated tutor", status: "ACTIVE" },
  });
  const unrelated = await assignment("unrelated", "unrelated");
  await db.user.create({
    data: {
      id: "unrelated-user",
      role: "STUDENT",
      email: "unrelated@example.test",
    },
  });
  const source = await admission();
  const before = await inspectAdmissionRecovery(db, source);
  await db.pairing.update({
    where: { id: unrelated.pairingId },
    data: { tutorId: source.tutorId },
  });
  await db.user.update({
    where: { id: "unrelated-user" },
    data: { tutorId: source.tutorId },
  });
  const after = await inspectAdmissionRecovery(db, source);
  expect(after.fingerprint).not.toBe(before.fingerprint);
  expect(after.coverage).toBe("UNKNOWN");
  expect(
    await db.recoveryChange.count({
      where: {
        actionId: source.actionId,
        entity: "User",
        operation: "UPDATE",
        recordKey: { path: ["id"], equals: "unrelated-user" },
      },
    }),
  ).toBeGreaterThan(0);
  expect(
    await db.recoveryChange.count({
      where: {
        actionId: source.actionId,
        entity: "Pairing",
        operation: "UPDATE",
        recordKey: { path: ["id"], equals: unrelated.pairingId },
      },
    }),
  ).toBeGreaterThan(0);
});

it("does not label a second independent admission as the first root's own source event", async () => {
  const first = await admission();
  const second = await admission();
  const firstPlan = await inspectAdmissionRecovery(db, first);
  expect(
    firstPlan.events.filter((event) => event.kind === "ADMISSION"),
  ).toHaveLength(1);
  expect(firstPlan).toMatchObject({
    coverage: "UNKNOWN",
    dependentEventCount: 1,
  });
  expect(firstPlan.events.some((event) => event.kind === "UNSUPPORTED")).toBe(
    true,
  );
  await expect(
    applyAdmissionRecoveryFromOperator(db, intent(firstPlan), { id: "admin" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    (
      await db.tutorApplication.findUniqueOrThrow({
        where: { id: second.applicationId },
      })
    ).status,
  ).toBe("ACCEPTED");
  expect(
    (await db.tutor.findUniqueOrThrow({ where: { id: second.tutorId } }))
      .status,
  ).toBe("ACTIVE");
});

it("does not invent committed events for composite inserts skipped by ON CONFLICT", async () => {
  const source = await admission();
  const link = await assignment(source.tutorId);
  const before = await inspectAdmissionRecovery(db, source);
  await db.pairingTutee.createMany({
    data: { pairingId: link.pairingId, tuteeId: link.tuteeId },
    skipDuplicates: true,
  });
  const after = await inspectAdmissionRecovery(db, source);
  expect(after.dependentEventCount).toBe(before.dependentEventCount);
  expect(after.fingerprint).toBe(before.fingerprint);
});

it("does not let the admission transaction label authorize an unrelated account write", async () => {
  const source = await admission({ unrelatedAccountDuringAdmission: true });
  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan.coverage).toBe("UNKNOWN");
  expect(plan.websiteEligible).toBe(false);
  for (const apply of [
    applyAdmissionRecovery,
    applyAdmissionRecoveryFromOperator,
  ])
    await expect(
      apply(db, intent(plan), { id: "admin" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.recoveryReceipt.count()).toBe(0);
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: "head" } })).canTranslate,
  ).toBe(true);
});

it.each(["UnreviewedRecoveryDomain", "RecoveryUnknownDomain"])(
  "fails closed for an unknown table even when its name looks like engine metadata: %s",
  async (table) => {
    const source = await admission();
    // Both identifiers are fixed test literals. DDL and any attempted compensation
    // share this transaction, so no disposable table survives the assertion.
    await expect(
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `CREATE TABLE "${table}" (id text PRIMARY KEY)`,
        );
        const plan = await inspectAdmissionRecovery(tx, source);
        expect(plan.coverage).toBe("UNKNOWN");
        expect(plan.blockers.join(" ")).toContain(table);
        for (const apply of [
          applyAdmissionRecovery,
          applyAdmissionRecoveryFromOperator,
        ])
          await expect(
            apply(tx, intent(plan), { id: "admin" }),
          ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        expect(await tx.recoveryReceipt.count()).toBe(0);
        throw new Error("rollback unknown table fixture");
      }),
    ).rejects.toThrow("rollback unknown table fixture");
  },
);

it("fails closed when an origin journal trigger is changed to replica-only", async () => {
  const source = await admission();
  await db.$executeRawUnsafe(
    'ALTER TABLE "Tutor" ENABLE REPLICA TRIGGER recovery_change_journal',
  );
  try {
    const plan = await inspectAdmissionRecovery(db, source);
    expect(plan.coverage).toBe("UNKNOWN");
    expect(plan.blockers.join(" ")).toContain("Tutor");
  } finally {
    await db.$executeRawUnsafe(
      'ALTER TABLE "Tutor" ENABLE TRIGGER recovery_change_journal',
    );
  }
});

it("fails closed for a replica session even when every trigger is present", async () => {
  const source = await admission();
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
    const plan = await inspectAdmissionRecovery(tx, source);
    expect(plan.coverage).toBe("UNKNOWN");
    expect(plan.blockers.join(" ")).toContain("origin database session");
  });
});

it.each([
  'AFTER INSERT OR UPDATE OR DELETE ON "Tutor" FOR EACH ROW WHEN (false)',
  'AFTER INSERT OR UPDATE OF "status" OR DELETE ON "Tutor" FOR EACH ROW',
  'AFTER INSERT OR UPDATE OR DELETE ON "Tutor" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW',
])(
  "refuses incomplete journal coverage with a filtered trigger: %s",
  async (definition) => {
    const source = await admission();
    const original = await inspectAdmissionRecovery(db, source);
    expect(original.coverage).toBe("COMPLETE");
    const [trigger] = await db.$queryRaw<Array<{ definition: string }>>`
    SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
    WHERE tgrelid='"Tutor"'::regclass AND tgname='recovery_change_journal'`;
    expect(trigger).toBeDefined();
    await db.$executeRawUnsafe(
      'DROP TRIGGER recovery_change_journal ON "Tutor"',
    );
    try {
      await db.$executeRawUnsafe(
        `CREATE ${definition.includes("DEFERRABLE") ? "CONSTRAINT " : ""}TRIGGER recovery_change_journal ${definition} EXECUTE FUNCTION recovery_capture_change()`,
      );
      const plan = await db.$transaction((tx) =>
        inspectAdmissionRecovery(tx, source),
      );
      expect(plan.coverage).toBe("UNKNOWN");
      expect(plan.websiteEligible).toBe(false);
      expect(plan.blockers.join(" ")).toContain("Tutor");
      for (const apply of [
        applyAdmissionRecovery,
        applyAdmissionRecoveryFromOperator,
      ]) {
        await expect(
          apply(db, intent(plan), { id: "admin" }),
        ).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
        });
      }
      expect(await db.recoveryReceipt.count()).toBe(0);
      expect(
        (
          await db.tutorApplication.findUniqueOrThrow({
            where: { id: source.applicationId },
          })
        ).status,
      ).toBe("ACCEPTED");
    } finally {
      await db.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS recovery_change_journal ON "Tutor"',
      );
      await db.$executeRawUnsafe(trigger!.definition);
    }
    expect((await inspectAdmissionRecovery(db, source)).coverage).toBe(
      "COMPLETE",
    );
  },
);

it("rejects a stale Serializable snapshot after a separately committed descendant", async () => {
  const source = await admission();
  const preview = await inspectAdmissionRecovery(db, source);
  let createdPairingId = "";
  await expect(
    db.$transaction(
      async (tx) => {
        // Establish the old snapshot without touching the namespace fence. The raw
        // assignment writer participates through the journal's persistent tuple.
        await tx.recoveryAction.findUniqueOrThrow({
          where: { id: source.actionId },
        });
        createdPairingId = (await assignment(source.tutorId, "concurrent"))
          .pairingId;
        return applyAdmissionRecovery(tx, intent(preview), { id: "admin" });
      },
      { isolationLevel: "Serializable" },
    ),
  ).rejects.toThrow();
  expect(await db.recoveryReceipt.count()).toBe(0);
  expect(
    await db.pairingTutee.count({ where: { pairingId: createdPairingId } }),
  ).toBe(1);
  expect(
    (
      await db.tutorApplication.findUniqueOrThrow({
        where: { id: source.applicationId },
      })
    ).status,
  ).toBe("ACCEPTED");
  await applyAdmissionRecovery(
    db,
    intent(await inspectAdmissionRecovery(db, source)),
    { id: "admin" },
  );
});

it("ignores invalidated ACCEPTED initial tutor applications when checking for independent admissions during recovery (#1286)", async () => {
  await db.tutorApplication.create({
    data: {
      name: "Invalidated Accepted Sibling",
      email: "candidate@example.test",
      type: "INITIAL",
      status: "ACCEPTED",
      invalidatedAt: new Date(),
      invalidReason: "Flagged bogus application",
      invalidatedById: "admin",
      invalidatedByName: "ADMIN",
    },
  });
  const source = await admission();
  const link = await assignment(source.tutorId, "invalidated-sibling");

  const plan = await inspectAdmissionRecovery(db, source);
  expect(plan.coverage).toBe("COMPLETE");
  expect(plan.warnings).not.toContain(RECOVERY_EVIDENCE.preserveAdmission);
  expect(plan.effects.pairingIds).toContain(link.pairingId);

  await applyAdmissionRecovery(db, intent(plan), { id: "admin" });

  expect(
    await db.tutor.findUniqueOrThrow({ where: { id: source.tutorId } }),
  ).toMatchObject({ status: "ARCHIVED" });
  expect(
    await db.pairingTutee.count({ where: { pairingId: link.pairingId } }),
  ).toBe(0);
});

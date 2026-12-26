import "dotenv/config";
import assert from "node:assert/strict";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma";
import { utcDatabaseUrl } from "../src/server/database-url";
import { assertDemoDatabase, seedId } from "./demo-support";
import {
  validatePanel,
  validateInterviewDecision,
} from "../src/server/interviews";
import { requirePolicy } from "../src/server/policy-acceptance";
import { z } from "zod";
import { surveyInput } from "../src/server/student-survey";
import { DEMO_REPORT_GENERATION_KEY } from "./demo-reporting";
import { verifyDemoAcademicCoverage } from "./demo-academics-verification";
import { verifyDemoScenarios } from "./demo-scenarios-verification";
import { verifyDemoPairingCoverage } from "./demo-pairings-verification";
import {
  getSchoolHoursReport,
  schoolHoursCsv,
} from "../src/server/school-hours";

const connectionString = process.env.DATABASE_URL!;
assertDemoDatabase(connectionString);
const db: PrismaClient = new PrismaClient({
  adapter: new PrismaPg({ connectionString: utcDatabaseUrl(connectionString) }),
});
try {
  console.log("Academic coverage:", await verifyDemoAcademicCoverage(db));
  console.log("Scenario coverage:", await verifyDemoScenarios(db));
  console.log("Pairing coverage:", await verifyDemoPairingCoverage(db));
  // Use actual workflow validators, not merely row counts: visible records must be actionable.
  for (const key of ["fiona", "george", "hana"]) {
    const id = seedId(`app-${key}`);
    const panel = await db.interviewAssignment.findMany({
      where: { applicationId: id },
    });
    await validatePanel(
      db,
      id,
      panel.map((p) => p.tutorId),
      seedId("tutor-chair"),
    );
    await validateInterviewDecision(
      db,
      id,
      key !== "hana",
      seedId("tutor-chair"),
    );
    const application = await db.tutorApplication.findUniqueOrThrow({
      where: { id },
    });
    assert.ok(application.interviewCompletedAt);
    for (const member of panel) {
      assert.ok(member.attended);
      const credit = await db.serviceHourAdjustment.findUniqueOrThrow({
        where: { id: `interview_${id}_${member.tutorId}` },
      });
      assert.equal(credit.amount, application.interviewDurationMin! / 60);
    }
    if (application.decidedAt)
      assert.ok(application.decidedAt >= application.interviewCompletedAt);
  }
  for (const delegate of [
    db.room,
    db.tutorMeeting,
    db.tutorStatusRequest,
    db.tuteeRemovalRequest,
  ] as const) {
    const rows = await (delegate.findMany as () => Promise<{ id: string }[]>)();
    for (const row of rows) z.string().cuid().parse(row.id);
  }
  for (const key of ["emma", "frank", "grace", "pending-kate"]) {
    const userId = seedId(`student-user-${key}`);
    const ownership = await db.studentProfileOwnership.findUniqueOrThrow({
      where: { tuteeId: seedId(`tutee-${key}`) },
    });
    assert.equal(ownership.userId, userId);
    await requirePolicy(db, userId, "tutee-policy");
  }
  assert.ok(
    await db.studentSurvey.count({
      where: { state: "OPEN", tuteeId: null, confirmedAt: null },
    }),
  );
  for (const survey of await db.studentSurvey.findMany()) {
    const payload = surveyInput.parse(survey.payload);
    if (survey.tuteeId) {
      const profile = await db.tutee.findUniqueOrThrow({
        where: { id: survey.tuteeId },
      });
      assert.equal(profile.firstChoiceId, payload.firstChoiceId);
      assert.equal(profile.secondChoiceId, payload.secondChoiceId ?? null);
    }
  }
  assert.ok(
    await db.studentRequestReview.count({ where: { state: "PENDING" } }),
  );
  assert.ok(await db.studentAppeal.count({ where: { state: "PENDING" } }));
  assert.ok(await db.translationDraft.count({ where: { state: "PENDING" } }));
  assert.ok(await db.studentFeedback.count());
  assert.ok(await db.studentQuarterBlock.count());
  assert.ok(await db.directMessage.count());
  for (const message of await db.directMessage.findMany())
    z.string().uuid().parse(message.clientKey);
  assert.equal(await db.user.count({ where: { role: "HEAD" } }), 1);
  assert.equal(await db.term.count({ where: { active: true } }), 1);
  // Demo pairings have authored timetables; repeat seeding must keep them confirmed.
  assert.ok(await db.pairing.count());
  assert.equal(
    await db.pairing.count({ where: { scheduleConfirmed: false } }),
    0,
  );
  for (const [key, mode] of [
    ["pairing-alice-math", "FIXED"],
    ["pairing-bob-physics", "AUTO"],
    ["pairing-carol-english", "NONE"],
    ["pairing-david-chem", "FIXED"],
  ] as const) {
    const pairing = await db.pairing.findUniqueOrThrow({
      where: { id: seedId(key) },
    });
    assert.equal(pairing.roomMode, mode);
    assert.equal(pairing.roomNeedsAssignment, false);
    if (mode === "NONE") assert.equal(pairing.roomId, null);
    else assert.ok(pairing.roomId);
  }
  const storedReport = await db.schoolHoursReport.findUniqueOrThrow({
    where: { generationKey: DEMO_REPORT_GENERATION_KEY },
  });
  const report = await getSchoolHoursReport(db, storedReport.id);
  assert.equal(report.revision, 1);
  assert.ok(report.rows.length > 1);
  assert.equal(report.totals.people, report.rows.length);
  assert.ok(report.totals.hoursToAdd > 0);
  assert.ok(
    Math.abs(
      report.rows.reduce((sum, row) => sum + row.hoursToAdd, 0) -
        report.totals.hoursToAdd,
    ) < 1e-8,
  );
  assert.ok(report.rows.some((row) => row.current.crew > 0));
  assert.ok(report.rows.some((row) => row.current.deductions > 0));
  for (const row of report.rows) {
    assert.ok(row.schoolAccountKey.startsWith("demo-"));
    assert.deepEqual(row.previous, {
      earned: 0,
      extras: 0,
      deductions: 0,
      crew: 0,
    });
  }
  assert.equal(report.deliveries.length, 1);
  assert.ok(
    report.deliveries.every(
      (row) => row.status === "SKIPPED" && row.lastError === "SCHEDULE_OFF",
    ),
  );
  const reportSchedule = await db.schoolHoursSchedule.findUniqueOrThrow({
    where: { id: "program" },
  });
  assert.equal(reportSchedule.enabled, false);
  assert.equal(reportSchedule.nextDueAt, null);
  assert.equal(reportSchedule.headReportId, storedReport.id);
  assert.ok(reportSchedule.openingReviewedAt);
  const csv = await schoolHoursCsv(db, storedReport.id);
  const visibleReportRow = report.rows.find((row) => !row.unchanged);
  assert.ok(visibleReportRow);
  assert.ok(csv.content.includes(visibleReportRow.schoolAccountKey));
  assert.ok(csv.filename.includes(report.month));
  console.log(
    "Demo verified: API-valid identities, legal interview panels and outcomes, student ownership/consent, modern queues, explicit room modes, immutable school report/CSV with delivery disabled, and singleton leadership/term.",
  );
} finally {
  await db.$disconnect();
}

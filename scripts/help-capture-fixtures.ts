/**
 * Disposable demo-database fixture enrichments used ONLY during Help Center
 * screenshot baking so every guide step demonstrates a real, active UI state
 * (e.g., Landing Editor access, a session awaiting attendance, an upcoming
 * extra session, a pending management proposal, an additional-qualification
 * application, a Combine Pairing Groups state, a synthetic emailed Month
 * Report link, and a synthetic active invalid-request appeal link).
 *
 * Protected by `assertDemoDatabase()` so it can never touch real program data.
 */
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma";
import { assertDemoDatabase, seedId } from "../prisma/demo-support";
import { programDateKey } from "../src/lib/program-time";
import { issueSchoolHoursToken } from "../src/server/school-hours-link";
import { requestAppealToken } from "../src/server/email/request-appeal-token";

const DEMO_REPORT_GENERATION_KEY = `manual:${seedId("user-admin")}:3728c704-7d4e-47a4-af73-9e41f39348e1`;

export type HelpCaptureDynamicTokens = {
  schoolReportToken?: string;
  requestAppealToken?: string;
};

export async function prepareHelpCaptureFixtures(): Promise<HelpCaptureDynamicTokens> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return {};

  assertDemoDatabase(connectionString, process.env);

  const adapter = new PrismaPg({ connectionString });
  const db: PrismaClient = new PrismaClient({ adapter });

  try {
    const tokens: HelpCaptureDynamicTokens = {};
    const now = new Date();
    const tz = "Asia/Shanghai";
    const todayKey = programDateKey(now, tz);
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60_000);
    const tomorrowKey = programDateKey(tomorrow, tz);

    // 1. Grant explicit Translator permission to admin@example.edu so /admin/landing
    //    renders the real Landing Page Editor instead of an access-denied panel.
    await db.user.updateMany({
      where: { id: seedId("user-admin") },
      data: { canTranslate: true },
    });

    // 2. Resolve deterministic v1 link token for the already-seeded SchoolHoursReport
    //    so `use-school-report-link-step-1` captures the real emailed Month Report view.
    const report = await db.schoolHoursReport.findUnique({
      where: { generationKey: DEMO_REPORT_GENERATION_KEY },
      select: { id: true, linkVersion: true },
    });
    if (report && process.env.AUTH_SECRET?.trim()) {
      tokens.schoolReportToken = issueSchoolHoursToken(
        report.id,
        report.linkVersion,
      );
    }

    // 3. Seed 1 synthetic PENDING ApprovalRequest (from Carol Coordinator) so
    //    /admin/approvals renders a real proposal card with review evidence & actions.
    const approvalId = seedId("help-capture-pending-approval");
    await db.approvalRequest.upsert({
      where: { id: approvalId },
      update: { state: "PENDING", reviewerId: null, reviewedAt: null },
      create: {
        id: approvalId,
        requesterId: seedId("user-carol"),
        requesterName: "Carol Coordinator",
        operation: "admin.createAnnouncement",
        payload: {
          title: "Exam week room schedule reminder",
          body: "Confirm any room changes with tutees before Friday afternoon.",
          audience: "TUTORS",
          pinned: false,
        },
        fingerprint: `help-capture-approval:${approvalId}`,
        targets: [
          {
            kind: "announcement",
            label: "Exam week room schedule reminder",
          },
        ],
        state: "PENDING",
      },
    });

    // 4. Seed 1 synthetic ADDITIONAL_SUBJECT TutorApplication for tutor-alice so
    //    `decide-additional-qualification-applications-step-1` displays a real
    //    additional-qualification request when filtered to ADDITIONAL_SUBJECT.
    const addQualId = seedId("help-capture-add-qual-app");
    const chemSubject =
      (await db.subject.findFirst({
        where: { active: true, name: { contains: "Chem" } },
        select: { id: true, name: true },
      })) ??
      (await db.subject.findFirst({
        where: { active: true },
        select: { id: true, name: true },
      }));
    if (chemSubject) {
      await db.tutorApplication.upsert({
        where: { id: addQualId },
        update: { status: "PENDING" },
        create: {
          id: addQualId,
          type: "ADDITIONAL_SUBJECT",
          name: "Alice Chen",
          firstName: "Alice",
          lastName: "Chen",
          email: "alice@example.edu",
          contactVerified: true,
          status: "PENDING",
          requestedTutorId: seedId("tutor-alice"),
          requestedSubjectId: chemSubject.id,
          qualificationReason:
            "Completed AP Chemistry with a 5 and assisted peers during lab review.",
        },
      });
    }

    // 5. Seed 1 synthetic invalidated TutorApplication + EmailDelivery notice so
    //    `appeal-signup-from-email-step-1` captures the real active appeal form.
    const invalidAppId = seedId("help-capture-invalid-app");
    await db.tutorApplication.upsert({
      where: { id: invalidAppId },
      update: {
        invalidReason: "Missing grade verification on initial request.",
        invalidityVersion: 1,
      },
      create: {
        id: invalidAppId,
        type: "INITIAL",
        name: "Owen Applicant",
        firstName: "Owen",
        lastName: "Applicant",
        email: "owen.appeal@example.test",
        contactVerified: true,
        status: "PENDING",
        invalidReason: "Missing grade verification on initial request.",
        invalidatedAt: now,
        invalidatedById: seedId("user-admin"),
        invalidatedByName: "Admin User",
        invalidityVersion: 1,
      },
    });
    const noticeId = seedId("help-capture-appeal-notice");
    const notice = await db.emailDelivery.upsert({
      where: { id: noticeId },
      update: {
        status: "SENT",
        requestInvalid: true,
        requestVersion: 1,
      },
      create: {
        id: noticeId,
        category: "request_service",
        event: "request_invalidated",
        requestKind: "application",
        requestId: invalidAppId,
        requestVersion: 1,
        requestInvalid: true,
        requestReason: "Missing grade verification on initial request.",
        requestSubmittedAt: now,
        requestTimeZone: tz,
        recipient: "owen.appeal@example.test",
        status: "SENT",
      },
    });
    if (process.env.AUTH_SECRET?.trim()) {
      tokens.requestAppealToken = requestAppealToken(
        notice.id,
        notice.createdAt,
      );
    }

    // 6. Seed 1 past/today unrecorded regular SessionPlanCohort AND 1 upcoming EXTRA
    //    SessionPlanCohort for tutor-alice so `/dashboard#sessions` shows:
    //    - A real `Record Attendance` primary button & opens the real attendance dialog
    //    - A real Extra Session card for `cancel-extra-session-step-1`
    const termId = seedId("term-2026-q1");
    const aliceId = seedId("tutor-alice");
    const alicePairingId = seedId("pairing-alice-math");
    const emmaId = seedId("tutee-emma");

    const alicePairing = await db.pairing.findUnique({
      where: { id: alicePairingId },
      select: { id: true, subject: true },
    });
    if (alicePairing) {
      // 6a. Due today (ready to record attendance; timestamps strictly on todayKey in Asia/Shanghai)
      const duePlanId = seedId("help-capture-plan-due");
      const dueCohortId = seedId("help-capture-cohort-due");
      const dueStart = new Date(`${todayKey}T12:15:00+08:00`);
      const dueEnd = new Date(`${todayKey}T13:00:00+08:00`);
      await db.sessionPlan.upsert({
        where: { id: duePlanId },
        update: { originalDate: todayKey },
        create: {
          id: duePlanId,
          generationKey: `help-capture:due:${alicePairingId}`,
          tutorId: aliceId,
          termId,
          originalDate: todayKey,
          timeZone: tz,
          kind: "REGULAR",
          sourceFingerprint: `help-capture-due:${alicePairingId}`,
        },
      });
      await db.sessionPlanAssignment.upsert({
        where: {
          planId_pairingId: { planId: duePlanId, pairingId: alicePairingId },
        },
        update: {},
        create: {
          planId: duePlanId,
          pairingId: alicePairingId,
          subject: alicePairing.subject,
          tuteeIds: [emmaId],
          primary: true,
        },
      });
      await db.sessionPlanCohort.upsert({
        where: { id: dueCohortId },
        update: {
          date: todayKey,
          startMin: 12 * 60 + 15,
          endMin: 13 * 60,
          startsAt: dueStart,
          endsAt: dueEnd,
          roomId: null,
          online: true,
          status: "SCHEDULED",
        },
        create: {
          id: dueCohortId,
          planId: duePlanId,
          date: todayKey,
          startMin: 12 * 60 + 15,
          endMin: 13 * 60,
          startsAt: dueStart,
          endsAt: dueEnd,
          roomId: null,
          online: true,
          status: "SCHEDULED",
        },
      });
      await db.sessionPlanParticipant.upsert({
        where: { planId_tuteeId: { planId: duePlanId, tuteeId: emmaId } },
        update: { cohortId: dueCohortId, status: "SCHEDULED" },
        create: {
          planId: duePlanId,
          tuteeId: emmaId,
          cohortId: dueCohortId,
          status: "SCHEDULED",
        },
      });

      // 6b. Upcoming EXTRA session (timestamps strictly on tomorrowKey in Asia/Shanghai)
      const extraPlanId = seedId("help-capture-plan-extra");
      const extraCohortId = seedId("help-capture-cohort-extra");
      const extraStart = new Date(`${tomorrowKey}T12:15:00+08:00`);
      const extraEnd = new Date(`${tomorrowKey}T13:00:00+08:00`);
      await db.sessionPlan.upsert({
        where: { id: extraPlanId },
        update: { originalDate: tomorrowKey },
        create: {
          id: extraPlanId,
          generationKey: `help-capture:extra:${alicePairingId}`,
          tutorId: aliceId,
          termId,
          originalDate: tomorrowKey,
          timeZone: tz,
          kind: "EXTRA",
          sourceFingerprint: `help-capture-extra:${alicePairingId}`,
        },
      });
      await db.sessionPlanAssignment.upsert({
        where: {
          planId_pairingId: { planId: extraPlanId, pairingId: alicePairingId },
        },
        update: {},
        create: {
          planId: extraPlanId,
          pairingId: alicePairingId,
          subject: alicePairing.subject,
          tuteeIds: [emmaId],
          primary: true,
        },
      });
      await db.sessionPlanCohort.upsert({
        where: { id: extraCohortId },
        update: {
          date: tomorrowKey,
          startMin: 12 * 60 + 15,
          endMin: 13 * 60,
          startsAt: extraStart,
          endsAt: extraEnd,
          roomId: null,
          online: true,
          status: "SCHEDULED",
        },
        create: {
          id: extraCohortId,
          planId: extraPlanId,
          date: tomorrowKey,
          startMin: 12 * 60 + 15,
          endMin: 13 * 60,
          startsAt: extraStart,
          endsAt: extraEnd,
          roomId: null,
          online: true,
          status: "SCHEDULED",
        },
      });
      await db.sessionPlanParticipant.upsert({
        where: { planId_tuteeId: { planId: extraPlanId, tuteeId: emmaId } },
        update: { cohortId: extraCohortId, status: "SCHEDULED" },
        create: {
          planId: extraPlanId,
          tuteeId: emmaId,
          cohortId: extraCohortId,
          status: "SCHEDULED",
        },
      });
    }

    // 7. Ungroup tutor-bob's 2 Physics assignments into 2 separate singleton groups
    //    so `combine-split-pairings-step-2` (logged in as tutorBob) opens the REAL
    //    "Combine Pairing Groups" dialog instead of "Split Pairing Group".
    const bobPairings = await db.pairing.findMany({
      where: { tutorId: seedId("tutor-bob"), termId },
      orderBy: { id: "asc" },
      select: { id: true, groupId: true },
    });
    if (bobPairings.length >= 2) {
      const groupIds = new Set(
        bobPairings.map((p) => p.groupId).filter((g): g is string => Boolean(g)),
      );
      if (groupIds.size === 1) {
        const [groupId] = [...groupIds];
        // Detach the second pairing from the shared room before ungrouping so
        // the room exclusion constraint does not see two independent bookings.
        for (const extra of bobPairings.slice(1)) {
          await db.pairing.update({
            where: { id: extra.id },
            data: { groupId: null, roomId: null, roomMode: "NONE" },
          });
        }
        await db.pairing.update({
          where: { id: bobPairings[0]!.id },
          data: { groupId: null },
        });
        if (groupId) {
          await db.pairingGroup.deleteMany({ where: { id: groupId } });
        }
      }
    }

    return tokens;
  } finally {
    await db.$disconnect();
  }
}

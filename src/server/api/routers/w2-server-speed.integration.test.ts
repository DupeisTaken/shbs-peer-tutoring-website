import type { Session } from "next-auth";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { monthKey } from "~/lib/service-hours";
import { consolidateSessionBlocks } from "~/lib/session-blocks";
import { isHistoricalTutee } from "~/lib/tutee-history";
import { db } from "~/server/db";
import { resetTestDatabase } from "~/test/db-reset";

function makeSession(
  id: string,
  role: Session["role"],
  name: string,
  email: string,
): Session {
  return {
    user: { id, name, email },
    role,
    tutorId: null,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

const adminSession = makeSession(
  "w2-admin-user",
  "ADMIN",
  "W2 Admin",
  "w2-admin@example.test",
);
const coordinatorSession = makeSession(
  "w2-coord-user",
  "COORDINATOR",
  "W2 Coordinator",
  "w2-coord@example.test",
);
const viewerSession = makeSession(
  "w2-viewer-user",
  "VIEWER",
  "W2 Viewer",
  "w2-viewer@example.test",
);

const callerFor = (session: Session) =>
  createCaller({ db, session, headers: new Headers() });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-15T12:00:00.000Z"));
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      {
        id: adminSession.user.id,
        name: adminSession.user.name,
        email: adminSession.user.email!,
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
      {
        id: coordinatorSession.user.id,
        name: coordinatorSession.user.name,
        email: coordinatorSession.user.email!,
        role: "COORDINATOR",
        emailVerifiedAt: new Date(),
      },
      {
        id: viewerSession.user.id,
        name: viewerSession.user.name,
        email: viewerSession.user.email!,
        role: "VIEWER",
        emailVerifiedAt: new Date(),
      },
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  try {
    vi.useRealTimers();
  } finally {
    await db.$disconnect();
  }
});

describe("Workstream 2 admin server-speed read models (PostgreSQL)", () => {
  it("admin.dashboardSummary matches consolidateSessionBlocks across mixed-case timestamp ties and counts active roster accurately", async () => {
    const now = new Date();
    const currentMonth = monthKey(now);
    const activeTerm = await db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      },
    });
    const pastTerm = await db.term.create({
      data: {
        schoolYear: "25-26",
        quarter: "Q4",
        name: "25-26 Q4",
        active: false,
      },
    });
    const [
      tutor,
      optedOutTutor,
      departedTutor,
      tuteeActive,
      tuteeUndatedActive,
      tuteeReinstatedPastActive,
      tuteeStalePastActive,
      tuteeIneligibleTutorPastActive,
      tuteeDepartedTutorPastActive,
      tuteeInactive,
      tuteePastInactive,
      tuteePending,
    ] = await Promise.all([
      db.tutor.create({
        data: { englishName: "Summary Tutor", status: "ACTIVE" },
      }),
      db.tutor.create({
        data: { englishName: "Opted Out Tutor", status: "OPTED_OUT" },
      }),
      db.tutor.create({
        data: {
          englishName: "Departed Tutor",
          status: "ACTIVE",
          user: {
            create: {
              email: "departed-summary-tutor@example.test",
              role: "TUTOR",
              schoolDeparture: {
                create: {
                  reason: "GRADUATED",
                  source: "PROGRAM_REFRESH",
                },
              },
            },
          },
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Active Tutee",
          status: "ACTIVE",
          intakeTermId: activeTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Undated Active Tutee",
          status: "ACTIVE",
          intakeTermId: null,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Reinstated Past Active Tutee",
          status: "ACTIVE",
          intakeTermId: pastTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Stale Past Active Tutee",
          status: "ACTIVE",
          intakeTermId: pastTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Ineligible Tutor Past Active Tutee",
          status: "ACTIVE",
          intakeTermId: pastTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Departed Tutor Past Active Tutee",
          status: "ACTIVE",
          intakeTermId: pastTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Inactive Tutee",
          status: "INACTIVE",
          intakeTermId: activeTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Historical Inactive Tutee",
          status: "INACTIVE",
          intakeTermId: pastTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Verified Pending Tutee",
          status: "PENDING",
          intakeTermId: activeTerm.id,
        },
      }),
    ]);

    // Create 1 active live pairing, 1 disbanded active-term pairing (0 tutees),
    // 1 superseded active-term pairing, and 1 past-term pairing.
    const livePairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        subject: "Calculus",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        tutees: {
          create: [
            { tuteeId: tuteeActive.id },
            { tuteeId: tuteeReinstatedPastActive.id },
          ],
        },
      },
    });
    const supersededPairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 960,
        tutees: {
          create: [
            { tuteeId: tuteeActive.id },
            { tuteeId: tuteeStalePastActive.id },
          ],
        },
      },
    });
    const replacementPairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        subject: "Physics",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: tuteeActive.id }] },
      },
    });
    await db.pairingExecutionSuccessor.create({
      data: {
        sourcePairingId: supersededPairing.id,
        targetPairingId: replacementPairing.id,
        receiptId: "w2-receipt-1",
        effectiveAt: now,
      },
    });
    await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        subject: "Empty Disbanded",
        dayOfWeek: 4,
        startMin: 900,
        endMin: 960,
      },
    });
    await db.pairing.create({
      data: {
        tutorId: optedOutTutor.id,
        termId: activeTerm.id,
        subject: "History",
        dayOfWeek: 4,
        startMin: 960,
        endMin: 1020,
        tutees: { create: [{ tuteeId: tuteeIneligibleTutorPastActive.id }] },
      },
    });
    await db.pairing.create({
      data: {
        tutorId: departedTutor.id,
        termId: activeTerm.id,
        subject: "Chemistry",
        dayOfWeek: 4,
        startMin: 1020,
        endMin: 1080,
        tutees: { create: [{ tuteeId: tuteeDepartedTutorPastActive.id }] },
      },
    });
    await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: pastTerm.id,
        subject: "Past Subject",
        dayOfWeek: 5,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: tuteeActive.id }] },
      },
    });

    // Seed 7 clearly newer blocks (including 1 merged 2-row block) plus 4
    // mixed-case IDs tied on exact (date, createdAt) straddling position 8.
    // PostgreSQL C/UTF-8 collation sorts "B-tie" < "D-tie" < "a-tie" < "c-tie",
    // whereas JavaScript localeCompare in consolidateSessionBlocks sorts
    // "a-tie" before "B-tie". RANK() must return all boundary ties so JS wins.
    const baseDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 15),
    );
    const sessionBase = {
      startMin: 900,
      endMin: 960,
      schoolYear: "26-27",
      quarter: "Q1" as const,
      durationMin: 60,
      shFactor: 1,
    };
    const mergedPrimaryId = "blk-01-primary";
    await db.session.create({
      data: {
        ...sessionBase,
        id: mergedPrimaryId,
        mergeGroupId: mergedPrimaryId,
        pairingId: livePairing.id,
        tutorId: tutor.id,
        date: new Date(baseDay.getTime() + 7 * 60_000),
        createdAt: new Date(baseDay.getTime() + 7 * 60_000),
        month: currentMonth,
        shCount: 1,
        tutees: { create: [{ tuteeId: tuteeActive.id }] },
      },
    });
    await db.session.create({
      data: {
        ...sessionBase,
        id: "blk-01-sibling",
        mergeGroupId: mergedPrimaryId,
        pairingId: livePairing.id,
        tutorId: tutor.id,
        date: new Date(baseDay.getTime() + 7 * 60_000),
        createdAt: new Date(baseDay.getTime() + 7 * 60_000 + 1000),
        month: currentMonth,
        shCount: 0,
        tutees: { create: [{ tuteeId: tuteePending.id }] },
      },
    });

    for (let i = 2; i <= 7; i++) {
      const ts = new Date(baseDay.getTime() + (8 - i) * 60_000);
      await db.session.create({
        data: {
          ...sessionBase,
          id: `blk-0${i}`,
          pairingId: livePairing.id,
          tutorId: tutor.id,
          date: ts,
          createdAt: ts,
          month: currentMonth,
          shCount: 1,
          tutees: { create: [{ tuteeId: tuteeActive.id }] },
        },
      });
    }

    const tieTs = new Date(baseDay.getTime() - 60_000);
    for (const tieId of ["B-tie", "D-tie", "a-tie", "c-tie"]) {
      await db.session.create({
        data: {
          ...sessionBase,
          id: tieId,
          pairingId: livePairing.id,
          tutorId: tutor.id,
          date: tieTs,
          createdAt: tieTs,
          month: currentMonth,
          shCount: 0.5,
          tutees: { create: [{ tuteeId: tuteeActive.id }] },
        },
      });
    }

    const summary = await callerFor(adminSession).admin.dashboardSummary();
    const viewerSummary = await callerFor(viewerSession).admin.dashboardSummary();

    expect(summary.pairingsCount).toBe(4); // livePairing + superseding Physics pairing + opted-out & departed tutors' populated pairings
    // Current active tutees include activeTerm intake + undated staff-created +
    // prior-term tutee with a surviving active-term pairing, and exclude
    // INACTIVE rows and prior-term ACTIVE rows only linked to superseded,
    // past-term, or ineligible-tutor pairings.
    expect(summary.activeTutees).toBe(3);
    expect("inactiveTutees" in summary).toBe(false);
    expect(summary.pendingTutees).toBe(1);
    expect(viewerSummary.pairingsCount).toBe(summary.pairingsCount);
    expect(viewerSummary.activeTutees).toBe(summary.activeTutees);
    expect(viewerSummary.pendingTutees).toBe(summary.pendingTutees);
    expect("inactiveTutees" in viewerSummary).toBe(false);

    const allMonthRows = await db.session.findMany({
      where: { month: currentMonth },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      select: {
        id: true,
        mergeGroupId: true,
        date: true,
        createdAt: true,
        tutorStatus: true,
        shCount: true,
        tutor: { select: { englishName: true } },
        pairing: { select: { subject: true } },
        tutees: {
          select: {
            tuteeId: true,
            tutee: { select: { englishName: true } },
          },
        },
      },
    });
    const expectedBlocks = consolidateSessionBlocks(allMonthRows).slice(0, 8);

    expect(summary.recentSessions.map((row) => row.id)).toEqual(
      expectedBlocks.map((row) => row.id),
    );
    expect(summary.recentSessions).toHaveLength(8);
    // Merged block includes both primary and sibling tutees.
    expect(
      summary.recentSessions[0]?.tutees.map((row) => row.tuteeId).sort(),
    ).toEqual([tuteeActive.id, tuteePending.id].sort());
    // Ensure inactive/historical rows were persisted without inflating activeTutees.
    expect(tuteeUndatedActive.id).toBeTruthy();
    expect(tuteeInactive.id).toBeTruthy();
    expect(tuteePastInactive.id).toBeTruthy();

    // When no term is active, pairingsCount drops to 0 and only undated ACTIVE
    // tutees remain counted.
    await db.term.update({
      where: { id: activeTerm.id },
      data: { active: false },
    });
    const noActiveTermSummary = await callerFor(
      adminSession,
    ).admin.dashboardSummary();
    expect(noActiveTermSummary.pairingsCount).toBe(0);
    expect(noActiveTermSummary.activeTutees).toBe(1);
    expect("inactiveTutees" in noActiveTermSummary).toBe(false);
  });

  it("admin.activityFeed enforces staff vs observer projection, server filtering, feature gating, and finalizeDueOptOuts", async () => {
    const now = new Date();
    const currentMonth = monthKey(now);
    const activeTerm = await db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      },
    });
    const subject = await db.subject.create({
      data: { name: "Physics", active: true },
    });
    const tutor = await db.tutor.create({
      data: { englishName: "Feed Tutor", status: "ACTIVE" },
    });
    const crewUser = await db.user.create({
      data: {
        id: "w2-crew-member",
        name: "Crew Member",
        username: "crewmember",
        email: "crew-member@example.test",
        role: "CREW",
        emailVerifiedAt: now,
      },
    });
    const tiedTime = new Date(now.getTime() - 3_600_000);

    // 1. Survey-linked pending tutee (verified via confirmed StudentSurvey).
    const linkedTutee = await db.tutee.create({
      data: {
        englishName: "Alpha Survey Linked",
        status: "PENDING",
        intakeTermId: activeTerm.id,
        firstChoiceId: subject.id,
        createdAt: tiedTime,
      },
    });
    await db.studentSurvey.create({
      data: {
        email: "linked@example.test",
        intakeTermId: activeTerm.id,
        payload: {
          englishName: "Alpha Survey Linked",
          email: "linked@example.test",
          firstChoiceId: subject.id,
          slotIds: [],
          agreed: true,
          policyRevision: "rev-1",
        },
        policyRevision: "rev-1",
        policySnapshot: { title: "Policy" },
        tokenHash: "w2-linked-survey-token",
        expiresAt: new Date(now.getTime() + 86_400_000),
        confirmedAt: now,
        state: "OPEN",
        tuteeId: linkedTutee.id,
      },
    });

    // 2. Two unlinked verified pending tutees tied on createdAt to verify
    // deterministic secondary ordering by englishName ASC.
    const unlinkedZ = await db.tutee.create({
      data: {
        englishName: "Zeta Unlinked",
        status: "PENDING",
        intakeTermId: activeTerm.id,
        firstChoiceId: subject.id,
        createdAt: tiedTime,
      },
    });
    const unlinkedB = await db.tutee.create({
      data: {
        englishName: "Beta Unlinked",
        status: "PENDING",
        intakeTermId: activeTerm.id,
        firstChoiceId: subject.id,
        createdAt: tiedTime,
      },
    });

    // 3. Invalidated pending tutee (excluded for both roles).
    const invalidTutee = await db.tutee.create({
      data: {
        englishName: "Invalid Pending",
        status: "PENDING",
        intakeTermId: activeTerm.id,
      },
    });
    await db.tuteeRequestInvalidity.create({
      data: {
        tuteeId: invalidTutee.id,
        invalidReason: "Duplicate",
        invalidatedAt: now,
        invalidatedById: adminSession.user.id,
        invalidatedByName: "W2 Admin",
      },
    });

    // 4. Unverified legacy pending tutee (email present, unverified owner).
    const unverifiedUser = await db.user.create({
      data: {
        id: "w2-unverified-student",
        name: "Unverified Legacy",
        email: "unverified-legacy@example.test",
        role: "STUDENT",
        emailVerifiedAt: null,
      },
    });
    await db.tutee.create({
      data: {
        englishName: "Unverified Legacy",
        email: "unverified-legacy@example.test",
        status: "PENDING",
        intakeTermId: activeTerm.id,
        user: { connect: { id: unverifiedUser.id } },
      },
    });

    // 5. Session flag (submission warning) + Disciplinary card + Crew queues.
    const activeTutee = await db.tutee.create({
      data: {
        englishName: "Active Flagged Tutee",
        status: "ACTIVE",
        intakeTermId: activeTerm.id,
      },
    });
    const pairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        subject: "Physics",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: activeTutee.id }] },
      },
    });
    const session = await db.session.create({
      data: {
        pairingId: pairing.id,
        tutorId: tutor.id,
        date: now,
        startMin: 900,
        endMin: 960,
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 60,
        shFactor: 1,
        month: currentMonth,
        shCount: 1,
      },
    });
    await db.sessionFlag.create({
      data: {
        sessionId: session.id,
        tutorId: tutor.id,
        expected: -1,
        observed: -1,
        decisionNote: "Private staff flag note",
      },
    });
    await db.disciplinaryCard.create({
      data: {
        tuteeId: activeTutee.id,
        color: "YELLOW",
        source: "TUTOR",
        reason: "Private staff card reason",
        reviewStatus: "PENDING",
      },
    });
    await db.crewApplication.create({
      data: {
        name: "Crew Applicant",
        email: "crew-app@example.test",
        gradeLevel: 11,
        status: "PENDING",
      },
    });
    await db.crewStatusRequest.create({
      data: {
        userId: crewUser.id,
        kind: "OPT_OUT",
        state: "PENDING",
        eligibleAt: new Date(now.getTime() + 86_400_000),
      },
    });

    // 6. Overdue + future voluntary opt-out requests to verify finalizeDueOptOuts.
    const optOutDueTutee = await db.tutee.create({
      data: {
        englishName: "Due OptOut Tutee",
        status: "ACTIVE",
        intakeTermId: activeTerm.id,
      },
    });
    const optOutPairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: optOutDueTutee.id }] },
      },
    });
    const optOutFutureTutee = await db.tutee.create({
      data: {
        englishName: "Future OptOut Tutee",
        status: "ACTIVE",
        intakeTermId: activeTerm.id,
      },
    });
    const overdueReq = await db.tuteeRemovalRequest.create({
      data: {
        tuteeId: optOutDueTutee.id,
        pairingId: optOutPairing.id,
        kind: "VOLUNTARY",
        state: "PENDING",
        requestedByTutorId: tutor.id,
        eligibleAt: new Date(now.getTime() - 60_000),
      },
    });
    const futureReq = await db.tuteeRemovalRequest.create({
      data: {
        tuteeId: optOutFutureTutee.id,
        kind: "VOLUNTARY",
        state: "PENDING",
        requestedByTutorId: tutor.id,
        eligibleAt: new Date(now.getTime() + 86_400_000),
      },
    });

    // Disable CREW and DISCIPLINE first.
    await db.programFeature.createMany({
      data: [
        { key: "CREW", enabled: false },
        { key: "DISCIPLINE", enabled: false },
      ],
    });

    const staffDisabled = await callerFor(adminSession).admin.activityFeed();
    expect(staffDisabled.elevated).toBe(true);
    expect(staffDisabled.features).toEqual({ CREW: false, DISCIPLINE: false });
    expect(staffDisabled.openCrewApps).toEqual([]);
    expect(staffDisabled.openCrewReqs).toEqual([]);
    expect(staffDisabled.pendingCards).toEqual([]);
    // Submission warnings stay visible even when CREW is disabled.
    expect(staffDisabled.openFlags).toHaveLength(1);
    expect(staffDisabled.openFlags[0]?.decisionNote).toBe(
      "Private staff flag note",
    );
    // Staff receives intakeRows for linked survey and excludes linkedTutee from pendingTutees.
    // Total matching count is 3 (1 confirmed survey + 2 unlinked verified pending tutees).
    expect(staffDisabled.summary?.matching).toBe(3);
    expect(staffDisabled.summary?.intakeRows).toHaveLength(1);
    expect(staffDisabled.pendingTutees.map((row) => row.id)).toEqual([
      unlinkedB.id,
      unlinkedZ.id,
    ]);
    // Overdue voluntary opt-out was auto-finalized before listing openTuteeRequests.
    expect(staffDisabled.openTuteeRequests.map((row) => row.id)).toEqual([
      futureReq.id,
    ]);
    const finalizedRow = await db.tuteeRemovalRequest.findUniqueOrThrow({
      where: { id: overdueReq.id },
      select: { state: true },
    });
    expect(finalizedRow.state).toBe("APPROVED");

    // Enable CREW and DISCIPLINE, then test both staff and observer projections.
    await db.programFeature.updateMany({
      where: { key: { in: ["CREW", "DISCIPLINE"] } },
      data: { enabled: true },
    });

    const [staffEnabled, observerEnabled] = await Promise.all([
      callerFor(adminSession).admin.activityFeed(),
      callerFor(viewerSession).admin.activityFeed(),
    ]);

    expect(staffEnabled.openCrewApps).toHaveLength(1);
    expect(staffEnabled.openCrewReqs).toHaveLength(1);
    expect(staffEnabled.pendingCards).toHaveLength(1);
    expect(staffEnabled.pendingCards[0]?.reason).toBe(
      "Private staff card reason",
    );

    // Observer: no staff summary, masked notes/reasons, AND retains survey-linked
    // pending tutee alongside unlinked ones in deterministic (createdAt, englishName) order.
    expect(observerEnabled.elevated).toBe(false);
    expect(observerEnabled.summary).toBeNull();
    expect(observerEnabled.pendingSignupCount).toBe(3);
    expect(observerEnabled.pendingTutees.map((row) => row.id)).toEqual([
      linkedTutee.id,
      unlinkedB.id,
      unlinkedZ.id,
    ]);
    expect(observerEnabled.openFlags[0]?.decisionNote).toBeNull();
    expect(observerEnabled.pendingCards[0]?.reason).toBeNull();
    expect(observerEnabled.openCrewApps).toHaveLength(1);
    expect(observerEnabled.openCrewReqs).toHaveLength(1);
  });

  it("admin.tutees({ scope: 'current' }) matches !isHistoricalTutee with and without an active term", async () => {
    const activeTerm = await db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      },
    });
    const pastTerm = await db.term.create({
      data: {
        schoolYear: "25-26",
        quarter: "Q4",
        name: "25-26 Q4",
        active: false,
      },
    });

    const seeded = await Promise.all([
      db.tutee.create({
        data: {
          englishName: "Active Current",
          status: "ACTIVE",
          intakeTermId: activeTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Pending Current",
          status: "PENDING",
          intakeTermId: activeTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Inactive Current",
          status: "INACTIVE",
          intakeTermId: activeTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Active Prior",
          status: "ACTIVE",
          intakeTermId: pastTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Pending Prior",
          status: "PENDING",
          intakeTermId: pastTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Inactive Prior",
          status: "INACTIVE",
          intakeTermId: pastTerm.id,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Active Undated",
          status: "ACTIVE",
          intakeTermId: null,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Pending Undated",
          status: "PENDING",
          intakeTermId: null,
        },
      }),
      db.tutee.create({
        data: {
          englishName: "Inactive Undated",
          status: "INACTIVE",
          intakeTermId: null,
        },
      }),
    ]);

    const admin = callerFor(adminSession);

    // Case 1: Active term present.
    const [allWithTerm, currentWithTerm] = await Promise.all([
      admin.admin.tutees({ scope: "all" }),
      admin.admin.tutees({ scope: "current" }),
    ]);
    const expectedWithTerm = allWithTerm
      .filter((row) => !row.historical)
      .map((row) => row.id);
    const parityHelperWithTerm = seeded
      .filter((row) => !isHistoricalTutee(row, activeTerm.id))
      .map((row) => row.id)
      .sort();

    expect(currentWithTerm.map((row) => row.id)).toEqual(expectedWithTerm);
    expect(currentWithTerm.map((row) => row.id).sort()).toEqual(
      parityHelperWithTerm,
    );
    expect(currentWithTerm.every((row) => !row.historical)).toBe(true);

    // Case 2: No active term present.
    await db.term.update({
      where: { id: activeTerm.id },
      data: { active: false },
    });
    const [allNoTerm, currentNoTerm] = await Promise.all([
      admin.admin.tutees({ scope: "all" }),
      admin.admin.tutees({ scope: "current" }),
    ]);
    const expectedNoTerm = allNoTerm
      .filter((row) => !row.historical)
      .map((row) => row.id);
    const parityHelperNoTerm = seeded
      .filter((row) => !isHistoricalTutee(row, null))
      .map((row) => row.id)
      .sort();

    expect(currentNoTerm.map((row) => row.id)).toEqual(expectedNoTerm);
    expect(currentNoTerm.map((row) => row.id).sort()).toEqual(
      parityHelperNoTerm,
    );
    expect(currentNoTerm).toHaveLength(2); // Active Undated + Pending Undated
  });

  it("admin.auditFilterOptions applies supervision scoping BEFORE SQL DISTINCT ON and preserves NULL operations", async () => {
    const userA = await db.user.create({
      data: {
        id: "w2-audit-user-a",
        name: "Actor A Current",
        email: "actor-a@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
    const userB = await db.user.create({
      data: {
        id: "w2-audit-user-b",
        name: "Supervision Only Actor",
        email: "actor-b@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });

    const t1 = new Date("2026-10-01T10:00:00.000Z");
    const t2 = new Date("2026-10-02T10:00:00.000Z");
    const t3 = new Date("2026-10-03T10:00:00.000Z");

    await db.auditLog.createMany({
      data: [
        // User A: older non-supervision entry + newer supervision entry.
        {
          userId: userA.id,
          userName: "Actor A Visible",
          operation: "admin.updateTutee",
          entity: "Tutee",
          action: "Updated tutee",
          createdAt: t1,
        },
        {
          userId: userA.id,
          userName: "Actor A Supervision",
          operation: "messaging.review",
          entity: "MessageModeration",
          action: "Reviewed direct message",
          createdAt: t2,
        },
        // User B: ONLY supervision entry.
        {
          userId: userB.id,
          userName: "Actor B Supervision",
          operation: "messaging.moderate",
          entity: "DirectMessage",
          action: "Moderated message",
          createdAt: t3,
        },
        // Deleted actor with older visible entry + newer supervision entry:
        // verifies WHERE executes BEFORE SELECT DISTINCT ON ("userId").
        {
          userId: "deleted-mixed-actor",
          userName: "Deleted Visible Name",
          operation: "admin.updateTutee",
          entity: "Tutee",
          action: "Older visible edit",
          createdAt: t1,
        },
        {
          userId: "deleted-mixed-actor",
          userName: "Deleted Supervision Secret",
          operation: "messaging.review",
          entity: "MessageModeration",
          action: "Newer supervision review",
          createdAt: t3,
        },
        // Legacy deleted actor with NULL operation.
        {
          userId: "deleted-legacy-actor",
          userName: "Legacy Null Op Actor",
          operation: null,
          entity: "Subject",
          action: "Legacy edit",
          createdAt: t1,
        },
      ],
    });

    const [adminOpts, coordOpts, viewerOpts] = await Promise.all([
      callerFor(adminSession).admin.auditFilterOptions(),
      callerFor(coordinatorSession).admin.auditFilterOptions(),
      callerFor(viewerSession).admin.auditFilterOptions(),
    ]);

    // Admin sees supervision operations & entities and newest name for deleted-mixed-actor.
    expect(adminOpts.operations).toContain("messaging.review");
    expect(adminOpts.operations).toContain("messaging.moderate");
    expect(adminOpts.entities).toContain("MessageModeration");
    expect(adminOpts.entities).toContain("DirectMessage");
    expect(
      adminOpts.users.find((u) => u.id === "deleted-mixed-actor")?.label,
    ).toBe("Deleted Supervision Secret");

    // Coordinator & Viewer must NOT see supervision operations or entities,
    // and deleted-mixed-actor must resolve to its older non-supervision name.
    for (const restricted of [coordOpts, viewerOpts]) {
      expect(restricted.operations).toEqual(["admin.updateTutee"]);
      expect(restricted.entities).toEqual(["Subject", "Tutee"]);
      expect(
        restricted.users.some((u) => u.id === "deleted-legacy-actor"),
      ).toBe(true);
      expect(
        restricted.users.find((u) => u.id === "deleted-mixed-actor")?.label,
      ).toBe("Deleted Visible Name");
    }

    // Viewer is masked and must NOT enumerate supervision-only userB.
    expect(viewerOpts.users.map((u) => u.id)).not.toContain(userB.id);
    // Actor A is still visible to viewer via their older non-supervision entry.
    expect(viewerOpts.users.map((u) => u.id)).toContain(userA.id);
  });

  it("admin.policyArchives supports includeBody: false and admin.policyArchiveBody fetches full markdown on demand", async () => {
    const archived = await db.policyArchive.create({
      data: {
        slug: "tutee-guidelines",
        locale: "en",
        title: "Tutee Guidelines",
        body: "# Full Archived Policy\n\nDetailed markdown content.",
        version: "2.1",
        archivedByName: "W2 Admin",
      },
    });

    const [withDefault, withoutBody, bodyByAdmin, bodyByViewer] =
      await Promise.all([
        callerFor(adminSession).admin.policyArchives(),
        callerFor(adminSession).admin.policyArchives({ includeBody: false }),
        callerFor(adminSession).admin.policyArchiveBody({ id: archived.id }),
        callerFor(viewerSession).admin.policyArchiveBody({ id: archived.id }),
      ]);

    expect(withDefault).toHaveLength(1);
    expect(withDefault[0]?.body).toBe(archived.body);

    expect(withoutBody).toHaveLength(1);
    expect(withoutBody[0]?.id).toBe(archived.id);
    expect(withoutBody[0]).not.toHaveProperty("body");

    expect(bodyByAdmin?.body).toBe(archived.body);
    expect(bodyByViewer?.body).toBe(archived.body);
  });
});

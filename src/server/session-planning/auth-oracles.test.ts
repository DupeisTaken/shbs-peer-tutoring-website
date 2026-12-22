import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { TRPCError } from "@trpc/server";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { currentPolicy } from "~/server/policy-acceptance";
import * as transactionHelpers from "~/server/transactions";
import {
  applyNewSessionSchedule,
  ensureSessionPlanningWindow,
  formalizeSeparateSessions,
  previewSessionLocation,
  proposeSession,
  proposeSessionCancellation,
  requestSeparateSession,
  respondSession,
  sessionAttendanceContext,
  suggestSessionTime,
} from ".";
import {
  cancelTuteeSessionExcuse,
  excuseTuteeSession,
} from "./tutee-excuse";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const NOW = new Date("2026-10-26T00:00:00Z"); // Mon 2026-10-26 08:00 Asia/Shanghai

const victimTutor = { id: "oracle-victim-tutor-user", tutorId: "oracle-victim-tutor" };
const victimOne = { id: "oracle-victim-one-user" };
const victimTwo = { id: "oracle-victim-two-user" };
const attackerTutor = { id: "oracle-attacker-tutor-user", tutorId: "oracle-attacker-tutor" };
const attackerTutee = { id: "oracle-attacker-tutee-user" };

type ProbeResult = {
  code: string;
  message: string;
  locks: string[];
};

async function captureProbe(
  acquiredLocks: string[],
  work: () => Promise<unknown>,
): Promise<ProbeResult> {
  acquiredLocks.length = 0;
  try {
    await work();
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    const trpc = error as TRPCError;
    return {
      code: trpc.code,
      message: trpc.message,
      locks: [...acquiredLocks],
    };
  }
  throw new Error("Expected unauthorized probe to reject with TRPCError");
}

describe("Issue #1458: uniform pre-auth oracle protection across session-planning and tutee-excuse", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await resetTestDatabase(db);
    await db.programSettings.create({ data: { timeZone: "Asia/Shanghai" } });
    await db.term.create({
      data: {
        id: "oracle-term",
        name: "Synthetic Oracle Term",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
        startDate: new Date("2026-10-01T00:00:00Z"),
        endDate: new Date("2026-12-01T00:00:00Z"),
      },
    });
    await db.tutor.createMany({
      data: [
        { id: victimTutor.tutorId, englishName: "Victim Tutor", status: "ACTIVE" },
        { id: attackerTutor.tutorId, englishName: "Attacker Tutor", status: "ACTIVE" },
      ],
    });
    await db.tutee.createMany({
      data: [
        { id: "oracle-victim-one", englishName: "Victim One", status: "ACTIVE" },
        { id: "oracle-victim-two", englishName: "Victim Two", status: "ACTIVE" },
        { id: "oracle-attacker-tutee", englishName: "Attacker Tutee", status: "ACTIVE" },
      ],
    });
    await db.user.createMany({
      data: [
        {
          id: victimTutor.id,
          email: "oracle-victim-tutor@example.test",
          tutorId: victimTutor.tutorId,
          role: "TUTOR",
          emailVerifiedAt: NOW,
        },
        {
          id: victimOne.id,
          email: "oracle-victim-one@example.test",
          studentId: "oracle-victim-one",
          tuteeMember: true,
          emailVerifiedAt: NOW,
        },
        {
          id: victimTwo.id,
          email: "oracle-victim-two@example.test",
          studentId: "oracle-victim-two",
          tuteeMember: true,
          emailVerifiedAt: NOW,
        },
        {
          id: attackerTutor.id,
          email: "oracle-attacker-tutor@example.test",
          tutorId: attackerTutor.tutorId,
          role: "TUTOR",
          emailVerifiedAt: NOW,
        },
        {
          id: attackerTutee.id,
          email: "oracle-attacker-tutee@example.test",
          studentId: "oracle-attacker-tutee",
          tuteeMember: true,
          emailVerifiedAt: NOW,
        },
      ],
    });
    await db.policyDocument.createMany({
      data: [
        {
          slug: "tutor-policy",
          locale: "en",
          title: "Tutor Policy",
          body: "Synthetic tutor rules",
          version: "1",
        },
        {
          slug: "tutee-policy",
          locale: "en",
          title: "Tutee Policy",
          body: "Synthetic tutee rules",
          version: "1",
        },
      ],
    });
    const [tutorPolicy, tuteePolicy] = await Promise.all([
      currentPolicy(db, "tutor-policy"),
      currentPolicy(db, "tutee-policy"),
    ]);
    await db.policyAcceptance.createMany({
      data: [
        {
          userId: victimTutor.id,
          slug: "tutor-policy",
          revision: tutorPolicy.revision,
          snapshot: tutorPolicy.documents,
          signature: "Victim Tutor",
        },
        {
          userId: attackerTutor.id,
          slug: "tutor-policy",
          revision: tutorPolicy.revision,
          snapshot: tutorPolicy.documents,
          signature: "Attacker Tutor",
        },
        {
          userId: victimOne.id,
          slug: "tutee-policy",
          revision: tuteePolicy.revision,
          snapshot: tuteePolicy.documents,
          signature: "Victim One",
        },
        {
          userId: victimTwo.id,
          slug: "tutee-policy",
          revision: tuteePolicy.revision,
          snapshot: tuteePolicy.documents,
          signature: "Victim Two",
        },
        {
          userId: attackerTutee.id,
          slug: "tutee-policy",
          revision: tuteePolicy.revision,
          snapshot: tuteePolicy.documents,
          signature: "Attacker Tutee",
        },
      ],
    });
    await db.pairing.create({
      data: {
        id: "oracle-victim-pairing",
        tutorId: victimTutor.tutorId,
        termId: "oracle-term",
        subject: "Math",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomMode: "NONE",
        tutees: {
          create: [
            { tuteeId: "oracle-victim-one" },
            { tuteeId: "oracle-victim-two" },
          ],
        },
      },
    });
    await db.pairing.create({
      data: {
        id: "oracle-attacker-pairing",
        tutorId: attackerTutor.tutorId,
        termId: "oracle-term",
        subject: "Physics",
        dayOfWeek: 3,
        startMin: 960,
        endMin: 1005,
        scheduleConfirmed: true,
        roomMode: "NONE",
        tutees: {
          create: [{ tuteeId: "oracle-attacker-tutee" }],
        },
      },
    });
    await ensureSessionPlanningWindow(db, NOW);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("returns identical error codes, messages, and zero advisory locks for nonexistent vs foreign targets across suggestSessionTime, previewSessionLocation, respondSession, requestSeparateSession, excuseTuteeSession, and cancelTuteeSessionExcuse", async () => {
    const acquiredLocks: string[] = [];
    const realLockEntity = transactionHelpers.lockEntity;
    vi.spyOn(transactionHelpers, "lockEntity").mockImplementation(
      async (tx, key) => {
        acquiredLocks.push(key);
        return realLockEntity(tx, key);
      },
    );

    const victimCohorts = await db.sessionPlanCohort.findMany({
      where: { plan: { tutorId: victimTutor.tutorId } },
      orderBy: { date: "asc" },
    });
    expect(victimCohorts.length).toBeGreaterThanOrEqual(2);
    const victimTodayCohort = victimCohorts[0]!; // 2026-10-26
    const victimFutureCohort = victimCohorts[1]!; // 2026-11-02

    const attackerCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-04", plan: { tutorId: attackerTutor.tutorId } },
    });

    // Create a real pending group request on victim's cohort + a real pending request on attacker's cohort
    const victimProposal = await proposeSession(db, victimTutor, {
      cohortId: victimFutureCohort.id,
      expectedVersion: victimFutureCohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      date: "2026-11-03",
      startMin: 900,
      online: true,
    });
    const victimRequest = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: victimProposal.id },
      include: { offers: true },
    });

    const attackerProposal = await proposeSession(db, attackerTutor, {
      cohortId: attackerCohort.id,
      expectedVersion: attackerCohort.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "RESCHEDULE",
      tuteeId: "oracle-attacker-tutee",
      date: "2026-11-05",
      startMin: 960,
      online: true,
    });
    const attackerRequest = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: attackerProposal.id },
    });

    // Create a real excuse on victim's future cohort so cancelTuteeSessionExcuse also probes an active excuse
    const victimExcuse = await excuseTuteeSession(
      db,
      victimOne,
      {
        cohortId: victimFutureCohort.id,
        reason: "Doctor appointment",
        expectedCohortVersion: victimFutureCohort.version,
        expectedExcuseVersion: null,
      },
      NOW,
    );
    const victimFutureAfterExcuse = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: victimFutureCohort.id },
    });

    // Prepare distinct live-state variants on separate victim cohorts:
    // 1) Normal SCHEDULED (victimFutureAfterExcuse)
    // 2) Started cohort (startsAt <= now)
    const startedCohort = await db.sessionPlanCohort.create({
      data: {
        planId: victimTodayCohort.planId,
        date: "2026-10-25",
        startMin: 900,
        endMin: 945,
        startsAt: new Date("2026-10-25T07:00:00Z"),
        endsAt: new Date("2026-10-25T07:45:00Z"),
        online: true,
        status: "SCHEDULED",
        version: 4,
      },
    });
    // 3) CANCELLED cohort
    const cancelledCohort = await db.sessionPlanCohort.create({
      data: {
        planId: victimTodayCohort.planId,
        date: "2026-11-06",
        startMin: 900,
        endMin: 945,
        startsAt: new Date("2026-11-06T07:00:00Z"),
        endsAt: new Date("2026-11-06T07:45:00Z"),
        online: true,
        status: "CANCELLED",
        version: 5,
      },
    });
    // 4) RECORDED cohort
    const recordedCohort = await db.sessionPlanCohort.create({
      data: {
        planId: victimTodayCohort.planId,
        date: "2026-11-07",
        startMin: 900,
        endMin: 945,
        startsAt: new Date("2026-11-07T07:00:00Z"),
        endsAt: new Date("2026-11-07T07:45:00Z"),
        online: true,
        status: "RECORDED",
        version: 6,
      },
    });
    // 5) Refresh-suppressed cohort
    const suppressedCohort = await db.sessionPlanCohort.create({
      data: {
        planId: victimTodayCohort.planId,
        date: "2026-11-08",
        startMin: 900,
        endMin: 945,
        startsAt: new Date("2026-11-08T07:00:00Z"),
        endsAt: new Date("2026-11-08T07:45:00Z"),
        online: true,
        status: "SCHEDULED",
        refreshSuppressed: true,
        version: 7,
      },
    });

    const nonexistentId = "oracle-does-not-exist";

    // --- 1. suggestSessionTime ---
    // Unrelated tutee AND unrelated tutor must see identical FORBIDDEN + 0 locks across
    // nonexistent, scheduled (exact + stale version), started, cancelled, recorded, and suppressed cohorts.
    const suggestScenarios = [
      { cohortId: nonexistentId, expectedVersion: 1 },
      { cohortId: victimFutureAfterExcuse.id, expectedVersion: victimFutureAfterExcuse.version },
      { cohortId: victimFutureAfterExcuse.id, expectedVersion: 999 }, // stale version
      { cohortId: startedCohort.id, expectedVersion: startedCohort.version },
      { cohortId: cancelledCohort.id, expectedVersion: cancelledCohort.version },
      { cohortId: recordedCohort.id, expectedVersion: recordedCohort.version },
      { cohortId: suppressedCohort.id, expectedVersion: suppressedCohort.version },
    ];
    for (const caller of [attackerTutee, attackerTutor]) {
      const baseline = await captureProbe(acquiredLocks, () =>
        suggestSessionTime(db, caller, {
          cohortId: nonexistentId,
          expectedVersion: 1,
          clientKey: randomUUID(),
          date: "2026-11-04",
          startMin: 1020,
          online: true,
        }),
      );
      expect(baseline).toEqual({
        code: "FORBIDDEN",
        message: "Only this session's tutee can suggest a change.",
        locks: [],
      });
      for (const scenario of suggestScenarios) {
        const probe = await captureProbe(acquiredLocks, () =>
          suggestSessionTime(db, caller, {
            cohortId: scenario.cohortId,
            expectedVersion: scenario.expectedVersion,
            clientKey: randomUUID(),
            date: "2026-11-04",
            startMin: 1020,
            online: true,
          }),
        );
        expect(probe).toEqual(baseline);
      }
    }

    // Authorized tutee on their own cohort with stale version still receives CONFLICT.
    await expect(
      suggestSessionTime(db, victimOne, {
        cohortId: victimFutureAfterExcuse.id,
        expectedVersion: victimFutureAfterExcuse.version + 10,
        clientKey: randomUUID(),
        date: "2026-11-04",
        startMin: 1020,
        online: true,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The session changed. Reload before continuing.",
    });

    // --- 2. previewSessionLocation (propose, suggest, alternative) ---
    for (const caller of [attackerTutee, attackerTutor]) {
      // mode: "propose"
      const proposeBaseline = await captureProbe(acquiredLocks, () =>
        previewSessionLocation(db, caller, {
          mode: "propose",
          cohortId: nonexistentId,
          expectedVersion: 1,
          scope: "ALL",
          kind: "RESCHEDULE",
          date: "2026-11-04",
          startMin: 1020,
          online: true,
        }),
      );
      expect(proposeBaseline).toEqual({
        code: "FORBIDDEN",
        message: "Only this active tutor can file the formal request.",
        locks: [],
      });
      for (const scenario of suggestScenarios) {
        const probe = await captureProbe(acquiredLocks, () =>
          previewSessionLocation(db, caller, {
            mode: "propose",
            cohortId: scenario.cohortId,
            expectedVersion: scenario.expectedVersion,
            scope: "ALL",
            kind: "RESCHEDULE",
            date: "2026-11-04",
            startMin: 1020,
            online: true,
          }),
        );
        expect(probe).toEqual(proposeBaseline);
      }

      // mode: "suggest"
      const suggestPreviewBaseline = await captureProbe(acquiredLocks, () =>
        previewSessionLocation(db, caller, {
          mode: "suggest",
          cohortId: nonexistentId,
          expectedVersion: 1,
          scope: "ONE",
          kind: "RESCHEDULE",
          date: "2026-11-04",
          startMin: 1020,
          online: true,
        }),
      );
      expect(suggestPreviewBaseline).toEqual({
        code: "FORBIDDEN",
        message: "Only this session's tutee can suggest a change.",
        locks: [],
      });
      for (const scenario of suggestScenarios) {
        const probe = await captureProbe(acquiredLocks, () =>
          previewSessionLocation(db, caller, {
            mode: "suggest",
            cohortId: scenario.cohortId,
            expectedVersion: scenario.expectedVersion,
            scope: "ONE",
            kind: "RESCHEDULE",
            date: "2026-11-04",
            startMin: 1020,
            online: true,
          }),
        );
        expect(probe).toEqual(suggestPreviewBaseline);
      }

      // mode: "alternative"
      const altBaseline = await captureProbe(acquiredLocks, () =>
        previewSessionLocation(db, caller, {
          mode: "alternative",
          cohortId: nonexistentId,
          expectedVersion: 1,
          scope: "ALL",
          kind: "RESCHEDULE",
          requestId: nonexistentId,
          requestVersion: 1,
          offerId: nonexistentId,
          date: "2026-11-04",
          startMin: 1020,
          online: true,
        }),
      );
      expect(altBaseline).toEqual({
        code: "FORBIDDEN",
        message: "This request does not belong to your session.",
        locks: [],
      });
      for (const combo of [
        { cohortId: victimFutureAfterExcuse.id, requestId: nonexistentId },
        { cohortId: nonexistentId, requestId: victimRequest.id },
        { cohortId: victimFutureAfterExcuse.id, requestId: victimRequest.id },
        { cohortId: attackerCohort.id, requestId: victimRequest.id },
      ]) {
        const probe = await captureProbe(acquiredLocks, () =>
          previewSessionLocation(db, caller, {
            mode: "alternative",
            cohortId: combo.cohortId,
            expectedVersion: 999,
            scope: "ALL",
            kind: "RESCHEDULE",
            requestId: combo.requestId,
            requestVersion: victimRequest.version,
            offerId: victimRequest.currentOfferId!,
            date: "2026-11-04",
            startMin: 1020,
            online: true,
          }),
        );
        expect(probe).toEqual(altBaseline);
      }
    }

    // Attacker passing their OWN requestId with nonexistent vs victim cohortId must NOT distinguish cohort existence!
    const mismatchNonexistent = await captureProbe(acquiredLocks, () =>
      previewSessionLocation(db, attackerTutee, {
        mode: "alternative",
        cohortId: nonexistentId,
        expectedVersion: 1,
        scope: "ONE",
        kind: "RESCHEDULE",
        requestId: attackerRequest.id,
        requestVersion: attackerRequest.version,
        offerId: attackerRequest.currentOfferId!,
        date: "2026-11-06",
        startMin: 1020,
        online: true,
      }),
    );
    const mismatchVictim = await captureProbe(acquiredLocks, () =>
      previewSessionLocation(db, attackerTutee, {
        mode: "alternative",
        cohortId: victimFutureAfterExcuse.id,
        expectedVersion: 1,
        scope: "ONE",
        kind: "RESCHEDULE",
        requestId: attackerRequest.id,
        requestVersion: attackerRequest.version,
        offerId: attackerRequest.currentOfferId!,
        date: "2026-11-06",
        startMin: 1020,
        online: true,
      }),
    );
    expect(mismatchVictim).toEqual(mismatchNonexistent);
    expect(mismatchNonexistent).toEqual({
      code: "CONFLICT",
      message: "This offer is no longer available for a counteroffer.",
      locks: [],
    });

    // --- 3. respondSession ---
    for (const caller of [attackerTutee, attackerTutor]) {
      const respondBaseline = await captureProbe(acquiredLocks, () =>
        respondSession(db, caller, {
          requestId: nonexistentId,
          offerId: nonexistentId,
          expectedVersion: 1,
          clientKey: randomUUID(),
          decision: "ACCEPT",
        }),
      );
      expect(respondBaseline).toEqual({
        code: "FORBIDDEN",
        message: "This request does not belong to your session.",
        locks: [],
      });
      for (const reqProbe of [
        {
          requestId: victimRequest.id,
          offerId: victimRequest.currentOfferId!,
          expectedVersion: victimRequest.version,
        },
        {
          requestId: victimRequest.id,
          offerId: nonexistentId,
          expectedVersion: 999,
        },
      ]) {
        const probe = await captureProbe(acquiredLocks, () =>
          respondSession(db, caller, {
            ...reqProbe,
            clientKey: randomUUID(),
            decision: "ACCEPT",
          }),
        );
        expect(probe).toEqual(respondBaseline);
      }
    }

    // --- 4. requestSeparateSession ---
    for (const caller of [attackerTutee, attackerTutor]) {
      const splitBaseline = await captureProbe(acquiredLocks, () =>
        requestSeparateSession(db, caller, {
          requestId: nonexistentId,
          expectedVersion: 1,
          clientKey: randomUUID(),
        }),
      );
      expect(splitBaseline).toEqual({
        code: "FORBIDDEN",
        message: "This request does not belong to your session.",
        locks: [],
      });
      for (const expectedVersion of [victimRequest.version, 999]) {
        const probe = await captureProbe(acquiredLocks, () =>
          requestSeparateSession(db, caller, {
            requestId: victimRequest.id,
            expectedVersion,
            clientKey: randomUUID(),
          }),
        );
        expect(probe).toEqual(splitBaseline);
      }
    }

    // --- 5. excuseTuteeSession & 6. cancelTuteeSessionExcuse (real PostgreSQL) ---
    const excuseBaseline = await captureProbe(acquiredLocks, () =>
      excuseTuteeSession(
        db,
        attackerTutee,
        {
          cohortId: nonexistentId,
          reason: "Probe",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        NOW,
      ),
    );
    expect(excuseBaseline).toEqual({
      code: "NOT_FOUND",
      message: "Scheduled session not found.",
      locks: [],
    });
    for (const scenario of suggestScenarios) {
      const probe = await captureProbe(acquiredLocks, () =>
        excuseTuteeSession(
          db,
          attackerTutee,
          {
            cohortId: scenario.cohortId,
            reason: "Probe",
            expectedCohortVersion: scenario.expectedVersion,
            expectedExcuseVersion: null,
          },
          NOW,
        ),
      );
      expect(probe).toEqual(excuseBaseline);
    }

    const cancelBaseline = await captureProbe(acquiredLocks, () =>
      cancelTuteeSessionExcuse(
        db,
        attackerTutee,
        {
          cohortId: nonexistentId,
          expectedCohortVersion: 1,
          expectedExcuseVersion: 1,
        },
        NOW,
      ),
    );
    expect(cancelBaseline).toEqual({
      code: "NOT_FOUND",
      message: "Scheduled session not found.",
      locks: [],
    });
    for (const scenario of suggestScenarios) {
      const probe = await captureProbe(acquiredLocks, () =>
        cancelTuteeSessionExcuse(
          db,
          attackerTutee,
          {
            cohortId: scenario.cohortId,
            expectedCohortVersion: scenario.expectedVersion,
            expectedExcuseVersion: victimExcuse.version,
          },
          NOW,
        ),
      );
      expect(probe).toEqual(cancelBaseline);
    }

    // --- 7. Sibling tutor-scoped procedures (proposeSession, proposeSessionCancellation, formalizeSeparateSessions, applyNewSessionSchedule, sessionAttendanceContext) ---
    const expectedTutorForbidden = {
      code: "FORBIDDEN",
      message: "Only this active tutor can file the formal request.",
      locks: [],
    };
    for (const cohortId of [nonexistentId, victimFutureAfterExcuse.id, cancelledCohort.id]) {
      expect(
        await captureProbe(acquiredLocks, () =>
          proposeSession(db, attackerTutor, {
            cohortId,
            expectedVersion: 999,
            clientKey: randomUUID(),
            scope: "ALL",
            kind: "RESCHEDULE",
            date: "2026-11-04",
            startMin: 1020,
            online: true,
          }),
        ),
      ).toEqual(expectedTutorForbidden);

      expect(
        await captureProbe(acquiredLocks, () =>
          proposeSessionCancellation(db, attackerTutor, {
            cohortId,
            expectedVersion: 999,
            clientKey: randomUUID(),
            scope: "ALL",
          }),
        ),
      ).toEqual(expectedTutorForbidden);

      expect(
        await captureProbe(acquiredLocks, () =>
          applyNewSessionSchedule(
            db,
            attackerTutor,
            {
              cohortId,
              expectedVersion: 999,
              clientKey: randomUUID(),
            },
            NOW,
          ),
        ),
      ).toEqual(expectedTutorForbidden);

      expect(
        await captureProbe(acquiredLocks, () =>
          db.$transaction((tx) =>
            sessionAttendanceContext(tx, attackerTutor, cohortId, 999, NOW),
          ),
        ),
      ).toEqual(expectedTutorForbidden);
    }

    for (const requestId of [nonexistentId, victimRequest.id]) {
      expect(
        await captureProbe(acquiredLocks, () =>
          formalizeSeparateSessions(db, attackerTutor, {
            requestId,
            expectedVersion: 999,
            clientKey: randomUUID(),
          }),
        ),
      ).toEqual(expectedTutorForbidden);
    }

    // Foreign suggestionId vs nonexistent suggestionId in proposeSession must not leak existence!
    const victimSuggestion = await suggestSessionTime(db, victimOne, {
      cohortId: victimFutureAfterExcuse.id,
      expectedVersion: victimFutureAfterExcuse.version,
      clientKey: randomUUID(),
      date: "2026-11-04",
      startMin: 1020,
      online: true,
    });
    const attackerFreshCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-10-28", plan: { tutorId: attackerTutor.tutorId } },
    });
    const nonexistentSuggestionProbe = await captureProbe(acquiredLocks, () =>
      proposeSession(db, attackerTutor, {
        cohortId: attackerFreshCohort.id,
        expectedVersion: attackerFreshCohort.version,
        clientKey: randomUUID(),
        scope: "ONE",
        kind: "RESCHEDULE",
        tuteeId: "oracle-attacker-tutee",
        suggestionId: nonexistentId,
        date: "2026-10-29",
        startMin: 960,
        online: true,
      }),
    );
    const foreignSuggestionProbe = await captureProbe(acquiredLocks, () =>
      proposeSession(db, attackerTutor, {
        cohortId: attackerFreshCohort.id,
        expectedVersion: attackerFreshCohort.version,
        clientKey: randomUUID(),
        scope: "ONE",
        kind: "RESCHEDULE",
        tuteeId: "oracle-attacker-tutee",
        suggestionId: victimSuggestion.id,
        date: "2026-10-29",
        startMin: 960,
        online: true,
      }),
    );
    expect(foreignSuggestionProbe.code).toBe("CONFLICT");
    expect(foreignSuggestionProbe.message).toBe(nonexistentSuggestionProbe.message);
    expect(nonexistentSuggestionProbe.message).toBe("The suggestion no longer exists.");

    // --- 8. Reused clientKey with mismatched foreign payload rejects pre-lock with CONFLICT and 0 locks, while exact replay still succeeds ---
    const attackerSuggestKey = randomUUID();
    const attackerSuggestInput = {
      cohortId: attackerFreshCohort.id,
      expectedVersion: attackerFreshCohort.version,
      clientKey: attackerSuggestKey,
      date: "2026-10-29",
      startMin: 1020,
      online: true,
    };
    const createdSuggestion = await suggestSessionTime(
      db,
      attackerTutee,
      attackerSuggestInput,
    );
    // Exact replay returns the cached receipt cleanly
    expect(
      await suggestSessionTime(db, attackerTutee, attackerSuggestInput),
    ).toEqual(createdSuggestion);

    // Reusing the same clientKey with a mismatched/foreign payload across procedures
    // must fail closed with CONFLICT and ZERO advisory locks acquired!
    const expectedReceiptConflict = {
      code: "CONFLICT",
      message: "This request key was already used with different choices.",
      locks: [],
    };
    expect(
      await captureProbe(acquiredLocks, () =>
        suggestSessionTime(db, attackerTutee, {
          cohortId: victimFutureAfterExcuse.id,
          expectedVersion: victimFutureAfterExcuse.version,
          clientKey: attackerSuggestKey,
          date: "2026-11-04",
          startMin: 1020,
          online: true,
        }),
      ),
    ).toEqual(expectedReceiptConflict);
    expect(
      await captureProbe(acquiredLocks, () =>
        respondSession(db, attackerTutee, {
          requestId: victimRequest.id,
          offerId: victimRequest.currentOfferId!,
          expectedVersion: victimRequest.version,
          clientKey: attackerSuggestKey,
          decision: "ACCEPT",
        }),
      ),
    ).toEqual(expectedReceiptConflict);
    expect(
      await captureProbe(acquiredLocks, () =>
        requestSeparateSession(db, attackerTutee, {
          requestId: victimRequest.id,
          expectedVersion: victimRequest.version,
          clientKey: attackerSuggestKey,
        }),
      ),
    ).toEqual(expectedReceiptConflict);

    // --- 9. Ineligible (VIEWER) and school-departed actors probing sessionAttendanceContext ---
    // Must fail via actorAccount BEFORE cohort lookup, returning identical code/message and 0 locks
    // for nonexistent vs foreign cohortId.
    const viewerUser = { id: "oracle-viewer-user", tutorId: null };
    const departedUser = { id: "oracle-departed-user", tutorId: attackerTutor.tutorId };
    await db.user.createMany({
      data: [
        {
          id: viewerUser.id,
          email: "oracle-viewer@example.test",
          role: "VIEWER",
          emailVerifiedAt: NOW,
        },
        {
          id: departedUser.id,
          email: "oracle-departed@example.test",
          role: "TUTOR",
          emailVerifiedAt: NOW,
        },
      ],
    });
    await db.schoolDeparture.create({
      data: {
        userId: departedUser.id,
        reason: "TRANSFERRED",
        source: "HEAD",
      },
    });

    for (const ineligibleActor of [viewerUser, departedUser]) {
      const missingProbe = await captureProbe(acquiredLocks, () =>
        db.$transaction((tx) =>
          sessionAttendanceContext(tx, ineligibleActor, nonexistentId, 1, NOW),
        ),
      );
      const foreignProbe = await captureProbe(acquiredLocks, () =>
        db.$transaction((tx) =>
          sessionAttendanceContext(
            tx,
            ineligibleActor,
            victimFutureAfterExcuse.id,
            victimFutureAfterExcuse.version,
            NOW,
          ),
        ),
      );
      expect(missingProbe.code).toBe("FORBIDDEN");
      expect(missingProbe.locks).toEqual([]);
      expect(foreignProbe).toEqual(missingProbe);
    }
  });
});

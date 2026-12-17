import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { auditActorScope } from "~/server/db-scope";
import { lockEntity } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import {
  finalizeDueOptOuts,
  syncPunishmentRemoval,
} from "./removal";
import { correctionParticipantState } from "~/server/recovery/adapters/correction-state";
import { resetTestDatabase } from "~/test/db-reset";

const headCaller = () =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: "head-user", name: "Head User", email: "head@example.test" },
      role: "HEAD",
      tutorId: null,
      expires: "2099-01-01",
    },
  });

const tutorCaller = (userId = "tutor-user", tutorId = "tutor-1") =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: userId, name: "Tutor User", email: "tutor@example.test" },
      role: "TUTOR",
      tutorId,
      expires: "2099-01-01",
    },
  });

async function resetDb() {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
}

async function seedBase() {
  const term = await db.term.create({
    data: {
      id: "term-1",
      schoolYear: "2026-27",
      quarter: "Q1",
      name: "2026-27 Q1",
      active: true,
    },
  });
  await db.programFeature.upsert({
    where: { key: "DISCIPLINE" },
    create: { key: "DISCIPLINE", enabled: true },
    update: { enabled: true },
  });
  await db.tutor.create({
    data: {
      id: "tutor-1",
      englishName: "Synthetic Tutor",
      status: "ACTIVE",
    },
  });
  await db.user.createMany({
    data: [
      { emailVerifiedAt: new Date(),
        id: "head-user",
        name: "Head User",
        email: "head@example.test",
        role: "HEAD",
      },
      { emailVerifiedAt: new Date(),
        id: "tutor-user",
        name: "Tutor User",
        email: "tutor@example.test",
        role: "TUTOR",
        tutorId: "tutor-1",
      },
    ],
  });
  const tutee = await db.tutee.create({
    data: {
      id: "tutee-1",
      englishName: "Synthetic Learner",
      status: "ACTIVE",
      intakeTermId: term.id,
      notes: "Initial roster note",
    },
  });
  const pairing = await db.pairing.create({
    data: {
      id: "pairing-1",
      tutorId: "tutor-1",
      termId: term.id,
      subject: "Mathematics",
      dayOfWeek: 1,
      startMin: 540,
      endMin: 585,
      scheduleConfirmed: true,
      tutees: { create: { tuteeId: tutee.id } },
    },
  });
  return { term, tutee, pairing };
}

async function createDueVoluntaryRequest(id = "cvoluntaryreq000000000001") {
  return db.tuteeRemovalRequest.create({
    data: {
      id,
      tuteeId: "tutee-1",
      kind: "VOLUNTARY",
      state: "PENDING",
      pairingId: "pairing-1",
      requestedByTutorId: "tutor-1",
      eligibleAt: new Date(Date.now() - 60_000),
    },
  });
}

async function applyPunishmentRemoval() {
  const card1 = await db.disciplinaryCard.create({
    data: { tuteeId: "tutee-1", color: "RED", reviewStatus: "VALID" },
  });
  const card2 = await db.disciplinaryCard.create({
    data: { tuteeId: "tutee-1", color: "RED", reviewStatus: "VALID" },
  });
  const result = await auditActorScope.run(
    { id: "head-user", name: "Head User", role: "HEAD" },
    () => syncPunishmentRemoval(db, "tutee-1"),
  );
  expect(result).toEqual({ removed: true });
  return { card1, card2 };
}

beforeEach(async () => {
  await resetDb();
  await seedBase();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("#619 voluntary removal finalization vs recall and staff cancellation", () => {
  it("serializes recall ahead of finalization so finalization never overwrites RECALLED or removes the tutee", async () => {
    const req = await createDueVoluntaryRequest();
    let releaseHolder!: () => void;
    let holderAcquired!: () => void;
    const holderReady = new Promise<void>((r) => {
      holderAcquired = r;
    });
    const holderDone = new Promise<void>((r) => {
      releaseHolder = r;
    });

    // Hold the tutee fence while starting finalization, then commit recall before releasing.
    const holder = db.$transaction(async (tx) => {
      await lockEntity(tx, "tutee:tutee-1");
      holderAcquired();
      await holderDone;
    });
    await holderReady;

    // Recall waits behind the shared fences; release the holder so recall and finalization race cleanly.
    const recallPromise = tutorCaller().tutor.recallTuteeRemoval({
      requestId: req.id,
    });
    await new Promise((r) => setTimeout(r, 40));
    const finalizePromise = finalizeDueOptOuts(db);
    await new Promise((r) => setTimeout(r, 40));
    releaseHolder();
    await holder;

    const [recallOutcome, finalizeOutcome] = await Promise.allSettled([
      recallPromise,
      finalizePromise,
    ]);
    const finalReq = await db.tuteeRemovalRequest.findUniqueOrThrow({
      where: { id: req.id },
    });
    const finalTutee = await db.tutee.findUniqueOrThrow({
      where: { id: "tutee-1" },
    });
    const linkCount = await db.pairingTutee.count({
      where: { tuteeId: "tutee-1" },
    });

    // Exactly one winner: either recall won (RECALLED + ACTIVE + link intact) or finalization won (APPROVED + INACTIVE + link removed).
    if (recallOutcome.status === "fulfilled") {
      expect(recallOutcome.value).toEqual({ ok: true });
      expect(finalizeOutcome).toEqual({ status: "fulfilled", value: 0 });
      expect(finalReq.state).toBe("RECALLED");
      expect(finalTutee.status).toBe("ACTIVE");
      expect(linkCount).toBe(1);
    } else {
      expect(finalizeOutcome).toEqual({ status: "fulfilled", value: 1 });
      expect(finalReq.state).toBe("APPROVED");
      expect(finalTutee.status).toBe("INACTIVE");
      expect(linkCount).toBe(0);
    }
  });

  it("deterministic ordering: recall commits RECALLED first, then finalization is a no-op", async () => {
    const req = await createDueVoluntaryRequest();
    expect(
      await tutorCaller().tutor.recallTuteeRemoval({ requestId: req.id }),
    ).toEqual({ ok: true });
    expect(await finalizeDueOptOuts(db)).toBe(0);
    expect(
      (await db.tuteeRemovalRequest.findUniqueOrThrow({ where: { id: req.id } }))
        .state,
    ).toBe("RECALLED");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("ACTIVE");
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-1" } }),
    ).toBe(1);
    // Duplicate recall truthfully refuses.
    await expect(
      tutorCaller().tutor.recallTuteeRemoval({ requestId: req.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("deterministic ordering: finalization commits APPROVED first, then late recall and admin cancel truthfully refuse", async () => {
    const req = await createDueVoluntaryRequest();
    expect(await finalizeDueOptOuts(db)).toBe(1);
    await expect(
      tutorCaller().tutor.recallTuteeRemoval({ requestId: req.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      headCaller().admin.cancelTuteeOptOut({ requestId: req.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      (await db.tuteeRemovalRequest.findUniqueOrThrow({ where: { id: req.id } }))
        .state,
    ).toBe("APPROVED");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("INACTIVE");
  });

  it("admin.cancelTuteeOptOut commits DENIED under shared fences so finalization does not overwrite it", async () => {
    const req = await createDueVoluntaryRequest();
    expect(
      await headCaller().admin.cancelTuteeOptOut({ requestId: req.id }),
    ).toEqual({ ok: true });
    expect(await finalizeDueOptOuts(db)).toBe(0);
    expect(
      (await db.tuteeRemovalRequest.findUniqueOrThrow({ where: { id: req.id } }))
        .state,
    ).toBe("DENIED");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("ACTIVE");
  });
});

describe("#620 punishment-removal reinstatement vs harmless edits and real status decisions", () => {
  it("restores learner and pairing in the no-edit control after an upheld card correction", async () => {
    const { card1 } = await applyPunishmentRemoval();
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("INACTIVE");
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-1" } }),
    ).toBe(0);

    await headCaller().admin.reviewCard({
      id: card1.id,
      expectedUpdatedAt: card1.updatedAt,
      reviewStatus: "INVALID",
      reviewNote: "Verified excused absence",
    });

    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("ACTIVE");
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-1" } }),
    ).toBe(1);
  });

  it("still reinstates learner and pairing after a harmless admin.updateTutee notes/contact edit", async () => {
    const { card1 } = await applyPunishmentRemoval();
    const removedTutee = await db.tutee.findUniqueOrThrow({
      where: { id: "tutee-1" },
    });
    // Edit notes and contact while keeping status INACTIVE (bumping updatedAt).
    await new Promise((r) => setTimeout(r, 15));
    await headCaller().admin.updateTutee({
      id: removedTutee.id,
      expectedUpdatedAt: removedTutee.updatedAt,
      englishName: removedTutee.englishName,
      status: "INACTIVE",
      notes: "Harmless follow-up note added by staff",
      email: "new-contact@example.test",
    });
    const edited = await db.tutee.findUniqueOrThrow({
      where: { id: "tutee-1" },
    });
    expect(edited.updatedAt.getTime()).toBeGreaterThan(
      removedTutee.updatedAt.getTime(),
    );

    // Recovery checkpoint projection must agree that restoration is eligible.
    const projected = await db.$transaction((tx) =>
      correctionParticipantState(tx, "tutee-1"),
    );
    expect(projected.restoration).not.toBeNull();
    expect(projected.restoration?.pairingIds).toEqual(["pairing-1"]);

    await headCaller().admin.reviewCard({
      id: card1.id,
      expectedUpdatedAt: card1.updatedAt,
      reviewStatus: "INVALID",
      reviewNote: "Appeal upheld after notes edit",
    });

    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("ACTIVE");
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-1" } }),
    ).toBe(1);
  });

  it("blocks automatic reinstatement after a genuine later INACTIVE -> ACTIVE -> INACTIVE status round-trip", async () => {
    const { card1 } = await applyPunishmentRemoval();
    const removed = await db.tutee.findUniqueOrThrow({
      where: { id: "tutee-1" },
    });
    await headCaller().admin.setTuteeStatus({
      id: "tutee-1",
      expectedUpdatedAt: removed.updatedAt,
      status: "ACTIVE",
    });
    const reactivated = await db.tutee.findUniqueOrThrow({
      where: { id: "tutee-1" },
    });
    await headCaller().admin.setTuteeStatus({
      id: "tutee-1",
      expectedUpdatedAt: reactivated.updatedAt,
      status: "INACTIVE",
    });

    await headCaller().admin.reviewCard({
      id: card1.id,
      expectedUpdatedAt: card1.updatedAt,
      reviewStatus: "INVALID",
      reviewNote: "Card overturned after manual status decision",
    });

    expect(
      (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: card1.id } }))
        .reviewStatus,
    ).toBe("INVALID");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("INACTIVE");
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-1" } }),
    ).toBe(0);
  });

  it("blocks automatic reinstatement after a quarter rollover changes the active period", async () => {
    const { card1 } = await applyPunishmentRemoval();
    await db.term.update({ where: { id: "term-1" }, data: { active: false } });
    await db.term.create({
      data: {
        id: "term-2",
        schoolYear: "2026-27",
        quarter: "Q2",
        name: "2026-27 Q2",
        active: true,
      },
    });

    await headCaller().admin.reviewCard({
      id: card1.id,
      expectedUpdatedAt: card1.updatedAt,
      reviewStatus: "INVALID",
      reviewNote: "Overturned in a later quarter",
    });

    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("INACTIVE");
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-1" } }),
    ).toBe(0);
  });

  it("falls back to PENDING instead of creating a schedule collision when the original pairing conflicts", async () => {
    // Keep a second active tutee on pairing-1 so removing tutee-1 does not disband
    // the pairing's confirmed schedule before testing reinstatement conflict fallback.
    await db.tutee.create({
      data: {
        id: "tutee-2",
        englishName: "Peer Learner",
        status: "ACTIVE",
        intakeTermId: "term-1",
      },
    });
    await db.pairingTutee.create({
      data: { pairingId: "pairing-1", tuteeId: "tutee-2" },
    });
    const { card1 } = await applyPunishmentRemoval();
    // Create a conflicting confirmed pairing for the tutor at the exact same slot.
    await db.pairing.create({
      data: {
        id: "pairing-conflict",
        tutorId: "tutor-1",
        termId: "term-1",
        subject: "Physics",
        dayOfWeek: 1,
        startMin: 540,
        endMin: 585,
        scheduleConfirmed: true,
      },
    });

    await headCaller().admin.reviewCard({
      id: card1.id,
      expectedUpdatedAt: card1.updatedAt,
      reviewStatus: "INVALID",
      reviewNote: "Appeal upheld with conflicting slot",
    });

    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("PENDING");
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-1" } }),
    ).toBe(0);
  });
});

describe("Round-4 #1324, #1325, #1329 tutee reinstatement, superseded pairing preservation, and actor/survey guards", () => {
  it("#1324 admin.reinstateTutee rejects already-ACTIVE (paired) and PENDING tutees with CONFLICT while preserving status, pairings, and removal request", async () => {
    const removal = await db.tuteeRemovalRequest.create({
      data: {
        tuteeId: "tutee-1",
        kind: "VOLUNTARY",
        state: "APPROVED",
        resolvedAt: new Date(),
      },
    });

    // Already ACTIVE with pairing intact
    await expect(
      headCaller().admin.reinstateTutee({ requestId: removal.id }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("ACTIVE");
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-1" } }),
    ).toBe(1);
    expect(
      (
        await db.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: removal.id },
        })
      ).state,
    ).toBe("APPROVED");

    // Already PENDING
    await db.tutee.update({
      where: { id: "tutee-1" },
      data: { status: "PENDING" },
    });
    await expect(
      headCaller().admin.reinstateTutee({ requestId: removal.id }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("PENDING");
    expect(
      (
        await db.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: removal.id },
        })
      ).state,
    ).toBe("APPROVED");
  });

  it("#1325 admin.setTuteeStatus(..., INACTIVE) detaches only current active-term pairings and preserves superseded transferred pairings", async () => {
    const room = await db.room.create({
      data: { name: "Room 101" },
    });
    const supersededPairing = await db.pairing.create({
      data: {
        id: "pairing-superseded",
        tutorId: "tutor-1",
        termId: "term-1",
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 540,
        endMin: 585,
        scheduleConfirmed: true,
        roomId: room.id,
        tutees: { create: { tuteeId: "tutee-1" } },
      },
    });
    const successorPairing = await db.pairing.create({
      data: {
        id: "pairing-successor",
        tutorId: "tutor-1",
        termId: "term-1",
        subject: "Physics",
        dayOfWeek: 3,
        startMin: 540,
        endMin: 585,
        scheduleConfirmed: true,
      },
    });
    await db.pairingExecutionSuccessor.create({
      data: {
        sourcePairingId: supersededPairing.id,
        targetPairingId: successorPairing.id,
        receiptId: "synthetic-transfer-1325",
        effectiveAt: new Date("2026-09-01T00:00:00Z"),
      },
    });

    const tutee = await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } });
    await headCaller().admin.setTuteeStatus({
      id: tutee.id,
      status: "INACTIVE",
      expectedUpdatedAt: tutee.updatedAt,
    });

    // Current active-term pairing-1 was detached; superseded active-term pairing was preserved intact.
    expect(
      await db.pairingTutee.count({
        where: { pairingId: "pairing-1", tuteeId: "tutee-1" },
      }),
    ).toBe(0);
    expect(
      await db.pairingTutee.count({
        where: { pairingId: supersededPairing.id, tuteeId: "tutee-1" },
      }),
    ).toBe(1);
    const reloadedSuperseded = await db.pairing.findUniqueOrThrow({
      where: { id: supersededPairing.id },
    });
    expect(reloadedSuperseded.scheduleConfirmed).toBe(true);
    expect(reloadedSuperseded.roomId).toBe(room.id);
  });

  it("#1329 rejects concurrently revoked admin post-lock in cancelTuteeOptOut and reinstateTutee", async () => {
    const req = await createDueVoluntaryRequest("crevokeoptout000000000001");
    await db.user.create({
      data: {
        id: "revoked-admin",
        name: "Revoked Admin",
        email: "revoked-admin@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
    const revokedAdminCaller = () =>
      createCaller({
        db,
        headers: new Headers(),
        session: {
          user: {
            id: "revoked-admin",
            name: "Revoked Admin",
            email: "revoked-admin@example.test",
          },
          role: "ADMIN",
          tutorId: null,
          expires: "2099-01-01",
        },
      });

    // 1. cancelTuteeOptOut: demote actor while blocked on program:period lock
    {
      let acquired!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((r) => {
        acquired = r;
      });
      const done = new Promise<void>((r) => {
        release = r;
      });
      const blocker = db.$transaction(async (tx) => {
        await lockEntity(tx, "program:period");
        acquired();
        await done;
        await tx.user.update({
          where: { id: "revoked-admin" },
          data: { role: "TUTOR" },
        });
      });
      await ready;
      const pendingCancel = revokedAdminCaller().admin.cancelTuteeOptOut({
        requestId: req.id,
      });
      await new Promise((r) => setTimeout(r, 40));
      release();
      await blocker;
      await expect(pendingCancel).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        (
          await db.tuteeRemovalRequest.findUniqueOrThrow({
            where: { id: req.id },
          })
        ).state,
      ).toBe("PENDING");
    }

    // 2. reinstateTutee: restore ADMIN, set tutee INACTIVE + APPROVED removal, then suspend actor while blocked on program:period lock
    await db.user.update({
      where: { id: "revoked-admin" },
      data: { role: "ADMIN" },
    });
    await db.tutee.update({
      where: { id: "tutee-1" },
      data: { status: "INACTIVE" },
    });
    await db.tuteeRemovalRequest.update({
      where: { id: req.id },
      data: { state: "APPROVED", resolvedAt: new Date() },
    });
    {
      let acquired!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((r) => {
        acquired = r;
      });
      const done = new Promise<void>((r) => {
        release = r;
      });
      const blocker = db.$transaction(async (tx) => {
        await lockEntity(tx, "program:period");
        acquired();
        await done;
        await tx.user.update({
          where: { id: "revoked-admin" },
          data: { suspendedAt: new Date() },
        });
      });
      await ready;
      const pendingReinstate = revokedAdminCaller().admin.reinstateTutee({
        requestId: req.id,
      });
      await new Promise((r) => setTimeout(r, 40));
      release();
      await blocker;
      await expect(pendingReinstate).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
      ).toBe("INACTIVE");
      expect(
        (
          await db.tuteeRemovalRequest.findUniqueOrThrow({
            where: { id: req.id },
          })
        ).state,
      ).toBe("APPROVED");
    }
  });

  it.each([
    ["ABORTED", { state: "ABORTED" as const, confirmedAt: new Date(), verificationDueAt: null, invalidatedAt: null }],
    ["RECALLED", { state: "RECALLED" as const, confirmedAt: new Date(), verificationDueAt: null, invalidatedAt: null }],
    ["DISQUALIFIED", { state: "DISQUALIFIED" as const, confirmedAt: new Date(), verificationDueAt: null, invalidatedAt: null }],
    ["INVALID_REJECTED", { state: "INVALID_REJECTED" as const, confirmedAt: new Date(), verificationDueAt: null, invalidatedAt: null }],
    ["expired", { state: "OPEN" as const, confirmedAt: null, verificationDueAt: new Date("2020-01-01T00:00:00Z"), invalidatedAt: null }],
    ["invalidated", { state: "OPEN" as const, confirmedAt: new Date(), verificationDueAt: null, invalidatedAt: new Date("2026-01-01T00:00:00Z") }],
  ] as const)(
    "#1329 admin.reinstateTutee rejects when originating StudentSurvey is %s",
    async (label, surveyPatch) => {
      await db.tutee.update({
        where: { id: "tutee-1" },
        data: { status: "INACTIVE" },
      });
      const removal = await db.tuteeRemovalRequest.create({
        data: {
          tuteeId: "tutee-1",
          kind: "VOLUNTARY",
          state: "APPROVED",
          resolvedAt: new Date(),
        },
      });
      await db.studentSurvey.create({
        data: {
          email: `learner-${label}@example.test`,
          intakeTermId: "term-1",
          tuteeId: "tutee-1",
          tokenHash: `token-hash-${label}`,
          expiresAt: new Date("2099-01-01T00:00:00Z"),
          policyRevision: "v1",
          policySnapshot: [],
          payload: { englishName: "Synthetic Learner" },
          ...surveyPatch,
        },
      });

      await expect(
        headCaller().admin.reinstateTutee({ requestId: removal.id }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
      ).toBe("INACTIVE");
      expect(
        (
          await db.tuteeRemovalRequest.findUniqueOrThrow({
            where: { id: removal.id },
          })
        ).state,
      ).toBe("APPROVED");
    },
  );

  it("#1324/#1329 positive control: admin.reinstateTutee succeeds for an INACTIVE tutee with APPROVED removal and OPEN confirmed StudentSurvey", async () => {
    await db.tutee.update({
      where: { id: "tutee-1" },
      data: { status: "INACTIVE" },
    });
    const removal = await db.tuteeRemovalRequest.create({
      data: {
        tuteeId: "tutee-1",
        kind: "VOLUNTARY",
        state: "APPROVED",
        resolvedAt: new Date(),
      },
    });
    await db.studentSurvey.create({
      data: {
        email: "learner-valid@example.test",
        intakeTermId: "term-1",
        tuteeId: "tutee-1",
        tokenHash: "token-hash-valid-open",
        expiresAt: new Date("2099-01-01T00:00:00Z"),
        confirmedAt: new Date(),
        state: "OPEN",
        policyRevision: "v1",
        policySnapshot: [],
        payload: { englishName: "Synthetic Learner" },
      },
    });

    await expect(
      headCaller().admin.reinstateTutee({ requestId: removal.id }),
    ).resolves.toEqual({ ok: true });

    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
    ).toBe("PENDING");
    expect(
      (
        await db.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: removal.id },
        })
      ).state,
    ).toBe("REINSTATED");
  });
});

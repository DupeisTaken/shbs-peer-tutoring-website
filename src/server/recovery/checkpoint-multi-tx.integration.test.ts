import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { decideMembership } from "~/server/membership";
import { approveQualification } from "~/server/qualifications";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import {
  applyRecoveryCheckpoint,
  applyRecoveryCheckpointFromOperator,
  captureRecoveryCheckpoint,
  inspectRecoveryCheckpoint,
} from "./checkpoint";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const fixtureHookTimeout = 20_000;
const ids = {
  actor: "multi-tx-checkpoint-admin",
  term: "multi-tx-checkpoint-term",
  tutor: "multi-tx-checkpoint-tutor",
  tutee: "multi-tx-checkpoint-tutee",
  subject: "multi-tx-checkpoint-subject",
  slot: "multi-tx-checkpoint-slot",
  room: "multi-tx-checkpoint-room",
  pairing: "multi-tx-checkpoint-pairing",
};
const actor = { id: ids.actor, name: "Synthetic reviewer" };

function intent(checkpointId: string, fingerprint: string) {
  return {
    checkpointId,
    expectedFingerprint: fingerprint,
    clientKey: randomUUID(),
    reason: "Synthetic multi-transaction checkpoint compensation",
  };
}

async function truncatePublicTables() {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '1s'");
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '6s'");
      await resetTestDatabase(tx);
    },
    { maxWait: 1_000, timeout: 10_000 },
  );
}

beforeEach(async () => {
  // These root-client fixtures commit real PostgreSQL transactions so
  // txid_current() advances across capture, later writes, inspect, and apply.
  // Recovery tables enforce append-only immutability triggers, so deterministic
  // teardown requires truncating the isolated *_test database between cases.
  await truncatePublicTables();
  await db.term.create({
    data: {
      id: ids.term,
      schoolYear: "84-85",
      quarter: "Q1",
      name: "Synthetic multi-tx checkpoint term",
      active: true,
    },
  });
  await db.user.create({
    data: {
      id: ids.actor,
      role: "ADMIN",
      email: "multi-tx-admin@example.test",
      name: actor.name,
    },
  });
  await db.tutor.create({
    data: {
      id: ids.tutor,
      englishName: "Synthetic Multi-Tx Tutor",
      status: "ACTIVE",
      preferredAssignedBlocks: 3,
    },
  });
}, fixtureHookTimeout);

afterAll(async () => {
  await truncatePublicTables();
  await db.$disconnect();
}, fixtureHookTimeout);

it("counts capture plus same-transaction domain writes as zero dependent events and allows website apply", async () => {
  expect(databaseScope.getStore()).toBeUndefined();
  const request = await db.tutorStatusRequest.create({
    data: { tutorId: ids.tutor, kind: "OPT_OUT", eligibleAt: new Date(0) },
  });

  // Automatic capture and both domain row updates run inside one committed tx.
  await decideMembership(db, "tutor", request.id, true, actor);

  const checkpoint = await db.recoveryCheckpoint.findFirstOrThrow({
    where: { adapter: "PARTICIPANT_TUTOR", sourceId: ids.tutor },
  });
  expect(checkpoint.captureTransactionId).toMatch(/^\d+$/);

  const events = await db.recoveryEvent.findMany({
    where: { actionId: checkpoint.actionId },
  });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    transactionId: checkpoint.captureTransactionId,
    kind: "CHECKPOINT_CAPTURE",
  });

  const changes = await db.recoveryChange.findMany({
    where: { actionId: checkpoint.actionId },
  });
  expect(changes.length).toBeGreaterThanOrEqual(2);
  expect(changes.every((change) => change.eventId === events[0]!.id)).toBe(
    true,
  );

  // Inspection runs in a separate root-client READ ONLY transaction.
  const plan = await inspectRecoveryCheckpoint(db, {
    checkpointId: checkpoint.id,
  });
  expect(plan.coverage).toBe("COMPLETE");
  expect(plan.blockers).toEqual([]);
  expect(plan.dependentEventCount).toBe(0);
  expect(plan.websiteEligible).toBe(true);
  expect(plan.chronology).toHaveLength(1);
  expect(plan.chronology[0]).toEqual({
    id: events[0]!.id,
    kind: events[0]!.kind,
    createdAt: events[0]!.createdAt,
  });
  expect(plan.chronology[0]).not.toHaveProperty("transactionId");
  expect(events[0]!.transactionId).toBe(checkpoint.captureTransactionId);

  const restoreIntent = intent(checkpoint.id, plan.fingerprint);
  const receipt = await applyRecoveryCheckpoint(db, restoreIntent, actor);
  expect(receipt.replayed).toBe(false);
  expect(await applyRecoveryCheckpoint(db, restoreIntent, actor)).toMatchObject(
    { receiptId: receipt.receiptId, replayed: true },
  );

  expect(
    await db.tutor.findUniqueOrThrow({ where: { id: ids.tutor } }),
  ).toMatchObject({ status: "ACTIVE", preferredAssignedBlocks: 0 });
  expect(
    await db.tutorStatusRequest.findUniqueOrThrow({
      where: { id: request.id },
    }),
  ).toMatchObject({ state: "APPROVED" });

  // Compensating writes suppress their own root, leaving event count unchanged.
  const afterApply = await inspectRecoveryCheckpoint(db, {
    checkpointId: checkpoint.id,
  });
  expect(afterApply.receiptId).toBe(receipt.receiptId);
  expect(afterApply.dependentEventCount).toBe(0);
  expect(afterApply.websiteEligible).toBe(false);
});

it("groups multiple writes in one real later committed transaction into one dependent event eligible for website apply", async () => {
  expect(databaseScope.getStore()).toBeUndefined();
  const request = await db.tutorStatusRequest.create({
    data: { tutorId: ids.tutor, kind: "OPT_OUT", eligibleAt: new Date(0) },
  });
  await decideMembership(db, "tutor", request.id, true, actor);

  const checkpoint = await db.recoveryCheckpoint.findFirstOrThrow({
    where: { adapter: "PARTICIPANT_TUTOR", sourceId: ids.tutor },
  });
  const before = await inspectRecoveryCheckpoint(db, {
    checkpointId: checkpoint.id,
  });
  expect(before.dependentEventCount).toBe(0);
  expect(before.websiteEligible).toBe(true);

  // One later committed transaction performs two distinct updates on the
  // tracked tutor; real PostgreSQL triggers must group both under one event.
  const [laterTxId] = await db.$transaction(async (tx) => {
    const [clock] = await tx.$queryRaw<
      Array<{ transactionId: string }>
    >`SELECT txid_current()::text AS "transactionId"`;
    await tx.tutor.update({
      where: { id: ids.tutor },
      data: { englishName: "Later Committed Name One" },
    });
    await tx.tutor.update({
      where: { id: ids.tutor },
      data: { email: "later-committed-one@example.test" },
    });
    return [clock!.transactionId];
  });
  expect(laterTxId).toMatch(/^\d+$/);
  expect(laterTxId).not.toBe(checkpoint.captureTransactionId);

  const laterEvents = await db.recoveryEvent.findMany({
    where: {
      actionId: checkpoint.actionId,
      transactionId: { not: checkpoint.captureTransactionId },
    },
  });
  expect(laterEvents).toHaveLength(1);
  expect(laterEvents[0]!.transactionId).toBe(laterTxId);

  const laterChanges = await db.recoveryChange.findMany({
    where: { actionId: checkpoint.actionId, eventId: laterEvents[0]!.id },
  });
  expect(laterChanges).toHaveLength(2);

  const plan = await inspectRecoveryCheckpoint(db, {
    checkpointId: checkpoint.id,
  });
  expect(plan.coverage).toBe("COMPLETE");
  expect(plan.blockers).toEqual([]);
  expect(plan.dependentEventCount).toBe(1);
  expect(plan.websiteEligible).toBe(true);
  expect(plan.fingerprint).not.toBe(before.fingerprint);
  expect(plan.chronology).toHaveLength(2);
  expect(plan.chronology.every((event) => !("transactionId" in event))).toBe(
    true,
  );
  const storedEvents = await db.recoveryEvent.findMany({
    where: { actionId: checkpoint.actionId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  expect(storedEvents.map((event) => event.transactionId)).toEqual([
    checkpoint.captureTransactionId,
    laterTxId,
  ]);

  // Stale fingerprint captured before the later committed tx must fail.
  await expect(
    applyRecoveryCheckpoint(
      db,
      intent(checkpoint.id, before.fingerprint),
      actor,
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await db.recoveryReceipt.count({
      where: { actionId: checkpoint.actionId },
    }),
  ).toBe(0);

  // With the refreshed fingerprint, 1 dependent event stays website-eligible.
  const receipt = await applyRecoveryCheckpoint(
    db,
    intent(checkpoint.id, plan.fingerprint),
    actor,
  );
  expect(receipt.replayed).toBe(false);
  expect(
    await db.tutor.findUniqueOrThrow({ where: { id: ids.tutor } }),
  ).toMatchObject({
    status: "ACTIVE",
    englishName: "Later Committed Name One",
    email: "later-committed-one@example.test",
  });
  expect(
    await db.recoveryReceipt.count({
      where: { actionId: checkpoint.actionId },
    }),
  ).toBe(1);

  const afterApply = await inspectRecoveryCheckpoint(db, {
    checkpointId: checkpoint.id,
  });
  expect(afterApply.receiptId).toBe(receipt.receiptId);
  expect(afterApply.dependentEventCount).toBe(1);
  expect(afterApply.websiteEligible).toBe(false);
});

it("blocks website apply and allows operator apply after two real later committed transactions", async () => {
  expect(databaseScope.getStore()).toBeUndefined();
  const captured = await captureRecoveryCheckpoint(
    db,
    { adapter: "PARTICIPANT_TUTOR", sourceId: ids.tutor },
    actor,
  );
  const checkpoint = await db.recoveryCheckpoint.findUniqueOrThrow({
    where: { id: captured.checkpointId },
  });
  expect(checkpoint.captureTransactionId).toMatch(/^\d+$/);

  const initialPlan = await inspectRecoveryCheckpoint(db, captured);
  expect(initialPlan.coverage).toBe("COMPLETE");
  expect(initialPlan.dependentEventCount).toBe(0);
  expect(initialPlan.websiteEligible).toBe(true);

  // First real later committed transaction touching tracked scope (2 updates).
  const firstLaterTxId = await db.$transaction(async (tx) => {
    const [clock] = await tx.$queryRaw<
      Array<{ transactionId: string }>
    >`SELECT txid_current()::text AS "transactionId"`;
    await tx.tutor.update({
      where: { id: ids.tutor },
      data: { status: "OPTED_OUT" },
    });
    await tx.tutor.update({
      where: { id: ids.tutor },
      data: { englishName: "First Later Tx Name" },
    });
    return clock!.transactionId;
  });
  expect(firstLaterTxId).not.toBe(checkpoint.captureTransactionId);

  const afterFirst = await inspectRecoveryCheckpoint(db, captured);
  expect(afterFirst.coverage).toBe("COMPLETE");
  expect(afterFirst.dependentEventCount).toBe(1);
  expect(afterFirst.websiteEligible).toBe(true);

  // Second real later committed transaction touching tracked scope.
  const secondLaterTxId = await db.$transaction(async (tx) => {
    const [clock] = await tx.$queryRaw<
      Array<{ transactionId: string }>
    >`SELECT txid_current()::text AS "transactionId"`;
    await tx.tutor.update({
      where: { id: ids.tutor },
      data: { email: "second-later-tx@example.test" },
    });
    return clock!.transactionId;
  });
  expect(secondLaterTxId).not.toBe(checkpoint.captureTransactionId);
  expect(secondLaterTxId).not.toBe(firstLaterTxId);

  const afterSecond = await inspectRecoveryCheckpoint(db, captured);
  expect(afterSecond.coverage).toBe("COMPLETE");
  expect(afterSecond.blockers).toEqual([]);
  expect(afterSecond.dependentEventCount).toBe(2);
  expect(afterSecond.websiteEligible).toBe(false);
  expect(afterSecond.chronology).toHaveLength(3);
  expect(
    afterSecond.chronology.every((event) => !("transactionId" in event)),
  ).toBe(true);
  const allEvents = await db.recoveryEvent.findMany({
    where: { actionId: checkpoint.actionId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  expect(allEvents.map((event) => event.transactionId)).toEqual([
    checkpoint.captureTransactionId,
    firstLaterTxId,
    secondLaterTxId,
  ]);
  expect(
    await db.recoveryChange.count({ where: { actionId: checkpoint.actionId } }),
  ).toBe(3);

  // Website apply must reject >= 2 dependent events with PRECONDITION_FAILED.
  await expect(
    applyRecoveryCheckpoint(
      db,
      intent(checkpoint.id, afterSecond.fingerprint),
      actor,
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "Two or more dependent events require the operator CLI.",
  });
  expect(
    await db.recoveryReceipt.count({
      where: { actionId: checkpoint.actionId },
    }),
  ).toBe(0);
  expect(
    (await db.tutor.findUniqueOrThrow({ where: { id: ids.tutor } })).status,
  ).toBe("OPTED_OUT");

  // Operator apply succeeds, replays idempotently, restores lifecycle, and
  // preserves both independent later committed edits.
  const operatorIntent = intent(checkpoint.id, afterSecond.fingerprint);
  const receipt = await applyRecoveryCheckpointFromOperator(
    db,
    operatorIntent,
    actor,
  );
  expect(receipt.replayed).toBe(false);
  expect(
    await applyRecoveryCheckpointFromOperator(db, operatorIntent, actor),
  ).toMatchObject({ receiptId: receipt.receiptId, replayed: true });
  expect(
    await db.tutor.findUniqueOrThrow({ where: { id: ids.tutor } }),
  ).toMatchObject({
    status: "ACTIVE",
    englishName: "First Later Tx Name",
    email: "second-later-tx@example.test",
  });
  expect(
    await db.recoveryReceipt.count({
      where: { actionId: checkpoint.actionId },
    }),
  ).toBe(1);

  const afterApply = await inspectRecoveryCheckpoint(db, captured);
  expect(afterApply.receiptId).toBe(receipt.receiptId);
  expect(afterApply.dependentEventCount).toBe(2);
  expect(afterApply.websiteEligible).toBe(false);
});

it("blocks a later committed child-tutee status write whose txid differs from captureTransactionId", async () => {
  expect(databaseScope.getStore()).toBeUndefined();
  await db.subject.create({
    data: { id: ids.subject, name: "Synthetic multi-tx mathematics" },
  });
  await db.timeSlot.create({
    data: {
      id: ids.slot,
      label: "Synthetic Monday",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
    },
  });
  await db.room.create({
    data: { id: ids.room, name: "Synthetic multi-tx room" },
  });
  await db.tutee.create({
    data: {
      id: ids.tutee,
      englishName: "Synthetic Multi-Tx Learner",
      status: "ACTIVE",
      intakeTermId: ids.term,
      firstChoiceId: ids.subject,
      signedRulebook: true,
      signatureName: "Synthetic explicit agreement",
      signedAt: new Date(),
      availabilities: { create: { slotId: ids.slot } },
    },
  });
  await db.$transaction((tx) =>
    approveQualification(tx, ids.tutor, ids.subject, ids.actor),
  );
  await db.pairing.create({
    data: {
      id: ids.pairing,
      tutorId: ids.tutor,
      termId: ids.term,
      subject: "Synthetic multi-tx mathematics",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
      timeSlotId: ids.slot,
      roomId: ids.room,
      scheduleConfirmed: true,
      tutees: { create: { tuteeId: ids.tutee } },
    },
  });

  const captured = await captureRecoveryCheckpoint(
    db,
    { adapter: "PARTICIPANT_TUTOR", sourceId: ids.tutor },
    actor,
  );
  const initial = await inspectRecoveryCheckpoint(db, captured);
  expect(initial.coverage).toBe("COMPLETE");
  expect(initial.dependentEventCount).toBe(0);
  expect(initial.websiteEligible).toBe(true);

  // Changing a captured child tutee's status in a later committed tx falls
  // outside originEvents (event.transactionId !== captureTransactionId).
  await db.tutee.update({
    where: { id: ids.tutee },
    data: { status: "INACTIVE" },
  });

  const plan = await inspectRecoveryCheckpoint(db, captured);
  expect(plan.dependentEventCount).toBe(1);
  expect(plan.coverage).toBe("UNKNOWN");
  expect(plan.websiteEligible).toBe(false);
  expect(plan.blockers.join(" ")).toContain(
    "Unsupported participant descendant",
  );

  for (const apply of [
    applyRecoveryCheckpoint,
    applyRecoveryCheckpointFromOperator,
  ]) {
    await expect(
      apply(db, intent(captured.checkpointId, plan.fingerprint), actor),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  }
  expect(
    await db.recoveryReceipt.count({ where: { actionId: captured.actionId } }),
  ).toBe(0);
});

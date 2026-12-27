import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import type { TransactionDb } from "./transactions";
import { hashPasswordForTest } from "~/test/password-fixture";
import { resolveTutorLink } from "./auth/tutor-link";
import { isSessionCurrent } from "./auth/session-version";
import { assertHistoryAccessGeneration } from "./history-access-generation";
import { runAuditedMutation } from "./audit/evidence";
import { auditActorScope } from "./db-scope";
import { db } from "./db";
import { closeStudentRequest } from "./student-request-state";
import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { currentPolicy } from "./policy-acceptance";
import { ensureSessionPlanningWindow, readSessionAgenda, respondSession, sessionAttendanceContext, sweepSessionPlanning } from "./session-planning";
import { plannedWindow } from "~/lib/session-planning";
import { previewPersonParticipationTransfer, transferPersonParticipation, personParticipationTransferReceipt } from "./person-participation";
import { executionParticipantId, executionPlanTutorId, executionResponseActor, pairingEvidenceIds, supersededPairingIds, transferredPlanIsCurrent } from "./participant-execution";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
assertIsolatedTestDatabase(process.env.DATABASE_URL);
const password = "Synthetic-transfer-review-460!";
const passwordHash = hashPasswordForTest(password);
afterAll(async () => db.$disconnect());

async function fixture(work: (tx: TransactionDb, ids: Awaited<ReturnType<typeof seed>>) => Promise<void>) {
  const rollback = new Error("Rollback participation fixture");
  await db.$transaction(async (tx) => { await work(tx, await seed(tx)); throw rollback; }, { timeout: 30000 }).catch((error: unknown) => { if (error !== rollback) throw error; });
}
async function seed(tx: TransactionDb) {
  const prefix = `transfer-${randomUUID()}`;
  const id = (suffix: string) => `${prefix}-${suffix}`;
  const personId = id("person"), reviewerId = id("reviewer"), userA = id("user-a"), userB = id("user-b"), tutorA = id("tutor-a"), tutorB = id("tutor-b"), student = id("student"), termId = id("term"), pairingId = id("pairing");
  await tx.person.create({ data: { id: personId } });
  await tx.term.updateMany({ where: { active: true }, data: { active: false } });
  await tx.term.create({ data: { id: termId, name: "Synthetic current period", schoolYear: `synthetic-${prefix}`, quarter: "Q1", active: true } });
  await tx.tutor.createMany({ data: [tutorA, tutorB].map((id) => ({ id, personId, englishName: id, status: "ACTIVE" })) });
  await tx.tutee.create({ data: { id: student, englishName: "Synthetic original learner", status: "ACTIVE", intakeTermId: termId } });
  await tx.user.createMany({ data: [
    { id: id("student-user"), email: `${id("student-user")}@example.test`, studentId: student, tuteeMember: true, emailVerifiedAt: new Date("2026-01-01T00:00:00Z") },
    { id: reviewerId, email: `${reviewerId}@example.test`, role: "ADMIN", passwordHash },
    ...[{ id: userA, tutorId: tutorA }, { id: userB, tutorId: tutorB }].map((row) => ({ ...row, personId, email: `${row.id}@example.test`, role: "TUTOR" as const, passwordHash, emailVerifiedAt: new Date("2026-01-01T00:00:00Z") })),
  ] });
  await tx.pairing.create({ data: { id: pairingId, tutorId: tutorA, termId, subject: "Synthetic mathematics", dayOfWeek: 2, startMin: 600, endMin: 645, scheduleConfirmed: true, roomMode: "NONE", tutees: { create: { tuteeId: student } } } });
  const selection = { personId, retainedUserId: userB, activeTutorId: tutorB, activeTuteeId: null, tutorIds: [tutorA, tutorB], tuteeIds: [], acknowledgeHistoryAccessCorrection: true };
  return { id, personId, reviewerId, userA, userB, tutorA, tutorB, student, termId, pairingId, selection };
}
async function reviewed(tx: TransactionDb, f: Awaited<ReturnType<typeof seed>>, selection: Parameters<typeof previewPersonParticipationTransfer>[1] = f.selection) {
  const preview = await previewPersonParticipationTransfer(tx, selection);
  return { ...selection, fingerprint: preview.fingerprint, operationId: randomUUID(), reason: "Reviewed exact original sources and future execution ownership", acknowledged: true as const, confirmPassword: password };
}

it("merges live recurring work while preserving original assignment and completed attendance", async () => fixture(async (tx, f) => {
  const room = await tx.room.create({ data: { name: f.id("reviewed-room") } });
  await tx.pairing.update({ where: { id: f.pairingId }, data: { roomMode: "FIXED", roomId: room.id } });
  await tx.session.create({ data: { id: f.id("session"), tutorId: f.tutorA, pairingId: f.pairingId, date: new Date("2026-01-06T00:00:00Z"), startMin: 600, endMin: 645, durationMin: 45, shCount: 1.5, shFactor: 2, month: "2026-01", schoolYear: "26-27", quarter: "Q1" } });
  const before = { pairing: await tx.pairing.findUniqueOrThrow({ where: { id: f.pairingId } }), sessions: await tx.session.findMany({ where: { pairingId: f.pairingId } }) };
  const result = await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  expect(await tx.pairing.findUniqueOrThrow({ where: { id: f.pairingId } })).toEqual(before.pairing);
  expect(await tx.session.findMany({ where: { pairingId: f.pairingId } })).toEqual(before.sessions);
  expect(await tx.pairing.findUniqueOrThrow({ where: { id: result.successorPairingIds[0]! }, include: { tutees: true } })).toMatchObject({ tutorId: f.tutorB, termId: f.termId, roomId: room.id, tutees: [{ tuteeId: f.student }] });
  expect(await tx.user.findUniqueOrThrow({ where: { id: f.userB } })).toMatchObject({ tutorId: f.tutorB });
  expect(await tx.user.findUniqueOrThrow({ where: { id: f.userA } })).toMatchObject({ tutorId: null });
  expect(await executionParticipantId(tx, "TUTOR", f.tutorA)).toBe(f.tutorB);
  expect(await supersededPairingIds(tx)).toContain(f.pairingId);
}));

it("keeps one fixed room across grouped successive transfers and enforces its live occupancy", async () => fixture(async (tx, f) => {
  const room = await tx.room.create({ data: { name: f.id("group-room") } });
  const otherRoom = await tx.room.create({ data: { name: f.id("other-room") } });
  const group = await tx.pairingGroup.create({ data: { tutorId: f.tutorA, termId: f.termId, primaryPairingId: f.pairingId } });
  await tx.pairing.update({ where: { id: f.pairingId }, data: { groupId: group.id, roomId: room.id, roomMode: "FIXED" } });
  const booking = { tutorId: f.tutorA, termId: f.termId, subject: "Synthetic second subject", dayOfWeek: 2, startMin: 600, endMin: 645, roomMode: "FIXED" as const, roomId: room.id, scheduleConfirmed: true };
  await tx.pairing.create({ data: { ...booking, groupId: group.id, tutees: { create: { tuteeId: f.student } } } });
  const originals = await tx.pairing.findMany({ where: { groupId: group.id }, orderBy: { id: "asc" } });
  const first = await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  const third = await tx.tutor.create({ data: { personId: f.personId, englishName: "Third active tutor", status: "ACTIVE" } });
  const second = await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f, { ...f.selection, tutorIds: [f.tutorB, third.id], activeTutorId: third.id }));
  const live = await tx.pairing.findMany({ where: { id: { in: second.successorPairingIds } } });
  expect(live).toHaveLength(2);
  expect(live.every((row) => row.tutorId === third.id && row.roomId === room.id && row.groupId === live[0]?.groupId && !!row.groupId)).toBe(true);
  expect(await tx.pairing.findMany({ where: { groupId: group.id }, orderBy: { id: "asc" } })).toEqual(originals);
  expect(await tx.pairingExecutionSuccessor.count({ where: { sourcePairingId: { in: [...originals.map((row) => row.id), ...first.successorPairingIds] } } })).toBe(4);

  const interval = { roomId: room.id, dayOfWeek: 2, startMin: 605, endMin: 640 };
  for (const write of [() => tx.pairing.create({ data: { ...booking, ...interval } }), () => tx.roomUnavailability.create({ data: interval })]) {
    await tx.$executeRawUnsafe("SAVEPOINT unrelated_room_guard");
    await expect(write()).rejects.toThrow(/Room already allocated/i);
    await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT unrelated_room_guard");
  }
  await tx.pairing.create({ data: { ...booking, startMin: 645, endMin: 690 } });
  await tx.pairing.create({ data: { ...booking, roomId: otherRoom.id } });
  // Once both executing subjects release the room, four retained predecessors
  // still carry the old room as evidence, but no longer prohibit a blackout.
  await tx.pairing.updateMany({ where: { id: { in: second.successorPairingIds } }, data: { roomMode: "NONE", roomId: null } });
  await tx.roomUnavailability.create({ data: interval });
  await tx.$executeRawUnsafe("SAVEPOINT blocked_room_booking");
  await expect(tx.pairing.create({ data: booking })).rejects.toThrow(/Room already allocated/i);
  await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT blocked_room_booking");
}));

it("requires an existing target in the same term before an execution edge releases room occupancy", async () => fixture(async (tx, f) => {
  const room = await tx.room.create({ data: { name: f.id("witness-room") } });
  await tx.pairing.update({ where: { id: f.pairingId }, data: { roomMode: "FIXED", roomId: room.id } });
  const targetId = f.id("unwitnessed-target");
  await tx.pairingExecutionSuccessor.create({ data: { sourcePairingId: f.pairingId, targetPairingId: targetId, effectiveAt: new Date(), receiptId: f.id("unwitnessed-edge") } });
  const interval = { roomId: room.id, dayOfWeek: 2, startMin: 605, endMin: 640 };
  for (const witness of ["missing", "different-term"]) {
    if (witness === "different-term") {
      const term = await tx.term.create({ data: { name: "Other term", schoolYear: f.id("other-year"), quarter: "Q1" } });
      await tx.pairing.create({ data: { id: targetId, tutorId: f.tutorB, termId: term.id, subject: "Other term assignment", dayOfWeek: 3, startMin: 600, endMin: 645 } });
    }
    const booking = { ...interval, termId: f.termId, tutorId: f.tutorB, subject: "Conflicting assignment", roomMode: "FIXED" as const, scheduleConfirmed: true };
    for (const write of [() => tx.pairing.create({ data: booking }), () => tx.roomUnavailability.create({ data: interval })]) {
      await tx.$executeRawUnsafe("SAVEPOINT unwitnessed_room_guard");
      await expect(write()).rejects.toThrow(/Room already allocated/i);
      await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT unwitnessed_room_guard");
    }
  }
}));

it("rolls back fixed-room successor preparation if the original learner lacks an open request for the new roster", async () => fixture(async (tx, f) => {
  const room = await tx.room.create({ data: { name: f.id("rollback-room") } });
  const original = await tx.pairing.update({ where: { id: f.pairingId }, data: { roomMode: "FIXED", roomId: room.id } });
  await tx.studentSurvey.create({ data: {
    tuteeId: f.student, state: "ABORTED", email: `${f.student}@example.test`, intakeTermId: f.termId,
    payload: {}, policyRevision: "original", policySnapshot: {}, tokenHash: f.id("closed-roster-source"),
    expiresAt: new Date("2099-01-01T00:00:00Z"), confirmedAt: new Date("2026-01-01T00:00:00Z"),
  } });
  const intent = await reviewed(tx, f);
  await tx.$executeRawUnsafe("SAVEPOINT reviewed_room_transfer");
  await expect(transferPersonParticipation(tx, f.reviewerId, intent)).rejects.toThrow(/closed or expired student request/i);
  await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT reviewed_room_transfer");
  expect(await tx.pairing.findMany({ where: { termId: f.termId } })).toEqual([original]);
  expect(await tx.pairingExecutionSuccessor.count({ where: { receiptId: intent.operationId } })).toBe(0);
  expect(await tx.personParticipationTransferReceipt.findUnique({ where: { id: intent.operationId } })).toBeNull();
  expect(await tx.user.findUniqueOrThrow({ where: { id: f.userA } })).toMatchObject({ tutorId: f.tutorA });
}));

it("does not reclaim a transferred tutor by email and preserves independent tutee participation", async () => fixture(async (tx, f) => {
  const email = `${f.userA}@example.test`;
  await tx.tutor.update({ where: { id: f.tutorA }, data: { email } });
  const independent = await tx.tutee.create({ data: { englishName: "Independent tutee", personId: f.personId, status: "ACTIVE", intakeTermId: f.termId } });
  await tx.user.update({ where: { id: f.userA }, data: { studentId: independent.id, tuteeMember: true } });
  await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  expect(await tx.user.findUniqueOrThrow({ where: { id: f.userA } })).toMatchObject({ role: "TUTOR", tutorId: null, studentId: independent.id, tuteeMember: true });
  expect(await tx.tutorProfileOwnership.findUniqueOrThrow({ where: { tutorId: f.tutorA } })).toMatchObject({ userId: f.userB });
  expect(await resolveTutorLink(tx, f.userA, email)).toBeNull();
  expect(await resolveTutorLink(tx, f.userB, `${f.userB}@example.test`)).toBe(f.tutorB);
}));

it("recovers an accepted response by immutable receipt without repeating the transfer", async () => fixture(async (tx, f) => {
  const input = await reviewed(tx, f);
  const accepted = await transferPersonParticipation(tx, f.reviewerId, input);
  expect(await transferPersonParticipation(tx, f.reviewerId, input)).toEqual(accepted);
  expect(await personParticipationTransferReceipt(tx, f.reviewerId, input.operationId)).toEqual(accepted);
  expect(await tx.pairingExecutionSuccessor.count({ where: { sourcePairingId: f.pairingId } })).toBe(1);
}));

it.each(["TUTOR", "TUTEE", "BOTH"] as const)("hands canonical %s participation to a fresh retained login after a real consolidation", async (kind) => fixture(async (tx, f) => {
  const selectTutor = kind !== "TUTEE", selectTutee = kind !== "TUTOR";
  const learnerA = f.id("learner-a"), learnerC = f.id("learner-c"), learnerD = f.id("learner-d");
  const userD = f.id("fresh-retained-login"), tutorD = f.id("independent-tutor-d"), outsideTutor = f.id("outside-tutor");
  const submittedAt = new Date("2026-01-01T00:00:00Z");
  await tx.tutee.createMany({ data: [learnerA, learnerC, learnerD].map((id) => ({ id, personId: f.personId, englishName: id, status: "ACTIVE" as const, intakeTermId: f.termId })) });
  await tx.tutor.createMany({ data: [
    { id: tutorD, personId: f.personId, englishName: "Independent retained tutor", status: "ACTIVE" as const },
    { id: outsideTutor, englishName: "Unrelated lesson tutor", status: "ACTIVE" as const },
  ] });
  await tx.user.update({ where: { id: f.userA }, data: { studentId: learnerA, tuteeMember: true } });
  await tx.user.update({ where: { id: f.userB }, data: { studentId: learnerC, tuteeMember: true } });
  await tx.user.create({ data: {
    id: userD, personId: f.personId, email: `${userD}@example.test`, role: "TUTOR", passwordHash,
    emailVerifiedAt: submittedAt, tuteeMember: true,
    tutorId: selectTutor ? null : tutorD, studentId: selectTutee ? null : learnerD,
  } });
  // One-kind transfers must retain the independent opposite role on every login,
  // including its exact private-history authority rather than only its pointer.
  const independentEntity = selectTutor ? "Tutee" as const : "Tutor" as const;
  const independentIds = selectTutor ? [learnerA, learnerC, learnerD] : [f.tutorA, f.tutorB, tutorD];
  if (kind !== "BOTH") {
    await tx.historyRowOwnership.createMany({ data: independentIds.map((recordId, index) => ({ entity: independentEntity, recordId, readerUserId: [f.userA, f.userB, userD][index]!, receiptId: f.id("independent-history") })) });
  }
  const independentHistory = await tx.historyRowOwnership.findMany({ where: { entity: independentEntity, recordId: { in: independentIds } }, orderBy: { recordId: "asc" } });
  const learnerPairing = await tx.pairing.create({ data: { tutorId: outsideTutor, termId: f.termId, subject: "Independent learner subject", dayOfWeek: 3, startMin: 600, endMin: 645, scheduleConfirmed: true, roomMode: "NONE", tutees: { create: { tuteeId: learnerA } } } });
  const survey = await tx.studentSurvey.create({ data: {
    tuteeId: learnerA, intakeTermId: f.termId, email: `${learnerA}@example.test`,
    payload: { englishName: "Original learner", signatureName: "Original synthetic signature" },
    policyRevision: "original-policy", policySnapshot: { signedBy: learnerA },
    tokenHash: f.id("original-request-token"), submittedAt, confirmedAt: submittedAt,
    firstAssignedAt: submittedAt, expiresAt: new Date("2099-01-01T00:00:00Z"),
  } });
  const completed = await tx.session.create({ data: {
    tutorId: outsideTutor, pairingId: learnerPairing.id, date: submittedAt, startMin: 600, endMin: 645,
    durationMin: 45, shCount: 1.5, shFactor: 2, month: "2026-01", schoolYear: "26-27", quarter: "Q1",
    tutees: { create: { tuteeId: learnerA, status: "PRESENT" } },
  }, include: { tutees: true } });
  const sourcePairings = await tx.pairing.findMany({ where: { id: { in: [f.pairingId, learnerPairing.id] } }, include: { tutees: true }, orderBy: { id: "asc" } });
  const selection = {
    personId: f.personId, retainedUserId: f.userB, acknowledgeHistoryAccessCorrection: true,
    activeTutorId: selectTutor ? f.tutorB : null, tutorIds: selectTutor ? [f.tutorA, f.tutorB] : [],
    activeTuteeId: selectTutee ? learnerC : null, tuteeIds: selectTutee ? [learnerA, learnerC] : [],
  };
  const firstPreview = await previewPersonParticipationTransfer(tx, selection);
  expect(firstPreview.blockers).toEqual([]);
  const first = await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f, selection));
  expect(first.successorPairingIds).toHaveLength(kind === "BOTH" ? 2 : 1);
  if (selectTutor) expect(await executionParticipantId(tx, "TUTOR", f.tutorA)).toBe(f.tutorB);
  if (selectTutee) expect(await executionParticipantId(tx, "TUTEE", learnerA)).toBe(learnerC);
  const firstSuccessors = await tx.pairing.findMany({ where: { id: { in: first.successorPairingIds } }, include: { tutees: true }, orderBy: { id: "asc" } });
  const requestExecution = await tx.studentRequestExecutionAssignment.findMany({ where: { surveyId: survey.id }, orderBy: { pairingId: "asc" } });
  const firstReceipt = await tx.personParticipationTransferReceipt.findUniqueOrThrow({ where: { id: first.receiptId } });
  const archivedHistory = await tx.historyRowOwnership.findMany({ where: { OR: [
    ...(selectTutor ? [{ entity: "Tutor", recordId: f.tutorA }] : []),
    ...(selectTutee ? [{ entity: "Tutee", recordId: learnerA }] : []),
  ] }, orderBy: [{ entity: "asc" }, { recordId: "asc" }] });
  const beforeHandover = await tx.user.findMany({ where: { id: { in: [f.userA, f.userB, userD] } }, orderBy: { id: "asc" } });
  await tx.sessionCalendarToken.createMany({ data: beforeHandover.map((user) => ({ id: f.id(`calendar-${user.id}`), userId: user.id, tokenHash: f.id(`calendar-token-${user.id}`) })) });
  const canonicalOnly = { ...selection, retainedUserId: userD, tutorIds: selectTutor ? [f.tutorB] : [], tuteeIds: selectTutee ? [learnerC] : [] };
  const preview = await previewPersonParticipationTransfer(tx, canonicalOnly);
  expect(preview.blockers).toEqual([]);
  expect(preview.canTransfer).toBe(true);
  expect(preview.accessChanges).toHaveLength(kind === "BOTH" ? 2 : 1);
  const intent = await reviewed(tx, f, canonicalOnly);
  const second = await transferPersonParticipation(tx, f.reviewerId, intent);
  expect(second).toMatchObject({ retainedUserId: userD, tutorId: canonicalOnly.activeTutorId, tuteeId: canonicalOnly.activeTuteeId, successorPairingIds: [] });
  for (const previous of beforeHandover) {
    const current = await tx.user.findUniqueOrThrow({ where: { id: previous.id } });
    expect(current).toMatchObject({ role: previous.role, tuteeMember: previous.tuteeMember, tutorAccessRevoked: previous.tutorAccessRevoked });
    expect(current.tutorId).toBe(selectTutor ? previous.id === userD ? f.tutorB : null : previous.tutorId);
    expect(current.studentId).toBe(selectTutee ? previous.id === userD ? learnerC : null : previous.studentId);
    expect(current.historyAccessRevision).toBeGreaterThan(previous.historyAccessRevision);
    expect(current.sessionVersion - previous.sessionVersion).toBe(current.historyAccessRevision - previous.historyAccessRevision);
    expect(await isSessionCurrent(tx, { sub: previous.id, sessionVersion: previous.sessionVersion })).toBe(false);
    await expect(assertHistoryAccessGeneration(tx, { userId: previous.id, historyAccessRevision: previous.historyAccessRevision })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await isSessionCurrent(tx, { sub: current.id, sessionVersion: current.sessionVersion })).toBe(true);
  }
  for (const [entity, recordId] of [...(selectTutor ? [["Tutor", f.tutorB] as const] : []), ...(selectTutee ? [["Tutee", learnerC] as const] : [])]) {
    expect(await tx.historyRowOwnership.findUniqueOrThrow({ where: { entity_recordId: { entity, recordId } } })).toMatchObject({ readerUserId: userD, revision: 2, receiptId: second.receiptId, sourceUserIds: [f.userA, f.userB].sort() });
    const owner = entity === "Tutor" ? await tx.tutorProfileOwnership.findUniqueOrThrow({ where: { tutorId: recordId } }) : await tx.studentProfileOwnership.findUniqueOrThrow({ where: { tuteeId: recordId } });
    expect(owner).toMatchObject({ userId: userD, revision: 2 });
  }
  expect(await tx.sessionCalendarToken.count({ where: { userId: { in: beforeHandover.map((user) => user.id) }, revokedAt: null } })).toBe(0);
  if (kind !== "BOTH") expect(await tx.historyRowOwnership.findMany({ where: { entity: independentEntity, recordId: { in: independentIds } }, orderBy: { recordId: "asc" } })).toEqual(independentHistory);
  expect(await tx.historyRowOwnership.findMany({ where: { OR: archivedHistory.map((row) => ({ entity: row.entity, recordId: row.recordId })) }, orderBy: [{ entity: "asc" }, { recordId: "asc" }] })).toEqual(archivedHistory);
  expect(await tx.pairing.findMany({ where: { id: { in: sourcePairings.map((row) => row.id) } }, include: { tutees: true }, orderBy: { id: "asc" } })).toEqual(sourcePairings);
  expect(await tx.pairing.findMany({ where: { id: { in: first.successorPairingIds } }, include: { tutees: true }, orderBy: { id: "asc" } })).toEqual(firstSuccessors);
  // A new reviewed login handover records fresh authority on the exact active
  // binding. Released provenance and every original mapping field stay intact.
  expect(await tx.studentRequestExecutionAssignment.findMany({ where: { surveyId: survey.id }, orderBy: { pairingId: "asc" } })).toEqual(requestExecution.map((row) =>
    selectTutee && !row.releasedAt && row.tuteeId === learnerC
      ? { ...row, revision: row.revision + 1, receiptId: second.receiptId }
      : row,
  ));
  expect(await tx.session.findUniqueOrThrow({ where: { id: completed.id }, include: { tutees: true } })).toEqual(completed);
  expect(await tx.studentSurvey.findUniqueOrThrow({ where: { id: survey.id } })).toEqual(survey);
  expect(await tx.personParticipationTransferReceipt.findUniqueOrThrow({ where: { id: first.receiptId } })).toEqual(firstReceipt);
  const afterHandover = async () => ({
    person: await tx.person.findUniqueOrThrow({ where: { id: f.personId } }),
    users: await tx.user.findMany({ where: { personId: f.personId }, orderBy: { id: "asc" } }),
    history: await tx.historyRowOwnership.findMany({ where: { receiptId: second.receiptId }, orderBy: [{ entity: "asc" }, { recordId: "asc" }] }),
    tokens: await tx.sessionCalendarToken.findMany({ where: { userId: { in: beforeHandover.map((user) => user.id) } }, orderBy: { id: "asc" } }),
    owners: [await tx.tutorProfileOwnership.findMany({ where: { tutorId: { in: [f.tutorA, f.tutorB] } }, orderBy: { tutorId: "asc" } }), await tx.studentProfileOwnership.findMany({ where: { tuteeId: { in: [learnerA, learnerC] } }, orderBy: { tuteeId: "asc" } })],
    requestExecution: await tx.studentRequestExecutionAssignment.findMany({ where: { surveyId: survey.id }, orderBy: { pairingId: "asc" } }),
    receipts: await tx.personParticipationTransferReceipt.findMany({ where: { personId: f.personId }, orderBy: { id: "asc" } }),
    audits: await tx.auditLog.findMany({ where: { entityId: f.personId, operation: "personCombine.transferParticipation" }, orderBy: { id: "asc" } }),
  });
  const accepted = await afterHandover();
  expect(await personParticipationTransferReceipt(tx, f.reviewerId, second.receiptId)).toEqual(second);
  expect(await transferPersonParticipation(tx, f.reviewerId, intent)).toEqual(second);
  expect(await afterHandover()).toEqual(accepted);
}));

it("rejects a wrong confirmation without changing participation, then accepts a fresh review", async () => fixture(async (tx, f) => {
  const input = await reviewed(tx, f);
  const snapshot = async () => ({
    users: await tx.user.findMany({ where: { id: { in: [f.userA, f.userB] } }, orderBy: { id: "asc" } }),
    tutors: await tx.tutor.findMany({ where: { id: { in: [f.tutorA, f.tutorB] } }, orderBy: { id: "asc" } }),
    pairing: await tx.pairing.findUniqueOrThrow({ where: { id: f.pairingId } }),
    successors: await tx.pairingExecutionSuccessor.findMany({ where: { sourcePairingId: f.pairingId } }),
  });
  const before = await snapshot();
  await expect(transferPersonParticipation(tx, f.reviewerId, { ...input, confirmPassword: "Incorrect synthetic password" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Password is incorrect." });
  expect(await snapshot()).toEqual(before);
  expect(await personParticipationTransferReceipt(tx, f.reviewerId, input.operationId)).toBeNull();
  const fresh = { ...await reviewed(tx, f), reason: input.reason };
  expect(await transferPersonParticipation(tx, f.reviewerId, fresh)).toMatchObject({ ok: true, receiptId: fresh.operationId });
}));

it.each(["demoted", "suspended", "missing"] as const)("keeps participation reviewer %s failures distinct from password input", async (condition) => fixture(async (tx, f) => {
  const input = await reviewed(tx, f);
  if (condition === "demoted") await tx.user.update({ where: { id: f.reviewerId }, data: { role: "COORDINATOR" } });
  if (condition === "suspended") await tx.user.update({ where: { id: f.reviewerId }, data: { suspendedAt: new Date() } });
  const actorId = condition === "missing" ? f.id("missing-reviewer") : f.reviewerId;
  await expect(transferPersonParticipation(tx, actorId, { ...input, confirmPassword: "Incorrect synthetic password" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await tx.personParticipationTransferReceipt.findUnique({ where: { id: input.operationId } })).toBeNull();
  expect(await tx.pairingExecutionSuccessor.count({ where: { sourcePairingId: f.pairingId } })).toBe(0);
}));

it("does not permit a nonselected tutor target in a learner-only request", async () => fixture(async (tx, f) => {
  const before = await tx.user.findMany({ where: { id: { in: [f.userA, f.userB] } } });
  await expect(previewPersonParticipationTransfer(tx, { ...f.selection, tutorIds: [], tuteeIds: [f.student], activeTuteeId: f.student })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await tx.user.findMany({ where: { id: { in: [f.userA, f.userB] } } })).toEqual(before);
  expect(await tx.tutor.findUniqueOrThrow({ where: { id: f.tutorB } })).toMatchObject({ status: "ACTIVE" });
}));

it("does not permit a nonselected learner target in a tutor-only request", async () => fixture(async (tx, f) => {
  await expect(previewPersonParticipationTransfer(tx, { ...f.selection, activeTuteeId: f.student })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await tx.user.findUniqueOrThrow({ where: { id: f.userB } })).toMatchObject({ studentId: null });
}));

it("rejects an unrelated selected source without changing its active pointer", async () => fixture(async (tx, f) => {
  const outside = f.id("outside");
  await tx.tutor.create({ data: { id: outside, englishName: "Unrelated", status: "ARCHIVED" } });
  await expect(previewPersonParticipationTransfer(tx, { ...f.selection, activeTutorId: outside, tutorIds: [f.tutorA, outside] })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await tx.tutor.findUniqueOrThrow({ where: { id: outside } })).toMatchObject({ status: "ARCHIVED", personId: null });
}));

it("retains only the approved concrete qualification tuples and original approver", async () => fixture(async (tx, f) => {
  await tx.tutorQualification.create({ data: { tutorId: f.tutorA, subjectId: f.id("source-subject"), approvedById: f.reviewerId, grants: { create: { subjectId: f.id("old-concrete") } } } });
  await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  expect(await tx.qualificationGrant.findMany({ where: { tutorId: f.tutorB }, select: { sourceSubjectId: true, subjectId: true } })).toEqual([{ sourceSubjectId: f.id("source-subject"), subjectId: f.id("old-concrete") }]);
  expect(await tx.qualificationTransferGrant.findFirst({ where: { targetTutorId: f.tutorB } })).toMatchObject({ sourceTutorId: f.tutorA, approvedById: f.reviewerId });
}));

it("advances source authority when explicitly returning A to B to A", async () => fixture(async (tx, f) => {
  await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  const back = { ...f.selection, activeTutorId: f.tutorA };
  const preview = await previewPersonParticipationTransfer(tx, back);
  expect(preview.canTransfer).toBe(true);
  await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f, back));
  expect(await executionParticipantId(tx, "TUTOR", f.tutorB)).toBe(f.tutorA);
  expect(await executionParticipantId(tx, "TUTOR", f.tutorA)).toBe(f.tutorA);
  expect(await tx.participantConsolidation.findUnique({ where: { kind_sourceId: { kind: "TUTOR", sourceId: f.tutorA } } })).toMatchObject({ active: false, revision: 2 });
}));

it("does not erase current or prior response evidence when rebinding execution", async () => fixture(async (tx, f) => {
  const planId = f.id("plan"), cohortId = f.id("cohort"), requestId = f.id("request"), offerId = f.id("offer"), responseId = f.id("response");
  const future = new Date(Date.now() + 14 * 86400000);
  future.setUTCDate(future.getUTCDate() + (2 - future.getUTCDay() + 7) % 7);
  const date = future.toISOString().slice(0, 10);
  const { startsAt, endsAt } = plannedWindow({ date, startMin: 600, online: false }, "Asia/Shanghai");
  await tx.policyDocument.upsert({ where: { slug_locale: { slug: "tutor-policy", locale: "en" } }, create: { slug: "tutor-policy", locale: "en", title: "Synthetic policy", body: "Synthetic tutoring rules", version: "1" }, update: {} });
  const policy = await currentPolicy(tx, "tutor-policy");
  await tx.policyAcceptance.create({ data: { userId: f.userB, slug: "tutor-policy", revision: policy.revision, snapshot: policy.documents, signature: "Synthetic current tutor" } });
  await tx.sessionPlan.create({ data: { id: planId, generationKey: planId, tutorId: f.tutorA, termId: f.termId, originalDate: startsAt.toISOString().slice(0, 10), timeZone: "Asia/Shanghai", sourceFingerprint: "original", assignments: { create: { pairingId: f.pairingId, subject: "Synthetic mathematics", tuteeIds: [f.student], primary: true } } } });
  await tx.sessionPlanCohort.create({ data: { id: cohortId, planId, date, startMin: 600, endMin: 645, startsAt, endsAt } });
  await tx.sessionPlanParticipant.create({ data: { planId, tuteeId: f.student, cohortId } });
  await tx.sessionPlanningRequest.create({ data: { id: requestId, planId, cohortId, kind: "RESCHEDULE", scope: "ONE", participantIds: [f.student], currentOfferId: offerId, offers: { create: { id: offerId, sequence: 1, authorKey: `tutee:${f.student}`, date: startsAt.toISOString().slice(0, 10), startMin: 660, endMin: 705, startsAt: new Date(+startsAt + 3600000), endsAt: new Date(+endsAt + 3600000), cutoffAt: startsAt, responses: { create: { id: responseId, actorKey: `tutor:${f.tutorA}`, actorUserId: f.userA, deliveredAt: new Date(), deadline: new Date(Date.now() + 86400000) } } } } } });
  const before = await tx.sessionPlanningResponse.findUniqueOrThrow({ where: { id: responseId } });
  await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  expect(await tx.sessionPlanningResponse.findUniqueOrThrow({ where: { id: responseId } })).toEqual(before);
  expect(await executionResponseActor(tx, before)).toEqual({ userId: f.userB, actorKey: `tutor:${f.tutorB}` });
  expect(await executionPlanTutorId(tx, planId, f.tutorA)).toBe(f.tutorB);
  const plan = await tx.sessionPlan.findUniqueOrThrow({ where: { id: planId }, include: { term: true, assignments: true, participants: true, continuationMembers: true } });
  expect(await transferredPlanIsCurrent(tx, plan, false)).toBe(true);
  for (const [viewer, role] of [[{ id: f.userB, tutorId: f.tutorB }, "tutor"], [{ id: f.id("student-user") }, "tutee"]] as const) {
    const agenda = await readSessionAgenda(tx, viewer, role);
    expect(agenda.cohorts.find((row) => row.id === cohortId)).toMatchObject({ tutorId: f.tutorB, tutorName: f.tutorB });
    const offer = agenda.requests.find((row) => row.id === requestId)?.currentOffer;
    expect(offer?.responses.find((row) => row.id === responseId)).toMatchObject({
      actorKey: `tutor:${f.tutorA}`, name: f.tutorB, state: "PENDING", isMe: role === "tutor",
      deliveredAt: before.deliveredAt, deadline: before.deadline,
    });
  }
  expect((await tx.sessionPlan.findUniqueOrThrow({ where: { id: planId } })).tutorId).toBe(f.tutorA);
  await sweepSessionPlanning(tx);
  const pending = await tx.sessionPlanningRequest.findUniqueOrThrow({ where: { id: requestId } });
  expect(pending.status).toBe("PENDING");
  expect(await tx.sessionPlanningResponse.findUniqueOrThrow({ where: { id: responseId } })).toEqual(before);
  await tx.user.update({ where: { id: f.userA }, data: { suspendedAt: new Date() } });
  expect(await transferredPlanIsCurrent(tx, plan, false)).toBe(false);
  await expect(respondSession(tx, { id: f.userB, tutorId: f.tutorB }, { requestId, offerId, expectedVersion: pending.version, clientKey: randomUUID(), decision: "ACCEPT" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await tx.sessionPlanningResponse.findUniqueOrThrow({ where: { id: responseId } })).toEqual(before);
  await tx.user.update({ where: { id: f.userA }, data: { suspendedAt: null } });
  const executionBefore = await tx.sessionResponseExecution.findUniqueOrThrow({ where: { responseId } });
  await runAuditedMutation(tx, { id: f.userB, name: "Synthetic retained tutor", role: "TUTOR" }, "sessionPlanning.respond", async (audited) => ({
    ok: true,
    value: await respondSession(audited, { id: f.userB, tutorId: f.tutorB }, { requestId, offerId, expectedVersion: pending.version, clientKey: randomUUID(), decision: "ACCEPT" }),
  }));
  const responseAudit = await tx.auditLog.findFirstOrThrow({ where: { userId: f.userB, operation: "sessionPlanning.respond" } });
  const details = responseAudit.details;
  if (!details || typeof details !== "object" || Array.isArray(details) || !Array.isArray(details.changes)) throw new Error("Expected audited response changes");
  const pinWrites = details.changes.filter((change) => change && typeof change === "object" && !Array.isArray(change) && change.entity === "SessionResponseExecution");
  expect(pinWrites).toHaveLength(1);
  expect(pinWrites[0]).toMatchObject({ write: "updateMany", affectedCount: 1 });
  expect(await tx.sessionPlanningRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ status: "ACCEPTED" });
  expect(await tx.sessionPlanningResponse.findUniqueOrThrow({ where: { id: responseId } })).toMatchObject({ actorUserId: f.userA, actorKey: before.actorKey, state: "ACCEPTED", deliveredAt: before.deliveredAt, deadline: before.deadline });
  expect(await tx.sessionResponseExecution.findUniqueOrThrow({ where: { responseId } })).toMatchObject({ respondedByUserId: f.userB, revision: executionBefore.revision + 1 });
  await tx.term.update({ where: { id: f.termId }, data: { active: false } });
  await tx.tutee.update({ where: { id: f.student }, data: { status: "INACTIVE" } });
  expect(await transferredPlanIsCurrent(tx, { ...plan, term: { ...plan.term, active: false } }, true)).toBe(true);
  const agreed = await tx.sessionPlanParticipant.findUniqueOrThrow({ where: { planId_tuteeId: { planId, tuteeId: f.student } }, include: { cohort: true } });
  expect(await sessionAttendanceContext(tx, { id: f.userB, tutorId: f.tutorB }, agreed.cohortId!, undefined, new Date(+agreed.cohort!.endsAt + 1))).toMatchObject({ tutorId: f.tutorB, tuteeIds: [f.student] });
}));

it("includes transitive predecessor evidence after repeated family transfer", async () => fixture(async (tx, f) => {
  const future = new Date(Date.now() + 7 * 86400000);
  future.setUTCDate(future.getUTCDate() + (2 - future.getUTCDay() + 7) % 7);
  const date = future.toISOString().slice(0, 10), planId = f.id("cancelled-plan");
  const window = plannedWindow({ date, startMin: 600, online: false }, "Asia/Shanghai");
  await tx.sessionPlan.create({ data: { id: planId, generationKey: planId, tutorId: f.tutorA, termId: f.termId, originalDate: date, timeZone: "Asia/Shanghai", sourceFingerprint: "original-cancelled", assignments: { create: { pairingId: f.pairingId, subject: "Synthetic mathematics", tuteeIds: [f.student], primary: true } }, cohorts: { create: { ...window, status: "CANCELLED" } } } });
  const before = await tx.sessionPlan.findUniqueOrThrow({ where: { id: planId }, include: { cohorts: true, assignments: true } });
  const first = await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  const tutorC = f.id("tutor-c");
  await tx.tutor.create({ data: { id: tutorC, personId: f.personId, englishName: "Third source", status: "ACTIVE" } });
  await tx.user.create({ data: { id: f.id("user-c"), personId: f.personId, email: `${f.id("user-c")}@example.test`, role: "TUTOR", tutorId: tutorC, emailVerifiedAt: new Date() } });
  const selection = { ...f.selection, tutorIds: [f.tutorB, tutorC], activeTutorId: tutorC };
  const second = await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f, selection));
  expect(await pairingEvidenceIds(tx, second.successorPairingIds)).toEqual(expect.arrayContaining([f.pairingId, ...first.successorPairingIds, ...second.successorPairingIds]));
  await ensureSessionPlanningWindow(tx);
  expect(await tx.sessionPlan.findUniqueOrThrow({ where: { id: planId }, include: { cohorts: true, assignments: true } })).toEqual(before);
  expect(await tx.sessionPlan.count({ where: { originalDate: date, assignments: { some: { pairingId: { in: [...first.successorPairingIds, ...second.successorPairingIds] } } } } })).toBe(0);
}));


it("keeps later exact source restrictions on canonical participation without inheriting unrelated Person restrictions", async () => fixture(async (tx, f) => {
  await tx.user.create({ data: { id: f.id("unrelated-group-account"), email: `${f.id("unrelated-group-account")}@example.test`, personId: f.personId, suspendedAt: new Date() } });
  expect((await previewPersonParticipationTransfer(tx, f.selection)).canTransfer).toBe(true);
  await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  const ownership = await tx.historyRowOwnership.findUniqueOrThrow({ where: { entity_recordId: { entity: "Tutor", recordId: f.tutorB } } });
  expect(ownership.sourceUserIds).toEqual(expect.arrayContaining([f.userA, f.userB]));
  expect(ownership.sourceUserIds).not.toContain(f.id("unrelated-group-account"));
  await tx.user.update({ where: { id: f.userA }, data: { suspendedAt: new Date() } });
  await expect(requireParticipantSourceParticipation(tx, "TUTOR", f.tutorB)).rejects.toMatchObject({ code: "FORBIDDEN" });
  const preview = await previewPersonParticipationTransfer(tx, { ...f.selection, tutorIds: [f.tutorB] });
  expect(preview.canTransfer).toBe(false);
  const canonicalRestriction = preview.sourceRestrictions.find((source) => source.sourceId === f.tutorB);
  expect(canonicalRestriction?.blockers).toContainEqual({ userId: f.userA, reason: "SUSPENDED" });
}));


it("transfers compatible live work backed by an independent open request when the canonical profile's own intake is closed", async () => fixture(async (tx, f) => {
  const original = f.id("original-request-student"), surveyId = f.id("independent-survey");
  await tx.tutee.create({ data: { id: original, englishName: "Original independent request", status: "INACTIVE", intakeTermId: f.termId } });
  const submittedAt = new Date("2026-01-01T00:00:00Z");
  await tx.studentSurvey.createMany({ data: [
    { id: f.id("closed-own-survey"), tuteeId: f.student, state: "ABORTED" as const },
    { id: surveyId, tuteeId: original, state: "OPEN" as const },
  ].map((row) => ({ ...row, email: `${row.id}@example.test`, intakeTermId: f.termId, payload: {}, policyRevision: "original", policySnapshot: {}, tokenHash: row.id, expiresAt: new Date("2099-01-01T00:00:00Z"), confirmedAt: submittedAt, submittedAt, firstAssignedAt: submittedAt })) });
  await tx.participantConsolidation.create({ data: { kind: "TUTEE", sourceId: original, targetId: f.student, receiptId: "synthetic-prior-transfer", effectiveAt: submittedAt } });
  await tx.studentRequestExecutionAssignment.create({ data: { surveyId, pairingId: f.pairingId, tuteeId: f.student, sourceTuteeId: original } });
  const before = await tx.studentSurvey.findUniqueOrThrow({ where: { id: surveyId } });
  const result = await transferPersonParticipation(tx, f.reviewerId, await reviewed(tx, f));
  expect(await tx.pairingTutee.findMany({ where: { pairingId: result.successorPairingIds[0] } })).toEqual([{ pairingId: result.successorPairingIds[0], tuteeId: f.student }]);
  expect(await tx.studentRequestExecutionAssignment.findUniqueOrThrow({ where: { surveyId_pairingId: { surveyId, pairingId: result.successorPairingIds[0]! } } })).toMatchObject({ tuteeId: f.student, sourceTuteeId: original, releasedAt: null });
  expect(await tx.studentSurvey.findUniqueOrThrow({ where: { id: surveyId } })).toEqual(before);
}));


it.each([false, true])("preserves original request authority through real A→B→publication→C transfers (independent B request: %s)", async (independentB) => fixture(async (tx, f) => {
  const learnerPersonId = f.id("learner-person"), learnerB = f.id("learner-b"), learnerC = f.id("learner-c"), learnerUser = f.id("retained-learner-user"), peerId = f.id("unrelated-peer");
  const now = new Date(), submittedAt = new Date("2026-01-01T00:00:00Z"), verificationDueAt = new Date("2026-01-08T00:00:00Z");
  await tx.person.create({ data: { id: learnerPersonId } });
  await tx.tutee.update({ where: { id: f.student }, data: { personId: learnerPersonId } });
  await tx.user.update({ where: { id: f.id("student-user") }, data: { personId: learnerPersonId } });
  await tx.tutee.createMany({ data: [
    { id: learnerB, personId: learnerPersonId, englishName: "Intermediate learner B" },
    { id: learnerC, personId: learnerPersonId, englishName: "Chosen learner C" },
    { id: peerId, personId: null, englishName: "Unrelated peer" },
  ].map((row) => ({ ...row, status: "ACTIVE" as const, intakeTermId: f.termId })) });
  await tx.user.createMany({ data: [
    { id: learnerUser, personId: learnerPersonId, studentId: learnerB, email: `${learnerUser}@example.test`, passwordHash, tuteeMember: true, emailVerifiedAt: submittedAt },
    { id: f.id("peer-user"), studentId: peerId, email: `${f.id("peer-user")}@example.test`, tuteeMember: true, emailVerifiedAt: submittedAt },
  ] });
  await tx.pairingTutee.createMany({ data: [peerId, ...(independentB ? [learnerB] : [])].map((tuteeId) => ({ pairingId: f.pairingId, tuteeId })) });
  const requests = [];
  for (const tuteeId of [f.student, ...(independentB ? [learnerB] : [])]) {
    requests.push(await tx.studentSurvey.create({ data: {
      id: f.id(`survey-${tuteeId}`), tuteeId, intakeTermId: f.termId,
      email: `${tuteeId}@example.test`, tokenHash: f.id(`token-${tuteeId}`),
      payload: { englishName: tuteeId, signatureName: `Original signature ${tuteeId}` },
      policyRevision: "original-reviewed-policy", policySnapshot: { signedBy: tuteeId },
      submittedAt, confirmedAt: submittedAt, firstAssignedAt: submittedAt, verificationDueAt,
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    } }));
  }
  const originalA = requests[0]!, originalB = requests[1];
  const transfer = async (tuteeIds: string[], activeTuteeId: string) => {
    const selection = { personId: learnerPersonId, retainedUserId: learnerUser, tutorIds: [], activeTutorId: null, tuteeIds, activeTuteeId, acknowledgeHistoryAccessCorrection: true };
    const preview = await previewPersonParticipationTransfer(tx, selection);
    expect(preview.blockers).toEqual([]);
    return transferPersonParticipation(tx, f.reviewerId, { ...selection, fingerprint: preview.fingerprint, operationId: randomUUID(), reason: "Review exact original requests through repeated learner execution transfer", acknowledged: true, confirmPassword: password });
  };

  // Both aliases and all provenance below must be written by the real transfer
  // service. Publication then captures B through the ordinary planning writer.
  const first = await transfer([f.student, learnerB], learnerB);
  expect(await executionParticipantId(tx, "TUTEE", f.student)).toBe(learnerB);
  await ensureSessionPlanningWindow(tx, now);
  const published = await tx.sessionPlan.findFirstOrThrow({
    where: { assignments: { some: { pairingId: { in: first.successorPairingIds } } }, cohorts: { some: { status: "SCHEDULED", startsAt: { gt: now } } } },
    include: { assignments: true, participants: true, cohorts: true }, orderBy: { originalDate: "asc" },
  });
  const originalParticipant = published.participants.find((row) => row.tuteeId === learnerB)!;
  const peerBefore = published.participants.find((row) => row.tuteeId === peerId)!;
  expect(originalParticipant).toBeDefined();
  expect(peerBefore).toBeDefined();
  expect(await tx.sessionParticipantExecution.findUnique({ where: { participantId: originalParticipant.id } })).toBeNull();
  const assignmentsBefore = published.assignments;
  const second = await transfer([learnerB, learnerC], learnerC);
  const successorId = second.successorPairingIds[0]!;
  expect(await executionParticipantId(tx, "TUTEE", f.student)).toBe(learnerC);
  const pinBefore = await tx.sessionParticipantExecution.findUniqueOrThrow({ where: { participantId: originalParticipant.id } });
  expect(pinBefore).toMatchObject({ tuteeId: learnerC });
  expect([...pinBefore.sourceSurveyIds].sort()).toEqual(requests.map((row) => row.id).sort());

  for (const [viewer, role] of [[{ id: f.userA, tutorId: f.tutorA }, "tutor"], [{ id: learnerUser }, "tutee"]] as const) {
    const agenda = await readSessionAgenda(tx, viewer, role, now);
    const cohort = agenda.cohorts.find((row) => row.id === originalParticipant.cohortId);
    expect(cohort?.tutees).toContainEqual({ id: learnerC, name: "Chosen learner C" });
    expect(cohort?.tutees.some((row) => row.id === learnerB || row.name === "Intermediate learner B")).toBe(false);
    if (role === "tutee") expect(cohort?.tutees).toHaveLength(1);
    else expect(cohort?.tutees).toContainEqual({ id: peerId, name: "Unrelated peer" });
  }

  const assertPeerAndPublicationSurvive = async (learnerScheduled: boolean) => {
    // Exercise ordinary invalidation/publication after the real request release;
    // a false stale-source result would cancel the unrelated peer here.
    await ensureSessionPlanningWindow(tx, now);
    expect(await tx.sessionPlanParticipant.findUniqueOrThrow({ where: { id: peerBefore.id } })).toEqual(peerBefore);
    expect(await tx.sessionPlanCohort.findUniqueOrThrow({ where: { id: peerBefore.cohortId! } })).toMatchObject({ status: "SCHEDULED" });
    expect(await tx.sessionPlanParticipant.findUniqueOrThrow({ where: { id: originalParticipant.id } })).toMatchObject({ tuteeId: learnerB, status: learnerScheduled ? "SCHEDULED" : "CANCELLED" });
    expect(await tx.pairingTutee.count({ where: { pairingId: successorId, tuteeId: learnerC } })).toBe(learnerScheduled ? 1 : 0);
    expect(await tx.sessionPlanAssignment.findMany({ where: { planId: published.id } })).toEqual(assignmentsBefore);
    expect(await tx.sessionParticipantExecution.findUniqueOrThrow({ where: { participantId: originalParticipant.id } })).toEqual(pinBefore);
    const currentPlan = await tx.sessionPlan.findUniqueOrThrow({ where: { id: published.id }, include: { term: true, assignments: true, participants: true, continuationMembers: true } });
    expect(await transferredPlanIsCurrent(tx, currentPlan, false)).toBe(true);
  };
  await closeStudentRequest(tx, await tx.studentSurvey.findUniqueOrThrow({ where: { id: originalA.id } }), "ABORTED", now);
  await assertPeerAndPublicationSurvive(independentB);
  expect(await tx.studentSurvey.findUniqueOrThrow({ where: { id: originalA.id } })).toMatchObject({ state: "ABORTED", tuteeId: originalA.tuteeId, payload: originalA.payload, policySnapshot: originalA.policySnapshot, submittedAt, firstAssignedAt: submittedAt, verificationDueAt });
  if (originalB) {
    expect(await tx.studentSurvey.findUniqueOrThrow({ where: { id: originalB.id } })).toEqual(originalB);
    await closeStudentRequest(tx, originalB, "ABORTED", now);
    await assertPeerAndPublicationSurvive(false);
  }
}));

it("ignores ended-term and overdue unconfirmed surveys in UNCONFIRMED_SURVEY blockers while still blocking live active-term unconfirmed surveys (#1010)", async () => fixture(async (tx, f) => {
  const endedTermId = f.id("ended-term");
  await tx.term.create({
    data: {
      id: endedTermId,
      name: "Ended period",
      schoolYear: `ended-${f.id("sy")}`,
      quarter: "Q1",
      active: false,
    },
  });
  const learnerUser = f.id("learner-user");
  const learnerEnded = f.id("learner-ended");
  const learnerOverdue = f.id("learner-overdue");
  const learnerLive = f.id("learner-live");
  await tx.tutee.createMany({
    data: [
      { id: learnerEnded, personId: f.personId, englishName: "Ended Learner", status: "ACTIVE", intakeTermId: endedTermId },
      { id: learnerOverdue, personId: f.personId, englishName: "Overdue Learner", status: "ACTIVE", intakeTermId: f.termId },
      { id: learnerLive, personId: f.personId, englishName: "Live Learner", status: "ACTIVE", intakeTermId: f.termId },
    ],
  });
  await tx.user.create({
    data: {
      id: learnerUser,
      personId: f.personId,
      email: `${learnerUser}@example.test`,
      role: "STUDENT",
      tuteeMember: true,
      passwordHash,
      emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    },
  });
  await tx.studentSurvey.createMany({
    data: [
      {
        id: f.id("survey-ended"),
        tuteeId: learnerEnded,
        intakeTermId: endedTermId,
        email: `${learnerEnded}@example.test`,
        payload: {},
        policyRevision: "original",
        policySnapshot: {},
        tokenHash: f.id("tok-ended"),
        expiresAt: new Date("2099-01-01T00:00:00Z"),
      },
      {
        id: f.id("survey-overdue"),
        tuteeId: learnerOverdue,
        intakeTermId: f.termId,
        email: `${learnerOverdue}@example.test`,
        payload: {},
        policyRevision: "original",
        policySnapshot: {},
        tokenHash: f.id("tok-overdue"),
        expiresAt: new Date("2099-01-01T00:00:00Z"),
        verificationDueAt: new Date("2020-01-01T00:00:00Z"),
      },
      {
        id: f.id("survey-live"),
        tuteeId: learnerLive,
        intakeTermId: f.termId,
        email: `${learnerLive}@example.test`,
        payload: {},
        policyRevision: "original",
        policySnapshot: {},
        tokenHash: f.id("tok-live"),
        expiresAt: new Date("2099-01-01T00:00:00Z"),
        verificationDueAt: new Date("2099-01-01T00:00:00Z"),
      },
    ],
  });

  const endedAndOverdue = await previewPersonParticipationTransfer(tx, {
    personId: f.personId,
    retainedUserId: learnerUser,
    activeTutorId: null,
    activeTuteeId: learnerOverdue,
    tutorIds: [],
    tuteeIds: [learnerEnded, learnerOverdue],
    acknowledgeHistoryAccessCorrection: true,
  });
  expect(
    endedAndOverdue.blockers.some((b) => b.code === "UNCONFIRMED_SURVEY"),
  ).toBe(false);
  expect(endedAndOverdue.canTransfer).toBe(true);

  const withLive = await previewPersonParticipationTransfer(tx, {
    personId: f.personId,
    retainedUserId: learnerUser,
    activeTutorId: null,
    activeTuteeId: learnerLive,
    tutorIds: [],
    tuteeIds: [learnerOverdue, learnerLive],
    acknowledgeHistoryAccessCorrection: true,
  });
  expect(withLive.blockers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "UNCONFIRMED_SURVEY" }),
    ]),
  );
  expect(withLive.canTransfer).toBe(false);
}));

type RecordedSqlLock =
  | { kind: "advisory"; key: string }
  | { kind: "lock-table"; sql: string }
  | { kind: "row"; table: string; mode: "UPDATE" | "SHARE"; ids: string[] };

function parseRawSqlArgs(
  first: unknown,
  rest: readonly unknown[],
): { sql: string; values: readonly unknown[] } | null {
  if (Array.isArray(first)) {
    return {
      sql: (first as readonly string[]).join("?").replace(/\s+/g, " ").trim(),
      values: rest,
    };
  }
  if (
    first &&
    typeof first === "object" &&
    "strings" in first &&
    "values" in first &&
    Array.isArray((first as { strings: unknown }).strings) &&
    Array.isArray((first as { values: unknown }).values)
  ) {
    const fragment = first as {
      strings: readonly string[];
      values: readonly unknown[];
    };
    return {
      sql: fragment.strings.join("?").replace(/\s+/g, " ").trim(),
      values: fragment.values,
    };
  }
  return null;
}

function instrumentTxLocks(
  tx: TransactionDb,
  options?: { onBeforeLockTable?: () => Promise<void> },
) {
  const locks: RecordedSqlLock[] = [];
  let lockTableHookRan = false;
  const wrapped = new Proxy(tx, {
    has(target, prop) {
      // Hide `$transaction` so `inTransaction(wrapped, ...)` reuses this instrumented
      // transaction client directly instead of opening an unwrapped nested Prisma savepoint.
      if (prop === "$transaction") return false;
      return Reflect.has(target, prop);
    },
    get(target, prop, receiver) {
      if (prop === "$executeRaw") {
        return async (first: unknown, ...rest: unknown[]) => {
          const parsed = parseRawSqlArgs(first, rest);
          if (parsed) {
            if (parsed.sql.includes("LOCK TABLE")) {
              if (!lockTableHookRan && options?.onBeforeLockTable) {
                lockTableHookRan = true;
                await options.onBeforeLockTable();
              }
              locks.push({ kind: "lock-table", sql: parsed.sql });
            } else if (
              parsed.sql.includes("pg_advisory_xact_lock") &&
              typeof parsed.values[0] === "string"
            ) {
              locks.push({ kind: "advisory", key: parsed.values[0] });
            }
          }
          return (
            target.$executeRaw as (...args: unknown[]) => Promise<number>
          ).call(target, first, ...rest);
        };
      }
      if (prop === "$queryRaw") {
        return async (first: unknown, ...rest: unknown[]) => {
          const parsed = parseRawSqlArgs(first, rest);
          if (parsed) {
            const tableMatch = /FROM\s+"([^"]+)"/.exec(parsed.sql);
            const mode = parsed.sql.includes("FOR UPDATE")
              ? "UPDATE"
              : parsed.sql.includes("FOR SHARE")
                ? "SHARE"
                : null;
            if (tableMatch && mode) {
              const firstVal = parsed.values[0];
              const ids = Array.isArray(firstVal)
                ? firstVal.filter(
                    (value): value is string => typeof value === "string",
                  )
                : typeof firstVal === "string"
                  ? [firstVal]
                  : [];
              locks.push({ kind: "row", table: tableMatch[1]!, mode, ids });
            }
          }
          return (
            target.$queryRaw as (...args: unknown[]) => Promise<unknown>
          ).call(target, first, ...rest);
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return { tx: wrapped, locks };
}

it("pre-locks external pairing tutor and co-tutee profiles before LOCK TABLE and domain locks when transfer triggers syncPunishmentRemoval (#1391)", async () => fixture(async (tx, f) => {
  const learnerPersonId = f.id("punished-person");
  const sourceTuteeId = f.id("source-tutee");
  const activeTuteeId = f.id("active-tutee");
  const sourceUserId = f.id("source-user");
  const activeUserId = f.id("active-user");
  // External pairing on sourceTutee (transferred to activeTutee via successor pairing)
  const extTutor1Id = f.id("ext-tutor-1");
  const extTutorUser1Id = f.id("ext-tutor-user-1");
  const extCoTutee1Id = f.id("ext-cotutee-1");
  const extCoTuteeUser1Id = f.id("ext-cotutee-user-1");
  // Pre-existing external pairing on activeTutee (not part of sourceTutee's pairings)
  const extTutor2Id = f.id("ext-tutor-2");
  const extTutorUser2Id = f.id("ext-tutor-user-2");
  const extCoTutee2Id = f.id("ext-cotutee-2");
  const extCoTuteeUser2Id = f.id("ext-cotutee-user-2");

  const verifiedAt = new Date("2026-01-01T00:00:00Z");
  await tx.person.create({ data: { id: learnerPersonId } });
  await tx.tutor.createMany({
    data: [
      { id: extTutor1Id, englishName: "External Tutor 1", status: "ACTIVE" },
      { id: extTutor2Id, englishName: "External Tutor 2", status: "ACTIVE" },
    ],
  });
  await tx.tutee.createMany({
    data: [
      { id: sourceTuteeId, personId: learnerPersonId, englishName: "Source Learner", status: "ACTIVE", intakeTermId: f.termId },
      { id: activeTuteeId, personId: learnerPersonId, englishName: "Active Learner", status: "ACTIVE", intakeTermId: f.termId },
      { id: extCoTutee1Id, englishName: "External Co-Tutee 1", status: "ACTIVE", intakeTermId: f.termId },
      { id: extCoTutee2Id, englishName: "External Co-Tutee 2", status: "ACTIVE", intakeTermId: f.termId },
    ],
  });
  await tx.user.createMany({
    data: [
      { id: sourceUserId, personId: learnerPersonId, studentId: sourceTuteeId, tuteeMember: true, role: "STUDENT", email: `${sourceUserId}@example.test`, passwordHash, emailVerifiedAt: verifiedAt },
      { id: activeUserId, personId: learnerPersonId, studentId: activeTuteeId, tuteeMember: true, role: "STUDENT", email: `${activeUserId}@example.test`, passwordHash, emailVerifiedAt: verifiedAt },
      { id: extTutorUser1Id, tutorId: extTutor1Id, role: "TUTOR", email: `${extTutorUser1Id}@example.test`, passwordHash, emailVerifiedAt: verifiedAt },
      { id: extTutorUser2Id, tutorId: extTutor2Id, role: "TUTOR", email: `${extTutorUser2Id}@example.test`, passwordHash, emailVerifiedAt: verifiedAt },
      { id: extCoTuteeUser1Id, studentId: extCoTutee1Id, tuteeMember: true, role: "STUDENT", email: `${extCoTuteeUser1Id}@example.test`, passwordHash, emailVerifiedAt: verifiedAt },
      { id: extCoTuteeUser2Id, studentId: extCoTutee2Id, tuteeMember: true, role: "STUDENT", email: `${extCoTuteeUser2Id}@example.test`, passwordHash, emailVerifiedAt: verifiedAt },
    ],
  });

  const sourcePairing = await tx.pairing.create({
    data: {
      id: f.id("source-pairing"),
      tutorId: extTutor1Id,
      termId: f.termId,
      subject: "Synthetic chemistry",
      dayOfWeek: 3,
      startMin: 600,
      endMin: 645,
      scheduleConfirmed: true,
      roomMode: "NONE",
      tutees: { create: [{ tuteeId: sourceTuteeId }, { tuteeId: extCoTutee1Id }] },
    },
  });
  const activePairing = await tx.pairing.create({
    data: {
      id: f.id("active-pairing"),
      tutorId: extTutor2Id,
      termId: f.termId,
      subject: "Synthetic biology",
      dayOfWeek: 4,
      startMin: 600,
      endMin: 645,
      scheduleConfirmed: true,
      roomMode: "NONE",
      tutees: { create: [{ tuteeId: activeTuteeId }, { tuteeId: extCoTutee2Id }] },
    },
  });

  // One VALID RED card on each profile -> individually below threshold, combined hits removal (>= 2 RED).
  await tx.disciplinaryCard.createMany({
    data: [
      { id: f.id("card-source"), tuteeId: sourceTuteeId, color: "RED", source: "TUTOR", reason: "Synthetic card 1", reviewStatus: "VALID", reviewedById: f.reviewerId, reviewedAt: verifiedAt },
      { id: f.id("card-active"), tuteeId: activeTuteeId, color: "RED", source: "TUTOR", reason: "Synthetic card 2", reviewStatus: "VALID", reviewedById: f.reviewerId, reviewedAt: verifiedAt },
    ],
  });

  const selection = {
    personId: learnerPersonId,
    retainedUserId: activeUserId,
    activeTutorId: null,
    activeTuteeId,
    tutorIds: [],
    tuteeIds: [sourceTuteeId, activeTuteeId],
    acknowledgeHistoryAccessCorrection: true,
  };
  const preview = await previewPersonParticipationTransfer(tx, selection);
  expect(preview.canTransfer).toBe(true);
  expect(preview.discipline.willRemove).toBe(true);

  const intent = {
    ...selection,
    fingerprint: preview.fingerprint,
    operationId: randomUUID(),
    reason: "Consolidate learner profiles and enforce combined disciplinary standing",
    acknowledged: true as const,
    confirmPassword: password,
  };
  const externalRevisionsBefore = await tx.user.findMany({
    where: { id: { in: [extTutorUser1Id, extTutorUser2Id, extCoTuteeUser1Id, extCoTuteeUser2Id] } },
    select: { id: true, historyAccessRevision: true },
    orderBy: { id: "asc" },
  });

  const instrumented = instrumentTxLocks(tx);
  const result = await auditActorScope.run(
    { id: f.reviewerId, name: "Synthetic reviewer", role: "ADMIN" },
    () => transferPersonParticipation(instrumented.tx, f.reviewerId, intent),
  );
  expect(result.ok).toBe(true);
  expect(result.successorPairingIds).toHaveLength(1);

  // Confirm syncPunishmentRemoval actually ran, captured a PARTICIPANT_TUTEE checkpoint, and removed activeTutee.
  expect(await tx.tutee.findUniqueOrThrow({ where: { id: activeTuteeId } })).toMatchObject({ status: "INACTIVE" });
  expect(
    await tx.tuteeRemovalRequest.findFirst({
      where: { tuteeId: activeTuteeId, kind: "PUNISHMENT", state: "APPROVED" },
    }),
  ).not.toBeNull();
  const checkpoint = await tx.recoveryCheckpoint.findFirst({
    where: { adapter: "PARTICIPANT_TUTEE", sourceId: activeTuteeId },
  });
  expect(checkpoint).not.toBeNull();
  // External co-tutees remain enrolled while activeTutee was removed from both pairings.
  expect(
    await tx.pairingTutee.findMany({
      where: { pairingId: result.successorPairingIds[0]! },
    }),
  ).toEqual([{ pairingId: result.successorPairingIds[0]!, tuteeId: extCoTutee1Id }]);
  expect(
    await tx.pairingTutee.findMany({
      where: { pairingId: activePairing.id },
    }),
  ).toEqual([{ pairingId: activePairing.id, tuteeId: extCoTutee2Id }]);
  // Original source pairing stays untouched.
  expect(await tx.pairingTutee.count({ where: { pairingId: sourcePairing.id } })).toBe(2);
  // External users' sessions/history revisions must NOT be revoked.
  expect(
    await tx.user.findMany({
      where: { id: { in: [extTutorUser1Id, extTutorUser2Id, extCoTuteeUser1Id, extCoTuteeUser2Id] } },
      select: { id: true, historyAccessRevision: true },
      orderBy: { id: "asc" },
    }),
  ).toEqual(externalRevisionsBefore);

  // Verify exact canonical lock order.
  const { locks } = instrumented;
  const periodIdx = locks.findIndex((l) => l.kind === "advisory" && l.key === "program:period");
  const nsIdx = locks.findIndex((l) => l.kind === "advisory" && l.key === "identity:username-namespace");
  const leadIdx = locks.findIndex((l) => l.kind === "advisory" && l.key === "program:leadership");
  const lockTableIdx = locks.findIndex((l) => l.kind === "lock-table");
  const userRowIdx = locks.findIndex((l) => l.kind === "row" && l.table === "User" && l.mode === "UPDATE");
  const catalogueIdx = locks.findIndex((l) => l.kind === "advisory" && l.key === "course-catalogue");
  const planningIdx = locks.findIndex((l) => l.kind === "advisory" && l.key === "session-planning");

  expect(periodIdx).toBeGreaterThanOrEqual(0);
  expect(nsIdx).toBeGreaterThan(periodIdx);
  expect(leadIdx).toBeGreaterThan(nsIdx);
  expect(lockTableIdx).toBeGreaterThan(leadIdx);
  expect(userRowIdx).toBeGreaterThan(lockTableIdx);
  expect(catalogueIdx).toBeGreaterThan(userRowIdx);
  expect(planningIdx).toBeGreaterThan(catalogueIdx);

  const expectedProfileIds = [
    f.reviewerId,
    sourceUserId,
    activeUserId,
    extTutorUser1Id,
    extCoTuteeUser1Id,
    extTutorUser2Id,
    extCoTuteeUser2Id,
  ].sort();

  const preTableProfiles = locks
    .slice(leadIdx + 1, lockTableIdx)
    .filter((l): l is { kind: "advisory"; key: string } => l.kind === "advisory" && l.key.startsWith("account-profile:"))
    .map((l) => l.key.slice("account-profile:".length));
  expect(preTableProfiles).toEqual(expectedProfileIds);

  const userRowLock = locks[userRowIdx];
  expect(userRowLock).toEqual({
    kind: "row",
    table: "User",
    mode: "UPDATE",
    ids: expectedProfileIds,
  });

  // Zero account-profile:*, username-namespace, or User row locks may be acquired after domain locks / LOCK TABLE.
  const afterTableFence = locks.slice(userRowIdx + 1);
  expect(
    afterTableFence.filter(
      (l) =>
        (l.kind === "advisory" &&
          (l.key.startsWith("account-profile:") ||
            l.key === "identity:username-namespace")) ||
        (l.kind === "row" && l.table === "User"),
    ),
  ).toEqual([]);
  // Confirm nested syncPunishmentRemoval / tuteeCheckpointAdapter.lock domain locks were captured.
  expect(
    afterTableFence.some(
      (l) =>
        l.kind === "row" &&
        l.table === "Tutee" &&
        l.mode === "UPDATE" &&
        l.ids.includes(activeTuteeId),
    ),
  ).toBe(true);
}));

it("rejects with CONFLICT if an external pairing owner appears on activeTuteeId between pre-lock discovery and LOCK TABLE (#1391 TOCTOU)", async () => fixture(async (tx, f) => {
  const learnerPersonId = f.id("toctou-person");
  const sourceTuteeId = f.id("toctou-source-tutee");
  const activeTuteeId = f.id("toctou-active-tutee");
  const activeUserId = f.id("toctou-active-user");
  const lateExtTutorId = f.id("toctou-late-tutor");
  const lateExtTutorUserId = f.id("toctou-late-tutor-user");
  const verifiedAt = new Date("2026-01-01T00:00:00Z");

  await tx.person.create({ data: { id: learnerPersonId } });
  await tx.tutee.createMany({
    data: [
      { id: sourceTuteeId, personId: learnerPersonId, englishName: "TOCTOU Source", status: "ACTIVE", intakeTermId: f.termId },
      { id: activeTuteeId, personId: learnerPersonId, englishName: "TOCTOU Active", status: "ACTIVE", intakeTermId: f.termId },
    ],
  });
  await tx.user.create({
    data: { id: activeUserId, personId: learnerPersonId, studentId: activeTuteeId, tuteeMember: true, role: "STUDENT", email: `${activeUserId}@example.test`, passwordHash, emailVerifiedAt: verifiedAt },
  });

  const selection = {
    personId: learnerPersonId,
    retainedUserId: activeUserId,
    activeTutorId: null,
    activeTuteeId,
    tutorIds: [],
    tuteeIds: [sourceTuteeId, activeTuteeId],
    acknowledgeHistoryAccessCorrection: true,
  };
  const intent = await reviewed(tx, f, selection);

  const instrumented = instrumentTxLocks(tx, {
    onBeforeLockTable: async () => {
      // Simulate a concurrent transaction adding activeTuteeId to a new active-term
      // pairing with a brand-new external tutor owner right before LOCK TABLE acquires its fence.
      await tx.tutor.create({ data: { id: lateExtTutorId, englishName: "Late External Tutor", status: "ACTIVE" } });
      await tx.user.create({ data: { id: lateExtTutorUserId, tutorId: lateExtTutorId, role: "TUTOR", email: `${lateExtTutorUserId}@example.test`, passwordHash, emailVerifiedAt: verifiedAt } });
      await tx.pairing.create({
        data: {
          id: f.id("late-active-pairing"),
          tutorId: lateExtTutorId,
          termId: f.termId,
          subject: "Late Biology",
          dayOfWeek: 5,
          startMin: 600,
          endMin: 645,
          scheduleConfirmed: true,
          roomMode: "NONE",
          tutees: { create: { tuteeId: activeTuteeId } },
        },
      });
    },
  });

  await expect(
    transferPersonParticipation(instrumented.tx, f.reviewerId, intent),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await tx.personParticipationTransferReceipt.findUnique({ where: { id: intent.operationId } }),
  ).toBeNull();
  // Never acquired an out-of-order profile or User row lock for the late-arriving external tutor.
  expect(
    instrumented.locks.some(
      (l) =>
        (l.kind === "advisory" && l.key === `account-profile:${lateExtTutorUserId}`) ||
        (l.kind === "row" && l.table === "User" && l.ids.includes(lateExtTutorUserId)),
    ),
  ).toBe(false);
}));

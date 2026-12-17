import type { Session } from "next-auth";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import {
  previewPersonParticipationTransfer,
  transferPersonParticipation,
} from "~/server/person-participation";
import { currentPolicy } from "~/server/policy-acceptance";
import { ensureSessionPlanningWindow } from "~/server/session-planning";
import {
  activeRequestPairingDeletionMessage,
  publishedPairingDeletionMessage,
} from "~/server/session-planning/deletion-guards";
import { lockEntity } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const PASSWORD = "Synthetic-pairing-integrity-460!";
const PASSWORD_HASH = hashPasswordForTest(PASSWORD);

const IDS = {
  term: "c000000000000000000130601",
  inactiveTerm: "c000000000000000000130602",
  person: "c000000000000000000130603",
  tutorA: "c000000000000000000130604",
  tutorB: "c000000000000000000130605",
  adminUser: "c000000000000000000130606",
  headUser: "c000000000000000000130607",
  tutorUserA: "c000000000000000000130608",
  tutorUserB: "c000000000000000000130609",
  tutee1: "c000000000000000000130610",
  tutee2: "c000000000000000000130611",
  subject: "c000000000000000000130612",
  roomA: "c000000000000000000130613",
  roomB: "c000000000000000000130614",
  slotPrimary: "c000000000000000000130615",
  slotOther: "c000000000000000000130616",
  slotThird: "c000000000000000000130617",
} as const;

const SUBJECT_NAME = "Integrity Mathematics";

function actor(role: Session["role"] = "ADMIN") {
  const userId =
    role === "HEAD"
      ? IDS.headUser
      : role === "TUTOR"
        ? IDS.tutorUserA
        : IDS.adminUser;
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: userId, name: `Integrity ${role}` },
      role,
      tutorId: role === "TUTOR" ? IDS.tutorA : null,
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

async function combineTutorPairings(pairingIds: string[], slotId: string | null = IDS.slotPrimary) {
  const before = await actor("TUTOR").pairingGroups.mine();
  return actor("TUTOR").pairingGroups.save({
    snapshot: before.snapshot,
    groups: [{ id: before.groups[0]?.id, pairingIds, slotId }],
  });
}

async function waitForBlockedBy(blockerPid: number) {
  await vi.waitUntil(
    async () => {
      const [row] = await db.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE ${blockerPid} = ANY(pg_blocking_pids(pid))
        ) AS waiting`;
      return row?.waiting;
    },
    { timeout: 5000, interval: 10 },
  );
}

beforeEach(async () => {
  await db.$transaction(async (tx) => {
    await resetTestDatabase(tx);
    await tx.person.create({ data: { id: IDS.person } });
    await tx.term.createMany({
      data: [
        {
          id: IDS.term,
          name: "Integrity 26-27 Q1",
          schoolYear: "26-27",
          quarter: "Q1",
          active: true,
        },
        {
          id: IDS.inactiveTerm,
          name: "Integrity 25-26 Q4",
          schoolYear: "25-26",
          quarter: "Q4",
          active: false,
        },
      ],
    });
    await tx.tutor.createMany({
      data: [
        {
          id: IDS.tutorA,
          personId: IDS.person,
          englishName: "Integrity Tutor A",
          status: "ACTIVE",
        },
        {
          id: IDS.tutorB,
          personId: IDS.person,
          englishName: "Integrity Tutor B",
          status: "ACTIVE",
        },
      ],
    });
    await tx.user.createMany({
      data: [
        {
          id: IDS.adminUser,
          name: "Integrity ADMIN",
          email: "integrity-admin@example.test",
          role: "ADMIN",
          passwordHash: PASSWORD_HASH,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          id: IDS.headUser,
          name: "Integrity HEAD",
          email: "integrity-head@example.test",
          role: "HEAD",
          passwordHash: PASSWORD_HASH,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          id: IDS.tutorUserA,
          personId: IDS.person,
          name: "Integrity Tutor A",
          email: "integrity-tutor-a@example.test",
          role: "TUTOR",
          tutorId: IDS.tutorA,
          passwordHash: PASSWORD_HASH,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          id: IDS.tutorUserB,
          personId: IDS.person,
          name: "Integrity Tutor B",
          email: "integrity-tutor-b@example.test",
          role: "TUTOR",
          tutorId: IDS.tutorB,
          passwordHash: PASSWORD_HASH,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    });
    await tx.policyDocument.create({
      data: {
        slug: "tutor-policy",
        locale: "en",
        title: "Integrity tutor policy",
        body: "Integrity tutor policy body",
        version: "1",
      },
    });
    const tutorPolicy = await currentPolicy(tx, "tutor-policy");
    await tx.policyAcceptance.create({
      data: {
        userId: IDS.tutorUserA,
        slug: "tutor-policy",
        revision: tutorPolicy.revision,
        snapshot: tutorPolicy.documents,
        signature: "Integrity Tutor A",
      },
    });
    await tx.subject.create({ data: { id: IDS.subject, name: SUBJECT_NAME } });
    await tx.tutorQualification.createMany({
      data: [IDS.tutorA, IDS.tutorB].map((tutorId) => ({
        tutorId,
        subjectId: IDS.subject,
        approvedById: IDS.adminUser,
      })),
    });
    await tx.qualificationGrant.createMany({
      data: [IDS.tutorA, IDS.tutorB].map((tutorId) => ({
        tutorId,
        sourceSubjectId: IDS.subject,
        subjectId: IDS.subject,
      })),
    });
    await tx.tutee.createMany({
      data: [
        {
          id: IDS.tutee1,
          englishName: "Integrity Student 1",
          status: "ACTIVE",
          intakeTermId: IDS.term,
        },
        {
          id: IDS.tutee2,
          englishName: "Integrity Student 2",
          status: "ACTIVE",
          intakeTermId: IDS.term,
        },
      ],
    });
    await tx.room.createMany({
      data: [
        { id: IDS.roomA, name: "Integrity Room A" },
        { id: IDS.roomB, name: "Integrity Room B" },
      ],
    });
    await tx.timeSlot.createMany({
      data: [
        {
          id: IDS.slotPrimary,
          label: "Tuesday Morning",
          dayOfWeek: 2,
          startMin: 600,
          endMin: 660,
        },
        {
          id: IDS.slotOther,
          label: "Wednesday Morning",
          dayOfWeek: 3,
          startMin: 600,
          endMin: 660,
        },
        {
          id: IDS.slotThird,
          label: "Thursday Morning",
          dayOfWeek: 4,
          startMin: 600,
          endMin: 660,
        },
      ],
    });
  });
}, 20_000);

afterAll(async () => {
  await db.$disconnect();
});

describe("#1306 PairingGroup.primaryPairingId integrity on updatePairing and deletePairing", () => {
  it("reassigns primaryPairingId when admin.updatePairing detaches the primary of a 3-pairing group and keeps bulk room allocation working", async () => {
    // Block all rooms at slotPrimary so the 3-pairing group is created unassigned (AUTO shortage).
    await db.roomUnavailability.createMany({
      data: [IDS.roomA, IDS.roomB].map((roomId) => ({
        roomId,
        dayOfWeek: 2,
        startMin: 600,
        endMin: 660,
      })),
    });

    const p1 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1, IDS.tutee2],
      roomMode: "AUTO",
    });
    const p2 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotOther,
      tuteeIds: [IDS.tutee1, IDS.tutee2],
      roomMode: "AUTO",
    });
    const p3 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotThird,
      tuteeIds: [IDS.tutee1, IDS.tutee2],
      roomMode: "AUTO",
    });

    await combineTutorPairings([p1.id, p2.id, p3.id], IDS.slotPrimary);
    const p1Before = await db.pairing.findUniqueOrThrow({ where: { id: p1.id } });
    const groupId = p1Before.groupId!;
    const groupBefore = await db.pairingGroup.findUniqueOrThrow({ where: { id: groupId } });
    expect(groupBefore.primaryPairingId).toBe(p1.id);

    // Detach the primary pairing by moving it to a different time slot.
    const detached = await actor().admin.updatePairing({
      id: p1.id,
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotOther,
      tuteeIds: [IDS.tutee1, IDS.tutee2],
      roomMode: "AUTO",
      expectedRoomVersion: p1Before.roomVersion,
    });
    expect(detached.groupId).toBeNull();

    const expectedNextPrimary = [p2.id, p3.id].sort((a, b) => (a < b ? -1 : 1))[0]!;
    const groupAfter = await db.pairingGroup.findUniqueOrThrow({ where: { id: groupId } });
    expect(groupAfter.primaryPairingId).toBe(expectedNextPrimary);

    // Unblock rooms at slotPrimary and run bulk auto-assignment on the remaining 2-pairing group.
    await db.roomUnavailability.deleteMany({});
    const remaining = await db.pairing.findMany({
      where: { id: { in: [p2.id, p3.id] } },
      orderBy: { id: "asc" },
    });
    expect(remaining.every((row) => row.groupId === groupId && row.roomId === null)).toBe(true);

    const bulk = await actor().admin.autoAssignUnassignedRooms({
      targets: remaining.map((row) => ({
        id: row.id,
        expectedRoomVersion: row.roomVersion,
      })),
    });
    expect(bulk).toEqual({ assigned: 1, unassigned: 0, total: 1 });

    const assignedRows = await db.pairing.findMany({
      where: { id: { in: [p2.id, p3.id] } },
      orderBy: { id: "asc" },
    });
    expect(assignedRows[0]!.roomId).toBeTruthy();
    expect(assignedRows[0]!.roomId).toBe(assignedRows[1]!.roomId);
  });

  it("reassigns primaryPairingId when admin.deletePairing deletes the primary of a 3-pairing group and keeps person-participation consolidation working", async () => {
    const p1 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1, IDS.tutee2],
      roomMode: "FIXED",
      roomId: IDS.roomA,
    });
    const p2 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotOther,
      tuteeIds: [IDS.tutee1, IDS.tutee2],
      roomMode: "NONE",
    });
    const p3 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotThird,
      tuteeIds: [IDS.tutee1, IDS.tutee2],
      roomMode: "NONE",
    });

    await combineTutorPairings([p1.id, p2.id, p3.id], IDS.slotPrimary);
    const groupId = (await db.pairing.findUniqueOrThrow({ where: { id: p1.id } })).groupId!;
    expect((await db.pairingGroup.findUniqueOrThrow({ where: { id: groupId } })).primaryPairingId).toBe(
      p1.id,
    );

    // Delete the primary member.
    await actor().admin.deletePairing({ id: p1.id });
    expect(await db.pairing.findUnique({ where: { id: p1.id } })).toBeNull();

    const expectedNextPrimary = [p2.id, p3.id].sort((a, b) => (a < b ? -1 : 1))[0]!;
    const groupAfter = await db.pairingGroup.findUniqueOrThrow({ where: { id: groupId } });
    expect(groupAfter.primaryPairingId).toBe(expectedNextPrimary);

    // Account consolidation (`person-participation.ts`) must transfer the remaining group cleanly.
    const selection = {
      personId: IDS.person,
      retainedUserId: IDS.tutorUserB,
      activeTutorId: IDS.tutorB,
      activeTuteeId: null,
      tutorIds: [IDS.tutorA, IDS.tutorB],
      tuteeIds: [],
      acknowledgeHistoryAccessCorrection: true,
    };
    const preview = await previewPersonParticipationTransfer(db, selection);
    expect(preview.canTransfer).toBe(true);
    const transferred = await transferPersonParticipation(db, IDS.adminUser, {
      ...selection,
      fingerprint: preview.fingerprint,
      operationId: randomUUID(),
      reason: "Consolidate duplicate tutor accounts after primary pairing deletion",
      acknowledged: true,
      confirmPassword: PASSWORD,
    });
    expect(transferred.successorPairingIds).toHaveLength(2);

    const successors = await db.pairing.findMany({
      where: { id: { in: transferred.successorPairingIds } },
      include: { group: true },
    });
    expect(successors).toHaveLength(2);
    const newGroupId = successors[0]!.groupId!;
    expect(newGroupId).toBeTruthy();
    expect(successors.every((row) => row.groupId === newGroupId && row.tutorId === IDS.tutorB)).toBe(
      true,
    );
    expect(
      successors.some((row) => row.id === successors[0]!.group?.primaryPairingId),
    ).toBe(true);
  });

  it("preserves primaryPairingId when deleting a non-primary member of a 3-pairing group", async () => {
    const p1 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1],
      roomMode: "NONE",
    });
    const p2 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotOther,
      tuteeIds: [IDS.tutee1],
      roomMode: "NONE",
    });
    const p3 = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotThird,
      tuteeIds: [IDS.tutee1],
      roomMode: "NONE",
    });

    // Make p2 the primary by putting it first in pairingIds.
    await combineTutorPairings([p2.id, p1.id, p3.id], IDS.slotPrimary);
    const groupId = (await db.pairing.findUniqueOrThrow({ where: { id: p2.id } })).groupId!;
    expect((await db.pairingGroup.findUniqueOrThrow({ where: { id: groupId } })).primaryPairingId).toBe(
      p2.id,
    );

    await actor().admin.deletePairing({ id: p1.id });
    const groupAfter = await db.pairingGroup.findUniqueOrThrow({ where: { id: groupId } });
    expect(groupAfter.primaryPairingId).toBe(p2.id);
  });

  it("dissolves an under-sized historical group cleanly when deleting one of its two members", async () => {
    const p1 = await db.pairing.create({
      data: {
        tutorId: IDS.tutorA,
        termId: IDS.inactiveTerm,
        subject: SUBJECT_NAME,
        dayOfWeek: 2,
        startMin: 600,
        endMin: 660,
        scheduleConfirmed: true,
        roomMode: "NONE",
      },
    });
    const p2 = await db.pairing.create({
      data: {
        tutorId: IDS.tutorA,
        termId: IDS.inactiveTerm,
        subject: SUBJECT_NAME,
        dayOfWeek: 2,
        startMin: 600,
        endMin: 660,
        scheduleConfirmed: true,
        roomMode: "NONE",
      },
    });
    const group = await db.pairingGroup.create({
      data: {
        tutorId: IDS.tutorA,
        termId: IDS.inactiveTerm,
        primaryPairingId: p1.id,
      },
    });
    await db.pairing.updateMany({
      where: { id: { in: [p1.id, p2.id] } },
      data: { groupId: group.id },
    });

    await actor().admin.deletePairing({ id: p1.id });
    expect(await db.pairingGroup.findUnique({ where: { id: group.id } })).toBeNull();
    expect((await db.pairing.findUniqueOrThrow({ where: { id: p2.id } })).groupId).toBeNull();
  });
});

describe("#1307 admin.deletePairing SessionPlan guards, StudentRequestExecutionAssignment guard, and lockSessionPlanning", () => {
  it("blocks admin.deletePairing with BAD_REQUEST when SessionPlanAssignment references the pairing", async () => {
    const pairing = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1],
      roomMode: "AUTO",
    });

    await ensureSessionPlanningWindow(db);
    expect(
      await db.sessionPlanAssignment.count({ where: { pairingId: pairing.id } }),
    ).toBeGreaterThan(0);

    await expect(actor().admin.deletePairing({ id: pairing.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: publishedPairingDeletionMessage,
    });
    expect(await db.pairing.findUnique({ where: { id: pairing.id } })).not.toBeNull();
  });

  it("blocks admin.deletePairing with BAD_REQUEST when SessionPlanContinuationMember references the pairing", async () => {
    const pairing = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1],
      roomMode: "NONE",
    });

    const plan = await db.sessionPlan.create({
      data: {
        generationKey: `continuation-guard-${randomUUID()}`,
        tutorId: IDS.tutorA,
        termId: IDS.term,
        originalDate: "2026-09-15",
        timeZone: "Asia/Shanghai",
        sourceFingerprint: `fp-${randomUUID()}`,
      },
    });
    await db.sessionPlanContinuationMember.create({
      data: {
        planId: plan.id,
        pairingId: pairing.id,
        tuteeId: IDS.tutee1,
        sourceTuteeId: IDS.tutee1,
        joinedAt: new Date("2026-09-10T00:00:00Z"),
        releasedAt: new Date("2026-09-12T00:00:00Z"),
      },
    });

    await expect(actor().admin.deletePairing({ id: pairing.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: publishedPairingDeletionMessage,
    });
    expect(await db.pairing.findUnique({ where: { id: pairing.id } })).not.toBeNull();
  });

  it("blocks admin.deletePairing with BAD_REQUEST when a transferred SessionPlanExecution targets the pairing", async () => {
    const pairing = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1],
      roomMode: "NONE",
    });

    const plan = await db.sessionPlan.create({
      data: {
        generationKey: `transferred-guard-${randomUUID()}`,
        tutorId: IDS.tutorB,
        termId: IDS.term,
        originalDate: "2026-09-15",
        timeZone: "Asia/Shanghai",
        sourceFingerprint: `fp-${randomUUID()}`,
      },
    });
    await db.sessionPlanExecution.create({
      data: {
        planId: plan.id,
        tutorId: IDS.tutorA,
        assignments: [
          {
            sourcePairingId: "legacy-predecessor-pairing",
            targetPairingId: pairing.id,
          },
        ],
        receiptId: randomUUID(),
      },
    });

    await expect(actor().admin.deletePairing({ id: pairing.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: publishedPairingDeletionMessage,
    });
    expect(await db.pairing.findUnique({ where: { id: pairing.id } })).not.toBeNull();
  });

  it("blocks admin.deletePairing with BAD_REQUEST while an unreleased StudentRequestExecutionAssignment references the pairing, and succeeds after release", async () => {
    const survey = await db.studentSurvey.create({
      data: {
        tuteeId: IDS.tutee1,
        state: "OPEN",
        email: "integrity-student-1@example.test",
        intakeTermId: IDS.term,
        payload: {},
        policyRevision: "1",
        policySnapshot: {},
        tokenHash: `token-${randomUUID()}`,
        expiresAt: new Date("2099-01-01T00:00:00Z"),
        confirmedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const pairing = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1],
      roomMode: "NONE",
    });
    await db.studentRequestExecutionAssignment.create({
      data: {
        surveyId: survey.id,
        pairingId: pairing.id,
        tuteeId: IDS.tutee1,
        sourceTuteeId: IDS.tutee1,
      },
    });

    await expect(actor("HEAD").admin.deletePairing({ id: pairing.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: activeRequestPairingDeletionMessage,
    });
    expect(await db.pairing.findUnique({ where: { id: pairing.id } })).not.toBeNull();

    // Once released via the signup workflow (`releasedAt != null`), deletion succeeds.
    await db.studentRequestExecutionAssignment.update({
      where: { surveyId_pairingId: { surveyId: survey.id, pairingId: pairing.id } },
      data: {
        releasedAt: new Date("2026-01-02T00:00:00Z"),
        revision: { increment: 1 },
      },
    });

    const deleted = await actor("HEAD").admin.deletePairing({ id: pairing.id });
    expect(deleted.id).toBe(pairing.id);
    expect(await db.pairing.findUnique({ where: { id: pairing.id } })).toBeNull();
  });

  it("releases stale unreleased StudentRequestExecutionAssignment rows when a student was already detached via updatePairing so empty pairings never deadlock", async () => {
    const survey = await db.studentSurvey.create({
      data: {
        tuteeId: IDS.tutee1,
        state: "OPEN",
        email: "integrity-detached@example.test",
        intakeTermId: IDS.term,
        payload: {},
        policyRevision: "1",
        policySnapshot: {},
        tokenHash: `token-detached-${randomUUID()}`,
        expiresAt: new Date("2099-01-01T00:00:00Z"),
        confirmedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const pairing = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1],
      roomMode: "NONE",
    });
    await db.studentRequestExecutionAssignment.create({
      data: {
        surveyId: survey.id,
        pairingId: pairing.id,
        tuteeId: IDS.tutee1,
        sourceTuteeId: IDS.tutee1,
      },
    });

    // Detach the student from the pairing via updatePairing (which removes PairingTutee
    // without stamping StudentRequestExecutionAssignment.releasedAt).
    const beforeDetach = await db.pairing.findUniqueOrThrow({ where: { id: pairing.id } });
    await actor("HEAD").admin.updatePairing({
      id: pairing.id,
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [],
      roomMode: "NONE",
      expectedRoomVersion: beforeDetach.roomVersion,
    });
    expect(await db.pairingTutee.count({ where: { pairingId: pairing.id } })).toBe(0);

    // Deleting the now-empty pairing must succeed and stamp releasedAt + increment revision.
    const deleted = await actor("HEAD").admin.deletePairing({ id: pairing.id });
    expect(deleted.id).toBe(pairing.id);
    expect(await db.pairing.findUnique({ where: { id: pairing.id } })).toBeNull();

    const stamped = await db.studentRequestExecutionAssignment.findUniqueOrThrow({
      where: { surveyId_pairingId: { surveyId: survey.id, pairingId: pairing.id } },
    });
    expect(stamped.releasedAt).not.toBeNull();
    expect(stamped.revision).toBe(2);
  });

  it("releases stale unreleased StudentRequestExecutionAssignment rows for inactive-term or closed-survey pairings on deletePairing", async () => {
    const inactiveSurvey = await db.studentSurvey.create({
      data: {
        tuteeId: IDS.tutee1,
        state: "OPEN",
        email: "integrity-inactive-term@example.test",
        intakeTermId: IDS.inactiveTerm,
        payload: {},
        policyRevision: "1",
        policySnapshot: {},
        tokenHash: `token-inactive-${randomUUID()}`,
        expiresAt: new Date("2099-01-01T00:00:00Z"),
        confirmedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const inactivePairing = await db.pairing.create({
      data: {
        tutorId: IDS.tutorA,
        termId: IDS.inactiveTerm,
        subject: SUBJECT_NAME,
        dayOfWeek: 2,
        startMin: 600,
        endMin: 660,
        scheduleConfirmed: true,
        roomMode: "NONE",
        tutees: { create: { tuteeId: IDS.tutee1 } },
      },
    });
    await db.studentRequestExecutionAssignment.create({
      data: {
        surveyId: inactiveSurvey.id,
        pairingId: inactivePairing.id,
        tuteeId: IDS.tutee1,
        sourceTuteeId: IDS.tutee1,
      },
    });

    await actor("HEAD").admin.deletePairing({ id: inactivePairing.id });
    expect(await db.pairing.findUnique({ where: { id: inactivePairing.id } })).toBeNull();
    const stampedInactive =
      await db.studentRequestExecutionAssignment.findUniqueOrThrow({
        where: {
          surveyId_pairingId: {
            surveyId: inactiveSurvey.id,
            pairingId: inactivePairing.id,
          },
        },
      });
    expect(stampedInactive.releasedAt).not.toBeNull();
    expect(stampedInactive.revision).toBe(2);

    // Active-term pairing whose survey was later closed (ABORTED) also releases cleanly.
    const closedSurvey = await db.studentSurvey.create({
      data: {
        tuteeId: IDS.tutee2,
        state: "OPEN",
        email: "integrity-closed@example.test",
        intakeTermId: IDS.term,
        payload: {},
        policyRevision: "1",
        policySnapshot: {},
        tokenHash: `token-closed-${randomUUID()}`,
        expiresAt: new Date("2099-01-01T00:00:00Z"),
        confirmedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const activePairing = await db.pairing.create({
      data: {
        tutorId: IDS.tutorA,
        termId: IDS.term,
        subject: SUBJECT_NAME,
        dayOfWeek: 3,
        startMin: 600,
        endMin: 660,
        scheduleConfirmed: true,
        roomMode: "NONE",
        tutees: { create: { tuteeId: IDS.tutee2 } },
      },
    });
    await db.studentRequestExecutionAssignment.create({
      data: {
        surveyId: closedSurvey.id,
        pairingId: activePairing.id,
        tuteeId: IDS.tutee2,
        sourceTuteeId: IDS.tutee2,
      },
    });
    await db.studentSurvey.update({
      where: { id: closedSurvey.id },
      data: { state: "ABORTED" },
    });

    await actor("HEAD").admin.deletePairing({ id: activePairing.id });
    expect(await db.pairing.findUnique({ where: { id: activePairing.id } })).toBeNull();
    const stampedClosed =
      await db.studentRequestExecutionAssignment.findUniqueOrThrow({
        where: {
          surveyId_pairingId: {
            surveyId: closedSurvey.id,
            pairingId: activePairing.id,
          },
        },
      });
    expect(stampedClosed.releasedAt).not.toBeNull();
    expect(stampedClosed.revision).toBe(2);
  });

  it("acquires the session-planning advisory lock inside admin.deletePairing before deleting", async () => {
    const pairing = await actor().admin.createPairing({
      tutorId: IDS.tutorA,
      subject: SUBJECT_NAME,
      subjectId: IDS.subject,
      timeSlotId: IDS.slotPrimary,
      tuteeIds: [IDS.tutee1],
      roomMode: "NONE",
    });

    let releaseLock!: () => void;
    const holdLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired!: () => void;
    const lockReady = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    let blockerPid = 0;

    const holder = db.$transaction(async (tx) => {
      const [pidRow] = await tx.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid() AS pid`;
      blockerPid = pidRow!.pid;
      await lockEntity(tx, "session-planning");
      lockAcquired();
      await holdLock;
    });

    await lockReady;
    let deleteFinished = false;
    const deletePromise = actor()
      .admin.deletePairing({ id: pairing.id })
      .then((res) => {
        deleteFinished = true;
        return res;
      });

    await waitForBlockedBy(blockerPid);
    expect(deleteFinished).toBe(false);

    releaseLock();
    await holder;
    const deleted = await deletePromise;
    expect(deleted.id).toBe(pairing.id);
  });
});

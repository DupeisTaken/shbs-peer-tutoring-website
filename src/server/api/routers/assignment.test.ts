import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "~/server/db";
import { createCaller } from "../root";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { approveQualification } from "~/server/qualifications";
import { ApprovalQueued } from "~/server/approvals";
import type { AssignmentOperation } from "~/lib/assignment-qualification";
import { legacyAcademicRecordId } from "~/lib/historical-academics";
import { lockEntity } from "~/server/transactions";
import { resetTestDatabase } from "~/test/db-reset";

// This suite resets fixtures only after the repository's loopback database guard passes.
assertIsolatedTestDatabase(process.env.DATABASE_URL);
const actor = (id = "assignment-admin", role: Session["role"] = "ADMIN") =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: id, email: `${id}@example.test` },
      role,
      tutorId: null,
      expires: "2099-01-01T00:00:00Z",
    },
  });
beforeEach(async () => {
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      { emailVerifiedAt: new Date(),
        id: "assignment-admin",
        role: "ADMIN",
        email: "assignment-admin@example.test",
      },
      { emailVerifiedAt: new Date(),
        id: "assignment-reviewer",
        role: "ADMIN",
        email: "assignment-reviewer@example.test",
      },
      { emailVerifiedAt: new Date(),
        id: "assignment-coordinator",
        role: "COORDINATOR",
        email: "assignment-coordinator@example.test",
      },
      { emailVerifiedAt: new Date(),
        id: "assignment-viewer",
        role: "VIEWER",
        email: "assignment-viewer@example.test",
      },
      { emailVerifiedAt: new Date(),
        id: "assignment-tutor",
        role: "TUTOR",
        email: "assignment-tutor@example.test",
      },
    ],
  });
  await db.term.create({
    data: {
      name: "Assignment Test",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
});
afterAll(() => db.$disconnect());

async function fixture() {
  const tutor = await db.tutor.create({
    data: { englishName: "Synthetic Ada", status: "ACTIVE" },
  });
  const subject = await db.subject.create({
    data: { name: "Synthetic Mathematics" },
  });
  const slot = await db.timeSlot.create({
    data: {
      label: "Synthetic Monday",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
    },
  });
  return {
    tutor,
    subject,
    input: {
      tutorId: tutor.id,
      subjectId: subject.id,
      subject: subject.name,
      timeSlotId: slot.id,
      tuteeIds: [] as string[],
    },
  };
}
async function ready(id: string) {
  // Boundary timing itself is exercised with a fake clock in the domain/UI tests.
  await db.studentActionConfirmation.update({
    where: { id },
    data: { readyAt: new Date(Date.now() - 1) },
  });
}

it("cancellation deletes only the authenticated actor's unused confirmation", async () => {
  const ticket = await actor().studentWorkflow.prepareAction({
    action: "ASSIGN",
    target: "review-target",
  });
  expect(
    await actor("assignment-reviewer").studentWorkflow.cancelAction({
      ticket: ticket.id,
    }),
  ).toEqual({ count: 0 });
  expect(
    await db.studentActionConfirmation.findUnique({ where: { id: ticket.id } }),
  ).not.toBeNull();
  expect(
    await actor().studentWorkflow.cancelAction({ ticket: ticket.id }),
  ).toEqual({ count: 1 });
  const spent = await actor().studentWorkflow.prepareAction({
    action: "ASSIGN",
    target: "review-target",
  });
  await db.studentActionConfirmation.update({
    where: { id: spent.id },
    data: { usedAt: new Date() },
  });
  expect(
    await actor().studentWorkflow.cancelAction({ ticket: spent.id }),
  ).toEqual({ count: 0 });
  const anonymous = createCaller({ db, headers: new Headers(), session: null });
  await expect(
    anonymous.studentWorkflow.cancelAction({ ticket: spent.id }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

it.each(["manual", "legacy", "survey"] as const)(
  "requires and consumes override evidence for %s request assignment",
  async (kind) => {
    const { subject, input } = await fixture();
    const term = await db.term.findFirstOrThrow({ where: { active: true } });
    let operation: AssignmentOperation;
    let payload: unknown;
    let apply: (overrideTicket?: string) => Promise<unknown>;
    if (kind === "survey") {
      const survey = await db.studentSurvey.create({
        data: {
          email: "synthetic-student@example.test",
          intakeTermId: term.id,
          tokenHash: "synthetic-token-hash",
          expiresAt: new Date(Date.now() + 86400000),
          confirmedAt: new Date(),
          policyRevision: "synthetic-test-revision",
          policySnapshot: [],
          payload: {
            englishName: "Synthetic Survey Student",
            email: "synthetic-student@example.test",
            preferredContact: "synthetic-student@example.test",
            firstChoiceId: subject.id,
            slotIds: [input.timeSlotId],
            signatureName: "Synthetic Survey Student",
            agreed: true,
            policyRevision: "synthetic-test-revision",
          },
        },
      });
      const consequence = await actor().studentWorkflow.prepareAction({
        action: "ASSIGN",
        target: survey.id,
      });
      await ready(consequence.id);
      const value = {
        id: survey.id,
        tutorId: input.tutorId,
        subjectId: subject.id,
        ticket: consequence.id,
      };
      operation = "studentWorkflow.assign";
      payload = value;
      apply = (overrideTicket) =>
        actor().studentWorkflow.assign({ ...value, overrideTicket });
    } else {
      const student = await db.tutee.create({
        data: {
          englishName: "Synthetic Manual Student",
          firstChoiceId: subject.id,
          status: "PENDING",
          intakeTermId: term.id,
        },
      });
      if (kind === "manual") {
        const value = {
          tuteeId: student.id,
          expectedUpdatedAt: student.updatedAt,
          assignments: [
            {
              tutorId: input.tutorId,
              subjectId: subject.id,
              subject: subject.name,
            },
          ],
        };
        operation = "admin.assignSignup";
        payload = value;
        apply = (overrideTicket) =>
          actor().admin.assignSignup({ ...value, overrideTicket });
      } else {
        const value = {
          tuteeId: student.id,
          tutorId: input.tutorId,
          termId: term.id,
        };
        operation = "admin.assignTuteeToTutor";
        payload = value;
        apply = (overrideTicket) =>
          actor().admin.assignTuteeToTutor({ ...value, overrideTicket });
      }
    }
    await expect(apply()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    const prepared = await actor().assignment.prepare({ operation, payload });
    await ready(prepared.ticket!.id);
    await apply(prepared.ticket!.id);
    expect(
      await db.pairing.count({
        where: { tutorId: input.tutorId, subject: subject.name },
      }),
    ).toBe(1);
    expect(
      await db.pairing.findFirstOrThrow({ where: { tutorId: input.tutorId } }),
    ).toMatchObject({ scheduleConfirmed: false, timeSlotId: null });
    expect(
      (
        await db.studentActionConfirmation.findUniqueOrThrow({
          where: { id: prepared.ticket!.id },
        })
      ).usedAt,
    ).not.toBeNull();
  },
);

it("enforces permission checks on preparation and direct assignment", async () => {
  const { input } = await fixture();
  for (const [id, role] of [
    ["assignment-viewer", "VIEWER"],
    ["assignment-tutor", "TUTOR"],
  ] as const) {
    await expect(
      actor(id, role).assignment.prepare({
        operation: "admin.createPairing",
        payload: input,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      actor(id, role).admin.createPairing(input),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  await expect(actor().admin.createPairing(input)).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
  });
  expect(await db.pairing.count()).toBe(0);
});

it("approved persisted grants group correctly and assign without an override", async () => {
  const { tutor, subject, input } = await fixture();
  await db.$transaction((tx) =>
    approveQualification(tx, tutor.id, subject.id, "assignment-admin"),
  );
  expect(await actor().admin.subjectEligibility()).toContainEqual({
    tutorId: tutor.id,
    subjectId: subject.id,
  });
  expect(
    await actor().assignment.prepare({
      operation: "admin.createPairing",
      payload: input,
    }),
  ).toEqual({ mismatches: [], ticket: null });
  await expect(actor().admin.createPairing(input)).resolves.toMatchObject({
    tutorId: tutor.id,
    subject: subject.name,
    scheduleConfirmed: true,
  });
});

it("rejects early, cancelled, reused, changed, and other-user tickets", async () => {
  const { input } = await fixture();
  const prepared = await actor().assignment.prepare({
    operation: "admin.createPairing",
    payload: input,
  });
  const overrideTicket = prepared.ticket!.id;
  expect(prepared.mismatches).toHaveLength(1);
  await expect(
    actor().admin.createPairing({ ...input, overrideTicket }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await ready(overrideTicket);
  await expect(
    actor("assignment-reviewer").admin.createPairing({
      ...input,
      overrideTicket,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const other = await db.tutor.create({
    data: { englishName: "Synthetic Ben", status: "ACTIVE" },
  });
  await expect(
    actor().admin.createPairing({
      ...input,
      tutorId: other.id,
      overrideTicket,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await actor().assignment.cancel({ ticket: overrideTicket });
  await expect(
    actor().admin.createPairing({ ...input, overrideTicket }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const reopened = await actor().assignment.prepare({
    operation: "admin.createPairing",
    payload: input,
  });
  await ready(reopened.ticket!.id);
  await actor().admin.createPairing({
    ...input,
    overrideTicket: reopened.ticket!.id,
  });
  await expect(
    actor().admin.createPairing({
      ...input,
      overrideTicket: reopened.ticket!.id,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.pairing.count()).toBe(1);
});

it("preserves scheduling rejection and rolls back consumption on failure", async () => {
  const { input } = await fixture();
  const room = await db.room.create({ data: { name: "Synthetic room" } });
  await db.roomUnavailability.create({
    data: { roomId: room.id, dayOfWeek: 1, startMin: 900, endMin: 960 },
  });
  const payload = { ...input, roomId: room.id };
  const prepared = await actor().assignment.prepare({
    operation: "admin.createPairing",
    payload,
  });
  await ready(prepared.ticket!.id);
  await expect(
    actor().admin.createPairing({
      ...payload,
      overrideTicket: prepared.ticket!.id,
    }),
  ).rejects.toThrow();
  expect(await db.pairing.count()).toBe(0);
  expect(
    (
      await db.studentActionConfirmation.findUniqueOrThrow({
        where: { id: prepared.ticket!.id },
      })
    ).usedAt,
  ).toBeNull();
});

it("rejects a level archived after its warning without consuming the acknowledgement", async () => {
  const { subject, input } = await fixture();
  const level = await db.subjectLevel.create({
    data: { name: "Synthetic level", rank: 1 },
  });
  await db.subject.update({
    where: { id: subject.id },
    data: { levelId: level.id },
  });
  const prepared = await actor().assignment.prepare({
    operation: "admin.createPairing",
    payload: input,
  });
  await ready(prepared.ticket!.id);
  await db.subjectLevel.update({
    where: { id: level.id },
    data: { active: false },
  });
  await expect(
    actor().admin.createPairing({
      ...input,
      overrideTicket: prepared.ticket!.id,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.pairing.count()).toBe(0);
  expect(
    (
      await db.studentActionConfirmation.findUniqueOrThrow({
        where: { id: prepared.ticket!.id },
      })
    ).usedAt,
  ).toBeNull();
});

it("rejects explicit membership revocation after warning and never restores access", async () => {
  const { tutor, input } = await fixture();
  await db.user.update({
    where: { id: "assignment-tutor" },
    data: { tutorId: tutor.id, tutorAccessRevoked: false },
  });
  const prepared = await actor().assignment.prepare({
    operation: "admin.createPairing",
    payload: input,
  });
  await ready(prepared.ticket!.id);
  await db.user.update({
    where: { id: "assignment-tutor" },
    data: { tutorAccessRevoked: true },
  });
  await expect(
    actor().admin.createPairing({
      ...input,
      overrideTicket: prepared.ticket!.id,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    actor().assignment.prepare({
      operation: "admin.createPairing",
      payload: input,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.pairing.count()).toBe(0);
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: "assignment-tutor" } }))
      .tutorAccessRevoked,
  ).toBe(true);
});

it("preserves historical schedule-only edits but rejects adding students to an archived course", async () => {
  const { subject, input } = await fixture();
  const term = await db.term.findFirstOrThrow({ where: { active: true } });
  const pairing = await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      tutorId: input.tutorId,
      subject: input.subject,
      timeSlotId: input.timeSlotId,
      termId: term.id,
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
    },
  });
  await db.subject.update({
    where: { id: subject.id },
    data: { active: false },
  });
  const payload = { ...input, id: pairing.id };
  expect(
    await actor().assignment.prepare({
      operation: "admin.updatePairing",
      payload,
    }),
  ).toEqual({ ticket: null, mismatches: [] });
  await expect(actor().admin.updatePairing(payload)).resolves.toMatchObject({
    id: pairing.id,
    scheduleConfirmed: true,
  });
  const student = await db.tutee.create({
    data: { englishName: "Synthetic Student" },
  });
  await expect(
    actor().admin.updatePairing({ ...payload, tuteeIds: [student.id] }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("requires fresh reviewer evidence and applies the override within the approval transaction", async () => {
  const { input } = await fixture();
  const coordinator = actor("assignment-coordinator", "COORDINATOR");
  const prepared = await coordinator.assignment.prepare({
    operation: "admin.createPairing",
    payload: input,
  });
  await ready(prepared.ticket!.id);
  await expect(
    coordinator.admin.createPairing({
      ...input,
      overrideTicket: prepared.ticket!.id,
    }),
  ).rejects.toHaveProperty("cause", expect.any(ApprovalQueued));
  expect(await db.pairing.count()).toBe(0);
  const proposal = await db.approvalRequest.findFirstOrThrow();
  await expect(
    actor().approval.decide({
      id: proposal.id,
      approve: true,
      note: "Review synthetic assignment",
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const review = await actor().assignment.prepare({
    operation: "admin.createPairing",
    payload: input,
  });
  await ready(review.ticket!.id);
  await actor().approval.decide({
    id: proposal.id,
    approve: true,
    note: "Confirmed qualification mismatch",
    overrideTicket: review.ticket!.id,
  });
  expect(await db.pairing.count()).toBe(1);
  expect(
    (await db.approvalRequest.findUniqueOrThrow({ where: { id: proposal.id } }))
      .state,
  ).toBe("APPROVED");
});

it("assignSignup allows reassigning a superseded transferred subject, preserves historical academics, and notifies retained owners (#1323)", async () => {
  const { tutor, subject } = await fixture();
  await db.$transaction((tx) =>
    approveQualification(tx, tutor.id, subject.id, "assignment-admin"),
  );
  const priorTerm = await db.term.create({
    data: {
      name: "Prior Term",
      schoolYear: "25-26",
      quarter: "Q4",
      active: false,
    },
  });
  const activeTerm = await db.term.findFirstOrThrow({ where: { active: true } });
  const otherTutor = await db.tutor.create({
    data: { englishName: "Transferred Tutor", status: "ACTIVE" },
  });
  const student = await db.tutee.create({
    data: {
      englishName: "Retained Owner Student",
      firstChoiceId: subject.id,
      status: "PENDING",
      gradeLevel: "G10",
      intakeTermId: priorTerm.id,
    },
  });
  const retainedOwner = await db.user.create({
    data: {
      id: "retained-student-owner",
      role: "STUDENT",
      email: "retained-owner@example.test",
      emailVerifiedAt: new Date(),
    },
  });
  await db.studentProfileOwnership.create({
    data: { tuteeId: student.id, userId: retainedOwner.id },
  });

  // Create an active-term pairing for the same subject and mark it superseded by a
  // successor pairing that no longer includes this tutee.
  const supersededPairing = await db.pairing.create({
    data: {
      tutorId: otherTutor.id,
      termId: activeTerm.id,
      subject: subject.name,
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      scheduleConfirmed: true,
      tutees: { create: [{ tuteeId: student.id }] },
    },
  });
  const successorPairing = await db.pairing.create({
    data: {
      tutorId: otherTutor.id,
      termId: activeTerm.id,
      subject: subject.name,
      dayOfWeek: 2,
      startMin: 900,
      endMin: 960,
      scheduleConfirmed: true,
    },
  });
  await db.pairingExecutionSuccessor.create({
    data: {
      sourcePairingId: supersededPairing.id,
      targetPairingId: successorPairing.id,
      receiptId: "synthetic-transfer-receipt",
      effectiveAt: new Date("2026-09-01T00:00:00Z"),
    },
  });

  const res = await actor().admin.assignSignup({
    tuteeId: student.id,
    expectedUpdatedAt: student.updatedAt,
    assignments: [
      { tutorId: tutor.id, subjectId: subject.id, subject: subject.name },
    ],
  });
  expect(res).toEqual({ ok: true, fulfilled: true });

  // (a) A new current pairing was created for the subject despite the superseded pairing.
  const created = await db.pairing.findMany({
    where: { tutorId: tutor.id, termId: activeTerm.id, subject: subject.name },
    include: { tutees: true },
  });
  expect(created).toHaveLength(1);
  expect(created[0]?.tutees.map((row) => row.tuteeId)).toEqual([student.id]);
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: student.id } })).status,
  ).toBe("ACTIVE");

  // (b) Historical academic snapshot was preserved for the prior intake term.
  const snapshot = await db.historicalAcademicRecord.findUnique({
    where: { id: legacyAcademicRecordId("TUTEE", student.id) },
  });
  expect(snapshot).toMatchObject({
    tuteeId: student.id,
    rawGrade: "G10",
    schoolYear: "25-26",
  });

  // (c) Retained owner (with no direct User.studentId link) received the assignment notification.
  const notices = await db.notification.findMany({
    where: { userId: retainedOwner.id, link: "/student" },
  });
  expect(notices).toHaveLength(1);
});

it("assignSignup reads the active period inside the program:period lock so a concurrent period rollover cannot pair into a stale term (#1323)", async () => {
  const { tutor, subject } = await fixture();
  await db.$transaction((tx) =>
    approveQualification(tx, tutor.id, subject.id, "assignment-admin"),
  );
  const oldTerm = await db.term.findFirstOrThrow({ where: { active: true } });
  const student = await db.tutee.create({
    data: {
      englishName: "Period Rollover Student",
      firstChoiceId: subject.id,
      status: "PENDING",
      intakeTermId: oldTerm.id,
    },
  });

  let lockHeld!: () => void;
  let releaseLock!: () => void;
  const lockReady = new Promise<void>((r) => {
    lockHeld = r;
  });
  const proceedRollover = new Promise<void>((r) => {
    releaseLock = r;
  });

  const rolloverTx = db.$transaction(async (tx) => {
    await lockEntity(tx, "program:period");
    lockHeld();
    await proceedRollover;
    await tx.term.update({
      where: { id: oldTerm.id },
      data: { active: false },
    });
    return tx.term.create({
      data: {
        name: "Assignment Test Q2",
        schoolYear: "26-27",
        quarter: "Q2",
        active: true,
      },
    });
  });

  await lockReady;
  const assignPromise = actor().admin.assignSignup({
    tuteeId: student.id,
    expectedUpdatedAt: student.updatedAt,
    assignments: [
      { tutorId: tutor.id, subjectId: subject.id, subject: subject.name },
    ],
  });
  await new Promise((r) => setTimeout(r, 40));
  releaseLock();

  const [newTerm] = await Promise.all([rolloverTx, assignPromise]);
  const pairing = await db.pairing.findFirstOrThrow({
    where: { tutorId: tutor.id, subject: subject.name },
  });
  expect(pairing.termId).toBe(newTerm.id);
  expect(pairing.termId).not.toBe(oldTerm.id);
});

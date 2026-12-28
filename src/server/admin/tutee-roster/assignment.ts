import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  activeManagementActor,
  cuid,
} from "~/server/admin/management-helpers";
import type { AdminSession } from "~/server/admin/tutor-roster";
import { enforceAssignmentQualification } from "~/server/assignment-qualification";
import { lockUsernameNamespace } from "~/server/auth/username";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { notifyUsers } from "~/server/notifications/create";
import { supersededPairingIds } from "~/server/participant-execution";
import { getActivePeriod } from "~/server/period";
import { lockCatalogue } from "~/server/qualifications";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import {
  assertStudentRequestAssignable,
  stampStudentAssignment,
} from "~/server/student-request-state";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

export const assignTuteeToTutorInput = z.object({
  overrideTicket: z.string().optional(),
  tuteeId: cuid,
  tutorId: cuid,
  termId: cuid,
  subject: z.string().trim().min(1).optional(),
  expectedUpdatedAt: expectedUpdatedAt.optional(),
});

export type AssignTuteeToTutorInput = z.infer<typeof assignTuteeToTutorInput>;

/**
 * Review action: assign a tutee to a tutor. Creates a pairing (subject defaults to the
 * tutee's first-choice subject) in the given term and marks the tutee ACTIVE. The tutor
 * then picks the default time slot from their own dashboard.
 */
export async function assignTuteeToTutor(
  db: DomainDb,
  session: AdminSession,
  input: AssignTuteeToTutorInput,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    await lockCatalogue(tx);
    const initialTutee = await tx.tutee.findUnique({
      where: { id: input.tuteeId },
      select: { id: true, firstChoice: { select: { name: true } } },
    });
    if (!initialTutee) {
      if (input.expectedUpdatedAt !== undefined) staleConflict();
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutee not found.",
      });
    }
    const term = await tx.term.findUnique({
      where: { id: input.termId },
      select: { id: true, active: true },
    });
    if (!term) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Term not found.",
      });
    }
    if (!term.active) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Cannot assign pairings in an inactive term.",
      });
    }
    const subject = input.subject ?? initialTutee.firstChoice?.name;
    if (!subject) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "No subject: pick a subject for this tutee or pass a subject.",
      });
    }
    await enforceAssignmentQualification(
      tx,
      session.user.id,
      "admin.assignTuteeToTutor",
      input,
    );
    await assertStudentRequestAssignable(tx, input.tuteeId, { subject });
    await preserveHistoricalAcademics(tx, "TUTEE", input.tuteeId);
    if (input.expectedUpdatedAt !== undefined) {
      const currentTutee = await tx.tutee.findUnique({
        where: { id: input.tuteeId },
        select: { updatedAt: true },
      });
      if (
        currentTutee?.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
      ) {
        staleConflict();
      }
    }

    const pairing = await tx.pairing.create({
      data: {
        tutorId: input.tutorId,
        termId: input.termId,
        subject,
        // Placeholder schedule — the tutor sets the real time when they pick a slot.
        scheduleConfirmed: false,
        dayOfWeek: 1,
        startMin: 15 * 60 + 30,
        endMin: 16 * 60 + 30,
        tutees: { create: [{ tuteeId: input.tuteeId }] },
      },
      select: { id: true },
    });
    await tx.tutee.update({
      where: { id: input.tuteeId },
      data: { status: "ACTIVE" },
    });
    await stampStudentAssignment(tx, input.tuteeId);
    return pairing;
  });
}

export const assignSignupInput = z.object({
  overrideTicket: z.string().optional(),
  tuteeId: cuid,
  expectedUpdatedAt,
  assignments: z
    .array(
      z.object({
        subject: z.string().trim().min(1),
        subjectId: cuid.optional(),
        tutorId: cuid,
      }),
    )
    .min(1, "Pick a tutor for at least one subject")
    .max(50),
});

export type AssignSignupInput = z.infer<typeof assignSignupInput>;

/**
 * Assign a pending signup's subject choices to tutors in one go — e.g. their first choice
 * (Chemistry) to tutor A and second choice (Biology) to tutor B. Creates a pairing per
 * assignment and flips the tutee ACTIVE. Each tutor then picks the real time slot.
 */
export async function assignSignup(
  db: DomainDb,
  session: AdminSession,
  input: AssignSignupInput,
) {
  return inTransaction(db, async (tx) => {
    // Canonical lock order: program:period -> username-namespace -> User(actor) FOR SHARE
    // -> course-catalogue -> signup review lock (inside assertStudentRequestAssignable) -> tutee:<id>.
    // Active period is resolved inside the transaction after program:period so a
    // concurrent period rollover cannot pair into a stale term.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    await lockCatalogue(tx);
    await enforceAssignmentQualification(
      tx,
      session.user.id,
      "admin.assignSignup",
      input,
    );
    await assertStudentRequestAssignable(tx, input.tuteeId, {
      subjects: input.assignments.map((a) => a.subject),
      subjectIds: input.assignments.flatMap((a) =>
        a.subjectId ? [a.subjectId] : [],
      ),
    });
    await lockEntity(tx, `tutee:${input.tuteeId}`);
    const period = await getActivePeriod(tx);
    const tutee = await tx.tutee.findUnique({
      where: { id: input.tuteeId },
      select: {
        status: true,
        englishName: true,
        firstChoice: { select: { name: true } },
        secondChoice: { select: { name: true } },
      },
    });
    if (tutee?.status !== "PENDING") staleConflict();
    await preserveHistoricalAcademics(tx, "TUTEE", input.tuteeId);

    // Subjects this tutee already has a current tutor for — re-assigns of the same
    // subject are skipped so a partially-processed request can be finished without
    // duplicating pairings, while superseded transferred pairings do not block reassignment.
    const superseded = await supersededPairingIds(tx);
    const existing = await tx.pairingTutee.findMany({
      where: {
        tuteeId: input.tuteeId,
        ...(superseded.length ? { pairingId: { notIn: superseded } } : {}),
        pairing: { termId: period.termId },
      },
      select: { pairing: { select: { subject: true } } },
    });
    const assignedSubjects = new Set(existing.map((e) => e.pairing.subject));

    const addedAssignments: { tutorName: string; subject: string }[] = [];
    for (const a of input.assignments) {
      const choices = [tutee.firstChoice?.name, tutee.secondChoice?.name];
      if (
        !choices.includes(a.subject) ||
        !(await tx.tutor.count({
          where: { id: a.tutorId, status: "ACTIVE" },
        }))
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose a requested subject and an active tutor.",
        });
      }
      if (assignedSubjects.has(a.subject)) continue;

      await tx.pairing.create({
        data: {
          tutorId: a.tutorId,
          termId: period.termId,
          subject: a.subject,
          // Placeholder schedule — the tutor sets the real time when they pick a slot.
          scheduleConfirmed: false,
          dayOfWeek: 1,
          startMin: 15 * 60 + 30,
          endMin: 16 * 60 + 30,
          tutees: { create: [{ tuteeId: input.tuteeId }] },
        },
      });
      assignedSubjects.add(a.subject);
      const assignedTutor = await tx.tutor.findUniqueOrThrow({
        where: { id: a.tutorId },
        select: { englishName: true },
      });
      addedAssignments.push({
        tutorName: assignedTutor.englishName,
        subject: a.subject,
      });
    }

    // A request is "fulfilled" once every subject choice the tutee actually provided has
    // a tutor. Only then does it leave the queue (→ ACTIVE); partial assignments keep it
    // PENDING so the remaining choice can still be processed.
    const provided = [
      tutee.firstChoice?.name,
      tutee.secondChoice?.name,
    ].filter((n): n is string => !!n);
    const fulfilled =
      provided.length > 0 && provided.every((c) => assignedSubjects.has(c));

    // Concurrency guard: the version match + still-PENDING status both must hold, or another
    // coordinator got there first. The status flip (or no-op touch) bumps updatedAt.
    const flip = await tx.tutee.updateMany({
      where: {
        id: input.tuteeId,
        status: "PENDING",
        updatedAt: input.expectedUpdatedAt,
      },
      data: { status: fulfilled ? "ACTIVE" : "PENDING" },
    });
    if (flip.count === 0) staleConflict();

    // Notify live direct and retained profile owners (deduplicated), excluding
    // suspended, merged, or recovery-voided accounts.
    const retainedOwner =
      typeof tx.studentProfileOwnership?.findUnique === "function"
        ? await tx.studentProfileOwnership.findUnique({
            where: { tuteeId: input.tuteeId },
            select: { userId: true },
          })
        : null;
    const recipientUsers = await tx.user.findMany({
      where: {
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        OR: [
          { studentId: input.tuteeId },
          ...(retainedOwner ? [{ id: retainedOwner.userId }] : []),
        ],
      },
      select: { id: true },
    });
    const recipientIds = [...new Set(recipientUsers.map((u) => u.id))];
    if (recipientIds.length > 0)
      await withRecoveryDeliverySource(
        tx,
        { entity: "Tutee", recordId: input.tuteeId },
        () =>
          notifyUsers(
            recipientIds,
            {
              ...notificationInAppEvent(
                "student_assignment_updated",
                undefined,
                {
                  en: addedAssignments.length
                    ? `You were matched with ${addedAssignments.map((a) => `${a.tutorName} (${a.subject})`).join("; ")}. Your tutor will confirm the weekly time.`
                    : "Your assignment review is complete.",
                  zh: addedAssignments.length
                    ? `你已匹配到 ${addedAssignments.map((a) => `${a.tutorName}（${a.subject}）`).join("；")}，辅导伙伴将确认每周辅导时间。`
                    : "你的分配审核已完成。",
                },
              ),
              title: "Your tutoring assignment was updated",
              link: "/student",
            },
            tx,
          ),
      );
    await stampStudentAssignment(tx, input.tuteeId);
    return { ok: true, fulfilled };
  });
}

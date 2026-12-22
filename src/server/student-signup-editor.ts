import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import { surveyInput } from "~/lib/student-signup";
import { currentStudentSignupPayload } from "./student-signup-answers";
import { ownedStudentIds } from "./student-ownership";
import { inTransaction, type DomainDb } from "./transactions";
import { isActiveCourseSubject } from "./course-choices";
import { consumeStudentAction } from "./student-workflow";
import {
  assignedSignupSubjects,
  droppedSignupSubjects,
  editStudentSignupAnswers,
  isSignupTuteeInactive,
  studentSignupAnswersInput,
  type studentSignupEditInput,
} from "./student-signup-state";
export {
  assertSignupEditPeriod,
  assertSignupTuteeActive,
  assignedSignupSubjects,
  droppedSignupSubjects,
  isSignupTuteeInactive,
  normalizeStudentSignupAnswers,
  restoreStudentSignupAnswers,
  studentSignupAnswersInput,
  studentSignupEditInput,
} from "./student-signup-state";

export async function inspectOwnedStudentSignup(
  db: DomainDb,
  userId: string,
  id: string,
  management = false,
) {
  return inTransaction(
    db,
    async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          tuteeMember: true,
          schoolDeparture: { select: { reason: true } },
        },
      });
      if (
        !user ||
        user.suspendedAt ||
        user.mergedIntoId ||
        user.recoveryVoidedAt ||
        (management
          ? !["HEAD", "ADMIN", "COORDINATOR"].includes(user.role) ||
            !!user.schoolDeparture?.reason
          : user.role === "VIEWER" ||
            (!user.tuteeMember && !user.schoolDeparture?.reason))
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      const row = await tx.studentSurvey.findUnique({ where: { id } });
      if (!row) {
        throw new TRPCError({ code: management ? "NOT_FOUND" : "FORBIDDEN" });
      }
      if (
        !management &&
        (!row.tuteeId ||
          !(await ownedStudentIds(tx, userId)).includes(row.tuteeId))
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      const term = await tx.term.findUnique({
        where: { id: row.intakeTermId },
        select: { active: true },
      });
      const tuteeInactive = !management
        ? await isSignupTuteeInactive(tx, row.tuteeId)
        : false;
      const assigned = row.tuteeId
        ? await assignedSignupSubjects(tx, row)
        : { subjectIds: [], unresolved: false };
      const payload = currentStudentSignupPayload(row);
      const subjectIds = [payload.firstChoiceId, payload.secondChoiceId].filter(
        (value): value is string => typeof value === "string" && !!value,
      );
      const dropped = await droppedSignupSubjects(tx, row.id, subjectIds);
      const persistedSubjects = (
        await tx.subject.findMany({
          where: { id: { in: subjectIds } },
          select: {
            id: true,
            name: true,
            active: true,
            level: { select: { active: true } },
          },
        })
      ).map((subject) => ({
        id: subject.id,
        name: subject.name,
        active: isActiveCourseSubject(subject),
      }));
      const persistedSlots = await tx.timeSlot.findMany({
        where: {
          id: {
            in: Array.isArray(payload.slotIds)
              ? (payload.slotIds as string[])
              : [],
          },
        },
        select: {
          id: true,
          label: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
          active: true,
        },
      });
      const appeal = await tx.studentSignupAppeal.findFirst({
        where: {
          surveyId: row.id,
          ...(row.invalidatedAt
            ? { invalidityVersion: row.invalidityVersion }
            : {}),
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, reason: true, state: true, createdAt: true },
      });
      return {
        id: row.id,
        version: row.currentVersion,
        editable:
          !tuteeInactive &&
          row.state === "OPEN" &&
          !!term?.active &&
          !(
            !row.confirmedAt &&
            row.verificationDueAt &&
            row.verificationDueAt <= new Date()
          ),
        email: row.email,
        state: row.state,
        submittedAt: row.submittedAt,
        answers: studentSignupAnswersInput.parse(
          currentStudentSignupPayload(row),
        ),
        originalSignature: surveyInput.parse(row.payload).signatureName,
        originalPolicyRevision: row.policyRevision,
        assignedSubjectIds: assigned.subjectIds,
        droppedSubjectIds: dropped.subjectIds,
        droppedLockedSubjectIds: dropped.lockedSubjectIds,
        droppedSubjects: dropped.entries,
        assignmentsUnresolved: assigned.unresolved,
        subjectEditingBlocked: assigned.unresolved,
        persistedSubjects,
        persistedSlots,
        isInvalid: !!row.invalidatedAt,
        invalidityVersion: row.invalidityVersion,
        canAppeal:
          row.state === "OPEN" &&
          !!term?.active &&
          !!row.invalidatedAt &&
          !appeal &&
          !(
            !row.confirmedAt &&
            row.verificationDueAt &&
            row.verificationDueAt <= new Date()
          ),
        appeal,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

/** Keep ordinary management proof consumption in the web workflow boundary. */
export function editOwnedStudentSignup(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof studentSignupEditInput>,
  management?: { signedTicket: string; releaseChangedAssignments: true; recoveryActionId?: string },
) {
  return editStudentSignupAnswers(db, userId, input, management, consumeStudentAction);
}

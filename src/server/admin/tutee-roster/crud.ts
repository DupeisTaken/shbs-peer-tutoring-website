import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { normalizeGrade } from "~/lib/academics";
import { legacyAcademicRecordId } from "~/lib/historical-academics";
import { fullPersonName, optionalPersonNameFields } from "~/lib/person-name";
import { isHistoricalTutee } from "~/lib/tutee-history";
import { updateAccountProfile } from "~/server/account-profile";
import {
  activeManagementActor,
  blankToNull,
  boundedTrimmed,
  cuid,
  lockManagementAccounts,
  optionalReason,
  TUTEE_STATUS,
} from "~/server/admin/management-helpers";
import type { AdminSession } from "~/server/admin/tutor-roster";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import {
  executionParticipantId,
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "~/server/participant-execution";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import {
  configuredLegacyIntakeName,
  configuredNewNames,
  configuredProfileNames,
} from "~/server/program/name-fields";
import {
  assertOfferedGrade,
  assertPrimaryName,
} from "~/server/program/profile-policy";
import { lockCatalogue } from "~/server/qualifications";
import { lockStudentRequestReview } from "~/server/request-invalidity";
import {
  invalidateSessionPlansForPairings,
  lockSessionPlanning,
} from "~/server/session-planning";
import { assertHeadDiscretionarySignupChange } from "~/server/student-signup-management";
import { synchronizeStudentSignupAnswers } from "~/server/student-signup-revisions";
import { assertStudentRequestAssignable } from "~/server/student-request-state";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { assertPairingGroupsRemainEligible } from "~/server/tutor-scheduling";
import { orNullOnNotFound } from "./shared";

export const createTuteeInput = z
  .object({
    ...optionalPersonNameFields,
    englishName: boundedTrimmed(200),
    email: z.string().max(254).email().nullable().optional(),
    phone: boundedTrimmed(40).nullable().optional(),
    gradeLevel: boundedTrimmed(40).nullable().optional(),
    academicallyGraduated: z.boolean().optional(),
    notes: boundedTrimmed(2000).nullable().optional(),
    status: z.enum(TUTEE_STATUS).default("ACTIVE"),
    firstChoiceId: cuid.nullable().optional(),
    secondChoiceId: cuid.nullable().optional(),
    reason: optionalReason,
  })
  .superRefine((value, ctx) => {
    if (value.academicallyGraduated && value.gradeLevel != null) {
      ctx.addIssue({
        code: "custom",
        path: ["gradeLevel"],
        message: "Graduated cannot have a current grade.",
      });
    }
  });

export type CreateTuteeInput = z.infer<typeof createTuteeInput>;

export function createTutee(
  db: DomainDb,
  session: AdminSession,
  input: CreateTuteeInput,
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    if (input.academicallyGraduated && input.gradeLevel != null)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Graduated cannot have a current grade.",
      });
    if (
      input.firstName !== undefined ||
      input.lastName !== undefined ||
      input.preferredName !== undefined
    ) {
      const names = await configuredNewNames(tx, input, "STUDENT", true);
      input = {
        ...input,
        ...names,
        preferredName: names.preferredName ?? undefined,
        alternativeNames: names.alternativeNames ?? undefined,
        englishName: fullPersonName(names),
      };
    } else
      input = {
        ...input,
        englishName: await configuredLegacyIntakeName(
          tx,
          input.englishName,
          "STUDENT",
        ),
      };
    await assertPrimaryName(tx, input.englishName);
    await assertOfferedGrade(tx, normalizeGrade(input.gradeLevel).gradeLevel);
    if (
      input.firstChoiceId &&
      input.firstChoiceId === input.secondChoiceId
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Choose two different subjects.",
      });
    }
    const choiceIds = [
      ...new Set(
        [input.firstChoiceId, input.secondChoiceId].filter(
          (choiceId): choiceId is string => Boolean(choiceId),
        ),
      ),
    ];
    if (choiceIds.length > 0) {
      const foundSubjects = await tx.subject.count({
        where: { id: { in: choiceIds } },
      });
      if (foundSubjects !== choiceIds.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Selected subject not found.",
        });
      }
    }
    const created = await tx.tutee.create({
      data: {
        personId: (await tx.person.create({ data: {} })).id,
        // Persist entry provenance at creation; subsequent edits/links retain it.
        signupSource: "STAFF",
        firstName: input.firstName,
        lastName: input.lastName,
        preferredName: input.preferredName,
        alternativeNames: input.alternativeNames,
        englishName: input.englishName,
        email: blankToNull(input.email)?.toLowerCase() ?? null,
        phone: blankToNull(input.phone),
        gradeLevel: blankToNull(input.gradeLevel),
        academicallyGraduated: input.academicallyGraduated ?? false,
        notes: blankToNull(input.notes),
        status: input.status,
        firstChoiceId: input.firstChoiceId ?? null,
        secondChoiceId: input.secondChoiceId ?? null,
      },
    });
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        role: session.role,
        operation: "admin.createTutee",
        action: `Added tutee ${created.englishName}`,
        entity: "Tutee",
        entityId: created.id,
        after: created,
        reason: input.reason,
      },
      tx,
    );
    return created;
  });
}

export const updateTuteeInput = z.object({
  id: cuid,
  expectedUpdatedAt,
  preferredContact: z.string().trim().max(200).nullable().optional(),
  slotIds: z.array(cuid).max(200).optional(),
  ...optionalPersonNameFields,
  englishName: boundedTrimmed(200),
  alternativeNames: z.string().trim().max(200).nullable().optional(),
  email: z.string().max(254).email().nullable().optional(),
  phone: boundedTrimmed(40).nullable().optional(),
  gradeLevel: boundedTrimmed(40).nullable().optional(),
  academicallyGraduated: z.boolean().optional(),
  notes: boundedTrimmed(2000).nullable().optional(),
  status: z.enum(TUTEE_STATUS),
  firstChoiceId: cuid.nullable().optional(),
  secondChoiceId: cuid.nullable().optional(),
});

export type UpdateTuteeInput = z.infer<typeof updateTuteeInput>;

export async function updateTutee(
  db: DomainDb,
  session: AdminSession,
  input: UpdateTuteeInput,
) {
  return inTransaction(db, async (tx) => {
    const { withParticipantLifecycleCheckpoint } =
      await import("~/server/recovery/checkpoint");
    return withParticipantLifecycleCheckpoint(
      tx,
      {
        adapter: "PARTICIPANT_TUTEE",
        sourceId: input.id,
        status: input.status,
      },
      session.user,
      async () => {
        if (input.academicallyGraduated && input.gradeLevel != null)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Graduated cannot have a current grade.",
          });
        // Serialize profile restoration with departure, including historically owned profiles.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const linkedStudent = await tx.user.findUnique({
          where: { studentId: input.id },
          select: { id: true, email: true },
        });
        await lockManagementAccounts(
          tx,
          session.user.id,
          linkedStudent ? [linkedStudent.id] : [],
        );
        await activeManagementActor(tx, session.user.id, false, {
          prelocked: true,
        });
        await lockCatalogue(tx);
        // Take the scheduling fence before request/tutee row locks, as
        // assignment writers hold it while replacing a group's active roster.
        await lockSessionPlanning(tx);
        const signup = await tx.studentSurvey.findUnique({
          where: { tuteeId: input.id },
        });
        if (signup) await lockStudentRequestReview(tx, signup);
        await assertHeadDiscretionarySignupChange(
          tx,
          session.user.id,
          "admin.updateTutee",
          input,
        );
        if (input.status !== "INACTIVE") {
          await requireParticipantSourceParticipation(tx, "TUTEE", input.id);
          if (
            (await executionParticipantId(tx, "TUTEE", input.id)) !== input.id
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This tutee profile was consolidated into another active profile. Review the current roster before assigning or reactivating it.",
            });
          }
        }
        await lockEntity(tx, `tutee:${input.id}`);
        const before = await orNullOnNotFound(
          tx.tutee.findUniqueOrThrow({
            where: { id: input.id },
            include: { availabilities: true },
          }),
        );
        if (!before) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutee not found.",
          });
        }
        if (
          input.firstName !== undefined ||
          input.lastName !== undefined ||
          input.preferredName !== undefined
        ) {
          const names = await configuredProfileNames(
            tx,
            { ...before, ...input },
            before,
            linkedStudent
              ? (
                  await tx.user.findUniqueOrThrow({
                    where: { id: linkedStudent.id },
                    select: { role: true },
                  })
                ).role
              : "STUDENT",
            true,
          );
          const latinNameChanged = (
            ["firstName", "lastName", "preferredName"] as const
          ).some(
            (key) => (names[key]?.trim() ?? "") !== (before[key]?.trim() ?? ""),
          );
          input = {
            ...input,
            firstName: latinNameChanged ? names.firstName : undefined,
            lastName: latinNameChanged ? names.lastName : undefined,
            preferredName: latinNameChanged
              ? (names.preferredName ?? undefined)
              : undefined,
            alternativeNames:
              input.alternativeNames === undefined
                ? undefined
                : (names.alternativeNames ?? null),
            englishName: latinNameChanged
              ? fullPersonName(names)
              : before.englishName,
          };
        }
        if (input.status !== "INACTIVE" && input.status !== before.status)
          await assertStudentRequestAssignable(tx, input.id);
        const historicalGradeChange =
          (input.gradeLevel !== undefined &&
            input.gradeLevel !== before.gradeLevel) ||
          (input.academicallyGraduated !== undefined &&
            input.academicallyGraduated !== before.academicallyGraduated);
        if (historicalGradeChange) {
          const activeTerm = await tx.term.findFirst({
            where: { active: true },
            select: { id: true },
          });
          if (
            isHistoricalTutee(before, activeTerm?.id ?? null) ||
            (await tx.historicalAcademicRecord.count({
              where: { id: legacyAcademicRecordId("TUTEE", before.id) },
            }))
          )
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "HISTORICAL_EDITOR_REQUIRED",
            });
        }
        if (
          (input.academicallyGraduated ?? before.academicallyGraduated) &&
          (input.gradeLevel === undefined
            ? before.gradeLevel
            : input.gradeLevel) != null
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Graduated cannot have a current grade.",
          });
        if (input.englishName !== before.englishName)
          await assertPrimaryName(
            tx,
            input.englishName,
            before.firstName
              ? before.englishName
              : (before.legacyName ?? before.englishName),
          );

        if (!linkedStudent && input.gradeLevel !== before.gradeLevel)
          await assertOfferedGrade(
            tx,
            normalizeGrade(input.gradeLevel).gradeLevel,
          );
        if (before.updatedAt.getTime() !== input.expectedUpdatedAt.getTime())
          staleConflict();
        if (
          linkedStudent &&
          input.email !== undefined &&
          (input.email?.trim().toLowerCase() ?? null) !== linkedStudent.email
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Tutee login emails must be changed through verified account settings.",
          });
        if (
          linkedStudent &&
          input.gradeLevel !== undefined &&
          input.gradeLevel !== before.gradeLevel
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
          });
        if (
          linkedStudent &&
          input.academicallyGraduated !== undefined &&
          input.academicallyGraduated !== before.academicallyGraduated
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
          });
        const { id, expectedUpdatedAt: _version, slotIds, ...fields } = input;
        void _version;
        const effectiveFirstChoiceId =
          fields.firstChoiceId === undefined
            ? before.firstChoiceId
            : fields.firstChoiceId;
        const effectiveSecondChoiceId =
          fields.secondChoiceId === undefined
            ? before.secondChoiceId
            : fields.secondChoiceId;
        if (
          effectiveFirstChoiceId &&
          effectiveFirstChoiceId === effectiveSecondChoiceId
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Choose two different subjects.",
          });
        const providedChoiceIds = [
          ...new Set(
            [fields.firstChoiceId, fields.secondChoiceId].filter(
              (choiceId): choiceId is string => Boolean(choiceId),
            ),
          ),
        ];
        if (providedChoiceIds.length > 0) {
          const foundSubjects = await tx.subject.count({
            where: { id: { in: providedChoiceIds } },
          });
          if (foundSubjects !== providedChoiceIds.length) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Selected subject not found.",
            });
          }
        }
        if (
          slotIds &&
          (await tx.timeSlot.count({
            where: { id: { in: [...new Set(slotIds)] }, active: true },
          })) !== new Set(slotIds).size
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Choose active time slots.",
          });
        if (input.status !== "INACTIVE" && before.status !== input.status)
          await preserveHistoricalAcademics(tx, "TUTEE", id);
        if (fields.status === "INACTIVE" && before.status !== "INACTIVE")
          await assertPairingGroupsRemainEligible(tx, {
            tuteeIds: [id],
            removeTuteeIds: [id],
          });
        if (fields.status !== "INACTIVE" && before.status === "INACTIVE")
          await assertPairingGroupsRemainEligible(tx, {
            activateTuteeIds: [id],
          });
        const updated = await tx.tutee.update({
          where: { id },
          data: {
            ...fields,
            ...(fields.email === undefined
              ? {}
              : {
                  email: blankToNull(fields.email)?.toLowerCase() ?? null,
                }),
            ...(slotIds
              ? {
                  availabilities: {
                    deleteMany: {},
                    create: [...new Set(slotIds)].map((slotId) => ({
                      slotId,
                    })),
                  },
                }
              : {}),
          },
        });
        if (signup) {
          const currentSignup = await tx.studentSurvey.findUniqueOrThrow({
            where: { id: signup.id },
          });
          await synchronizeStudentSignupAnswers(
            tx,
            currentSignup,
            session.user.id,
            {
              ...(fields.phone !== undefined
                ? { phone: fields.phone ?? undefined }
                : {}),
              ...(fields.preferredContact !== undefined
                ? { preferredContact: fields.preferredContact ?? "" }
                : {}),
              ...(fields.firstChoiceId !== undefined
                ? { firstChoiceId: fields.firstChoiceId }
                : {}),
              ...(fields.secondChoiceId !== undefined
                ? { secondChoiceId: fields.secondChoiceId ?? undefined }
                : {}),
              ...(slotIds ? { slotIds: [...new Set(slotIds)] } : {}),
            },
          );
        }
        if (linkedStudent)
          await updateAccountProfile(
            tx,
            linkedStudent.id,
            {
              firstName: fields.firstName,
              lastName: fields.lastName,
              preferredName: fields.preferredName,
              name: fields.englishName,
              alternativeNames: fields.alternativeNames,
              expectedStudentId: input.id,
            },
            { management: true },
          );
        if (fields.status === "INACTIVE") {
          const superseded = await supersededPairingIds(tx);
          const affected = await tx.pairingTutee.findMany({
            where: {
              tuteeId: id,
              pairing: {
                ...(superseded.length ? { id: { notIn: superseded } } : {}),
                term: { active: true },
              },
            },
            select: { pairingId: true },
          });
          const affectedPairingIds = affected.map((row) => row.pairingId);
          if (affectedPairingIds.length > 0) {
            await tx.pairingTutee.deleteMany({
              where: { tuteeId: id, pairingId: { in: affectedPairingIds } },
            });
            await releaseDisbandedPairingReservations(tx, affectedPairingIds);
            await invalidateSessionPlansForPairings(
              tx,
              affectedPairingIds,
              new Date(),
              { prelockedUsers: true },
            );
          }
        }
        // Re-read after updateAccountProfile so returned updatedAt and audit reflect
        // the committed row rather than the pre-sync timestamp.
        const freshUpdated = linkedStudent
          ? await tx.tutee.findUniqueOrThrow({ where: { id } })
          : updated;
        await recordAudit(
          {
            userId: session.user.id,
            userName: session.user.name,
            role: session.role,
            operation: "admin.updateTutee",
            action: "Updated tutee profile",
            entity: "Tutee",
            entityId: id,
            before,
            after: freshUpdated,
          },
          tx,
        );
        return freshUpdated;
      },
    );
  });
}

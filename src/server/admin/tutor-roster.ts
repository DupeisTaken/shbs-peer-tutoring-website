import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type {
  AcademicStatus,
  Role,
  TutorStatus,
} from "../../../generated/prisma";
import { academicSummary } from "~/lib/academics";
import {
  isHistoricalTutor,
  legacyAcademicRecordId,
} from "~/lib/historical-academics";
import { notificationInAppEvent } from "~/lib/notification-details";
import { fullPersonName, optionalPersonNameFields } from "~/lib/person-name";
import { legacyAcademic } from "~/server/academics";
import { updateAccountProfile } from "~/server/account-profile";
import { lockAccountProfilesWithActors } from "~/server/account-profile-lock";
import { accountUsernameSchema } from "~/server/account-username";
import {
  activeManagementActor,
  blankToNull,
  cuid,
  optionalReason,
  requeueTutorActiveTermTutees,
  TUTOR_STATUS,
} from "~/server/admin/management-helpers";
import { recordAudit } from "~/server/audit/log";
import { issueTutorSetupLink } from "~/server/auth/password-reset";
import {
  defaultUsername,
  ensureUniqueUsername,
  ensureUserUsername,
  lockUsernameNamespace,
} from "~/server/auth/username";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { isLivePrismaClient } from "~/server/db-scope";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { notifyAdmins } from "~/server/notifications/create";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import {
  findDatabaseErrorCode,
  isUniqueConstraintError,
} from "~/server/pg-errors";
import { getActivePeriodOrNull } from "~/server/period";
import {
  configuredNewNames,
  configuredProfileNames,
} from "~/server/program/name-fields";
import {
  assertOfferedGrade,
  assertPrimaryName,
} from "~/server/program/profile-policy";
import { lockCatalogue } from "~/server/qualifications";
import {
  changeSchoolDeparture,
  requireSchoolParticipation,
} from "~/server/school-departure";
import { lockSessionPlanning } from "~/server/session-planning";
import { assertCanMutateTargetUser } from "~/server/target-protection";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

async function orNullOnNotFound<T>(query: Promise<T>): Promise<T | null> {
  try {
    return await query;
  } catch (error) {
    if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
      return null;
    }
    throw error;
  }
}

export type AdminSession = {
  role: string;
  user: {
    id: string;
    name?: string | null;
  };
};

type RawTutorListRow = {
  id: string;
  historyIdentityRevision: number;
  personId: string | null;
  firstName: string | null;
  lastName: string | null;
  englishName: string;
  preferredName: string | null;
  legacyName: string | null;
  nameFieldsConfirmed: boolean;
  alternativeNames: string | null;
  username: string | null;
  email: string | null;
  status: TutorStatus;
  preferredAssignedBlocks: number | null;
  workloadPreferenceVersion: number;
  gradeLevel: number | null;
  academicallyGraduated: boolean;
  gradeSchoolYear: string | null;
  gradeConfirmedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  userId: string | null;
  userRole: Role | null;
  tutorAccessRevoked: boolean | null;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  userName: string | null;
  userAlternativeNames: string | null;
  userProfileVersion: number | null;
  userUsername: string | null;
  userEmail: string | null;
  userEmailVerifiedAt: Date | null;
  userMustChangePassword: boolean | null;
  userCreatedAt: Date | null;
  sdUserId: string | null;
  sdReason: string | null;
  apUserId: string | null;
  apStatus: AcademicStatus | null;
  apGradeLevel: number | null;
  apRawGrade: string | null;
  apSchoolYear: string | null;
  apConfirmedAt: Date | null;
  apReconfirmRequired: boolean | null;
  hasPreservedAcademic: boolean;
};

export async function listTutors(db: DomainDb) {
  if (isLivePrismaClient(db)) {
    const [term, rows] = await Promise.all([
      db.term.findFirst({
        where: { active: true },
        select: { schoolYear: true },
      }),
      db.$queryRaw<RawTutorListRow[]>`
        SELECT
          tu.id,
          tu."historyIdentityRevision",
          tu."personId",
          tu."firstName",
          tu."lastName",
          tu."englishName",
          tu."preferredName",
          tu."legacyName",
          tu."nameFieldsConfirmed",
          tu."alternativeNames",
          tu.username,
          tu.email,
          tu.status::text AS status,
          tu."preferredAssignedBlocks",
          tu."workloadPreferenceVersion",
          tu."gradeLevel",
          tu."academicallyGraduated",
          tu."gradeSchoolYear",
          tu."gradeConfirmedAt",
          tu."createdAt",
          tu."updatedAt",
          u.id AS "userId",
          u.role::text AS "userRole",
          u."tutorAccessRevoked",
          u."suspendedAt",
          u."mergedIntoId",
          u."recoveryVoidedAt",
          u.name AS "userName",
          u."alternativeNames" AS "userAlternativeNames",
          u."profileVersion" AS "userProfileVersion",
          u.username AS "userUsername",
          u.email AS "userEmail",
          u."emailVerifiedAt" AS "userEmailVerifiedAt",
          u."mustChangePassword" AS "userMustChangePassword",
          u."createdAt" AS "userCreatedAt",
          sd."userId" AS "sdUserId",
          sd.reason AS "sdReason",
          ap."userId" AS "apUserId",
          ap.status::text AS "apStatus",
          ap."gradeLevel" AS "apGradeLevel",
          ap."rawGrade" AS "apRawGrade",
          ap."schoolYear" AS "apSchoolYear",
          ap."confirmedAt" AS "apConfirmedAt",
          ap."reconfirmRequired" AS "apReconfirmRequired",
          COALESCE(har."tutorId" = tu.id, FALSE) AS "hasPreservedAcademic"
        FROM "Tutor" tu
        LEFT JOIN "User" u ON u."tutorId" = tu.id
        LEFT JOIN "SchoolDeparture" sd ON sd."userId" = u.id
        LEFT JOIN "AcademicProfile" ap ON ap."userId" = u.id
        LEFT JOIN "HistoricalAcademicRecord" har ON har.id = 'legacy-tutor:' || tu.id
        ORDER BY tu."englishName" ASC
      `,
    ]);

    return rows.map((r) => {
      const academicProfile =
        r.apUserId !== null
          ? {
              userId: r.apUserId,
              status: r.apStatus!,
              gradeLevel: r.apGradeLevel,
              rawGrade: r.apRawGrade,
              schoolYear: r.apSchoolYear,
              confirmedAt: r.apConfirmedAt,
              reconfirmRequired: r.apReconfirmRequired ?? true,
            }
          : null;
      const user =
        r.userId !== null
          ? {
              id: r.userId,
              role: r.userRole!,
              tutorAccessRevoked: r.tutorAccessRevoked ?? false,
              suspendedAt: r.suspendedAt,
              mergedIntoId: r.mergedIntoId,
              recoveryVoidedAt: r.recoveryVoidedAt,
              schoolDeparture:
                r.sdUserId !== null ? { reason: r.sdReason } : null,
              name: r.userName,
              alternativeNames: r.userAlternativeNames,
              profileVersion: r.userProfileVersion ?? 0,
              academicProfile,
              username: r.userUsername,
              email: r.userEmail!,
              emailVerifiedAt: r.userEmailVerifiedAt,
              mustChangePassword: r.userMustChangePassword ?? false,
              createdAt: r.userCreatedAt!,
            }
          : null;
      return {
        id: r.id,
        historyIdentityRevision: r.historyIdentityRevision,
        personId: r.personId,
        firstName: r.firstName,
        lastName: r.lastName,
        englishName: r.englishName,
        preferredName: r.preferredName,
        legacyName: r.legacyName,
        nameFieldsConfirmed: r.nameFieldsConfirmed,
        alternativeNames: r.alternativeNames,
        username: r.username,
        email: r.email,
        status: r.status,
        preferredAssignedBlocks: r.preferredAssignedBlocks,
        workloadPreferenceVersion: r.workloadPreferenceVersion,
        gradeLevel: r.gradeLevel,
        academicallyGraduated: r.academicallyGraduated,
        gradeSchoolYear: r.gradeSchoolYear,
        gradeConfirmedAt: r.gradeConfirmedAt,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        user,
        historicalGrade:
          isHistoricalTutor({ status: r.status }) || r.hasPreservedAcademic,
        academic: academicSummary(
          academicProfile ??
            (!r.academicallyGraduated && r.gradeSchoolYear && r.gradeConfirmedAt
              ? {
                  status: "REPORTED",
                  gradeLevel: r.gradeLevel,
                  rawGrade: null,
                  schoolYear: r.gradeSchoolYear,
                  confirmedAt: r.gradeConfirmedAt,
                  reconfirmRequired: false,
                }
              : legacyAcademic(r.gradeLevel, r.academicallyGraduated)),
          term?.schoolYear,
        ),
      };
    });
  }

  const [term, tutors] = await Promise.all([
    db.term.findFirst({
      where: { active: true },
      select: { schoolYear: true },
    }),
    db.tutor.findMany({
      orderBy: { englishName: "asc" },
      // Login/account status so the roster can show who still needs to set up their account.
      include: {
        user: {
          select: {
            id: true,
            role: true,
            tutorAccessRevoked: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            schoolDeparture: { select: { reason: true } },
            name: true,
            alternativeNames: true,
            profileVersion: true,
            academicProfile: true,
            username: true,
            email: true,
            emailVerifiedAt: true,
            mustChangePassword: true,
            createdAt: true,
          },
        },
      },
    }),
  ]);
  const preservedAcademics = await db.historicalAcademicRecord.findMany({
    where: {
      id: {
        in: tutors.map((tutor) => legacyAcademicRecordId("TUTOR", tutor.id)),
      },
    },
    select: { tutorId: true },
  });
  const preservedTutorIds = new Set(
    preservedAcademics.map((record) => record.tutorId),
  );
  return tutors.map((tutor) => ({
    ...tutor,
    historicalGrade:
      isHistoricalTutor(tutor) || preservedTutorIds.has(tutor.id),
    academic: academicSummary(
      tutor.user?.academicProfile ??
        (!tutor.academicallyGraduated &&
        tutor.gradeSchoolYear &&
        tutor.gradeConfirmedAt
          ? {
              status: "REPORTED",
              gradeLevel: tutor.gradeLevel,
              rawGrade: null,
              schoolYear: tutor.gradeSchoolYear,
              confirmedAt: tutor.gradeConfirmedAt,
              reconfirmRequired: false,
            }
          : legacyAcademic(tutor.gradeLevel, tutor.academicallyGraduated)),
      term?.schoolYear,
    ),
  }));
}

export const createTutorInput = z
  .object({
    ...optionalPersonNameFields,
    firstName: optionalPersonNameFields.firstName.unwrap(),
    lastName: optionalPersonNameFields.lastName.unwrap(),
    // Optional name in another language; Unicode is preserved.
    alternativeNames: z.string().trim().max(200).optional(),
    email: z.string().email().optional(),
    gradeLevel: z.number().int().min(1).max(12).nullable().optional(),
    academicallyGraduated: z.boolean().optional(),
    status: z.enum(TUTOR_STATUS).default("ACTIVE"),
    reason: optionalReason,
  })
  .superRefine((v, ctx) => {
    if (v.academicallyGraduated && v.gradeLevel != null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gradeLevel"],
        message: "Graduated cannot have a current grade.",
      });
    }
  });

export type CreateTutorInput = z.infer<typeof createTutorInput>;

export async function createTutor(
  db: DomainDb,
  session: AdminSession,
  input: CreateTutorInput,
) {
  if (input.academicallyGraduated && input.gradeLevel != null)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Graduated cannot have a current grade.",
    });
  const tutor = await inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    const configured = await configuredNewNames(tx, input, "TUTOR", true);
    input = {
      ...input,
      ...configured,
      preferredName: configured.preferredName ?? undefined,
      alternativeNames: configured.alternativeNames ?? undefined,
    };
    await assertPrimaryName(tx, `${input.firstName} ${input.lastName}`);

    await assertOfferedGrade(tx, input.gradeLevel);
    const normalizedEmail = input.email?.trim()
      ? input.email.trim().toLowerCase()
      : null;
    if (normalizedEmail) {
      const existingTutor = await tx.tutor.findFirst({
        where: { email: { equals: normalizedEmail, mode: "insensitive" } },
        select: { id: true },
      });
      if (existingTutor) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "A tutor with that email already exists.",
        });
      }
    }
    const username = await ensureUniqueUsername(
      defaultUsername(input.firstName, input.lastName),
      {},
      tx,
    );
    const created = await (async () => {
      try {
        return await tx.tutor.create({
          data: {
            // Standalone roster identity has no login or ownership grant.
            personId: (await tx.person.create({ data: {} })).id,
            preferredName: input.preferredName,
            nameFieldsConfirmed: true,
            firstName: input.firstName,
            lastName: input.lastName,
            englishName: `${input.firstName} ${input.lastName}`,
            alternativeNames: input.alternativeNames?.trim()
              ? input.alternativeNames.trim()
              : null,
            username,
            status: input.status,
            gradeLevel: input.gradeLevel ?? null,
            academicallyGraduated: input.academicallyGraduated ?? false,
            email: normalizedEmail,
          },
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "A tutor with that email already exists.",
            cause: error,
          });
        }
        throw error;
      }
    })();
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        role: session.role,
        operation: "admin.createTutor",
        action: `Added tutor ${created.englishName}`,
        entity: "Tutor",
        entityId: created.id,
        after: created,
        reason: input.reason,
      },
      tx,
    );
    // Manually-added tutors have no login yet — remind the team to send a setup link.
    await notifyAdmins(
      {
        ...notificationInAppEvent("tutor_setup_needed", undefined, {
          en: `Tutor ${created.englishName} was added and needs an account setup link.`,
          zh: `已添加辅导伙伴 ${created.englishName}，请发送账号设置链接。`,
        }),
        title: "New tutor needs an account",
        body: `${created.englishName} was added — send them a setup link.`,
        link: "/admin/users",
      },
      { exclude: session.user.id },
      tx,
    );
    return created;
  });
  return tutor;
}

export const updateTutorInput = z.object({
  id: cuid,
  expectedUpdatedAt: expectedUpdatedAt.optional(),
  ...optionalPersonNameFields,
  alternativeNames: z.string().trim().max(200).nullable().optional(),
  // Admin/Head can correct an unlinked handle; linked logins use the account editor.
  username: z.string().trim().optional(),
  email: z.string().email().nullable().optional(),
  gradeLevel: z.number().int().min(1).max(12).nullable().optional(),
  academicallyGraduated: z.boolean().optional(),
  status: z.enum(TUTOR_STATUS),
  reason: optionalReason,
});

export type UpdateTutorInput = z.infer<typeof updateTutorInput>;

export async function updateTutor(
  db: DomainDb,
  session: AdminSession,
  input: UpdateTutorInput,
) {
  if (input.academicallyGraduated && input.gradeLevel != null)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Graduated cannot have a current grade.",
    });
  // Verify live actor authority before any target preflight read so revoked/demoted
  // callers never observe a target existence oracle.
  const preActor = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !preActor ||
    preActor.suspendedAt ||
    preActor.mergedIntoId ||
    preActor.recoveryVoidedAt ||
    !["ADMIN", "HEAD"].includes(preActor.role)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Administrator access required.",
    });
  }
  // Compatibility preflight for legacy roster drafts: reject intentional
  // grade changes on linked accounts before checkpoint capture while letting
  // concurrent canonical academic confirmations preserve their mirror under lock.
  const preAccount = await db.user.findUnique({
    where: { tutorId: input.id },
    select: { id: true },
  });
  const roster = await orNullOnNotFound(
    db.tutor.findUniqueOrThrow({
      where: { id: input.id },
      select: { gradeLevel: true, academicallyGraduated: true },
    }),
  );
  if (!roster) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Tutor not found.",
    });
  }
  if (
    preAccount &&
    input.gradeLevel !== undefined &&
    input.gradeLevel !== roster.gradeLevel
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
    });
  if (
    preAccount &&
    input.academicallyGraduated !== undefined &&
    input.academicallyGraduated !== roster.academicallyGraduated
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
    });
  const updated = await inTransaction(db, async (tx) => {
    const { withParticipantLifecycleCheckpoint } =
      await import("~/server/recovery/checkpoint");
    return withParticipantLifecycleCheckpoint(
      tx,
      {
        adapter: "PARTICIPANT_TUTOR",
        sourceId: input.id,
        status: input.status,
      },
      session.user,
      async () => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const account = await tx.user.findUnique({
          where: { tutorId: input.id },
          select: { id: true, email: true, role: true },
        });
        if ((account?.id ?? null) !== (preAccount?.id ?? null)) staleConflict();
        await lockAccountProfilesWithActors(
          tx,
          account ? [account.id] : [],
          [session.user.id],
        );
        const actor = await activeManagementActor(tx, session.user.id, false, {
          prelocked: true,
        });
        if (account) {
          assertCanMutateTargetUser({
            actorRole: actor.role,
            targetRole: account.role,
            action: "edit the tutor profile of",
          });
        }
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        await lockEntity(tx, `tutor:${input.id}`);
        const before = await orNullOnNotFound(
          tx.tutor.findUniqueOrThrow({
            where: { id: input.id },
          }),
        );
        if (!before) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutor not found.",
          });
        }
        if (
          account &&
          input.email !== undefined &&
          input.email?.trim().toLowerCase() !== account.email
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Change a linked account email through verified account settings.",
          });
        }
        if (
          account &&
          input.username !== undefined &&
          input.username.trim().toLowerCase() !== (before.username ?? "")
        )
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Edit login usernames through Users & Roles as Admin or Head.",
          });
        // Setup and profile edits share the namespace lock. Recheck linkage before
        // writing so a concurrently created login cannot bypass verified email changes.
        const linkedNow = await tx.user.findUnique({
          where: { tutorId: input.id },
          select: { id: true },
        });
        if ((linkedNow?.id ?? null) !== (account?.id ?? null)) staleConflict();
        let username = before.username;
        if (
          input.username !== undefined &&
          input.username.trim().toLowerCase() !== (before.username ?? "")
        ) {
          if (account || !["HEAD", "ADMIN"].includes(session.role))
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "Only Admin or Head may edit an unlinked tutor username.",
            });
          const parsed = accountUsernameSchema.safeParse(input.username);
          if (!parsed.success)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Use 1–64 letters or numbers for the username.",
            });
          username = parsed.data;
          const [userClash, tutorClash] = await Promise.all([
            tx.user.findFirst({
              where: {
                username: { equals: username, mode: "insensitive" },
              },
            }),
            tx.tutor.findFirst({
              where: {
                username: { equals: username, mode: "insensitive" },
                id: { not: input.id },
              },
            }),
          ]);
          if (userClash || tutorClash)
            throw new TRPCError({
              code: "CONFLICT",
              message: "That username is already taken.",
            });
        }
        const email = input.email?.trim().toLowerCase();
        if (!account && email && email !== before.email?.toLowerCase()) {
          const [userClash, tutorClash, secondaryClash] = await Promise.all([
            tx.user.findFirst({
              where: { email: { equals: email, mode: "insensitive" } },
            }),
            tx.tutor.findFirst({
              where: {
                email: { equals: email, mode: "insensitive" },
                id: { not: input.id },
              },
            }),
            tx.accountEmail.findFirst({
              where: {
                email: { equals: email, mode: "insensitive" },
                verifiedAt: { not: null },
              },
            }),
          ]);
          if (userClash || tutorClash || secondaryClash)
            throw new TRPCError({
              code: "CONFLICT",
              message: "That email is already in use.",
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
        // Omitted Latin fields preserve the locked legacy identity. Any explicit
        // edit is validated as a complete name, including partial API updates.
        const explicitNames =
          input.firstName !== undefined ||
          input.lastName !== undefined ||
          input.preferredName !== undefined
            ? await configuredProfileNames(
                tx,
                {
                  ...before,
                  ...input,
                  firstName: input.firstName ?? before.firstName ?? "",
                  lastName: input.lastName ?? before.lastName ?? "",
                },
                before,
                account
                  ? (
                      await tx.user.findUniqueOrThrow({
                        where: { id: account.id },
                        select: { role: true },
                      })
                    ).role
                  : "TUTOR",
                true,
              )
            : null;
        // Native editors may post unchanged blank fields for an unsplit legacy
        // record. Validation still applies, but those blanks must not convert
        // original SQL nulls into a newly confirmed empty structured identity.
        const latinNameChanged =
          !!explicitNames &&
          (["firstName", "lastName", "preferredName"] as const).some(
            (key) =>
              (explicitNames[key]?.trim() ?? "") !==
              (before[key]?.trim() ?? ""),
          );

        const changedAcademicChoice =
          !account &&
          ((input.gradeLevel !== undefined &&
            input.gradeLevel !== before.gradeLevel) ||
            (input.academicallyGraduated !== undefined &&
              input.academicallyGraduated !== before.academicallyGraduated));
        const recordId = legacyAcademicRecordId("TUTOR", before.id);
        const historicalGrade =
          isHistoricalTutor(before) ||
          !!(await tx.historicalAcademicRecord.count({
            where: { id: recordId },
          }));
        if (changedAcademicChoice && historicalGrade)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "HISTORICAL_EDITOR_REQUIRED",
          });
        if (!account && input.gradeLevel !== before.gradeLevel)
          await assertOfferedGrade(tx, input.gradeLevel);
        // Preserve a virtual original before a status-only reactivation can make it
        // look provisional again. This creates no correction or confirmation date.
        if (
          isHistoricalTutor(before) &&
          !isHistoricalTutor({ status: input.status })
        )
          await preserveHistoricalAcademics(tx, "TUTOR", before.id);
        // The middleware's routing decision is not authority for a later state transition.
        if (
          before.status !== input.status &&
          !["HEAD", "ADMIN"].includes(session.role)
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Tutor membership changed. Ask Admin or Head to review this status change.",
          });
        if (
          input.expectedUpdatedAt &&
          before.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        )
          staleConflict();
        if (
          before.status !== input.status &&
          ["ACTIVE", "PENDING"].includes(input.status)
        )
          await requireParticipantSourceParticipation(tx, "TUTOR", input.id);
        if (account && before.status !== input.status) {
          if (["ACTIVE", "PENDING"].includes(input.status))
            await requireSchoolParticipation(tx, account.id);
          if (input.status === "GRADUATED" || input.status === "TRANSFERRED") {
            const departure = await tx.schoolDeparture.findUnique({
              where: { userId: account.id },
            });
            await changeSchoolDeparture(
              tx,
              {
                userId: account.id,
                action: input.status,
                expectedRevision: departure?.revision ?? 0,
                explanation:
                  input.reason ??
                  "Management confirmed departure through tutor roster",
              },
              session.user.id,
            );
          }
        }
        const updated = await tx.tutor.update({
          where: { id: input.id },
          data: {
            ...(explicitNames && latinNameChanged
              ? {
                  nameFieldsConfirmed: true,
                  preferredName: explicitNames.preferredName,
                  firstName: explicitNames.firstName,
                  lastName: explicitNames.lastName,
                  englishName: fullPersonName(explicitNames),
                }
              : {}),
            ...(input.alternativeNames === undefined
              ? {}
              : { alternativeNames: blankToNull(input.alternativeNames) }),
            username,
            status: input.status,
            // Linked academic mirrors are written only by the versioned academic workflow.
            ...(account
              ? {}
              : {
                  ...(input.gradeLevel === undefined
                    ? {}
                    : { gradeLevel: input.gradeLevel }),
                  ...(input.academicallyGraduated === undefined
                    ? {}
                    : {
                        academicallyGraduated: input.academicallyGraduated,
                      }),
                  ...(changedAcademicChoice
                    ? { gradeSchoolYear: null, gradeConfirmedAt: null }
                    : {}),
                }),
            ...(input.email === undefined
              ? {}
              : { email: blankToNull(input.email)?.toLowerCase() ?? null }),
          },
        });
        if (account) {
          updated.username = await ensureUserUsername(account.id, tx);
          await updateAccountProfile(
            tx,
            account.id,
            {
              firstName: input.firstName,
              lastName: input.lastName,
              preferredName: input.preferredName,
              name:
                explicitNames && latinNameChanged
                  ? fullPersonName(explicitNames)
                  : undefined,
              alternativeNames: updated.alternativeNames,
              expectedTutorId: input.id,
            },
            { management: true },
          );
        }
        // On an ACTIVE -> inactive transition, re-queue this tutor's tutees so none are stranded on
        // a tutor who can no longer serve them (mirrors opt-out / can-tutor-off). Only on the actual
        // transition, so re-saving an already-inactive tutor doesn't disturb anything.
        if (before.status === "ACTIVE" && input.status !== "ACTIVE") {
          await requeueTutorActiveTermTutees(tx, input.id);
        }
        // Re-read after updateAccountProfile / ensureUserUsername so the returned updatedAt
        // matches the committed row rather than the pre-sync timestamp.
        const finalTutor = account
          ? await tx.tutor.findUniqueOrThrow({ where: { id: input.id } })
          : updated;
        await recordAudit(
          {
            userId: session.user.id,
            userName: session.user.name,
            role: session.role,
            operation: "admin.updateTutor",
            action: `Updated tutor ${finalTutor.englishName}`,
            entity: "Tutor",
            entityId: input.id,
            before,
            after: finalTutor,
            reason: input.reason,
          },
          tx,
        );
        return finalTutor;
      },
    );
  });
  return updated;
}

export const sendTutorSetupInput = z.object({ tutorId: cuid });

export type SendTutorSetupInput = z.infer<typeof sendTutorSetupInput>;

/**
 * Provision + invite a tutor to set up their login: ensures a `User` exists and emails a
 * "set your password" link (which also confirms their email). Only the recipient receives the
 * recovery secret; staff receive delivery status. Needs a tutor/account email.
 */
export async function sendTutorSetup(
  db: DomainDb,
  session: AdminSession,
  input: SendTutorSetupInput,
) {
  const result = await issueTutorSetupLink(
    input.tutorId,
    session.user.id,
    db,
    { recordSetupAudit: true },
  );
  if (!result.ok) {
    throw new TRPCError({
      code: result.error === "no-tutor" ? "NOT_FOUND" : "BAD_REQUEST",
      message:
        result.error === "no-email"
          ? "Add an email for this tutor before sending a setup link."
          : "Tutor not found.",
    });
  }
  // Preserve the helper's mutable receipt until the audit owner settles SMTP.
  return result.delivery;
}

/** All open (PENDING) tutor lifecycle requests, with eligibility and affected-tutee counts. */
export async function listTutorRequests(
  db: DomainDb,
  maskManagementData: boolean,
) {
  const isViewer = maskManagementData;
  const now = new Date();
  const active = await getActivePeriodOrNull(db);
  const requests = await db.tutorStatusRequest.findMany({
    where: { state: "PENDING" },
    orderBy: { createdAt: "asc" }, // earliest-first queue
    select: {
      id: true,
      kind: true,
      reason: true,
      eligibleAt: true,
      createdAt: true,
      tutor: {
        select: { id: true, englishName: true, status: true, email: true },
      },
    },
  });

  // Affected tutees for each opting-out tutor = tutees they serve in the active term.
  const optOutTutorIds = requests
    .filter((r) => r.kind === "OPT_OUT")
    .map((r) => r.tutor.id);
  const tuteeCounts = new Map<string, number>();
  if (optOutTutorIds.length > 0 && active) {
    const pairings = await db.pairing.findMany({
      where: { tutorId: { in: optOutTutorIds }, termId: active.termId },
      select: { tutorId: true, tutees: { select: { tuteeId: true } } },
    });
    for (const p of pairings) {
      const set = tuteeCounts.get(p.tutorId) ?? 0;
      tuteeCounts.set(p.tutorId, set + p.tutees.length);
    }
  }

  return requests.map((r) => ({
    id: r.id,
    kind: r.kind,
    // Withhold the member-entered request reason from VIEWER.
    reason: isViewer ? null : r.reason,
    createdAt: r.createdAt,
    eligibleAt: r.eligibleAt,
    // Opt-out can only be approved once the cooldown has elapsed.
    approvable:
      r.kind === "REENTRY" || (r.eligibleAt != null && r.eligibleAt <= now),
    tutor: r.tutor,
    affectedTutees: tuteeCounts.get(r.tutor.id) ?? 0,
  }));
}

export const requeueTutorTuteesInput = z.object({
  tutorId: cuid,
  reason: optionalReason,
});

export type RequeueTutorTuteesInput = z.infer<typeof requeueTutorTuteesInput>;

/**
 * Re-queue an (opted-out) tutor's tutees back onto the signup queue: set them PENDING and
 * detach them from this tutor's active-term pairings, so a coordinator can reassign them on
 * /admin/requests. Leaves session/attendance history intact.
 */
export function requeueTutorTutees(
  db: DomainDb,
  session: AdminSession,
  input: RequeueTutorTuteesInput,
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: program:period -> username-namespace -> actor FOR SHARE
    // -> planned-room-schedule -> session-planning -> tutor:<id> -> sorted tutee:*.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    await lockSessionPlanning(tx);
    await lockEntity(tx, `tutor:${input.tutorId}`);
    const tutor = await tx.tutor.findUnique({
      where: { id: input.tutorId },
      select: { id: true, status: true, englishName: true },
    });
    if (!tutor) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutor not found.",
      });
    }
    if (tutor.status === "ACTIVE") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Only an inactive or opted-out tutor's tutees can be re-queued.",
      });
    }
    const requeued = await requeueTutorActiveTermTutees(tx, input.tutorId, {
      prelockedTutor: true,
    });
    if (requeued > 0) {
      await recordAudit(
        {
          userId: session.user.id,
          userName: session.user.name,
          role: session.role,
          operation: "admin.requeueTutorTutees",
          action: `Re-queued ${requeued} tutee(s) from ${tutor.englishName}`,
          entity: "Tutor",
          entityId: input.tutorId,
          reason: input.reason,
          effects: { requeued },
        },
        tx,
      );
    }
    return { ok: true, requeued };
  });
}

/**
 * Registration redemption transactions: management, crew, and tutor account
 * creation/linking and atomic code claim/audit recording.
 *
 * Node runtime only (touches the database + Node crypto).
 */
import { TRPCError } from "@trpc/server";
import { normalizeEmailLocale, type EmailLocale } from "~/lib/email-locale";
import { isManagementCode } from "~/lib/registration-kind";
import { fullPersonName } from "~/lib/person-name";
import { needsAcademicConfirmationForParticipation } from "~/lib/academics";
import { graduationYear } from "~/lib/period";
import { db } from "~/server/db";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import {
  configuredNewNames,
  ensureNameFallbackForRole,
} from "~/server/program/name-fields";
import { requireSchoolParticipation } from "~/server/school-departure";
import {
  applyAcademicIntake,
  synchronizeAcademicMirrors,
  accountAcademics,
} from "~/server/academics";
import {
  lockAccountProfile,
  updateAccountProfile,
} from "~/server/account-profile";
import {
  assertPrimaryName,
  assertOfferedGrade,
} from "~/server/program/profile-policy";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { initializePersonSource } from "~/server/person-source-initialization";
import {
  registrationRecoveryAction,
  captureRegistrationBefore,
  recoveryAccountSelect,
  trackRecoveryEntity,
} from "~/server/recovery/capture";
import { hashPasswordAsync } from "./password";
import { hashesEqual } from "./timing-safe";
import {
  defaultUsername,
  ensureUniqueUsername,
  canonicalUsername,
  ensureUserUsername,
  lockUsernameNamespace,
} from "./username";
import {
  MAX_CODE_ATTEMPTS,
  registrationCompletionProof,
  assertCrewRegistrationSource,
  assertTutorRegistrationSource,
  assertEmailMatchedTutorReusable,
  type CodeRow,
} from "./registration-codes";

export interface CompleteRegistrationInput {
  /** Trusted invitation presentation, separate from identity and consent evidence. */
  emailLocale?: EmailLocale;
  completionProof: string;
  firstName: string;
  lastName: string;
  preferredName?: string | null;
  alternativeNames?: string | null;
  gradeLevel?: number | null;
  preferredLatinName?: string;
  gradeSchoolYear?: string | null;
  password?: string;
  /** Recipient-authenticated account, checked again while holding its profile lock. */
  authenticatedUserId?: string;
}

/** Keep invitation evidence useful without copying its plaintext code, email or proof. */
async function recordRedemption(
  tx: TransactionDb,
  row: CodeRow,
  userId: string,
  rankChange?: { before: string; after: string },
) {
  const recipient = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { name: true, username: true, role: true },
  });
  const issuance = await tx.auditLog.findFirst({
    where: {
      entity: "RegistrationCode",
      entityId: row.id,
      operation: "registration.issue",
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  await tx.auditLog.create({
    data: {
      userId,
      userName: recipient.name ?? recipient.username ?? null,
      entity: "RegistrationCode",
      entityId: row.id,
      operation: "registration.complete",
      kind: "ACTION",
      action: `Redeemed ${row.kind} registration invitation`,
      details: {
        actorRole: recipient.role,
        outcome: "APPLIED",
        kind: row.kind,
        issuedById: row.issuedById,
        recipientId: userId,
        before: {
          used: false,
          ...(rankChange ? { role: rankChange.before } : {}),
        },
        after: {
          used: true,
          ...(rankChange ? { role: rankChange.after } : {}),
        },
        originalActionId: issuance?.id ?? null,
        originalEvidence: issuance ? "RECORDED" : "LEGACY_UNAVAILABLE",
      },
    },
  });
}

/** Acquire the management-registration table fence before any User row lock or update
 * so transactions never upgrade User from ROW EXCLUSIVE to SHARE ROW EXCLUSIVE. */
export async function lockManagementRegistrationTables(tx: TransactionDb) {
  await tx.$executeRaw`LOCK TABLE "User", "AccountEmail", "Tutor" IN SHARE ROW EXCLUSIVE MODE`;
}

/**
 * Finish registration: create or link a Tutor and a fully-verified login, then burn the code.
 * Requires the code's email to be verified (emailVerifiedAt + pendingEmail set). The email is the
 * verified pendingEmail (or the bound email). Returns the resolved username.
 */
export async function completeRegistration(
  row: CodeRow,
  input: CompleteRegistrationInput,
  client: DomainDb = db,
  options?: { skipLock?: boolean; skipTableLock?: boolean },
): ReturnType<typeof completeRegistrationLocked> {
  return inTransaction(client, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    return completeRegistrationLocked(row, input, tx, options);
  });
}

async function completeRegistrationLocked(
  row: CodeRow,
  input: CompleteRegistrationInput,
  client: DomainDb = db,
  options?: { skipLock?: boolean; skipTableLock?: boolean },
): Promise<
  | { ok: true; username: string; academicConfirmationRequired?: boolean }
  | { ok: false; error: "email-unverified" | "email-taken" }
> {
  if (
    !row.emailVerifiedAt ||
    !row.pendingEmail ||
    !row.emailCodeHash ||
    !row.emailCodeExpiresAt ||
    row.emailCodeExpiresAt <= new Date() ||
    !hashesEqual(
      input.completionProof,
      registrationCompletionProof(
        "invitation",
        row.id,
        row.emailCodeHash,
        row.emailVerifiedAt,
      ),
    )
  ) {
    return { ok: false, error: "email-unverified" };
  }
  // Primary and verified secondary addresses identify the same canonical account.
  const owner = await client.user.findFirst({
    where: {
      OR: [
        { email: row.pendingEmail },
        {
          emails: {
            some: { email: row.pendingEmail, verifiedAt: { not: null } },
          },
        },
      ],
    },
    omit: { passwordHash: false },
  });
  if (
    owner &&
    (owner.mergedIntoId ||
      owner.suspendedAt ||
      (owner.recoveryVoidedAt &&
        !(row.kind === "TUTOR" && row.applicationId)) ||
      input.authenticatedUserId !== owner.id)
  )
    return { ok: false, error: "email-taken" };
  const acceptedSource =
    !owner && (row.applicationId || row.crewApplicationId || row.tutorId)
      ? row.applicationId
        ? row.tutorId
          ? await client.tutor.findUniqueOrThrow({
              where: { id: row.tutorId },
            })
          : await client.tutorApplication.findUniqueOrThrow({
              where: { id: row.applicationId },
            })
        : row.crewApplicationId
          ? await client.crewApplication.findUniqueOrThrow({
              where: { id: row.crewApplicationId },
            })
          : await client.tutor.findUniqueOrThrow({
              where: { id: row.tutorId! },
            })
      : null;
  // Promotion has already selected the exact bound roster identity: a returning
  // tutor keeps that identity even if its new application was corrected. Redemption
  // must use the same source as prefill; canonical account ownership still wins and
  // Crew applications retain their existing precedence over a generic tutor link.
  // Newly hidden form fields and posted replacements cannot erase accepted values.
  const preservedIdentity = owner ?? acceptedSource;
  const emailLocale = normalizeEmailLocale(
    input.emailLocale ??
      (acceptedSource && "emailLocale" in acceptedSource
        ? acceptedSource.emailLocale
        : undefined),
  );
  if (preservedIdentity)
    input = {
      ...input,
      firstName: preservedIdentity.firstName ?? "",
      lastName: preservedIdentity.lastName ?? "",
      preferredName: preservedIdentity.preferredName,
      alternativeNames: preservedIdentity.alternativeNames,
    };
  if (!owner) {
    // Accepted roster/application identity is grandfathered through redemption. A fresh
    // staff invitation is new intake and obeys its own invited account type's current policy.
    if (!acceptedSource)
      input = {
        ...input,
        ...(await configuredNewNames(client, input, row.kind)),
      };
    // Stored source was validated when submitted. Tightening is applied only to
    // subsequent profile edits, with source spelling and legacy nulls retained.
  }
  const sourceIdentity = acceptedSource
    ? {
        firstName: acceptedSource.firstName,
        lastName: acceptedSource.lastName,
        preferredName: acceptedSource.preferredName,
        alternativeNames: acceptedSource.alternativeNames,
        // Preserve the null sentinel; materialized roster labels are not originals.
        legacyName:
          "legacyName" in acceptedSource
            ? acceptedSource.legacyName
            : acceptedSource.name,
      }
    : null;
  const preferredName = input.preferredName?.trim()
    ? input.preferredName.trim()
    : null;
  const email = owner?.email ?? (row.email ?? row.pendingEmail).toLowerCase();
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  const explicitName = fullPersonName({ firstName, lastName });
  const acceptedRoster = acceptedSource && "englishName" in acceptedSource;
  const alternativeNames = acceptedSource
    ? acceptedSource.alternativeNames
    : input.alternativeNames?.trim()
      ? input.alternativeNames.trim()
      : null;
  // Existing canonical academics are not a new report. Adding participation never
  // silently reconfirms an old grade in the current year or adopts posted profile edits.
  const gradeLevel =
    owner?.gradeLevel ?? (owner ? null : (input.gradeLevel ?? null));

  // A login may already exist on this email (e.g. a roster tutor invited earlier). Guard against
  // hijacking a DIFFERENT person's account: only reuse it when it's unlinked or links this tutor.
  const existingUser = await client.user.findUnique({
    where: { email },
    select: {
      id: true,
      tutorId: true,
      role: true,
      username: true,
      mergedIntoId: true,
    },
  });
  if (
    row.kind === "TUTOR" &&
    row.tutorId &&
    existingUser?.tutorId &&
    existingUser.tutorId !== row.tutorId
  ) {
    return { ok: false, error: "email-taken" };
  }

  if (existingUser?.mergedIntoId) return { ok: false, error: "email-taken" };

  if (!owner?.passwordHash && !input.password)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose a password to finish account setup.",
    });
  const passwordHash =
    owner?.passwordHash ?? (await hashPasswordAsync(input.password!));

  // A Head-issued management invitation also upgrades its verified existing recipient.
  // Rank only increases; credentials and independent participation remain intact.
  if (isManagementCode(row.kind)) {
    const role = row.kind;
    return inTransaction(client, async (tx) => {
      await lockEntity(tx, "program:period");
      const term = await tx.term.findFirst({
        where: { active: true },
        select: { schoolYear: true },
      });
      const gradYear =
        gradeLevel != null && term
          ? graduationYear(gradeLevel, term.schoolYear)
          : null;
      await assertPrimaryName(
        tx,
        owner?.name?.trim()
          ? owner.name
          : [firstName, lastName].filter(Boolean).join(" "),
        owner?.name,
      );

      if (!existingUser) {
        await assertOfferedGrade(tx, gradeLevel);
        if (gradeLevel != null && !term)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "PROFILE_NO_CURRENT_YEAR",
          });
      }
      await lockUsernameNamespace(tx);
      if (!options?.skipTableLock) {
        const lockUserId = owner?.id ?? existingUser?.id;
        if (lockUserId && !options?.skipLock) {
          await lockEntity(tx, `account-profile:${lockUserId}`);
        }
        await lockManagementRegistrationTables(tx);
      }
      const recipient = await tx.user.findFirst({
        where: {
          OR: [
            { email: { equals: email, mode: "insensitive" } },
            {
              emails: {
                some: { email: { equals: email, mode: "insensitive" } },
              },
            },
          ],
        },
      });
      if (recipient) {
        if (
          recipient.id !== input.authenticatedUserId ||
          recipient.mergedIntoId ||
          recipient.suspendedAt ||
          recipient.recoveryVoidedAt
        )
          return { ok: false as const, error: "email-taken" as const };
        if (!options?.skipLock) await lockAccountProfile(tx, recipient.id);
        await claimRegistration(tx, row);
        const rank = { HEAD: 3, ADMIN: 2, COORDINATOR: 1 };
        const currentRank =
          recipient.role in rank
            ? rank[recipient.role as keyof typeof rank]
            : 0;
        const nextRole = currentRank >= rank[role] ? recipient.role : role;
        await ensureNameFallbackForRole(tx, recipient.id, nextRole, {
          skipLock: true,
        });
        await tx.user.update({
          where: { id: recipient.id },
          data: { role: nextRole, profileVersion: { increment: 1 } },
        });
        await tx.registrationCode.update({
          where: { id: row.id },
          data: { usedByUserId: recipient.id },
        });
        await recordRedemption(tx, row, recipient.id, {
          before: recipient.role,
          after: nextRole,
        });
        if (recipient.role !== nextRole) {
          const { reconcileManagementReviewNotifications } =
            await import("~/server/notifications/management-reconcile");
          await reconcileManagementReviewNotifications(tx);
        }
        return {
          ok: true as const,
          username: await ensureUserUsername(recipient.id, tx, {
            skipLock: true,
          }),
        };
      }
      await claimRegistration(tx, row);
      const username = await ensureUniqueUsername(
        defaultUsername(
          firstName,
          lastName,
          gradYear,
          input.preferredLatinName,
        ),
        {},
        tx,
      );
      const user = await tx.user.create({
        data: {
          email,
          emailLocale,
          username,
          firstName,
          lastName,
          preferredName,
          name: explicitName,
          alternativeNames,
          role,
          gradeLevel,
          passwordHash,
          emailVerifiedAt: new Date(),
          mustChangePassword: false,
        },
      });
      await initializePersonSource(tx, { kind: "USER", id: user.id });
      await applyAcademicIntake(
        tx,
        user.id,
        gradeLevel,
        term?.schoolYear ?? null,
        new Date(),
        "REGISTRATION",
      );
      await tx.registrationCode.update({
        where: { id: row.id },
        data: { usedByUserId: user.id },
      });
      await recordRedemption(tx, row, user.id);
      const { reconcileManagementReviewNotifications } =
        await import("~/server/notifications/management-reconcile");
      await reconcileManagementReviewNotifications(tx);
      return { ok: true as const, username };
    });
  }

  // ---- Crew-only registration (no Tutor) -----------------------------------
  if (row.kind === "CREW") {
    const result = await inTransaction(client, async (tx) => {
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      await assertCrewRegistrationSource(tx, row);
      const term = await tx.term.findFirst({
        where: { active: true },
        select: { schoolYear: true },
      });
      const gradYear =
        gradeLevel != null && term
          ? graduationYear(gradeLevel, term.schoolYear)
          : null;
      const existingUser = await tx.user.findUnique({
        where: { email },
        omit: { passwordHash: false },
      });
      await assertPrimaryName(
        tx,
        existingUser?.name?.trim()
          ? existingUser.name
          : [firstName, lastName].filter(Boolean).join(" "),
        existingUser?.name,
      );
      // Crew invitations keep an existing account identity; only new accounts adopt input.

      if (!existingUser) {
        await assertOfferedGrade(tx, gradeLevel);
        if (gradeLevel != null && !term)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "PROFILE_NO_CURRENT_YEAR",
          });
      }
      // Namespace locking serializes this check with account combination. Retired identities
      // reserve their email; an invitation must never attach fresh membership to their history.
      if (existingUser?.mergedIntoId || existingUser?.recoveryVoidedAt)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Account membership changed. Ask Head to review this invitation.",
        });
      await claimRegistration(tx, row);
      if (existingUser) {
        if (!options?.skipLock) await lockAccountProfile(tx, existingUser.id);
        await requireSchoolParticipation(tx, existingUser.id);
        const lockedUser = await tx.user.findUniqueOrThrow({
          where: { id: existingUser.id },
          select: {
            crewStatus: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
          },
        });
        if (lockedUser.mergedIntoId || lockedUser.recoveryVoidedAt)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Account membership changed. Ask Head to review this invitation.",
          });
        if (lockedUser.suspendedAt || lockedUser.crewStatus === "INACTIVE")
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Ask Head to review suspended participation.",
          });
        const priorCrewStatus = lockedUser.crewStatus;
        // A login already exists for this verified email — grant crew access after academic review.
        // Existing credentials/role are left untouched (we don't overwrite a tutor/admin's account).
        if (existingUser.role === "VIEWER")
          await ensureNameFallbackForRole(tx, existingUser.id, "CREW", {
            skipLock: true,
          });
        await tx.user.update({
          where: { id: existingUser.id },
          data: {
            // An invitation grants missing access; it cannot undo an applied opt-out.
            crewStatus:
              priorCrewStatus === "OPTED_OUT" ? "OPTED_OUT" : "ACTIVE",
            ...(existingUser.role === "VIEWER"
              ? { role: "CREW" as const }
              : {}),
            ...(!existingUser.passwordHash
              ? {
                  passwordHash,
                  mustChangePassword: false,
                  emailVerifiedAt: new Date(),
                }
              : {}),
            profileVersion: { increment: 1 },
          },
        });
        await tx.registrationCode.update({
          where: { id: row.id },
          data: { usedAt: new Date(), usedByUserId: existingUser.id },
        });
        await synchronizeAcademicMirrors(tx, existingUser.id, {
          skipLock: true,
        });
        const academicConfirmationRequired =
          needsAcademicConfirmationForParticipation(
            (await accountAcademics(tx, existingUser.id)).academic,
          );
        // Crew has no pending state: retain staff suspension, otherwise use its existing reentry flow.
        if (academicConfirmationRequired)
          await tx.user.update({
            where: { id: existingUser.id },
            data: {
              crewStatus: "OPTED_OUT",
              profileVersion: { increment: 1 },
            },
          });
        await recordRedemption(tx, row, existingUser.id);
        return {
          username: await ensureUserUsername(existingUser.id, tx, {
            preferredLatinName: input.preferredLatinName,
            skipLock: true,
          }),
          ...(academicConfirmationRequired
            ? { academicConfirmationRequired: true }
            : {}),
        };
      }
      const desiredUsername = await ensureUniqueUsername(
        defaultUsername(
          firstName,
          lastName,
          gradYear,
          input.preferredLatinName,
        ),
        {},
        tx,
      );
      const created = await tx.user.create({
        data: {
          email,
          emailLocale,
          username: desiredUsername,
          firstName,
          lastName,
          preferredName,
          name: explicitName,
          alternativeNames,
          role: "CREW",
          ...(sourceIdentity
            ? {
                ...sourceIdentity,
                name: sourceIdentity.legacyName,
              }
            : {}),
          gradeLevel,
          crewStatus: "ACTIVE",
          passwordHash,
          mustChangePassword: false,
          emailVerifiedAt: new Date(),
        },
        select: { id: true },
      });
      await initializePersonSource(tx, { kind: "USER", id: created.id });
      await tx.registrationCode.update({
        where: { id: row.id },
        data: { usedAt: new Date(), usedByUserId: created.id },
      });
      await applyAcademicIntake(
        tx,
        created.id,
        gradeLevel,
        term?.schoolYear ?? null,
        new Date(),
        "REGISTRATION",
      );
      const academicConfirmationRequired =
        needsAcademicConfirmationForParticipation(
          (await accountAcademics(tx, created.id)).academic,
        );
      if (academicConfirmationRequired)
        await tx.user.update({
          where: { id: created.id },
          data: { crewStatus: "OPTED_OUT" },
        });
      await recordRedemption(tx, row, created.id);
      return {
        username: desiredUsername,
        ...(academicConfirmationRequired
          ? { academicConfirmationRequired: true }
          : {}),
      };
    });
    return { ok: true, ...result };
  }

  const result = await inTransaction(client, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    let existingUser = await tx.user.findUnique({
      where: { email },
      omit: { passwordHash: false },
    });
    if (existingUser) {
      if (!options?.skipLock) await lockAccountProfile(tx, existingUser.id);
    }
    await assertTutorRegistrationSource(tx, row);
    const recoveryActionId = await registrationRecoveryAction(
      tx,
      row.applicationId,
      row.id,
    );
    const term = await tx.term.findFirst({
      where: { active: true },
      select: { schoolYear: true },
    });
    const gradYear =
      gradeLevel != null && term
        ? graduationYear(gradeLevel, term.schoolYear)
        : null;
    if (existingUser) {
      await requireSchoolParticipation(tx, existingUser.id);
      // The unchanged-name exemption must use the current locked identity. A profile
      // edit may have committed while registration was waiting for the account lock.
      existingUser = await tx.user.findUniqueOrThrow({
        where: { id: existingUser.id },
        omit: { passwordHash: false },
      });
      if (
        existingUser.suspendedAt ||
        (existingUser.tutorId &&
          existingUser.tutorAccessRevoked &&
          !(existingUser.recoveryVoidedAt && recoveryActionId))
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Ask Head to review suspended or revoked participation.",
        });
    }
    if (!existingUser) {
      await assertOfferedGrade(tx, gradeLevel);
      if (gradeLevel != null && !term)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "PROFILE_NO_CURRENT_YEAR",
        });
    }
    if (
      existingUser?.mergedIntoId ||
      (existingUser?.recoveryVoidedAt && !recoveryActionId) ||
      (row.tutorId &&
        existingUser?.tutorId &&
        existingUser.tutorId !== row.tutorId)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Account membership changed. Ask Head to review this invitation.",
      });
    if (recoveryActionId)
      await captureRegistrationBefore(
        tx,
        recoveryActionId,
        existingUser
          ? await tx.user.findUnique({
              where: { id: existingUser.id },
              select: recoveryAccountSelect,
            })
          : null,
      );
    if (existingUser?.recoveryVoidedAt && recoveryActionId)
      await tx.$queryRaw`SELECT set_config('shbs.recovery_reauthorize', ${recoveryActionId}, true)`;
    await claimRegistration(tx, row);
    // A generic grant for an already-linked tutor is idempotent. It must not
    // reactivate an opted-out/historical record or replay academic/profile intake.
    if (existingUser?.tutorId && !row.tutorId) {
      await tx.registrationCode.update({
        where: { id: row.id },
        data: { usedByUserId: existingUser.id },
      });
      await recordRedemption(tx, row, existingUser.id);
      return {
        username: await ensureUserUsername(existingUser.id, tx, {
          skipLock: true,
        }),
      };
    }
    const retainedAcademic = existingUser
      ? (await accountAcademics(tx, existingUser.id)).academic
      : null;
    const usernameGradYear = existingUser
      ? retainedAcademic?.confirmedAt
        ? retainedAcademic.expectedGraduationYear
        : null
      : gradYear;
    // Resolve (or create) the Tutor.
    let tutorId: string;
    let shouldCheckTutorReuse = false;
    if (row.tutorId) {
      tutorId = row.tutorId;
      shouldCheckTutorReuse = true;
    } else if (existingUser?.tutorId) {
      tutorId = existingUser.tutorId;
    } else {
      // Reuse an existing tutor on this email only after verifying ownership,
      // quarantine, consolidation, and source-participation restrictions.
      const byEmail = await tx.tutor.findUnique({
        where: { email },
        select: { id: true },
      });
      tutorId = byEmail?.id ?? "";
      shouldCheckTutorReuse = Boolean(byEmail);
    }
    if (tutorId) {
      await lockEntity(tx, `tutor:${tutorId}`);
      await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${tutorId} FOR NO KEY UPDATE`;
    }
    if (shouldCheckTutorReuse && tutorId) {
      await assertEmailMatchedTutorReusable(
        tx,
        tutorId,
        existingUser?.id ?? null,
        {
          allowVoidedUserId:
            existingUser?.recoveryVoidedAt && recoveryActionId
              ? existingUser.id
              : null,
        },
      );
    }

    const rosterTutor = tutorId
      ? await tx.tutor.findUniqueOrThrow({ where: { id: tutorId } })
      : null;
    // An invited roster is already an identity too. Preserve its unchanged name when
    // creating its first login, while any existing canonical account takes precedence.
    // The namespace lock serializes edits to provisional roster names.
    await assertPrimaryName(
      tx,
      existingUser?.name?.trim()
        ? existingUser.name
        : [firstName, lastName].filter(Boolean).join(" "),
      existingUser ? existingUser.name : rosterTutor?.englishName,
    );

    // Account ownership wins; a genuinely new account adopts its roster's provisional handle.
    const desiredUsername = await canonicalUsername(
      tx,
      defaultUsername(
        firstName,
        lastName,
        usernameGradYear,
        input.preferredLatinName,
      ),
      {
        excludeTutorId: tutorId || undefined,
        excludeUserId: existingUser?.id,
        userUsername: existingUser?.username,
        tutorUsername: rosterTutor?.username,
      },
    );

    if (tutorId) {
      await preserveHistoricalAcademics(tx, "TUTOR", tutorId);
      await tx.tutor.update({
        where: { id: tutorId },
        data: {
          firstName,
          lastName,
          preferredName,
          // A bound roster already has the accepted originals. Leave its live
          // label as the trigger's unchanged input; writing a derived alternate
          // label or blank here could recapture it as a new legacy original.
          ...(!acceptedRoster
            ? {
                englishName: existingUser?.name?.trim()
                  ? existingUser.name
                  : (sourceIdentity?.legacyName ?? explicitName),
              }
            : {}),
          alternativeNames,
          gradeLevel,
          email,
          username: desiredUsername,
          // Existing lifecycle decisions require their Head-reviewed restoration flow.
          status:
            rosterTutor &&
            ["OPTED_OUT", "ARCHIVED", "GRADUATED", "TRANSFERRED"].includes(
              rosterTutor.status,
            )
              ? rosterTutor.status
              : "ACTIVE",
          ...(sourceIdentity ?? {}),
        },
      });
    } else {
      const created = await tx.tutor.create({
        data: {
          firstName,
          lastName,
          preferredName,
          englishName: existingUser?.name?.trim()
            ? existingUser.name
            : explicitName,
          alternativeNames,
          gradeLevel,
          email,
          username: desiredUsername,
          status: "ACTIVE",
        },
        select: { id: true },
      });
      tutorId = created.id;
    }

    // Create or update the login (verified, password set, onboarding cleared).
    let userId: string;
    if (existingUser) {
      await tx.user.update({
        where: { id: existingUser.id },
        data: {
          tutorId,
          tutorAccessRevoked: false,
          ...(existingUser.recoveryVoidedAt && recoveryActionId
            ? { recoveryVoidedAt: null }
            : {}),
          ...(existingUser.role === "VIEWER" ? { role: "TUTOR" as const } : {}),
          username: desiredUsername,
          ...(!existingUser.passwordHash
            ? {
                passwordHash,
                mustChangePassword: false,
                emailVerifiedAt: new Date(),
              }
            : {}),
          // Tutor capability comes from the new tutor link; retain the established role.
        },
      });
      userId = existingUser.id;
    } else {
      const createdUser = await tx.user.create({
        data: {
          email,
          emailLocale,
          username: desiredUsername,
          firstName,
          lastName,
          preferredName,
          name: explicitName,
          role: "TUTOR",
          ...(sourceIdentity
            ? {
                ...sourceIdentity,
                // Null is evidence that no unsplit original exists. The name
                // trigger derives the live label from fields/policy/username.
                name: sourceIdentity.legacyName,
              }
            : {}),
          // Seed the already-validated legal name so unchanged roster values are preserved.
          alternativeNames,
          tutorId,
          tutorAccessRevoked: false,
          passwordHash,
          mustChangePassword: false,
          emailVerifiedAt: new Date(),
        },
        select: { id: true },
      });
      userId = createdUser.id;
    }

    // Creation already adopted the validated new intake or accepted source.
    // Mirror that canonical identity without treating redemption as a later
    // profile edit under requirements that may have tightened after intake.
    await updateAccountProfile(tx, userId, {}, { skipLock: true });

    // Repair legacy divergence without treating the roster alias as a second account identity.
    if (
      existingUser?.username &&
      rosterTutor &&
      rosterTutor.username !== desiredUsername
    )
      await tx.auditLog.create({
        data: {
          userId,
          entity: "User",
          entityId: userId,
          operation: "identity.reconcileUsername",
          kind: "ACTION",
          action: "Synchronized tutor username to account",
          details: {
            username: desiredUsername,
            oldTutorUsername: rosterTutor.username,
            tutorId,
          },
        },
      });
    if (!existingUser)
      await applyAcademicIntake(
        tx,
        userId,
        gradeLevel,
        term?.schoolYear ?? null,
        new Date(),
        "REGISTRATION",
        undefined,
        { skipLock: true },
      );

    await synchronizeAcademicMirrors(tx, userId, { skipLock: true });
    // Completing credentials is safe even when an invitation contradicts retained academics.
    // The normal activation gate remains available after the participant reviews the report.
    const academicConfirmationRequired =
      needsAcademicConfirmationForParticipation(
        (await accountAcademics(tx, userId)).academic,
      );
    if (
      academicConfirmationRequired &&
      (!rosterTutor || ["ACTIVE", "PENDING"].includes(rosterTutor.status))
    )
      await tx.tutor.update({
        where: { id: tutorId },
        data: { status: "PENDING" },
      });

    // Burn the code.
    await tx.registrationCode.update({
      where: { id: row.id },
      data: { usedAt: new Date(), usedByUserId: userId },
    });
    if (recoveryActionId)
      await trackRecoveryEntity(tx, recoveryActionId, "User", userId);
    await recordRedemption(tx, row, userId);
    return {
      username: desiredUsername,
      ...(academicConfirmationRequired
        ? { academicConfirmationRequired: true }
        : {}),
    };
  });

  return { ok: true, ...result };
}

/** Atomically reserve the exact verified invitation inside the account-write transaction. */
async function claimRegistration(
  tx: TransactionDb,
  row: CodeRow,
): Promise<void> {
  const claimed = await tx.registrationCode.updateMany({
    where: {
      id: row.id,
      usedAt: null,
      expiresAt: { gt: new Date() },
      attempts: { lt: MAX_CODE_ATTEMPTS },
      pendingEmail: row.pendingEmail,
      emailVerifiedAt: row.emailVerifiedAt,
      emailCodeHash: row.emailCodeHash,
      emailCodeExpiresAt: { gt: new Date() },
    },
    data: { usedAt: new Date() },
  });
  if (claimed.count !== 1)
    throw new TRPCError({
      code: "CONFLICT",
      message: "This invitation changed, expired or was already used.",
    });
}

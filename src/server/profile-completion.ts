import { TRPCError } from "@trpc/server";
import { academicSummary } from "~/lib/academics";
import { nameAccountType, nameFieldPolicies } from "~/lib/name-field-policy";
import { nameDraft, unsplitLegacyName } from "~/lib/person-name";
import { portalAccess } from "~/lib/portal-access";
import {
  completeRequiredProfileInput,
  computeMissingProfileFields,
  type CompleteRequiredProfileInput,
} from "~/lib/profile-completion";
import { accountUsernameSchema } from "~/lib/username";
import { confirmCurrentAccountAcademics } from "./academics";
import { lockAccountProfile, updateAccountProfile } from "./account-profile";
import { staleConflict } from "./concurrency";
import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { lockPolicy, requirePolicy } from "./policy-acceptance";
import { canonicalOfferedGrades } from "./program/profile-policy";
import { lockCatalogue } from "./qualifications";
import { requireSchoolParticipation } from "./school-departure";
import { lockSessionPlanning } from "./session-planning";
import {
  lockTutorContinuationRequests,
  reconcileTutorContinuations,
} from "./student-continuation-assignment";
import { inTransaction, lockEntity, type DomainDb } from "./transactions";
import { saveWorkloadPreference } from "./tutor-workload";

/** Inspect whether a signed-in account has any incomplete required fields.
 * Never allocates a fallback username silently: missing usernames stay visible
 * so the user can choose their own handle in the completion dialog. */
export async function getProfileCompletionStatus(
  db: DomainDb,
  userId: string,
) {
  const [user, term, settings] = await Promise.all([
    db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        username: true,
        name: true,
        firstName: true,
        lastName: true,
        preferredName: true,
        legacyName: true,
        alternativeNames: true,
        profileVersion: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        tutorId: true,
        tutorAccessRevoked: true,
        schoolDeparture: true,
        academicProfile: true,
        tutor: {
          select: {
            id: true,
            status: true,
            username: true,
            preferredAssignedBlocks: true,
            workloadPreferenceVersion: true,
            availabilities: {
              select: { slotId: true },
            },
          },
        },
      },
    }),
    db.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
      select: { schoolYear: true },
    }),
    db.programSettings.findUnique({
      where: { id: "program" },
      select: {
        nameFields: true,
        nameFieldsVersion: true,
        offeredGrades: true,
      },
    }),
  ]);

  if (
    !user ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.schoolDeparture?.reason
  ) {
    return null;
  }

  const access = portalAccess(user);
  const namePolicy = {
    policies: nameFieldPolicies(settings?.nameFields),
    version: settings?.nameFieldsVersion ?? 0,
  };
  const rolePolicy = namePolicy.policies[nameAccountType(user.role, "TUTOR")];
  const offeredGrades = canonicalOfferedGrades(settings?.offeredGrades);
  const currentSchoolYear = term?.schoolYear ?? null;
  const academic = academicSummary(user.academicProfile, currentSchoolYear);
  const names = nameDraft(user);
  const legacyName = unsplitLegacyName(user);

  const isActiveTutor = Boolean(
    user.tutor &&
      user.role !== "VIEWER" &&
      !user.tutorAccessRevoked &&
      user.tutor.status === "ACTIVE" &&
      access.canParticipate,
  );
  // Skip querying TimeSlot rows for non-active tutors, while keeping active-tutor
  // slots loaded so write-path completeRequiredAccountProfile validation stays intact.
  const activeSlots = isActiveTutor
    ? await db.timeSlot.findMany({
        where: { active: true },
        orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
        select: {
          id: true,
          label: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
        },
      })
    : [];
  const activeSlotIdSet = new Set(activeSlots.map((slot) => slot.id));
  const selectedSlotIds = isActiveTutor
    ? (user.tutor?.availabilities
        .map((entry) => entry.slotId)
        .filter((slotId) => activeSlotIdSet.has(slotId)) ?? [])
    : [];

  const missing = computeMissingProfileFields({
    role: user.role,
    username: user.username,
    names,
    legacyName,
    nameFieldPolicy: rolePolicy,
    academic,
    currentSchoolYear,
    isActiveTutor,
    activeTimeSlotCount: activeSlots.length,
    selectedActiveSlotCount: selectedSlotIds.length,
    preferredAssignedBlocks: user.tutor?.preferredAssignedBlocks ?? null,
    workloadPreferenceVersion: user.tutor?.workloadPreferenceVersion ?? 0,
  });

  return {
    complete: missing.length === 0,
    missing,
    userId: user.id,
    linkedTutorId: user.tutorId,
    role: user.role,
    profileVersion: user.profileVersion,
    username: user.username,
    suggestedUsername: user.tutor?.username ?? null,
    names,
    legacyName,
    nameFieldPolicy: rolePolicy,
    academic,
    currentSchoolYear,
    offeredGrades,
    tutor:
      isActiveTutor && user.tutor
        ? {
            id: user.tutor.id,
            workloadPreferenceVersion: user.tutor.workloadPreferenceVersion,
            preferredAssignedBlocks: user.tutor.preferredAssignedBlocks,
            slots: activeSlots,
            selectedSlotIds,
          }
        : null,
  };
}

/** Atomically resolve all missing required profile fields in one transaction.
 * Reuses every existing lock hierarchy, version check, policy guard and audit log;
 * any validation error or conflict rolls back the entire submission cleanly. */
export async function completeRequiredAccountProfile(
  db: DomainDb,
  userId: string,
  rawInput: CompleteRequiredProfileInput,
) {
  const input = completeRequiredProfileInput.parse(rawInput);

  return inTransaction(db, async (tx) => {
    // Follow the repository's canonical lock order (program:period -> username-namespace
    // -> account-profile:${userId} (+ User FOR UPDATE) -> optional policy:tutor-policy
    // -> course-catalogue -> session-planning -> tutor continuation requests)
    // so concurrent refreshes, policy edits, continuation assignments and profile edits cannot deadlock.
    await lockEntity(tx, "program:period");
    await lockAccountProfile(tx, userId);
    const status = await getProfileCompletionStatus(tx, userId);
    if (!status) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This account cannot complete profile requirements right now.",
      });
    }

    // Initial onboarding fills genuinely missing required fields; modifying already-populated
    // tutor participation preferences through this endpoint requires current tutor-policy consent.
    const updatesExistingTutorParticipation =
      (input.availability !== undefined &&
        !status.missing.includes("availability")) ||
      (input.preferredSessions !== undefined &&
        !status.missing.includes("preferredSessions"));
    if (updatesExistingTutorParticipation) {
      await lockPolicy(tx, "tutor-policy");
      await requirePolicy(tx, userId, "tutor-policy");
    }

    if (input.availability !== undefined) {
      const link = await tx.user.findUnique({
        where: { id: userId },
        select: { tutorId: true },
      });
      await lockCatalogue(tx);
      await lockSessionPlanning(tx);
      if (link?.tutorId) {
        await lockTutorContinuationRequests(tx, link.tutorId);
      }
    }

    const writesProfileVersion =
      input.username !== undefined ||
      input.name !== undefined ||
      input.academics !== undefined;
    if (
      writesProfileVersion &&
      status.profileVersion !== input.expectedProfileVersion
    ) {
      staleConflict();
    }

    let currentProfileVersion = status.profileVersion;
    let released = 0;

    if (input.username !== undefined) {
      if (status.username?.trim()) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This account already has a username. Reload to continue.",
        });
      }
      const username = accountUsernameSchema.parse(input.username);
      const [userClash, tutorClash] = await Promise.all([
        tx.user.findFirst({
          where: {
            username: { equals: username, mode: "insensitive" },
            id: { not: userId },
          },
          select: { id: true },
        }),
        tx.tutor.findFirst({
          where: {
            username: { equals: username, mode: "insensitive" },
            ...(status.linkedTutorId
              ? { id: { not: status.linkedTutorId } }
              : {}),
          },
          select: { id: true },
        }),
      ]);
      if (userClash || tutorClash) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "That username is already taken.",
        });
      }
      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: { username, profileVersion: { increment: 1 } },
        select: {
          id: true,
          name: true,
          username: true,
          tutorId: true,
          profileVersion: true,
        },
      });
      if (updatedUser.tutorId) {
        await tx.tutor.update({
          where: { id: updatedUser.tutorId },
          data: { username },
        });
      }
      await tx.auditLog.create({
        data: {
          userId: updatedUser.id,
          userName: updatedUser.name ?? updatedUser.username,
          entity: "User",
          entityId: updatedUser.id,
          operation: "account.completeRequiredProfile",
          kind: "ACTION",
          action: "Set missing account username",
          details: {
            oldUsername: null,
            newUsername: username,
            tutorId: updatedUser.tutorId,
          },
        },
      });
      currentProfileVersion = updatedUser.profileVersion;
    }

    if (input.name !== undefined) {
      const updated = await updateAccountProfile(
        tx,
        userId,
        {
          ...input.name,
          expectedProfileVersion: currentProfileVersion,
        },
        { skipLock: true },
      );
      currentProfileVersion = updated.profileVersion;
    }

    if (input.academics !== undefined) {
      await confirmCurrentAccountAcademics(
        tx,
        userId,
        {
          status: input.academics.status,
          gradeLevel: input.academics.gradeLevel,
          expectedSchoolYear: input.academics.expectedSchoolYear,
          expectedProfileVersion: currentProfileVersion,
        },
        { actorId: userId, source: "SELF_SERVICE", skipLock: true },
      );
      currentProfileVersion += 1;
    }

    if (input.availability !== undefined) {
      if (!status.tutor) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "An active linked tutor account is required.",
        });
      }
      await requireSchoolParticipation(tx, userId);
      await requireParticipantSourceParticipation(tx, "TUTOR", status.tutor.id);
      const slotIds = [...new Set(input.availability.slotIds)];
      const valid = await tx.timeSlot.findMany({
        where: { id: { in: slotIds }, active: true },
        select: { id: true },
      });
      const validIds = valid.map((slot) => slot.id);
      if (status.tutor.slots.length > 0 && validIds.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Select at least one available time slot.",
        });
      }
      await tx.tutorAvailability.deleteMany({
        where: { tutorId: status.tutor.id },
      });
      if (validIds.length > 0) {
        await tx.tutorAvailability.createMany({
          data: validIds.map((slotId) => ({
            tutorId: status.tutor!.id,
            slotId,
          })),
        });
      }
      const reconciliation = await reconcileTutorContinuations(
        tx,
        status.tutor.id,
        new Date(),
      );
      released = reconciliation.released;
    }

    if (input.preferredSessions !== undefined) {
      if (!status.tutor || input.expectedWorkloadVersion === undefined) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "An active linked tutor account is required.",
        });
      }
      await saveWorkloadPreference(tx, userId, status.tutor.id, {
        preferredMaximum: input.preferredSessions,
        expectedVersion: input.expectedWorkloadVersion,
      });
    }

    const after = await getProfileCompletionStatus(tx, userId);
    if (!after) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This account cannot complete profile requirements right now.",
      });
    }
    if (!after.complete) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Complete all required profile fields before continuing.",
      });
    }

    return { ok: true, released };
  });
}

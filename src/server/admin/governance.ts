import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import {
  accountMembership,
  type membershipSchema,
} from "~/lib/account-membership";
import { notificationInAppEvent } from "~/lib/notification-details";
import { programDateKey } from "~/lib/program-time";
import { initializeAccountAcademics } from "~/server/academics";
import {
  type accountAppealDecisionInput,
  lockAccountAppealDecisionReview,
  parseAccountAppealDecisionReview,
} from "~/server/account-appeals";
import { updateAccountProfile } from "~/server/account-profile";
import { lockAccountProfilesWithActors } from "~/server/account-profile-lock";
import {
  activeManagementActor,
  executeTutorActiveTermRequeue,
  lockTutorActiveTermRequeue,
  requireManagementPassword,
} from "~/server/admin/management-helpers";
import { createRegisteredCaller } from "~/server/api/dispatch";
import { recordAudit } from "~/server/audit/log";
import { checkTutorEmailClaim } from "~/server/auth/tutor-link";
import {
  canonicalUsername,
  defaultUsername,
  ensureUserUsername,
  lockUsernameNamespace,
  splitDisplayName,
} from "~/server/auth/username";
import { staleConflict } from "~/server/concurrency";
import { databaseScope, deferUntilCommit } from "~/server/db-scope";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { invalidateHomeCache } from "~/server/home/cache";
import { notifyUsers } from "~/server/notifications/create";
import { reconcileManagementReviewNotifications } from "~/server/notifications/management-reconcile";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { findDatabaseErrorCode } from "~/server/pg-errors";
import { assertFeatureEnabled } from "~/server/program/features";
import { ensureNameFallbackForRole } from "~/server/program/name-fields";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { requireSchoolParticipation } from "~/server/school-departure";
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

/** Admin and Head apply non-Head role changes directly.
 * Leadership transfer stays separate and credentials never enter saved proposals. */
export async function setUserRole(
  db: DomainDb,
  actorId: string,
  input: {
    userId: string;
    role: "STUDENT" | "VIEWER" | "TUTOR" | "COORDINATOR" | "ADMIN";
    confirmPassword: string;
  },
) {
  return inTransaction(db, async (tx) => {
    // Canonical two-phase lock order: username-namespace -> program:leadership ->
    // account-profile:* -> sorted User row locks (FOR UPDATE target, FOR SHARE distinct actor).
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:leadership");
    await lockAccountProfilesWithActors(tx, [input.userId], [actorId]);
    const actor = await activeManagementActor(tx, actorId, false, {
      prelocked: true,
      includePasswordHash: true,
    });
    await requireManagementPassword(actor, input.confirmPassword);
    const target = await orNullOnNotFound(
      tx.user.findUniqueOrThrow({
        where: { id: input.userId },
        select: {
          id: true,
          role: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          suspendedAt: true,
          tutorId: true,
          tutorAccessRevoked: true,
          tuteeMember: true,
          canTranslate: true,
          crewStatus: true,
          schoolDeparture: { select: { reason: true } },
        },
      }),
    );
    if (!target) {
      throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
    }
    if (target.role === "HEAD")
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Use leadership transfer to change the Head.",
      });
    if (target.mergedIntoId || target.recoveryVoidedAt)
      throw new TRPCError({
        code: "CONFLICT",
        message: "Cannot modify a retired or recovery-voided account.",
      });
    if (target.suspendedAt)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Suspended accounts cannot change role. Reinstate the account first.",
      });
    if (
      input.role === "VIEWER" &&
      ((target.tutorId && !target.tutorAccessRevoked) ||
        target.tuteeMember ||
        target.canTranslate ||
        target.crewStatus)
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Viewer cannot be combined with any other badge or participant identity.",
      });
    if (
      input.role === "TUTOR" &&
      (!target.tutorId ||
        target.tutorAccessRevoked ||
        Boolean(target.schoolDeparture?.reason))
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: !target.tutorId
          ? "Assign tutor membership in Edit Profile."
          : target.tutorAccessRevoked
            ? "Restore tutor access before assigning the Tutor role."
            : "School departure is confirmed. Record return before assigning the Tutor role.",
      });
    await ensureNameFallbackForRole(tx, target.id, input.role, {
      skipLock: true,
    });
    const updated = await tx.user.update({
      where: { id: input.userId },
      data: { role: input.role },
      select: { id: true, role: true },
    });
    if (target.role !== input.role)
      await reconcileManagementReviewNotifications(tx);
    return updated;
  });
}

/** Apply a complete badge set atomically. Approval replays use the reviewer's fresh identity;
 * password values are never stored inside proposal evidence. Links/history survive removal. */
export async function setMemberships<
  TCtx extends {
    db: DomainDb;
    session: { user: { id: string; name?: string | null } };
  },
>(
  ctx: TCtx,
  input: {
    userId: string;
    membership: z.infer<typeof membershipSchema>;
    confirmPassword?: string;
    reason?: string;
    expectedProfileVersion?: number;
  },
) {
  return inTransaction(ctx.db, (tx) =>
    databaseScope.run(databaseScope.getStore() ?? tx, async () => {
      // Canonical order: program:period (disabling tutoring requeues active-term tutees)
      // -> username-namespace -> program:leadership -> account-profile:* -> sorted User rows.
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      await lockEntity(tx, "program:leadership");
      await lockAccountProfilesWithActors(
        tx,
        [input.userId],
        [ctx.session.user.id],
      );
      const actor = await activeManagementActor(
        tx,
        ctx.session.user.id,
        false,
        { prelocked: true, includePasswordHash: true },
      );
      await requireManagementPassword(actor, input.confirmPassword ?? "");
      const target =
        input.expectedProfileVersion !== undefined
          ? await tx.user.findUnique({
              where: { id: input.userId },
              include: { tutor: true },
            })
          : await orNullOnNotFound(
              tx.user.findUniqueOrThrow({
                where: { id: input.userId },
                include: { tutor: true },
              }),
            );
      if (!target) {
        if (input.expectedProfileVersion !== undefined) staleConflict();
        throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
      }
      assertCanMutateTargetUser({
        actorRole: actor.role,
        targetRole: target.role,
        action: "modify memberships for",
      });
      if (target.mergedIntoId || target.recoveryVoidedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Retired or voided accounts cannot be modified.",
        });
      }
      if (target.suspendedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Suspended accounts cannot change memberships. Reinstate the account first.",
        });
      }
      if (
        input.expectedProfileVersion !== undefined &&
        target.profileVersion !== input.expectedProfileVersion
      ) {
        staleConflict();
      }
      const value = input.membership;
      if ((target.role === "HEAD") !== (value.rank === "HEAD"))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Use leadership transfer to change the Head.",
        });
      const role = value.viewer
        ? "VIEWER"
        : value.rank !== "NONE"
          ? value.rank
          : value.tutor
            ? "TUTOR"
            : value.crew
              ? "CREW"
              : "STUDENT";
      // Leave Viewer before assigning any capability; the database enforces exclusivity too.
      await ensureNameFallbackForRole(tx, target.id, role, {
        skipLock: true,
      });
      if (value.crew && target.crewStatus == null) {
        await assertFeatureEnabled(tx, "CREW");
        await requireSchoolParticipation(tx, target.id);
      }
      if (
        (value.tutee && !target.tuteeMember) ||
        (value.translator && !target.canTranslate)
      ) {
        await requireSchoolParticipation(tx, target.id);
      }
      const tutorChanged = accountMembership(target).tutor !== value.tutor;
      const deferSelfDemotion =
        target.id === actor.id && !["ADMIN", "HEAD"].includes(role);
      const changeTutorAccess = async () => {
        const caller = createRegisteredCaller<
          TCtx,
          {
            admin: {
              setUserCanTutor: (args: {
                userId: string;
                canTutor: boolean;
              }) => Promise<unknown>;
            };
          }
        >({ ...ctx, db: ctx.db }, databaseScope);
        await caller.admin.setUserCanTutor({
          userId: target.id,
          canTutor: value.tutor,
        });
      };
      // Finish dependent writes while the self-editing Admin still has authority.
      // The final rank and badge changes remain one atomic transaction.
      if (deferSelfDemotion && tutorChanged) await changeTutorAccess();
      await tx.user.update({
        where: { id: target.id },
        data: {
          role,
          tuteeMember: value.tutee,
          tutorAccessRevoked: !value.tutor,
          canTranslate: value.translator,
          crewStatus: value.crew ? (target.crewStatus ?? "ACTIVE") : null,
        },
      });
      if (!deferSelfDemotion && tutorChanged) await changeTutorAccess();
      if (target.role !== role)
        await reconcileManagementReviewNotifications(tx);
      await recordAudit(
        {
          userId: ctx.session.user.id,
          userName: actor.name ?? actor.username ?? ctx.session.user.name,
          role: actor.role,
          operation: "admin.setMemberships",
          action: `Updated memberships for ${target.name ?? target.email}`,
          entity: "User",
          entityId: target.id,
          before: target,
          after: {
            id: target.id,
            role,
            tuteeMember: value.tutee,
            tutorAccessRevoked: !value.tutor,
            canTranslate: value.translator,
            crewStatus: value.crew ? (target.crewStatus ?? "ACTIVE") : null,
          },
          reason: input.reason,
        },
        tx,
      );
      return { ok: true };
    }),
  );
}

/**
 * Transfer leadership (HEAD only). Demotes the current head to ADMIN and promotes the target
 * (an ADMIN or COORDINATOR) to HEAD, in one transaction — so there is always exactly one head
 * and the head can't accidentally leave the program leaderless.
 */
export async function transferHead(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: { userId: string; confirmPassword: string },
) {
  await inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:leadership");
    await lockAccountProfilesWithActors(tx, [actorSession.id, input.userId]);
    const actor = await activeManagementActor(tx, actorSession.id, true, {
      prelocked: true,
      includePasswordHash: true,
    });
    await requireManagementPassword(actor, input.confirmPassword);
    if (input.userId === actorSession.id) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "You are already the head.",
      });
    }
    const liveTarget = await tx.user.findUnique({
      where: { id: input.userId },
    });
    if (!liveTarget) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "User not found.",
      });
    }
    if (
      liveTarget.suspendedAt ||
      liveTarget.mergedIntoId ||
      liveTarget.recoveryVoidedAt
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Leadership target changed. Review the current profile.",
      });
    }
    if (!["ADMIN", "COORDINATOR"].includes(liveTarget.role)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Leadership can only pass to an admin or coordinator.",
      });
    }
    await ensureNameFallbackForRole(tx, actorSession.id, "ADMIN", {
      skipLock: true,
    });
    await ensureNameFallbackForRole(tx, liveTarget.id, "HEAD", {
      skipLock: true,
    });
    const demoted = await tx.user.updateMany({
      where: { id: actorSession.id, role: "HEAD" },
      data: { role: "ADMIN" },
    });
    if (demoted.count !== 1) staleConflict();
    await tx.user.update({
      where: { id: liveTarget.id },
      data: { role: "HEAD" },
    });
    await reconcileManagementReviewNotifications(tx);
    await recordAudit(
      {
        userId: actor.id,
        userName: actor.name ?? actor.username ?? actorSession.name,
        role: actor.role,
        operation: "admin.transferHead",
        action: `Transferred head leadership to ${liveTarget.name ?? liveTarget.email}`,
        entity: "User",
        entityId: liveTarget.id,
      },
      tx,
    );
  });
  if (
    !deferUntilCommit(async () => {
      invalidateHomeCache();
    })
  ) {
    invalidateHomeCache();
  }
  return { ok: true };
}

/** Assign (or unassign) a user as a translator — grants access to the /localization editor. */
export async function setUserCanTranslate(
  db: DomainDb,
  actorId: string,
  input: {
    userId: string;
    canTranslate: boolean;
    expectedProfileVersion?: number;
  },
) {
  return inTransaction(db, async (tx) => {
    // Canonical two-phase lock order matching setUserRole/approval.decide so neither
    // leadership transfers nor self-modification can race or deadlock on User rows.
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:leadership");
    await lockAccountProfilesWithActors(tx, [input.userId], [actorId]);
    const actor = await activeManagementActor(tx, actorId, false, {
      prelocked: true,
    });
    const target =
      input.expectedProfileVersion !== undefined
        ? await tx.user.findUnique({
            where: { id: input.userId },
            select: {
              id: true,
              role: true,
              canTranslate: true,
              profileVersion: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
              suspendedAt: true,
            },
          })
        : await orNullOnNotFound(
            tx.user.findUniqueOrThrow({
              where: { id: input.userId },
              select: {
                id: true,
                role: true,
                canTranslate: true,
                profileVersion: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
                suspendedAt: true,
              },
            }),
          );
    if (
      input.expectedProfileVersion !== undefined &&
      target?.profileVersion !== input.expectedProfileVersion
    ) {
      staleConflict();
    }
    if (!target) {
      throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
    }
    assertCanMutateTargetUser({
      actorRole: actor.role,
      targetRole: target.role,
      action: "modify translator access for",
    });
    if (target.mergedIntoId || target.recoveryVoidedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Retired or voided accounts cannot be modified.",
      });
    }
    if (target.suspendedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Suspended accounts cannot change translator access. Reinstate the account first.",
      });
    }
    if (target.role === "VIEWER" && input.canTranslate)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Viewer cannot be a Translator.",
      });
    if (input.canTranslate && !target.canTranslate) {
      await requireSchoolParticipation(tx, target.id);
    }
    return tx.user.update({
      where: { id: input.userId },
      data: { canTranslate: input.canTranslate },
      select: { id: true, canTranslate: true },
    });
  });
}

/** Suspend a suspicious viewer (VIEWER) account: blocks access until reinstated; the user is
 *  notified and can appeal. Scoped to viewer accounts so it can't lock out staff. */
export function suspendUser(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: {
    userId: string;
    reason?: string;
    expectedProfileVersion?: number;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:leadership");
    await lockAccountProfilesWithActors(tx, [input.userId], [actorSession.id]);
    const actor = await activeManagementActor(tx, actorSession.id, false, {
      prelocked: true,
    });
    const target =
      input.expectedProfileVersion !== undefined
        ? await tx.user.findUnique({
            where: { id: input.userId },
            select: {
              id: true,
              role: true,
              name: true,
              profileVersion: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
            },
          })
        : await orNullOnNotFound(
            tx.user.findUniqueOrThrow({
              where: { id: input.userId },
              select: {
                id: true,
                role: true,
                name: true,
                profileVersion: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
              },
            }),
          );
    if (target?.mergedIntoId || target?.recoveryVoidedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Cannot suspend a retired or recovery-voided account.",
      });
    }
    if (
      input.expectedProfileVersion !== undefined &&
      target?.profileVersion !== input.expectedProfileVersion
    ) {
      staleConflict();
    }
    if (!target) {
      throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
    }
    if (target.role !== "VIEWER") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Only Viewer accounts can be suspended.",
      });
    }
    await tx.user.update({
      where: { id: target.id },
      data: {
        suspendedAt: new Date(),
        suspendedReason: input.reason?.trim() ? input.reason.trim() : null,
        // The DB trigger assigns OLD + 1 when the timestamp changes; the
        // explicit increment also fences a same-millisecond reason edit.
        refreshAuthorityRevision: { increment: 1 },
      },
    });
    await notifyUsers(
      [target.id],
      {
        ...notificationInAppEvent("account_suspended", undefined, {
          en: "Your viewer access is suspended. You can submit an appeal.",
          zh: "你的观察员权限已暂停，你可以提交申诉。",
        }),
        title: "Account suspended",
        body: "Your account access was suspended pending review. You can submit an appeal.",
        link: "/suspended",
      },
      tx,
    );
    await recordAudit(
      {
        userId: actorSession.id,
        userName: actor.name ?? actor.username ?? actorSession.name,
        role: actor.role,
        action: `Suspended viewer ${target.name ?? target.id}`,
        entity: "User",
        entityId: target.id,
        reason: input.reason?.trim() ? input.reason.trim() : undefined,
      },
      tx,
    );
    return { ok: true };
  });
}

/** Reinstate a suspended account (clears suspension, approves any pending appeal). */
export function reinstateUser(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: {
    userId: string;
    reason?: string;
    expectedProfileVersion?: number;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:leadership");
    await lockAccountProfilesWithActors(tx, [input.userId], [actorSession.id]);
    const actor = await activeManagementActor(tx, actorSession.id, false, {
      prelocked: true,
    });
    const target =
      input.expectedProfileVersion !== undefined
        ? await tx.user.findUnique({
            where: { id: input.userId },
            select: {
              id: true,
              profileVersion: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
            },
          })
        : await orNullOnNotFound(
            tx.user.findUniqueOrThrow({
              where: { id: input.userId },
              select: {
                id: true,
                profileVersion: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
              },
            }),
          );
    if (target?.mergedIntoId || target?.recoveryVoidedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Cannot reinstate a retired or recovery-voided account.",
      });
    }
    if (
      input.expectedProfileVersion !== undefined &&
      target?.profileVersion !== input.expectedProfileVersion
    ) {
      staleConflict();
    }
    if (!target) {
      throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
    }
    await tx.user.update({
      where: { id: input.userId },
      data: { suspendedAt: null, suspendedReason: null },
    });
    await tx.accountAppeal.updateMany({
      where: { userId: input.userId, state: "PENDING" },
      data: {
        state: "APPROVED",
        decidedByName: actor.name ?? actor.username ?? actorSession.name,
        decidedAt: new Date(),
      },
    });
    await notifyUsers(
      [input.userId],
      {
        ...notificationInAppEvent("account_reinstated", undefined, {
          en: "Your account is active again.",
          zh: "你的账号已恢复使用。",
        }),
        title: "Account reinstated",
        body: "Your account access has been restored.",
        link: "/",
      },
      tx,
    );
    await recordAudit(
      {
        userId: actorSession.id,
        userName: actor.name ?? actor.username ?? actorSession.name,
        role: actor.role,
        action: "Reinstated a suspended account",
        entity: "User",
        entityId: input.userId,
        reason: input.reason,
      },
      tx,
    );
    return { ok: true };
  });
}

/** Decide an appeal: APPROVE reinstates the account; DENY keeps it suspended. User notified. */
export async function decideAppeal(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: z.infer<typeof accountAppealDecisionInput>,
) {
  const review = parseAccountAppealDecisionReview(input);
  return inTransaction(db, async (tx) => {
    // Canonical lock sequence inside lockAccountAppealDecisionReview:
    // username-namespace -> program:leadership -> account-profile:${target.userId}
    // -> sorted [target.userId, actorId] User locks -> AccountAppeal FOR UPDATE.
    const { appeal, account } = await lockAccountAppealDecisionReview(
      tx,
      review,
      actorSession.id,
    );
    await activeManagementActor(tx, actorSession.id, false, {
      prelocked: true,
    });
    // Approval reconciles legacy duplicate requests at the account boundary,
    // preserving each original and every already-terminal historical decision.
    const coResolvedAppealIds =
      input.action === "APPROVE"
        ? (
            await tx.accountAppeal.findMany({
              where: { userId: appeal.userId, state: "PENDING" },
              orderBy: { id: "asc" },
              select: { id: true },
            })
          ).map((row) => row.id)
        : [appeal.id];
    if (!coResolvedAppealIds.includes(appeal.id))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This appeal is already decided.",
      });
    const accessRestored = input.action === "APPROVE" && !!account.suspendedAt;
    const decided = await tx.accountAppeal.updateMany({
      where: {
        id: { in: coResolvedAppealIds },
        userId: appeal.userId,
        state: "PENDING",
      },
      data: {
        state: input.action === "APPROVE" ? "APPROVED" : "DENIED",
        decidedByName: actorSession.name,
        decidedAt: new Date(),
      },
    });
    if (decided.count !== coResolvedAppealIds.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This appeal is already decided.",
      });
    if (accessRestored) {
      await tx.user.update({
        where: { id: appeal.userId },
        data: { suspendedAt: null, suspendedReason: null },
      });
    }
    const submittedOn = programDateKey(
      appeal.createdAt,
      await getProgramTimeZone(tx),
    );
    const detail =
      input.action === "DENY"
        ? {
            en: `Your appeal from ${submittedOn} was declined. Your account stays suspended.`,
            zh: `你 ${submittedOn} 提交的申诉未通过，账号仍处于暂停状态。`,
          }
        : accessRestored
          ? {
              en: `Your appeal from ${submittedOn} was approved with all pending account appeals. Your account is active again.`,
              zh: `你 ${submittedOn} 提交的申诉及其他待处理账号申诉均已通过，账号已恢复使用。`,
            }
          : {
              en: `Your appeal from ${submittedOn} was approved with all pending account appeals. Your account was already active and access did not change.`,
              zh: `你 ${submittedOn} 提交的申诉及其他待处理账号申诉均已通过；你的账号原本已正常，权限未更改。`,
            };
    await notifyUsers(
      [appeal.userId],
      {
        title:
          input.action === "APPROVE" ? "Appeal approved" : "Appeal declined",
        ...notificationInAppEvent(
          input.action === "APPROVE"
            ? "account_appeal_approved"
            : "account_appeal_declined",
          undefined,
          detail,
        ),
        body:
          input.action === "APPROVE"
            ? accessRestored
              ? "All pending account appeals were approved and account access was restored."
              : "All pending account appeals were approved. Your account was already active; access was unchanged."
            : "Your appeal was declined; your account stays suspended.",
        link: input.action === "APPROVE" ? "/" : "/suspended",
      },
      tx,
    );
    await recordAudit(
      {
        userId: actorSession.id,
        userName: actorSession.name,
        action: `${input.action === "APPROVE" ? "Approved" : "Denied"} an account appeal`,
        entity: "AccountAppeal",
        entityId: appeal.id,
        effects: { coResolvedAppealIds, accessRestored },
      },
      tx,
    );
    return { ok: true, coResolvedAppealIds, accessRestored };
  });
}

/**
 * Let an admin/coordinator also tutor: link the user to an (active) Tutor record so they get
 * a tutor area. Re-enables an existing linked/email-matched tutor, or creates one from their
 * name. Disabling revokes tutor access and archives the tutor, retaining the linked identity
 * and history. Re-enabling reactivates the same linked record.
 */
export async function setUserCanTutor(
  db: DomainDb,
  actorId: string,
  input: {
    userId: string;
    canTutor: boolean;
    expectedProfileVersion?: number;
  },
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: program:period (disabling tutoring requeues active-term tutees)
    // -> username-namespace -> account-profile:${targetId} -> sorted User rows.
    await lockEntity(tx, "program:period");
    await lockAccountProfilesWithActors(tx, [input.userId], [actorId]);
    const actor = await activeManagementActor(tx, actorId, false, {
      prelocked: true,
    });
    const user =
      input.expectedProfileVersion !== undefined
        ? await tx.user.findUnique({
            where: { id: input.userId },
            select: {
              id: true,
              name: true,
              firstName: true,
              lastName: true,
              legacyName: true,
              email: true,
              tutorId: true,
              role: true,
              username: true,
              profileVersion: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
              suspendedAt: true,
            },
          })
        : await orNullOnNotFound(
            tx.user.findUniqueOrThrow({
              where: { id: input.userId },
              select: {
                id: true,
                name: true,
                firstName: true,
                lastName: true,
                legacyName: true,
                email: true,
                tutorId: true,
                role: true,
                username: true,
                profileVersion: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
                suspendedAt: true,
              },
            }),
          );
    if (
      input.expectedProfileVersion !== undefined &&
      user?.profileVersion !== input.expectedProfileVersion
    ) {
      staleConflict();
    }
    if (!user) {
      throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
    }
    assertCanMutateTargetUser({
      actorRole: actor.role,
      targetRole: user.role,
      action: "modify tutor access for",
    });
    if (user.mergedIntoId || user.recoveryVoidedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Retired or voided accounts cannot be modified.",
      });
    }
    if (user.suspendedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Suspended accounts cannot change tutor access. Reinstate the account first.",
      });
    }

    if (input.canTutor) await requireSchoolParticipation(tx, user.id);
    if (user.role === "VIEWER" && input.canTutor)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Viewer cannot be a Tutor.",
      });
    if (!input.canTutor) {
      // Acquire scheduling/participant locks in canonical DAG order
      // (planned-room-schedule -> session-planning -> tutor:<id> -> sorted tutee:*)
      // BEFORE updating Tutor so we never invert Tutor UPDATE -> session-planning.
      const requeueScope = user.tutorId
        ? await lockTutorActiveTermRequeue(tx, user.tutorId)
        : null;
      await tx.user.update({
        where: { id: user.id },
        data: { tutorAccessRevoked: true },
      });
      // Archive the tutor but KEEP the link, so the account keeps its other attributes
      // (username, class, history) and the toggle is cleanly reversible. Re-enabling
      // reactivates the same record. (Tutor-area access is denied while ARCHIVED — see the
      // gate in (tutor)/layout.tsx.)
      if (user.tutorId && requeueScope) {
        await tx.tutor.update({
          where: { id: user.tutorId },
          data: { status: "ARCHIVED" },
        });
        // Don't strand their tutees — re-queue them for reassignment (the chain's inverse).
        await executeTutorActiveTermRequeue(tx, requeueScope);
      }
      return { ok: true, linked: false };
    }

    // Enabling: reuse the already-linked tutor, else an unowned/same-owner email-matched
    // tutor (enforcing the same ownership & consolidation boundaries as resolveTutorLink),
    // else create a fresh one from the user's display name.
    const normalizedEmail =
      typeof user.email === "string" && user.email.trim().length > 0
        ? user.email.trim().toLowerCase()
        : null;
    let existing: { id: string } | null = user.tutorId
      ? await tx.tutor.findUnique({
          where: { id: user.tutorId },
          select: { id: true },
        })
      : null;
    if (!existing && normalizedEmail) {
      const emailMatches = await tx.tutor.findMany({
        where: {
          email: { equals: normalizedEmail, mode: "insensitive" },
        },
        select: {
          id: true,
          user: { select: { id: true } },
          retainedOwner: { select: { userId: true } },
        },
      });
      if (emailMatches.length > 1) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Multiple tutor records match this email. Review or combine records before enabling tutoring.",
        });
      }
      const emailMatched = emailMatches[0];
      if (emailMatched) {
        const blocker = await checkTutorEmailClaim(tx, user.id, emailMatched);
        if (blocker === "SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT") {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This account and tutor record have different school service-hours identifiers. Resolve their school-hours account mapping before enabling tutoring.",
          });
        }
        if (blocker) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "An existing tutor record with this email belongs to another owner or an active consolidation. Review or combine records before enabling tutoring.",
          });
        }
        existing = { id: emailMatched.id };
      }
    }

    let tutorId: string;
    if (existing) {
      await requireParticipantSourceParticipation(tx, "TUTOR", existing.id);
      await preserveHistoricalAcademics(tx, "TUTOR", existing.id);
      await tx.tutor.update({
        where: { id: existing.id },
        data: { status: "ACTIVE" },
      });
      tutorId = existing.id;
    } else {
      // Split only a legacy string for a username suggestion. Explicit identity
      // fields are mirrored by updateAccountProfile below.
      const { firstName, lastName } = user.firstName
        ? { firstName: user.firstName, lastName: user.lastName ?? "" }
        : splitDisplayName(user.legacyName ?? user.name ?? user.email);
      const englishName = user.name ?? user.email;
      const usernameBase = lastName
        ? defaultUsername(firstName, lastName)
        : firstName;
      const username = await canonicalUsername(tx, usernameBase, {
        excludeUserId: user.id,
        userUsername: user.username,
      });
      const created = await tx.tutor.create({
        data: {
          firstName: user.firstName,
          lastName: user.lastName,
          englishName,
          username,
          email: normalizedEmail,
          status: "ACTIVE",
        },
        select: { id: true },
      });
      tutorId = created.id;
    }
    await tx.user.update({
      where: { id: user.id },
      data: { tutorId, tutorAccessRevoked: false },
    });
    await initializeAccountAcademics(tx, user.id, { skipLock: true });
    await updateAccountProfile(tx, user.id, {}, { skipLock: true });
    // Guarantee the account carries a username (mirrors the linked tutor if it had none).
    await ensureUserUsername(user.id, tx, { skipLock: true });
    return { ok: true, linked: true };
  });
}

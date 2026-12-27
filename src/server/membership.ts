import { requireSchoolParticipation } from "./school-departure";
import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { executionParticipantId } from "./participant-execution";
import { assertFeatureEnabled } from "./program/features";
import { lockAccountProfile } from "~/server/account-profile";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { requireAcademicConfirmation } from "~/server/academics";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { TUTOR_REENTRY_POLICY_REQUIRED_ERROR } from "~/lib/policy-evidence";
import { TRPCError } from "@trpc/server";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import {
  managementReviewSourceLink,
  notifyAdmins,
  notifyUsers,
} from "./notifications/create";
import { recordAudit } from "./audit/log";
import { withRecoveryDeliverySource } from "./recovery/delivery-effects";

import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { optOutCooldownMs } from "~/lib/program-timing";

type Member = { kind: "tutor" | "crew"; id: string };
type RequestKind = "OPT_OUT" | "REENTRY";
type Actor = { id: string; name?: string | null };
const COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

function isPrismaNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; cause?: unknown };
  if (record.code === "P2025") return true;
  return isPrismaNotFound(record.cause);
}

async function findOrNull<T>(query: Promise<T>): Promise<T | null> {
  try {
    return await query;
  } catch (error) {
    if (isPrismaNotFound(error)) return null;
    throw error;
  }
}

async function findMembershipRequest(
  tx: TransactionDb,
  kind: Member["kind"],
  requestId: string,
) {
  const row =
    kind === "tutor"
      ? typeof tx.tutorStatusRequest.findUnique === "function"
        ? await tx.tutorStatusRequest.findUnique({ where: { id: requestId } })
        : await findOrNull(
            tx.tutorStatusRequest.findUniqueOrThrow({
              where: { id: requestId },
            }),
          )
      : typeof tx.crewStatusRequest.findUnique === "function"
        ? await tx.crewStatusRequest.findUnique({ where: { id: requestId } })
        : await findOrNull(
            tx.crewStatusRequest.findUniqueOrThrow({
              where: { id: requestId },
            }),
          );
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Membership request not found.",
    });
  }
  return row;
}

/** One lock namespace covers submission, recall and review. The row lock also serializes
 * direct roster status edits; authorization middleware alone is not a fresh state check. */
async function lockMember(tx: TransactionDb, member: Member) {
  await lockEntity(tx, `membership:${member.kind}:${member.id}`);
  if (member.kind === "tutor") {
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${member.id} FOR UPDATE`;
    const row =
      typeof tx.tutor.findUnique === "function"
        ? await tx.tutor.findUnique({ where: { id: member.id } })
        : await findOrNull(
            tx.tutor.findUniqueOrThrow({ where: { id: member.id } }),
          );
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutor not found.",
      });
    }
    return {
      status: row.status,
      name: row.englishName,
      role: null as string | null,
      suspendedAt: null as Date | null,
      mergedIntoId: null as string | null,
      recoveryVoidedAt: null as Date | null,
    };
  }
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${member.id} FOR UPDATE`;
  const row = await findOrNull(
    tx.user.findUniqueOrThrow({ where: { id: member.id } }),
  );
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Account not found.",
    });
  }
  return {
    status: row.crewStatus,
    name: row.name ?? "Crew member",
    role: row.role,
    suspendedAt: row.suspendedAt,
    mergedIntoId: row.mergedIntoId,
    recoveryVoidedAt: row.recoveryVoidedAt,
  };
}

/** Share decideMembership's canonical lock order (program:period -> username-namespace ->
 * sorted account-profile:* -> optional policy:tutor-policy -> lockMember) so self-service
 * writes never deadlock with review, profile updates, or concurrent ownership transfers. */
async function lockAndVerifySelfMember(
  tx: TransactionDb,
  member: Member,
  options?: { requireTutorPolicy?: boolean; actorUserId?: string },
) {
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  if (member.kind === "crew") await assertFeatureEnabled(tx, "CREW");
  const initialOwner =
    member.kind === "crew"
      ? null
      : await tx.user.findUnique({
          where: { tutorId: member.id },
          select: { id: true },
        });
  const ownerId = member.kind === "crew" ? member.id : initialOwner?.id;
  const profileLockIds = [
    ...new Set(
      [ownerId, options?.actorUserId].filter((id): id is string => Boolean(id)),
    ),
  ].sort();
  if (profileLockIds.length === 1) {
    await lockAccountProfile(tx, profileLockIds[0]!);
  } else if (profileLockIds.length > 1) {
    for (const id of profileLockIds) {
      await lockEntity(tx, `account-profile:${id}`);
    }
    for (const id of profileLockIds) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
    }
  }
  if (member.kind === "tutor" && options?.requireTutorPolicy) {
    await lockPolicy(tx, "tutor-policy");
  }
  const current = await lockMember(tx, member);
  if (member.kind === "crew") {
    if (
      (options?.actorUserId && member.id !== options.actorUserId) ||
      current.role === "VIEWER" ||
      current.suspendedAt ||
      current.mergedIntoId ||
      current.recoveryVoidedAt
    ) {
      throw new TRPCError({ code: "FORBIDDEN" });
    }
    await requireSchoolParticipation(tx, member.id);
    return current;
  }
  const owner = await tx.user.findUnique({
    where: { tutorId: member.id },
    select: {
      id: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      tutorAccessRevoked: true,
    },
  });
  if (
    !owner ||
    owner.id !== ownerId ||
    (options?.actorUserId && owner.id !== options.actorUserId) ||
    owner.role === "VIEWER" ||
    owner.suspendedAt ||
    owner.mergedIntoId ||
    owner.recoveryVoidedAt ||
    owner.tutorAccessRevoked
  ) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }
  await requireSchoolParticipation(tx, owner.id);
  if (options?.requireTutorPolicy) {
    await requirePolicy(tx, owner.id, "tutor-policy");
  }
  return current;
}

/** Keep existing duplicate requests as evidence, but prevent any new duplicate through the API. */
export async function requestMembership(
  db: DomainDb,
  member: Member,
  kind: RequestKind,
  reason?: string,
  actorUserId?: string,
) {
  return inTransaction(db, async (tx) => {
    const current = await lockAndVerifySelfMember(tx, member, {
      requireTutorPolicy: member.kind === "tutor" && kind === "REENTRY",
      actorUserId,
    });
    if (current.status !== (kind === "OPT_OUT" ? "ACTIVE" : "OPTED_OUT")) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          kind === "OPT_OUT"
            ? "Only active members can opt out."
            : "Only opted-out members can request reentry.",
      });
    }
    const pending =
      member.kind === "tutor"
        ? await tx.tutorStatusRequest.findFirst({
            where: { tutorId: member.id, state: "PENDING" },
          })
        : await tx.crewStatusRequest.findFirst({
            where: { userId: member.id, state: "PENDING" },
          });
    if (pending)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "You already have an open request.",
      });
    const timing =
      kind === "OPT_OUT" ? await getProgramTimingSettings(tx) : null;
    const cooldownMs =
      kind === "OPT_OUT"
        ? timing
          ? optOutCooldownMs(timing.optOutCooldownDays)
          : COOLDOWN_MS
        : 0;
    const eligibleAt =
      kind === "OPT_OUT" ? new Date(Date.now() + cooldownMs) : null;
    const cooldownActive = kind === "OPT_OUT" && cooldownMs > 0;
    const trimmedReason = reason?.trim() ?? "";
    const data = {
      kind,
      eligibleAt,
      reason: trimmedReason.length > 0 ? trimmedReason : null,
    };
    const request =
      member.kind === "tutor"
        ? await tx.tutorStatusRequest.create({
            data: { tutorId: member.id, ...data },
          })
        : await tx.crewStatusRequest.create({
            data: { userId: member.id, ...data },
          });
    await withRecoveryDeliverySource(
      tx,
      {
        entity:
          member.kind === "tutor" ? "TutorStatusRequest" : "CrewStatusRequest",
        recordId: request.id,
      },
      () =>
        notifyAdmins(
          {
            title: `${member.kind === "tutor" ? "Tutor" : "Crew"} ${kind === "OPT_OUT" ? "opt-out" : "reentry"} request`,
            ...notificationInAppEvent(
              member.kind === "tutor"
                ? kind === "OPT_OUT"
                  ? "tutor_optout_requested"
                  : "tutor_reentry_requested"
                : kind === "OPT_OUT"
                  ? "crew_optout_requested"
                  : "crew_reentry_requested",
              undefined,
              {
                en: `${current.name} requested ${kind === "OPT_OUT" ? "to opt out" : "to rejoin"} as ${member.kind === "tutor" ? "a tutor" : "a crew member"}.`,
                zh: `${current.name} 申请${kind === "OPT_OUT" ? "退出" : "重新加入"}${member.kind === "tutor" ? "辅导伙伴" : "巡查队"}。`,
              },
            ),
            body: `${current.name} asked ${kind === "OPT_OUT" ? "to opt out (review after the cooldown)" : "to rejoin"}.`,
            link: managementReviewSourceLink(
              member.kind === "tutor"
                ? "TutorStatusRequest"
                : "CrewStatusRequest",
              request.id,
            ),
          },
          undefined,
          tx,
        ),
    );
    return { ok: true, id: request.id, eligibleAt, cooldownActive };
  });
}

/** A recall can only transition a still-pending request; an approved decision is immutable. */
export async function recallMembership(
  db: DomainDb,
  member: Member,
  requestId?: string,
  actorUserId?: string,
) {
  return inTransaction(db, async (tx) => {
    await lockAndVerifySelfMember(tx, member, { actorUserId });
    const request =
      member.kind === "tutor"
        ? await tx.tutorStatusRequest.findFirst({
            where: { id: requestId, tutorId: member.id, state: "PENDING" },
          })
        : await tx.crewStatusRequest.findFirst({
            where: { userId: member.id, kind: "OPT_OUT", state: "PENDING" },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          });
    if (!request)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "No open request to recall.",
      });
    const changed =
      member.kind === "tutor"
        ? await tx.tutorStatusRequest.updateMany({
            where: { id: request.id, state: "PENDING" },
            data: {
              state: "RECALLED",
              resolvedAt: new Date(),
              resolvedByName: "self",
            },
          })
        : await tx.crewStatusRequest.updateMany({
            where: { id: request.id, state: "PENDING" },
            data: {
              state: "RECALLED",
              decidedAt: new Date(),
              decidedByName: "self",
            },
          });
    if (!changed.count)
      throw new TRPCError({
        code: "CONFLICT",
        message: "This request is already resolved.",
      });
    return { ok: true };
  });
}

/** Membership, decision, notification and audit are one transaction, including when invoked
 * inside coordinator approval. Re-queueing students remains the existing explicit staff action. */
export async function decideMembership(
  db: DomainDb,
  kind: Member["kind"],
  requestId: string,
  approve: boolean,
  actor: Actor,
) {
  return inTransaction(db, async (tx) => {
    const initial = await findMembershipRequest(tx, kind, requestId);
    const member: Member = {
      kind,
      id: "tutorId" in initial ? initial.tutorId : initial.userId,
    };
    const work = async () => {
      // Reentry checks and the membership transition share rollover/account lock ordering.
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      if (kind === "crew") await assertFeatureEnabled(tx, "CREW");
      const initialOwner =
        member.kind === "crew"
          ? null
          : await tx.user.findUnique({
              where: { tutorId: member.id },
              select: { id: true },
            });
      const ownerId = member.kind === "crew" ? member.id : initialOwner?.id;
      if (ownerId) await lockEntity(tx, `account-profile:${ownerId}`);
      const userLockIds = [
        ...new Set([...(ownerId ? [ownerId] : []), actor.id]),
      ].sort();
      for (const id of userLockIds) {
        if (id === ownerId) {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
        } else {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
        }
      }
      if (kind === "tutor" && approve && initial.kind === "REENTRY") {
        await lockPolicy(tx, "tutor-policy");
      }
      const current = await lockMember(tx, member);
      const liveActor = await tx.user.findUnique({
        where: { id: actor.id },
        select: {
          name: true,
          username: true,
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (
        !liveActor ||
        !["HEAD", "ADMIN"].includes(liveActor.role) ||
        liveActor.suspendedAt ||
        liveActor.mergedIntoId ||
        liveActor.recoveryVoidedAt
      ) {
        throw new TRPCError({ code: "FORBIDDEN" });
      }
      const actorName =
        liveActor.name !== undefined || liveActor.username !== undefined
          ? (liveActor.name ?? liveActor.username ?? null)
          : (actor.name ?? null);
      const freshOwner =
        member.kind === "crew"
          ? null
          : await tx.user.findUnique({
              where: { tutorId: member.id },
              select: {
                id: true,
                role: true,
                suspendedAt: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
                tutorAccessRevoked: true,
              },
            });
      if (member.kind === "tutor" && freshOwner?.id !== ownerId) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Tutor account ownership changed while your request was being processed. Refresh and try again.",
        });
      }
      if (
        current.mergedIntoId ||
        current.recoveryVoidedAt ||
        freshOwner?.mergedIntoId ||
        freshOwner?.recoveryVoidedAt
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Cannot modify membership for a retired or recovery-voided account.",
        });
      }
      const request = await findMembershipRequest(tx, kind, requestId);
      if (request.state !== "PENDING")
        throw new TRPCError({
          code: "CONFLICT",
          message: "This request is already resolved.",
        });
      if (
        approve &&
        request.kind === "OPT_OUT" &&
        ((kind === "tutor" && !request.eligibleAt) ||
          (request.eligibleAt && request.eligibleAt > new Date()))
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The opt-out cooldown hasn't elapsed yet.",
        });
      }
      // A historical pending request cannot reverse a later manual archive or membership change.
      if (
        approve &&
        current.status !== (request.kind === "OPT_OUT" ? "ACTIVE" : "OPTED_OUT")
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Membership changed since this request. Decline it and review the current roster.",
        });
      }
      if (approve && request.kind === "REENTRY") {
        if (kind === "crew") {
          if (current.suspendedAt)
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Cannot approve reentry for a suspended account.",
            });
          if (current.role === "VIEWER")
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Cannot approve reentry for a Viewer account.",
            });
          await requireSchoolParticipation(tx, member.id);
          await requireAcademicConfirmation(tx, member.id);
        } else {
          if (freshOwner?.suspendedAt)
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Cannot approve reentry for a suspended account.",
            });
          if (freshOwner?.role === "VIEWER")
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Cannot approve reentry for a Viewer account.",
            });
          if (freshOwner?.tutorAccessRevoked)
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "Tutoring access was revoked. Restore tutoring access before approving reentry.",
            });
          if ((await executionParticipantId(tx, "TUTOR", member.id)) !== member.id)
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This tutor profile was consolidated into another active profile. Review the current roster before approving reentry.",
            });
          await requireParticipantSourceParticipation(tx, "TUTOR", member.id);
          if (freshOwner) {
            await requireSchoolParticipation(tx, freshOwner.id);
            await requirePolicy(tx, freshOwner.id, "tutor-policy", {
              message: TUTOR_REENTRY_POLICY_REQUIRED_ERROR,
            });
            await requireAcademicConfirmation(tx, freshOwner.id);
          }
        }
      }
      const state = approve ? "APPROVED" : "DENIED";
      const changed =
        kind === "tutor"
          ? await tx.tutorStatusRequest.updateMany({
              where: { id: request.id, state: "PENDING" },
              data: {
                state,
                resolvedAt: new Date(),
                resolvedById: actor.id,
                resolvedByName: actorName,
              },
            })
          : await tx.crewStatusRequest.updateMany({
              where: { id: request.id, state: "PENDING" },
              data: { state, decidedAt: new Date(), decidedByName: actorName },
            });
      if (!changed.count)
        throw new TRPCError({
          code: "CONFLICT",
          message: "This request is already resolved.",
        });
      if (approve) {
        const status = request.kind === "OPT_OUT" ? "OPTED_OUT" : "ACTIVE";
        if (kind === "tutor")
          await tx.tutor.update({ where: { id: member.id }, data: { status } });
        else
          await tx.user.update({
            where: { id: member.id },
            data: { crewStatus: status, profileVersion: { increment: 1 } },
          });
      }
      const userId = kind === "crew" ? member.id : freshOwner?.id;
      if (userId)
        await withRecoveryDeliverySource(
          tx,
          {
            entity:
              kind === "tutor" ? "TutorStatusRequest" : "CrewStatusRequest",
            recordId: request.id,
          },
          () =>
            notifyUsers(
              [userId],
              {
                title: approve
                  ? request.kind === "OPT_OUT"
                    ? "Opt-out approved"
                    : "Reentry approved"
                  : "Request declined",
                ...notificationInAppEvent(
                  approve
                    ? request.kind === "OPT_OUT"
                      ? "membership_optout_approved"
                      : "membership_reentry_approved"
                    : "membership_declined",
                  undefined,
                  {
                    en: `Your ${kind === "tutor" ? "tutor" : "crew"} ${request.kind === "OPT_OUT" ? "opt-out" : "reentry"} request was ${approve ? "approved" : "declined"}${approve && request.kind !== "OPT_OUT" ? ". You're active again" : ""}.`,
                    zh: `你的${kind === "tutor" ? "辅导伙伴" : "巡查队"}${request.kind === "OPT_OUT" ? "退出" : "重新加入"}申请${approve ? "已批准" : "未通过"}${approve && request.kind !== "OPT_OUT" ? "，你已恢复参与" : ""}。`,
                  },
                ),
                body: approve
                  ? request.kind === "OPT_OUT"
                    ? "Your opt-out was approved."
                    : "Welcome back — your membership is active again."
                  : "An admin declined your request.",
                link: kind === "tutor" ? "/dashboard" : "/patrol",
              },
              tx,
            ),
        );
      await recordAudit(
        {
          userId: actor.id,
          userName: actorName,
          action: `${approve ? "Approved" : "Denied"} ${kind} ${request.kind} request for ${current.name}`,
          entity: kind === "tutor" ? "TutorStatusRequest" : "CrewStatusRequest",
          entityId: request.id,
        },
        tx,
      );
      return { ok: true };
    };
    if (kind === "tutor") {
      const { withAutomaticRecoveryCheckpoint } =
        await import("~/server/recovery/checkpoint");
      return withAutomaticRecoveryCheckpoint(
        tx,
        { adapter: "PARTICIPANT_TUTOR", sourceId: member.id },
        actor,
        work,
      );
    }
    return work();
  });
}

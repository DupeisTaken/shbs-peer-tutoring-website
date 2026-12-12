import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import type { departureChange } from "~/lib/school-departure";
import { lockUsernameNamespace } from "./auth/username-namespace";
import { inTransaction, lockEntity, type DomainDb } from "./transactions";
import { ownedStudentIds } from "./student-ownership";
import { recordAudit } from "./audit/record";
import { preserveHistoricalAcademics } from "./historical-academic-snapshot";
import { withRecoveryDeliverySource } from "./recovery/delivery-effects";
import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { accountHistoryReaderId } from "./account-history";
import {
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "./participant-execution";

/** Shared by intake, restoration and assignment paths, including approval replay. */
export async function requireSchoolParticipation(db: DomainDb, userId: string) {
  const departure = await db.schoolDeparture.findUnique({ where: { userId } });
  if (departure?.reason)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "School departure is confirmed. Ask Head to review your return before participating.",
    });
}

/** Historical ownership is explicit and may contain more than the current student pointer. */
export async function requireStudentSchoolParticipation(
  db: DomainDb,
  tuteeId: string,
) {
  await requireParticipantSourceParticipation(db, "TUTEE", tuteeId);
}

/** One transaction changes access, live enrollment, evidence and notifications.
 * Historical pairings/attendance are never deleted. Other account capabilities are independent. */
export async function changeSchoolDeparture(
  db: DomainDb,
  input: z.infer<typeof departureChange>,
  actorId: string | null,
  source = "HEAD",
  options?: { skipLock?: boolean },
) {
  return inTransaction(db, async (tx) => {
    let lockIds: string[] | null = null;
    if (!options?.skipLock) {
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      const initialReaderId = await accountHistoryReaderId(tx, input.userId);
      lockIds = [
        ...new Set([
          input.userId,
          ...(initialReaderId ? [initialReaderId] : []),
        ]),
      ].sort();
      for (const id of lockIds) await lockEntity(tx, `account-profile:${id}`);
      const rowLockIds = [
        ...new Set([...lockIds, ...(actorId ? [actorId] : [])]),
      ].sort();
      for (const id of rowLockIds) {
        if (lockIds.includes(id)) {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
        } else {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
        }
      }
    }
    const user = await tx.user.findUniqueOrThrow({
      where: { id: input.userId },
      include: {
        schoolDeparture: true,
        tutor: true,
        emails: {
          where: { verifiedAt: { not: null } },
          select: { email: true },
        },
      },
    });
    if (user.recoveryVoidedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Cannot update school departure for a recovery-voided account.",
      });
    }
    const actor = actorId
      ? await tx.user.findUnique({
          where: { id: actorId },
          select: {
            id: true,
            role: true,
            name: true,
            username: true,
            mergedIntoId: true,
            suspendedAt: true,
            recoveryVoidedAt: true,
          },
        })
      : null;
    const previous = user.schoolDeparture;
    if (
      actorId &&
      (!actor ||
        !["ADMIN", "HEAD"].includes(actor.role) ||
        actor.mergedIntoId ||
        actor.suspendedAt ||
        actor.recoveryVoidedAt)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: user.mergedIntoId
          ? "Admin or Head must review the original retired source's factual return."
          : "Only an active Admin or Head may update school departure.",
      });
    }
    if (user.mergedIntoId) {
      if (!actor)
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Admin or Head must review the original retired source's factual return.",
        });
      if (input.action !== "RETURN")
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "A retired source permits only a factual return review; its login and capabilities remain retired.",
        });
    }
    if ((previous?.revision ?? 0) !== input.expectedRevision)
      throw new TRPCError({
        code: "CONFLICT",
        message: "Departure changed. Reload and review the current record.",
      });
    const leaving =
      input.action === "GRADUATED" || input.action === "TRANSFERRED";
    if (!leaving && !previous?.reason)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "There is no confirmed departure to change.",
      });
    if (leaving && user.role === "VIEWER")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "A standalone Viewer already has observer access.",
      });
    const revision = (previous?.revision ?? 0) + 1;
    const now = new Date();
    const reason = leaving
      ? input.action
      : input.action === "RETURN"
        ? null
        : previous!.reason;
    const data = {
      reason,
      revision,
      confirmedAt: now,
      confirmedById: actorId,
      source,
      effectiveAt: leaving ? now : previous?.effectiveAt,
      tutorDerived: previous?.tutorDerived ?? !!user.tutorId,
      // Changing the factual departure never silently restores revoked observation.
      observerRevoked:
        input.action === "REVOKE"
          ? true
          : input.action === "RESTORE"
            ? false
            : (previous?.observerRevoked ?? false),
    };
    await tx.schoolDeparture.upsert({
      where: { userId: user.id },
      create: { userId: user.id, ...data },
      update: data,
    });
    if (leaving) {
      if (user.tutorId) {
        await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${user.tutorId} FOR UPDATE`;
        await tx.tutor.update({
          where: { id: user.tutorId },
          data: { status: input.action as "GRADUATED" | "TRANSFERRED" },
        });
        const links = await tx.pairingTutee.findMany({
          where: { pairing: { tutorId: user.tutorId, term: { active: true } } },
          select: { pairingId: true, tuteeId: true },
        });
        await tx.pairingTutee.deleteMany({
          where: { pairing: { tutorId: user.tutorId, term: { active: true } } },
        });
        await releaseDisbandedPairingReservations(
          tx,
          links.map((l) => l.pairingId),
        );
        const affectedTuteeIds = [...new Set(links.map((l) => l.tuteeId))];
        if (affectedTuteeIds.length > 0) {
          const superseded = await supersededPairingIds(tx);
          // Releasing one departing tutor does not mean a multi-tutor student
          // lost all active-term coverage. Only requeue ACTIVE tutees with no
          // remaining live active-term pairing served by an eligible tutor.
          await tx.tutee.updateMany({
            where: {
              id: { in: affectedTuteeIds },
              status: "ACTIVE",
              pairings: {
                none: {
                  pairing: {
                    ...(superseded.length
                      ? { id: { notIn: superseded } }
                      : {}),
                    term: { active: true },
                    tutor: {
                      status: "ACTIVE",
                      OR: [
                        { user: null },
                        {
                          user: {
                            role: { not: "VIEWER" },
                            tutorAccessRevoked: false,
                            suspendedAt: null,
                            mergedIntoId: null,
                            recoveryVoidedAt: null,
                            OR: [
                              { schoolDeparture: { is: null } },
                              { schoolDeparture: { is: { reason: null } } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
            data: { status: "PENDING" },
          });
        }
        await tx.tutorStatusRequest.updateMany({
          where: { tutorId: user.tutorId, state: "PENDING" },
          data: {
            state: "DENIED",
            resolvedAt: now,
            resolvedById: actorId,
            resolvedByName: "School departure",
          },
        });
      }
      if (user.crewStatus === "ACTIVE") {
        await tx.user.update({
          where: { id: user.id },
          data: { crewStatus: "INACTIVE", profileVersion: { increment: 1 } },
        });
      }
      await tx.crewStatusRequest.updateMany({
        where: { userId: user.id, state: "PENDING" },
        data: {
          state: "DENIED",
          decidedAt: now,
          decidedByName: "School departure",
        },
      });
      const ids = await ownedStudentIds(tx, user.id);
      // Only current-term membership changes. Old pairing rows remain usable as history.
      const studentLinks = await tx.pairingTutee.findMany({
        where: { tuteeId: { in: ids }, pairing: { term: { active: true } } },
        select: { pairingId: true },
      });
      await tx.pairingTutee.deleteMany({
        where: { tuteeId: { in: ids }, pairing: { term: { active: true } } },
      });
      await releaseDisbandedPairingReservations(
        tx,
        studentLinks.map((l) => l.pairingId),
      );
      await tx.tutee.updateMany({
        where: { id: { in: ids }, status: { in: ["ACTIVE", "PENDING"] } },
        data: { status: "INACTIVE" },
      });
      const verifiedEmails = [
        ...new Set([user.email, ...user.emails.map((address) => address.email)]),
      ];
      const surveys = await tx.studentSurvey.findMany({
        where: {
          state: "OPEN",
          OR: [{ tuteeId: { in: ids } }, { email: { in: verifiedEmails } }],
        },
        select: { id: true },
      });
      const surveyIds = surveys.map((s) => s.id);
      if (surveyIds.length > 0) {
        await tx.studentSurvey.updateMany({
          where: { id: { in: surveyIds } },
          data: { state: "ABORTED", resolvedAt: now },
        });
        await tx.studentSignupAppeal.updateMany({
          where: { surveyId: { in: surveyIds }, state: "PENDING" },
          data: {
            state: "REJECTED",
            resolvedAt: now,
            resolvedByUserId: actorId,
          },
        });
      }
      await tx.studentRequestReview.updateMany({
        where: {
          state: "PENDING",
          OR: [
            { surveyId: { in: surveyIds } },
            { legacyTuteeId: { in: ids } },
          ],
        },
        data: { state: "DENIED", resolvedAt: now },
      });
    } else if (
      input.action === "RETURN" &&
      !user.mergedIntoId &&
      user.tutorId &&
      !user.tutorAccessRevoked &&
      ["GRADUATED", "TRANSFERRED"].includes(user.tutor?.status ?? "")
    ) {
      // Return grants no assignments or active participation. The normal activation gate remains.
      await preserveHistoricalAcademics(tx, "TUTOR", user.tutorId);
      await tx.tutor.update({
        where: { id: user.tutorId },
        data: { status: "PENDING" },
      });
    }
    if (user.mergedIntoId) {
      // Invalidate the effective reader's in-flight review without restoring any
      // credential, pointer, membership, assignment or observer capability.
      const readerId = await accountHistoryReaderId(tx, user.id);
      if (readerId) {
        if (lockIds && !lockIds.includes(readerId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Account history ownership changed. Reload and try again.",
          });
        }
        await tx.user.update({
          where: { id: readerId },
          data: { historyAccessRevision: { increment: 1 } },
        });
      }
    }
    const departureEvent = await tx.schoolDepartureEvent.create({
      data: {
        userId: user.id,
        action: input.action,
        actorId,
        source,
        explanation: input.explanation,
        revision,
      },
    });
    await recordAudit(
      {
        userId: actorId,
        userName: actor?.name ?? actor?.username ?? null,
        role: actor?.role,
        operation: "departure.setState",
        action: "School departure: " + input.action,
        entity: "User",
        entityId: user.id,
        before: {
          id: user.id,
          schoolDeparture: previous?.reason ?? null,
          version: previous?.revision ?? 0,
          active: !previous?.reason,
        },
        after: {
          id: user.id,
          schoolDeparture: reason,
          version: revision,
          active: !reason,
        },
        effects: {
          action: input.action,
          source,
          revision,
          observerRevoked: data.observerRevoked,
        },
      },
      tx,
    );
    if (!user.mergedIntoId) {
      await withRecoveryDeliverySource(
        tx,
        { entity: "SchoolDepartureEvent", recordId: departureEvent.id },
        () =>
          tx.notification.create({
            data: {
              userId: user.id,
              title: "School departure updated",
              ...notificationInAppEvent("school_departure_updated", undefined, {
                en: {
                  GRADUATED: "Your school status was updated to graduated.",
                  TRANSFERRED: "Your school status was updated to transferred.",
                  RETURN:
                    "Your return to school was recorded. Check your participation status.",
                  REVOKE: "Your post-departure observer access was removed.",
                  RESTORE: "Your post-departure observer access was restored.",
                }[input.action],
                zh: {
                  GRADUATED: "你的在校状态已更新为已毕业。",
                  TRANSFERRED: "你的在校状态已更新为已转学。",
                  RETURN: "你的返校状态已记录，请查看参与状态。",
                  REVOKE: "你的离校后观察员权限已移除。",
                  RESTORE: "你的离校后观察员权限已恢复。",
                }[input.action],
              }),
              body: input.action,
              link: "/my-account",
            },
          }),
      );
    }
    return { ok: true, revision };
  });
}
import { notificationInAppEvent } from "~/lib/notification-details";

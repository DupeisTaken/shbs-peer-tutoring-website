import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import type { Prisma } from "../../generated/prisma";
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
  executionPairingId,
  executionParticipantId,
  releaseDisbandedPairingReservations,
  requeueStrandedActiveTermTutees,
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
      // Load workflow release helpers lazily so read-only / injected-DB callers
      // importing requireSchoolParticipation never pull in ~/server/db or ~/env.
      const [
        { lockCatalogue },
        { lockApplicationReview, lockStudentRequestReview },
        {
          invalidateSessionPlansForPairings,
          lockSessionPlanning,
          syncContinuationPlanMembership,
        },
        { reconcileTutorContinuations },
        { lockStudentRequestExecution, releaseStudentRequestExecution },
      ] = await Promise.all([
        import("./qualifications"),
        import("./request-review"),
        import("./session-planning"),
        import("./student-continuation-assignment"),
        import("./student-request-execution"),
      ]);
      await lockCatalogue(tx);
      await lockSessionPlanning(tx);
      const activeTerms = await tx.term.findMany({
        where: { active: true },
        select: { id: true },
        orderBy: { id: "asc" },
      });
      const activeTermIds = activeTerms.map((term) => term.id);
      if (user.tutorId) {
        await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${user.tutorId} FOR UPDATE`;
        await tx.tutor.update({
          where: { id: user.tutorId },
          data: { status: input.action as "GRADUATED" | "TRANSFERRED" },
        });
        const activeTutorPairings = activeTermIds.length
          ? await tx.pairing.findMany({
              where: { tutorId: user.tutorId, termId: { in: activeTermIds } },
              select: { id: true },
              orderBy: { id: "asc" },
            })
          : [];
        const activeTutorPairingIds = activeTutorPairings.map((p) => p.id);
        const initialTutorLinks = activeTutorPairingIds.length
          ? await tx.pairingTutee.findMany({
              where: { pairingId: { in: activeTutorPairingIds } },
              select: { pairingId: true, tuteeId: true },
              orderBy: [{ pairingId: "asc" }, { tuteeId: "asc" }],
            })
          : [];
        await reconcileTutorContinuations(tx, user.tutorId, now);
        if (activeTutorPairingIds.length > 0) {
          const unreleasedTutorExecs =
            await tx.studentRequestExecutionAssignment.findMany({
              where: {
                pairingId: { in: activeTutorPairingIds },
                releasedAt: null,
              },
              select: { tuteeId: true, sourceTuteeId: true },
              orderBy: [{ surveyId: "asc" }, { pairingId: "asc" }],
            });
          if (unreleasedTutorExecs.length > 0) {
            await lockStudentRequestExecution(
              tx,
              unreleasedTutorExecs.flatMap((row) => [
                row.sourceTuteeId,
                row.tuteeId,
              ]),
            );
            await tx.studentRequestExecutionAssignment.updateMany({
              where: {
                pairingId: { in: activeTutorPairingIds },
                releasedAt: null,
              },
              data: {
                releasedAt: now,
                revision: { increment: 1 },
              },
            });
          }
          await tx.pairingTutee.deleteMany({
            where: { pairingId: { in: activeTutorPairingIds } },
          });
          await releaseDisbandedPairingReservations(tx, activeTutorPairingIds);
          await invalidateSessionPlansForPairings(
            tx,
            activeTutorPairingIds,
            now,
            { prelockedUsers: true },
          );
        }
        const affectedTuteeIds = [
          ...new Set(initialTutorLinks.map((l) => l.tuteeId)),
        ];
        // Releasing one departing tutor does not mean a multi-tutor student
        // lost all active-term coverage. Only requeue ACTIVE tutees with no
        // remaining live active-term pairing served by an eligible tutor.
        await requeueStrandedActiveTermTutees(tx, affectedTuteeIds);
        await tx.tutorStatusRequest.updateMany({
          where: { tutorId: user.tutorId, state: "PENDING" },
          data: {
            state: "DENIED",
            resolvedAt: now,
            resolvedById: actorId,
            resolvedByName: "School departure",
          },
        });
        const openQualificationApps = await tx.tutorApplication.findMany({
          where: {
            requestedTutorId: user.tutorId,
            type: { not: "INITIAL" },
            status: { in: ["PENDING", "INTERVIEW"] },
          },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        for (const qualApp of openQualificationApps) {
          await lockApplicationReview(tx, qualApp.id);
        }
        if (openQualificationApps.length > 0) {
          await tx.tutorApplication.updateMany({
            where: {
              id: { in: openQualificationApps.map((row) => row.id) },
              status: { in: ["PENDING", "INTERVIEW"] },
            },
            data: {
              status: "REJECTED",
              decidedAt: now,
              decisionComment: "Closed due to school departure.",
              qualificationDecidedById:
                actorId ?? `system:${source.toLowerCase()}`,
              qualificationSnapshot: [],
            },
          });
        }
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
      const verifiedEmails = [
        ...new Set([user.email, ...user.emails.map((address) => address.email)]),
      ];
      const surveys = await tx.studentSurvey.findMany({
        where: {
          state: "OPEN",
          OR: [
            ...(ids.length ? [{ tuteeId: { in: ids } }] : []),
            { email: { in: verifiedEmails } },
          ],
        },
        select: { id: true, tuteeId: true, intakeTermId: true, email: true },
        orderBy: [{ email: "asc" }, { id: "asc" }],
      });
      const surveyIds = surveys.map((s) => s.id);
      const activeTermIdSet = new Set(activeTermIds);
      const syncedBySurvey = new Map<string, Set<string>>();
      for (const survey of surveys) {
        await lockStudentRequestReview(tx, survey);
        await tx.studentSurvey.update({
          where: { id: survey.id },
          data: { state: "ABORTED", resolvedAt: now },
        });
        // Only release active-term execution assignments and upcoming session participation;
        // historical inactive-term execution provenance and PairingTutee rows stay intact.
        if (activeTermIdSet.has(survey.intakeTermId)) {
          const released = await releaseStudentRequestExecution(tx, survey, {
            now,
            unassignedStatus: "INACTIVE",
          });
          if (survey.tuteeId) {
            syncedBySurvey.set(
              survey.id,
              new Set([
                ...released.removedPairingIds,
                ...released.retainedPairingIds,
              ]),
            );
          }
        }
      }
      if (surveyIds.length > 0) {
        await tx.studentSignupAppeal.updateMany({
          where: { surveyId: { in: surveyIds }, state: "PENDING" },
          data: {
            state: "REJECTED",
            resolvedAt: now,
            resolvedByUserId: actorId,
          },
        });
      }
      const continuationWhereOr: Prisma.StudentContinuationAssignmentWhereInput[] =
        [
          ...(ids.length
            ? [{ tuteeId: { in: ids } }, { sourceTuteeId: { in: ids } }]
            : []),
          ...(surveyIds.length ? [{ surveyId: { in: surveyIds } }] : []),
        ];
      const studentContinuations =
        activeTermIds.length && continuationWhereOr.length
          ? await tx.studentContinuationAssignment.findMany({
              where: {
                status: "ASSIGNED",
                targetTermId: { in: activeTermIds },
                OR: continuationWhereOr,
              },
              orderBy: { id: "asc" },
            })
          : [];
      if (studentContinuations.length > 0) {
        await tx.studentContinuationAssignment.updateMany({
          where: { id: { in: studentContinuations.map((row) => row.id) } },
          data: {
            status: "RELEASED",
            reason: "PARTICIPATION_UNAVAILABLE",
            releasedAt: now,
          },
        });
      }
      if (ids.length > 0 && activeTermIds.length > 0) {
        const remainingStudentExecs =
          await tx.studentRequestExecutionAssignment.findMany({
            where: {
              releasedAt: null,
              OR: [{ tuteeId: { in: ids } }, { sourceTuteeId: { in: ids } }],
            },
            select: {
              pairingId: true,
              tuteeId: true,
              sourceTuteeId: true,
            },
            orderBy: [{ surveyId: "asc" }, { pairingId: "asc" }],
          });
        if (remainingStudentExecs.length > 0) {
          const activeExecPairings = await tx.pairing.findMany({
            where: {
              id: {
                in: [
                  ...new Set(remainingStudentExecs.map((row) => row.pairingId)),
                ],
              },
              termId: { in: activeTermIds },
            },
            select: { id: true },
          });
          const activeExecPairingIds = activeExecPairings.map((p) => p.id);
          if (activeExecPairingIds.length > 0) {
            const activeExecPairingSet = new Set(activeExecPairingIds);
            await lockStudentRequestExecution(
              tx,
              remainingStudentExecs
                .filter((row) => activeExecPairingSet.has(row.pairingId))
                .flatMap((row) => [row.sourceTuteeId, row.tuteeId]),
            );
            await tx.studentRequestExecutionAssignment.updateMany({
              where: {
                pairingId: { in: activeExecPairingIds },
                releasedAt: null,
                OR: [{ tuteeId: { in: ids } }, { sourceTuteeId: { in: ids } }],
              },
              data: {
                releasedAt: now,
                revision: { increment: 1 },
              },
            });
          }
        }
      }
      // Only current-term membership changes. Old pairing rows remain usable as history.
      const studentLinks =
        ids.length && activeTermIds.length
          ? await tx.pairingTutee.findMany({
              where: {
                tuteeId: { in: ids },
                pairing: { termId: { in: activeTermIds } },
              },
              select: { pairingId: true, tuteeId: true },
              orderBy: [{ pairingId: "asc" }, { tuteeId: "asc" }],
            })
          : [];
      const syncedStudentPlanKeys = new Set<string>();
      if (studentLinks.length > 0) {
        await tx.pairingTutee.deleteMany({
          where: {
            tuteeId: { in: ids },
            pairing: { termId: { in: activeTermIds } },
          },
        });
        await releaseDisbandedPairingReservations(
          tx,
          studentLinks.map((l) => l.pairingId),
        );
        const tuteeRows = await tx.tutee.findMany({
          where: {
            id: { in: [...new Set(studentLinks.map((l) => l.tuteeId))] },
          },
          select: { id: true, createdAt: true },
        });
        const createdAtByTutee = new Map(
          tuteeRows.map((row) => [row.id, row.createdAt]),
        );
        for (const link of studentLinks) {
          const key = `${link.pairingId}:${link.tuteeId}`;
          syncedStudentPlanKeys.add(key);
          await syncContinuationPlanMembership(
            tx,
            {
              legacySourceTuteeId: link.tuteeId,
              pairingId: link.pairingId,
              tuteeId: link.tuteeId,
              joinedAt: createdAtByTutee.get(link.tuteeId) ?? now,
              releasedAt: now,
            },
            now,
          );
        }
      }
      for (const cont of studentContinuations) {
        if (!cont.targetPairingId) continue;
        const resolvedPairingId = await executionPairingId(
          tx,
          cont.targetPairingId,
        );
        if (syncedBySurvey.get(cont.surveyId)?.has(resolvedPairingId)) continue;
        const resolvedTuteeId = await executionParticipantId(
          tx,
          "TUTEE",
          cont.tuteeId,
        );
        const key = `${resolvedPairingId}:${resolvedTuteeId}`;
        if (syncedStudentPlanKeys.has(key)) continue;
        syncedStudentPlanKeys.add(key);
        await syncContinuationPlanMembership(
          tx,
          {
            assignmentId: cont.id,
            pairingId: resolvedPairingId,
            tuteeId: resolvedTuteeId,
            joinedAt: cont.assignedAt ?? cont.createdAt,
            releasedAt: now,
          },
          now,
        );
      }
      await tx.tutee.updateMany({
        where: { id: { in: ids }, status: { in: ["ACTIVE", "PENDING"] } },
        data: { status: "INACTIVE" },
      });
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

import { lockAccountProfiles } from "~/server/account-profile-lock";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import {
  promoteApplicantToTutorPrelocked,
  resolvePromotionProfileLockIds,
  type PromotionIssuer,
} from "./promote";
import {
  assertRequestProcessable,
  lockApplicationReview,
} from "~/server/request-invalidity";
import { lockUsernameNamespace } from "~/server/auth/username";
import { assertMutableProgramRecords } from "~/server/imported-records";
import {
  releaseDisbandedPairingReservations,
  requeueStrandedActiveTermTutees,
  supersededPairingIds,
} from "~/server/participant-execution";
import { invalidateSessionPlansForPairings } from "~/server/session-planning";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";

/** Resolve every account-profile lock ID needed before reconciling an application
 * (both admission promotion candidates AND promoted/grant tutor owners on revocation). */
export async function resolveApplicationReconcileProfileLockIds(
  tx: TransactionDb,
  applicationId: string,
): Promise<string[]> {
  const ids = new Set<string>(
    await resolvePromotionProfileLockIds(tx, applicationId),
  );
  if (typeof tx.tutorApplication?.findUnique === "function") {
    const appSummary = await tx.tutorApplication.findUnique({
      where: { id: applicationId },
      select: { promotedTutorId: true },
    });
    const grants =
      typeof tx.registrationCode?.findMany === "function"
        ? await tx.registrationCode.findMany({
            where: { applicationId },
            select: { tutorId: true },
          })
        : [];
    const tutorIds = [
      ...new Set([
        ...grants.flatMap((g) => (g.tutorId ? [g.tutorId] : [])),
        ...(appSummary?.promotedTutorId ? [appSummary.promotedTutorId] : []),
      ]),
    ].sort();
    for (const tutorId of tutorIds) {
      if (typeof tx.term?.findFirst === "function") {
        for (const ownerId of await participantOwnerIds(tx, "TUTOR", tutorId)) {
          ids.add(ownerId);
        }
      } else if (typeof tx.user?.findMany === "function") {
        const owners = await tx.user.findMany({
          where: {
            OR: [
              { tutorId },
              { retainedTutorProfiles: { some: { tutorId } } },
            ],
          },
          select: { id: true },
        });
        for (const owner of owners) ids.add(owner.id);
      } else if (typeof tx.user?.findUnique === "function") {
        const owner = await tx.user.findUnique({
          where: { tutorId },
          select: { id: true },
        });
        if (owner?.id) ids.add(owner.id);
      }
    }
  }
  return [...ids].sort();
}

/** Reconcile an application's grant and its inverse in the same transaction as its status. */
export async function reconcileApplication(
  db: DomainDb,
  applicationId: string,
  issuer?: PromotionIssuer,
): Promise<void> {
  await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const prelockedProfileIds = await resolveApplicationReconcileProfileLockIds(
      tx,
      applicationId,
    );
    await lockAccountProfiles(tx, prelockedProfileIds);
    await lockCorrectionAssignments(tx);
    await reconcileApplicationPrelocked(
      tx,
      applicationId,
      prelockedProfileIds,
      issuer,
    );
  });
}

/** Reconcile an application when the caller ALREADY holds canonical global fences
 * (`program:period` -> `username-namespace` -> sorted `account-profile:*` + `User` locks
 * covering `prelockedProfileIds` -> `course-catalogue` -> `planned-room-schedule` ->
 * `session-planning`) before `lockApplicationReview`. */
export async function reconcileApplicationPrelocked(
  db: DomainDb,
  applicationId: string,
  prelockedProfileIds: readonly string[],
  issuer?: PromotionIssuer,
): Promise<void> {
  await inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockApplicationReview(tx, applicationId);
    await lockEntity(tx, `application:${applicationId}`);
    const app = await tx.tutorApplication.findUniqueOrThrow({
      where: { id: applicationId },
    });
    // Additional qualifications never create/revoke membership, registration codes or pairings.
    // Their approval transaction owns concrete grants and immutable decision evidence.
    if (app.type !== "INITIAL") return;
    // A terminal archive decision is historical evidence, never a fresh native
    // admission or revocation receipt when its status is saved again.
    await assertMutableProgramRecords(tx, [
      { entity: "TutorApplication", recordId: applicationId },
    ]);
    assertRequestProcessable(app);
    if (app.status === "ACCEPTED") {
      await promoteApplicantToTutorPrelocked(
        applicationId,
        tx,
        prelockedProfileIds,
        issuer,
      );
      return;
    }
    const grants = await tx.registrationCode.findMany({
      where: { applicationId },
      select: { tutorId: true },
    });
    await tx.registrationCode.updateMany({
      where: { applicationId, usedAt: null },
      data: {
        expiresAt: new Date(0),
        emailVerifiedAt: null,
        emailCodeHash: null,
        emailCodeExpiresAt: null,
      },
    });
    // Only reverse tutors associated with this application's grant. An independently accepted
    // application is a separate authorization and must not be withdrawn by this reversal.
    const importedApplications = await tx.importedRecordProvenance.findMany({
      where: { entity: "TutorApplication" },
      select: { recordId: true },
    });
    if (
      await tx.tutorApplication.count({
        where: {
          email: { equals: app.email.trim(), mode: "insensitive" },
          type: "INITIAL",
          status: "ACCEPTED",
          invalidatedAt: null,
          id: {
            not: applicationId,
            notIn: importedApplications.map((row) => row.recordId),
          },
        },
      })
    )
      return;
    const tutorIds = [
      ...new Set([
        ...grants.flatMap((g) => (g.tutorId ? [g.tutorId] : [])),
        ...(app.promotedTutorId ? [app.promotedTutorId] : []),
      ]),
    ].sort();
    if (tutorIds.length === 0) return;
    // Canonical participant order: lock all affected tutors in sorted order
    // before discovering and locking all affected active-term tutees in sorted order.
    for (const tutorId of tutorIds) {
      await lockEntity(tx, `tutor:${tutorId}`);
    }
    const superseded = await supersededPairingIds(tx);
    const linksByTutor = new Map<
      string,
      Array<{ pairingId: string; tuteeId: string }>
    >();
    const allTuteeIds = new Set<string>();
    for (const tutorId of tutorIds) {
      const links = await tx.pairingTutee.findMany({
        where: {
          pairing: {
            tutorId,
            ...(superseded.length ? { id: { notIn: superseded } } : {}),
            term: { active: true },
          },
        },
        select: { pairingId: true, tuteeId: true },
      });
      linksByTutor.set(tutorId, links);
      for (const link of links) {
        allTuteeIds.add(link.tuteeId);
      }
    }
    for (const tuteeId of [...allTuteeIds].sort()) {
      await lockEntity(tx, `tutee:${tuteeId}`);
    }
    for (const tutorId of tutorIds) {
      await tx.tutor.update({
        where: { id: tutorId },
        data: { status: "ARCHIVED" },
      });
      const links = linksByTutor.get(tutorId) ?? [];
      const affectedPairingIds = [...new Set(links.map((l) => l.pairingId))];
      if (affectedPairingIds.length > 0) {
        await tx.pairingTutee.deleteMany({
          where: { pairingId: { in: affectedPairingIds } },
        });
        await releaseDisbandedPairingReservations(tx, affectedPairingIds);
        await invalidateSessionPlansForPairings(
          tx,
          affectedPairingIds,
          new Date(),
          { prelockedUsers: true },
        );
      }
      // Releasing one tutor is not evidence that an independently assigned
      // student stopped participating. Only requeue requests with no eligible survivor.
      await requeueStrandedActiveTermTutees(
        tx,
        links.map((l) => l.tuteeId),
      );
    }
  });
}

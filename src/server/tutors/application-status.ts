import { lockAccountProfiles } from "~/server/account-profile-lock";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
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
import {
  invalidateSessionPlansForPairings,
  lockSessionPlanning,
} from "~/server/session-planning";

/** Reconcile an application's grant and its inverse in the same transaction as its status. */
export async function reconcileApplication(
  db: DomainDb,
  applicationId: string,
  issuer?: PromotionIssuer,
): Promise<void> {
  await inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    const prelockedProfileIds = await resolvePromotionProfileLockIds(
      tx,
      applicationId,
    );
    await lockAccountProfiles(tx, prelockedProfileIds);
    await lockSessionPlanning(tx);
    await reconcileApplicationPrelocked(
      tx,
      applicationId,
      prelockedProfileIds,
      issuer,
    );
  });
}

/** Reconcile an application when the caller ALREADY holds username-namespace, sorted
 * account-profile:* + User FOR UPDATE locks for `prelockedProfileIds`, and `lockSessionPlanning`
 * before `lockApplicationReview`. */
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
    for (const tutorId of new Set([
      ...grants.flatMap((g) => (g.tutorId ? [g.tutorId] : [])),
      ...(app.promotedTutorId ? [app.promotedTutorId] : []),
    ])) {
      await tx.tutor.update({
        where: { id: tutorId },
        data: { status: "ARCHIVED" },
      });
      const superseded = await supersededPairingIds(tx);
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

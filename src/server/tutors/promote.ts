import { TRPCError } from "@trpc/server";
import { isFreshAdmissionCapture } from "~/server/recovery/capture";
import { requireSchoolParticipation } from "~/server/school-departure";
import { TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE } from "~/lib/tutor-promotion";
import {
  assertRequestProcessable,
  lockApplicationReview,
} from "~/server/request-invalidity";
import { applicationPromotionReadiness } from "./application-identity";
import { ensureNameFallbackForRole } from "~/server/program/name-fields";
import { initializeAccountAcademics } from "~/server/academics";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { initializePersonSource } from "~/server/person-source-initialization";
import { assertMutableProgramRecords } from "~/server/imported-records";
import { lockAccountProfiles } from "~/server/account-profile-lock";
import { updateAccountProfile } from "~/server/account-profile";
/**
 * Promote an accepted tutor applicant into a roster Tutor + a registration invite.
 *
 * Called when an initial application is accepted by an eligible Admin/Head chair or an
 * authorized management decision. It creates (or reactivates) the Tutor record and issues a code
 * bound to the applicant's email — which they redeem at /register to self-create a verified login
 * (set their own password, confirm their email). The code is surfaced on the admin "Registration
 * codes" menu and emailed to the applicant after commit when security mail is available.
 *
 * Idempotent by email (a returning applicant is reactivated, not duplicated) and by application
 * (an outstanding code isn't re-issued). Requires an application email.
 * Account restrictions are independent of application approval: only explicit Head restoration
 * may restore revoked existing membership, including when Head is the accepting interviewer.
 *
 * Node runtime only.
 */
import { db } from "~/server/db";
import {
  inTransaction,
  lockEntity,
  type TransactionDb,
} from "~/server/transactions";
import { normalizeEmailLocale } from "~/lib/email-locale";
import {
  assertEmailMatchedTutorReusable,
  deliverRegistrationCodeEmail,
  issueRegistrationCode,
} from "~/server/auth/registration";
import {
  defaultUsername,
  canonicalUsername,
  ensureUserUsername,
  lockUsernameNamespace,
} from "~/server/auth/username";

const promotionAccountSelect = {
  id: true,
  name: true,
  legacyName: true,
  firstName: true,
  lastName: true,
  preferredName: true,
  alternativeNames: true,
  tutorId: true,
  role: true,
  emailVerifiedAt: true,
  username: true,
  tutorAccessRevoked: true,
  suspendedAt: true,
  mergedIntoId: true,
  recoveryVoidedAt: true,
} as const;

export type PromotionIssuer = {
  id?: string | null;
  name?: string | null;
};

/** Discover candidate applicant profile lock IDs before taking lockApplicationReview so
 * callers can lock username-namespace -> account-profile:* -> User FOR UPDATE -> application-review
 * in canonical order without ever inverting application-review -> account-profile. */
export async function resolvePromotionProfileLockIds(
  client: TransactionDb,
  applicationId: string,
): Promise<string[]> {
  if (typeof client.tutorApplication?.findUnique !== "function") return [];
  const app = await client.tutorApplication.findUnique({
    where: { id: applicationId },
    select: { email: true, type: true },
  });
  if (app?.type !== "INITIAL") return [];
  const email = app.email?.trim() ? app.email.trim().toLowerCase() : null;
  if (!email) return [];
  const emailAccount =
    typeof client.user?.findUnique === "function"
      ? await client.user.findUnique({ where: { email }, select: { id: true } })
      : null;
  const candidateTutor =
    typeof client.tutor?.findUnique === "function"
      ? await client.tutor.findUnique({ where: { email }, select: { id: true } })
      : null;
  const candidateOwner =
    candidateTutor && typeof client.user?.findUnique === "function"
      ? await client.user.findUnique({
          where: { tutorId: candidateTutor.id },
          select: { id: true },
        })
      : null;
  const candidateRestrictionOwners =
    typeof client.user?.findMany === "function"
      ? await client.user.findMany({
          where: {
            OR: [
              { email: { equals: email, mode: "insensitive" } },
              {
                emails: {
                  some: {
                    email: { equals: email, mode: "insensitive" },
                    verifiedAt: { not: null },
                  },
                },
              },
              ...(candidateTutor?.id
                ? [
                    { tutorId: candidateTutor.id },
                    {
                      retainedTutorProfiles: {
                        some: { tutorId: candidateTutor.id },
                      },
                    },
                  ]
                : []),
            ],
          },
          select: { id: true },
          orderBy: { id: "asc" },
        })
      : [];
  return [
    ...new Set(
      [
        emailAccount?.id,
        candidateOwner?.id,
        ...candidateRestrictionOwners.map((account) => account.id),
      ].filter((id): id is string => !!id),
    ),
  ].sort();
}

export async function promoteApplicantToTutor(
  applicationId: string,
  client: TransactionDb = db,
  issuer?: PromotionIssuer,
): Promise<void> {
  let issuedInvite:
    | { email: string; code: string; expiresAt: Date; locale: ReturnType<typeof normalizeEmailLocale> }
    | undefined;
  await inTransaction(client, async (tx) => {
    await lockUsernameNamespace(tx);
    const prelockedProfileIds = await resolvePromotionProfileLockIds(
      tx,
      applicationId,
    );
    await lockAccountProfiles(tx, prelockedProfileIds);
    issuedInvite = await promoteApplicantToTutorInLockedTx(
      applicationId,
      tx,
      prelockedProfileIds,
      issuer,
    );
  });
  if (issuedInvite) {
    await deliverRegistrationCodeEmail(
      { ...issuedInvite, kind: "TUTOR" },
      client,
    );
  }
}

/** Promote an accepted applicant when the caller ALREADY holds username-namespace and
 * sorted account-profile:* + User FOR UPDATE locks for `prelockedProfileIds` in canonical
 * order before `lockApplicationReview`. Rejects with CONFLICT if linkage changed. */
export async function promoteApplicantToTutorPrelocked(
  applicationId: string,
  client: TransactionDb,
  prelockedProfileIds: readonly string[],
  issuer?: PromotionIssuer,
): Promise<void> {
  const issuedInvite = await inTransaction(client, (tx) =>
    promoteApplicantToTutorInLockedTx(
      applicationId,
      tx,
      prelockedProfileIds,
      issuer,
    ),
  );
  if (issuedInvite) {
    await deliverRegistrationCodeEmail(
      { ...issuedInvite, kind: "TUTOR" },
      client,
    );
  }
}

async function promoteApplicantToTutorInLockedTx(
  applicationId: string,
  db: TransactionDb,
  prelockedProfileIds: readonly string[],
  issuer?: PromotionIssuer,
) {
  await lockUsernameNamespace(db);
  await lockApplicationReview(db, applicationId);
  // Keep the grant writer fenced even when a caller bypasses reconciliation.
  await assertMutableProgramRecords(db, [
    { entity: "TutorApplication", recordId: applicationId },
  ]);
  const app = await db.tutorApplication.findUnique({
    where: { id: applicationId },
    select: {
      id: true,
      name: true,
      firstName: true,
      lastName: true,
      preferredName: true,
      alternativeNames: true,
      email: true,
      emailLocale: true,
      type: true,
      invalidatedAt: true,
    },
  });
  if (app?.type !== "INITIAL") return;
  assertRequestProcessable(app);

  const email = app.email?.trim() ? app.email.trim().toLowerCase() : null;
  if (!email) return; // applications always capture an email; nothing to bind a code to otherwise

  const emailAccount = await db.user.findUnique({
    where: { email },
    select: { id: true },
  });
  const candidateTutor = await db.tutor.findUnique({
    where: { email },
    select: { id: true },
  });
  const candidateOwner = candidateTutor
    ? await db.user.findUnique({
        where: { tutorId: candidateTutor.id },
        select: { id: true },
      })
    : null;
  // Preserve negative evidence from verified aliases, legacy email case, and
  // retained roster ownership. These matches can refuse admission; they never
  // authorize a new identity link or replace the primary-email matching rule.
  const findRestrictionOwners = (tutorId: string | undefined) =>
    db.user.findMany({
      where: {
        OR: [
          { email: { equals: email, mode: "insensitive" } },
          {
            emails: {
              some: {
                email: { equals: email, mode: "insensitive" },
                verifiedAt: { not: null },
              },
            },
          },
          ...(tutorId
            ? [{ tutorId }, { retainedTutorProfiles: { some: { tutorId } } }]
            : []),
        ],
      },
      select: promotionAccountSelect,
      orderBy: { id: "asc" },
    });
  const candidateRestrictionOwners = await findRestrictionOwners(
    candidateTutor?.id,
  );
  const accountIds = [
    ...new Set(
      [
        emailAccount?.id,
        candidateOwner?.id,
        ...candidateRestrictionOwners.map((account) => account.id),
      ].filter((id): id is string => !!id),
    ),
  ].sort();
  const prelockedSet = new Set(prelockedProfileIds);
  if (accountIds.some((id) => !prelockedSet.has(id))) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "Applicant account linkage changed. Reload before approving.",
    });
  }
  if (candidateTutor) {
    // Match historical-academic and membership writers: account/User locks precede
    // the roster advisory, membership advisory, and Tutor row locks. The namespace's
    // persistent tuple fence above also rejects a stale Serializable snapshot.
    await lockEntity(db, `tutor:${candidateTutor.id}`);
    await lockEntity(db, `membership:tutor:${candidateTutor.id}`);
    await db.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${candidateTutor.id} FOR NO KEY UPDATE`;
  }
    const hasLogin = await db.user.findUnique({
      where: { email },
      select: promotionAccountSelect,
    });
    const existing = await db.tutor.findUnique({
      where: { email },
      select: { id: true },
    });
    const rosterOwner = existing
      ? await db.user.findUnique({
          where: { tutorId: existing.id },
          select: promotionAccountSelect,
        })
      : null;
    const restrictionOwners = await findRestrictionOwners(existing?.id);
    if (
      hasLogin?.id !== emailAccount?.id ||
      existing?.id !== candidateTutor?.id ||
      rosterOwner?.id !== candidateOwner?.id ||
      restrictionOwners.length !== candidateRestrictionOwners.length ||
      restrictionOwners.some(
        (account, index) =>
          account.id !== candidateRestrictionOwners[index]?.id,
      )
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "Applicant account linkage changed. Reload before approving.",
      });
    for (const account of restrictionOwners) {
      if (account.mergedIntoId)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This login was combined into another account. Ask Head to review the surviving account before approving.",
        });
      if (account.suspendedAt)
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Account access is suspended. Ask Head to review the account before approving tutoring.",
        });
      // Historical-only setup also sets this flag without granting membership.
      // Match registration: a retained current tutor link distinguishes revoked
      // membership from an account that can still receive its first admission.
      if (
        account.tutorId &&
        account.tutorAccessRevoked &&
        !(
          account.recoveryVoidedAt &&
          (await isFreshAdmissionCapture(db, applicationId))
        )
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE,
        });
      await requireSchoolParticipation(db, account.id);
    }
    if (hasLogin?.tutorId && hasLogin.tutorId !== existing?.id)
      throw new TRPCError({
        code: "CONFLICT",
        message: "Account already belongs to another tutor.",
      });
    if (rosterOwner && rosterOwner.id !== hasLogin?.id)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Account and tutor ownership differ. Ask Head to review the account linkage before approving.",
      });
    if (existing) {
      const freshAdmission =
        Boolean(hasLogin?.recoveryVoidedAt) &&
        (await isFreshAdmissionCapture(db, applicationId));
      await assertEmailMatchedTutorReusable(
        db,
        existing.id,
        hasLogin &&
          (hasLogin.emailVerifiedAt ||
            freshAdmission ||
            rosterOwner?.id === hasLogin.id)
          ? hasLogin.id
          : null,
        { allowVoidedUserId: freshAdmission ? (hasLogin?.id ?? null) : null },
      );
    }

    // A verified account already owns its name; a historical application cannot
    // replace it when participation is granted. Unlinked applicants establish a new name.
    // Active display may be a username under a hidden policy. Never turn that
    // handle into an original human name while granting tutoring membership.
    const readiness = await applicationPromotionReadiness(db, app);
    if (!readiness.ready)
      throw new TRPCError({ code: "BAD_REQUEST", message: readiness.reason! });
    const promotionIdentity = readiness.identity;
    const englishName = promotionIdentity.name.trim();

    // Resolve (or create) the Tutor record — reactivated if one already exists for this email.
    let tutorId: string;
    if (existing) {
      await preserveHistoricalAcademics(db, "TUTOR", existing.id);
      await db.tutor.update({
        where: { id: existing.id },
        data: { status: "ACTIVE" },
      });
      // Readmission supersedes any still-open REENTRY request on the reactivated
      // tutor without disturbing decision history or an active tutor's OPT_OUT request.
      await db.tutorStatusRequest.updateMany({
        where: {
          tutorId: existing.id,
          kind: "REENTRY",
          state: "PENDING",
        },
        data: {
          state: "DENIED",
          resolvedAt: new Date(),
          resolvedById: issuer?.id?.trim() ? issuer.id.trim() : null,
          resolvedByName: "Tutor readmission",
        },
      });
      tutorId = existing.id;
    } else {
      // Confirmed parts drive the first handle. An unsplit legacy label stays a
      // single input; no inferred given/family boundary becomes identity evidence.
      // An established verified-account handle still wins in canonicalUsername.
      const usernameBase = defaultUsername(
        promotionIdentity.firstName ?? englishName,
        promotionIdentity.lastName ?? "",
      );
      const username = await canonicalUsername(db, usernameBase, {
        excludeUserId: hasLogin?.emailVerifiedAt ? hasLogin.id : undefined,
        userUsername: hasLogin?.emailVerifiedAt ? hasLogin.username : undefined,
      });
      const tutor = await db.tutor.create({
        data: {
          // Accepted accountless applicants still need a standalone directory
          // identity; this does not redeem their invitation or create a login.
          personId: (await db.person.create({ data: {} })).id,
          firstName: hasLogin?.emailVerifiedAt
            ? hasLogin.firstName
            : app.firstName,
          lastName: hasLogin?.emailVerifiedAt
            ? hasLogin.lastName
            : app.lastName,
          preferredName: hasLogin?.emailVerifiedAt
            ? hasLogin.preferredName
            : app.preferredName,
          alternativeNames: hasLogin?.emailVerifiedAt
            ? hasLogin.alternativeNames
            : app.alternativeNames,
          englishName,
          username,
          email,
          status: "ACTIVE",
        },
        select: { id: true },
      });
      tutorId = tutor.id;
    }

    // Older accountless roster rows can predate directory identities. This
    // initializes metadata only, preserving the application's access decision.
    await initializePersonSource(db, { kind: "TUTOR", id: tutorId });
    await db.tutorApplication.update({
      where: { id: applicationId },
      data: { promotedTutorId: tutorId },
    });
    // Only a verified existing identity can receive the capability without another email challenge.
    if (hasLogin?.emailVerifiedAt && !hasLogin.recoveryVoidedAt) {
      // A verified existing account acquires the capability without receiving new credentials.
      if (["STUDENT", "VIEWER", "CREW"].includes(hasLogin.role))
        await ensureNameFallbackForRole(db, hasLogin.id, "TUTOR", {
          skipLock: true,
        });
      await db.user.update({
        where: { id: hasLogin.id },
        data: {
          tutorId,
          // Initialize first membership only. Linked membership passed the
          // authoritative guard above and never has its Head restriction reset.
          ...(!hasLogin.tutorId ? { tutorAccessRevoked: false } : {}),
          ...(hasLogin.role === "STUDENT" ||
          hasLogin.role === "VIEWER" ||
          hasLogin.role === "CREW"
            ? { role: "TUTOR" }
            : {}),
        },
      });
      await initializeAccountAcademics(db, hasLogin.id, { skipLock: true });
      await ensureUserUsername(hasLogin.id, db, { skipLock: true });
      await updateAccountProfile(db, hasLogin.id, {}, { skipLock: true });
      return;
    }

    // Avoid issuing a duplicate code for the same application if one is still outstanding.
    const openCode = await db.registrationCode.findFirst({
      where: { applicationId, usedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (openCode) return;

    const issuedById = issuer?.id ?? null;
    const rawIssuerName = issuer?.name?.trim() ?? "";
    let issuedByName: string | null = rawIssuerName.length
      ? rawIssuerName
      : null;
    if (issuedById && !issuedByName) {
      const actor = await db.user.findUnique({
        where: { id: issuedById },
        select: { name: true, username: true },
      });
      const actorName = actor?.name?.trim() ?? "";
      const actorUsername = actor?.username?.trim() ?? "";
      issuedByName = actorName.length
        ? actorName
        : actorUsername.length
          ? actorUsername
          : null;
    }
    if (!issuedById && !issuedByName) {
      issuedByName = "Accepted application";
    }

    const issued = await issueRegistrationCode(
      {
        email,
        tutorId,
        applicationId,
        label: englishName || app.name.trim(),
        issuedById,
        issuedByName,
        skipLock: true,
      },
      db,
    );
    return {
      email,
      code: issued.code,
      expiresAt: issued.expiresAt,
      locale: normalizeEmailLocale(app.emailLocale),
    };
}

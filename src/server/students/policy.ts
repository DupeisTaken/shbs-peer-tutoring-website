import { TRPCError } from "@trpc/server";
import {
  applicablePolicySlugs,
  policyActionTarget,
  policySnapshotDocuments,
} from "~/lib/policy-evidence";
import { accountHistoryIds } from "~/server/account-history";
import { lockAccountProfile } from "~/server/account-profile-lock";
import {
  currentPolicy,
  hasAccountPolicy,
  lockPolicy,
  publishedPolicy,
} from "~/server/policy-acceptance";
import { requireSchoolParticipation } from "~/server/school-departure";
import { consumeStudentAction } from "~/server/student-workflow";
import { inTransaction, type DomainDb } from "~/server/transactions";

export type StudentPolicySlug = "tutee-policy" | "tutor-policy";

export function getPolicyAcceptanceRecords(
  db: DomainDb,
  input: { userId: string; page: number },
) {
  return inTransaction(
    db,
    async (tx) => {
      // Scope by immutable account ID, even when contact details are missing.
      // Never match names/email or return the old cross-user support feed.
      const user = await tx.user.findUnique({
        where: {
          id: input.userId,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
        select: {
          studentId: true,
          tutorId: true,
          tuteeMember: true,
          tutorAccessRevoked: true,
        },
      });
      if (!user) throw new TRPCError({ code: "NOT_FOUND" });
      const rows = await tx.policyAcceptance.findMany({
        where: {
          userId: { in: await accountHistoryIds(tx, input.userId) },
        },
        orderBy: [{ acceptedAt: "desc" }, { id: "desc" }],
        take: 21,
        skip: input.page * 20,
      });
      const current = await Promise.all(
        applicablePolicySlugs(user)
          .concat(
            user.tutorId &&
              !user.tutorAccessRevoked &&
              !user.tuteeMember &&
              !user.studentId
              ? ["tutee-policy"]
              : [],
          )
          .map(async (slug) => {
            const policy = await publishedPolicy(tx, slug);
            if (!policy)
              return {
                slug,
                documents: [],
                acceptedAt: null,
                published: false,
              };
            const acceptance = await hasAccountPolicy(
              tx,
              input.userId,
              slug,
              policy.revision,
            );
            return {
              slug,
              documents: policy.documents,
              acceptedAt: acceptance?.acceptedAt ?? null,
              published: true,
            };
          }),
      );
      return {
        current,
        more: rows.length > 20,
        rows: rows.slice(0, 20).map((r) => ({
          id: r.id,
          slug: r.slug,
          signature: r.signature,
          revision: r.revision,
          acceptedAt: r.acceptedAt,
          documents: policySnapshotDocuments(r.snapshot),
        })),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export function getStudentPolicy(
  db: DomainDb,
  userId: string,
  slug: StudentPolicySlug,
) {
  return inTransaction(
    db,
    async (tx) => {
      const policy = await currentPolicy(tx, slug);
      const accepted = await hasAccountPolicy(
        tx,
        userId,
        slug,
        policy.revision,
      );
      return { ...policy, accepted: !!accepted };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export function acceptStudentPortalPolicy(
  db: DomainDb,
  userId: string,
  input: {
    slug: StudentPolicySlug;
    revision: string;
    signature: string;
    ticket?: string;
  },
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: username-namespace -> account-profile:<userId> -> User FOR UPDATE -> policy:<slug>.
    await lockAccountProfile(tx, userId);
    await lockPolicy(tx, input.slug);
    const user = await tx.user.findUnique({
      where: { id: userId },
    });
    if (!user) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Account not found.",
      });
    }
    if (
      user.role === "VIEWER" ||
      user.suspendedAt ||
      user.mergedIntoId ||
      user.recoveryVoidedAt ||
      (input.slug !== "tutee-policy" &&
        (!applicablePolicySlugs(user).includes(input.slug) ||
          user.tutorAccessRevoked))
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          user.role === "VIEWER"
            ? "Viewer cannot acquire participant membership."
            : "This account cannot accept that policy.",
      });
    await requireSchoolParticipation(tx, userId);
    const current = await currentPolicy(tx, input.slug);
    if (current.revision !== input.revision)
      throw new TRPCError({
        code: "CONFLICT",
        message: "Policy changed. Read the latest version.",
      });
    // Tutee policy always requires a timed confirmation ticket. Tutor consent on the
    // legacy PolicyConsent form submits a typed signature without a timer ticket, while
    // any supplied ticket must still match the slug-scoped policyActionTarget.
    if (input.slug === "tutee-policy" || input.ticket !== undefined)
      await consumeStudentAction(
        tx,
        input.ticket ?? "",
        userId,
        "POLICY",
        policyActionTarget(input.slug, current.revision),
      );
    await tx.policyAcceptance.upsert({
      where: {
        userId_slug_revision: {
          userId,
          slug: input.slug,
          revision: input.revision,
        },
      },
      update: {},
      create: {
        userId,
        slug: input.slug,
        revision: input.revision,
        signature: input.signature,
        snapshot: current.documents,
      },
    });
    if (input.slug === "tutee-policy")
      await tx.user.update({
        where: { id: user.id },
        data: { tuteeMember: true, profileVersion: { increment: 1 } },
      });
    return { ok: true };
  });
}

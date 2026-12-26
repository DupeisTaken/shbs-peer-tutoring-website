import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import type { z } from "zod";
import { academicSummary } from "~/lib/academics";
import type { membershipSchema } from "~/lib/account-membership";
import { accountHistoryIds } from "~/server/account-history";
import { queueProposal } from "~/server/approvals";
import { rateLimit } from "~/server/rate-limit";
import { inTransaction, type DomainDb } from "~/server/transactions";

export async function getAccountAcademicHistory(db: DomainDb, userId: string) {
  return inTransaction(
    db,
    async (tx) =>
      tx.academicConfirmation.findMany({
        where: {
          userId: { in: await accountHistoryIds(tx, userId) },
        },
        orderBy: { confirmedAt: "desc" },
        take: 50,
        select: {
          id: true,
          status: true,
          gradeLevel: true,
          rawGrade: true,
          schoolYear: true,
          confirmedAt: true,
          source: true,
          reason: true,
        },
      }),
    { isolationLevel: "RepeatableRead" },
  );
}

// Self-service participation requests never grant management rank. The trusted origin is
// server-owned so a direct management mutation cannot impersonate this narrower workflow.
export async function requestAccountMemberships(
  session: Session,
  input: z.infer<typeof membershipSchema>,
) {
  const limit = rateLimit(`account:requestMemberships:${session.user.id}`, {
    max: 5,
    windowMs: 15 * 60_000,
    namespace: "authenticated",
  });
  if (!limit.ok) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many membership requests. Please wait before trying again.",
    });
  }
  const request = await queueProposal(
    session,
    "admin.setMemberships",
    { userId: session.user.id, membership: input },
    { participantSelfService: true },
  );
  return { id: request.id, state: request.state };
}

/** The caller's own login identity (name, username, email, role, tutor link). */
export async function getAccountIdentity(db: DomainDb, userId: string) {
  return inTransaction(
    db,
    async (tx) => {
      const [user, term] = await Promise.all([
        tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: {
            name: true,
            firstName: true,
            lastName: true,
            preferredName: true,
            legacyName: true,
            alternativeNames: true,
            profileVersion: true,
            academicProfile: true,
            id: true,
            tutorId: true,
            tutorAccessRevoked: true,
            email: true,
            username: true,
            role: true,
            twoFactorEnabled: true,
            // The translator route's layout uses this capability to decide whether to render the editor.
            canTranslate: true,
            tuteeMember: true,
            crewStatus: true,
            tutor: { select: { id: true, status: true } },
          },
        }),
        tx.term.findFirst({
          where: { active: true },
          select: { schoolYear: true },
        }),
      ]);
      const { academicProfile, ...identity } = user;
      return {
        ...identity,
        academic: academicSummary(academicProfile, term?.schoolYear),
        currentSchoolYear: term?.schoolYear ?? null,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

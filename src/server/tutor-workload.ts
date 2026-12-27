import { Prisma, type TutorStatus } from "../../generated/prisma";
import { supersededPairingIds } from "./participant-execution";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  assignedBlocks,
  effectivePreferredMaximum,
} from "~/lib/tutor-workload";
import { isAssignableTutor } from "~/lib/assignment-qualification";
import { portalAccess } from "~/lib/portal-access";
import { pairingEntries } from "~/lib/pairing-groups";
import { lockAccountProfile } from "~/server/account-profile";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { staleConflict } from "~/server/concurrency";
import { recordDomainAudit } from "~/server/audit/evidence";
import { isLivePrismaClient } from "~/server/db-scope";
import { inTransaction, type DomainDb } from "~/server/transactions";

export const workloadPreferenceInput = z
  .object({
    preferredMaximum: z.number().int().min(0).max(4),
    expectedVersion: z.number().int().nonnegative().max(2147483647),
  })
  .strict();

type WorkloadTutorInput = {
  id: string;
  status: TutorStatus;
  preferredAssignedBlocks: number | null;
  workloadPreferenceVersion: number;
  user: {
    role: string | null;
    tutorAccessRevoked: boolean;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
    schoolDeparture: { reason: string | null } | null;
  } | null;
};

type WorkloadPairingInput = {
  id: string;
  tutorId: string;
  termId: string;
  subject: string;
  groupId: string | null;
  group: { primaryPairingId: string } | null;
  roomId: string | null;
  timeSlotId: string | null;
  tutees: { tuteeId: string }[];
  scheduleConfirmed: boolean;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
};

type WorkloadTutorSqlRow = {
  id: string;
  status: TutorStatus;
  preferredAssignedBlocks: number | null;
  workloadPreferenceVersion: number;
  hasUser: boolean;
  userRole: string | null;
  userTutorAccessRevoked: boolean | null;
  userSuspendedAt: Date | null;
  userMergedIntoId: string | null;
  userRecoveryVoidedAt: Date | null;
  departureReason: string | null;
};

type WorkloadPairingSqlRow = {
  activeTermId: string;
  id: string | null;
  tutorId: string | null;
  termId: string | null;
  subject: string | null;
  groupId: string | null;
  primaryPairingId: string | null;
  roomId: string | null;
  timeSlotId: string | null;
  scheduleConfirmed: boolean | null;
  dayOfWeek: number | null;
  startMin: number | null;
  endMin: number | null;
  tuteeIds: string[] | null;
};

function projectTutorWorkloads(
  termId: string | null,
  tutors: readonly WorkloadTutorInput[],
  pairings: readonly WorkloadPairingInput[],
) {
  const byTutor = new Map<string, WorkloadPairingInput[]>();
  for (const pairing of pairings) {
    const rows = byTutor.get(pairing.tutorId);
    if (rows) rows.push(pairing);
    else byTutor.set(pairing.tutorId, [pairing]);
  }
  return {
    termId,
    tutors: tutors.map((tutor) => {
      const assignable = isAssignableTutor(tutor);
      const current = assignable ? (byTutor.get(tutor.id) ?? []) : [];
      // Include empty members while checking complete group coverage; dropping
      // them first would make a broken group look like a valid smaller one.
      const validGroups = new Set(
        pairingEntries(current)
          .filter(
            (entry) => entry.groupId && entry.groupStatus !== "needsRepair",
          )
          .map((entry) => entry.groupId),
      );
      const blocks = assignedBlocks(
        current
          .filter((pairing) => pairing.tutees.length > 0)
          .map((pairing) => ({
            ...pairing,
            groupValid: validGroups.has(pairing.groupId),
          })),
      );
      return {
        id: tutor.id,
        status: tutor.status,
        // Projection readers need the same fresh status/revocation decision;
        // a real zero workload alone cannot establish eligibility.
        assignable,
        count: blocks.length,
        blocks,
        preferredMaximum: effectivePreferredMaximum(
          tutor.status,
          tutor.preferredAssignedBlocks,
        ),
        version: tutor.workloadPreferenceVersion,
      };
    }),
  };
}

/** One authoritative scope serves staff selectors, pairing summaries and the tutor editor.
 * Pending tutees already reserve effort; empty or inactive-only rosters do not.
 * Inactive catalog slots do not remove a retained confirmed assignment. */
export async function tutorWorkloads(db: DomainDb, tutorId?: string) {
  // A quarter/status change cannot combine a new preference with old block identities.
  return inTransaction(
    db,
    async (tx) => {
      if (isLivePrismaClient(tx)) {
        const tutorWhere = tutorId
          ? Prisma.sql`WHERE t.id = ${tutorId}`
          : Prisma.empty;
        const pairingTutorFilter = tutorId
          ? Prisma.sql`AND p."tutorId" = ${tutorId}`
          : Prisma.empty;
        const tutorQuery = Prisma.sql`
          SELECT
            t.id,
            t.status::text AS status,
            t."preferredAssignedBlocks",
            t."workloadPreferenceVersion",
            (u.id IS NOT NULL) AS "hasUser",
            u.role::text AS "userRole",
            u."tutorAccessRevoked" AS "userTutorAccessRevoked",
            u."suspendedAt" AS "userSuspendedAt",
            u."mergedIntoId" AS "userMergedIntoId",
            u."recoveryVoidedAt" AS "userRecoveryVoidedAt",
            sd.reason AS "departureReason"
          FROM "Tutor" t
          LEFT JOIN "User" u ON u."tutorId" = t.id
          LEFT JOIN "SchoolDeparture" sd ON sd."userId" = u.id
          ${tutorWhere}
        `;
        const pairingQuery = Prisma.sql`
          WITH active_term AS MATERIALIZED (
            SELECT t.id
            FROM "Term" t
            WHERE t.active = true
            ORDER BY t."createdAt" DESC
            LIMIT 1
          ),
          active_pairings AS MATERIALIZED (
            SELECT
              p.id,
              p."tutorId",
              p."termId",
              p.subject,
              p."groupId",
              pg."primaryPairingId",
              p."roomId",
              p."timeSlotId",
              p."scheduleConfirmed",
              p."dayOfWeek",
              p."startMin",
              p."endMin"
            FROM active_term at
            JOIN "Pairing" p ON p."termId" = at.id
            LEFT JOIN "PairingGroup" pg ON pg.id = p."groupId"
            WHERE NOT EXISTS (
              SELECT 1
              FROM "PairingExecutionSuccessor" s
              WHERE s."sourcePairingId" = p.id
            )
            ${pairingTutorFilter}
          ),
          pairing_tutees AS (
            SELECT
              pt."pairingId",
              ARRAY_AGG(pt."tuteeId") AS "tuteeIds"
            FROM active_pairings ap
            JOIN "PairingTutee" pt ON pt."pairingId" = ap.id
            JOIN "Tutee" tu ON tu.id = pt."tuteeId"
            WHERE tu.status <> 'INACTIVE'
            GROUP BY pt."pairingId"
          )
          SELECT
            at.id AS "activeTermId",
            ap.id,
            ap."tutorId",
            ap."termId",
            ap.subject,
            ap."groupId",
            ap."primaryPairingId",
            ap."roomId",
            ap."timeSlotId",
            ap."scheduleConfirmed",
            ap."dayOfWeek",
            ap."startMin",
            ap."endMin",
            COALESCE(pt."tuteeIds", ARRAY[]::text[]) AS "tuteeIds"
          FROM active_term at
          LEFT JOIN active_pairings ap ON true
          LEFT JOIN pairing_tutees pt ON pt."pairingId" = ap.id
        `;
        const [tutorRows, pairingRows] = await Promise.all([
          tx.$queryRaw<WorkloadTutorSqlRow[]>(tutorQuery),
          tx.$queryRaw<WorkloadPairingSqlRow[]>(pairingQuery),
        ]);
        const termId = pairingRows[0]?.activeTermId ?? null;
        const tutors: WorkloadTutorInput[] = tutorRows.map((row) => ({
          id: row.id,
          status: row.status,
          preferredAssignedBlocks: row.preferredAssignedBlocks,
          workloadPreferenceVersion: row.workloadPreferenceVersion,
          user: row.hasUser
            ? {
                role: row.userRole,
                tutorAccessRevoked: row.userTutorAccessRevoked ?? false,
                suspendedAt: row.userSuspendedAt,
                mergedIntoId: row.userMergedIntoId,
                recoveryVoidedAt: row.userRecoveryVoidedAt,
                schoolDeparture:
                  row.departureReason !== null
                    ? { reason: row.departureReason }
                    : null,
              }
            : null,
        }));
        const pairings: WorkloadPairingInput[] = [];
        for (const row of pairingRows) {
          if (row.id === null) continue;
          pairings.push({
            id: row.id,
            tutorId: row.tutorId!,
            termId: row.termId!,
            subject: row.subject!,
            groupId: row.groupId,
            group:
              row.primaryPairingId !== null
                ? { primaryPairingId: row.primaryPairingId }
                : null,
            roomId: row.roomId,
            timeSlotId: row.timeSlotId,
            tutees: (row.tuteeIds ?? []).map((tuteeId) => ({ tuteeId })),
            scheduleConfirmed: row.scheduleConfirmed!,
            dayOfWeek: row.dayOfWeek!,
            startMin: row.startMin!,
            endMin: row.endMin!,
          });
        }
        return projectTutorWorkloads(termId, tutors, pairings);
      }

      const [term, tutors] = await Promise.all([
        // Match getActivePeriod's quarter selection even if a legacy import left
        // an older active flag behind; never aggregate two program quarters.
        tx.term.findFirst({
          where: { active: true },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        }),
        tx.tutor.findMany({
          where: tutorId ? { id: tutorId } : undefined,
          select: {
            id: true,
            status: true,
            preferredAssignedBlocks: true,
            workloadPreferenceVersion: true,
            user: {
              select: {
                role: true,
                tutorAccessRevoked: true,
                suspendedAt: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
                schoolDeparture: { select: { reason: true } },
              },
            },
          },
        }),
      ]);
      const pairings = term
        ? await tx.pairing.findMany({
            where: {
              AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
              ...(tutorId ? { tutorId } : {}),
              termId: term.id,
            },
            select: {
              id: true,
              tutorId: true,
              termId: true,
              subject: true,
              groupId: true,
              group: { select: { primaryPairingId: true } },
              roomId: true,
              timeSlotId: true,
              tutees: {
                where: { tutee: { status: { not: "INACTIVE" } } },
                select: { tuteeId: true },
              },
              scheduleConfirmed: true,
              dayOfWeek: true,
              startMin: true,
              endMin: true,
            },
          })
        : [];
      return projectTutorWorkloads(term?.id ?? null, tutors, pairings);
    },
    { isolationLevel: "RepeatableRead" },
  );
}

/** No target ID is accepted. Live ownership and eligibility are checked again after
 * the account lock, and an independent version prevents sibling/profile writes
 * or a stale browser from silently replacing this preference. */
export async function saveWorkloadPreference(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof workloadPreferenceInput>,
  options?: { requireTutorPolicy?: boolean },
) {
  return inTransaction(db, async (tx) => {
    await lockAccountProfile(tx, userId);
    const account = await tx.user.findUnique({
      where: { id: userId },
      include: { schoolDeparture: true },
    });
    if (
      account?.tutorId !== tutorId ||
      account.tutorAccessRevoked ||
      !portalAccess(account).canParticipate
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "An active linked tutor account is required.",
      });
    await requireParticipantSourceParticipation(tx, "TUTOR", tutorId);
    if (options?.requireTutorPolicy) {
      await lockPolicy(tx, "tutor-policy");
      await requirePolicy(tx, userId, "tutor-policy");
    }
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${tutorId} FOR UPDATE`;
    const tutor = await tx.tutor.findUniqueOrThrow({
      where: { id: tutorId },
      select: {
        status: true,
        preferredAssignedBlocks: true,
        workloadPreferenceVersion: true,
      },
    });
    if (tutor.status !== "ACTIVE")
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Inactive tutors have a locked preferred maximum of zero.",
      });
    // Advisory saves deliberately leave Tutor.updatedAt untouched: they must not
    // invalidate sibling profile snapshots or an already reviewed assignment proposal.
    const saved =
      await tx.$executeRaw`UPDATE "Tutor" SET "preferredAssignedBlocks" = ${input.preferredMaximum}, "workloadPreferenceVersion" = "workloadPreferenceVersion" + 1 WHERE id = ${tutorId} AND status = 'ACTIVE' AND "workloadPreferenceVersion" = ${input.expectedVersion}`;
    if (!saved) staleConflict();
    await recordDomainAudit(tx, {
      operation: "tutor.setWorkloadPreference",
      entity: "Tutor",
      entityId: tutorId,
      action: "Updated advisory assigned-block preference",
      before: tutor,
      after: {
        ...tutor,
        preferredAssignedBlocks: input.preferredMaximum,
        workloadPreferenceVersion: input.expectedVersion + 1,
      },
    });
    return { ok: true };
  });
}

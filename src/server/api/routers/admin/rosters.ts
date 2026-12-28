import { z } from "zod";
import { monthKey } from "~/lib/service-hours";
import { requestEmailStatus } from "~/lib/request-email-status";
import { consolidateSessionBlocks } from "~/lib/session-blocks";
import { bySignupPriority } from "~/lib/signup-request-groups";
import { cuid } from "~/server/admin/management-helpers";
import {
  getNavQueueCounts,
  getPendingSignupSummary,
} from "~/server/admin/queue-counts";
import {
  assignSignup,
  assignSignupInput,
  assignTuteeToTutor,
  assignTuteeToTutorInput,
  cancelTuteeOptOut,
  cancelTuteeOptOutInput,
  createTutee,
  createTuteeInput,
  deleteTutee,
  deleteTuteeInput,
  getTuteeStats,
  listTuteeRemovalRequests,
  listTutees,
  reinstateTutee,
  reinstateTuteeInput,
  setTuteeStatus,
  setTuteeStatusInput,
  updateTutee,
  updateTuteeInput,
} from "~/server/admin/tutee-roster";
import {
  createTutor,
  createTutorInput,
  listTutorRequests,
  listTutors,
  requeueTutorTutees,
  requeueTutorTuteesInput,
  sendTutorSetup,
  sendTutorSetupInput,
  updateTutor,
  updateTutorInput,
} from "~/server/admin/tutor-roster";
import { adminProcedure, viewerProcedure } from "~/server/api/trpc";
import { finalizeDueOptOuts } from "~/server/discipline/removal";
import {
  declineLegacySignup,
  legacySignupDeclineInput,
} from "~/server/legacy-signup-decline";
import { decideMembership } from "~/server/membership";
import {
  activePairingRosterWhere,
  currentActiveTuteeWhere,
  supersededPairingIds,
} from "~/server/participant-execution";
import { getFeatures } from "~/server/program/features";
import { inTransaction, type DomainDb } from "~/server/transactions";
import { historicalOwners } from "~/server/tutee-history";
import { tutorWorkloads } from "~/server/tutor-workload";

/**
 * Fetch the top `limit` complete current-month consolidated session blocks
 * (`COALESCE("mergeGroupId", id)`) in exact `consolidateSessionBlocks`
 * primary-row order (date DESC, createdAt DESC, id ASC), loading all sibling
 * rows for only those winning blocks instead of scanning the entire month.
 */
async function fetchRecentSessionBlocks(
  db: DomainDb,
  month: string,
  limit: number,
) {
  const sessionSelect = {
    id: true,
    mergeGroupId: true,
    date: true,
    createdAt: true,
    tutorStatus: true,
    shCount: true,
    tutor: { select: { englishName: true } },
    pairing: { select: { subject: true } },
    tutees: {
      select: {
        tuteeId: true,
        tutee: { select: { englishName: true } },
      },
    },
  } as const;

  const readTwoStep = async (client: DomainDb) => {
    const keys = await client.$queryRaw<Array<{ blockKey: string }>>`
      WITH block_heads AS (
        SELECT DISTINCT ON (COALESCE(s."mergeGroupId", s.id))
          COALESCE(s."mergeGroupId", s.id) AS "blockKey",
          s.date,
          s."createdAt"
        FROM "Session" s
        WHERE s.month = ${month}
        ORDER BY
          COALESCE(s."mergeGroupId", s.id),
          CASE WHEN s."mergeGroupId" IS NULL OR s."mergeGroupId" = s.id THEN 0 ELSE 1 END,
          s.date DESC,
          s."createdAt" DESC,
          s.id ASC
      ),
      ranked_blocks AS (
        SELECT
          bh."blockKey",
          RANK() OVER (ORDER BY bh.date DESC, bh."createdAt" DESC) AS rk
        FROM block_heads bh
      )
      SELECT rb."blockKey"
      FROM ranked_blocks rb
      WHERE rb.rk <= ${limit}
    `;
    const blockKeys = keys.map((row) => row.blockKey);
    if (blockKeys.length === 0) return [];
    const rows = await client.session.findMany({
      where: {
        month,
        OR: [{ id: { in: blockKeys } }, { mergeGroupId: { in: blockKeys } }],
      },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      select: sessionSelect,
    });
    return consolidateSessionBlocks(rows).slice(0, limit);
  };

  if (typeof db.$queryRaw === "function") {
    if ("$transaction" in db && typeof db.$transaction === "function") {
      // Keep block-key ranking and sibling-row hydration on one RepeatableRead
      // snapshot so a concurrent correction moving a session across months
      // cannot drop a selected block between the two reads.
      return inTransaction(
        db,
        async (tx) => {
          if (typeof tx.$executeRaw === "function") {
            await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          }
          return readTwoStep(tx);
        },
        { isolationLevel: "RepeatableRead" },
      );
    }
    return readTwoStep(db);
  }

  const allRows = await db.session.findMany({
    where: { month },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    select: sessionSelect,
  });
  return consolidateSessionBlocks(allRows).slice(0, limit);
}

export const adminRostersProcedures = {
  /**
   * Exact counts for the activity board's management-only queues. The summary is computed on the
   * server so paginated review screens cannot undercount their pending work. Modern survey-first
   * requests carry their linked tutee ids; the client excludes those ids from the legacy pending
   * roster and therefore never presents one student twice.
   */
  activitySummary: adminProcedure.query(async ({ ctx }) => {
    const canSeeApprovals = ["HEAD", "ADMIN"].includes(ctx.session.role);
    const [signup, counts] = await Promise.all([
      getPendingSignupSummary(ctx.db, { includeIntakeRows: true }),
      ctx.db.$queryRaw<
        {
          studentAppeals: number;
          accountAppeals: number;
          translationDrafts: number;
          approvalRequests: number;
        }[]
      >`
          SELECT
            (SELECT COUNT(*)::int FROM "StudentAppeal" WHERE state = 'PENDING') AS "studentAppeals",
            (SELECT COUNT(*)::int FROM "AccountAppeal" WHERE state = 'PENDING') AS "accountAppeals",
            (SELECT COUNT(*)::int FROM "TranslationDraft" WHERE state = 'PENDING') AS "translationDrafts",
            (CASE WHEN ${canSeeApprovals} THEN (SELECT COUNT(*)::int FROM "ApprovalRequest" WHERE state = 'PENDING') ELSE 0 END) AS "approvalRequests"
        `.then(([row]) => ({
        studentAppeals: row?.studentAppeals ?? 0,
        accountAppeals: row?.accountAppeals ?? 0,
        translationDrafts: row?.translationDrafts ?? 0,
        approvalRequests: canSeeApprovals ? (row?.approvalRequests ?? 0) : null,
      })),
    ]);

    return {
      linkedTuteeIds: signup.linkedTuteeIds,
      unverified: signup.unverifiedCount,
      matching: signup.matchingCount,
      studentReviews: signup.studentReviewsCount,
      studentAppeals: counts.studentAppeals,
      accountAppeals: counts.accountAppeals,
      translationDrafts: counts.translationDrafts,
      // Coordinators can track their proposals on /admin/approvals but cannot review the
      // collective approval queue, so the board omits that management-only count for them.
      approvalRequests: counts.approvalRequests,
      // Only verified signups awaiting matching appear in Activity's actionable queue;
      // unverified signups remain accessible via the Unverified / All filter on /admin/requests.
      intakeRows: bySignupPriority(signup.matching).map((row) => ({
        id: row.id,
        name: row.name,
        username: row.username,
        submittedAt: row.submittedAt,
        priorityAt: row.priorityAt,
        stage: "MATCHING" as const,
        subjects: row.subjects.map((subject) => subject.name),
      })),
    };
  }),

  /** Pending-count badges for the management sidebar "To Do" group (staff only). */
  navQueueCounts: adminProcedure.query(({ ctx }) =>
    getNavQueueCounts(ctx.db, ctx.session.role),
  ),

  /**
   * Aggregate pending-signup count using Activity's shared rule (excludes unverified signups,
   * flagged-invalid records, and survey-linked legacy tutees). Returns only the integer total
   * so both staff and read-only observers see the same Pending Signups figure across Dashboard
   * and Activity without exposing private intake details.
   */
  pendingSignupCount: viewerProcedure.query(async ({ ctx }) => ({
    count: (await getPendingSignupSummary(ctx.db)).pendingSignupsCount,
  })),

  /**
   * Compact dashboard summary replacing full pairings/tutees/sessions table loads.
   * Preserves active-term superseded-pairing filtering, current active tutee count
   * (excluding all-time inactive/historical archive rows), shared pending-signup
   * count, and top-8 complete consolidated session blocks in exact
   * `consolidateSessionBlocks` primary-row order.
   */
  dashboardSummary: viewerProcedure.query(async ({ ctx }) => {
    const month = monthKey(new Date());
    const readRosterCounts = async (client: DomainDb) => {
      // Execute sequentially inside the interactive transaction so we never
      // pipeline concurrent queries onto the single pg.Client connection.
      const superseded = await supersededPairingIds(client);
      const activeTerm = await client.term.findFirst({
        where: { active: true },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      const activeTermId = activeTerm?.id ?? null;
      const pairingsCount = activeTermId
        ? await client.pairing.count({
            where: {
              id: { notIn: superseded },
              termId: activeTermId,
              ...activePairingRosterWhere(superseded),
            },
          })
        : 0;
      const activeTutees = await client.tutee.count({
        where: currentActiveTuteeWhere(activeTermId, superseded),
      });
      return { pairingsCount, activeTutees };
    };

    // Keep active-term resolution, superseded pairing lookup, and roster counts
    // on one RepeatableRead snapshot so concurrent program refreshes or
    // participation transfers cannot skew pairingsCount vs activeTutees.
    const rosterCountsPromise =
      "$transaction" in ctx.db && typeof ctx.db.$transaction === "function"
        ? inTransaction(
            ctx.db,
            async (tx) => {
              if (typeof tx.$executeRaw === "function") {
                await tx.$executeRaw`SET TRANSACTION READ ONLY`;
              }
              return readRosterCounts(tx);
            },
            { isolationLevel: "RepeatableRead" },
          )
        : readRosterCounts(ctx.db);

    const [rosterCounts, pendingSignup, recentSessions] = await Promise.all([
      rosterCountsPromise,
      getPendingSignupSummary(ctx.db),
      fetchRecentSessionBlocks(ctx.db, month, 8),
    ]);

    return {
      pairingsCount: rosterCounts.pairingsCount,
      activeTutees: rosterCounts.activeTutees,
      pendingTutees: pendingSignup.pendingSignupsCount,
      recentSessions: recentSessions.map((s) => ({
        id: s.id,
        date: s.date,
        tutorStatus: s.tutorStatus,
        shCount: s.shCount,
        tutor: s.tutor,
        pairing: s.pairing,
        tutees: s.tutees,
      })),
    };
  }),

  /**
   * Server-filtered single-query feed for `/admin/activity`.
   * Resolves staff vs observer projection server-side from `ctx.portalAccess`,
   * preserves `finalizeDueOptOuts` lifecycle ordering on root `ctx.db`, and gates
   * optional `CREW` / `DISCIPLINE` queries on effective program features.
   */
  activityFeed: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const elevated =
      !isViewer && ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role);
    const canSeeApprovals =
      elevated && ["HEAD", "ADMIN"].includes(ctx.session.role);
    const now = new Date();
    const month = monthKey(now);

    // Preserve lazy opt-out finalization before reading pending tutee removals,
    // running on root `ctx.db` outside any snapshot transaction concurrently with
    // the read-only feature-flag lookup.
    const [, features] = await Promise.all([
      finalizeDueOptOuts(ctx.db),
      getFeatures(ctx.db),
    ]);

    const [
      pendingSignup,
      staffCounts,
      rawPendingTutees,
      openApps,
      tutorReqs,
      pendingOptOuts,
      sessionFlags,
      crewApps,
      crewReqs,
      pendingCards,
      recentSessions,
    ] = await Promise.all([
      getPendingSignupSummary(ctx.db, { includeIntakeRows: elevated }),
      elevated
        ? ctx.db
            .$queryRaw<
              {
                studentAppeals: number;
                accountAppeals: number;
                translationDrafts: number;
                approvalRequests: number;
              }[]
            >`
              SELECT
                (CASE WHEN ${features.DISCIPLINE} THEN (SELECT COUNT(*)::int FROM "StudentAppeal" WHERE state = 'PENDING') ELSE 0 END) AS "studentAppeals",
                (SELECT COUNT(*)::int FROM "AccountAppeal" WHERE state = 'PENDING') AS "accountAppeals",
                (SELECT COUNT(*)::int FROM "TranslationDraft" WHERE state = 'PENDING') AS "translationDrafts",
                (CASE WHEN ${canSeeApprovals} THEN (SELECT COUNT(*)::int FROM "ApprovalRequest" WHERE state = 'PENDING') ELSE 0 END) AS "approvalRequests"
            `
            .then(([row]) => ({
              studentAppeals: features.DISCIPLINE
                ? (row?.studentAppeals ?? 0)
                : 0,
              accountAppeals: row?.accountAppeals ?? 0,
              translationDrafts: row?.translationDrafts ?? 0,
              approvalRequests: canSeeApprovals
                ? (row?.approvalRequests ?? 0)
                : null,
            }))
        : Promise.resolve(null),
      ctx.db.tutee.findMany({
        where: { status: "PENDING" },
        orderBy: [{ createdAt: "asc" }, { englishName: "asc" }],
        select: {
          id: true,
          englishName: true,
          email: true,
          createdAt: true,
          firstChoice: { select: { name: true } },
          user: {
            select: {
              id: true,
              username: true,
              email: true,
              emailVerifiedAt: true,
            },
          },
        },
      }),
      ctx.db.tutorApplication.findMany({
        where: {
          invalidatedAt: null,
          status: { in: ["PENDING", "INTERVIEW"] },
        },
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
        select: {
          id: true,
          name: true,
          status: true,
          _count: { select: { interviewers: true, votes: true } },
        },
      }),
      ctx.db.tutorStatusRequest.findMany({
        where: { state: "PENDING" },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          kind: true,
          eligibleAt: true,
          tutor: { select: { englishName: true } },
        },
      }),
      ctx.db.tuteeRemovalRequest.findMany({
        where: { kind: "VOLUNTARY", state: "PENDING" },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          eligibleAt: true,
          requestedByTutorId: true,
          tutee: { select: { englishName: true } },
        },
      }),
      ctx.db.sessionFlag.findMany({
        where: { state: "PENDING" },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          decisionNote: true,
          expected: true,
          observed: true,
          tutor: { select: { englishName: true } },
          session: {
            select: {
              date: true,
              pairing: { select: { subject: true } },
            },
          },
        },
      }),
      features.CREW
        ? ctx.db.crewApplication.findMany({
            where: { status: "PENDING" },
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              name: true,
              gradeLevel: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
      features.CREW
        ? ctx.db.crewStatusRequest.findMany({
            where: { state: "PENDING" },
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              kind: true,
              eligibleAt: true,
              user: { select: { name: true, username: true } },
            },
          })
        : Promise.resolve([]),
      features.DISCIPLINE
        ? ctx.db.disciplinaryCard.findMany({
            where: { reviewStatus: "PENDING" },
            orderBy: [{ createdAt: "desc" }],
            select: {
              id: true,
              color: true,
              source: true,
              reason: true,
              tutee: { select: { englishName: true } },
              issuedByTutor: { select: { englishName: true } },
            },
          })
        : Promise.resolve([]),
      fetchRecentSessionBlocks(ctx.db, month, 10),
    ]);

    const invalidTuteeIds = new Set(pendingSignup.invalidLegacyTuteeIds);
    const linkedSurveyTutees = new Set(pendingSignup.linkedTuteeIds);
    const unlinkedMissingOwnerIds = rawPendingTutees
      .filter((row) => {
        if (row.user) return false;
        if (invalidTuteeIds.has(row.id)) return false;
        if (elevated && linkedSurveyTutees.has(row.id)) return false;
        return !pendingSignup.resolvedLegacyOwnerIds.has(row.id);
      })
      .map((row) => row.id);
    const removalTutorIds = [
      ...new Set(
        pendingOptOuts
          .map((row) => row.requestedByTutorId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const [extraRetainedOwners, removalTutors] = await Promise.all([
      unlinkedMissingOwnerIds.length
        ? historicalOwners(ctx.db, unlinkedMissingOwnerIds)
        : Promise.resolve(
            new Map<
              string,
              {
                username: string | null;
                email: string | null;
                emailVerifiedAt: Date | null;
              } | null
            >(),
          ),
      removalTutorIds.length
        ? ctx.db.tutor.findMany({
            where: { id: { in: removalTutorIds } },
            select: { id: true, englishName: true },
          })
        : Promise.resolve([]),
    ]);

    const tutorNameById = new Map(
      removalTutors.map((tutor) => [tutor.id, tutor.englishName]),
    );
    const getRetainedOwner = (tuteeId: string) =>
      pendingSignup.retainedLegacyOwners.get(tuteeId) ??
      extraRetainedOwners.get(tuteeId) ??
      null;

    const pendingTutees = rawPendingTutees
      .filter((row) => {
        if (invalidTuteeIds.has(row.id)) return false;
        // Only elevated staff receive replacement `intakeRows`; observers retain
        // survey-linked pending rows in the Tutee Signups panel so a positive
        // `pendingSignupCount` never displays an empty panel.
        if (elevated && linkedSurveyTutees.has(row.id)) return false;
        const owner = row.user ?? getRetainedOwner(row.id);
        if (elevated) {
          return requestEmailStatus(row.email, owner) !== "unverified";
        }
        return owner?.emailVerifiedAt !== null;
      })
      .map((row) => {
        const owner = row.user ?? getRetainedOwner(row.id);
        return {
          id: row.id,
          englishName: row.englishName,
          createdAt: row.createdAt,
          firstChoice: row.firstChoice,
          ownerUsername: owner?.username ?? null,
        };
      });

    return {
      elevated,
      features: {
        CREW: features.CREW,
        DISCIPLINE: features.DISCIPLINE,
      },
      pendingSignupCount: pendingSignup.pendingSignupsCount,
      summary:
        elevated && staffCounts
          ? {
              matching: pendingSignup.matchingCount,
              studentReviews: pendingSignup.studentReviewsCount,
              studentAppeals: staffCounts.studentAppeals,
              accountAppeals: staffCounts.accountAppeals,
              translationDrafts: staffCounts.translationDrafts,
              approvalRequests: staffCounts.approvalRequests,
              intakeRows: bySignupPriority(pendingSignup.matching).map(
                (row) => ({
                  id: row.id,
                  name: row.name,
                  username: row.username,
                  submittedAt: row.submittedAt,
                  priorityAt: row.priorityAt,
                  stage: "MATCHING" as const,
                  subjects: row.subjects.map((subject) => subject.name),
                }),
              ),
            }
          : null,
      pendingTutees,
      openApps: openApps.map((a) => ({
        id: a.id,
        name: a.name,
        status: a.status,
        interviewerCount: a._count.interviewers,
        voteCount: a._count.votes,
      })),
      openRequests: tutorReqs.map((r) => ({
        id: r.id,
        kind: r.kind,
        eligibleAt: r.eligibleAt,
        approvable:
          r.kind === "REENTRY" || (r.eligibleAt != null && r.eligibleAt <= now),
        tutor: r.tutor,
      })),
      openTuteeRequests: pendingOptOuts.map((r) => ({
        id: r.id,
        eligibleAt: r.eligibleAt,
        tutee: r.tutee,
        tutorName: r.requestedByTutorId
          ? (tutorNameById.get(r.requestedByTutorId) ?? null)
          : null,
      })),
      openFlags: sessionFlags.map((f) => ({
        id: f.id,
        date: f.session.date,
        tutor: f.tutor.englishName,
        subject: f.session.pairing.subject,
        expected: f.expected,
        observed: f.observed,
        decisionNote: isViewer ? null : f.decisionNote,
      })),
      openCrewApps: crewApps,
      openCrewReqs: crewReqs.map((r) => ({
        id: r.id,
        kind: r.kind,
        member: r.user.name ?? r.user.username ?? "—",
        canonicalName: r.user.name,
        username: r.user.username,
        eligibleAt: r.eligibleAt,
        approvable: r.kind === "REENTRY" || !r.eligibleAt || r.eligibleAt <= now,
      })),
      pendingCards: pendingCards.map((c) => ({
        id: c.id,
        color: c.color,
        source: c.source,
        reason: isViewer ? null : c.reason,
        tutee: c.tutee,
        issuedByTutor: c.issuedByTutor,
      })),
      recentSessions: recentSessions.map((s) => ({
        id: s.id,
        date: s.date,
        shCount: s.shCount,
        tutorStatus: s.tutorStatus,
        tutor: s.tutor,
        pairing: s.pairing,
      })),
    };
  }),

  /** Workload preferences are assignment context for staff, not an observer data grant. */
  assignmentWorkloads: adminProcedure.query(({ ctx }) =>
    tutorWorkloads(ctx.db),
  ),

  /** Scoped tutor subject willingness and active weekly slot IDs for authorized staff matching. */
  assignmentMatchingContext: adminProcedure.query(async ({ ctx }) => {
    // Match `isAssignableTutor` via a two-step ID-set query so willingness and
    // availability use indexed IN filters instead of correlated relation subqueries.
    const assignableTutorWhere = {
      status: "ACTIVE" as const,
      OR: [
        { user: { is: null } },
        {
          user: {
            is: {
              tutorAccessRevoked: false,
              role: { not: "VIEWER" as const },
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              OR: [
                { schoolDeparture: { is: null } },
                { schoolDeparture: { is: { reason: null } } },
                { schoolDeparture: { is: { reason: "" } } },
              ],
            },
          },
        },
      ],
    };
    const [assignableTutors, activeSubjects, activeSlots] = await Promise.all([
      ctx.db.tutor.findMany({
        where: assignableTutorWhere,
        select: { id: true },
      }),
      ctx.db.subject.findMany({
        where: { active: true },
        select: { id: true },
      }),
      ctx.db.timeSlot.findMany({
        where: { active: true },
        select: { id: true },
      }),
    ]);
    const tutorIds = assignableTutors.map((tutor) => tutor.id);
    const subjectIds = activeSubjects.map((subject) => subject.id);
    const slotIds = activeSlots.map((slot) => slot.id);
    const [willingness, availabilities] = await Promise.all([
      tutorIds.length && subjectIds.length
        ? ctx.db.tutorSubjectWillingness.findMany({
            where: {
              tutorId: { in: tutorIds },
              subjectId: { in: subjectIds },
            },
            select: { tutorId: true, subjectId: true, willing: true },
          })
        : Promise.resolve([]),
      tutorIds.length && slotIds.length
        ? ctx.db.tutorAvailability.findMany({
            where: {
              tutorId: { in: tutorIds },
              slotId: { in: slotIds },
            },
            select: { tutorId: true, slotId: true },
          })
        : Promise.resolve([]),
    ]);
    const slotIdsByTutor: Record<string, string[]> = {};
    for (const row of availabilities) {
      const list = (slotIdsByTutor[row.tutorId] ??= []);
      if (!list.includes(row.slotId)) list.push(row.slotId);
    }
    return { willingness, slotIdsByTutor };
  }),

  // --------------------------------------------------------------------------
  // Tutor roster & lifecycle requests
  // --------------------------------------------------------------------------
  tutors: viewerProcedure.query(({ ctx }) => listTutors(ctx.db)),

  createTutor: adminProcedure
    .input(createTutorInput)
    .mutation(({ ctx, input }) => createTutor(ctx.db, ctx.session, input)),

  updateTutor: adminProcedure
    .input(updateTutorInput)
    .mutation(({ ctx, input }) => updateTutor(ctx.db, ctx.session, input)),

  /**
   * Provision + invite a tutor to set up their login: ensures a `User` exists and emails a
   * "set your password" link (which also confirms their email). Only the recipient receives the
   * recovery secret; staff receive delivery status. Needs a tutor/account email.
   */
  sendTutorSetup: adminProcedure
    .input(sendTutorSetupInput)
    .mutation(({ ctx, input }) => sendTutorSetup(ctx.db, ctx.session, input)),

  /** All open (PENDING) tutor lifecycle requests, with eligibility and affected-tutee counts. */
  tutorRequests: viewerProcedure.query(({ ctx }) =>
    listTutorRequests(ctx.db, ctx.portalAccess.maskManagementData),
  ),

  /**
   * Approve or deny a tutor lifecycle request. Approving an OPT_OUT (only after its cooldown)
   * flips the tutor to OPTED_OUT; approving a REENTRY flips them back to ACTIVE. Denying just
   * closes the request. Opting-out leaves the tutor's tutees in place — use `requeueTutorTutees`
   * to send them back to the signup queue.
   */
  decideTutorRequest: adminProcedure
    .input(z.object({ requestId: cuid, approve: z.boolean() }))
    .mutation(({ ctx, input }) =>
      decideMembership(
        ctx.db,
        "tutor",
        input.requestId,
        input.approve,
        ctx.session.user,
      ),
    ),

  /**
   * Re-queue an (opted-out) tutor's tutees back onto the signup queue: set them PENDING and
   * detach them from this tutor's active-term pairings, so a coordinator can reassign them on
   * /admin/requests. Leaves session/attendance history intact.
   */
  requeueTutorTutees: adminProcedure
    .input(requeueTutorTuteesInput)
    .mutation(({ ctx, input }) =>
      requeueTutorTutees(ctx.db, ctx.session, input),
    ),

  // --------------------------------------------------------------------------
  // Tutee roster, signup assignments & removal requests
  // --------------------------------------------------------------------------
  tuteeStats: viewerProcedure.query(({ ctx }) => getTuteeStats(ctx.db)),

  tutees: viewerProcedure
    .input(
      z.object({ scope: z.enum(["current", "all"]).default("all") }).optional(),
    )
    .query(({ ctx, input }) =>
      listTutees(
        ctx.db,
        ctx.portalAccess.maskManagementData,
        input?.scope ?? "all",
      ),
    ),

  createTutee: adminProcedure
    .input(createTuteeInput)
    .mutation(({ ctx, input }) => createTutee(ctx.db, ctx.session, input)),

  updateTutee: adminProcedure
    .input(updateTuteeInput)
    .mutation(({ ctx, input }) => updateTutee(ctx.db, ctx.session, input)),

  assignTuteeToTutor: adminProcedure
    .input(assignTuteeToTutorInput)
    .mutation(({ ctx, input }) =>
      assignTuteeToTutor(ctx.db, ctx.session, input),
    ),

  assignSignup: adminProcedure
    .input(assignSignupInput)
    .mutation(({ ctx, input }) => assignSignup(ctx.db, ctx.session, input)),

  setTuteeStatus: adminProcedure
    .input(setTuteeStatusInput)
    .mutation(({ ctx, input }) => setTuteeStatus(ctx.db, ctx.session, input)),

  declineSignup: adminProcedure
    .input(legacySignupDeclineInput)
    .mutation(({ ctx, input }) =>
      declineLegacySignup(ctx.db, ctx.session.user.id, input),
    ),

  deleteTutee: adminProcedure
    .input(deleteTuteeInput)
    .mutation(({ ctx, input }) => deleteTutee(ctx.db, ctx.session, input)),

  tuteeRemovalRequests: viewerProcedure.query(({ ctx }) =>
    listTuteeRemovalRequests(ctx.db, ctx.portalAccess.maskManagementData),
  ),

  cancelTuteeOptOut: adminProcedure
    .input(cancelTuteeOptOutInput)
    .mutation(({ ctx, input }) =>
      cancelTuteeOptOut(ctx.db, ctx.session, input),
    ),

  reinstateTutee: adminProcedure
    .input(reinstateTuteeInput)
    .mutation(({ ctx, input }) => reinstateTutee(ctx.db, ctx.session, input)),
};

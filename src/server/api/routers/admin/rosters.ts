import { z } from "zod";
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
import {
  declineLegacySignup,
  legacySignupDeclineInput,
} from "~/server/legacy-signup-decline";
import { decideMembership } from "~/server/membership";
import { tutorWorkloads } from "~/server/tutor-workload";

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

  /** Workload preferences are assignment context for staff, not an observer data grant. */
  assignmentWorkloads: adminProcedure.query(({ ctx }) =>
    tutorWorkloads(ctx.db),
  ),

  /** Scoped tutor subject willingness and active weekly slot IDs for authorized staff matching. */
  assignmentMatchingContext: adminProcedure.query(async ({ ctx }) => {
    // Match `isAssignableTutor` so the projection stays bounded to active,
    // assignable tutors instead of scanning historical/inactive tutor rows.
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
    const [willingness, availabilities] = await Promise.all([
      ctx.db.tutorSubjectWillingness.findMany({
        where: {
          tutor: assignableTutorWhere,
          subject: { active: true },
        },
        select: { tutorId: true, subjectId: true, willing: true },
      }),
      ctx.db.tutorAvailability.findMany({
        where: {
          tutor: assignableTutorWhere,
          slot: { active: true },
        },
        select: { tutorId: true, slotId: true },
      }),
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

  tutees: viewerProcedure.query(({ ctx }) =>
    listTutees(ctx.db, ctx.portalAccess.maskManagementData),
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

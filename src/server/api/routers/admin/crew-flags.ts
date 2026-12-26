import { z } from "zod";
import { SESSION_FLAG_FILTERS } from "~/lib/session-flag-state";
import { cuid } from "~/server/admin/management-helpers";
import {
  adminOnlyProcedure,
  adminProcedure,
  viewerProcedure,
} from "~/server/api/trpc";
import {
  getCrewSummary,
  listCrewApplications,
  listCrewIssuedCodes,
  listCrewRequests,
  listCrewRoster,
  setCrewStatus,
  setPatrolOrder,
} from "~/server/crew/admin";
import {
  decideSessionFlag,
  listSessionFlags,
} from "~/server/crew/flag-decisions";
import { decideCrewApplication } from "~/server/crew/signup";
import { deleteAccount, deleteAccountInput } from "~/server/delete-account";
import { decideMembership } from "~/server/membership";

export const adminCrewFlagsProcedures = {
  // --------------------------------------------------------------------------
  // Crew patrols — membership + patrol order config, and the attendance-flag review queue
  // --------------------------------------------------------------------------
  /** Set a crew member's lifecycle status: ACTIVE (enable/re-enable), INACTIVE (soft-remove,
   *  revertible), or OPTED_OUT. Use a crew registration code to add a brand-new crew member. */
  setCrewStatus: adminProcedure
    .input(
      z.object({
        userId: cuid,
        status: z.enum(["ACTIVE", "INACTIVE", "OPTED_OUT"]),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
        expectedStatus: z
          .enum(["ACTIVE", "INACTIVE", "OPTED_OUT"])
          .nullable()
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setCrewStatus(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),

  /** Hard-delete a crew-only login (role CREW). Soft-remove (INACTIVE) is preferred + revertible;
   *  this is the explicit, irreversible option. Guarded to crew-only accounts so it can never nuke
   *  a tutor/admin login. Shares the hardened deleteAccount password, fingerprint, lock-order, and
   *  retention-blocker contract. */
  deleteCrewMember: adminOnlyProcedure
    .input(deleteAccountInput)
    .mutation(({ ctx, input }) =>
      deleteAccount(ctx.db, ctx.session.user.id, input, {
        crewOnly: true,
        operation: "admin.deleteCrewMember",
      }),
    ),

  /** Rooms in their current patrol order, for the order editor. */
  patrolOrder: viewerProcedure.query(({ ctx }) =>
    ctx.db.room.findMany({
      orderBy: [{ patrolOrder: "asc" }, { name: "asc" }],
      select: { id: true, name: true, patrolOrder: true },
    }),
  ),

  /** Crew members (anyone with a crewStatus) + their patrol tally. Crew hours are separate from
   *  tutoring. Crew-only logins (role CREW) can be hard-deleted; tutor-crew are managed via status. */
  crewRoster: viewerProcedure.query(({ ctx }) =>
    listCrewRoster(ctx.db, {
      maskManagementData: ctx.portalAccess.maskManagementData,
    }),
  ),

  /** Save the crew's room patrol order (roomIds in the order they should be visited). */
  setPatrolOrder: adminProcedure
    .input(
      z.object({
        roomIds: z.array(cuid).min(1).max(500),
        expectedRoomIds: z.array(cuid).max(500).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setPatrolOrder(ctx.db, ctx.session.user.id, input),
    ),

  /** Headline current-semester crew totals for the dashboard + activity: patrols, crew hours,
   *  open discrepancy flags, active members, and pending application / opt-out request counts. */
  crewSummary: viewerProcedure.query(({ ctx }) => getCrewSummary(ctx.db)),

  /** Pending crew applications (public "apply to be crew" submissions), earliest-first. */
  crewApplications: viewerProcedure.query(({ ctx }) =>
    listCrewApplications(ctx.db, {
      maskManagementData: ctx.portalAccess.maskManagementData,
    }),
  ),

  /** Accepted crew applications with an outstanding (unused, unexpired) code — so the issued code
   *  stays visible on /admin/crew where it was issued. The code is withheld from the VIEWER.
   *  Revoking the code on /admin/registration-codes reverts the application to PENDING. */
  crewIssuedCodes: viewerProcedure.query(({ ctx }) =>
    listCrewIssuedCodes(ctx.db, {
      maskManagementData: ctx.portalAccess.maskManagementData,
    }),
  ),

  /** Decide a crew application: ACCEPT issues a CREW registration code bound to the applicant's
   *  email (shown on /admin/registration-codes to hand over); REJECT closes it. */
  decideCrewApplication: adminProcedure
    .input(
      z.object({
        applicationId: cuid,
        action: z.enum(["ACCEPT", "REJECT"]),
        comment: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      decideCrewApplication(ctx.db, input, {
        id: ctx.session.user.id,
        name: ctx.session.user.name ?? null,
      }),
    ),

  /** Pending crew opt-out/reentry requests (member-initiated), earliest-first. Opt-out becomes
   *  approvable only after its recall cooldown elapses. */
  crewRequests: viewerProcedure.query(({ ctx }) =>
    listCrewRequests(ctx.db, {
      maskManagementData: ctx.portalAccess.maskManagementData,
    }),
  ),

  /** Approve or deny a crew opt-out/reentry request. Approving OPT_OUT sets crewStatus OPTED_OUT
   *  (only after the cooldown); approving REENTRY sets ACTIVE. The member is notified. */
  decideCrewRequest: adminProcedure
    .input(z.object({ requestId: cuid, action: z.enum(["APPROVE", "DENY"]) }))
    .mutation(({ ctx, input }) =>
      decideMembership(
        ctx.db,
        "crew",
        input.requestId,
        input.action === "APPROVE",
        ctx.session.user,
      ),
    ),

  /** Recorded attendance-discrepancy decisions. Default stays Pending; broader states
   * only extend this authorized read, never reopen a settled decision. */
  sessionFlags: viewerProcedure
    .input(
      z
        .object({ state: z.enum(SESSION_FLAG_FILTERS).default("PENDING") })
        .optional(),
    )
    .query(({ ctx, input }) =>
      listSessionFlags(
        ctx.db,
        { maskManagementData: ctx.portalAccess.maskManagementData },
        input,
      ),
    ),

  /**
   * Decide a flagged session: dismiss as valid, record a warning, apply a service-hour penalty
   * (a PUNISHMENT adjustment for the session's period), or escalate for removal review. Notifies
   * the tutor (except a silent dismissal).
   */
  decideSessionFlag: adminProcedure
    .input(
      z.object({
        flagId: cuid,
        action: z.enum(["DISMISS", "WARN", "PENALIZE", "ESCALATE"]),
        note: z.string().trim().max(500).optional(),
        penaltyHours: z.number().min(0).max(24).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      decideSessionFlag(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),
};

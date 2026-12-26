import { z } from "zod";
import { currentAcademicInput } from "~/lib/academics";
import { membershipSchema } from "~/lib/account-membership";
import { optionalPersonNameFields } from "~/lib/person-name";
import { REGISTRATION_KINDS } from "~/lib/registration-kind";
import { accountAppealDecisionInput } from "~/server/account-appeals";
import { accountDirectoryDetails } from "~/server/account-directory";
import {
  accountUsernameSchema,
  updateAccountUsername,
} from "~/server/account-username";
import {
  getAccountAcademicsWithHistory,
  getAccountProfile,
  issueAdminRegistrationCode,
  listAccountsDirectory,
  listPendingAppeals,
  listRegistrationCodes,
  revokeAdminRegistrationCode,
  updateAdminAccountAcademics,
  updateAdminAccountProfile,
} from "~/server/admin/accounts-directory";
import {
  decideAppeal,
  reinstateUser,
  setMemberships,
  setUserCanTranslate,
  setUserCanTutor,
  setUserRole,
  suspendUser,
  transferHead,
} from "~/server/admin/governance";
import { cuid, optionalReason } from "~/server/admin/management-helpers";
import {
  adminOnlyProcedure,
  adminProcedure,
  headProcedure,
  viewerProcedure,
} from "~/server/api/trpc";
import { issueAccountVerification } from "~/server/auth/password-reset";
import { backfillStudentUsernames } from "~/server/auth/username";
import {
  deleteAccount,
  deleteAccountInput,
  previewDeleteAccount,
} from "~/server/delete-account";
import { requestAccountSummary } from "~/server/request-account-summary";

export const adminAccountsGovernanceProcedures = {
  // Deliberate, auditable batches; verified students never acquire handles merely by reading a page.
  backfillStudentUsernames: adminOnlyProcedure
    .input(z.object({ userIds: z.array(cuid).min(1).max(100) }))
    .mutation(({ ctx, input }) =>
      backfillStudentUsernames(ctx.db, ctx.session.user.id, input.userIds),
    ),

  // --------------------------------------------------------------------------
  // Registration codes (admins + coordinators) — the security keys handed to new tutors
  // --------------------------------------------------------------------------
  /**
   * Every registration code with its status. The plaintext code + issuer email are withheld from
   * the read-only VIEWER. `issuedByEmail` is the issuing admin/coordinator's email (resolved from
   * `issuedById`; null for system-issued codes, e.g. from an accepted application). Newest-first.
   */
  registrationCodes: viewerProcedure.query(({ ctx }) =>
    listRegistrationCodes(ctx.db, {
      role: ctx.session.role,
      maskManagementData: ctx.portalAccess.maskManagementData,
    }),
  ),

  /**
   * Issue a five-character registration code for authorized staff to share.
   * Active codes remain viewable by their permitted staff audience. Optionally bind to an email and/or an existing
   * roster Tutor (so registration links to that record instead of creating a new one).
   */
  issueRegistrationCode: adminProcedure
    .input(
      z.object({
        email: z.string().email().optional(),
        tutorId: cuid.optional(),
        label: z.string().trim().max(120).optional(),
        kind: z.enum(REGISTRATION_KINDS).optional(),
        reason: optionalReason,
      }),
    )
    .mutation(({ ctx, input }) =>
      issueAdminRegistrationCode(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),

  /** Revoke an unused registration code (deletes it). Used codes stay for the record. */
  revokeRegistrationCode: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      revokeAdminRegistrationCode(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),

  // --------------------------------------------------------------------------
  // User / role management (ADMIN only)
  // --------------------------------------------------------------------------
  accountAcademics: adminProcedure
    .input(z.object({ userId: cuid }))
    .query(({ ctx, input }) =>
      getAccountAcademicsWithHistory(ctx.db, input.userId),
    ),

  updateAccountAcademics: adminProcedure
    .input(currentAcademicInput.extend({ userId: cuid }))
    .mutation(({ ctx, input }) =>
      updateAdminAccountAcademics(ctx.db, ctx.session.user.id, input),
    ),

  updateAccountUsername: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        username: accountUsernameSchema,
        expectedProfileVersion: z.number().int().nonnegative(),
        reason: optionalReason,
      }),
    )
    .mutation(({ ctx, input }) =>
      updateAccountUsername(ctx.db, ctx.session.user.id, input),
    ),

  updateAccountProfile: adminProcedure
    .input(
      z.object({
        userId: cuid,
        ...optionalPersonNameFields,
        name: z.string().trim().max(200),
        alternativeNames: z.string().trim().max(200).nullable(),
        expectedProfileVersion: z.number().int().nonnegative(),
        reason: optionalReason,
      }),
    )
    .mutation(({ ctx, input }) =>
      updateAdminAccountProfile(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),

  sendAccountVerification: adminProcedure
    .input(z.object({ userId: cuid }))
    .mutation(({ ctx, input }) =>
      issueAccountVerification(input.userId, ctx.session.user.id, ctx.db),
    ),

  accountDetails: adminProcedure
    .input(
      z.union([
        z.object({ userId: cuid }),
        z.object({ tutorId: cuid }),
        z.object({ tuteeId: cuid }),
      ]),
    )
    .query(({ ctx, input }) => accountDirectoryDetails(ctx.db, input)),

  requestAccountSummary: adminProcedure
    .input(
      z
        .object({
          surveyId: cuid.optional(),
          tuteeId: cuid.optional(),
        })
        .refine((value) => Boolean(value.surveyId ?? value.tuteeId), {
          message: "Either surveyId or tuteeId is required.",
        }),
    )
    .query(({ ctx, input }) => requestAccountSummary(ctx.db, input)),

  // A grouped live login can be edited independently of the directory's chosen
  // representative. Returning its exact version keeps conflict reload explicit.
  accountProfile: adminProcedure
    .input(z.object({ userId: cuid }))
    .query(({ ctx, input }) => getAccountProfile(ctx.db, input.userId)),

  /**
   * Unified account list for the Users & Roles page: every login plus any admin-created tutor
   * that doesn't have a login yet (so they can be invited from here). Each row carries the
   * tutor's account/setup status and a `isSelf` flag; `caller` lets the client gate controls
   * (coordinators may only send links + toggle their own "can tutor"). ADMIN or COORDINATOR only.
   */
  accounts: adminProcedure.query(({ ctx }) =>
    listAccountsDirectory(ctx.db, {
      id: ctx.session.user.id,
      role: ctx.session.role,
    }),
  ),

  /** Admin and Head apply non-Head role changes directly.
   * Leadership transfer stays separate and credentials never enter saved proposals. */
  setUserRole: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        role: z.enum(["STUDENT", "VIEWER", "TUTOR", "COORDINATOR", "ADMIN"]),
        confirmPassword: z.string().min(1).max(1024),
      }),
    )
    .mutation(({ ctx, input }) =>
      setUserRole(ctx.db, ctx.session.user.id, input),
    ),

  /** Apply a complete badge set atomically. Approval replays use the reviewer's fresh identity;
   * password values are never stored inside proposal evidence. Links/history survive removal. */
  setMemberships: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        membership: membershipSchema,
        confirmPassword: z.string().min(1).max(1024).optional(),
        reason: optionalReason,
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(({ ctx, input }) => setMemberships(ctx, input)),

  /**
   * Transfer leadership (HEAD only). Demotes the current head to ADMIN and promotes the target
   * (an ADMIN or COORDINATOR) to HEAD, in one transaction — so there is always exactly one head
   * and the head can't accidentally leave the program leaderless.
   */
  transferHead: headProcedure
    .input(
      z.object({ userId: cuid, confirmPassword: z.string().min(1).max(1024) }),
    )
    .mutation(({ ctx, input }) =>
      transferHead(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),

  /**
   * Delete a login account (Admin/Head, identity-confirmed). The linked Tutor record is NOT
   * deleted — the user's tutor link is dropped first so its username/class/history stay on the
   * roster. A fresh invitation is a separate account-creation decision, not deletion undo. The login's personal rows
   * (notifications, acks, verification codes, reset tokens) cascade away; authored content
   * (announcements, card reviews, policy edits) is detached (set-null), not lost. You cannot
   * delete yourself or another head — transfer leadership first.
   */
  previewDeleteUser: adminOnlyProcedure
    .input(z.object({ userId: cuid }))
    .query(({ ctx, input }) =>
      previewDeleteAccount(ctx.db, ctx.session.user.id, input.userId),
    ),

  deleteUser: adminOnlyProcedure
    .input(deleteAccountInput)
    .mutation(({ ctx, input }) =>
      deleteAccount(ctx.db, ctx.session.user.id, input),
    ),

  /** Assign (or unassign) a user as a translator — grants access to the /localization editor. */
  setUserCanTranslate: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        canTranslate: z.boolean(),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setUserCanTranslate(ctx.db, ctx.session.user.id, input),
    ),

  /** Suspend a suspicious viewer (VIEWER) account: blocks access until reinstated; the user is
   *  notified and can appeal. Scoped to viewer accounts so it can't lock out staff. */
  suspendUser: adminProcedure
    .input(
      z.object({
        userId: cuid,
        reason: z.string().trim().max(1000).optional(),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      suspendUser(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),

  /** Reinstate a suspended account (clears suspension, approves any pending appeal). */
  reinstateUser: adminProcedure
    .input(
      z.object({
        userId: cuid,
        reason: optionalReason,
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      reinstateUser(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),

  /** Pending reinstatement appeals from suspended users. */
  appeals: adminProcedure.query(({ ctx }) => listPendingAppeals(ctx.db)),

  /** Decide an appeal: APPROVE reinstates the account; DENY keeps it suspended. User notified. */
  decideAppeal: adminProcedure
    .input(accountAppealDecisionInput)
    .mutation(({ ctx, input }) =>
      decideAppeal(
        ctx.db,
        { id: ctx.session.user.id, name: ctx.session.user.name },
        input,
      ),
    ),

  /**
   * Let an admin/coordinator also tutor: link the user to an (active) Tutor record so they get
   * a tutor area. Re-enables an existing linked/email-matched tutor, or creates one from their
   * name. Disabling revokes tutor access and archives the tutor, retaining the linked identity
   * and history. Re-enabling reactivates the same linked record.
   */
  setUserCanTutor: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        canTutor: z.boolean(),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setUserCanTutor(ctx.db, ctx.session.user.id, input),
    ),
};

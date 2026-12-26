import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { currentAcademicInput } from "~/lib/academics";
import { membershipSchema } from "~/lib/account-membership";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { optionalPersonNameFields } from "~/lib/person-name";
import { completeRequiredProfileInput } from "~/lib/profile-completion";
import { confirmCurrentAccountAcademics } from "~/server/academics";
import { updateAccountProfile } from "~/server/account-profile";
import {
  getEmailSettings,
  getNotificationPreferences,
  saveEmailPreferences,
  saveNotificationPreferences,
  setEmailPreferencesInput,
  setNotificationPreferencesInput,
} from "~/server/account/notification-preferences";
import {
  getAccountAcademicHistory,
  getAccountIdentity,
  requestAccountMemberships,
} from "~/server/account/profile";
import {
  getAccountSuspension,
  requestSecurityStepUpCode,
  revokeAllAccountSessions,
  setAccountTwoFactorEnabled,
  submitAccountAppeal,
} from "~/server/account/security";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
  confirmSecondaryEmail,
  manageSecondaryEmail,
  requestSecondaryEmail,
} from "~/server/auth/account-emails";
import {
  confirmEmailChange,
  requestEmailChange,
} from "~/server/auth/email-change";
import {
  changePasswordInput,
  changeSelfPassword,
  requestPasswordChangeCodeInput,
  requestSelfPasswordChangeCode,
} from "~/server/auth/password-change";
import {
  completeRequiredAccountProfile,
  getProfileCompletionStatus,
} from "~/server/profile-completion";

/**
 * Self-service account router — the signed-in user's own login (any role). Used by the admin/
 * coordinator account page (and available to viewers, who may still manage their own password).
 * Kept separate from the tutor router so an account without a linked tutor can use it.
 */
export const accountRouter = createTRPCRouter({
  notificationPreferences: protectedProcedure.query(({ ctx }) =>
    getNotificationPreferences(ctx.db, ctx.session.user.id),
  ),
  setNotificationPreferences: protectedProcedure
    .input(setNotificationPreferencesInput)
    .mutation(({ ctx, input }) =>
      saveNotificationPreferences(ctx.db, ctx.session.user.id, input),
    ),
  updateAcademics: protectedProcedure
    .input(currentAcademicInput)
    .mutation(({ ctx, input }) =>
      confirmCurrentAccountAcademics(ctx.db, ctx.session.user.id, input, {
        actorId: ctx.session.user.id,
        source: "SELF_SERVICE",
      }),
    ),
  academicHistory: protectedProcedure.query(({ ctx }) =>
    getAccountAcademicHistory(ctx.db, ctx.session.user.id),
  ),
  requestMemberships: protectedProcedure
    .input(membershipSchema)
    .mutation(({ ctx, input }) =>
      requestAccountMemberships(ctx.session, input),
    ),
  emailSettings: protectedProcedure.query(({ ctx }) =>
    getEmailSettings(ctx.db, ctx.session.user.id),
  ),
  setEmailPreferences: protectedProcedure
    .input(setEmailPreferencesInput)
    .mutation(({ ctx, input }) =>
      saveEmailPreferences(ctx.db, ctx.session.user.id, input),
    ),
  requestSecurityStepUpCode: protectedProcedure
    .input(
      z.object({
        operation: z.enum([
          "disable_2fa",
          "request_email_change",
          "request_secondary_email",
          "manage_secondary_email",
        ]),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
      }),
    )
    .mutation(({ ctx, input }) =>
      requestSecurityStepUpCode(ctx.db, ctx.session.user.id, input),
    ),
  requestSecondaryEmail: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
        stepUpCode: z.string().trim().max(30).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requestSecondaryEmail(
        ctx.session.user.id,
        input.email,
        input.currentPassword,
        ctx.db,
        input.stepUpCode,
      );
      return { ok: true };
    }),
  confirmSecondaryEmail: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        code: z.string().trim().min(1).max(30),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (
        !(await confirmSecondaryEmail(
          ctx.session.user.id,
          input.email,
          input.code,
          ctx.db,
        ))
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The code is incorrect or expired.",
        });
      return { ok: true };
    }),
  manageSecondaryEmail: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
        action: z.enum(["primary", "remove"]),
        stepUpCode: z.string().trim().max(30).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await manageSecondaryEmail(
        ctx.session.user.id,
        input.email,
        input.currentPassword,
        input.action,
        ctx.db,
        input.stepUpCode,
      );
      return { ok: true };
    }),
  requestEmailChange: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
        stepUpCode: z.string().trim().max(30).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requestEmailChange(
        ctx.session.user.id,
        input.email,
        input.currentPassword,
        ctx.db,
        input.stepUpCode,
      );
      return { ok: true };
    }),
  confirmEmailChange: protectedProcedure
    .input(z.object({ code: z.string().min(1).max(30) }))
    .mutation(async ({ ctx, input }) => {
      if (!(await confirmEmailChange(ctx.session.user.id, input.code, ctx.db)))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The code is incorrect or expired.",
        });
      return { ok: true };
    }),
  /** The caller's own login identity (name, username, email, role, tutor link). */
  me: protectedProcedure.query(({ ctx }) =>
    getAccountIdentity(ctx.db, ctx.session.user.id),
  ),

  /** Check whether this account still has incomplete required profile/tutor fields. */
  profileCompletion: protectedProcedure.query(({ ctx }) =>
    getProfileCompletionStatus(ctx.db, ctx.session.user.id),
  ),

  /** Resolve all incomplete required profile/tutor fields atomically from the completion dialog. */
  completeRequiredProfile: protectedProcedure
    .input(completeRequiredProfileInput)
    .mutation(({ ctx, input }) =>
      completeRequiredAccountProfile(ctx.db, ctx.session.user.id, input),
    ),

  /** The caller's suspension state + their latest appeal — drives the /suspended screen. */
  suspension: protectedProcedure.query(({ ctx }) =>
    getAccountSuspension(ctx.db, ctx.session.user.id),
  ),

  /** Submit an appeal for reinstatement (suspended accounts only; one pending at a time). */
  submitAppeal: protectedProcedure
    .input(
      z.object({ message: z.string().trim().min(1, "Tell us why.").max(1000) }),
    )
    .mutation(({ ctx, input }) =>
      submitAccountAppeal(ctx.db, ctx.session.user.id, input.message),
    ),

  /** Update the caller's display name. */
  updateName: protectedProcedure
    .input(
      z.object({
        ...optionalPersonNameFields,
        name: z.string().trim().max(200),
        alternativeNames: z.string().trim().max(200).nullable().optional(),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await updateAccountProfile(ctx.db, ctx.session.user.id, input, {
        requireExpectedVersion: input.expectedProfileVersion !== undefined,
      });
      return { ok: true };
    }),

  /**
   * Enable or disable login email 2FA for the caller. Requiring the current password prevents a
   * stolen session from silently weakening or strengthening authentication. When EMAIL_2FA is
   * enabled and 2FA is currently on, disabling requires an existing-factor step-up code sent to
   * the user's current verified primary email (no silent SMTP-outage downgrade).
   */
  setTwoFactorEnabled: protectedProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
        stepUpCode: z.string().trim().max(30).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setAccountTwoFactorEnabled(ctx.db, ctx.session.user.id, input),
    ),

  /**
   * Self-service "sign out all devices": stamps `sessionRevokedAt` (which triggers the DB-owned
   * `sessionVersion` increment), revokes outstanding login/step-up codes, and records an AuditLog.
   */
  revokeAllSessions: protectedProcedure.mutation(({ ctx }) =>
    revokeAllAccountSessions(ctx.db, ctx.session.user.id),
  ),

  /**
   * Step 1 of a password change: verify the current password, then email a one-time verification
   * code (step-up 2FA). Returns the masked address it was sent to. The code is required in
   * `changePassword`. Fails closed for a passwordless account (finish setup first).
   */
  requestPasswordChangeCode: protectedProcedure
    .input(requestPasswordChangeCodeInput)
    .mutation(({ ctx, input }) =>
      requestSelfPasswordChangeCode(ctx.db, ctx.session.user.id, input),
    ),

  /**
   * Step 2: change the password. Requires the current password AND the emailed verification code
   * (issued by `requestPasswordChangeCode`). The code is single-use and expiring.
   */
  changePassword: protectedProcedure
    .input(changePasswordInput)
    .mutation(({ ctx, input }) =>
      changeSelfPassword(ctx.db, ctx.session.user.id, input),
    ),
});

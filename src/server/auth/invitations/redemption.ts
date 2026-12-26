import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { notificationInAppEvent } from "~/lib/notification-details";
import { isManagementCode } from "~/lib/registration-kind";
import { db } from "~/server/db";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { getFeatures } from "~/server/program/features";
import { lockAccountProfile } from "~/server/account-profile";
import { completeStudentSignupIntent } from "~/server/student-signup-intents";
import { confirmSurvey } from "~/server/student-survey";
import { completeHistoryAccount } from "~/server/history-account-setup";
import { notifyAdmins } from "~/server/notifications/create";
import { lockUsernameNamespace } from "../username";
import { hashPasswordAsync, newPasswordPolicyError } from "../password";
import { completeViewerSignup } from "../viewer-signup";
import { registrationCompletionProof } from "../registration-codes";
import {
  completeRegistration,
  lockManagementRegistrationTables,
} from "../registration-redemption";
import {
  invalid,
  conflict,
  MAX_ATTEMPTS,
  isTopLevelClient,
  recordInvitationLifecycle,
  invitationEmailOwner,
  lockedInvitationOwner,
  proofFor,
  equal,
  receiptKind,
  receiptAcademicConfirmation,
  sourceState,
  type invitationProfile,
} from "./primitives";

/** Auth.js calls this purpose-specific verifier; no staff code, password replacement or
 * client-selected user ID can create a session. Only invitations that created initial
 * credentials for a brand-new or previously passwordless account (`createdCredentialsAt !== null`)
 * may complete passwordless sign-in; established password-bearing accounts must use `/signin`. */
export async function consumeInvitationLogin(
  invitationId: string,
  proof: string,
) {
  // Lock-free preflight: reject unknown, unverified, uncompleted, non-initial-credential,
  // expired, consumed, or forged-proof login exchanges before acquiring global locks.
  const preRow = await db.accountInvitation.findUnique({
    where: { id: invitationId },
  });
  if (
    !preRow?.verifiedAt ||
    !preRow.completedAt ||
    !preRow.createdCredentialsAt ||
    preRow.expiresAt <= new Date() ||
    preRow.loginUsedAt ||
    !equal(proof, proofFor(preRow))
  )
    return null;
  return db.$transaction(async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockEntity(tx, `account-invitation-id:${invitationId}`);
    const row = await tx.accountInvitation.findUnique({
      where: { id: invitationId },
    });
    if (
      !row?.verifiedAt ||
      !row.completedAt ||
      !row.createdCredentialsAt ||
      row.expiresAt <= new Date() ||
      row.loginUsedAt ||
      !equal(proof, proofFor(row))
    )
      return null;
    const owner = await lockedInvitationOwner(tx, row);
    if (
      !owner ||
      owner.mergedIntoId ||
      owner.recoveryVoidedAt ||
      !owner.passwordHash ||
      owner.id !== row.accountId ||
      owner.sessionVersion !== row.sessionVersion
    )
      return null;
    if (owner.twoFactorEnabled && (await getFeatures(tx)).EMAIL_2FA)
      return null;
    const consumed = await tx.accountInvitation.update({
      where: { id: row.id },
      data: { loginUsedAt: new Date() },
    });
    await recordInvitationLifecycle(
      tx,
      consumed,
      "accountInvitation.login",
      row,
      owner.id,
    );
    return {
      id: owner.id,
      name: owner.name,
      email: owner.email,
      sessionVersion: owner.sessionVersion,
    };
  });
}

/** The source write and completion receipt commit together. Retrying a lost successful
 * response returns its receipt and never rotates credentials or repeats membership writes. */
export async function redeemAccountInvitation(
  client: DomainDb,
  input: z.infer<typeof invitationProfile>,
  userId?: string,
  loginOnly = false,
) {
  // Lock-free preflight: reject unknown, unverified, forged-proof, or expired/exhausted
  // redemptions before acquiring global `program:period` and `username-namespace` locks.
  if (isTopLevelClient(client)) {
    const preRow = await client.accountInvitation.findUnique({
      where: { id: input.invitationId },
    });
    if (!preRow?.verifiedAt || !equal(input.proof, proofFor(preRow)))
      throw invalid();
    if (
      !preRow.completedAt &&
      (preRow.expiresAt <= new Date() || preRow.attempts >= MAX_ATTEMPTS)
    )
      throw invalid();
  }
  return inTransaction(client, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockEntity(tx, `account-invitation-id:${input.invitationId}`);
    const row = await tx.accountInvitation.findUnique({
      where: { id: input.invitationId },
    });
    if (!row?.verifiedAt || !equal(input.proof, proofFor(row))) throw invalid();
    if (row.completedAt)
      return {
        ok: true,
        completed: true,
        kind: receiptKind(row),
        academicConfirmationRequired: receiptAcademicConfirmation(row),
      };
    if (row.expiresAt <= new Date() || row.attempts >= MAX_ATTEMPTS)
      throw invalid();
    const state = await sourceState(tx, row);
    const managementStaff = Boolean(
      state.staff && isManagementCode(state.staff.kind),
    );
    if (managementStaff) {
      // Acquire account-profile advisory lock and SHARE ROW EXCLUSIVE table fence
      // before lockedInvitationOwner takes User FOR UPDATE, avoiding a lock-upgrade deadlock.
      const candidate = await invitationEmailOwner(tx, row.email);
      if (candidate) await lockEntity(tx, `account-profile:${candidate.id}`);
      await lockManagementRegistrationTables(tx);
    }
    const owner = await lockedInvitationOwner(tx, row);
    // Server sign-in may finish only an established account's Viewer request. Every
    // invitation that adds participation retains the explicit user review boundary.
    if (loginOnly && (!state.viewer || !owner?.passwordHash)) throw invalid();
    if (owner) {
      await lockAccountProfile(tx, owner.id);
      if (
        owner.mergedIntoId ||
        owner.recoveryVoidedAt ||
        owner.id !== row.accountId ||
        owner.sessionVersion !== row.sessionVersion
      )
        throw conflict();
      // A genuinely unfinished account has no password; its mailbox proof completes setup.
      if (owner.passwordHash && owner.id !== userId)
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "INVITATION_SIGN_IN_REQUIRED",
        });
      if (owner.suspendedAt && state.source.type !== "viewer")
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "INVITATION_PARTICIPATION_RESTRICTED",
        });
    } else if (row.accountId) throw conflict();
    const hadPasswordBefore = Boolean(owner?.passwordHash);
    if (!hadPasswordBefore && !input.password)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "INVITATION_PASSWORD_REQUIRED",
      });
    if (!hadPasswordBefore && input.password) {
      const policyError = newPasswordPolicyError(input.password, {
        email: owner?.email ?? row.email,
        username: owner?.username,
      });
      if (policyError) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: policyError,
        });
      }
    }
    // Complete genuinely missing credentials only. Existing passwords and forced-change
    // flags are not reset by accepting participation; deliberate recovery remains separate.
    // The staged source checks the credential generation captured at issuance. Complete
    // it before our own authorized missing-password write increments that generation.
    // Application-backed tutor redemption owns credential creation and its fresh
    // admission-generation fence in completeRegistration below.
    if (
      owner &&
      !owner.passwordHash &&
      !state.signupIntent &&
      !(state.staff?.kind === "TUTOR" && state.staff.applicationId)
    )
      await tx.user.update({
        where: { id: owner.id },
        data: {
          passwordHash: await hashPasswordAsync(input.password!),
          mustChangePassword: false,
          ...(row.email === owner.email ? { emailVerifiedAt: new Date() } : {}),
        },
      });
    // Accepting a code delivered to the canonical primary address proves that address,
    // even when credentials already exist. A verified alias never proves the primary.
    if (row.email === owner?.email && !owner.emailVerifiedAt)
      await tx.user.update({
        where: { id: owner.id },
        data: { emailVerifiedAt: new Date() },
      });
    let academicConfirmationRequired = false;
    if (state.staff) {
      const staff = state.staff;
      const result = await completeRegistration(
        staff,
        {
          ...input,
          authenticatedUserId: owner?.id,
          emailLocale: normalizeEmailLocale(row.emailLocale),
          completionProof: registrationCompletionProof(
            "invitation",
            staff.id,
            staff.emailCodeHash!,
            staff.emailVerifiedAt!,
          ),
        },
        tx,
        { skipLock: Boolean(owner), skipTableLock: managementStaff },
      );
      if (!result.ok) throw conflict();
      academicConfirmationRequired = Boolean(
        result.academicConfirmationRequired,
      );
    } else if (state.viewer) {
      if (owner) {
        await tx.viewerSignup.update({
          where: { id: state.viewer.id },
          data: { usedAt: new Date() },
        });
      } else {
        const result = await completeViewerSignup(
          row.email,
          input.password!,
          registrationCompletionProof(
            "viewer",
            state.viewer.id,
            state.viewer.codeHash,
            state.viewer.verifiedAt!,
          ),
          tx,
        );
        if (!result.ok) throw conflict();
        await notifyAdmins(
          {
            ...notificationInAppEvent("viewer_registered", undefined, {
              en: `${state.viewer.name} registered with read-only Viewer access.`,
              zh: `${state.viewer.name} 已注册并获得只读观察员权限。`,
            }),
            title: "New viewer account",
            body: "A new read-only viewer registered to follow the program.",
            link: "/admin/users",
          },
          undefined,
          tx,
        );
      }
    } else if (state.signupIntent) {
      await completeStudentSignupIntent(
        tx,
        state.signupIntent.intent.id,
        owner?.id,
        input.password,
      );
      if (
        owner &&
        !owner.passwordHash &&
        !(
          await tx.user.findUniqueOrThrow({
            where: { id: owner.id },
            select: { passwordHash: true },
          })
        ).passwordHash
      )
        await tx.user.update({
          where: { id: owner.id },
          data: {
            passwordHash: await hashPasswordAsync(input.password!),
            mustChangePassword: false,
            ...(row.email === owner.email
              ? { emailVerifiedAt: new Date() }
              : {}),
          },
        });
    } else if (state.survey) {
      await confirmSurvey(tx, state.survey.tokenHash, input.password, {
        tokenIsDigest: true,
        authenticatedUserId: owner?.id,
      });
    } else if (state.history) {
      const invite = state.history.invite;
      if (!owner)
        await completeHistoryAccount(tx, {
          token: invite.tokenHash,
          tokenIsDigest: true,
          email: row.email,
          password: input.password!,
          completionProof: registrationCompletionProof(
            "history",
            invite.tokenHash,
            invite.setupCodeHash!,
            invite.setupVerifiedAt!,
          ),
        });
    }
    const account = await invitationEmailOwner(tx, row.email);
    if (!account) throw conflict();
    const resultKind = owner && state.viewer ? "LOGIN" : row.kind;
    const completedAt = new Date();
    const createdCredentials =
      !hadPasswordBefore && Boolean(account.passwordHash);
    const completed = await tx.accountInvitation.update({
      where: { id: row.id },
      data: {
        completedAt,
        createdCredentialsAt: createdCredentials ? completedAt : null,
        completedUserId: account.id,
        accountId: account.id,
        sessionVersion: account.sessionVersion,
        receipt: {
          kind: resultKind,
          userId: account.id,
          academicConfirmationRequired,
        },
      },
    });
    await recordInvitationLifecycle(
      tx,
      completed,
      "accountInvitation.redeem",
      row,
      account.id,
    );
    return {
      ok: true,
      completed: true,
      kind: resultKind,
      academicConfirmationRequired,
    };
  });
}

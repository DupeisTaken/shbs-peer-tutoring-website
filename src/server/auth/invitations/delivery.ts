import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../../../generated/prisma";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { invitationPurpose } from "~/server/email/required-notice-details";
import { invitationVerificationEmailCopy } from "~/server/email/direct-email-copy";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { sendEmailWithReceipt } from "~/server/email/direct-delivery";
import { emailOrigin } from "~/server/email/urls";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { validSurvey } from "~/server/student-survey";
import { setupInvitation } from "~/server/history-account-setup";
import { lockUsernameNamespace } from "../username";
import {
  hashCode,
  freshEmailCode,
  registrationCompletionProof,
} from "../registration-codes";
import {
  invalid,
  conflict,
  TTL,
  MAX_ATTEMPTS,
  isTopLevelClient,
  recordInvitationLifecycle,
  invitationEmailOwner,
  lockedInvitationOwner,
  equal,
  sourceState,
  sourceEmailLocale,
  displayedInvitationCode,
  invitationReceipt,
  recordPublicInvitationProof,
  inFlightDeliveries,
  registerInFlightDelivery,
  clearInFlightDelivery,
  type DeliverAccountInvitationInput,
  type InvitationReceipt,
  type InvitationEmailMessage,
  type StagedAccountInvitation,
} from "./primitives";

/** Compatibility adapters accept the exact outstanding proof, never a posted account ID.
 * Viewer verification still issues a distinct emailed invitation before any account write. */
export async function issueViewerAccountInvitation(
  client: DomainDb,
  email: string,
  proof: string,
  display = false,
) {
  const row = await client.viewerSignup.findUnique({
    where: { email: email.trim().toLowerCase() },
  });
  if (
    !row?.verifiedAt ||
    row.usedAt ||
    row.codeExpiresAt <= new Date() ||
    !equal(
      proof,
      registrationCompletionProof(
        "viewer",
        row.id,
        row.codeHash,
        row.verifiedAt,
      ),
    )
  )
    throw invalid();
  return deliverAccountInvitation(client, {
    display,
    kind: "VIEWER",
    email: row.email,
    sourceKey: `viewer:${row.id}:${row.codeHash}:${row.verifiedAt.toISOString()}`,
    source: {
      type: "viewer",
      id: row.id,
      challenge: row.codeHash,
      verifiedAt: row.verifiedAt.toISOString(),
    },
  });
}

export async function issueHistoryAccountInvitation(
  client: DomainDb,
  input: { token: string; email: string; completionProof: string },
  display = false,
) {
  if (!display && !isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "SIGNUP_MAIL_FAILED",
    });
  const topLevel = isTopLevelClient(client);
  let staged: StagedAccountInvitation | undefined;
  try {
    staged = await inTransaction(client, async (tx) => {
      const { invite } = await setupInvitation(tx, input.token, input.email);
      if (
        !invite.setupVerifiedAt ||
        !invite.setupCodeHash ||
        !invite.setupCodeExpiresAt ||
        invite.setupCodeExpiresAt <= new Date() ||
        !equal(
          input.completionProof,
          registrationCompletionProof(
            "history",
            invite.tokenHash,
            invite.setupCodeHash,
            invite.setupVerifiedAt,
          ),
        )
      )
        throw invalid();
      staged = await stageAccountInvitation(
        tx,
        {
          display,
          kind: "HISTORY",
          email: invite.email,
          sourceKey: `history:${invite.tokenHash}:${invite.setupCodeHash}`,
          source: {
            type: "history",
            tokenHash: invite.tokenHash,
            challenge: invite.setupCodeHash,
            verifiedAt: invite.setupVerifiedAt.toISOString(),
          },
        },
        { deferSend: topLevel && !display },
      );
      return staged;
    });
  } catch (error) {
    abortStagedAccountInvitation(staged, error);
    throw error;
  }
  return dispatchStagedAccountInvitation(client, staged);
}

export async function issueSurveyAccountInvitation(
  client: DomainDb,
  token: string,
) {
  const survey = await validSurvey(client, token);
  return deliverAccountInvitation(client, {
    kind: "TUTEE",
    email: survey.email,
    sourceKey: `tutee:${survey.id}:${survey.tokenHash}`,
    source: { type: "tutee", tokenHash: survey.tokenHash },
  });
}

/** Stage an account invitation inside an active transaction. When `deferSend` is true,
 * SMTP I/O and issuance audit recording are returned for `dispatchStagedAccountInvitation`
 * to execute after the transaction commits and releases global advisory locks. */
export async function stageAccountInvitation(
  tx: TransactionDb,
  input: DeliverAccountInvitationInput,
  options?: { deferSend?: boolean },
): Promise<StagedAccountInvitation> {
  // Public displayed tutee receipts follow an explicit mailbox-proof POST.
  // Take its admission barrier before the namespace; staff/viewer writers may
  // already own the namespace and must not acquire a new period lock here.
  if (
    input.source.type === "history" ||
    (input.display && ["tutee", "tutee-intent"].includes(input.source.type))
  )
    await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  await lockEntity(tx, `account-invitation:${input.sourceKey}`);
  const now = new Date();
  const email = input.email.trim().toLowerCase();
  const prior = await tx.accountInvitation.findUnique({
    where: { sourceKey: input.sourceKey },
  });
  if (prior?.completedAt) throw invalid();
  if (prior && input.display && prior.displayedCode) {
    // Attempt-exhausted displayed envelopes stay locked even after expiry; expired
    // envelopes with attempts remaining refresh via upsert while the source is valid.
    if (prior.attempts >= MAX_ATTEMPTS) throw invalid();
    if (prior.expiresAt > now) {
      const state = await sourceState(tx, prior);
      await lockedInvitationOwner(tx, prior);
      if (prior.verifiedAt)
        await recordPublicInvitationProof(tx, state, prior.verifiedAt);
      return { sent: true, receipt: invitationReceipt(prior) };
    }
  } else if (
    prior &&
    !input.display &&
    !prior.displayedCode &&
    prior.createdAt > new Date(now.getTime() - 60_000)
  ) {
    if (prior.expiresAt <= now || prior.attempts >= MAX_ATTEMPTS)
      throw invalid();
    await sourceState(tx, prior);
    await lockedInvitationOwner(tx, prior);
    const pending = inFlightDeliveries.get(input.sourceKey);
    const pendingDelivery =
      pending?.codeHash === prior.codeHash &&
      pending.createdAtMs === prior.createdAt.getTime()
        ? pending.promise
        : undefined;
    return {
      sent: true,
      receipt: invitationReceipt(prior),
      pendingDelivery,
    };
  }
  const owner = await invitationEmailOwner(tx, email);
  // Combined or recovery-voided identities never acquire a fresh session or participation through a retired alias.
  if (owner?.mergedIntoId || owner?.recoveryVoidedAt) throw conflict();
  // Staff and displayed invitations share the legacy five-character namespace.
  // Persist the winning nonce so retries recover the exact same code, including
  // when another invitation or the source email challenge occupied a candidate.
  let displayCodeNonce: number | null = null;
  let code = input.display
    ? ""
    : (input.code ??
      freshEmailCode([
        prior?.codeHash,
        "challenge" in input.source ? input.source.challenge : null,
      ]));
  if (input.display) {
    let found = false;
    const startNonce =
      prior?.displayedCode && prior.displayCodeNonce !== null
        ? prior.displayCodeNonce + 1
        : 0;
    for (let nonce = startNonce; nonce < startNonce + 1000; nonce++) {
      const candidate = displayedInvitationCode(input.sourceKey, nonce);
      // Every new invitation uses both character classes. The persisted nonce
      // also records skipped unmixed candidates so receipt retries stay exact.
      if (!/[A-Z]/.test(candidate) || !/[0-9]/.test(candidate)) continue;
      const candidateHash = hashCode(candidate);
      if (prior && equal(candidateHash, prior.codeHash)) continue;
      if (
        "challenge" in input.source &&
        candidateHash === input.source.challenge
      )
        continue;
      const staff = await tx.registrationCode.findUnique({
        where: { code: candidate },
        select: { id: true },
      });
      const invitation = await tx.accountInvitation.findFirst({
        where: { displayedCode: true, codeHash: candidateHash },
        select: { id: true },
      });
      if (staff || invitation) continue;
      code = candidate;
      displayCodeNonce = nonce;
      found = true;
      break;
    }
    if (!found)
      throw new Error("Could not generate a unique invitation code.");
  }
  const data = {
    kind: input.kind,
    email,
    source: input.source,
    codeHash: hashCode(code),
    displayedCode: Boolean(input.display),
    displayCodeNonce,
    emailCodeHash: null,
    emailCodeExpiresAt: null,
    expiresAt: new Date(now.getTime() + TTL),
    accountId: owner?.id ?? null,
    sessionVersion: owner?.sessionVersion ?? null,
    attempts: 0,
    verifiedAt: input.display ? now : null,
    createdCredentialsAt: null,
    loginUsedAt: null,
    createdAt: now,
  };
  const row = await tx.accountInvitation.upsert({
    where: { sourceKey: input.sourceKey },
    create: { sourceKey: input.sourceKey, ...data },
    update: data,
  });
  const state = await sourceState(tx, row);
  const locale = normalizeEmailLocale(
    owner?.emailLocale ?? (await sourceEmailLocale(tx, state)),
  );
  if (input.display && row.verifiedAt)
    await recordPublicInvitationProof(tx, state, row.verifiedAt);
  const sourceExpiry = state.staff
    ? Math.min(+state.staff.expiresAt, +state.staff.emailCodeExpiresAt!)
    : state.viewer
      ? +state.viewer.codeExpiresAt
      : state.history
        ? Math.min(
            +state.history.invite.expiresAt,
            +state.history.invite.setupCodeExpiresAt!,
          )
        : state.signupIntent
          ? +state.signupIntent.intent.expiresAt
          : state.survey
            ? Math.min(
                +state.survey.expiresAt,
                state.survey.verificationDueAt
                  ? +state.survey.verificationDueAt
                  : Infinity,
              )
            : +row.expiresAt;
  const expiresAt = new Date(Math.min(+row.expiresAt, sourceExpiry));
  if (expiresAt <= now) throw invalid();
  const issued = await tx.accountInvitation.update({
    where: { id: row.id },
    data: { expiresAt, emailLocale: locale },
  });
  if (input.display) {
    await recordInvitationLifecycle(
      tx,
      issued,
      "accountInvitation.issue",
      prior,
    );
    return { sent: true, receipt: invitationReceipt(issued) };
  }
  const url = `${emailOrigin()}/register?invitation=${encodeURIComponent(issued.id)}`;
  const purpose = invitationPurpose(issued.kind);
  const message: InvitationEmailMessage = {
    category: "SECURITY",
    ...(input.deliveryReceipt ? {} : { signup: true }),
    to: email,
    ...invitationVerificationEmailCopy({
      locale,
      code,
      purpose,
      deadline: { at: expiresAt, timeZone: await getProgramTimeZone(tx) },
      url,
    }),
  };
  if (options?.deferSend) {
    const inFlightHandle = registerInFlightDelivery(
      input.sourceKey,
      issued.codeHash,
      issued.createdAt,
    );
    return {
      sent: false,
      receipt: invitationReceipt(issued),
      sourceKey: input.sourceKey,
      issued,
      prior,
      message,
      deliveryReceipt: input.deliveryReceipt,
      inFlightHandle,
    };
  }
  await recordInvitationLifecycle(
    tx,
    issued,
    "accountInvitation.issue",
    prior,
  );
  if (input.deliveryReceipt)
    await sendEmailWithReceipt(message, input.deliveryReceipt);
  else await emailSender.send(message);
  return { sent: true, receipt: invitationReceipt(issued) };
}

/** Execute deferred SMTP delivery strictly outside global locks, conditionally reverting
 * an untouched staged invitation on transport error and recording the issuance audit
 * only after delivery succeeds. Optional `onSendCompensated` runs strictly when the
 * AccountInvitation compensation matched and committed (never after post-SMTP audit
 * errors or when concurrent verification/attempts kept the invitation alive). */
export async function dispatchStagedAccountInvitation(
  client: DomainDb,
  staged: StagedAccountInvitation,
  options?: { onSendCompensated?: () => Promise<void> },
): Promise<InvitationReceipt> {
  if (staged.sent) {
    if (staged.pendingDelivery) await staged.pendingDelivery;
    return staged.receipt;
  }
  const { inFlightHandle } = staged;
  try {
    try {
      if (staged.deliveryReceipt) {
        await sendEmailWithReceipt(staged.message, staged.deliveryReceipt);
      } else {
        await emailSender.send(staged.message);
      }
    } catch (error) {
      let compensated = false;
      try {
        compensated = await inTransaction(client, async (tx) => {
          await lockEntity(tx, `account-invitation:${staged.sourceKey}`);
          await lockEntity(tx, `account-invitation-id:${staged.issued.id}`);
          const guard = {
            id: staged.issued.id,
            sourceKey: staged.sourceKey,
            codeHash: staged.issued.codeHash,
            createdAt: staged.issued.createdAt,
            verifiedAt: null,
            completedAt: null,
            loginUsedAt: null,
            attempts: 0,
            emailCodeHash: null,
          };
          if (staged.prior) {
            const res = await tx.accountInvitation.updateMany({
              where: guard,
              data: {
                emailLocale: staged.prior.emailLocale,
                kind: staged.prior.kind,
                email: staged.prior.email,
                source: staged.prior.source as Prisma.InputJsonValue,
                codeHash: staged.prior.codeHash,
                displayedCode: staged.prior.displayedCode,
                displayCodeNonce: staged.prior.displayCodeNonce,
                emailCodeHash: staged.prior.emailCodeHash,
                emailCodeExpiresAt: staged.prior.emailCodeExpiresAt,
                expiresAt: staged.prior.expiresAt,
                accountId: staged.prior.accountId,
                sessionVersion: staged.prior.sessionVersion,
                attempts: staged.prior.attempts,
                verifiedAt: staged.prior.verifiedAt,
                createdCredentialsAt: staged.prior.createdCredentialsAt,
                loginUsedAt: staged.prior.loginUsedAt,
                createdAt: staged.prior.createdAt,
              },
            });
            return res.count === 1;
          }
          const res = await tx.accountInvitation.deleteMany({ where: guard });
          return res.count === 1;
        });
      } catch {
        // Preserve the original delivery failure.
      }
      if (compensated && options?.onSendCompensated) {
        try {
          await options.onSendCompensated();
        } catch {
          // Preserve the original delivery failure.
        }
      }
      inFlightHandle.reject(error);
      throw error;
    }
    inFlightHandle.resolve();
  } finally {
    clearInFlightDelivery(staged.sourceKey, inFlightHandle);
  }
  await recordInvitationLifecycle(
    client,
    staged.issued,
    "accountInvitation.issue",
    staged.prior,
  );
  return staged.receipt;
}

/** Release any registered in-flight handle if an enclosing staging transaction fails
 * to commit after `stageAccountInvitation` returned. */
export function abortStagedAccountInvitation(
  staged: StagedAccountInvitation | undefined,
  error: unknown,
): void {
  if (!staged || staged.sent) return;
  clearInFlightDelivery(staged.sourceKey, staged.inFlightHandle);
  staged.inFlightHandle.reject(error);
}

/** Immediate/public SMTP failures revert envelope replacement after releasing global
 * transaction locks. Inside an enclosing caller transaction (e.g., audited staff setup),
 * delivery stays inline or defers via `afterCommitScope` to preserve caller rollback rules.
 * Calls require a validated source; sourceState rechecks it before publishing. */
export async function deliverAccountInvitation(
  client: DomainDb,
  input: DeliverAccountInvitationInput,
) {
  if (!input.display && !isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "SIGNUP_MAIL_FAILED",
    });
  const topLevel = isTopLevelClient(client);
  let staged: StagedAccountInvitation | undefined;
  try {
    staged = await inTransaction(client, async (tx) => {
      staged = await stageAccountInvitation(tx, input, {
        deferSend: topLevel && !input.display,
      });
      return staged;
    });
  } catch (error) {
    abortStagedAccountInvitation(staged, error);
    throw error;
  }
  return dispatchStagedAccountInvitation(client, staged);
}

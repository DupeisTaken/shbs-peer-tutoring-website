import { TRPCError } from "@trpc/server";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { normalizeGrade } from "~/lib/academics";
import { accountEmailLocale } from "~/server/email/recipient-locale";
import { invitationPurpose } from "~/server/email/required-notice-details";
import {
  invitationEmailCopy,
  invitationVerificationEmailCopy,
} from "~/server/email/direct-email-copy";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { emailOrigin } from "~/server/email/urls";
import { currentStudentSignupPayload } from "~/server/student-signup-answers";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { getFeatures } from "~/server/program/features";
import { lockAccountProfile } from "~/server/account-profile";
import { surveyInput } from "~/server/student-survey";
import { resolveSignedInSignupAccount } from "../signed-in-signup";
import { lockUsernameNamespace } from "../username";
import { normalizeRegCode } from "../code";
import {
  hashCode,
  freshEmailCode,
  registrationCompletionProof,
  codePrefill,
  MAX_CODE_ATTEMPTS,
  assertCrewRegistrationSource,
  assertTutorRegistrationSource,
} from "../registration-codes";
import { deliverAccountInvitation } from "./delivery";
import {
  invalid,
  TTL,
  MAX_ATTEMPTS,
  isTopLevelClient,
  recordInvitationLifecycle,
  lockedInvitationOwner,
  proofFor,
  equal,
  receiptKind,
  receiptAcademicConfirmation,
  sourceState,
  displayedInvitationCode,
  recordPublicInvitationProof,
} from "./primitives";

/** A displayed code is access authorization only. The original verified browser or
 * exact signed-in recipient can continue; everyone else must verify their mailbox. */
export async function enterDisplayedInvitation(
  client: DomainDb,
  input: { code: string; proof?: string; userId?: string },
) {
  const code = normalizeRegCode(input.code);
  const hashedCode = hashCode(code);
  // Lock-free preflight: reject unknown, expired, used, or unauthenticated completed
  // codes before acquiring global `program:period` and `username-namespace` locks.
  if (isTopLevelClient(client)) {
    const [preStaff, preRows] = await Promise.all([
      client.registrationCode.findUnique({
        where: { code },
        select: { id: true, usedAt: true, expiresAt: true, attempts: true },
      }),
      client.accountInvitation.findMany({
        where: { codeHash: hashedCode, displayedCode: true },
        select: {
          id: true,
          codeHash: true,
          verifiedAt: true,
          completedAt: true,
          expiresAt: true,
          attempts: true,
          accountId: true,
        },
        take: 2,
      }),
    ]);
    if (preStaff && preRows.length) throw invalid();
    if (preStaff) {
      if (
        preStaff.usedAt ||
        preStaff.expiresAt <= new Date() ||
        preStaff.attempts >= MAX_CODE_ATTEMPTS
      )
        throw invalid();
    } else {
      const preRow = preRows.length === 1 ? preRows[0] : undefined;
      if (!preRow) throw invalid();
      if (preRow.completedAt) {
        const matchesAccount = Boolean(
          preRow.accountId && preRow.accountId === input.userId,
        );
        const hasValidProof = Boolean(
          preRow.verifiedAt &&
            input.proof &&
            equal(
              input.proof,
              registrationCompletionProof(
                "invitation",
                `account:${preRow.id}`,
                preRow.codeHash,
                preRow.verifiedAt,
              ),
            ),
        );
        if (
          !(matchesAccount || (hasValidProof && preRow.expiresAt > new Date()))
        )
          throw invalid();
      } else if (
        preRow.expiresAt <= new Date() ||
        preRow.attempts >= MAX_ATTEMPTS
      ) {
        throw invalid();
      }
    }
  }
  return inTransaction(client, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const staff = await tx.registrationCode.findUnique({ where: { code } });
    const rows = await tx.accountInvitation.findMany({
      where: {
        codeHash: hashedCode,
        displayedCode: true,
      },
      take: 2,
    });
    // Never choose a source by length or priority. An ambiguous legacy/imported
    // collision fails closed; normal issuance serializes both namespaces.
    if (staff && rows.length) throw invalid();
    if (staff) {
      if (
        staff.usedAt ||
        staff.expiresAt <= new Date() ||
        staff.attempts >= MAX_CODE_ATTEMPTS
      )
        throw invalid();
      await assertTutorRegistrationSource(tx, staff);
      await assertCrewRegistrationSource(tx, staff);
      if (input.userId) {
        const resolved = await resolveSignedInSignupAccount(tx, input.userId);
        const boundEmail = staff.email?.trim().toLowerCase() ?? null;
        if (
          resolved?.ready &&
          (!boundEmail || resolved.verifiedEmails.includes(boundEmail))
        ) {
          await lockAccountProfile(tx, resolved.user.id);
          const invitationEmail =
            boundEmail ?? resolved.user.email.trim().toLowerCase();
          const challengeHash = hashCode(
            freshEmailCode([
              staff.emailCodeHash,
              staff.code ? hashCode(staff.code) : null,
            ]),
          );
          const verifiedAt = new Date();
          await tx.registrationCode.update({
            where: { id: staff.id },
            data: {
              pendingEmail: invitationEmail,
              emailCodeHash: challengeHash,
              emailCodeExpiresAt: new Date(
                Math.min(+staff.expiresAt, +verifiedAt + TTL),
              ),
              emailVerifiedAt: verifiedAt,
              emailCodeAttempts: 0,
            },
          });
          const delivered = await deliverAccountInvitation(tx, {
            display: true,
            kind: staff.kind,
            email: invitationEmail,
            sourceKey: `staff-signed-in:${staff.id}:${resolved.user.id}:${challengeHash}`,
            source: {
              type: "staff",
              id: staff.id,
              challenge: challengeHash,
            },
          });
          return {
            kind: "display" as const,
            invitationId: delivered.invitationId,
            proof: delivered.proof,
            email: invitationEmail,
          };
        }
      }
      return {
        kind: "staff" as const,
        invitationId: "",
        boundEmail: staff.email?.toLowerCase() ?? null,
        proof: undefined,
        email: undefined,
      };
    }
    const row = rows.length === 1 ? rows[0] : undefined;
    if (!row) throw invalid();
    const owner = await lockedInvitationOwner(tx, row);
    const authenticated = owner !== null && owner.id === input.userId;
    const verified =
      authenticated ||
      (input.proof !== undefined && equal(input.proof, proofFor(row)));
    // Recover a committed receipt without replaying its consumed source. Expired
    // receipts remain available only to the exact authenticated current recipient.
    if (
      row.completedAt &&
      verified &&
      (authenticated || row.expiresAt > new Date())
    )
      return {
        kind: "display" as const,
        invitationId: row.id,
        proof: proofFor(row),
        email: row.email,
      };
    if (
      row.completedAt ||
      row.expiresAt <= new Date() ||
      row.attempts >= MAX_ATTEMPTS
    )
      throw invalid();
    await sourceState(tx, row);
    return {
      kind: "display" as const,
      invitationId: row.id,
      ...(verified ? { proof: proofFor(row), email: row.email } : {}),
    };
  });
}

/** Optional delivery never rotates the invitation or loses the onscreen receipt. */
export async function emailDisplayedInvitation(
  client: DomainDb,
  input: { invitationId: string; proof: string },
) {
  if (!isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "SIGNUP_MAIL_FAILED",
    });
  const info = await inspectAccountInvitation(client, input);
  const row = await client.accountInvitation.findUniqueOrThrow({
    where: { id: input.invitationId },
  });
  if (!row.displayedCode || info.completed) throw invalid();
  const code = displayedInvitationCode(
    row.sourceKey,
    row.displayCodeNonce,
    row.codeHash,
  );
  const url = `${emailOrigin()}/register?invitation=${encodeURIComponent(row.id)}&code=${code}`;
  const purpose = invitationPurpose(row.kind);
  await emailSender.send({
    category: "SECURITY",
    signup: true,
    to: row.email,
    ...invitationEmailCopy({
      locale: await accountEmailLocale(
        client,
        row.accountId,
        normalizeEmailLocale(row.emailLocale),
      ),
      code,
      purpose,
      deadline: {
        at: row.expiresAt,
        timeZone: await getProgramTimeZone(client),
      },
      url,
    }),
  });
  return { ok: true };
}

export async function sendInvitationVerification(
  client: DomainDb,
  input: { invitationId: string; code: string; email: string },
) {
  if (!isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "SIGNUP_MAIL_FAILED",
    });
  const normalizedEmail = input.email.trim().toLowerCase();
  const normalizedCodeHash = hashCode(normalizeRegCode(input.code));
  const topLevel = isTopLevelClient(client);
  // Lock-free preflight: reject unknown, expired, wrong-email, or wrong-code requests
  // before acquiring global `program:period` and `username-namespace` locks.
  if (topLevel) {
    const preRow = await client.accountInvitation.findUnique({
      where: { id: input.invitationId },
      select: {
        id: true,
        displayedCode: true,
        completedAt: true,
        expiresAt: true,
        attempts: true,
        email: true,
        codeHash: true,
      },
    });
    if (
      !preRow?.displayedCode ||
      preRow.completedAt ||
      preRow.expiresAt <= new Date() ||
      preRow.attempts >= MAX_ATTEMPTS ||
      preRow.email !== normalizedEmail ||
      !equal(preRow.codeHash, normalizedCodeHash)
    )
      throw invalid();
  }
  const staged = await inTransaction(client, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockEntity(tx, `account-invitation-id:${input.invitationId}`);
    const row = await tx.accountInvitation.findUnique({
      where: { id: input.invitationId },
    });
    if (
      !row?.displayedCode ||
      row.completedAt ||
      row.expiresAt <= new Date() ||
      row.attempts >= MAX_ATTEMPTS ||
      row.email !== normalizedEmail ||
      !equal(row.codeHash, normalizedCodeHash)
    )
      throw invalid();
    await sourceState(tx, row);
    const owner = await lockedInvitationOwner(tx, row);
    // A replacement must remain distinct from the invitation and the last mailbox code.
    const code = freshEmailCode([row.codeHash, row.emailCodeHash]);
    const newEmailCodeHash = hashCode(code);
    const expiresAt = new Date(Math.min(+row.expiresAt, Date.now() + TTL));
    const purpose = invitationPurpose(row.kind);
    const locale = normalizeEmailLocale(owner?.emailLocale ?? row.emailLocale);
    const timeZone = await getProgramTimeZone(tx);
    const message = {
      category: "SECURITY",
      signup: true,
      to: row.email,
      ...invitationVerificationEmailCopy({
        locale,
        code,
        purpose,
        deadline: { at: expiresAt, timeZone },
      }),
    } as const;
    if (!topLevel) {
      // Enclosing caller owns the transaction boundary; preserve inline rollback semantics.
      await emailSender.send(message);
    }
    const challenged = await tx.accountInvitation.update({
      where: { id: row.id },
      data: { emailCodeHash: newEmailCodeHash, emailCodeExpiresAt: expiresAt },
    });
    if (!topLevel) {
      await recordInvitationLifecycle(
        tx,
        challenged,
        "accountInvitation.challenge",
        row,
      );
    }
    return {
      invitationId: row.id,
      message,
      newEmailCodeHash,
      previousEmailCodeHash: row.emailCodeHash,
      previousEmailCodeExpiresAt: row.emailCodeExpiresAt,
      previousVerifiedAt: row.verifiedAt,
      previousLoginUsedAt: row.loginUsedAt,
      previousRow: row,
      challengedRow: challenged,
    };
  });
  if (topLevel) {
    // Perform SMTP I/O outside global PG advisory locks so slow/failing mail transport
    // cannot stall period or username operations; conditionally restore prior challenge
    // under the per-invitation lock on transport error without leaving phantom audit logs.
    try {
      await emailSender.send(staged.message);
    } catch (error) {
      try {
        await inTransaction(client, async (tx) => {
          await lockEntity(tx, `account-invitation-id:${staged.invitationId}`);
          await tx.accountInvitation.updateMany({
            where: {
              id: staged.invitationId,
              completedAt: null,
              loginUsedAt: staged.previousLoginUsedAt,
              verifiedAt: staged.previousVerifiedAt,
              emailCodeHash: staged.newEmailCodeHash,
            },
            data: {
              emailCodeHash: staged.previousEmailCodeHash,
              emailCodeExpiresAt: staged.previousEmailCodeExpiresAt,
            },
          });
        });
      } catch {
        // Preserve the original delivery failure.
      }
      throw error;
    }
    await recordInvitationLifecycle(
      client,
      staged.challengedRow,
      "accountInvitation.challenge",
      staged.previousRow,
    );
  }
  return { invitationId: staged.invitationId };
}

/** Read data only after mailbox proof (or the exact authenticated recipient). */
export async function inspectAccountInvitation(
  client: DomainDb,
  input: {
    invitationId: string;
    proof?: string;
    userId?: string;
  },
) {
  // Lock-free preflight: callers without a matching recipient account or valid 256-bit
  // cryptographic proof are rejected without acquiring global advisory locks.
  if (isTopLevelClient(client)) {
    const preRow = await client.accountInvitation.findUnique({
      where: { id: input.invitationId },
    });
    if (!preRow?.verifiedAt) throw invalid();
    const matchesAccount = Boolean(
      preRow.accountId && preRow.accountId === input.userId,
    );
    const hasValidProof = Boolean(
      input.proof && equal(input.proof, proofFor(preRow)),
    );
    if (!matchesAccount && !hasValidProof) throw invalid();
    if (!preRow.completedAt && preRow.attempts >= MAX_ATTEMPTS) throw invalid();
    if (preRow.expiresAt <= new Date() && !(preRow.completedAt && matchesAccount))
      throw invalid();
  }
  return inTransaction(client, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const row = await tx.accountInvitation.findUnique({
      where: { id: input.invitationId },
    });
    if (!row?.verifiedAt) throw invalid();
    if (!row.completedAt && row.attempts >= MAX_ATTEMPTS) throw invalid();
    const owner = await lockedInvitationOwner(tx, row);
    const authenticated = owner && owner.id === input.userId;
    // A saved receipt remains readable by its exact current recipient after code expiry.
    // This never revives mailbox proof, an unfinished invitation or its login exchange.
    if (row.expiresAt <= new Date() && !(row.completedAt && authenticated))
      throw invalid();
    if (!authenticated && (!input.proof || !equal(input.proof, proofFor(row))))
      throw invalid();
    if (row.completedAt)
      return {
        kind: receiptKind(row),
        email: row.email,
        completed: true,
        createdCredentials: Boolean(row.createdCredentialsAt),
        academicConfirmationRequired: receiptAcademicConfirmation(row),
        signupRequest: null,
        needsPassword: false,
        existing: true,
        acceptedIdentity: true,
        name: owner?.name ?? "",
        legacyName: null as string | null,
        firstName: "",
        lastName: "",
        preferredName: "",
        alternativeNames: "",
        gradeLevel: null as number | null,
        requiresSignIn: !authenticated,
        mfaRequired: Boolean(
          owner?.twoFactorEnabled && (await getFeatures(tx)).EMAIL_2FA,
        ),
        completionProof: proofFor(row),
      };
    const state = await sourceState(tx, row);
    const identity = owner
      ? {
          firstName: owner.firstName ?? "",
          lastName: owner.lastName ?? "",
          preferredName: owner.preferredName ?? "",
          alternativeNames: owner.alternativeNames ?? "",
          gradeLevel: owner.gradeLevel,
        }
      : state.staff
        ? await codePrefill(state.staff, tx)
        : state.viewer
          ? {
              firstName: state.viewer.firstName ?? "",
              lastName: state.viewer.lastName ?? "",
              preferredName: state.viewer.preferredName ?? "",
              alternativeNames: state.viewer.alternativeNames ?? "",
              gradeLevel: null,
            }
          : state.signupIntent
            ? surveyInput.parse(state.signupIntent.intent.payload)
            : state.survey
              ? surveyInput.parse(currentStudentSignupPayload(state.survey))
              : {
                  firstName: "",
                  lastName: "",
                  preferredName: "",
                  alternativeNames: "",
                  gradeLevel: null,
                };
    const mfaRequired = Boolean(
      owner?.twoFactorEnabled && (await getFeatures(tx)).EMAIL_2FA,
    );
    const legacyName = "legacyName" in identity ? identity.legacyName : null;
    return {
      kind: owner && state.source.type === "viewer" ? "LOGIN" : row.kind,
      email: row.email,
      completed: false,
      createdCredentials: false,
      academicConfirmationRequired: false,
      signupRequest: state.signupIntent
        ? {
            id: state.signupIntent.row.id,
            expectedVersion: state.signupIntent.intent.expectedVersion,
            originalPriority: state.signupIntent.row.submittedAt,
            answers: surveyInput.parse(state.signupIntent.intent.payload),
            policySnapshot: state.signupIntent.intent.policySnapshot,
            subjects: await tx.subject.findMany({
              where: {
                id: {
                  in: [
                    surveyInput.parse(state.signupIntent.intent.payload)
                      .firstChoiceId,
                    ...(surveyInput.parse(state.signupIntent.intent.payload)
                      .secondChoiceId
                      ? [
                          surveyInput.parse(state.signupIntent.intent.payload)
                            .secondChoiceId!,
                        ]
                      : []),
                  ],
                },
              },
              select: { id: true, name: true },
            }),
            slots: await tx.timeSlot.findMany({
              where: {
                id: {
                  in: surveyInput.parse(state.signupIntent.intent.payload)
                    .slotIds,
                },
              },
              select: {
                id: true,
                label: true,
                dayOfWeek: true,
                startMin: true,
                endMin: true,
              },
            }),
          }
        : null,
      existing: Boolean(owner),
      // Only a fresh staff invitation has identity intake left to collect. An
      // accepted roster/application is reviewed as source evidence, not edited
      // under requirements that may have tightened since its submission.
      acceptedIdentity: Boolean(
        Boolean(owner) ||
        !state.staff ||
        Boolean(
          state.staff.tutorId ??
          state.staff.applicationId ??
          state.staff.crewApplicationId,
        ),
      ),
      name:
        owner?.name ??
        state.viewer?.name ??
        state.history?.record.englishName ??
        legacyName ??
        "",
      legacyName,
      firstName: identity.firstName ?? "",
      lastName: identity.lastName ?? "",
      preferredName: identity.preferredName ?? "",
      alternativeNames: identity.alternativeNames ?? "",
      gradeLevel: normalizeGrade(identity.gradeLevel).gradeLevel,
      needsPassword: !owner?.passwordHash,
      requiresSignIn: Boolean(owner?.passwordHash && !authenticated),
      mfaRequired,
      completionProof: proofFor(row),
    };
  });
}

/** Attempts commit even when incorrect. Verified proof is stable across a lost response;
 * the independent loginUsedAt boundary still allows exactly one session exchange. */
export async function verifyAccountInvitation(
  client: DomainDb,
  input: {
    invitationId: string;
    email: string;
    code: string;
  },
) {
  const normalizedEmail = input.email.trim().toLowerCase();
  const normalizedCodeHash = hashCode(normalizeRegCode(input.code));
  if (isTopLevelClient(client)) {
    const preRow = await client.accountInvitation.findUnique({
      where: { id: input.invitationId },
      select: {
        id: true,
        email: true,
        displayedCode: true,
        codeHash: true,
        emailCodeHash: true,
        emailCodeExpiresAt: true,
        completedAt: true,
        expiresAt: true,
        attempts: true,
      },
    });
    if (
      !preRow ||
      preRow.completedAt ||
      preRow.expiresAt <= new Date() ||
      preRow.attempts >= MAX_ATTEMPTS
    )
      throw invalid();
    const preWrong =
      preRow.email !== normalizedEmail ||
      (preRow.displayedCode &&
        (!preRow.emailCodeHash ||
          !preRow.emailCodeExpiresAt ||
          preRow.emailCodeExpiresAt <= new Date())) ||
      !equal(
        normalizedCodeHash,
        preRow.displayedCode ? (preRow.emailCodeHash ?? "") : preRow.codeHash,
      );
    // Record incorrect guesses under the per-invitation lock ONLY — never contend on
    // global `program:period` or `username-namespace` locks for failed OTP guesses.
    if (preWrong) {
      const outcome = await inTransaction(client, async (tx) => {
        await lockEntity(tx, `account-invitation-id:${input.invitationId}`);
        const row = await tx.accountInvitation.findUnique({
          where: { id: input.invitationId },
        });
        if (
          !row ||
          row.completedAt ||
          row.expiresAt <= new Date() ||
          row.attempts >= MAX_ATTEMPTS
        )
          return "invalid" as const;
        const stillWrong =
          row.email !== normalizedEmail ||
          (row.displayedCode &&
            (!row.emailCodeHash ||
              !row.emailCodeExpiresAt ||
              row.emailCodeExpiresAt <= new Date())) ||
          !equal(
            normalizedCodeHash,
            row.displayedCode ? (row.emailCodeHash ?? "") : row.codeHash,
          );
        if (!stillWrong) return "retry_full" as const;
        const attempted = await tx.accountInvitation.update({
          where: { id: row.id },
          data: { attempts: { increment: 1 } },
        });
        await recordInvitationLifecycle(
          tx,
          attempted,
          "accountInvitation.verify",
          row,
          undefined,
          "DENIED",
        );
        return "invalid" as const;
      });
      if (outcome === "invalid") throw invalid();
    }
  }
  const result = await inTransaction(client, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockEntity(tx, `account-invitation-id:${input.invitationId}`);
    const row = await tx.accountInvitation.findUnique({
      where: { id: input.invitationId },
    });
    if (
      !row ||
      row.completedAt ||
      row.expiresAt <= new Date() ||
      row.attempts >= MAX_ATTEMPTS
    )
      return null;
    if (
      row.email !== normalizedEmail ||
      (row.displayedCode &&
        (!row.emailCodeHash ||
          !row.emailCodeExpiresAt ||
          row.emailCodeExpiresAt <= new Date())) ||
      !equal(
        normalizedCodeHash,
        row.displayedCode ? (row.emailCodeHash ?? "") : row.codeHash,
      )
    ) {
      const attempted = await tx.accountInvitation.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
      });
      await recordInvitationLifecycle(
        tx,
        attempted,
        "accountInvitation.verify",
        row,
        undefined,
        "DENIED",
      );
      return null;
    }
    const state = await sourceState(tx, row);
    await lockedInvitationOwner(tx, row);
    const verifiedAt = row.verifiedAt ?? new Date();
    await recordPublicInvitationProof(tx, state, verifiedAt);
    if (state.staff)
      await tx.registrationCode.update({
        where: { id: state.staff.id },
        data: { emailVerifiedAt: verifiedAt },
      });
    const verified = await tx.accountInvitation.update({
      where: { id: row.id },
      data: { verifiedAt },
    });
    if (!row.verifiedAt)
      await recordInvitationLifecycle(
        tx,
        verified,
        "accountInvitation.verify",
        row,
      );
    return { proof: proofFor(verified) };
  });
  if (!result) throw invalid();
  return result;
}

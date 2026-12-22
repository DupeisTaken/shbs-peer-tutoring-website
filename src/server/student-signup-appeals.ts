import { createHash, createHmac } from "node:crypto";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type {
  StudentSurvey,
  StudentSignupNotice,
} from "../../generated/prisma";
import {
  inTransaction,
  lockEntity,
  safeErrorMeta,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import { databaseScope, deferUntilCommit } from "./db-scope";
import { db as sharedDb } from "./db";
import { lockUsernameNamespace } from "./auth/username";
import { lockCatalogue } from "./qualifications";
import { lockStudentRequestReview } from "./request-invalidity";
import { assertSignupEditPeriod } from "./student-signup-editor";
import { ownedStudentIds } from "./student-ownership";
import { requirePolicy } from "./policy-acceptance";
import { requireSchoolParticipation } from "./school-departure";
import { consumeStudentAction } from "./student-workflow";
import { closeStudentRequest } from "./student-request-state";
import {
  studentSignupIntentDigest,
  currentStudentSignupPayload,
} from "./student-signup-answers";
import { recordDomainAudit } from "./audit/evidence";
import { emailSender } from "./email/sender";
import { signupAppealEmailCopy } from "./email/direct-email-copy";
import { emailOrigin } from "./email/urls";
import { env } from "~/env";
import { queueRequestNotice } from "./email/request-notice";
import {
  notifyAdmins,
  notificationData,
  namedNotificationDetail,
} from "./notifications/create";
import { requestStaffDestination } from "~/lib/request-notification-destination";

const id = z.string().min(1).max(128);
const key = z.string().uuid();
const reason = z.string().trim().min(1).max(2000);
export const signupAppealTokenInput = z
  .object({ token: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
export const signupAppealInput = signupAppealTokenInput.extend({
  reason,
  clientKey: key,
});
export const ownedSignupAppealInput = z
  .object({
    id,
    expectedInvalidityVersion: z.number().int().nonnegative(),
    reason,
    clientKey: key,
  })
  .strict();
export const resolveSignupAppealInput = z
  .object({
    id,
    approve: z.boolean(),
    expectedInvalidityVersion: z.number().int().nonnegative(),
    clientKey: key,
    signedTicket: id,
  })
  .strict();
const invalid = () =>
  new TRPCError({ code: "BAD_REQUEST", message: "INVITATION_INVALID" });
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** Resolve delivery from explicit retained ownership. Original submitted email remains
 * evidence; after alias removal it must never become a new person's access capability. */
async function deliveryOwner(tx: DomainDb, row: StudentSurvey) {
  const retained = row.tuteeId
    ? await tx.studentProfileOwnership.findUnique({
        where: { tuteeId: row.tuteeId },
      })
    : null;
  const owner = retained
    ? await tx.user.findUnique({ where: { id: retained.userId } })
    : row.tuteeId
      ? await tx.user.findFirst({
          where: {
            studentId: row.tuteeId,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          },
        })
      : null;
  if (owner) {
    if (owner.suspendedAt || owner.mergedIntoId || owner.recoveryVoidedAt)
      return null;
    const secondary = owner.emailVerifiedAt
      ? null
      : await tx.accountEmail.findFirst({
          where: { userId: owner.id, verifiedAt: { not: null } },
          orderBy: { createdAt: "asc" },
        });
    const email = owner.emailVerifiedAt ? owner.email : secondary?.email;
    return email
      ? {
          email,
          accountId: owner.id,
          sessionVersion: owner.sessionVersion,
          emailLocale: normalizeEmailLocale(owner.emailLocale),
        }
      : null;
  }
  if (row.confirmedAt) return null;
  const candidate = await tx.user.findFirst({
    where: {
      mergedIntoId: null,
      recoveryVoidedAt: null,
      OR: [
        { email: row.email },
        { emails: { some: { email: row.email, verifiedAt: { not: null } } } },
      ],
    },
  });
  const payload = row.payload as Record<string, unknown>;
  // Unverified intake has no owner. Decline a mailbox which has since been transferred.
  if (payload.academicAccountId && candidate?.id !== payload.academicAccountId)
    return null;
  return {
    email: row.email,
    accountId: candidate?.id ?? null,
    sessionVersion: candidate?.sessionVersion ?? null,
    emailLocale: normalizeEmailLocale(
      candidate?.emailLocale ?? row.emailLocale,
    ),
  };
}
function noticeToken(
  notice: Pick<
    StudentSignupNotice,
    | "id"
    | "surveyId"
    | "invalidityVersion"
    | "recipientEmail"
    | "accountId"
    | "sessionVersion"
  >,
) {
  if (!env.AUTH_SECRET)
    throw new Error("Configure AUTH_SECRET for signup appeal proofs.");
  return createHmac("sha256", env.AUTH_SECRET)
    .update(
      studentSignupIntentDigest({
        purpose: "signup-invalid-appeal",
        id: notice.id,
        surveyId: notice.surveyId,
        invalidityVersion: notice.invalidityVersion,
        recipientEmail: notice.recipientEmail,
        accountId: notice.accountId,
        sessionVersion: notice.sessionVersion,
      }),
    )
    .digest("hex");
}
async function lockedSource(
  tx: TransactionDb,
  sourceId: string,
  options?: { skipPrefixLocks?: boolean; ownerUserId?: string },
) {
  if (!options?.skipPrefixLocks) {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
  }
  const initial = await tx.studentSurvey.findUnique({
    where: { id: sourceId },
  });
  if (options?.ownerUserId !== undefined) {
    if (
      !initial?.tuteeId ||
      !(await ownedStudentIds(tx, options.ownerUserId)).includes(
        initial.tuteeId,
      )
    )
      throw new TRPCError({ code: "FORBIDDEN" });
  } else if (!initial) {
    throw invalid();
  }
  await lockCatalogue(tx);
  await lockStudentRequestReview(tx, initial);
  const row = await tx.studentSurvey.findUnique({ where: { id: sourceId } });
  if (options?.ownerUserId !== undefined) {
    if (
      !row?.tuteeId ||
      !(await ownedStudentIds(tx, options.ownerUserId)).includes(row.tuteeId)
    )
      throw new TRPCError({ code: "FORBIDDEN" });
  } else if (!row) {
    throw invalid();
  }
  return row;
}

/** Durable source-specific outbox, also used inside Coordinator approval transactions.
 * SMTP runs only after commit. Failed delivery never asks callers to repeat the flag. */
export async function enqueueSignupNotice(
  tx: TransactionDb,
  row: StudentSurvey,
  kind: "INVALID_FLAGGED" | "APPEAL_ACCEPTED" | "APPEAL_REJECTED",
) {
  const recipient = await deliveryOwner(tx, row);
  const notice = await tx.studentSignupNotice.upsert({
    where: {
      surveyId_invalidityVersion_kind: {
        surveyId: row.id,
        invalidityVersion: row.invalidityVersion,
        kind,
      },
    },
    update: {},
    create: {
      surveyId: row.id,
      invalidityVersion: row.invalidityVersion,
      kind,
      recipientEmail: recipient?.email,
      accountId: recipient?.accountId,
      sessionVersion: recipient?.sessionVersion,
      state: recipient ? "PENDING" : "BLOCKED",
    },
  });
  if (recipient && !notice.tokenHash)
    await tx.studentSignupNotice.update({
      where: { id: notice.id },
      data: { tokenHash: digest(noticeToken(notice)) },
    });
  // Flag dispatch delegates to the shared request-service transport exclusively.
  deferUntilCommit(() =>
    databaseScope.exit(() =>
      deliverSignupNotice(sharedDb, notice.id).then(() => undefined),
    ),
  );
  return notice.id;
}

export async function deliverSignupNotice(db: DomainDb, noticeId: string) {
  if (databaseScope.getStore())
    throw new Error("Signup notices require a committed transaction.");
  const capability = await db.studentSignupNotice.findUnique({
    where: { id: noticeId },
  });
  if (capability?.kind === "INVALID_FLAGGED") {
    const where = {
      requestKind_requestId_requestVersion: {
        requestKind: "survey",
        requestId: capability.surveyId,
        requestVersion: capability.invalidityVersion,
      },
    };
    const before = await db.emailDelivery.findUnique({ where });
    if (!before || before.status === "SENT") return false;
    await (
      await import("./email/notification-delivery")
    ).deliverNotifications();
    return (await db.emailDelivery.findUnique({ where }))?.status === "SENT";
  }
  const notice = await inTransaction(db, async (tx) => {
    const first = await tx.studentSignupNotice.findUnique({
      where: { id: noticeId },
    });
    if (!first || first.kind === "INVALID_FLAGGED" || first.state === "SENT")
      return null;
    const row = await lockedSource(tx, first.surveyId);
    await lockEntity(tx, `signup-notice:${noticeId}`);
    const current = await tx.studentSignupNotice.findUniqueOrThrow({
      where: { id: noticeId },
    });
    if (
      current.state === "SENT" ||
      (current.lastAttemptAt &&
        Date.now() - current.lastAttemptAt.getTime() < 5 * 60_000)
    )
      return null;
    const recipient = await deliveryOwner(tx, row);
    if (
      recipient?.email !== current.recipientEmail ||
      recipient?.accountId !== current.accountId ||
      recipient?.sessionVersion !== current.sessionVersion ||
      (current.kind === "INVALID_FLAGGED" &&
        (!row.invalidatedAt ||
          row.invalidityVersion !== current.invalidityVersion ||
          row.state !== "OPEN"))
    ) {
      await tx.studentSignupNotice.update({
        where: { id: current.id },
        data: { state: "BLOCKED" },
      });
      return null;
    }
    const admitted = await tx.studentSignupNotice.update({
      where: { id: current.id },
      data: {
        attempts: { increment: 1 },
        lastAttemptAt: new Date(),
        state: "PENDING",
      },
    });
    return { ...admitted, emailLocale: recipient.emailLocale };
  });
  if (!notice?.recipientEmail) return false;
  const flagged = notice.kind === "INVALID_FLAGGED";
  const copy = signupAppealEmailCopy({
    locale: notice.emailLocale,
    kind: flagged
      ? "INVALID_FLAGGED"
      : notice.kind === "APPEAL_ACCEPTED"
        ? "APPEAL_ACCEPTED"
        : "APPEAL_REJECTED",
    ...(flagged
      ? {
          appealUrl: `${emailOrigin()}/tutee-signup/appeal#token=${noticeToken({ id: notice.id, surveyId: notice.surveyId, invalidityVersion: notice.invalidityVersion, recipientEmail: notice.recipientEmail, accountId: notice.accountId, sessionVersion: notice.sessionVersion })}`,
        }
      : {
          actionUrl:
            notice.kind === "APPEAL_ACCEPTED"
              ? `${emailOrigin()}/signin?callbackUrl=%2Fstudent`
              : `${emailOrigin()}/tutee-signup`,
        }),
  });
  try {
    await emailSender.send({
      category: "PROGRAM",
      to: notice.recipientEmail,
      ...copy,
      messageId: `<signup-notice-${notice.id}@shbs-notifications>`,
    });
    await db.studentSignupNotice.updateMany({
      where: { id: notice.id, attempts: notice.attempts },
      data: { state: "SENT", sentAt: new Date() },
    });
    return true;
  } catch {
    await db.studentSignupNotice.updateMany({
      where: { id: notice.id, attempts: notice.attempts },
      // Keep StudentSignupNotice PENDING while retries remain (< 6); mark FAILED only on terminal exhaustion.
      data: { state: notice.attempts >= 6 ? "FAILED" : "PENDING" },
    });
    return false;
  }
}
async function transportRecipientIsCurrent(
  db: DomainDb,
  notice: { recipientEmail: string | null; accountId: string | null },
  receiptRecipient: string,
) {
  if (receiptRecipient === notice.recipientEmail) return true;
  if (!notice.accountId) return false;
  const address = await db.accountEmail.findUnique({
    where: { email: receiptRecipient },
  });
  return address?.userId === notice.accountId && !!address.verifiedAt;
}

async function sourceFromToken(tx: TransactionDb, token: string) {
  const notice = await tx.studentSignupNotice.findUnique({
    where: { tokenHash: digest(token) },
  });
  if (notice?.kind !== "INVALID_FLAGGED") throw invalid();
  const row = await lockedSource(tx, notice.surveyId);
  const recipient = await deliveryOwner(tx, row);
  if (
    recipient?.email !== notice.recipientEmail ||
    recipient?.accountId !== notice.accountId ||
    recipient?.sessionVersion !== notice.sessionVersion ||
    row.invalidityVersion !== notice.invalidityVersion
  )
    throw invalid();
  const receipt = await tx.emailDelivery.findUnique({
    where: {
      requestKind_requestId_requestVersion: {
        requestKind: "survey",
        requestId: row.id,
        requestVersion: notice.invalidityVersion,
      },
    },
    select: { recipient: true, requestInvalid: true },
  });
  // lockedSource holds the username namespace, shared with address removal.
  // A captured alias URL cannot retain authority after that alias is revoked.
  if (
    receipt?.requestInvalid &&
    !(await transportRecipientIsCurrent(tx, notice, receipt.recipient))
  )
    throw invalid();
  return row;
}

/** Bounded serial retries survive process restarts. A five-minute persisted claim prevents
 * overlapping workers from sending one notice while SMTP is still completing. */
export async function deliverSignupNotices(
  db: DomainDb,
  surveyId?: string,
  limit = 5,
  shouldStop?: () => boolean,
) {
  if (shouldStop?.()) return false;
  const staleClaimCutoff = new Date(Date.now() - 5 * 60_000);
  // Settle any final-attempt claims abandoned by a crash/restart so exhausted
  // rows cannot stay permanently PENDING and poison queue backlog health.
  await db.studentSignupNotice.updateMany({
    where: {
      ...(surveyId ? { surveyId } : {}),
      kind: { not: "INVALID_FLAGGED" },
      state: "PENDING",
      attempts: { gte: 6 },
      lastAttemptAt: { lte: staleClaimCutoff },
    },
    data: { state: "FAILED" },
  });
  const rows = await db.studentSignupNotice.findMany({
    where: {
      ...(surveyId ? { surveyId } : {}),
      kind: { not: "INVALID_FLAGGED" },
      state: { in: ["PENDING", "FAILED"] },
      attempts: { lt: 6 },
      OR: [
        { lastAttemptAt: null },
        { lastAttemptAt: { lte: staleClaimCutoff } },
      ],
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
    take: Math.min(limit, 5),
  });
  let sent = false;
  for (const row of rows) {
    if (shouldStop?.()) break;
    try {
      sent = (await deliverSignupNotice(db, row.id)) || sent;
    } catch (error) {
      console.error(
        "[signup-notices] Failed to deliver signup notice; continuing remaining batch.",
        safeErrorMeta(error),
      );
    }
  }
  return sent;
}
/** Existing staff resend authority applies only to an already-applied survey flag.
 * Credential recovery retains the same source/account and delivery receipt. */
export async function retrySignupNotices(
  db: DomainDb,
  surveyId: string,
  actorUserId?: string,
) {
  const result = await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    if (actorUserId !== undefined) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorUserId} FOR SHARE`;
      const actor = await tx.user.findUnique({ where: { id: actorUserId } });
      if (
        !actor ||
        !["HEAD", "ADMIN", "COORDINATOR"].includes(actor.role) ||
        actor.suspendedAt ||
        actor.mergedIntoId ||
        actor.recoveryVoidedAt
      )
        throw new TRPCError({ code: "FORBIDDEN" });
    }
    const row = await lockedSource(tx, surveyId, { skipPrefixLocks: true });
    await assertSignupEditPeriod(tx, row);
    if (!row.invalidatedAt) return { queued: false, emailSent: false };
    const capability = await tx.studentSignupNotice.findUnique({
      where: {
        surveyId_invalidityVersion_kind: {
          surveyId,
          invalidityVersion: row.invalidityVersion,
          kind: "INVALID_FLAGGED",
        },
      },
    });
    const recipient = await deliveryOwner(tx, row);
    // Preserve the existing reviewed credential-recovery path for the SAME
    // account/mailbox. Never transfer a retained proof to a different owner.
    const rotate =
      !!capability &&
      !!recipient &&
      recipient.email === capability.recipientEmail &&
      recipient.accountId === capability.accountId &&
      recipient.sessionVersion !== capability.sessionVersion;
    const admitCapability = async () => {
      if (!capability) {
        await enqueueSignupNotice(tx, row, "INVALID_FLAGGED");
        return;
      }
      if (!rotate || !capability || !recipient) return;
      const rebound = {
        ...capability,
        sessionVersion: recipient.sessionVersion,
      };
      await tx.studentSignupNotice.update({
        where: { id: capability.id },
        data: {
          sessionVersion: rebound.sessionVersion,
          tokenHash: digest(noticeToken(rebound)),
        },
      });
    };
    await lockEntity(tx, `request-notice:survey:${row.id}`);
    const receipt = await tx.emailDelivery.findUnique({
      where: {
        requestKind_requestId_requestVersion: {
          requestKind: "survey",
          requestId: row.id,
          requestVersion: row.invalidityVersion,
        },
      },
    });
    if (!receipt) {
      await queueRequestNotice(tx, {
        kind: "survey",
        id: row.id,
        version: row.invalidityVersion,
        invalid: true,
        reason: row.invalidReason ?? "",
        actorId: row.invalidatedById ?? "",
        recipient: row.email,
        submittedAt: row.submittedAt,
      });
      await admitCapability();
      return { queued: true, emailSent: false };
    }
    const updated = await tx.emailDelivery.updateMany({
      where: {
        id: receipt.id,
        OR: [
          { status: "FAILED" },
          { status: "PENDING", attempts: { gt: 0 } },
          ...(rotate || !capability ? [{ status: "SENT" }] : []),
        ],
        AND: [
          { OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date() } }] },
        ],
      },
      data: {
        status: "PENDING",
        attempts: 0,
        availableAt: new Date(),
        completedAt: null,
        leaseUntil: null,
        attemptId: null,
        attemptStartedAt: null,
        lastError: null,
      },
    });
    // Refused admission must preserve a currently captured URL. Rotate only
    // after this transaction owns a corresponding queued transport attempt.
    if (updated.count) {
      await admitCapability();
      await tx.studentSignupNotice.updateMany({
        where: {
          surveyId: row.id,
          invalidityVersion: row.invalidityVersion,
          kind: "INVALID_FLAGGED",
          state: { not: "SENT" },
        },
        data: { state: "PENDING", attempts: 0, sentAt: null },
      });
    }
    return { queued: updated.count === 1, emailSent: false };
  });
  if (result.queued) {
    const send = async () => {
      await (
        await import("./email/notification-delivery")
      ).deliverNotifications();
    };
    if (!deferUntilCommit(send)) await send();
  }
  return result;
}

/** Only the exact flag's existing modern capability can enter its receipt.
 * Generic historical links/retries cannot acquire a new version or mailbox owner. */
export async function modernSignupAppealUrl(
  db: DomainDb,
  surveyId: string,
  version: number,
  receiptRecipient: string,
) {
  const notice = await db.studentSignupNotice.findUnique({
    where: {
      surveyId_invalidityVersion_kind: {
        surveyId,
        invalidityVersion: version,
        kind: "INVALID_FLAGGED",
      },
    },
  });
  const row = await db.studentSurvey.findUnique({ where: { id: surveyId } });
  if (
    !notice?.tokenHash ||
    row?.invalidityVersion !== version ||
    !row.invalidatedAt
  )
    return null;
  try {
    await assertSignupEditPeriod(db, row);
  } catch {
    return null;
  }
  const recipient = await deliveryOwner(db, row);
  if (
    recipient?.email !== notice.recipientEmail ||
    recipient?.accountId !== notice.accountId ||
    recipient?.sessionVersion !== notice.sessionVersion
  )
    return null;
  if (!(await transportRecipientIsCurrent(db, notice, receiptRecipient)))
    return null;
  return `${emailOrigin()}/tutee-signup/appeal#token=${noticeToken(notice)}`;
}

export async function inspectSignupAppeal(db: DomainDb, token: string) {
  return inTransaction(db, async (tx) => {
    const row = await sourceFromToken(tx, token);
    let canAppeal = false;
    try {
      await assertSignupEditPeriod(tx, row);
      canAppeal = !!row.invalidatedAt;
    } catch {
      /* Terminal history is shown read-only. */
    }
    const appeal = await tx.studentSignupAppeal.findUnique({
      where: {
        surveyId_invalidityVersion: {
          surveyId: row.id,
          invalidityVersion: row.invalidityVersion,
        },
      },
      select: { id: true, reason: true, state: true, createdAt: true },
    });
    return {
      id: row.id,
      invalidityVersion: row.invalidityVersion,
      canAppeal: canAppeal && !appeal,
      state: row.state,
      submittedAt: row.submittedAt,
      appeal,
    };
  });
}
export async function appealStudentSignup(
  db: DomainDb,
  input:
    z.infer<typeof signupAppealInput> | z.infer<typeof ownedSignupAppealInput>,
  userId?: string,
) {
  return inTransaction(db, async (tx) => {
    let row: StudentSurvey;
    if ("token" in input) {
      row = await sourceFromToken(tx, input.token);
    } else {
      if (!userId) throw new TRPCError({ code: "FORBIDDEN" });
      const assertOwnedAppealActor = async () => {
        const actor = await tx.user.findUnique({ where: { id: userId } });
        if (
          !actor ||
          actor.role === "VIEWER" ||
          actor.suspendedAt ||
          actor.mergedIntoId ||
          actor.recoveryVoidedAt ||
          !actor.tuteeMember
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        await requireSchoolParticipation(tx, actor.id);
        await requirePolicy(tx, actor.id, "tutee-policy");
        return actor;
      };
      // Zero-lock preflight before program:period / username-namespace / User FOR SHARE
      // so unauthorized, departed, unaccepted-policy, or foreign/nonexistent probes
      // acquire zero locks and return uniform FORBIDDEN without contending on global locks.
      const preflightActor = await assertOwnedAppealActor();
      const preflightSurvey = await tx.studentSurvey.findUnique({
        where: { id: input.id },
      });
      if (
        !preflightSurvey?.tuteeId ||
        !(await ownedStudentIds(tx, preflightActor.id)).includes(
          preflightSurvey.tuteeId,
        )
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
      const actor = await assertOwnedAppealActor();
      row = await lockedSource(tx, input.id, {
        skipPrefixLocks: true,
        ownerUserId: actor.id,
      });
      if (input.expectedInvalidityVersion !== row.invalidityVersion)
        throw new TRPCError({
          code: "CONFLICT",
          message: "This request's status changed. Reload and try again.",
        });
    }
    const inputHash = studentSignupIntentDigest({
      surveyId: row.id,
      invalidityVersion: row.invalidityVersion,
      reason: input.reason,
      actor: userId ?? null,
    });
    const prior = await tx.studentSignupAppeal.findUnique({
      where: {
        surveyId_invalidityVersion: {
          surveyId: row.id,
          invalidityVersion: row.invalidityVersion,
        },
      },
    });
    if (prior) {
      if (prior.clientKey !== input.clientKey || prior.inputHash !== inputHash)
        throw new TRPCError({
          code: "CONFLICT",
          message: "An appeal has already been submitted.",
        });
      return { ok: true, appealId: prior.id };
    }
    await assertSignupEditPeriod(tx, row);
    if (!row.invalidatedAt)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "This request is not currently flagged as invalid.",
      });
    const appeal = await tx.studentSignupAppeal.create({
      data: {
        surveyId: row.id,
        invalidityVersion: row.invalidityVersion,
        actorUserId: userId,
        reason: input.reason,
        clientKey: input.clientKey,
        inputHash,
      },
    });
    // Preserve the shared staff-review handoff in this first-admission transaction.
    // Immutable receipt replay returned above, so neither a retry nor a failed
    // transaction can duplicate the event or expose its private appeal evidence.
    const applicantName = currentStudentSignupPayload(row).englishName;
    await notifyAdmins(
      {
        ...notificationData(
          "request_invalidity_appeal_pending",
          undefined,
          typeof applicantName === "string"
            ? namedNotificationDetail(
                "request_invalidity_appeal_pending",
                applicantName,
              )
            : undefined,
        ),
        link: requestStaffDestination({ kind: "survey", id: row.id }),
      },
      undefined,
      tx,
    );
    await recordDomainAudit(tx, {
      operation: "studentWorkflow.appealSignup",
      entity: "StudentSurvey",
      entityId: row.id,
      action: "Submitted signup invalidity appeal",
      effects: { appealId: appeal.id, processingBlocked: true },
    });
    return { ok: true, appealId: appeal.id };
  });
}
export async function resolveStudentSignupAppeal(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof resolveSignupAppealInput>,
) {
  const result = await inTransaction(db, async (tx) => {
    // Closure shares the period admission order with participation transfer.
    // Authorize and share-lock the acting administrator before looking up the
    // appeal so unauthorized callers cannot probe appeal existence.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    const actor = await tx.user.findUnique({ where: { id: userId } });
    if (
      !actor ||
      !["HEAD", "ADMIN"].includes(actor.role) ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    const first = await tx.studentSignupAppeal.findUnique({
      where: { id: input.id },
    });
    if (!first) throw new TRPCError({ code: "NOT_FOUND" });
    const row = await lockedSource(tx, first.surveyId, {
      skipPrefixLocks: true,
    });
    const appeal = await tx.studentSignupAppeal.findUnique({
      where: { id: input.id },
    });
    if (!appeal) throw new TRPCError({ code: "NOT_FOUND" });
    const decisionHash = studentSignupIntentDigest({
      id: input.id,
      approve: input.approve,
      expectedInvalidityVersion: input.expectedInvalidityVersion,
      actor: userId,
    });
    if (
      appeal.decisionKey === input.clientKey &&
      appeal.decisionHash === decisionHash
    )
      return { ok: true, noticeId: null };
    await assertSignupEditPeriod(tx, row);
    if (
      appeal.state !== "PENDING" ||
      !row.invalidatedAt ||
      row.invalidityVersion !== input.expectedInvalidityVersion ||
      appeal.invalidityVersion !== row.invalidityVersion
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "This request's status changed. Reload and try again.",
      });
    await consumeStudentAction(
      tx,
      input.signedTicket,
      userId,
      "SIGNUP_APPEAL",
      `${appeal.id}:${input.approve}`,
    );
    await tx.studentSignupAppeal.update({
      where: { id: appeal.id },
      data: {
        state: input.approve ? "ACCEPTED" : "REJECTED",
        resolvedAt: new Date(),
        resolvedByUserId: userId,
        decisionKey: input.clientKey,
        decisionHash,
      },
    });
    if (input.approve)
      await tx.studentSurvey.update({
        where: { id: row.id },
        data: {
          invalidReason: null,
          invalidatedAt: null,
          invalidatedById: null,
          invalidatedByName: null,
          invalidityVersion: { increment: 1 },
        },
      });
    else await closeStudentRequest(tx, row, "INVALID_REJECTED");
    const saved = await tx.studentSurvey.findUniqueOrThrow({
      where: { id: row.id },
    });
    const noticeId = await enqueueSignupNotice(
      tx,
      saved,
      input.approve ? "APPEAL_ACCEPTED" : "APPEAL_REJECTED",
    );
    await recordDomainAudit(tx, {
      operation: "studentWorkflow.resolveSignupAppeal",
      entity: "StudentSurvey",
      entityId: row.id,
      action: input.approve
        ? "Accepted signup appeal"
        : "Closed rejected signup appeal",
      effects: {
        appealId: appeal.id,
        originalEvidencePreserved: true,
        priorityRetained: input.approve,
        sessionsPreserved: true,
      },
    });
    return { ok: true, noticeId };
  });
  if (result.noticeId && !databaseScope.getStore())
    await deliverSignupNotice(db, result.noticeId);
  return { ok: true };
}

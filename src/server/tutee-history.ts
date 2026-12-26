import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type {
  TuteeHistoryInvitation,
  TuteeHistoryInvitationAttemptStatus,
} from "../../generated/prisma";
import { academicSummary } from "~/lib/academics";
import { isHistoricalTutee } from "~/lib/tutee-history";
import { legacyAcademicRecordId } from "~/lib/historical-academics";
import { historicalAcademicSnapshot } from "./historical-academics";
import { lockAccountProfile } from "./account-profile";
import {
  historyIdentitySnapshot,
  syncParticipantPerson,
} from "./person-identity";
import { lockUsernameNamespace } from "./auth/username";
import { authenticateEmailAction } from "./auth/account-emails";
import { emailSender, isEmailDeliveryAvailable } from "./email/sender";
import { verifiedRecipientEmailLocale } from "./email/recipient-locale";
import { historyInvitationScope } from "./email/required-notice-details";
import { historyInvitationEmailCopy } from "./email/direct-email-copy";
import {
  afterCommitDatabase,
  afterCommitScope,
  databaseScope,
  deferUntilCommit,
} from "./db-scope";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";

const id = z.string().min(1).max(128);
export const historyPairInput = z.object({ tuteeId: id, userId: id });
export const historyLinkInput = historyPairInput.extend({
  fingerprint: z.string().length(64),
  acknowledged: z.literal(true),
  reason: z.string().trim().min(10).max(1000),
  confirmPassword: z.string().max(1024).optional(),
});
export const historyInviteInput = z.object({
  tuteeId: id,
  email: z
    .string()
    .trim()
    .email()
    .max(254)
    .transform((v) => v.toLowerCase()),
  expectedUpdatedAt: z.date(),
  reason: z.string().trim().min(10).max(1000),
});
export const historyTokenDigest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const digest = historyTokenDigest;
export const historyAccountSelect = {
  id: true,
  name: true,
  username: true,
  email: true,
  emailVerifiedAt: true,
  academicProfile: true,
  profileVersion: true,
  mergedIntoId: true,
  recoveryVoidedAt: true,
} as const;

/** Explicit retained ownership is separate from User.studentId (the current enrollment).
 * Do not fill the roster's current `user` relation: that would redirect profile writes. */
export async function historicalOwners(db: DomainDb, tuteeIds: string[]) {
  if (!tuteeIds.length)
    return new Map<string, Awaited<ReturnType<typeof ownerAccount>>>();
  const ownerships = await db.studentProfileOwnership.findMany({
    where: { tuteeId: { in: tuteeIds } },
  });
  const accounts = await db.user.findMany({
    where: {
      id: { in: ownerships.map((r) => r.userId) },
      mergedIntoId: null,
      recoveryVoidedAt: null,
    },
    select: historyAccountSelect,
  });
  const byId = new Map(accounts.map((account) => [account.id, account]));
  return new Map(
    ownerships.map((row) => [row.tuteeId, byId.get(row.userId) ?? null]),
  );
}
const ownerAccount = (db: DomainDb, userId: string) =>
  db.user.findUnique({ where: { id: userId }, select: historyAccountSelect });

async function snapshot(db: DomainDb, input: z.infer<typeof historyPairInput>) {
  const [record, user, ownership, term] = await Promise.all([
    db.tutee.findUniqueOrThrow({
      where: { id: input.tuteeId },
      include: {
        user: {
          select: { id: true, mergedIntoId: true, recoveryVoidedAt: true },
        },
        _count: { select: { sessions: true } },
      },
    }),
    db.user.findUniqueOrThrow({
      where: { id: input.userId },
      omit: { passwordHash: false },
    }),
    db.studentProfileOwnership.findUnique({
      where: { tuteeId: input.tuteeId },
    }),
    db.term.findFirst({ where: { active: true }, select: { id: true } }),
  ]);
  if (
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.suspendedAt ||
    !user.emailVerifiedAt ||
    !user.passwordHash ||
    user.mustChangePassword
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "HISTORY_ACCOUNT_NOT_READY",
    });
  if (!isHistoricalTutee(record, term?.id ?? null))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "HISTORY_NOT_HISTORICAL",
    });
  const liveDirectUser =
    record.user && !record.user.mergedIntoId && !record.user.recoveryVoidedAt
      ? record.user
      : null;
  const ownerIds = [
    ...new Set(
      [liveDirectUser?.id, ownership?.userId].filter((v): v is string => !!v),
    ),
  ];
  const identity = await historyIdentitySnapshot(
    db,
    { kind: "TUTEE", id: record.id },
    user.id,
  );
  const conflict =
    ownerIds.some((ownerId) => ownerId !== user.id) || identity.conflict;
  // Current enrollment is managed by signup/merging, never moved by history correction.
  const currentConflict = !!liveDirectUser && liveDirectUser.id !== user.id;
  // Ownership can return to the same person, and email changes do not advance the
  // name-profile version. Bind both to the exact identity the manager reviewed.
  const fingerprint = digest(
    JSON.stringify([
      record.id,
      record.updatedAt,
      record._count.sessions,
      ownership?.userId,
      ownership?.revision,
      record.user?.id,
      liveDirectUser?.id,
      user.id,
      user.profileVersion,
      user.email,
      user.emailVerifiedAt,
      user.studentId,
      term?.id,
      identity,
    ]),
  );
  return { record, user, fingerprint, conflict, currentConflict, ownerIds };
}

async function formatHistoryLinkPreview(
  db: DomainDb,
  input: z.infer<typeof historyPairInput>,
) {
  const value = await snapshot(db, input);
  return {
    fingerprint: value.fingerprint,
    conflict: value.conflict,
    currentConflict: value.currentConflict,
    alreadyLinked: value.ownerIds.length > 0 && !value.conflict,
    record: {
      id: value.record.id,
      name: value.record.englishName,
      sessions: value.record._count.sessions,
    },
    account: {
      id: value.user.id,
      name: value.user.name,
      email: value.user.email,
    },
  };
}

/** Locked writers reuse their enclosing transaction; standalone reads take a
 * RepeatableRead snapshot so ownership, sessions and identity cannot skew. */
export function previewHistoryLinkInTransaction(
  tx: TransactionDb,
  input: z.infer<typeof historyPairInput>,
) {
  return formatHistoryLinkPreview(tx, input);
}

export async function previewHistoryLink(
  db: DomainDb,
  input: z.infer<typeof historyPairInput>,
) {
  return inTransaction(db, (tx) => formatHistoryLinkPreview(tx, input), {
    isolationLevel: "RepeatableRead",
  });
}

export async function requireHistoryManager(tx: DomainDb, actorId: string) {
  const actor = await tx.user.findUniqueOrThrow({ where: { id: actorId } });
  if (
    actor.mergedIntoId ||
    actor.suspendedAt ||
    actor.recoveryVoidedAt ||
    !["HEAD", "ADMIN"].includes(actor.role)
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "HISTORY_MANAGER_REQUIRED",
    });
  return actor;
}
const requireManager = requireHistoryManager;

/** Namespace → account → tutee locks match signup/merge ordering. The transaction only
 * changes ownership; current enrollment, academics, roles and every event row stay intact. */
export async function linkTuteeHistory(
  db: DomainDb,
  actorId: string,
  input: z.infer<typeof historyLinkInput>,
  options?: { skipLock?: boolean },
) {
  return inTransaction(db, async (tx) => {
    if (!options?.skipLock) {
      await lockUsernameNamespace(tx);
      // Stable two-phase ordering also covers Head reauthentication during an ownership correction.
      const accountIds = [...new Set([actorId, input.userId])].sort();
      for (const accountId of accountIds)
        await lockEntity(tx, `account-profile:${accountId}`);
      for (const accountId of accountIds)
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${accountId} FOR UPDATE`;
      await lockEntity(tx, `tutee:${input.tuteeId}`);
      await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id = ${input.tuteeId} FOR UPDATE`;
    }
    const actor = await requireManager(tx, actorId);
    const value = await snapshot(tx, input);
    if (value.fingerprint !== input.fingerprint)
      throw new TRPCError({ code: "CONFLICT", message: "HISTORY_STALE" });
    if (value.currentConflict)
      throw new TRPCError({ code: "CONFLICT", message: "HISTORY_USE_MERGE" });
    if (value.conflict) {
      if (!["ADMIN", "HEAD"].includes(actor.role))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "HISTORY_HEAD_REQUIRED",
        });
      await authenticateEmailAction(tx, actorId, input.confirmPassword ?? "", {
        skipLock: true,
      });
    }
    await writeOwnership(
      tx,
      input.tuteeId,
      input.userId,
      actorId,
      actor.name ?? actor.username ?? null,
      input.reason,
      value.ownerIds,
      "STAFF",
      value.conflict,
    );
    return { ok: true };
  });
}

async function writeOwnership(
  tx: TransactionDb,
  tuteeId: string,
  userId: string,
  actorId: string,
  actorName: string | null,
  reason: string,
  previousOwners: string[],
  source: string,
  identityCorrection = false,
) {
  await tx.studentProfileOwnership.upsert({
    where: { tuteeId },
    create: { tuteeId, userId },
    update: { userId, revision: { increment: 1 } },
  });
  await syncParticipantPerson(
    tx,
    "TUTEE",
    tuteeId,
    userId,
    identityCorrection || previousOwners.some((id) => id !== userId),
  );
  // Any completed staff link/correction invalidates outstanding claim links.
  await supersedeHistoryInvitationAttempts(tx, tuteeId);
  await tx.tuteeHistoryInvitation.deleteMany({ where: { tuteeId } });
  await tx.auditLog.create({
    data: {
      userId: actorId,
      userName: actorName,
      entity: "Tutee",
      entityId: tuteeId,
      operation: "tuteeHistory.link",
      kind: "ACTION",
      action: "Linked historical tutee records",
      details: { targetUserId: userId, previousOwners, reason, source },
    },
  });
}

export type HistoryInvitationReceipt = {
  attemptId: string;
  status: "PUBLISHED" | "DELIVERY_FAILED" | "SUPERSEDED" | "UNCERTAIN";
  /** An admitted candidate's expiry must never imply that it is already usable. */
  expiresAt: Date | null;
};

export function historyInvitationReceipt(attempt: {
  id: string;
  status: TuteeHistoryInvitationAttemptStatus;
  expiresAt: Date;
}): HistoryInvitationReceipt {
  return {
    attemptId: attempt.id,
    status: attempt.status === "ADMITTED" ? "UNCERTAIN" : attempt.status,
    expiresAt: attempt.status === "PUBLISHED" ? attempt.expiresAt : null,
  };
}

/** Latest explicit staff intent wins, including when that newer delivery fails.
 * Cancelling/linking also fences a first invitation which has no predecessor yet. */
export async function supersedeHistoryInvitationAttempts(
  tx: TransactionDb,
  tuteeId: string,
) {
  return tx.tuteeHistoryInvitationAttempt.updateMany({
    where: { tuteeId, status: "ADMITTED" },
    data: { status: "SUPERSEDED", settledAt: new Date() },
  });
}

/** Setup challenges and shared account-review envelopes are independent progress.
 * Hash their entire operational state so publication cannot erase a new proof,
 * account receipt or existing-account completion which happened during SMTP. */
export async function historyInvitationFingerprint(
  db: DomainDb,
  invite: TuteeHistoryInvitation | null,
) {
  const envelopes = invite
    ? await db.accountInvitation.findMany({
        where: {
          kind: "HISTORY",
          source: { path: ["tokenHash"], equals: invite.tokenHash },
        },
        orderBy: { id: "asc" },
      })
    : [];
  return digest(JSON.stringify([invite, envelopes]));
}

async function lockInvitationRecord(
  tx: TransactionDb,
  tuteeId: string,
  actorId: string,
) {
  // Period writers acquire this before the username namespace. Follow that order
  // while fencing active-term rollover, manager demotion and record edits.
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  await lockAccountProfile(tx, actorId);
  await lockEntity(tx, `tutee:${tuteeId}`);
  await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id = ${tuteeId} FOR UPDATE`;
}

async function invitationRecord(
  tx: TransactionDb,
  actorId: string,
  input: z.infer<typeof historyInviteInput>,
) {
  const actor = await requireManager(tx, actorId);
  const [record, ownership, term] = await Promise.all([
    tx.tutee.findUniqueOrThrow({
      where: { id: input.tuteeId },
      include: {
        user: {
          select: { id: true, mergedIntoId: true, recoveryVoidedAt: true },
        },
      },
    }),
    tx.studentProfileOwnership.findUnique({
      where: { tuteeId: input.tuteeId },
    }),
    tx.term.findFirst({ where: { active: true }, select: { id: true } }),
  ]);
  const liveDirectUser =
    record.user && !record.user.mergedIntoId && !record.user.recoveryVoidedAt
      ? record.user
      : null;
  if (liveDirectUser || ownership)
    throw new TRPCError({ code: "CONFLICT", message: "HISTORY_ALREADY_OWNED" });
  if (!isHistoricalTutee(record, term?.id ?? null))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "HISTORY_NOT_HISTORICAL",
    });
  if (+record.updatedAt !== +input.expectedUpdatedAt)
    throw new TRPCError({ code: "CONFLICT", message: "HISTORY_STALE" });
  return {
    record,
    actor: { name: actor.name ?? actor.username ?? null, role: actor.role },
  };
}

/** Commit admission before SMTP, retaining the complete published predecessor.
 * A candidate is inert until accepted and revalidated in a fresh transaction.
 * Process loss leaves an inert receipt; it never retries SMTP or invents access. */
export async function inviteTuteeHistory(
  db: DomainDb,
  actorId: string,
  input: z.infer<typeof historyInviteInput>,
) {
  const owner = afterCommitScope.getStore();
  // Prisma supports nested $transaction calls, so that method alone cannot prove
  // ownership of the outer commit. Transaction clients omit root lifecycle APIs.
  const canCommitAdmission =
    "$connect" in db && typeof db.$connect === "function";
  if (
    (!canCommitAdmission || databaseScope.getStore()) &&
    (!owner?.database || owner.committed)
  )
    // A caller-owned bare transaction cannot safely send after its unknown commit.
    // Require an actual owner queue or a root client which can commit admission.
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "HISTORY_DELIVERY_COMMIT_REQUIRED",
    });
  const origin = process.env.AUTH_URL;
  if (!origin || !isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "HISTORY_EMAIL_UNAVAILABLE",
    });
  const url = new URL("/history/claim", origin);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    (process.env.NODE_ENV === "production" && url.protocol !== "https:")
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "HISTORY_EMAIL_UNAVAILABLE",
    });
  const token = randomBytes(32).toString("hex");
  url.searchParams.set("token", token);
  const deliveryDb = afterCommitDatabase(db);
  const { attempt, actor } = await inTransaction(db, async (tx) => {
    await lockInvitationRecord(tx, input.tuteeId, actorId);
    const { record, actor } = await invitationRecord(tx, actorId, input);
    const predecessor = await tx.tuteeHistoryInvitation.findUnique({
      where: { tuteeId: input.tuteeId },
    });
    await supersedeHistoryInvitationAttempts(tx, input.tuteeId);
    const candidate = await tx.tuteeHistoryInvitationAttempt.create({
      data: {
        tuteeId: input.tuteeId,
        tokenHash: digest(token),
        email: input.email,
        predecessorFingerprint: await historyInvitationFingerprint(
          tx,
          predecessor,
        ),
        expectedUpdatedAt: record.updatedAt,
        expiresAt: new Date(Date.now() + 7 * 86400000),
        issuedById: actorId,
        reason: input.reason,
      },
    });
    await tx.auditLog.create({
      data: {
        userId: actorId,
        userName: actor.name,
        entity: "Tutee",
        entityId: input.tuteeId,
        kind: "ACTION",
        operation: "tuteeHistory.invite",
        action: "Admitted historical invitation delivery",
        details: {
          evidenceVersion: 1,
          actorRole: actor.role,
          outcome: "DELIVERY_ADMITTED",
          attemptId: candidate.id,
          changeApplied: false,
          reason: input.reason,
        },
      },
    });
    return { attempt: candidate, actor };
  });
  const receipt = historyInvitationReceipt(attempt);
  const scope = historyInvitationScope([{ kind: "TUTEE" }]);
  const deliver = async () => {
    // Never let a post-commit error tell the caller to replay the admitted write.
    // PUBLISHED is monotonic: uncertain commits are resolved by a fresh read only.
    try {
      const locale = await verifiedRecipientEmailLocale(deliveryDb, input.email);
      await emailSender.send({
        category: "SECURITY",
        to: input.email,
        ...historyInvitationEmailCopy({
          scope,
          url: url.href,
          exact: false,
          locale,
        }),
      });
    } catch {
      try {
        await inTransaction(deliveryDb, async (tx) => {
          const failed = await tx.tuteeHistoryInvitationAttempt.updateMany({
            where: { id: attempt.id, status: "ADMITTED" },
            data: { status: "DELIVERY_FAILED", settledAt: new Date() },
          });
          if (failed.count)
            await tx.auditLog.create({
              data: {
                userId: actorId,
                userName: actor.name,
                entity: "Tutee",
                entityId: input.tuteeId,
                kind: "ACTION",
                operation: "tuteeHistory.inviteDelivery",
                action: "Historical invitation delivery failed",
                details: {
                  evidenceVersion: 1,
                  actorRole: actor.role,
                  attemptId: attempt.id,
                  outcome: "DELIVERY_FAILED",
                  changeApplied: false,
                },
              },
            });
        });
      } catch {
        /* Read-only receipt recovery below owns an uncertain write. */
      }
      await recoverInvitationReceipt(deliveryDb, receipt);
      return;
    }
    try {
      await inTransaction(deliveryDb, async (tx) => {
        await lockInvitationRecord(tx, input.tuteeId, actorId);
        const candidate = await tx.tuteeHistoryInvitationAttempt.findUnique({
          where: { id: attempt.id },
        });
        if (candidate?.status !== "ADMITTED") return;
        let current = false;
        try {
          await invitationRecord(tx, actorId, input);
          const predecessor = await tx.tuteeHistoryInvitation.findUnique({
            where: { tuteeId: input.tuteeId },
          });
          current =
            candidate.expiresAt > new Date() &&
            (await historyInvitationFingerprint(tx, predecessor)) ===
              candidate.predecessorFingerprint;
        } catch (error) {
          // Authority/freshness rejection is final; infrastructure errors remain
          // uncertain rather than pretending the receipt was safely superseded.
          if (!(error instanceof TRPCError)) throw error;
        }
        if (current) {
          const data = {
            email: candidate.email,
            tokenHash: candidate.tokenHash,
            expectedUpdatedAt: candidate.expectedUpdatedAt,
            expiresAt: candidate.expiresAt,
            issuedById: candidate.issuedById,
            reason: candidate.reason,
            setupCodeHash: null,
            setupCodeExpiresAt: null,
            setupAttempts: 0,
            setupVerifiedAt: null,
            setupUserId: null,
          };
          await tx.tuteeHistoryInvitation.upsert({
            where: { tuteeId: input.tuteeId },
            create: { tuteeId: input.tuteeId, ...data },
            update: data,
          });
        }
        await tx.tuteeHistoryInvitationAttempt.update({
          where: { id: candidate.id },
          data: {
            status: current ? "PUBLISHED" : "SUPERSEDED",
            settledAt: new Date(),
          },
        });
        await tx.auditLog.create({
          data: {
            userId: actorId,
            userName: actor.name,
            entity: "Tutee",
            entityId: input.tuteeId,
            kind: "ACTION",
            operation: "tuteeHistory.inviteDelivery",
            action: current
              ? "Published accepted historical invitation"
              : "Historical invitation superseded after delivery",
            details: {
              evidenceVersion: 1,
              actorRole: actor.role,
              attemptId: candidate.id,
              outcome: current ? "PUBLISHED" : "SUPERSEDED",
              changeApplied: current,
            },
          },
        });
      });
    } catch {
      /* A possibly committed publication must only be read, never replayed. */
    }
    await recoverInvitationReceipt(deliveryDb, receipt);
  };
  if (!deferUntilCommit(deliver)) await deliver();
  return receipt;
}

async function recoverInvitationReceipt(
  db: DomainDb,
  receipt: HistoryInvitationReceipt,
) {
  try {
    const attempt = await db.tuteeHistoryInvitationAttempt.findUnique({
      where: { id: receipt.attemptId },
    });
    if (attempt) {
      const live =
        attempt.status === "PUBLISHED"
          ? await db.tuteeHistoryInvitation.findUnique({
              where: { tuteeId: attempt.tuteeId },
            })
          : null;
      // The durable published event stays monotonic. The response separately
      // reports if cancellation/linking/replacement has already retired its grant.
      Object.assign(
        receipt,
        attempt.status === "PUBLISHED" && live?.tokenHash !== attempt.tokenHash
          ? { status: "SUPERSEDED", expiresAt: null }
          : historyInvitationReceipt(attempt),
      );
    } else Object.assign(receipt, { status: "SUPERSEDED", expiresAt: null });
  } catch {
    // In-memory success is never claimed without a durable receipt readback.
    receipt.status = "UNCERTAIN";
    receipt.expiresAt = null;
  }
}

async function claimSnapshot(
  db: DomainDb,
  userId: string,
  token: string,
  tokenIsDigest = false,
) {
  const invite = await db.tuteeHistoryInvitation.findUnique({
    where: { tokenHash: tokenIsDigest ? token : digest(token) },
  });
  if (!invite || invite.expiresAt <= new Date())
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "HISTORY_INVITATION_INVALID",
    });
  const value = await snapshot(db, { tuteeId: invite.tuteeId, userId });
  // An email challenge proves this exact source only. Conflicting live identities
  // require a new staff review, even if the invitation predates that grouping.
  if (value.conflict)
    throw new TRPCError({ code: "CONFLICT", message: "HISTORY_HEAD_REQUIRED" });
  const secondary = await db.accountEmail.findFirst({
    where: { userId, email: invite.email, verifiedAt: { not: null } },
  });
  if (value.user.email.toLowerCase() !== invite.email && !secondary)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "HISTORY_EMAIL_MISMATCH",
    });
  if (
    value.ownerIds.length ||
    +value.record.updatedAt !== +invite.expectedUpdatedAt
  )
    throw new TRPCError({ code: "CONFLICT", message: "HISTORY_STALE" });
  // Staff suspension/demotion after sending a link revokes its ability to grant ownership.
  await requireManager(db, invite.issuedById);
  return { invite, value };
}
export async function inspectHistoryClaim(
  db: DomainDb,
  userId: string,
  token: string,
  tokenIsDigest = false,
) {
  return inTransaction(
    db,
    async (tx) => {
      const { inspectExactHistoryClaim } = await import(
        "./exact-history-invitations"
      );
      const exact = await inspectExactHistoryClaim(
        tx,
        userId,
        tokenIsDigest ? token : digest(token),
        { readOnly: true },
      );
      if (exact) return exact;
      const { invite, value } = await claimSnapshot(
        tx,
        userId,
        token,
        tokenIsDigest,
      );
      return {
        name: value.record.englishName,
        sessions: value.record._count.sessions,
        expiresAt: invite.expiresAt,
        sources: [
          {
            kind: "TUTEE" as const,
            id: value.record.id,
            name: value.record.englishName,
          },
        ],
        claimed: false,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}
export async function claimTuteeHistory(
  db: DomainDb,
  userId: string,
  token: string,
  tokenIsDigest = false,
) {
  const { claimExactHistory } = await import("./exact-history-invitations");
  const exact = await claimExactHistory(db, userId, tokenIsDigest ? token : digest(token));
  if (exact) return exact;
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockAccountProfile(tx, userId);
    const { invite } = await claimSnapshot(tx, userId, token, tokenIsDigest);
    await lockEntity(tx, `tutee:${invite.tuteeId}`);
    await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id = ${invite.tuteeId} FOR UPDATE`;
    const current = await claimSnapshot(tx, userId, token, tokenIsDigest);
    const { writeHistoricalClaimReceipt } = await import("./exact-history-invitations");
    await writeHistoricalClaimReceipt(tx, {
      tokenHash: current.invite.tokenHash,
      sources: [{ kind: "TUTEE", id: invite.tuteeId }],
      userId,
      email: current.invite.email,
      expiresAt: current.invite.expiresAt,
    });
    await writeOwnership(
      tx,
      invite.tuteeId,
      userId,
      userId,
      current.value.user.name ?? current.value.user.username ?? null,
      current.invite.reason,
      [],
      "INVITATION",
    );
    return { ok: true };
  });
}

/** Explicit pagination exposes all history without loading an entire multi-year archive. */
export async function tuteeHistoryDetails(
  db: DomainDb,
  tuteeId: string,
  page: number,
) {
  return inTransaction(
    db,
    async (tx) => {
      const [record, ownership, active, count, sessions] = await Promise.all([
        tx.tutee.findUniqueOrThrow({
          where: { id: tuteeId },
          include: { user: { select: historyAccountSelect } },
        }),
        tx.studentProfileOwnership.findUnique({ where: { tuteeId } }),
        tx.term.findFirst({
          where: { active: true },
          select: { schoolYear: true },
        }),
        tx.sessionTutee.count({ where: { tuteeId } }),
        tx.sessionTutee.findMany({
          where: { tuteeId },
          orderBy: [{ session: { date: "desc" } }, { sessionId: "asc" }],
          skip: page * 50,
          take: 50,
          select: {
            status: true,
            session: {
              select: {
                id: true,
                date: true,
                schoolYear: true,
                quarter: true,
                startMin: true,
                endMin: true,
                pairing: { select: { subject: true } },
                tutor: { select: { englishName: true } },
              },
            },
          },
        }),
      ]);
      const liveDirectUser =
        record.user && !record.user.mergedIntoId && !record.user.recoveryVoidedAt
          ? record.user
          : null;
      const retainedOwner =
        !liveDirectUser && ownership
          ? await ownerAccount(tx, ownership.userId)
          : null;
      const owner =
        liveDirectUser ??
        (retainedOwner &&
        !retainedOwner.mergedIntoId &&
        !retainedOwner.recoveryVoidedAt
          ? retainedOwner
          : null);
      const term = record.intakeTermId
        ? await tx.term.findUnique({
            where: { id: record.intakeTermId },
            select: { name: true, schoolYear: true },
          })
        : null;
      const academicRecords = await tx.historicalAcademicRecord.findMany({
        where: { tuteeId },
        select: { id: true },
        orderBy: { id: "asc" },
      });
      const historicalAcademics = [];
      for (const id of new Set([
        legacyAcademicRecordId("TUTEE", tuteeId),
        ...academicRecords.map((row) => row.id),
      ])) {
        const evidence = await historicalAcademicSnapshot(tx, id);
        historicalAcademics.push({
          recordId: evidence.recordId,
          original: evidence.original,
          current: evidence.current,
          revision: evidence.revision,
          correction: evidence.correction,
        });
      }
      // The deterministic enrollment record is first. Its original remains authoritative
      // after current-account mirrors advance; corrections are shown separately below it.
      const originalEnrollment = historicalAcademics[0]!.original;
      return {
        historicalAcademics,
        record: {
          id: record.id,
          name: record.englishName,
          alternativeNames: record.alternativeNames,
          gradeLevel: originalEnrollment.rawGrade,
          academicallyGraduated: originalEnrollment.academicallyGraduated,
          updatedAt: record.updatedAt,
        },
        owner:
          owner && !owner.mergedIntoId && !owner.recoveryVoidedAt
            ? {
                id: owner.id,
                name: owner.name,
                username: owner.username,
                emailVerified: !!owner.emailVerifiedAt,
                academic: academicSummary(
                  owner.academicProfile,
                  active?.schoolYear,
                ),
              }
            : null,
        term,
        count,
        sessions,
        page,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

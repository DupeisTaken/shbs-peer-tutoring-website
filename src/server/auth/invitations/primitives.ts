import { timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type {
  AccountInvitation,
  RegistrationCode,
  ViewerSignup,
  StudentSurvey,
} from "../../../../generated/prisma";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import type { invitationVerificationEmailCopy } from "~/server/email/direct-email-copy";
import type { DirectEmailReceipt } from "~/server/email/direct-delivery";
import { databaseScope } from "~/server/db-scope";
import {
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { getFeatures } from "~/server/program/features";
import { lockAccountProfile } from "~/server/account-profile";
import { lockCatalogue } from "~/server/qualifications";
import { lockStudentRequestReview } from "~/server/request-invalidity";
import { validStudentSignupIntent } from "~/server/student-signup-intents";
import {
  validSurvey,
  recordPublicSignupEmailConfirmation,
} from "~/server/student-survey";
import { setupInvitation } from "~/server/history-account-setup";
import { REG_CODE_ALPHABET, REG_CODE_LENGTH } from "../code";
import {
  hashCode,
  registrationCompletionProof,
  assertCrewRegistrationSource,
  assertTutorRegistrationSource,
} from "../registration-codes";

/** Authorization remains source-owned. Only this recipient-delivered envelope is login proof;
 * staff-visible registration keys never authenticate a user. Source revisions prevent a stale
 * envelope surviving replacement, cancellation, profile changes or reissued verification. */
export const sourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("staff"), id: z.string(), challenge: z.string() }),
  z.object({
    type: z.literal("viewer"),
    id: z.string(),
    challenge: z.string(),
    verifiedAt: z.string(),
  }),
  z.object({ type: z.literal("tutee"), tokenHash: z.string() }),
  z.object({
    type: z.literal("tutee-intent"),
    id: z.string(),
    challenge: z.string(),
  }),
  z.object({
    type: z.literal("history"),
    tokenHash: z.string(),
    challenge: z.string(),
    verifiedAt: z.string(),
  }),
]);
export type InvitationSource = z.infer<typeof sourceSchema>;

export const invalid = () =>
  new TRPCError({ code: "BAD_REQUEST", message: "INVITATION_INVALID" });
export const conflict = () =>
  new TRPCError({ code: "CONFLICT", message: "INVITATION_ACCOUNT_CHANGED" });
export const TTL = 15 * 60_000;
export const MAX_ATTEMPTS = 6;

export const invitationProfile = z.object({
  invitationId: z.string().min(1).max(128),
  proof: z.string().regex(/^[a-f0-9]{64}$/),
  firstName: z.string().trim().max(100).default(""),
  lastName: z.string().trim().max(100).default(""),
  preferredName: z.string().trim().max(100).optional(),
  alternativeNames: z.string().trim().max(200).optional(),
  gradeLevel: z.number().int().min(1).max(12).nullable().optional(),
  password: z.string().min(8).max(PASSWORD_MAX_LENGTH).optional(),
  reviewed: z.literal(true),
});

/** True when called at the outer DB boundary rather than inside an enclosing transaction. */
export function isTopLevelClient(client: DomainDb): boolean {
  return !databaseScope.getStore() && "$transaction" in client;
}

/** Public invitation mutations bypass signed-in audit middleware. Capture lifecycle
 * state explicitly in their transaction, excluding all codes, proofs and addresses. */
function invitationEvidence(row: AccountInvitation | null) {
  return row
    ? {
        exists: true,
        kind: row.kind,
        displayed: row.displayedCode,
        verified: Boolean(row.verifiedAt),
        completed: Boolean(row.completedAt),
        createdCredentials: Boolean(row.createdCredentialsAt),
        loginUsed: Boolean(row.loginUsedAt),
        attempts: row.attempts,
        expiresAt: row.expiresAt.toISOString(),
        recipientId: row.completedUserId,
      }
    : { exists: false };
}

export async function recordInvitationLifecycle(
  tx: DomainDb,
  row: AccountInvitation,
  operation: string,
  before: AccountInvitation | null,
  userId?: string,
  outcome = "APPLIED",
) {
  const actor = userId
    ? await tx.user.findUnique({
        where: { id: userId },
        select: { name: true, role: true },
      })
    : null;
  await tx.auditLog.create({
    data: {
      userId: userId ?? null,
      userName: actor?.name ?? "Public registration",
      entity: "AccountInvitation",
      entityId: row.id,
      kind: "ACTION",
      operation,
      action: "Account invitation lifecycle changed",
      details: {
        actorRole: actor?.role ?? "PUBLIC",
        outcome,
        before: invitationEvidence(before),
        after: invitationEvidence(row),
        sourceType: sourceSchema.parse(row.source).type,
      },
    },
  });
}

/** The completed envelope locates a historical claim without storing its raw legacy token.
 * This only returns a source digest to server callers; normal staff/record checks still run. */
export async function historyInvitationDigest(
  client: DomainDb,
  invitationId: string,
  userId: string,
) {
  const row = await client.accountInvitation.findUnique({
    where: { id: invitationId },
  });
  if (!row?.completedAt || row.completedUserId !== userId) throw invalid();
  const source = sourceSchema.parse(row.source);
  if (source.type !== "history") throw invalid();
  return source.tokenHash;
}

export async function invitationEmailOwner(client: DomainDb, email: string) {
  return client.user.findFirst({
    where: {
      OR: [
        { email },
        { emails: { some: { email, verifiedAt: { not: null } } } },
      ],
    },
    omit: { passwordHash: false },
  });
}

/** Read identity again after the credential lock. Alias transfer, account combination,
 * recovery and password rotation must revoke old proofs even on read-only previews. */
export async function lockedInvitationOwner(
  tx: TransactionDb,
  row: AccountInvitation,
) {
  const candidate = await invitationEmailOwner(tx, row.email);
  if (candidate) await lockAccountProfile(tx, candidate.id);
  const owner = await invitationEmailOwner(tx, row.email);
  if (
    (owner?.id ?? null) !== row.accountId ||
    (owner?.sessionVersion ?? null) !== row.sessionVersion ||
    owner?.mergedIntoId ||
    owner?.recoveryVoidedAt
  )
    throw conflict();
  return owner;
}

export function proofFor(row: AccountInvitation) {
  if (!row.verifiedAt) throw invalid();
  return registrationCompletionProof(
    "invitation",
    `account:${row.id}`,
    row.codeHash,
    row.verifiedAt,
  );
}

export function equal(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function receiptKind(row: AccountInvitation) {
  const receipt = z.object({ kind: z.string() }).safeParse(row.receipt);
  return receipt.success ? receipt.data.kind : row.kind;
}

export function receiptAcademicConfirmation(row: AccountInvitation) {
  const receipt = z
    .object({ academicConfirmationRequired: z.boolean() })
    .safeParse(row.receipt);
  return receipt.success && receipt.data.academicConfirmationRequired;
}

/** Validate live source authority under the same transaction as verification/redemption.
 * The source's own completion still performs its full domain checks before writing. */
export async function sourceState(
  tx: TransactionDb,
  row: AccountInvitation,
): Promise<{
  source: InvitationSource;
  staff?: RegistrationCode;
  viewer?: ViewerSignup;
  survey?: StudentSurvey;
  signupIntent?: Awaited<ReturnType<typeof validStudentSignupIntent>>;
  history?: Awaited<ReturnType<typeof setupInvitation>>;
}> {
  const source = sourceSchema.parse(row.source);
  if (source.type === "staff") {
    // Take the interview barrier before the grant row: panel replacement owns
    // that same barrier when expiring outstanding registration codes.
    const binding = await tx.registrationCode.findUnique({
      where: { id: source.id },
      select: { applicationId: true },
    });
    if (binding) await assertTutorRegistrationSource(tx, binding);
    await tx.$queryRaw`SELECT id FROM "RegistrationCode" WHERE id = ${source.id} FOR UPDATE`;
    const staff = await tx.registrationCode.findUnique({
      where: { id: source.id },
    });
    if (
      !staff ||
      staff.usedAt ||
      staff.expiresAt <= new Date() ||
      staff.attempts >= 10 ||
      staff.emailCodeHash !== source.challenge ||
      staff.pendingEmail !== row.email ||
      !staff.emailCodeExpiresAt ||
      staff.emailCodeExpiresAt <= new Date()
    )
      throw invalid();
    await assertCrewRegistrationSource(tx, staff);
    return { source, staff };
  }
  if (source.type === "viewer") {
    await tx.$queryRaw`SELECT id FROM "ViewerSignup" WHERE id = ${source.id} FOR UPDATE`;
    if (!(await getFeatures(tx)).VIEWER_SIGNUP) throw invalid();
    const viewer = await tx.viewerSignup.findUnique({
      where: { id: source.id },
    });
    if (
      viewer?.email !== row.email ||
      viewer.usedAt ||
      viewer.codeHash !== source.challenge ||
      viewer.verifiedAt?.toISOString() !== source.verifiedAt ||
      viewer.codeExpiresAt <= new Date()
    )
      throw invalid();
    return { source, viewer };
  }
  if (source.type === "tutee") {
    await lockCatalogue(tx);
    // Flags and confirmation acquire this advisory lock before touching the
    // survey row. Match that order so in-flight redemption cannot deadlock them.
    const binding = await tx.studentSurvey.findUnique({
      where: { tokenHash: source.tokenHash },
      select: { email: true },
    });
    if (binding) await lockEntity(tx, `student-survey:${binding.email}`);
    await tx.$queryRaw`SELECT id FROM "StudentSurvey" WHERE "tokenHash" = ${source.tokenHash} FOR UPDATE`;
    const survey = await validSurvey(tx, source.tokenHash, true);
    if (survey.email !== row.email) throw invalid();
    return { source, survey };
  }
  if (source.type === "tutee-intent") {
    await lockCatalogue(tx);
    await lockEntity(tx, `student-signup-intent-id:${source.id}`);
    const binding = await validStudentSignupIntent(tx, source.id);
    await lockStudentRequestReview(tx, binding.row);
    const signupIntent = await validStudentSignupIntent(tx, source.id);
    if (
      !signupIntent.intent.verifiedAt ||
      signupIntent.intent.email !== row.email ||
      signupIntent.intent.tokenHash !== source.challenge
    )
      throw invalid();
    return { source, signupIntent };
  }
  const history = await setupInvitation(tx, source.tokenHash, row.email, true);
  if (
    history.invite.setupCodeHash !== source.challenge ||
    history.invite.setupVerifiedAt?.toISOString() !== source.verifiedAt ||
    !history.invite.setupCodeExpiresAt ||
    history.invite.setupCodeExpiresAt <= new Date()
  )
    throw invalid();
  return { source, history };
}

/** Presentation follows the validated source, never the staff issuer's browser language. */
export async function sourceEmailLocale(
  tx: TransactionDb,
  state: Awaited<ReturnType<typeof sourceState>>,
) {
  if (state.viewer) return normalizeEmailLocale(state.viewer.emailLocale);
  if (state.survey) return normalizeEmailLocale(state.survey.emailLocale);
  if (state.signupIntent)
    return normalizeEmailLocale(state.signupIntent.intent.emailLocale);
  if (state.history)
    return normalizeEmailLocale(state.history.invite.emailLocale);
  const staff = state.staff;
  const application = staff?.applicationId
    ? await tx.tutorApplication.findUnique({
        where: { id: staff.applicationId },
        select: { emailLocale: true },
      })
    : staff?.crewApplicationId
      ? await tx.crewApplication.findUnique({
          where: { id: staff.crewApplicationId },
          select: { emailLocale: true },
        })
      : null;
  return normalizeEmailLocale(application?.emailLocale);
}

export function displayedInvitationCode(
  sourceKey: string,
  nonce: number | null,
  storedCodeHash?: string,
) {
  const digestFor = (identity: string) =>
    registrationCompletionProof("invitation", identity, "display", new Date(0));
  const derive = (digest: string, alphabet: string) => {
    let entropy = BigInt(`0x${digest}`);
    let code = "";
    for (let i = 0; i < REG_CODE_LENGTH; i++) {
      code += alphabet[Number(entropy % BigInt(alphabet.length))];
      entropy /= BigInt(alphabet.length);
    }
    return code;
  };
  const current =
    nonce === null
      ? digestFor(`display:${sourceKey}`).slice(0, 12).toUpperCase()
      : derive(
          digestFor(`display:mixed:v3:${sourceKey}:${nonce}`),
          REG_CODE_ALPHABET,
        );
  if (storedCodeHash === undefined || equal(hashCode(current), storedCodeHash))
    return current;
  // New mixed issuance owns a distinct derivation namespace. Numeric and older
  // mixed receipts all used the unversioned identity; recover their exact original
  // value only when its persisted hash matches, never by guessing from the nonce.
  if (nonce !== null) {
    const digest = digestFor(`display:${sourceKey}:${nonce}`);
    for (const alphabet of [
      "0123456789",
      "023456789ABCDEFGHIJKMNPQRSTUVWXYZ",
      "23456789ABCDEFGHJKMNPQRSTUVWXYZ",
    ]) {
      const legacy = derive(digest, alphabet);
      if (equal(hashCode(legacy), storedCodeHash)) return legacy;
    }
  }
  throw invalid();
}

export function invitationReceipt(row: AccountInvitation) {
  return {
    invitationId: row.id,
    ...(row.displayedCode
      ? {
          code: displayedInvitationCode(
            row.sourceKey,
            row.displayCodeNonce,
            row.codeHash,
          ),
          proof: proofFor(row),
          email: row.email,
        }
      : {}),
  };
}

/** Call only after source validation and an actual mailbox proof, under the period barrier. */
export async function recordPublicInvitationProof(
  tx: TransactionDb,
  state: Awaited<ReturnType<typeof sourceState>>,
  verifiedAt: Date,
) {
  const surveyId = state.survey?.id ?? state.signupIntent?.intent.surveyId;
  if (surveyId)
    await recordPublicSignupEmailConfirmation(tx, surveyId, verifiedAt);
}

export type DeliverAccountInvitationInput = {
  kind: string;
  email: string;
  source: InvitationSource;
  sourceKey: string;
  code?: string;
  display?: boolean;
  /** Trusted staff caller retains this object until its audit owner commits. */
  deliveryReceipt?: DirectEmailReceipt;
};

export type InvitationReceipt = ReturnType<typeof invitationReceipt>;
export type InvitationEmailMessage = {
  readonly category: "SECURITY";
  readonly signup?: boolean;
  readonly to: string;
} & ReturnType<typeof invitationVerificationEmailCopy>;

export type InFlightDeliveryHandle = {
  codeHash: string;
  createdAtMs: number;
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
};

export type StagedAccountInvitation =
  | {
      sent: true;
      receipt: InvitationReceipt;
      pendingDelivery?: Promise<void>;
    }
  | {
      sent: false;
      receipt: InvitationReceipt;
      sourceKey: string;
      issued: AccountInvitation;
      prior: AccountInvitation | null;
      message: InvitationEmailMessage;
      deliveryReceipt?: DirectEmailReceipt;
      inFlightHandle: InFlightDeliveryHandle;
    };

/** Tracks post-commit SMTP sends for non-displayed invitations so a concurrent
 * retry within the 60s reuse window awaits the actual delivery outcome instead
 * of returning a false success for an invitation that is about to roll back. */
export const inFlightDeliveries = new Map<string, InFlightDeliveryHandle>();

export function registerInFlightDelivery(
  sourceKey: string,
  codeHash: string,
  createdAt: Date,
): InFlightDeliveryHandle {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Prevent unhandled-rejection noise when no concurrent caller awaits this handle.
  promise.catch(() => undefined);
  const handle: InFlightDeliveryHandle = {
    codeHash,
    createdAtMs: createdAt.getTime(),
    promise,
    resolve,
    reject,
  };
  inFlightDeliveries.set(sourceKey, handle);
  return handle;
}

export function clearInFlightDelivery(
  sourceKey: string,
  handle: InFlightDeliveryHandle,
): void {
  if (inFlightDeliveries.get(sourceKey) === handle) {
    inFlightDeliveries.delete(sourceKey);
  }
}

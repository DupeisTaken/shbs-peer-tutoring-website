/**
 * Registration code issuance, lookup, binding, prefill, verification, proof,
 * and source-assertion helpers.
 *
 * Node runtime only (touches the database + Node crypto).
 */
import { createHmac } from "crypto";
import { TRPCError } from "@trpc/server";
import { normalizeEmailLocale, type EmailLocale } from "~/lib/email-locale";
import {
  isManagementCode,
  type RegistrationKind,
} from "~/lib/registration-kind";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { env } from "~/env";
import { db } from "~/server/db";
import { approvalScope } from "~/server/db-scope";
import {
  sendEmailWithReceipt,
  type DirectEmailReceipt,
} from "~/server/email/direct-delivery";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { invitationEmailCopy } from "~/server/email/direct-email-copy";
import { invitationPurpose } from "~/server/email/required-notice-details";
import { emailOrigin } from "~/server/email/urls";
import { verifiedRecipientEmailLocale } from "~/server/email/recipient-locale";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { getFeatures } from "~/server/program/features";
import { participantSourceRestrictions } from "~/server/participant-source-restrictions";
import { findSchoolHoursTutorLinkConflict } from "~/server/school-hours";
import { hashesEqual } from "./timing-safe";
import {
  generateRegistrationCode,
  generateEmailVerificationCode,
  normalizeRegCode,
} from "./code";
import { lockUsernameNamespace } from "./username";

export type EmailMatchedTutorBlockReason =
  | "LINKED_TO_OTHER_USER"
  | "RETAINED_OWNER_CONFLICT"
  | "HISTORY_OWNERSHIP_CONFLICT"
  | "HISTORY_QUARANTINED"
  | "CONSOLIDATED_SOURCE"
  | "SOURCE_RESTRICTION"
  | "SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT";

/** Pure guard for email-matched Tutor reuse (mirrors src/server/auth/tutor-link.ts
 * plus source participation restrictions). Email is only a linking hint and must
 * never override existing linkage, retained ownership, history quarantine, active
 * consolidation, or unresolved source restrictions. */
export function emailMatchedTutorBlockReason(input: {
  targetUserId: string | null;
  linkedUserId: string | null;
  retainedOwnerUserId: string | null;
  ownership: {
    readerUserId: string | null;
    quarantineUserIds: readonly string[];
  } | null;
  consolidationActive: boolean;
  restrictionBlockers: readonly {
    userId: string;
    reason: "MISSING_SOURCE" | "SUSPENDED" | "VOIDED" | "SCHOOL_DEPARTURE";
  }[];
  allowVoidedUserId?: string | null;
  schoolHoursConflict?: boolean;
}): EmailMatchedTutorBlockReason | null {
  const {
    targetUserId,
    linkedUserId,
    retainedOwnerUserId,
    ownership,
    consolidationActive,
    restrictionBlockers,
    allowVoidedUserId,
  } = input;
  if (linkedUserId && linkedUserId !== targetUserId)
    return "LINKED_TO_OTHER_USER";
  if (retainedOwnerUserId && retainedOwnerUserId !== targetUserId)
    return "RETAINED_OWNER_CONFLICT";
  if (ownership) {
    if (targetUserId && ownership.quarantineUserIds.includes(targetUserId))
      return "HISTORY_QUARANTINED";
    if (!targetUserId || ownership.readerUserId !== targetUserId)
      return "HISTORY_OWNERSHIP_CONFLICT";
  }
  if (consolidationActive) return "CONSOLIDATED_SOURCE";
  const effectiveBlockers = restrictionBlockers.filter(
    (blocker) =>
      !(
        allowVoidedUserId &&
        blocker.userId === allowVoidedUserId &&
        blocker.reason === "VOIDED"
      ),
  );
  if (effectiveBlockers.length > 0) return "SOURCE_RESTRICTION";
  if (input.schoolHoursConflict) return "SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT";
  return null;
}

/** Verify an email-matched Tutor row is safe to bind or reactivate for targetUserId. */
export async function assertEmailMatchedTutorReusable(
  tx: TransactionDb,
  tutorId: string,
  targetUserId: string | null,
  options?: { allowVoidedUserId?: string | null },
) {
  const [tutor, ownership, consolidation, restrictions, schoolHoursConflict] =
    await Promise.all([
      tx.tutor.findUnique({
        where: { id: tutorId },
        select: {
          user: { select: { id: true } },
          retainedOwner: { select: { userId: true } },
        },
      }),
      tx.historyRowOwnership.findUnique({
        where: { entity_recordId: { entity: "Tutor", recordId: tutorId } },
        select: { readerUserId: true, quarantineUserIds: true },
      }),
      tx.participantConsolidation.findUnique({
        where: { kind_sourceId: { kind: "TUTOR", sourceId: tutorId } },
        select: { active: true },
      }),
      participantSourceRestrictions(tx, "TUTOR", tutorId),
      targetUserId
        ? findSchoolHoursTutorLinkConflict(tx, {
            userId: targetUserId,
            tutorId,
          })
        : Promise.resolve(null),
    ]);
  const reason = emailMatchedTutorBlockReason({
    targetUserId,
    linkedUserId: tutor?.user?.id ?? null,
    retainedOwnerUserId: tutor?.retainedOwner?.userId ?? null,
    ownership,
    consolidationActive: consolidation?.active === true,
    restrictionBlockers: restrictions.blockers,
    allowVoidedUserId: options?.allowVoidedUserId ?? null,
    schoolHoursConflict: Boolean(schoolHoursConflict),
  });
  if (!reason) return;
  if (reason === "SOURCE_RESTRICTION") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Resolve this participation source's original account suspension or school departure through its owning workflow before activating or assigning it.",
    });
  }
  if (reason === "SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT") {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "This account and tutor record have different school service-hours identifiers. Ask Admin or Head to resolve their school-hours account mapping before linking.",
    });
  }
  throw new TRPCError({
    code: "CONFLICT",
    message:
      "This email matches a protected or consolidated tutor record. Ask Head to review the account linkage before continuing.",
  });
}

/** Registration codes stay valid for one week — long enough to distribute and use. */
export const CODE_TTL_DAYS = 7;
/** The emailed email-verification code is short-lived. */
export const EMAIL_CODE_TTL_MINUTES = 15;
/** Hard caps on guesses before a code/email-code is burned (defence in depth atop rate limiting). */
export const MAX_CODE_ATTEMPTS = 10;
const MAX_EMAIL_CODE_ATTEMPTS = 6;

function secret(): string {
  if (env.AUTH_SECRET) return env.AUTH_SECRET;
  // Fail closed in production even if env validation was skipped (e.g. SKIP_ENV_VALIDATION):
  // the dev fallback must never hash real OTPs/registration codes. Dev/test only.
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "AUTH_SECRET must be set in production (it keys OTP and registration-code hashing).",
    );
  }
  return "dev-insecure-registration-secret";
}

/** Keyed (HMAC) hash of a code — deterministic for lookup, not offline-brute-forceable. Normalizes
 * first so entry and lookup share one identity. Numeric digits are preserved;
 * mixed five-character codes retain O→0/1→I aliases. */
export function hashCode(code: string): string {
  return createHmac("sha256", secret())
    .update(normalizeRegCode(code))
    .digest("hex");
}

/** Short OTPs can repeat by chance. Resampling keeps the previous delivered value
 * invalid after replacement; bounded retries fail closed if the RNG is faulty. */
export function freshEmailCode(
  previousHashes: (string | null | undefined)[],
): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = generateEmailVerificationCode();
    if (!previousHashes.includes(hashCode(code))) return code;
  }
  throw new Error("Could not generate a fresh email verification code.");
}

/** Completion grants are high-entropy, purpose-bound proofs returned only after an OTP succeeds.
 * The exact challenge hash and verification timestamp invalidate grants on resend/reverification.
 * Expiry and single use are enforced by the account-write transaction, not by browser state. */
export function registrationCompletionProof(
  purpose: "viewer" | "invitation" | "history" | "crew",
  id: string,
  codeHash: string,
  verifiedAt: Date,
): string {
  return createHmac("sha256", secret())
    .update(
      JSON.stringify([
        "registration-completion",
        purpose,
        id,
        codeHash,
        verifiedAt.toISOString(),
      ]),
    )
    .digest("hex");
}

export interface IssueCodeOptions {
  email?: string | null;
  tutorId?: string | null;
  applicationId?: string | null;
  /** The CrewApplication this code was issued for (revoking the code reverts it to PENDING). */
  crewApplicationId?: string | null;
  label?: string | null;
  issuedById?: string | null;
  issuedByName?: string | null;
  /** Participation codes create Tutor/Crew access; management kinds create only their rank. */
  kind?: RegistrationKind;
  /** Caller already holds username-namespace and (for tutor grants) application/interview locks. */
  skipLock?: boolean;
}

/**
 * Issue a new registration code. Returns the plaintext code plus the row id. On the rare collision
 * in the shared five-character invitation namespace it retries.
 */
export async function issueRegistrationCode(
  opts: IssueCodeOptions,
  client: DomainDb = db,
): Promise<{ id: string; code: string; expiresAt: Date }> {
  return inTransaction(client, async (tx) => {
    // Share the database fence with displayed invitations, even for callers that
    // issue participation codes outside a surrounding transaction.
    await lockUsernameNamespace(tx);
    const kind = opts.kind ?? "TUTOR";
    const management = isManagementCode(kind);
    // Management invitations always require an active Admin/Head issuer.
    // Participation invitations (TUTOR/CREW) issued on behalf of a staff actor
    // (issuedById present) must likewise verify live active Admin/Head authority
    // under User FOR SHARE; system/automated promotion flows without issuedById
    // remain permitted only for non-management kinds.
    if (management || opts.issuedById != null) {
      if (opts.issuedById && !opts.skipLock)
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${opts.issuedById} FOR SHARE`;
      const issuer = opts.issuedById
        ? await tx.user.findUnique({ where: { id: opts.issuedById } })
        : null;
      if (
        !issuer ||
        !["ADMIN", "HEAD"].includes(issuer.role) ||
        issuer.suspendedAt ||
        issuer.mergedIntoId ||
        issuer.recoveryVoidedAt
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: management
            ? "Only Admin or Head may issue management invitations."
            : "Administrator access required.",
        });
      if (
        management &&
        (opts.tutorId || opts.applicationId || opts.crewApplicationId)
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Management invitations cannot grant participation.",
        });
    }
    await assertTutorRegistrationSource(tx, opts);
    return createRegistrationCode(opts, tx);
  });
}

async function createRegistrationCode(
  opts: IssueCodeOptions,
  client: TransactionDb,
) {
  const expiresAt = new Date(Date.now() + CODE_TTL_DAYS * 24 * 60 * 60 * 1000);
  const email = opts.email?.trim() ? opts.email.trim().toLowerCase() : null;
  const crewChallenge = opts.crewApplicationId
    ? await client.crewSignupVerification.findFirst({
        where: {
          applicationId: opts.crewApplicationId,
          codeExpiresAt: { gt: new Date() },
        },
        select: { codeHash: true },
      })
    : null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateRegistrationCode();
    if (crewChallenge?.codeHash === hashCode(code)) continue;
    const clash = await client.registrationCode.findUnique({
      where: { code },
      select: { id: true },
    });
    if (clash) continue;
    const displayed = await client.accountInvitation.findFirst({
      where: { displayedCode: true, codeHash: hashCode(code) },
      select: { id: true },
    });
    if (displayed) continue;
    const row = await client.registrationCode.create({
      data: {
        code,
        kind: opts.kind ?? "TUTOR",
        email,
        tutorId: opts.tutorId ?? null,
        applicationId: opts.applicationId ?? null,
        crewApplicationId: opts.crewApplicationId ?? null,
        label: opts.label?.trim() ? opts.label.trim() : null,
        issuedById: opts.issuedById ?? null,
        issuedByName: opts.issuedByName ?? null,
        expiresAt,
      },
      select: { id: true },
    });
    const issuer = opts.issuedById
      ? await client.user.findUnique({
          where: { id: opts.issuedById },
          select: { id: true, role: true, name: true, username: true },
        })
      : null;
    await client.auditLog.create({
      data: {
        userId: issuer?.id ?? null,
        userName: issuer?.name ?? issuer?.username ?? "System",
        entity: "RegistrationCode",
        entityId: row.id,
        operation: "registration.issue",
        action: "Issued registration invitation",
        approvalId: approvalScope.getStore(),
        details: {
          actorRole: issuer?.role ?? "SYSTEM",
          outcome: "APPLIED",
          before: { issued: false },
          after: { issued: true },
          kind: opts.kind ?? "TUTOR",
          issuedById: opts.issuedById ?? null,
          tutorId: opts.tutorId ?? null,
          applicationId: opts.applicationId ?? null,
          crewApplicationId: opts.crewApplicationId ?? null,
          expiresAt: expiresAt.toISOString(),
        },
      },
    });
    return { id: row.id, code, expiresAt };
  }
  throw new Error("Could not generate a unique registration code.");
}

/** Email a five-character invitation code after its issuing transaction commits.
 * Delivery is best-effort so a transient mail outage never rolls back a created
 * code or accepted application; staff can still share the code from the menu. */
export async function deliverRegistrationCodeEmail(
  input: {
    email: string;
    code: string;
    kind: RegistrationKind;
    expiresAt: Date;
    locale?: EmailLocale;
    deliveryReceipt?: DirectEmailReceipt;
  },
  client: DomainDb = db,
): Promise<boolean> {
  const receipt: DirectEmailReceipt = input.deliveryReceipt ?? {
    emailed: false,
  };
  receipt.emailed = false;
  const email = input.email.trim().toLowerCase();
  if (!email || !isEmailDeliveryAvailable("SECURITY")) return false;
  let origin: string;
  try {
    origin = emailOrigin();
  } catch {
    return false;
  }
  const timeZone = await getProgramTimeZone(client);
  const locale = input.locale
    ? normalizeEmailLocale(input.locale)
    : await verifiedRecipientEmailLocale(client, email);
  const message = {
    category: "SECURITY" as const,
    to: email,
    ...invitationEmailCopy({
      locale,
      code: input.code,
      purpose: invitationPurpose(input.kind),
      deadline: { at: input.expiresAt, timeZone },
      url: `${origin}/register?code=${encodeURIComponent(input.code)}`,
    }),
  };
  try {
    await sendEmailWithReceipt(message, receipt);
  } catch {
    receipt.emailed = false;
    return false;
  }
  return receipt.emailed;
}

/** Public-application grants remain bound to their live approval and module.
 * Manual crew keys without an application retain their existing authorization. */
export async function assertCrewRegistrationSource(
  client: DomainDb,
  row: { kind: string; crewApplicationId: string | null },
) {
  if (row.kind !== "CREW" || !row.crewApplicationId) return;
  if (!(await getFeatures(client)).CREW)
    throw new TRPCError({ code: "FORBIDDEN", message: "CREW_DISABLED" });
  await client.$queryRaw`SELECT id FROM "CrewApplication" WHERE id = ${row.crewApplicationId} FOR UPDATE`;
  const application = await client.crewApplication.findUnique({
    where: { id: row.crewApplicationId },
    select: { status: true },
  });
  if (application?.status !== "ACCEPTED")
    throw new TRPCError({ code: "BAD_REQUEST", message: "INVITATION_INVALID" });
}

/** An unfinished application grant shares the flag's lock through its credential write.
 * Staff review details never become part of a public invitation error. Independent
 * manual grants have no application source, and completed invitation receipts skip this check. */
export async function assertTutorRegistrationSource(
  client: TransactionDb,
  row: { applicationId?: string | null },
) {
  if (!row.applicationId) return;
  await lockEntity(client, `interview:${row.applicationId}`);
  // Approval callers can already own a Serializable snapshot. A row lock makes
  // a later committed flag abort that stale snapshot instead of reading past it.
  await client.$queryRaw`SELECT id FROM "TutorApplication" WHERE id = ${row.applicationId} FOR UPDATE`;
  const application = await client.tutorApplication.findUnique({
    where: { id: row.applicationId },
    select: { invalidatedAt: true, status: true },
  });
  if (
    !application ||
    application.invalidatedAt ||
    application.status !== "ACCEPTED"
  )
    throw new TRPCError({ code: "BAD_REQUEST", message: "INVITATION_INVALID" });
}

/** Load a code row by its plaintext value (no validity checks). */
async function loadCode(code: string, client: DomainDb = db) {
  return client.registrationCode.findUnique({ where: { code } });
}

export type CodeRow = NonNullable<Awaited<ReturnType<typeof loadCode>>>;

export type CodeError = "not-found" | "expired" | "used" | "too-many-attempts";

/** Resolve a usable (unused, unexpired, under attempt cap) code, or an error reason. */
export async function resolveUsableCode(
  code: string,
  client: DomainDb = db,
): Promise<{ ok: true; row: CodeRow } | { ok: false; error: CodeError }> {
  const row = await loadCode(code, client);
  if (!row) return { ok: false, error: "not-found" };
  if (row.usedAt) return { ok: false, error: "used" };
  if (row.expiresAt < new Date()) return { ok: false, error: "expired" };
  if (row.attempts >= MAX_CODE_ATTEMPTS)
    return { ok: false, error: "too-many-attempts" };
  // This read only drives prefill. Every subsequent write rechecks under the
  // interview lock so a flag applied after this response cannot grant access.
  if (row.applicationId) {
    const application = await client.tutorApplication.findUnique({
      where: { id: row.applicationId },
      select: { invalidatedAt: true, status: true },
    });
    if (
      !application ||
      application.invalidatedAt ||
      application.status !== "ACCEPTED"
    )
      return { ok: false, error: "not-found" };
  }
  if (row.kind === "CREW" && row.crewApplicationId) {
    if (!(await getFeatures(client)).CREW)
      throw new TRPCError({ code: "FORBIDDEN", message: "CREW_DISABLED" });
    const crewApplication = await client.crewApplication.findUnique({
      where: { id: row.crewApplicationId },
      select: { status: true },
    });
    if (crewApplication?.status !== "ACCEPTED")
      return { ok: false, error: "not-found" };
  }
  return { ok: true, row };
}

/** Count a failed guess against a code. */
export async function bumpCodeAttempt(
  id: string,
  database: DomainDb = db,
): Promise<void> {
  await database.registrationCode.update({
    where: { id },
    data: { attempts: { increment: 1 } },
  });
}

/**
 * Prefill / binding info for the registration form: any bound email, and (when the code links an
 * existing roster Tutor or an accepted application) the known name + grade so the form starts
 * pre-populated.
 */
export async function codePrefill(row: CodeRow, client: DomainDb = db) {
  // Only explicit name parts prefill the four-field editor; old full names remain visible context.
  const source = row.applicationId
    ? await client.tutorApplication.findUnique({
        where: { id: row.applicationId },
      })
    : row.crewApplicationId
      ? await client.crewApplication.findUnique({
          where: { id: row.crewApplicationId },
        })
      : row.tutorId
        ? await client.tutor.findUnique({ where: { id: row.tutorId } })
        : null;
  // A returning roster keeps its established identity during promotion. Prefill
  // must describe that exact invitation-bound roster too, rather than suggesting
  // a request-local correction that account creation will correctly refuse to adopt.
  const names =
    row.applicationId && row.tutorId
      ? ((await client.tutor.findUnique({ where: { id: row.tutorId } })) ??
        source)
      : source;
  return {
    boundEmail: row.email?.toLowerCase() ?? null,
    firstName: names?.firstName ?? "",
    lastName: names?.lastName ?? "",
    preferredName: names?.preferredName ?? "",
    alternativeNames: names?.alternativeNames ?? "",
    // A stored null means there is no unsplit original. A live roster label
    // may consist only of alternate names or the username fallback.
    legacyName: names
      ? "englishName" in names
        ? names.legacyName
        : names.name
      : null,
    gradeLevel: source && "gradeLevel" in source ? source.gradeLevel : null,
    gradeSchoolYear:
      source && "gradeSchoolYear" in source ? source.gradeSchoolYear : null,
  };
}

export interface EmailVerificationSnapshot {
  pendingEmail: string | null;
  emailCodeHash: string | null;
  emailCodeExpiresAt: Date | null;
  emailCodeAttempts: number;
  emailVerifiedAt: Date | null;
}

/**
 * Stage the email-verification step: store the email + a hashed four-digit code (and its
 * expiry) on the code row. Returns the plaintext email code, staged hash, and prior
 * verification snapshot so post-commit delivery failures can compensate safely. Enforces
 * any email binding on the code.
 */
export async function setEmailVerification(
  row: CodeRow,
  email: string,
  client: DomainDb = db,
): Promise<
  | {
      ok: true;
      emailCode: string;
      stagedHash: string;
      prior: EmailVerificationSnapshot;
    }
  | { ok: false; error: "email-mismatch" | "conflict" }
> {
  return inTransaction(
    client,
    async (tx): ReturnType<typeof setEmailVerification> => {
      await lockUsernameNamespace(tx);
      await assertTutorRegistrationSource(tx, row);
      await assertCrewRegistrationSource(tx, row);
      const normalized = email.trim().toLowerCase();
      if (row.email && row.email.toLowerCase() !== normalized) {
        return { ok: false, error: "email-mismatch" };
      }
      // A staff-visible key and the preceding challenge must not become mailbox proof.
      const emailCode = freshEmailCode([
        row.code ? hashCode(row.code) : null,
        row.emailCodeHash,
      ]);
      const stagedHash = hashCode(emailCode);
      const prior: EmailVerificationSnapshot = {
        pendingEmail: row.pendingEmail,
        emailCodeHash: row.emailCodeHash,
        emailCodeExpiresAt: row.emailCodeExpiresAt,
        emailCodeAttempts: row.emailCodeAttempts,
        emailVerifiedAt: row.emailVerifiedAt,
      };
      const changed = await tx.registrationCode.updateMany({
        where: {
          id: row.id,
          usedAt: null,
          expiresAt: { gt: new Date() },
          pendingEmail: row.pendingEmail,
          emailCodeHash: row.emailCodeHash,
          emailVerifiedAt: row.emailVerifiedAt,
        },
        data: {
          pendingEmail: normalized,
          emailCodeHash: stagedHash,
          emailCodeExpiresAt: new Date(
            Date.now() + EMAIL_CODE_TTL_MINUTES * 60 * 1000,
          ),
          emailCodeAttempts: 0,
          emailVerifiedAt: null,
        },
      });
      if (changed.count !== 1) return { ok: false, error: "conflict" };
      return { ok: true, emailCode, stagedHash, prior };
    },
  );
}

/** Verify the emailed four-digit code; on success stamp emailVerifiedAt on the code row. */
export async function confirmEmailCode(
  row: CodeRow,
  emailCode: string,
  client: DomainDb = db,
): Promise<
  | { ok: true; completionProof: string }
  | {
      ok: false;
      error: "no-pending" | "expired" | "too-many-attempts" | "mismatch";
    }
> {
  return inTransaction(client, async (tx): ReturnType<typeof confirmEmailCode> => {
    await lockUsernameNamespace(tx);
    await assertTutorRegistrationSource(tx, row);
    await assertCrewRegistrationSource(tx, row);
    if (!row.emailCodeHash || !row.pendingEmail || !row.emailCodeExpiresAt) {
      return { ok: false, error: "no-pending" };
    }
    if (row.emailCodeExpiresAt < new Date())
      return { ok: false, error: "expired" };
    if (row.emailCodeAttempts >= MAX_EMAIL_CODE_ATTEMPTS) {
      return { ok: false, error: "too-many-attempts" };
    }
    if (!hashesEqual(hashCode(emailCode), row.emailCodeHash)) {
      await tx.registrationCode.updateMany({
        where: {
          id: row.id,
          usedAt: null,
          emailCodeHash: row.emailCodeHash,
          emailCodeAttempts: { lt: MAX_EMAIL_CODE_ATTEMPTS },
        },
        data: { emailCodeAttempts: { increment: 1 } },
      });
      return { ok: false, error: "mismatch" };
    }
    const verifiedAt = new Date();
    const verified = await tx.registrationCode.updateMany({
      where: {
        id: row.id,
        usedAt: null,
        pendingEmail: row.pendingEmail,
        emailCodeHash: row.emailCodeHash,
        emailCodeAttempts: { lt: MAX_EMAIL_CODE_ATTEMPTS },
        emailCodeExpiresAt: { gt: new Date() },
      },
      data: { emailVerifiedAt: verifiedAt },
    });
    return verified.count === 1
      ? {
          ok: true,
          completionProof: registrationCompletionProof(
            "invitation",
            row.id,
            row.emailCodeHash,
            verifiedAt,
          ),
        }
      : { ok: false, error: "mismatch" };
  });
}

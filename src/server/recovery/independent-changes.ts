import { z } from "zod";

type Change = {
  entity: string;
  operation: string;
  changedFields: unknown;
  before: unknown;
  after: unknown;
};
const names = [
  "firstName",
  "lastName",
  "preferredName",
  "legacyName",
  "alternativeNames",
];
const preservedFields: Record<string, ReadonlySet<string>> = {
  User: new Set([
    ...names,
    "name",
    "username",
    "email",
    "profileVersion",
    "emailSecurity",
    "emailMessages",
    "emailInfo",
    "emailReviewRequests",
    "emailEventReminders",
    "emailSecondaryRecipients",
    "emailLocale",
    "passwordHash",
    "sessionVersion",
    "sessionRevokedAt",
    // History ownership invalidates old private-read sessions. Preserve the live
    // epoch; typed ownership/execution rows remain unsupported independently.
    "historyAccessRevision",
    "mustChangePassword",
    "twoFactorEnabled",
    "emailVerifiedAt",
    "suspendedAt",
    "suspendedReason",
    "refreshAuthorityRevision",
    "role",
    "canTranslate",
    "crewStatus",
    "affiliation",
  ]),
  Tutor: new Set([
    ...names,
    "englishName",
    "nameFieldsConfirmed",
    "username",
    "email",
    "updatedAt",
    "preferredAssignedBlocks",
    "workloadPreferenceVersion",
  ]),
  Tutee: new Set([
    ...names,
    "englishName",
    "email",
    "phone",
    "preferredContact",
    "updatedAt",
  ]),
  Person: new Set(["revision", "updatedAt"]),
};
const fields = z.array(z.string()).max(200);
const expiry = z.object({ expiresAt: z.string() });

/** This is preservation, never replay. Full changed-column coverage is required:
 * equal redacted snapshots cannot prove that an ownership or private field stayed put. */
export function preservedRecoveryChange(change: Change): boolean {
  const parsed = fields.safeParse(change.changedFields);
  if (!parsed.success) return false;
  // Delivery preferences belong to the account, not its admission. Journal
  // every write, but preserve these settings rather than compensating them.
  if (change.entity === "NotificationPreference") {
    const allowed =
      change.operation === "UPDATE"
        ? ["badgeEnabled", "emailEnabled"]
        : ["INSERT", "DELETE"].includes(change.operation)
          ? ["userId", "category", "badgeEnabled", "emailEnabled"]
          : [];
    return (
      allowed.length > 0 &&
      parsed.data.length > 0 &&
      parsed.data.every((field) => allowed.includes(field))
    );
  }
  if (change.operation !== "UPDATE") return false;
  // A supported independent role/suspension write also advances the database-owned
  // scheduling epoch. Preserve it; compensation must never restore old authority.
  // A standalone epoch edit or a merge/ownership change remains unsupported.
  if (
    change.entity === "User" &&
    parsed.data.includes("refreshAuthorityRevision") &&
    !parsed.data.some((field) => field === "role" || field === "suspendedAt")
  )
    return false;
  if (change.entity === "User" && parsed.data.includes("role")) {
    const after = z
      .object({
        role: z.enum(["ADMIN", "HEAD", "COORDINATOR", "VIEWER", "CREW"]),
      })
      .safeParse(change.after);
    if (!after.success) return false;
  }
  const allowed = preservedFields[change.entity];
  if (allowed && parsed.data.every((field) => allowed.has(field))) return true;
  if (
    (change.entity === "EmailVerificationCode" ||
      change.entity === "PasswordResetToken") &&
    parsed.data.length === 1 &&
    parsed.data[0] === "consumedAt"
  ) {
    const hasConsumedAt = (row: unknown): boolean =>
      Boolean(row && typeof row === "object" && "consumedAt" in row);
    // `recovery_safe_row()` omits `consumedAt` from redacted before/after JSONB
    // snapshots while recording the authoritative PG column diff in `changedFields`.
    // When unredacted values are present, also verify strict null -> timestamp.
    if (hasConsumedAt(change.before) || hasConsumedAt(change.after)) {
      const before = z
        .object({ consumedAt: z.string().nullable() })
        .safeParse(change.before);
      const after = z
        .object({ consumedAt: z.string() })
        .safeParse(change.after);
      return (
        before.success &&
        before.data.consumedAt === null &&
        after.success &&
        !Number.isNaN(Date.parse(after.data.consumedAt))
      );
    }
    return true;
  }
  if (
    change.entity !== "RegistrationCode" ||
    parsed.data.some(
      (field) =>
        ![
          "expiresAt",
          "emailCodeHash",
          "emailCodeExpiresAt",
          "emailVerifiedAt",
        ].includes(field),
    )
  )
    return false;
  const before = expiry.safeParse(change.before);
  const after = expiry.safeParse(change.after);
  // A separate revocation remains effective. Extending/rebinding authorization
  // is a different decision and must not be silently adopted by this adapter.
  return (
    before.success &&
    after.success &&
    Date.parse(after.data.expiresAt) <= Date.parse(before.data.expiresAt)
  );
}

export function preservedRecoveryEvent(changes: Change[]): boolean {
  return changes.length > 0 && changes.every(preservedRecoveryChange);
}

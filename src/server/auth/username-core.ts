import { academicSummary } from "~/lib/academics";
/** DB-injected canonical handles. This core never imports the application's global client. */
import { TRPCError } from "@trpc/server";
import { lockAccountProfile } from "~/server/account-profile-lock";
import { databaseScope } from "~/server/db-scope";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { defaultUsername, usernameCandidates } from "~/lib/username";
import { lockUsernameNamespace } from "./username-namespace";
export { defaultUsername } from "~/lib/username";
export { lockUsernameNamespace } from "./username-namespace";

/**
 * Split a single display string ("Alice Chen", "Madonna", "Mary Jane Watson") into name parts
 * for a Tutor record. The FIRST token is the first name and the REST is the last name — a
 * single-token name keeps an empty last name (never duplicate it into "Madonna Madonna"). The
 * `englishName` is the parts rejoined (or the raw string when it has no usable tokens).
 */
export function splitDisplayName(display: string): {
  firstName: string;
  lastName: string;
  englishName: string;
} {
  const raw = display.trim();
  const parts = raw.split(/\s+/).filter(Boolean);
  const firstName = parts[0] ?? raw;
  const lastName = parts.slice(1).join(" ");
  const englishName = [firstName, lastName].filter(Boolean).join(" ") || raw;
  return { firstName, lastName, englishName };
}

type UsernameOwner = { excludeTutorId?: string; excludeUserId?: string };

async function usernameTaken(
  tx: TransactionDb,
  username: string,
  owner: UsernameOwner,
) {
  const [user, tutor] = await Promise.all([
    tx.user.findFirst({
      where: {
        username: { equals: username, mode: "insensitive" },
        ...(owner.excludeUserId ? { id: { not: owner.excludeUserId } } : {}),
      },
      select: { id: true },
    }),
    tx.tutor.findFirst({
      where: {
        username: { equals: username, mode: "insensitive" },
        ...(owner.excludeTutorId ? { id: { not: owner.excludeTutorId } } : {}),
      },
      select: { id: true },
    }),
  ]);
  return user !== null || tutor !== null;
}

/** A required transaction client prevents accidentally releasing the lock before saving. */
export async function ensureUniqueUsername(
  base: string,
  opts: UsernameOwner,
  tx: TransactionDb,
): Promise<string> {
  // Recent Prisma transactions support nested $transaction, but never root $connect.
  if ("$connect" in tx)
    throw new Error("Username allocation requires an active transaction.");
  await lockUsernameNamespace(tx);
  for (const candidate of usernameCandidates(base)) {
    if (!(await usernameTaken(tx, candidate, opts))) return candidate;
  }
  throw new Error("Username namespace exhausted.");
}

/** Existing identity handles are never silently suffixed, normalized or renamed on collision. */
export async function canonicalUsername(
  tx: TransactionDb,
  base: string,
  owner: UsernameOwner & {
    userUsername?: string | null;
    tutorUsername?: string | null;
  },
): Promise<string> {
  await lockUsernameNamespace(tx);
  const established = [owner.userUsername, owner.tutorUsername].find(
    (value) => value != null && value.length > 0,
  );
  if (!established) return ensureUniqueUsername(base, owner, tx);
  if (await usernameTaken(tx, established, owner))
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "This established username belongs to another identity. Ask Head to reconcile the accounts.",
    });
  return established;
}

/** Reconcile linked mirrors under the account-owned handle; allocate students only on explicit enrollment/backfill. */
export async function ensureUserUsername(
  userId: string,
  client: DomainDb,
  options: {
    verifiedStudent?: boolean;
    preferredLatinName?: string;
    graduationYear?: number | null;
    /** Explicit identity writes may need a neutral handle when every display field is absent. */
    namelessIdentity?: boolean;
    /** Caller already holds username-namespace + account-profile:${userId} + User FOR UPDATE (or EXCLUSIVE table lock). */
    skipLock?: boolean;
    /** Read-side backfill: assign missing handles without bumping User.profileVersion or Tutor.updatedAt. */
    preserveProfileVersion?: boolean;
  } = {},
): Promise<string> {
  // Fast path for root-client reads (e.g. account.me, sign-in): avoid acquiring the global
  // username namespace lock and updating UsernameNamespaceGuard when no handle needs allocation
  // or mirror reconciliation. Callers inside an active transaction always take the locked path.
  if (!databaseScope.getStore() && "$connect" in client) {
    const existing = await client.user.findUnique({
      where: { id: userId },
      select: {
        username: true,
        role: true,
        emailVerifiedAt: true,
        tutor: { select: { username: true } },
      },
    });
    if (!existing) return "";
    if (
      !options.namelessIdentity &&
      !existing.tutor &&
      (existing.role === "VIEWER" ||
        (existing.role === "STUDENT" &&
          (!options.verifiedStudent || !existing.emailVerifiedAt)))
    )
      return existing.username ?? "";
    if (
      existing.username &&
      (!existing.tutor || existing.tutor.username === existing.username)
    )
      return existing.username;
  }

  return inTransaction(client, async (tx) => {
    await lockUsernameNamespace(tx);
    if (!options.skipLock) await lockAccountProfile(tx, userId);
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        role: true,
        name: true,
        firstName: true,
        lastName: true,
        legacyName: true,
        emailVerifiedAt: true,
        academicProfile: true,
        tutor: { select: { id: true, username: true } },
      },
    });
    if (!user) return "";
    if (
      !options.namelessIdentity &&
      !user.tutor &&
      (user.role === "VIEWER" ||
        (user.role === "STUDENT" &&
          (!options.verifiedStudent || !user.emailVerifiedAt)))
    )
      return user.username ?? "";
    // Canonical academic evidence wins over creation hints, including after a rejected intake
    // correction. Unknown legacy reports never acquire an invented graduation suffix.
    const graduationYear = user.academicProfile
      ? user.academicProfile.confirmedAt
        ? academicSummary(user.academicProfile).expectedGraduationYear
        : null
      : options.graduationYear;
    const names = options.namelessIdentity
      ? { firstName: "", lastName: "" }
      : user.firstName
        ? { firstName: user.firstName, lastName: user.lastName ?? "" }
        : splitDisplayName(user.legacyName ?? user.name ?? "");
    const username = await canonicalUsername(
      tx,
      defaultUsername(
        names.firstName,
        names.lastName,
        graduationYear,
        options.preferredLatinName,
      ),
      {
        excludeUserId: user.id,
        excludeTutorId: user.tutor?.id,
        userUsername: user.username,
        tutorUsername: user.tutor?.username,
      },
    );
    if (user.username !== username)
      await tx.user.update({
        where: { id: user.id },
        data: options.preserveProfileVersion
          ? { username }
          : { username, profileVersion: { increment: 1 } },
      });
    if (user.tutor && user.tutor.username !== username) {
      if (options.preserveProfileVersion) {
        // Read-side backfill leaves Tutor.updatedAt untouched so open roster editors
        // do not hit false optimistic-concurrency conflicts.
        await tx.$executeRaw`UPDATE "Tutor" SET "username" = ${username} WHERE id = ${user.tutor.id}`;
      } else {
        await tx.tutor.update({
          where: { id: user.tutor.id },
          data: { username },
        });
      }
      // Preserve a trace when repairing old divergence; historical names/signatures remain untouched.
      await tx.auditLog.create({
        data: {
          userId: user.id,
          entity: "User",
          entityId: user.id,
          operation: "identity.reconcileUsername",
          kind: "ACTION",
          action: "Synchronized tutor username to account",
          details: {
            username,
            oldTutorUsername: user.tutor.username,
            tutorId: user.tutor.id,
          },
        },
      });
    }
    return username;
  });
}

/** Admin/Head chooses an explicit bounded set; page reads never assign old student identities. */
export async function backfillStudentUsernames(
  client: DomainDb,
  actorId: string,
  userIds: string[],
) {
  if (
    userIds.length < 1 ||
    userIds.length > 100 ||
    new Set(userIds).size !== userIds.length
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Select between 1 and 100 distinct student accounts.",
    });
  const sortedUserIds = [...new Set(userIds)].sort();
  return inTransaction(client, async (tx) => {
    // Canonical lock order: username-namespace -> sorted account-profile:* ->
    // sorted User row locks (FOR UPDATE for targets, FOR SHARE for distinct actor)
    // so User(actorId) FOR SHARE never precedes account-profile:* or upgrades FOR SHARE -> FOR UPDATE.
    await lockUsernameNamespace(tx);
    for (const id of sortedUserIds) {
      await lockEntity(tx, `account-profile:${id}`);
    }
    const targetSet = new Set(sortedUserIds);
    const rowLockIds = [...new Set([actorId, ...sortedUserIds])].sort();
    for (const id of rowLockIds) {
      if (targetSet.has(id)) {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
      }
    }
    const actor = await tx.user.findUniqueOrThrow({ where: { id: actorId } });
    if (
      !["ADMIN", "HEAD"].includes(actor.role) ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    const actorName = actor.name ?? actor.username ?? null;
    const assigned = new Map<string, string>();
    for (const id of sortedUserIds) {
      const user = await tx.user.findUnique({ where: { id } });
      if (user?.role !== "STUDENT" || !user.emailVerifiedAt)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Backfill requires verified student accounts.",
        });
      const username = await ensureUserUsername(id, tx, {
        verifiedStudent: true,
        skipLock: true,
      });
      assigned.set(id, username);
      if (!user.username)
        await tx.auditLog.create({
          data: {
            userId: actorId,
            userName: actorName,
            entity: "User",
            entityId: id,
            operation: "admin.backfillStudentUsernames",
            kind: "ACTION",
            action: "Assigned verified student username",
            details: { username },
          },
        });
    }
    return userIds.map((id) => ({ id, username: assigned.get(id)! }));
  });
}

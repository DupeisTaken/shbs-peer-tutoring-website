import { TRPCError } from "@trpc/server";
import { portalAccess } from "~/lib/portal-access";
import {
  accountRetirementFamilyIds,
  accountRetirementChain,
} from "~/server/account-history";
import { getFeatures } from "~/server/program/features";
import { lockEntity, type TransactionDb } from "~/server/transactions";

export const PATROL_CREDIT_INTERVAL_MS = 20 * 60_000;
export const PATROL_HOURS = 0.5;

const ELEVATED_CREW_ROLES = new Set(["HEAD", "ADMIN", "COORDINATOR"]);

export interface LiveCrewPatrolAccount {
  role: string;
  crewStatus: string | null;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  emailVerifiedAt?: Date | null;
  mustChangePassword?: boolean;
  schoolDeparture: {
    reason: string | null;
    observerRevoked?: boolean;
    tutorDerived?: boolean;
  } | null;
}

export type CrewPatrolEligibilityDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: "FORBIDDEN";
      reason:
        | "ACCOUNT_MISSING"
        | "ACCOUNT_RETIRED"
        | "ACCOUNT_VOIDED"
        | "ACCOUNT_SUSPENDED"
        | "ACCOUNT_SETUP_INCOMPLETE"
        | "CREW_FEATURE_DISABLED"
        | "SCHOOL_DEPARTURE"
        | "VIEWER_NOT_ALLOWED"
        | "CREW_STATUS_NOT_ACTIVE";
      message: string;
    };

/**
 * Pure post-lock eligibility check matching `protectedProcedure` + `crewProcedure`
 * + `portalAccess.canParticipate`. Evaluates the locked live `User` row and `CREW`
 * feature toggle so concurrently revoked, suspended, departed, retired, voided,
 * demoted, or feature-disabled callers cannot record patrols or claim credit.
 */
export function evaluateLiveCrewPatrolEligibility(
  account: LiveCrewPatrolAccount | null,
  crewFeatureEnabled: boolean,
): CrewPatrolEligibilityDecision {
  if (!account) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "ACCOUNT_MISSING",
      message: "Active crew access required.",
    };
  }
  if (account.mergedIntoId) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "ACCOUNT_RETIRED",
      message: "This login has been retired.",
    };
  }
  if (account.recoveryVoidedAt) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "ACCOUNT_VOIDED",
      message: "This account is no longer active.",
    };
  }
  if (account.suspendedAt) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "ACCOUNT_SUSPENDED",
      message: "Your account is suspended.",
    };
  }
  if (account.mustChangePassword === true || account.emailVerifiedAt === null) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "ACCOUNT_SETUP_INCOMPLETE",
      message:
        "Confirm your email address and password before making account changes.",
    };
  }
  if (!crewFeatureEnabled) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "CREW_FEATURE_DISABLED",
      message: "The crew module is disabled.",
    };
  }
  const access = portalAccess({
    role: account.role,
    suspendedAt: account.suspendedAt,
    mergedIntoId: account.mergedIntoId,
    recoveryVoidedAt: account.recoveryVoidedAt,
    schoolDeparture: account.schoolDeparture
      ? {
          reason: account.schoolDeparture.reason,
          observerRevoked: account.schoolDeparture.observerRevoked ?? false,
          tutorDerived: account.schoolDeparture.tutorDerived ?? false,
        }
      : null,
  });
  if (access.departed) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "SCHOOL_DEPARTURE",
      message:
        "School departure is confirmed. Ask Admin or Head to review your return.",
    };
  }
  if (!access.canParticipate || account.role === "VIEWER") {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "VIEWER_NOT_ALLOWED",
      message: "Active crew access required.",
    };
  }
  if (
    !ELEVATED_CREW_ROLES.has(account.role) &&
    account.crewStatus !== "ACTIVE"
  ) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: "CREW_STATUS_NOT_ACTIVE",
      message: "Active crew access required.",
    };
  }
  return { allowed: true };
}

/**
 * Re-verify live actor crew eligibility and `CREW` feature enablement AFTER acquiring
 * canonical locks (`lockAttendanceSchedule` -> `program:period` -> `lockUsernameNamespace`
 * -> `lockPatrolCreditOwner` -> `User FOR SHARE`).
 */
export async function assertLiveCrewPatrolEligibility(
  tx: TransactionDb,
  userId: string,
): Promise<void> {
  const account = await tx.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      crewStatus: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
      schoolDeparture: {
        select: {
          reason: true,
          observerRevoked: true,
          tutorDerived: true,
        },
      },
    },
  });
  const features = await getFeatures(tx);
  const decision = evaluateLiveCrewPatrolEligibility(account, features.CREW);
  if (!decision.allowed) {
    throw new TRPCError({
      code: decision.code,
      message: decision.message,
    });
  }
}

/** UTC buckets are independent of timezone/DST and ignore room order, notes and headcounts.
 * A sweep consumes every bucket it observed, but earns only one credit. */
export function patrolEvidenceWindows(observations: { observedAt: Date }[]) {
  return [
    ...new Set(
      observations.map(
        ({ observedAt }) =>
          Math.floor(observedAt.getTime() / PATROL_CREDIT_INTERVAL_MS) *
          PATROL_CREDIT_INTERVAL_MS,
      ),
    ),
  ]
    .sort((a, b) => a - b)
    .map((time) => new Date(time));
}

/** Claim time is server time, never the caller's backdated observation. Historical evidence
 * remains useful, but automatic credit requires the whole sweep within the last 20 minutes.
 * The separate future-time guard permits at most one minute of device clock skew. */
export function isRecentPatrol(
  observations: { observedAt: Date }[],
  now: Date,
) {
  return (
    observations.length > 0 &&
    observations.every(
      ({ observedAt }) =>
        observedAt.getTime() >= now.getTime() - PATROL_CREDIT_INTERVAL_MS &&
        observedAt.getTime() <= now.getTime() + 60_000,
    )
  );
}

async function assertPatrolAuthorExists(
  tx: TransactionDb,
  authorId: string,
  historical: boolean,
) {
  if (typeof tx.user?.findUnique !== "function") return;
  const exists = await tx.user.findUnique({
    where: { id: authorId },
    select: { id: true },
  });
  if (!exists) {
    throw new TRPCError({
      code: historical ? "NOT_FOUND" : "FORBIDDEN",
      message: historical
        ? "Patrol author account not found."
        : "Active crew access required.",
    });
  }
}

/** Share combine's account advisory locks, in the same sorted order and before row writes.
 * Re-read the ownership mapping after waiting: retiring an account cannot reset its budget.
 * Corrections may retain a retired author, while new submissions require a live login. */
export async function lockPatrolCreditOwner(
  tx: TransactionDb,
  authorId: string,
  historical = false,
) {
  await assertPatrolAuthorExists(tx, authorId, historical);
  const initial = await accountRetirementChain(tx, authorId);
  const ownerId = initial[initial.length - 1]!;
  for (const id of [...initial].sort())
    await lockEntity(tx, `account-profile:${id}`);
  await assertPatrolAuthorExists(tx, authorId, historical);
  const current = await accountRetirementChain(tx, authorId);
  if (JSON.stringify(current) !== JSON.stringify(initial))
    throw new TRPCError({
      code: "CONFLICT",
      message: "Account changed. Reload before submitting.",
    });
  if (!historical && current.length > 1)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This login has been retired.",
    });
  return accountRetirementFamilyIds(tx, ownerId);
}

/** Caller holds the owner lock until commit. Both the rolling server-time cooldown and
 * immutable evidence reservations must allow a new award; a bucket boundary never resets
 * the cooldown. A denied award still permits recording observations with zero hours. */
export async function eligiblePatrolCredit(
  tx: TransactionDb,
  ownerIds: string[],
  observations: { observedAt: Date }[],
  now: Date,
) {
  if (!isRecentPatrol(observations, now)) return false;
  const latest = await tx.patrol.findFirst({
    where: { crewUserId: { in: ownerIds }, creditAwardedAt: { not: null } },
    orderBy: { creditAwardedAt: "desc" },
    select: { creditAwardedAt: true },
  });
  if (
    latest?.creditAwardedAt &&
    now.getTime() - latest.creditAwardedAt.getTime() < PATROL_CREDIT_INTERVAL_MS
  )
    return false;
  return !(await tx.patrolCreditWindow.findFirst({
    where: {
      crewUserId: { in: ownerIds },
      windowStart: { in: patrolEvidenceWindows(observations) },
    },
    select: { patrolId: true },
  }));
}

/** Reservations only accumulate. A correction does not move/refund a credit or clear its
 * original evidence; it also reserves newly corrected windows against future replay.
 * Existing legacy/corrected overlaps keep their prior owner and historical hour totals. */
export async function reservePatrolEvidence(
  tx: TransactionDb,
  patrol: { id: string; crewUserId: string },
  observations: { observedAt: Date }[],
  correction = false,
) {
  await tx.patrolCreditWindow.createMany({
    data: patrolEvidenceWindows(observations).map((windowStart) => ({
      crewUserId: patrol.crewUserId,
      patrolId: patrol.id,
      windowStart,
    })),
    // New awards require all unique claims to succeed atomically. Corrections add evidence
    // without another award and may overlap existing reservations from historical records.
    skipDuplicates: correction,
  });
}

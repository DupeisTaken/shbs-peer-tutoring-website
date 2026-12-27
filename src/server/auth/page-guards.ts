import { cache } from "react";
import { redirect } from "next/navigation";
import { portalAccess } from "~/lib/portal-access";
import { isMessageManager, isMessageSupervisor } from "~/lib/messaging";
import { auth } from "~/server/auth";
import { getRequestUser, REQUEST_USER_SELECT } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { hasAccountPolicy } from "~/server/policy-acceptance";
import type { DomainDb } from "~/server/transactions";

export type GuardedActorRecord = {
  id: string;
  role: string;
  name?: string | null;
  email?: string | null;
  username?: string | null;
  emailVerifiedAt?: Date | null;
  mustChangePassword?: boolean | null;
  suspendedAt?: Date | null;
  mergedIntoId?: string | null;
  recoveryVoidedAt?: Date | null;
  tuteeMember?: boolean | null;
  studentId?: string | null;
  tutorId?: string | null;
  tutorAccessRevoked?: boolean | null;
  crewStatus?: string | null;
  canTranslate?: boolean | null;
  schoolDeparture?: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
  tutor?: { id: string; username?: string | null; status: string } | null;
};

export type ActorEligibilityRequirements = {
  /** Require completed email verification and password setup (default: true). */
  requireOnboardingComplete?: boolean;
  /** Optional allowlist of roles (e.g. `["HEAD", "ADMIN"]`). */
  allowedRoles?: readonly string[];
  /** Optional denylist of roles (e.g. `["VIEWER"]`). */
  forbidRoles?: readonly string[];
  /** Require live tutor workspace access (blocks management-linked ARCHIVED tutors while preserving pure archived tutors). */
  requireTutorWorkspace?: boolean;
  /** Require live management read access (staff or observer). */
  requireManagementRead?: boolean;
  /** Require live management read access without read-only masking (staff triage). */
  requireManagementWrite?: boolean;
  /** Require messaging manager (`HEAD`, `ADMIN`, `COORDINATOR`). */
  requireMessageManager?: boolean;
  /** Require messaging supervisor (`HEAD`, `ADMIN`). */
  requireMessageSupervisor?: boolean;
  /** Custom fallback redirect when role/capability check fails. */
  forbiddenRedirect?: string;
};

export type ActorEligibilityResult<TActor extends GuardedActorRecord> =
  | {
      ok: true;
      actor: TActor;
      access: ReturnType<typeof portalAccess>;
      liveTutorId: string | null;
    }
  | {
      ok: false;
      reason:
        | "UNAUTHENTICATED"
        | "SUSPENDED"
        | "ONBOARDING_REQUIRED"
        | "FORBIDDEN";
      redirectTo: string;
    };

const ELEVATED_ROLES = new Set(["HEAD", "ADMIN", "COORDINATOR"]);

/**
 * Layer 1 (pure, deterministic): evaluate live account eligibility against
 * page/component requirements with zero DB or Next.js side effects.
 */
export function evaluateActorEligibility<TActor extends GuardedActorRecord>(
  actor: TActor | null | undefined,
  requirements: ActorEligibilityRequirements = {},
): ActorEligibilityResult<TActor> {
  if (!actor || actor.mergedIntoId || actor.recoveryVoidedAt) {
    return {
      ok: false,
      reason: "UNAUTHENTICATED",
      redirectTo: "/signin",
    };
  }
  if (actor.suspendedAt) {
    return {
      ok: false,
      reason: "SUSPENDED",
      redirectTo: "/suspended",
    };
  }

  const requireOnboardingComplete =
    requirements.requireOnboardingComplete ?? true;
  if (
    requireOnboardingComplete &&
    (actor.mustChangePassword === true || actor.emailVerifiedAt === null)
  ) {
    return {
      ok: false,
      reason: "ONBOARDING_REQUIRED",
      redirectTo: "/onboarding/email",
    };
  }

  const access = portalAccess({
    role: actor.role,
    suspendedAt: actor.suspendedAt ?? null,
    mergedIntoId: actor.mergedIntoId ?? null,
    recoveryVoidedAt: actor.recoveryVoidedAt ?? null,
    tutorAccessRevoked: Boolean(actor.tutorAccessRevoked),
    schoolDeparture: actor.schoolDeparture ?? null,
  });

  if (requirements.forbidRoles?.includes(actor.role)) {
    return {
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: requirements.forbiddenRedirect ?? "/my-account",
    };
  }

  if (
    requirements.allowedRoles &&
    !requirements.allowedRoles.includes(actor.role)
  ) {
    return {
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: requirements.forbiddenRedirect ?? "/",
    };
  }

  if (requirements.requireManagementRead && !access.canReadManagement) {
    return {
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: requirements.forbiddenRedirect ?? "/",
    };
  }

  if (
    requirements.requireManagementWrite &&
    (!access.canReadManagement || access.managementReadOnly)
  ) {
    return {
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: requirements.forbiddenRedirect ?? "/",
    };
  }

  if (requirements.requireMessageManager && !isMessageManager(actor.role)) {
    return {
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: requirements.forbiddenRedirect ?? "/messages",
    };
  }

  if (
    requirements.requireMessageSupervisor &&
    !isMessageSupervisor(actor.role)
  ) {
    return {
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: requirements.forbiddenRedirect ?? "/messages",
    };
  }

  const liveTutorId =
    actor.role === "VIEWER" || actor.tutorAccessRevoked
      ? null
      : (actor.tutorId ?? null);

  if (requirements.requireTutorWorkspace) {
    if (!liveTutorId) {
      return {
        ok: false,
        reason: "FORBIDDEN",
        redirectTo:
          requirements.forbiddenRedirect ??
          (access.canReadManagement ? "/admin" : "/"),
      };
    }
    // Management-linked ARCHIVED tutors have had can-tutor revoked (while pure
    // archived tutors keep read-only access to their own history).
    const isManagementLinked =
      ELEVATED_ROLES.has(actor.role) || actor.role === "VIEWER";
    if (isManagementLinked && actor.tutor?.status === "ARCHIVED") {
      return {
        ok: false,
        reason: "FORBIDDEN",
        redirectTo: "/admin",
      };
    }
  }

  return {
    ok: true,
    actor,
    access,
    liveTutorId,
  };
}

/**
 * Layer 2 (React.cache-backed RSC helpers): reuse `auth()` + `getRequestUser`
 * so page guards and layout guards share the single per-request User read.
 */
export const getRequestSessionAndActor = cache(async () => {
  const session = await auth();
  if (!session?.user) {
    return { session: null, actor: null };
  }
  const actor = await getRequestUser(session.user.id);
  return { session, actor };
});

export async function requirePageActor(
  requirements: ActorEligibilityRequirements = {},
) {
  const { session, actor } = await getRequestSessionAndActor();
  if (!session?.user) redirect("/signin");
  const evaluation = evaluateActorEligibility(actor, requirements);
  if (!evaluation.ok) {
    redirect(evaluation.redirectTo);
  }
  return {
    session,
    actor: evaluation.actor,
    access: evaluation.access,
    liveTutorId: evaluation.liveTutorId,
  };
}

/**
 * Non-redirecting RSC eligibility check for conditional dashboard widgets
 * (e.g. email quota card, staff triage summary).
 */
export async function checkRequestActorEligibility(
  requirements: ActorEligibilityRequirements = {},
) {
  const { session, actor } = await getRequestSessionAndActor();
  if (!session?.user) {
    return {
      ok: false as const,
      reason: "UNAUTHENTICATED" as const,
      redirectTo: "/signin",
    };
  }
  return evaluateActorEligibility(actor, requirements);
}

/**
 * Dedicated RSC guard for `/student` (`student/page.tsx`):
 * - Enforces authentication, suspension, onboarding, and non-VIEWER rules.
 * - Evaluates tutee participation/policy consent WITHOUT redirecting when the
 *   inline consent gate in `student/layout.tsx` is active (`hasTuteePortalAccess: false`),
 *   so `student/page.tsx` skips protected DB queries without causing a redirect loop.
 */
export async function requireStudentPageAccess() {
  const { session, actor, access } = await requirePageActor({
    forbidRoles: ["VIEWER"],
    forbiddenRedirect: "/my-account",
  });
  const needsPolicyCheck =
    !access.departed && Boolean(actor.tuteeMember) && Boolean(actor.tutorId);
  const pastAcceptance = needsPolicyCheck
    ? await hasAccountPolicy(db, actor.id, "tutee-policy")
    : null;
  const hasTuteePortalAccess =
    access.departed ||
    (Boolean(actor.tuteeMember) && (!actor.tutorId || Boolean(pastAcceptance)));
  return {
    session,
    actor,
    access,
    hasTuteePortalAccess,
  };
}

/**
 * Dedicated RSC guard for `(tutor)/dashboard` and `(tutor)/handbook`.
 * Enforces live tutor link, revocation status, onboarding, and blocks
 * management-linked ARCHIVED tutors while preserving pure archived tutors.
 */
export async function requireTutorPageActor() {
  const result = await requirePageActor({
    requireTutorWorkspace: true,
  });
  return {
    ...result,
    liveTutorId: result.liveTutorId!,
  };
}

/**
 * Dedicated RSC guard for `/admin/messages` and `/admin/messages/supervision`.
 */
export async function requireAdminMessagesPageActor(options?: {
  supervisorOnly?: boolean;
}) {
  return requirePageActor(
    options?.supervisorOnly
      ? {
          requireMessageSupervisor: true,
          forbiddenRedirect: "/messages",
        }
      : {
          requireMessageManager: true,
          forbiddenRedirect: "/messages",
        },
  );
}

/**
 * Layer 3 (non-cached fresh DB check): bypasses `React.cache` for Server
 * Actions, mutation entry points, or tests that must observe newly committed
 * account state directly from PostgreSQL.
 */
export async function checkFreshActorEligibility(
  client: DomainDb,
  userId: string,
  requirements: ActorEligibilityRequirements = {},
) {
  const actor = await client.user.findUnique({
    where: { id: userId },
    select: REQUEST_USER_SELECT,
  });
  return evaluateActorEligibility(actor, requirements);
}

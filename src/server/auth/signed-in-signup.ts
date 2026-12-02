import { hasReadyCredentials } from "~/lib/account-readiness";
import { fullPersonName } from "~/lib/person-name";
import type { Role } from "~/server/auth/config";
import type { DomainDb } from "~/server/transactions";

const signedInAccountSelect = {
  id: true,
  email: true,
  emailLocale: true,
  name: true,
  firstName: true,
  lastName: true,
  preferredName: true,
  alternativeNames: true,
  role: true,
  username: true,
  passwordHash: true,
  emailVerifiedAt: true,
  mustChangePassword: true,
  suspendedAt: true,
  mergedIntoId: true,
  recoveryVoidedAt: true,
  tutorId: true,
  tutorAccessRevoked: true,
  crewStatus: true,
  tuteeMember: true,
  studentId: true,
  profileVersion: true,
  sessionVersion: true,
  tutor: { select: { status: true } },
  academicProfile: { select: { gradeLevel: true, status: true } },
  emails: {
    where: { verifiedAt: { not: null } },
    select: { email: true },
  },
} as const;

export type SignedInSignupUser = NonNullable<
  Awaited<ReturnType<typeof loadSignedInSignupUser>>
>;

async function loadSignedInSignupUser(db: DomainDb, userId: string) {
  return db.user.findUnique({
    where: { id: userId },
    select: signedInAccountSelect,
  });
}

export type ResolvedSignedInSignupAccount =
  | {
      ready: false;
      needsOnboarding: true;
      userId: string;
      email: string;
    }
  | {
      ready: true;
      needsOnboarding: false;
      user: SignedInSignupUser;
      verifiedEmails: string[];
    };

/**
 * Resolve whether an authenticated session belongs to an active account whose primary
 * email and credentials are already verified. Unverified onboarding accounts never bypass
 * mailbox verification; suspended, retired or voided accounts return null.
 */
export async function resolveSignedInSignupAccount(
  db: DomainDb,
  userId: string,
): Promise<ResolvedSignedInSignupAccount | null> {
  const user = await loadSignedInSignupUser(db, userId);
  if (
    !user ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.suspendedAt
  ) {
    return null;
  }
  if (!hasReadyCredentials(user)) {
    return {
      ready: false,
      needsOnboarding: true,
      userId: user.id,
      email: user.email,
    };
  }
  const verifiedEmails = [
    ...new Set([
      user.email.trim().toLowerCase(),
      ...user.emails.map((item) => item.email.trim().toLowerCase()),
    ]),
  ];
  return {
    ready: true,
    needsOnboarding: false,
    user,
    verifiedEmails,
  };
}

export function canonicalAccountDisplayName(user: {
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  preferredName?: string | null;
  alternativeNames?: string | null;
  username?: string | null;
  email: string;
}): string {
  const explicit = user.name?.trim();
  if (explicit) return explicit;
  const composed = fullPersonName({
    firstName: user.firstName ?? "",
    lastName: user.lastName ?? "",
  });
  if (composed) return composed;
  const handle = user.username?.trim();
  return handle && handle.length > 0 ? handle : user.email;
}

export function signedInWorkspaceHref(account: {
  role: Role;
  tutorId: string | null;
  crewStatus: string | null;
  tuteeMember: boolean;
}): string {
  if (
    account.role === "HEAD" ||
    account.role === "ADMIN" ||
    account.role === "COORDINATOR" ||
    account.role === "VIEWER"
  ) {
    return "/admin";
  }
  if (account.tutorId) return "/dashboard";
  if (account.crewStatus === "ACTIVE") return "/patrol";
  if (account.tuteeMember) return "/student";
  return "/";
}

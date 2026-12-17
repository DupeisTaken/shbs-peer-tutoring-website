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
  legacyName: true,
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
  schoolDeparture: {
    select: {
      reason: true,
      observerRevoked: true,
      tutorDerived: true,
    },
  },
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

/** Structured identity fields prefilled in read-only boxes for signed-in signup forms. */
export function signedInAccountIdentityFields(user: SignedInSignupUser) {
  return {
    name: canonicalAccountDisplayName(user),
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    preferredName: user.preferredName ?? null,
    alternativeNames: user.alternativeNames ?? null,
    legacyName: user.legacyName ?? null,
    email: user.email,
  };
}

/**
 * Look up editable contact defaults and saved active time-slot availability from the
 * signed-in account's own prior participation records (newest owned tutee first, then
 * linked tutor availability / applications). Never reads another user's records.
 */
export async function resolveSignedInAccountPrefills(
  db: DomainDb,
  user: SignedInSignupUser,
  verifiedEmails: string[],
  ownedTuteeIds: string[],
  activeSlotIds?: readonly string[],
): Promise<{
  phone: string | null;
  preferredContact: string | null;
  accountSlotIds: string[];
}> {
  const emailMatches = verifiedEmails.map((address) => ({
    email: { equals: address, mode: "insensitive" as const },
  }));
  const tuteeIds = [
    ...new Set([
      ...(user.studentId ? [user.studentId] : []),
      ...ownedTuteeIds,
    ]),
  ];
  const [recentTutees, recentTutorApp, recentCrewApp, tutorSlots] =
    await Promise.all([
      tuteeIds.length
        ? db.tutee.findMany({
            where: { id: { in: tuteeIds } },
            orderBy: { createdAt: "desc" },
            take: 5,
            select: {
              phone: true,
              preferredContact: true,
              ...(activeSlotIds
                ? { availabilities: { select: { slotId: true } } }
                : {}),
            },
          })
        : Promise.resolve([]),
      // Only read TutorApplication rows proven to belong to this user's linked tutor
      // profile (never unverified public submissions matched solely by email).
      user.tutorId
        ? db.tutorApplication.findFirst({
            where: {
              OR: [
                { requestedTutorId: user.tutorId },
                { promotedTutorId: user.tutorId, status: "ACCEPTED" },
              ],
              invalidatedAt: null,
              preferredContact: { not: null },
            },
            orderBy: { createdAt: "desc" },
            select: { preferredContact: true },
          })
        : Promise.resolve(null),
      emailMatches.length
        ? db.crewApplication.findFirst({
            where: {
              OR: emailMatches,
              preferredContact: { not: null },
            },
            orderBy: { createdAt: "desc" },
            select: { preferredContact: true },
          })
        : Promise.resolve(null),
      activeSlotIds && user.tutorId && !user.tutorAccessRevoked
        ? db.tutorAvailability.findMany({
            where: { tutorId: user.tutorId },
            select: { slotId: true },
          })
        : Promise.resolve([]),
    ]);

  const nonEmptyTrim = (value: string | null | undefined): string | null => {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    return trimmed;
  };
  const phone =
    nonEmptyTrim(recentTutees.find((row) => row.phone?.trim())?.phone) ?? null;
  const preferredContact =
    nonEmptyTrim(
      recentTutees.find((row) => row.preferredContact?.trim())
        ?.preferredContact,
    ) ??
    nonEmptyTrim(recentTutorApp?.preferredContact) ??
    nonEmptyTrim(recentCrewApp?.preferredContact) ??
    null;

  let accountSlotIds: string[] = [];
  if (activeSlotIds && activeSlotIds.length > 0) {
    const activeSet = new Set(activeSlotIds);
    const tuteeSlots = recentTutees
      .map((row) =>
        ("availabilities" in row && Array.isArray(row.availabilities)
          ? row.availabilities
              .map((entry) => entry.slotId)
              .filter((slotId) => activeSet.has(slotId))
          : []),
      )
      .find((slotList) => slotList.length > 0);
    const candidateSlots =
      tuteeSlots ??
      tutorSlots
        .map((entry) => entry.slotId)
        .filter((slotId) => activeSet.has(slotId));
    const selectedSet = new Set(candidateSlots);
    accountSlotIds = activeSlotIds.filter((slotId) => selectedSet.has(slotId));
  }

  return { phone, preferredContact, accountSlotIds };
}

export function signedInWorkspaceHref(account: {
  role: Role;
  tutorId: string | null;
  crewStatus: string | null;
  tuteeMember: boolean;
  schoolDeparture?: { reason: string | null } | null;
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
  if (
    !account.schoolDeparture?.reason &&
    (account.crewStatus === "ACTIVE" || account.crewStatus === "OPTED_OUT")
  ) {
    return "/patrol";
  }
  if (account.tuteeMember) return "/student";
  return "/";
}

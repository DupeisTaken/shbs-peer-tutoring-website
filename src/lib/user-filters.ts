import { accountMembership, membershipBadges } from "./account-membership";
import { isPastTutor } from "./tutor-visibility";
import {
  buildPersonSearchTerms,
  matchesNormalizedSearchTerms,
  matchesPersonSearch,
  normalizeSearchText,
} from "./person-search";
export type Selection = { include: string[]; exclude: string[] };
export type UserFilters = {
  role: Selection;
  status: Selection;
  account: Selection;
  showPastTutors: boolean;
  showUnverified: boolean;
};
export const emptyUserFilters = (): UserFilters => ({
  role: { include: [], exclude: [] },
  status: { include: [], exclude: [] },
  account: { include: [], exclude: [] },
  showPastTutors: false,
  showUnverified: false,
});
/** Only an explicit Tutor-only include makes lifecycle status meaningful. */
export function isTutorStatusApplicable(role: Selection): boolean {
  return (
    role.include.length > 0 &&
    role.include.every((value) => value === "TUTOR") &&
    !role.exclude.includes("TUTOR")
  );
}

/** Normalize on both restoration and edits so a hidden selection cannot return later. */
export function normalizeUserFilters(filters: UserFilters): UserFilters {
  return isTutorStatusApplicable(filters.role)
    ? filters
    : { ...filters, status: { include: [], exclude: [] } };
}
/** OR inside one include list, AND across dimensions; exclusion always takes precedence. */
export function matchesSelection(
  value: string | null | undefined,
  selection: Selection,
) {
  const normalized = value ?? "__none__";
  return (
    !selection.exclude.includes(normalized) &&
    (!selection.include.length || selection.include.includes(normalized))
  );
}
/** Presentation-only facts for one independent directory member. These fields
 * never supply account authority or replace the representative's role badges. */
export type UserFilterMember = {
  role: string | null;
  tutorStatus: string | null;
  account: string;
  tutorId?: string | null;
  tutorAccessRevoked?: boolean;
  tuteeMember?: boolean;
  canTranslate?: boolean;
  crewStatus?: string | null;
  emailVerifiedAt?: Date | string | null;
  userId?: string | null;
  currentTutee?: boolean;
  hasTuteeHistory?: boolean;
  hasTutorHistory?: boolean;
  name?: string;
  firstName?: string | null;
  lastName?: string | null;
  preferredName?: string | null;
  alternativeNames?: string | null;
  legacyName?: string | null;
  username?: string | null;
  email?: string | null;
  tutor?: { status: string; username?: string | null } | null;
  searchTerms?: string[];
};
export type UserFilterRow = UserFilterMember & {
  directoryMembers?: UserFilterMember[];
  personSearchTerms?: string[];
};

export type IndexedUserFilterRow<T extends UserFilterRow = UserFilterRow> = {
  row: T;
  /** Each independent directory member keeps its own pre-normalized terms;
   * sibling members are never merged into a shared haystack. */
  members: readonly {
    member: UserFilterMember;
    terms: readonly string[];
  }[];
};

export function indexUserFilterRow<T extends UserFilterRow>(
  row: T,
): IndexedUserFilterRow<T> {
  const members = row.directoryMembers?.length ? row.directoryMembers : [row];
  const standaloneTerms = !row.directoryMembers?.length
    ? (row.personSearchTerms ?? [])
    : [];
  return {
    row,
    members: members.map((member) => ({
      member,
      terms: buildPersonSearchTerms(
        { ...member, legacyName: member.legacyName ?? member.name },
        [
          member.name,
          member.username,
          member.email,
          member.tutor?.username,
          ...(member.searchTerms ?? []),
          ...standaloneTerms,
        ],
      ),
    })),
  };
}

export function matchesIndexedUserFilters(
  indexed: IndexedUserFilterRow,
  filters: UserFilters,
  normalizedSearch = "",
): boolean {
  return indexed.members.some(
    ({ member, terms }) =>
      matchesMemberFilters(member, filters) &&
      matchesNormalizedSearchTerms(terms, normalizedSearch),
  );
}

/** One member must satisfy every constraint, including search. Mixing one
 * sibling's role with another sibling's account/status would invent a match. */
export function matchesUserFilters(
  row: UserFilterRow,
  filters: UserFilters,
  search = "",
) {
  const needle = normalizeSearchText(search);
  const members = row.directoryMembers?.length ? row.directoryMembers : [row];
  return members.some(
    (member) =>
      matchesMemberFilters(member, filters) &&
      (!needle ||
        matchesPersonSearch(
          { ...member, legacyName: member.legacyName ?? member.name },
          search,
          [
            member.name,
            member.username,
            member.email,
            member.tutor?.username,
            ...(member.searchTerms ?? []),
            ...(!row.directoryMembers?.length
              ? (row.personSearchTerms ?? [])
              : []),
          ],
        )),
  );
}

function matchesMemberFilters(row: UserFilterMember, filters: UserFilters) {
  // Match every applicable badge, including independent Translator/Crew participation.
  const badges =
    "tuteeMember" in row
      ? membershipBadges(accountMembership(row))
      : [row.role ?? "__none__"];
  // An explicit lifecycle search includes historical tutor records even when their
  // archived membership no longer grants the Tutor badge or workspace access.
  const explicitPast =
    isTutorStatusApplicable(filters.role) &&
    filters.status.include.includes(row.tutorStatus ?? "__none__") &&
    isPastTutor(row.tutorStatus);
  if (explicitPast && !badges.includes("TUTOR")) badges.push("TUTOR");
  if (!badges.length) badges.push("__none__");
  // An archived tutor identity cannot hide independently current account capabilities.
  const otherCurrent =
    ["HEAD", "ADMIN", "COORDINATOR", "VIEWER"].includes(row.role ?? "") ||
    row.crewStatus === "ACTIVE" ||
    row.canTranslate === true ||
    row.currentTutee === true ||
    // Current tutor lifecycle states stay discoverable beside retained archives;
    // assignment eligibility is separate from directory visibility.
    (["ACTIVE", "PENDING", "OPTED_OUT"].includes(row.tutorStatus ?? "") &&
      !row.tutorAccessRevoked);
  const explicitlyRequestedSetup = filters.account.include.some((value) =>
    ["setup", "invited", "none"].includes(value),
  );
  const unverified = !!row.userId && row.emailVerifiedAt === null;
  return (
    (!unverified || filters.showUnverified || explicitlyRequestedSetup) &&
    // Retained ownership follows the same historical visibility rule as a past direct link.
    ((!isPastTutor(row.tutorStatus) &&
      !row.hasTuteeHistory &&
      !row.hasTutorHistory) ||
      otherCurrent ||
      filters.showPastTutors ||
      explicitPast) &&
    !badges.some((badge) => filters.role.exclude.includes(badge)) &&
    (!filters.role.include.length ||
      badges.some((badge) => filters.role.include.includes(badge))) &&
    // Also guard matching itself for callers with old, unnormalized preferences.
    (!isTutorStatusApplicable(filters.role) ||
      matchesSelection(row.tutorStatus, filters.status)) &&
    matchesSelection(row.account, filters.account)
  );
}
export function parseUserFilters(raw: string | null): UserFilters {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    if (!value || typeof value !== "object") return emptyUserFilters();
    const result = emptyUserFilters();
    result.showUnverified =
      (value as Record<string, unknown>).showUnverified === true;
    result.showPastTutors =
      (value as Record<string, unknown>).showPastTutors === true;
    for (const key of ["role", "status", "account"] as const) {
      const group: unknown = (value as Record<string, unknown>)[key];
      if (!group || typeof group !== "object") continue;
      for (const mode of ["include", "exclude"] as const) {
        const list: unknown = (group as Record<string, unknown>)[mode];
        if (Array.isArray(list))
          result[key][mode] = list.filter(
            (item): item is string => typeof item === "string",
          );
      }
    }
    return normalizeUserFilters(result);
  } catch {
    return emptyUserFilters();
  }
}

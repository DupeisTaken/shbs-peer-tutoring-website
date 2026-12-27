/** Pure CLI-safe school service-hours accounting primitives.
 * Shared by application reporting (`src/server/school-hours.ts`) and operator
 * recovery CLI (`src/server/recovery/operator-provenance.ts`).
 * Never imports Next, environment loading, database singletons, email, or tRPC. */
import { z } from "zod";
import { Prisma } from "../../../generated/prisma";
import {
  schoolHoursCarrySchema,
  schoolHoursComponentsSchema,
  type SchoolHoursComponents,
} from "../school-hours-input";
import { sumSchoolHoursCarry } from "../school-hours-posting";

export const SCHOOL_HOURS_KEYS = [
  "earned",
  "extras",
  "deductions",
  "crew",
] as const;

export type SchoolHoursComponentKey = (typeof SCHOOL_HOURS_KEYS)[number];

export const zeroSchoolHoursComponents = (): SchoolHoursComponents => ({
  earned: 0,
  extras: 0,
  deductions: 0,
  crew: 0,
});

// Match PostingDecimal's 700-digit precision (without mutating Prisma.Decimal
// globally) so stored decimal sums/differences remain exact and order-invariant
// across the full finite JS-number range, including 100 + 1/60 - 100.
const AccountingDecimal = Prisma.Decimal.clone({ precision: 700 });

// Stored decimal values are authoritative. Decimal arithmetic prevents source
// order/reconciliation from inventing binary floating-point correction hours.
export const sumSchoolHoursDecimal = (...values: number[]) =>
  values
    .reduce((total, value) => total.plus(value), new AccountingDecimal(0))
    .toNumber();

export const minusSchoolHoursDecimal = (left: number, right: number) =>
  new AccountingDecimal(left).minus(right).toNumber();

export type SchoolHoursBlocker = {
  code: string;
  beneficiaryId?: string;
  message: string;
};

export const schoolHoursSourceSchema = z.object({
  key: z.string(),
  beneficiaryId: z.string(),
  component: z.enum(SCHOOL_HOURS_KEYS),
  value: z.number().finite().nonnegative(),
  ownerKind: z.enum(["user", "tutor"]),
  ownerId: z.string(),
});

export const schoolHoursPersonSchema = z.object({
  beneficiaryId: z.string(),
  schoolAccountKey: z.string(),
  components: schoolHoursComponentsSchema,
  carryHours: schoolHoursCarrySchema.default("0"),
  provenanceUserIds: z.array(z.string()),
  provenanceTutorIds: z.array(z.string()),
});

export const schoolHoursAccountKeyReconciliationSchema = z.object({
  beneficiaryId: z.string().min(1).max(200),
  canonicalKey: z.string().trim().min(1).max(200),
  reconciledKeys: z.array(z.string().trim().min(1).max(200)).min(2),
  headReportId: z.string().nullable(),
  reconciledById: z.string().min(1).max(128).optional(),
  reconciledAt: z.string().optional(),
  reason: z.string().trim().min(1).max(1000).optional(),
});

export const schoolHoursPeopleOnlyBaselineSchema = z.object({
  people: z.array(schoolHoursPersonSchema),
  consumedOpeningIds: z.array(z.string()).optional(),
  accountKeyReconciliations: z
    .array(schoolHoursAccountKeyReconciliationSchema)
    .optional(),
});

export type SchoolHoursPeopleOnlyBaseline = z.infer<
  typeof schoolHoursPeopleOnlyBaselineSchema
>;

export const emptySchoolHoursPeopleOnlyBaseline =
  (): SchoolHoursPeopleOnlyBaseline => ({ people: [] });

export const parseSchoolHoursPeopleOnlyBaseline = (
  value: unknown,
): SchoolHoursPeopleOnlyBaseline =>
  value == null
    ? emptySchoolHoursPeopleOnlyBaseline()
    : schoolHoursPeopleOnlyBaselineSchema.parse(value);

export const schoolHoursBaselineSchema =
  schoolHoursPeopleOnlyBaselineSchema.extend({
    sources: z.array(schoolHoursSourceSchema),
  });

export type SchoolHoursBaseline = z.infer<typeof schoolHoursBaselineSchema>;
export type SchoolHoursBaselineSource = z.infer<typeof schoolHoursSourceSchema>;
export type SchoolHoursBaselinePerson = z.infer<typeof schoolHoursPersonSchema>;
export type SchoolHoursAccountKeyReconciliation = z.infer<
  typeof schoolHoursAccountKeyReconciliationSchema
>;

export const emptySchoolHoursBaseline = (): SchoolHoursBaseline => ({
  people: [],
  sources: [],
});

export const parseSchoolHoursBaseline = (value: unknown): SchoolHoursBaseline =>
  value == null
    ? emptySchoolHoursBaseline()
    : schoolHoursBaselineSchema.parse(value);

export const normalizeSchoolHoursAccountKey = (key: string) => key.trim();

export type SchoolHoursOwnershipUser = {
  id: string;
  tutorId: string | null;
  mergedIntoId: string | null;
};

export type SchoolHoursOwnershipTutor = {
  id: string;
  retainedOwner: { userId: string } | null;
};

export type SchoolHoursOwnershipIndex = {
  rootUser: (id: string) => string | null;
  tutorKey: (id: string) => string | null;
  resolveBeneficiary: (id: string) => string | null;
  hasOwner: (ownerKind: "user" | "tutor", ownerId: string) => boolean;
};

/** Pre-index explicit user/tutor ownership edges once per snapshot in O(N) time
 * so repeated tutor/beneficiary resolution never scans all users. */
export function buildSchoolHoursOwnershipIndex(
  users: readonly SchoolHoursOwnershipUser[],
  tutors: readonly SchoolHoursOwnershipTutor[],
): SchoolHoursOwnershipIndex {
  const userMap = new Map(users.map((user) => [user.id, user]));
  const tutorMap = new Map(tutors.map((tutor) => [tutor.id, tutor]));
  const directTutorOwners = new Map<string, string[]>();
  for (const user of users) {
    if (!user.tutorId) continue;
    let owners = directTutorOwners.get(user.tutorId);
    if (!owners) {
      owners = [];
      directTutorOwners.set(user.tutorId, owners);
    }
    owners.push(user.id);
  }

  const rootUserCache = new Map<string, string | null>();
  const rootUser = (id: string): string | null => {
    const cached = rootUserCache.get(id);
    if (cached !== undefined) return cached;
    const seen = new Set<string>();
    const path: string[] = [];
    let user = userMap.get(id);
    while (user?.mergedIntoId) {
      if (seen.has(user.id)) {
        for (const nodeId of path) rootUserCache.set(nodeId, null);
        rootUserCache.set(id, null);
        return null;
      }
      const nextCached = rootUserCache.get(user.id);
      if (nextCached !== undefined) {
        for (const nodeId of path) rootUserCache.set(nodeId, nextCached);
        rootUserCache.set(id, nextCached);
        return nextCached;
      }
      seen.add(user.id);
      path.push(user.id);
      user = userMap.get(user.mergedIntoId);
    }
    const result = user?.id ?? null;
    for (const nodeId of path) rootUserCache.set(nodeId, result);
    rootUserCache.set(id, result);
    return result;
  };

  const tutorKeyCache = new Map<string, string | null>();
  const tutorKey = (id: string): string | null => {
    const cached = tutorKeyCache.get(id);
    if (cached !== undefined) return cached;
    const tutor = tutorMap.get(id);
    if (!tutor) {
      tutorKeyCache.set(id, null);
      return null;
    }
    const direct = directTutorOwners.get(id);
    let root: string | null | undefined;
    let conflict = false;
    const consider = (userId: string) => {
      const r = rootUser(userId);
      if (r === null) {
        conflict = true;
      } else if (root === undefined) {
        root = r;
      } else if (root !== r) {
        conflict = true;
      }
    };
    if (direct) {
      for (const userId of direct) {
        consider(userId);
        if (conflict) break;
      }
    }
    if (!conflict && tutor.retainedOwner) {
      consider(tutor.retainedOwner.userId);
    }
    const result = conflict ? null : root ? `user:${root}` : `tutor:${id}`;
    tutorKeyCache.set(id, result);
    return result;
  };

  const resolveBeneficiary = (id: string): string | null => {
    if (id.startsWith("user:")) {
      const root = rootUser(id.slice(5));
      return root ? `user:${root}` : null;
    }
    if (id.startsWith("tutor:")) {
      return tutorKey(id.slice(6));
    }
    return null;
  };

  const hasOwner = (ownerKind: "user" | "tutor", ownerId: string): boolean =>
    ownerKind === "user" ? userMap.has(ownerId) : tutorMap.has(ownerId);

  return { rootUser, tutorKey, resolveBeneficiary, hasOwner };
}

/** Resolve a stored baseline person to its current canonical beneficiary ID.
 * Falls back to unique live user provenance if a tutor profile was removed. */
export function resolveSchoolHoursPersonBeneficiary(
  person: Pick<
    SchoolHoursBaselinePerson,
    "beneficiaryId" | "provenanceUserIds"
  >,
  resolveBeneficiary: (id: string) => string | null,
): string | null {
  const direct = resolveBeneficiary(person.beneficiaryId);
  if (direct) return direct;
  // Tutor profile removal is safe only when its retained account still proves
  // who owns the frozen balance; account loss is never a silent reversal.
  const roots = [
    ...new Set(
      person.provenanceUserIds
        .map((id) => resolveBeneficiary(`user:${id}`))
        .filter((id): id is string => !!id),
    ),
  ];
  return roots.length === 1 ? roots[0]! : null;
}

/** Replace superseded opening.people entries whose resolved canonical
 * beneficiary matches any reviewed participant, keeping unreviewed entries
 * intact and returning both the sorted merged list and superseded raw IDs. */
export function mergeSchoolHoursOpeningPeople(params: {
  existingPeople: readonly SchoolHoursBaselinePerson[];
  reviewedPeople: readonly SchoolHoursBaselinePerson[];
  resolveBeneficiary: (id: string) => string | null;
}): {
  people: SchoolHoursBaselinePerson[];
  supersededOpeningIds: Set<string>;
} {
  const reviewedIds = new Set(
    params.reviewedPeople.map((person) => person.beneficiaryId),
  );
  const supersededOpeningIds = new Set<string>();
  const retained: SchoolHoursBaselinePerson[] = [];
  for (const old of params.existingPeople) {
    const canonical =
      resolveSchoolHoursPersonBeneficiary(old, params.resolveBeneficiary) ??
      old.beneficiaryId;
    if (reviewedIds.has(canonical)) {
      supersededOpeningIds.add(old.beneficiaryId);
      continue;
    }
    retained.push(old);
  }
  const people = [...retained, ...params.reviewedPeople].sort((a, b) =>
    a.beneficiaryId.localeCompare(b.beneficiaryId),
  );
  return { people, supersededOpeningIds };
}

/** Determine which raw opening.people / opening.sources beneficiaryIds have
 * already been consumed by a committed head baseline.
 *
 * Modern reports store an explicit `consumedOpeningIds` list so newly reviewed
 * opening entries that later merge into a previously committed participant are
 * never silently dropped. Legacy committed snapshots predating
 * `consumedOpeningIds` fall back to committed beneficiary IDs, committed
 * provenance IDs, and matching-account-key canonical resolution so pre-commit
 * linked tutors / merged accounts are still recognized as consumed without
 * swallowing post-commit independent participants that later merge. */
export function resolveSchoolHoursConsumedOpeningIds(params: {
  committed: Pick<SchoolHoursBaseline, "people" | "consumedOpeningIds">;
  openingPeople: readonly SchoolHoursBaselinePerson[];
  resolveBeneficiary: (id: string) => string | null;
}): Set<string> {
  if (params.committed.consumedOpeningIds !== undefined) {
    return new Set(params.committed.consumedOpeningIds);
  }
  const consumed = new Set<string>();
  if (params.committed.people.length === 0) return consumed;

  const committedProvenanceUsers = new Set<string>();
  const committedProvenanceTutors = new Set<string>();
  const committedKeysByCanonicalId = new Map<string, Set<string>>();

  for (const person of params.committed.people) {
    consumed.add(person.beneficiaryId);
    for (const userId of person.provenanceUserIds) {
      committedProvenanceUsers.add(userId);
      consumed.add(`user:${userId}`);
    }
    for (const tutorId of person.provenanceTutorIds) {
      committedProvenanceTutors.add(tutorId);
      consumed.add(`tutor:${tutorId}`);
    }
    const canonical =
      resolveSchoolHoursPersonBeneficiary(person, params.resolveBeneficiary) ??
      person.beneficiaryId;
    let keysForCanonical = committedKeysByCanonicalId.get(canonical);
    if (!keysForCanonical) {
      keysForCanonical = new Set<string>();
      committedKeysByCanonicalId.set(canonical, keysForCanonical);
    }
    keysForCanonical.add(normalizeSchoolHoursAccountKey(person.schoolAccountKey));
  }

  for (const openingPerson of params.openingPeople) {
    if (consumed.has(openingPerson.beneficiaryId)) continue;
    const matchesProvenance =
      openingPerson.provenanceUserIds.some((userId) =>
        committedProvenanceUsers.has(userId),
      ) ||
      openingPerson.provenanceTutorIds.some((tutorId) =>
        committedProvenanceTutors.has(tutorId),
      );
    if (matchesProvenance) {
      consumed.add(openingPerson.beneficiaryId);
      continue;
    }
    const canonical = resolveSchoolHoursPersonBeneficiary(
      openingPerson,
      params.resolveBeneficiary,
    );
    if (
      canonical &&
      committedKeysByCanonicalId
        .get(canonical)
        ?.has(normalizeSchoolHoursAccountKey(openingPerson.schoolAccountKey))
    ) {
      consumed.add(openingPerson.beneficiaryId);
    }
  }

  return consumed;
}

/** Validate committed sources and unconsumed opening sources against current
 * live sources in O(N + M) time using an indexed Map lookup. Deduplicates by
 * source key (committed takes precedence) so no source is double-checked. */
export function validateSchoolHoursBaselineSources(params: {
  committedSources: readonly SchoolHoursBaselineSource[];
  openingSources: readonly SchoolHoursBaselineSource[];
  consumedOpeningIds: ReadonlySet<string>;
  currentSources: readonly SchoolHoursBaselineSource[];
  resolveBeneficiary: (id: string) => string | null;
  hasOwner: (ownerKind: "user" | "tutor", ownerId: string) => boolean;
}): SchoolHoursBlocker[] {
  const currentSourcesByKey = new Map(
    params.currentSources.map((row) => [row.key, row]),
  );
  const seenKeys = new Set<string>();
  const sourcesToCheck: SchoolHoursBaselineSource[] = [];
  for (const source of params.committedSources) {
    if (seenKeys.has(source.key)) continue;
    seenKeys.add(source.key);
    sourcesToCheck.push(source);
  }
  for (const source of params.openingSources) {
    if (
      params.consumedOpeningIds.has(source.beneficiaryId) ||
      seenKeys.has(source.key)
    )
      continue;
    seenKeys.add(source.key);
    sourcesToCheck.push(source);
  }
  const blockers: SchoolHoursBlocker[] = [];
  for (const source of sourcesToCheck) {
    const next = currentSourcesByKey.get(source.key);
    const oldOwner = params.resolveBeneficiary(source.beneficiaryId);
    if (next && oldOwner !== next.beneficiaryId)
      blockers.push({
        code: "SOURCE_OWNER_CHANGED",
        beneficiaryId: next.beneficiaryId,
        message:
          "A previously reported source moved to another owner. Reconcile ownership first.",
      });
    if (!next && !params.hasOwner(source.ownerKind, source.ownerId))
      blockers.push({
        code: "OWNER_MISSING",
        beneficiaryId: source.beneficiaryId,
        message:
          "A source owner disappeared together with reported evidence. Restore or reconcile the account first.",
      });
  }
  return blockers;
}

/** Combine previous-month totals across all head-snapshot rows that now resolve
 * to one merged beneficiary on a same-month revision. Returns null only when no
 * matched row carried a non-null previousMonthAmount. */
export function sumSchoolHoursPreviousMonthAmount(
  rows: readonly { previousMonthAmount: number | null }[] | undefined,
): number | null {
  if (!rows?.length) return null;
  const values: number[] = [];
  for (const row of rows) {
    if (row.previousMonthAmount !== null) values.push(row.previousMonthAmount);
  }
  return values.length ? sumSchoolHoursDecimal(...values) : null;
}

/** Fold committed and unconsumed opening baseline people onto their current
 * canonical beneficiaries using exact Decimal arithmetic and apply audited
 * head-pinned account-key reconciliations. Fails closed whenever a merged
 * beneficiary holds distinct keys not exactly covered by an active reconciliation. */
export function foldSchoolHoursPreviousPeople(params: {
  committedPeople: readonly SchoolHoursBaselinePerson[];
  openingPeople: readonly SchoolHoursBaselinePerson[];
  consumedOpeningIds: ReadonlySet<string>;
  accountKeyReconciliations?: readonly SchoolHoursAccountKeyReconciliation[];
  headReportId: string | null;
  resolveBeneficiary: (id: string) => string | null;
}): {
  previous: Map<string, SchoolHoursBaselinePerson>;
  observedKeysByBeneficiary: Map<string, string[]>;
  conflictingKeysByBeneficiary: Map<string, string[]>;
  blockers: SchoolHoursBlocker[];
} {
  const previous = new Map<string, SchoolHoursBaselinePerson>();
  const componentTotals = new Map<
    string,
    Record<SchoolHoursComponentKey, InstanceType<typeof AccountingDecimal>>
  >();
  const observedKeySets = new Map<string, Set<string>>();
  const blockers: SchoolHoursBlocker[] = [];
  const activeEntries = [
    ...params.committedPeople,
    ...params.openingPeople.filter(
      (person) => !params.consumedOpeningIds.has(person.beneficiaryId),
    ),
  ];

  for (const person of activeEntries) {
    const id = resolveSchoolHoursPersonBeneficiary(
      person,
      params.resolveBeneficiary,
    );
    if (!id) {
      blockers.push({
        code: "OWNER_MISSING",
        beneficiaryId: person.beneficiaryId,
        message:
          "A previously reported participant lost its ownership evidence. Restore or reconcile the account first.",
      });
      continue;
    }
    const normalizedKey = normalizeSchoolHoursAccountKey(
      person.schoolAccountKey,
    );
    let keySet = observedKeySets.get(id);
    if (!keySet) {
      keySet = new Set<string>();
      observedKeySets.set(id, keySet);
    }
    keySet.add(normalizedKey);
    const old = previous.get(id);
    if (old) {
      const totals = componentTotals.get(id)!;
      for (const key of SCHOOL_HOURS_KEYS)
        totals[key] = totals[key].plus(person.components[key]);
      old.carryHours = sumSchoolHoursCarry([old.carryHours, person.carryHours]);
      for (const uid of person.provenanceUserIds)
        if (!old.provenanceUserIds.includes(uid))
          old.provenanceUserIds.push(uid);
      for (const tid of person.provenanceTutorIds)
        if (!old.provenanceTutorIds.includes(tid))
          old.provenanceTutorIds.push(tid);
    } else {
      componentTotals.set(id, {
        earned: new AccountingDecimal(person.components.earned),
        extras: new AccountingDecimal(person.components.extras),
        deductions: new AccountingDecimal(person.components.deductions),
        crew: new AccountingDecimal(person.components.crew),
      });
      previous.set(id, {
        ...person,
        beneficiaryId: id,
        schoolAccountKey: normalizedKey,
        components: { ...person.components },
        provenanceUserIds: [...new Set(person.provenanceUserIds)],
        provenanceTutorIds: [...new Set(person.provenanceTutorIds)],
      });
    }
  }

  for (const [id, person] of previous.entries()) {
    const totals = componentTotals.get(id)!;
    for (const key of SCHOOL_HOURS_KEYS)
      person.components[key] = totals[key].toNumber();
  }

  const reconciliationsByBeneficiary = new Map<
    string,
    SchoolHoursAccountKeyReconciliation
  >();
  for (const entry of params.accountKeyReconciliations ?? []) {
    if (entry.headReportId === params.headReportId) {
      reconciliationsByBeneficiary.set(entry.beneficiaryId, entry);
    }
  }

  const observedKeysByBeneficiary = new Map<string, string[]>();
  const conflictingKeysByBeneficiary = new Map<string, string[]>();
  for (const [id, keySet] of [...observedKeySets.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const observedKeys = [...keySet].sort();
    observedKeysByBeneficiary.set(id, observedKeys);
    if (observedKeys.length <= 1) continue;
    const reconciliation = reconciliationsByBeneficiary.get(id);
    const reconciledKeys = reconciliation
      ? [
          ...new Set(
            reconciliation.reconciledKeys.map(normalizeSchoolHoursAccountKey),
          ),
        ].sort()
      : null;
    const matchesExactKeys =
      !!reconciliation &&
      !!reconciledKeys &&
      reconciledKeys.length === observedKeys.length &&
      observedKeys.every((key, index) => key === reconciledKeys[index]);
    if (matchesExactKeys) {
      previous.get(id)!.schoolAccountKey = normalizeSchoolHoursAccountKey(
        reconciliation.canonicalKey,
      );
    } else {
      previous.get(id)!.schoolAccountKey = observedKeys[0]!;
      conflictingKeysByBeneficiary.set(id, observedKeys);
      blockers.push({
        code: "ACCOUNT_MAPPING_CONFLICT",
        beneficiaryId: id,
        message: "Combined account balances have different school identifiers.",
      });
    }
  }

  return {
    previous,
    observedKeysByBeneficiary,
    conflictingKeysByBeneficiary,
    blockers,
  };
}

/** Detect independent folded beneficiaries that share a normalized
 * schoolAccountKey (including any unresolved conflicting keys on a beneficiary). */
export function detectDuplicateSchoolAccountKeys(
  previous: ReadonlyMap<string, SchoolHoursBaselinePerson>,
  conflictingKeysByBeneficiary?: ReadonlyMap<string, readonly string[]>,
): SchoolHoursBlocker[] {
  const blockers: SchoolHoursBlocker[] = [];
  const accounts = new Map<string, string>();
  const duplicateBeneficiaries = new Set<string>();
  const sortedPrevious = [...previous.values()].sort((a, b) =>
    a.beneficiaryId.localeCompare(b.beneficiaryId),
  );
  for (const person of sortedPrevious) {
    const keysToCheck = [
      ...new Set([
        normalizeSchoolHoursAccountKey(person.schoolAccountKey),
        ...(conflictingKeysByBeneficiary?.get(person.beneficiaryId) ?? []).map(
          normalizeSchoolHoursAccountKey,
        ),
      ]),
    ].sort();
    for (const key of keysToCheck) {
      const other = accounts.get(key);
      if (
        other &&
        other !== person.beneficiaryId &&
        !duplicateBeneficiaries.has(person.beneficiaryId)
      ) {
        duplicateBeneficiaries.add(person.beneficiaryId);
        blockers.push({
          code: "DUPLICATE_ACCOUNT_MAPPING",
          beneficiaryId: person.beneficiaryId,
          message: "Two independent participants share one school identifier.",
        });
      }
      if (!other) accounts.set(key, person.beneficiaryId);
    }
  }
  return blockers;
}

/** Detect whether collapsing a set of currently independent beneficiaries onto
 * one canonical identity would combine distinct normalized schoolAccountKeys
 * from committed head or unconsumed opening balances. */
export function detectSchoolHoursIdentityCollapseConflict(params: {
  committedPeople: readonly SchoolHoursBaselinePerson[];
  openingPeople: readonly SchoolHoursBaselinePerson[];
  consumedOpeningIds: ReadonlySet<string>;
  accountKeyReconciliations?: readonly SchoolHoursAccountKeyReconciliation[];
  headReportId: string | null;
  resolveBeneficiary: (id: string) => string | null;
  candidateBeneficiaryIds: readonly (string | null)[];
}): {
  combinedKeys: string[];
  beneficiaryKeys: Record<string, string[]>;
  hasCommittedEntry: boolean;
} | null {
  const resolvedTargets = [
    ...new Set(
      params.candidateBeneficiaryIds.filter((id): id is string => !!id),
    ),
  ].sort();
  if (resolvedTargets.length <= 1) return null;

  const folded = foldSchoolHoursPreviousPeople({
    committedPeople: params.committedPeople,
    openingPeople: params.openingPeople,
    consumedOpeningIds: params.consumedOpeningIds,
    accountKeyReconciliations: params.accountKeyReconciliations,
    headReportId: params.headReportId,
    resolveBeneficiary: params.resolveBeneficiary,
  });

  const beneficiaryKeys: Record<string, string[]> = {};
  const populatedTargets: string[] = [];
  for (const targetId of resolvedTargets) {
    const existing = folded.previous.get(targetId);
    if (!existing) continue;
    const observed = folded.observedKeysByBeneficiary.get(targetId) ?? [];
    beneficiaryKeys[targetId] = [
      ...new Set([...observed, existing.schoolAccountKey]),
    ].sort();
    populatedTargets.push(targetId);
  }
  if (populatedTargets.length <= 1) return null;

  const combinedKeys = [
    ...new Set(Object.values(beneficiaryKeys).flat()),
  ].sort();
  if (combinedKeys.length <= 1) return null;

  const populatedSet = new Set(populatedTargets);
  const hasCommittedEntry = params.committedPeople.some((person) => {
    const id = resolveSchoolHoursPersonBeneficiary(
      person,
      params.resolveBeneficiary,
    );
    return !!id && populatedSet.has(id);
  });
  return { combinedKeys, beneficiaryKeys, hasCommittedEntry };
}

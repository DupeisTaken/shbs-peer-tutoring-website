import { createHash, randomUUID } from "node:crypto";
import { APP_TITLE } from "~/lib/branding";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { Prisma, type SchoolHoursSchedule } from "../../generated/prisma";
import { schoolHoursExportName } from "~/lib/school-hours-name";
import { programDateTimeInput } from "~/lib/program-time";
import { getProgramTimeZone } from "./program/time-zone";
import { getFeatures } from "./program/features";
import { isEmailDeliveryAvailable } from "./email/sender";
import { emailOrigin } from "./email/urls";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import { lockUsernameNamespace } from "./auth/username-namespace";
import { isSerializationFailure } from "./auth/username-snapshot";
import { databaseScope } from "./db-scope";
import {
  schoolHoursBaselineInput,
  schoolHoursCarrySchema,
  schoolHoursComponentsSchema,
  schoolHoursGenerateInput,
  schoolHoursReconcileAccountMappingInput,
  schoolHoursSettingsInput,
  schoolHoursSnapshotSchema,
  type SchoolHoursBaselineInput,
  type SchoolHoursComponents,
  type SchoolHoursGenerateInput,
  type SchoolHoursReconcileAccountMappingInput,
  type SchoolHoursSettingsInput,
  type SchoolHoursSnapshot,
} from "./school-hours-input";
import {
  nextSchoolHoursOccurrence,
  schoolHoursDueAt,
  shiftMonth,
} from "./school-hours-time";
import {
  issueSchoolHoursToken,
  schoolHoursTokenHash,
  schoolHoursTokenMatches,
} from "./school-hours-link";
import { schoolHoursEmailCopy } from "./school-hours-email";
import {
  quantizeSchoolHours,
  sumSchoolHoursCarry,
} from "./school-hours-posting";
import {
  publicSchoolHoursReport,
  schoolHoursCsv as publicSchoolHoursCsv,
} from "./school-hours-public";

export { schoolHoursSettingsInput, schoolHoursSnapshotSchema };
export const schoolHoursLock = "school-hours-chain";
export const schoolHoursCategory = "school_hours";
const keys = ["earned", "extras", "deductions", "crew"] as const;
const zero = (): SchoolHoursComponents => ({
  earned: 0,
  extras: 0,
  deductions: 0,
  crew: 0,
});
// Stored decimal values are authoritative. Decimal arithmetic prevents source
// order/reconciliation from inventing binary floating-point correction hours.
const sum = (...values: number[]) =>
  values
    .reduce((total, value) => total.plus(value), new Prisma.Decimal(0))
    .toNumber();
const minus = (left: number, right: number) =>
  new Prisma.Decimal(left).minus(right).toNumber();
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = () =>
  new TRPCError({
    code: "CONFLICT",
    message: "The school report changed. Reload and review it again.",
  });
const invalid = (message: string) =>
  new TRPCError({ code: "BAD_REQUEST", message });
export type SchoolHoursBlocker = {
  code: string;
  beneficiaryId?: string;
  message: string;
};
type Blocker = SchoolHoursBlocker;
const sourceSchema = z.object({
  key: z.string(),
  beneficiaryId: z.string(),
  component: z.enum(keys),
  value: z.number().finite().nonnegative(),
  ownerKind: z.enum(["user", "tutor"]),
  ownerId: z.string(),
});
const personSchema = z.object({
  beneficiaryId: z.string(),
  schoolAccountKey: z.string(),
  components: schoolHoursComponentsSchema,
  carryHours: schoolHoursCarrySchema.default("0"),
  provenanceUserIds: z.array(z.string()),
  provenanceTutorIds: z.array(z.string()),
});
const accountKeyReconciliationSchema = z.object({
  beneficiaryId: z.string().min(1).max(200),
  canonicalKey: z.string().trim().min(1).max(200),
  reconciledKeys: z.array(z.string().trim().min(1).max(200)).min(2),
  headReportId: z.string().nullable(),
  reconciledById: z.string().min(1).max(128).optional(),
  reconciledAt: z.string().optional(),
  reason: z.string().trim().min(1).max(1000).optional(),
});
const peopleOnlyBaselineSchema = z.object({
  people: z.array(personSchema),
  consumedOpeningIds: z.array(z.string()).optional(),
  accountKeyReconciliations: z
    .array(accountKeyReconciliationSchema)
    .optional(),
});
type PeopleOnlyBaseline = z.infer<typeof peopleOnlyBaselineSchema>;
const emptyPeopleOnlyBaseline = (): PeopleOnlyBaseline => ({ people: [] });
const parsePeopleOnlyBaseline = (value: unknown): PeopleOnlyBaseline =>
  value == null
    ? emptyPeopleOnlyBaseline()
    : peopleOnlyBaselineSchema.parse(value);

const baselineSchema = peopleOnlyBaselineSchema.extend({
  sources: z.array(sourceSchema),
});
type Baseline = z.infer<typeof baselineSchema>;
export type SchoolHoursBaselineSource = z.infer<typeof sourceSchema>;
export type SchoolHoursBaselinePerson = z.infer<typeof personSchema>;
export type SchoolHoursAccountKeyReconciliation = z.infer<
  typeof accountKeyReconciliationSchema
>;
type Person = SchoolHoursBaselinePerson;
const emptyBaseline = (): Baseline => ({ people: [], sources: [] });
export const normalizeSchoolHoursAccountKey = (key: string) => key.trim();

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
  committed: Pick<Baseline, "people" | "consumedOpeningIds">;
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
  return values.length ? sum(...values) : null;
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
      for (const key of keys)
        old.components[key] = sum(old.components[key], person.components[key]);
      old.carryHours = sumSchoolHoursCarry([old.carryHours, person.carryHours]);
      for (const uid of person.provenanceUserIds)
        if (!old.provenanceUserIds.includes(uid))
          old.provenanceUserIds.push(uid);
      for (const tid of person.provenanceTutorIds)
        if (!old.provenanceTutorIds.includes(tid))
          old.provenanceTutorIds.push(tid);
    } else {
      previous.set(id, {
        ...person,
        beneficiaryId: id,
        schoolAccountKey: normalizedKey,
        components: { ...person.components },
        provenanceUserIds: [...person.provenanceUserIds],
        provenanceTutorIds: [...person.provenanceTutorIds],
      });
    }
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
    const conflicting = folded.conflictingKeysByBeneficiary.get(targetId);
    beneficiaryKeys[targetId] = conflicting?.length
      ? conflicting
      : [existing.schoolAccountKey];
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

function createSchoolHoursBeneficiaryResolver(
  users: readonly {
    id: string;
    tutorId: string | null;
    mergedIntoId: string | null;
  }[],
  tutors: readonly {
    id: string;
    retainedOwner: { userId: string } | null;
  }[],
) {
  const userMap = new Map(users.map((user) => [user.id, user]));
  const tutorMap = new Map(tutors.map((tutor) => [tutor.id, tutor]));
  const usersByTutorId = new Map<string, string[]>();
  for (const user of users) {
    if (!user.tutorId) continue;
    let list = usersByTutorId.get(user.tutorId);
    if (!list) {
      list = [];
      usersByTutorId.set(user.tutorId, list);
    }
    list.push(user.id);
  }
  const rootUser = (id: string): string | null => {
    const seen = new Set<string>();
    let user = userMap.get(id);
    while (user?.mergedIntoId) {
      if (seen.has(user.id)) return null;
      seen.add(user.id);
      user = userMap.get(user.mergedIntoId);
    }
    return user?.id ?? null;
  };
  const tutorKey = (id: string): string | null => {
    const tutor = tutorMap.get(id);
    if (!tutor) return null;
    const owners = [...(usersByTutorId.get(id) ?? [])];
    if (tutor.retainedOwner) owners.push(tutor.retainedOwner.userId);
    const roots = [...new Set(owners.map(rootUser))];
    if (roots.includes(null) || roots.length > 1) return null;
    return roots[0] ? `user:${roots[0]}` : `tutor:${id}`;
  };
  const resolve = (id: string) =>
    id.startsWith("user:")
      ? rootUser(id.slice(5))
        ? `user:${rootUser(id.slice(5))}`
        : null
      : id.startsWith("tutor:")
        ? tutorKey(id.slice(6))
        : null;
  return { rootUser, tutorKey, resolve };
}

/** Check live school-hours committed/opening baselines to determine whether
 * combining or linking the given user/tutor identities would create a distinct
 * schoolAccountKey conflict. */
export async function findSchoolHoursIdentityCollapseConflict(
  db: DomainDb,
  params: {
    userIds?: readonly string[];
    tutorIds?: readonly string[];
  },
) {
  const scheduleTable = (db as Partial<DomainDb>).schoolHoursSchedule;
  if (!scheduleTable?.findUnique) return null;

  const rawQuery = (db as Partial<DomainDb>).$queryRaw;
  let opening: PeopleOnlyBaseline;
  let headId: string | null = null;
  let committed: PeopleOnlyBaseline;

  if (typeof rawQuery === "function") {
    const [row] = await db.$queryRaw<
      {
        headReportId: string | null;
        openingBaseline: unknown;
        headId: string | null;
        sourceBaseline: unknown;
      }[]
    >`
      SELECT
        s."headReportId" AS "headReportId",
        CASE
          WHEN jsonb_typeof(s."openingBaseline") = 'object'
            THEN s."openingBaseline" - 'sources'
          ELSE s."openingBaseline"
        END AS "openingBaseline",
        r."id" AS "headId",
        CASE
          WHEN jsonb_typeof(r."sourceBaseline") = 'object'
            THEN r."sourceBaseline" - 'sources'
          ELSE r."sourceBaseline"
        END AS "sourceBaseline"
      FROM "SchoolHoursSchedule" s
      LEFT JOIN "SchoolHoursReport" r ON r."id" = s."headReportId"
      WHERE s."id" = 'program'
    `;
    if (!row) return null;
    opening = parsePeopleOnlyBaseline(row.openingBaseline);
    if (!row.headReportId && opening.people.length === 0) return null;
    headId = row.headId;
    committed =
      row.headId != null
        ? parsePeopleOnlyBaseline(row.sourceBaseline)
        : emptyPeopleOnlyBaseline();
  } else {
    const config = await scheduleTable.findUnique({
      where: { id: "program" },
      select: { openingBaseline: true, headReportId: true },
    });
    if (!config) return null;
    opening = parsePeopleOnlyBaseline(config.openingBaseline);
    if (!config.headReportId && opening.people.length === 0) return null;
    const head = config.headReportId
      ? await db.schoolHoursReport.findUnique({
          where: { id: config.headReportId },
          select: { id: true, sourceBaseline: true },
        })
      : null;
    headId = head?.id ?? null;
    committed = head
      ? parsePeopleOnlyBaseline(head.sourceBaseline)
      : emptyPeopleOnlyBaseline();
  }
  if (committed.people.length === 0 && opening.people.length === 0) return null;

  const [users, tutors] = await Promise.all([
    db.user.findMany({
      select: { id: true, tutorId: true, mergedIntoId: true },
    }),
    db.tutor.findMany({
      select: { id: true, retainedOwner: { select: { userId: true } } },
    }),
  ]);
  const { resolve } = createSchoolHoursBeneficiaryResolver(users, tutors);
  const consumedOpeningIds = resolveSchoolHoursConsumedOpeningIds({
    committed,
    openingPeople: opening.people,
    resolveBeneficiary: resolve,
  });
  const candidateBeneficiaryIds = [
    ...(params.userIds ?? []).map((id) => resolve(`user:${id}`)),
    ...(params.tutorIds ?? []).map((id) => resolve(`tutor:${id}`)),
  ];
  return detectSchoolHoursIdentityCollapseConflict({
    committedPeople: committed.people,
    openingPeople: opening.people,
    consumedOpeningIds,
    accountKeyReconciliations: opening.accountKeyReconciliations,
    headReportId: headId,
    resolveBeneficiary: resolve,
    candidateBeneficiaryIds,
  });
}

export async function findSchoolHoursCombineConflict(
  db: DomainDb,
  input: { survivorId: string; duplicateId: string },
) {
  return findSchoolHoursIdentityCollapseConflict(db, {
    userIds: [input.survivorId, input.duplicateId],
  });
}

export async function findSchoolHoursTutorLinkConflict(
  db: DomainDb,
  input: { userId: string; tutorId: string },
) {
  return findSchoolHoursIdentityCollapseConflict(db, {
    userIds: [input.userId],
    tutorIds: [input.tutorId],
  });
}
const parseBaseline = (value: unknown) =>
  value == null ? emptyBaseline() : baselineSchema.parse(value);
const nameSelect = {
  firstName: true,
  lastName: true,
  preferredName: true,
  alternativeNames: true,
  legacyName: true,
} as const;
type NameParts = SchoolHoursSnapshot["rows"][number]["nameParts"];
type CurrentPerson = {
  beneficiaryId: string;
  exportName: string;
  nameParts: NameParts;
  components: SchoolHoursComponents;
  provenanceUserIds: string[];
  provenanceTutorIds: string[];
  sourceCount: number;
};

async function snapshotTransaction<T>(
  db: DomainDb,
  work: (tx: TransactionDb) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await inTransaction(db, work, {
        isolationLevel: "RepeatableRead",
      });
    } catch (error) {
      const unique =
        !!error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2002";
      if (
        attempt >= 2 ||
        databaseScope.getStore() ||
        !(isSerializationFailure(error) || unique)
      )
        throw error;
    }
  }
}
async function fence(tx: TransactionDb) {
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
}
async function actor(tx: TransactionDb, actorId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorId} FOR SHARE`;
  const user = await tx.user.findUnique({
    where: { id: actorId },
    select: {
      role: true,
      name: true,
      username: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !user ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    !["ADMIN", "HEAD"].includes(user.role)
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Administrator access required.",
    });
  return user;
}
async function audit(
  tx: TransactionDb,
  userId: string | null,
  operation: string,
  entityId: string,
  details: Prisma.InputJsonObject,
  userName: string | null = null,
) {
  await tx.auditLog.create({
    data: {
      userId,
      userName,
      operation: `schoolHours.${operation}`,
      entity: "SchoolHoursReport",
      entityId,
      action: "Changed school service-hours reporting",
      details,
    },
  });
}

/** Explicit ownership and retirement edges are identity evidence. Names, shared
 * Person rows and email addresses never join beneficiaries. */
async function collect(db: DomainDb) {
  const [users, tutors, sessions, adjustments, patrols, imported] =
    await Promise.all([
      db.user.findMany({
        select: {
          id: true,
          ...nameSelect,
          name: true,
          tutorId: true,
          mergedIntoId: true,
        },
      }),
      db.tutor.findMany({
        select: {
          id: true,
          ...nameSelect,
          englishName: true,
          nameFieldsConfirmed: true,
          retainedOwner: { select: { userId: true } },
        },
      }),
      db.session.findMany({
        select: { id: true, tutorId: true, shCount: true },
        orderBy: { id: "asc" },
      }),
      db.serviceHourAdjustment.findMany({
        select: { id: true, tutorId: true, type: true, amount: true },
        orderBy: { id: "asc" },
      }),
      db.patrol.findMany({
        select: { id: true, crewUserId: true, hours: true },
        orderBy: { id: "asc" },
      }),
      db.importedRecordProvenance.findMany({
        where: {
          entity: { in: ["Session", "ServiceHourAdjustment", "Patrol"] },
        },
        select: { entity: true, recordId: true },
      }),
    ]);
  const importedKeys = new Set(
    imported.map((row) => `${row.entity}:${row.recordId}`),
  );
  const importedSourceKeys = new Set(
    imported.map(
      (row) =>
        `${row.entity === "Session" ? "session" : row.entity === "Patrol" ? "patrol" : "adjustment"}:${row.recordId}`,
    ),
  );
  const archivedSourceKeys = new Set<string>();
  const archived = (entity: string, id: string, sourceKey: string) => {
    if (!importedKeys.has(`${entity}:${id}`)) return false;
    archivedSourceKeys.add(sourceKey);
    return true;
  };
  const blockers: Blocker[] = [];
  const userMap = new Map(users.map((user) => [user.id, user]));
  const tutorMap = new Map(tutors.map((tutor) => [tutor.id, tutor]));
  const { tutorKey, resolve } = createSchoolHoursBeneficiaryResolver(
    users,
    tutors,
  );
  const people = new Map<string, CurrentPerson>();
  const componentTotals = new Map<
    string,
    Record<(typeof keys)[number], Prisma.Decimal>
  >();
  const sources: Baseline["sources"] = [];
  function add(
    kind: "user" | "tutor",
    ownerId: string,
    key: string,
    component: (typeof keys)[number],
    value: number,
  ) {
    const beneficiaryId =
      kind === "user" ? resolve(`user:${ownerId}`) : tutorKey(ownerId);
    if (!beneficiaryId) {
      blockers.push({
        code: "OWNERSHIP_CONFLICT",
        message: "A source has missing or conflicting explicit ownership.",
      });
      return;
    }
    if (!Number.isFinite(value) || value < 0) {
      blockers.push({
        code: "SOURCE_VALUE_INVALID",
        beneficiaryId,
        message: "A stored credit or deduction has an invalid amount.",
      });
      return;
    }
    let person = people.get(beneficiaryId);
    const canonicalProfile = beneficiaryId.startsWith("user:")
      ? userMap.get(beneficiaryId.slice(5))
      : null;
    const profile =
      kind === "tutor"
        ? (tutorMap.get(canonicalProfile?.tutorId ?? ownerId) ??
          tutorMap.get(ownerId)!)
        : userMap.get(beneficiaryId.slice(5))!;
    const confirmed =
      "nameFieldsConfirmed" in profile ? profile.nameFieldsConfirmed : true;
    if (!person) {
      person = {
        beneficiaryId,
        exportName: schoolHoursExportName(profile),
        nameParts: {
          firstName: profile.firstName,
          lastName: profile.lastName,
          preferredName: profile.preferredName,
          alternativeNames: profile.alternativeNames,
          legacyName: profile.legacyName,
          confirmed,
        },
        components: zero(),
        provenanceUserIds: [],
        provenanceTutorIds: [],
        sourceCount: 0,
      };
      people.set(beneficiaryId, person);
      componentTotals.set(beneficiaryId, {
        earned: new Prisma.Decimal(0),
        extras: new Prisma.Decimal(0),
        deductions: new Prisma.Decimal(0),
        crew: new Prisma.Decimal(0),
      });
    }
    if (kind === "tutor" && !person.provenanceTutorIds.includes(ownerId))
      person.provenanceTutorIds.push(ownerId);
    if (kind === "user" && !person.provenanceUserIds.includes(ownerId))
      person.provenanceUserIds.push(ownerId);
    if (
      beneficiaryId.startsWith("user:") &&
      !person.provenanceUserIds.includes(beneficiaryId.slice(5))
    )
      person.provenanceUserIds.push(beneficiaryId.slice(5));
    const totals = componentTotals.get(beneficiaryId)!;
    totals[component] = totals[component].plus(value);
    person.sourceCount++;
    sources.push({
      key,
      beneficiaryId,
      component,
      value,
      ownerKind: kind,
      ownerId,
    });
  }
  // Stored archive hours remain available in rosters/history. Importing evidence
  // alone never certifies new school credit, even for an already-reviewed owner.
  for (const row of sessions)
    if (!archived("Session", row.id, `session:${row.id}`))
      add("tutor", row.tutorId, `session:${row.id}`, "earned", row.shCount);
  // Reconciliation IDs (meeting absences/interview awards) are logical source
  // keys, so delete/recreate with the same ID never becomes a second deduction.
  for (const row of adjustments)
    if (!archived("ServiceHourAdjustment", row.id, `adjustment:${row.id}`))
      add(
        "tutor",
        row.tutorId,
        `adjustment:${row.id}`,
        row.type === "EXTRA" ? "extras" : "deductions",
        row.amount,
      );
  for (const row of patrols)
    if (!archived("Patrol", row.id, `patrol:${row.id}`))
      add("user", row.crewUserId, `patrol:${row.id}`, "crew", row.hours);
  for (const person of people.values())
    for (const key of keys)
      person.components[key] = componentTotals
        .get(person.beneficiaryId)!
        [key].toNumber();
  sources.sort((a, b) => a.key.localeCompare(b.key));
  return {
    people,
    sources,
    blockers,
    resolve,
    userMap,
    tutorMap,
    archivedSourceKeys,
    importedSourceKeys,
  };
}

async function accounting(db: DomainDb) {
  const config = await db.schoolHoursSchedule.findUnique({
    where: { id: "program" },
  });
  const head = config?.headReportId
    ? await db.schoolHoursReport.findUniqueOrThrow({
        where: { id: config.headReportId },
      })
    : null;
  const current = await collect(db);
  const opening = parseBaseline(config?.openingBaseline);
  const committed = head ? parseBaseline(head.sourceBaseline) : emptyBaseline();
  const priorRows = head
    ? schoolHoursSnapshotSchema.parse(head.snapshot).rows
    : [];
  const blockers = [...current.blockers];
  // Reimporting a deleted logical source must not turn its committed credit into
  // a negative correction. Such a boundary change needs explicit reconciliation.
  for (const source of [...committed.sources, ...opening.sources]) {
    if (
      current.importedSourceKeys.has(source.key) &&
      !blockers.some(
        (blocker) =>
          blocker.code === "IMPORTED_SOURCE_REQUIRES_RECONCILIATION" &&
          blocker.beneficiaryId === source.beneficiaryId,
      )
    )
      blockers.push({
        code: "IMPORTED_SOURCE_REQUIRES_RECONCILIATION",
        beneficiaryId: source.beneficiaryId,
        message:
          "Previously reviewed school-reporting evidence was restored as an archive. Reconcile its reporting boundary before issuing.",
      });
  }
  const resolvePerson = (person: Person) =>
    resolveSchoolHoursPersonBeneficiary(person, current.resolve);
  // Consumption follows the reviewed opening entry, not today's merged account.
  // A newly reviewed balance can later retire into a previously reported owner;
  // dropping it by canonical equality would report its historical hours twice.
  const consumedOpeningIds = resolveSchoolHoursConsumedOpeningIds({
    committed,
    openingPeople: opening.people,
    resolveBeneficiary: current.resolve,
  });
  const committedBeneficiaryIds = new Set<string>();
  for (const person of committed.people) {
    const id = resolvePerson(person);
    if (id) committedBeneficiaryIds.add(id);
  }
  for (const person of opening.people) {
    if (!consumedOpeningIds.has(person.beneficiaryId)) continue;
    const id = resolvePerson(person);
    if (id) committedBeneficiaryIds.add(id);
  }
  const folded = foldSchoolHoursPreviousPeople({
    committedPeople: committed.people,
    openingPeople: opening.people,
    consumedOpeningIds,
    accountKeyReconciliations: opening.accountKeyReconciliations,
    headReportId: head?.id ?? null,
    resolveBeneficiary: current.resolve,
  });
  const { previous, observedKeysByBeneficiary, conflictingKeysByBeneficiary } =
    folded;
  blockers.push(...folded.blockers);
  blockers.push(
    ...validateSchoolHoursBaselineSources({
      committedSources: committed.sources,
      openingSources: opening.sources,
      consumedOpeningIds,
      currentSources: current.sources,
      resolveBeneficiary: current.resolve,
      hasOwner: (ownerKind, ownerId) =>
        ownerKind === "user"
          ? current.userMap.has(ownerId)
          : current.tutorMap.has(ownerId),
    }),
  );
  const accounts = new Map<string, string>();
  const duplicateBeneficiaries = new Set<string>();
  const sortedPrevious = [...previous.values()].sort((a, b) =>
    a.beneficiaryId.localeCompare(b.beneficiaryId),
  );
  for (const person of sortedPrevious) {
    const keysToCheck = [
      ...new Set([
        person.schoolAccountKey,
        ...(conflictingKeysByBeneficiary.get(person.beneficiaryId) ?? []),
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
  const ids = [
    ...new Set([...current.people.keys(), ...previous.keys()]),
  ].sort();
  const participants = ids.map((id) => {
    const live = current.people.get(id),
      old = previous.get(id);
    const conflictingSchoolAccountKeys =
      conflictingKeysByBeneficiary.get(id) ?? [];
    if (!old)
      blockers.push({
        code: "BASELINE_REQUIRED",
        beneficiaryId: id,
        message:
          "Review this participant's school identifier and opening already-reported balances.",
      });
    const priorRow =
      priorRows.find((row) => row.beneficiaryId === id) ??
      priorRows.find((row) => current.resolve(row.beneficiaryId) === id);
    return {
      beneficiaryId: id,
      exportName:
        live?.exportName ?? priorRow?.exportName ?? "Retained participant",
      schoolAccountKey: old?.schoolAccountKey ?? null,
      ...(conflictingSchoolAccountKeys.length
        ? { conflictingSchoolAccountKeys }
        : {}),
      current: live?.components ?? zero(),
      alreadyReported: old?.components ?? null,
      carryHours: old?.carryHours ?? "0",
      needsReview: !old,
      // A saved opening can still be corrected until this person's first
      // report. Review conflicting identifiers separately from amounts.
      canEditOpening:
        !!live &&
        !committedBeneficiaryIds.has(id) &&
        !conflictingSchoolAccountKeys.length,
      sourceCount: live?.sourceCount ?? 0,
    };
  });
  return {
    config,
    head,
    committed,
    opening,
    current,
    previous,
    observedKeysByBeneficiary,
    conflictingKeysByBeneficiary,
    consumedOpeningIds,
    committedBeneficiaryIds,
    participants,
    blockers,
    contentHash: digest({
      baselineVersion: config?.baselineVersion ?? 0,
      head: head?.id ?? null,
      participants,
      sources: current.sources,
      archivedSourceKeys: [...current.archivedSourceKeys].sort(),
      blockers,
    }),
  };
}

export async function schoolHoursBaselinePreview(db: DomainDb) {
  return snapshotTransaction(db, async (tx) => {
    const result = await accounting(tx);
    return {
      contentHash: result.contentHash,
      baselineVersion: result.config?.baselineVersion ?? 0,
      headReportId: result.head?.id ?? null,
      participants: result.participants,
      blockers: result.blockers,
      archivedSourceCount: result.current.archivedSourceKeys.size,
    };
  });
}

export async function reviewSchoolHoursBaseline(
  db: DomainDb,
  raw: SchoolHoursBaselineInput,
  actorId: string,
) {
  const input = schoolHoursBaselineInput.parse(raw);
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const result = await accounting(tx);
    if (
      result.contentHash !== input.expectedContentHash ||
      (result.config?.baselineVersion ?? 0) !== input.expectedBaselineVersion
    )
      throw conflict();
    const opening = parseBaseline(result.config?.openingBaseline);
    const reviewedPeople: Person[] = [];
    for (const row of input.participants) {
      const live = result.current.people.get(row.beneficiaryId);
      if (!live)
        throw invalid(
          "The participant is no longer present in the reviewed sources.",
        );
      if (result.head && result.committedBeneficiaryIds.has(row.beneficiaryId))
        throw invalid(
          "Committed balances cannot be overwritten. Correct source records and issue an incremental correction.",
        );
      reviewedPeople.push({
        beneficiaryId: row.beneficiaryId,
        schoolAccountKey: row.schoolAccountKey,
        components: {
          earned: row.earned,
          extras: row.extras,
          deductions: row.deductions,
          crew: row.crew,
        },
        carryHours: "0",
        provenanceUserIds: live.provenanceUserIds,
        provenanceTutorIds: live.provenanceTutorIds,
      });
    }
    const mergedOpening = mergeSchoolHoursOpeningPeople({
      existingPeople: opening.people,
      reviewedPeople,
      resolveBeneficiary: result.current.resolve,
    });
    opening.people = mergedOpening.people;
    const reviewed = new Set(
      input.participants.map((row) => row.beneficiaryId),
    );
    const mappings = opening.people
      .filter((row) => !result.consumedOpeningIds.has(row.beneficiaryId))
      .map((row) => normalizeSchoolHoursAccountKey(row.schoolAccountKey));
    const retainedPreviousKeys = new Set<string>();
    for (const person of result.previous.values()) {
      if (reviewed.has(person.beneficiaryId)) continue;
      retainedPreviousKeys.add(
        normalizeSchoolHoursAccountKey(person.schoolAccountKey),
      );
      for (const rawKey of result.observedKeysByBeneficiary.get(
        person.beneficiaryId,
      ) ?? []) {
        retainedPreviousKeys.add(rawKey);
      }
    }
    if (
      new Set(mappings).size !== mappings.length ||
      reviewedPeople.some((person) =>
        retainedPreviousKeys.has(
          normalizeSchoolHoursAccountKey(person.schoolAccountKey),
        ),
      )
    )
      throw invalid(
        "Each independent participant needs a distinct school identifier.",
      );
    const headReportId = result.head?.id ?? null;
    const retainedReconciliations = (
      opening.accountKeyReconciliations ?? []
    ).filter(
      (entry) =>
        entry.headReportId === headReportId &&
        !reviewed.has(entry.beneficiaryId),
    );
    if (retainedReconciliations.length) {
      opening.accountKeyReconciliations = retainedReconciliations;
    } else {
      delete opening.accountKeyReconciliations;
    }
    // A partial review anchors only its selected people. Preserve everyone
    // else's reviewed ownership evidence rather than adopting a background read.
    opening.sources = [
      ...opening.sources.filter(
        (source) =>
          !reviewed.has(
            result.current.resolve(source.beneficiaryId) ??
              source.beneficiaryId,
          ) && !mergedOpening.supersededOpeningIds.has(source.beneficiaryId),
      ),
      ...result.current.sources.filter((source) =>
        reviewed.has(source.beneficiaryId),
      ),
    ].sort((left, right) => left.key.localeCompare(right.key));
    const baselineVersion = input.expectedBaselineVersion + 1;
    await tx.schoolHoursSchedule.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        timeZone: await getProgramTimeZone(tx),
        openingBaseline: opening,
        baselineVersion,
        openingReviewedAt: new Date(),
      },
      update: {
        openingBaseline: opening,
        baselineVersion,
        openingReviewedAt: new Date(),
      },
    });
    await audit(
      tx,
      actorId,
      "reviewBaseline",
      "program",
      {
        baselineVersion,
        participants: input.participants.length,
        reason: input.reason,
      },
      actorRow.name ?? actorRow.username ?? null,
    );
    return { baselineVersion };
  });
}

/** Audited Admin/Head reconciliation for a merged beneficiary whose committed
 * and/or unconsumed opening entries hold distinct schoolAccountKeys. Preserves
 * all committed balances, carries, and historical SchoolHoursReport snapshots
 * while pinning the chosen canonical key to the current headReportId and exact
 * sorted set of conflicting keys. */
export async function reconcileSchoolHoursAccountMapping(
  db: DomainDb,
  raw: SchoolHoursReconcileAccountMappingInput,
  actorId: string,
) {
  const input = schoolHoursReconcileAccountMappingInput.parse(raw);
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const result = await accounting(tx);
    if (
      result.contentHash !== input.expectedContentHash ||
      (result.config?.baselineVersion ?? 0) !== input.expectedBaselineVersion
    )
      throw conflict();
    const observedKeys =
      result.observedKeysByBeneficiary.get(input.beneficiaryId) ?? [];
    if (observedKeys.length <= 1)
      throw invalid(
        "This participant does not have a conflicting school account mapping to reconcile.",
      );
    const canonicalKey = normalizeSchoolHoursAccountKey(input.schoolAccountKey);
    const hasActiveConflict = result.conflictingKeysByBeneficiary.has(
      input.beneficiaryId,
    );
    const currentEffectiveKey = result.previous.get(
      input.beneficiaryId,
    )?.schoolAccountKey;
    if (!hasActiveConflict && currentEffectiveKey === canonicalKey)
      throw invalid(
        "This participant's school account mapping is already reconciled to that identifier.",
      );
    for (const [otherId, otherPerson] of result.previous.entries()) {
      if (otherId === input.beneficiaryId) continue;
      if (
        normalizeSchoolHoursAccountKey(otherPerson.schoolAccountKey) ===
          canonicalKey ||
        (result.observedKeysByBeneficiary.get(otherId) ?? []).includes(
          canonicalKey,
        )
      )
        throw invalid(
          "Each independent participant needs a distinct school identifier.",
        );
    }
    const activePriorPeople = [
      ...result.committed.people,
      ...result.opening.people.filter(
        (person) => !result.consumedOpeningIds.has(person.beneficiaryId),
      ),
    ];
    for (const person of activePriorPeople) {
      const resolvedId = resolveSchoolHoursPersonBeneficiary(
        person,
        result.current.resolve,
      );
      if (resolvedId === input.beneficiaryId) continue;
      if (
        normalizeSchoolHoursAccountKey(person.schoolAccountKey) === canonicalKey
      )
        throw invalid(
          "Each independent participant needs a distinct school identifier.",
        );
    }
    const opening = parseBaseline(result.config?.openingBaseline);
    const headReportId = result.head?.id ?? null;
    const nextReconciliations: SchoolHoursAccountKeyReconciliation[] = [
      ...(opening.accountKeyReconciliations ?? []).filter(
        (entry) =>
          entry.headReportId === headReportId &&
          entry.beneficiaryId !== input.beneficiaryId &&
          (result.observedKeysByBeneficiary.get(entry.beneficiaryId)?.length ??
            0) > 1,
      ),
      {
        beneficiaryId: input.beneficiaryId,
        canonicalKey,
        reconciledKeys: observedKeys,
        headReportId,
        reconciledById: actorId,
        reconciledAt: new Date().toISOString(),
        reason: input.reason,
      },
    ].sort((a, b) => a.beneficiaryId.localeCompare(b.beneficiaryId));
    opening.accountKeyReconciliations = nextReconciliations;
    const baselineVersion = input.expectedBaselineVersion + 1;
    await tx.schoolHoursSchedule.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        timeZone: await getProgramTimeZone(tx),
        openingBaseline: opening,
        baselineVersion,
      },
      update: {
        openingBaseline: opening,
        baselineVersion,
      },
    });
    await audit(
      tx,
      actorId,
      "reconcileAccountMapping",
      "program",
      {
        baselineVersion,
        headReportId,
        beneficiaryId: input.beneficiaryId,
        canonicalKey,
        reconciledKeys: observedKeys,
        reason: input.reason,
      },
      actorRow.name ?? actorRow.username ?? null,
    );
    return { baselineVersion };
  });
}

type SchoolHoursConfigRow = Pick<
  SchoolHoursSchedule,
  | "enabled"
  | "recipientEmails"
  | "recipientLabels"
  | "timeZone"
  | "includeStatistics"
  | "dateOverrides"
  | "version"
  | "baselineVersion"
  | "openingReviewedAt"
  | "nextMonth"
  | "nextDueAt"
>;

export function schoolHoursConfig(
  row: SchoolHoursConfigRow | null,
  zone: string,
) {
  return {
    enabled: row?.enabled ?? false,
    recipientEmails: row?.recipientEmails ?? [],
    recipientLabels: (row?.recipientLabels ?? {}) as Record<string, string>,
    timeZone: row?.timeZone ?? zone,
    includeStatistics: row?.includeStatistics ?? false,
    dateOverrides: (row?.dateOverrides ?? {}) as Record<string, string>,
    version: row?.version ?? 0,
    baselineVersion: row?.baselineVersion ?? 0,
    openingReviewedAt: row?.openingReviewedAt ?? null,
    nextMonth: row?.nextMonth ?? null,
    nextDueAt: row?.nextDueAt ?? null,
  };
}
export async function validateSchoolHoursSettings(
  db: DomainDb,
  raw: SchoolHoursSettingsInput,
) {
  const input = schoolHoursSettingsInput.parse(raw);
  for (const month of Object.keys(input.dateOverrides))
    schoolHoursDueAt(month, input.timeZone, input.dateOverrides);
  if (input.enabled) {
    if (!(await getFeatures(db)).SERVICE_HOURS)
      throw invalid("Service hours is turned off.");
    if (!input.recipientEmails.length)
      throw invalid("Select at least one school recipient.");
    const result = await accounting(db);
    if (!result.config?.openingReviewedAt || result.blockers.length)
      throw invalid(
        "Review every opening balance and resolve the ownership blockers before enabling reporting.",
      );
    if (!process.env.AUTH_SECRET?.trim())
      throw invalid("Configure secure report links before enabling reporting.");
  }
  return input;
}
export async function saveSchoolHoursSettings(
  db: DomainDb,
  raw: SchoolHoursSettingsInput,
  actorId: string,
) {
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const input = await validateSchoolHoursSettings(tx, raw);
    const before = await tx.schoolHoursSchedule.findUnique({
      where: { id: "program" },
    });
    if ((before?.version ?? 0) !== input.expectedVersion) throw conflict();
    const next = input.enabled
      ? before?.enabled && before.nextMonth
        ? {
            month: before.nextMonth,
            dueAt: schoolHoursDueAt(
              before.nextMonth,
              input.timeZone,
              input.dateOverrides,
            ),
          }
        : nextSchoolHoursOccurrence(new Date(), input)
      : null;
    const { expectedVersion, ...fields } = input;
    // Older clients omit labels. Preserve retained mailboxes' labels while
    // removing labels for deleted recipients; an explicit empty map clears all.
    const recipientLabels =
      input.recipientLabels ??
      Object.fromEntries(
        Object.entries(
          schoolHoursConfig(before, input.timeZone).recipientLabels,
        ).filter(([email]) => input.recipientEmails.includes(email)),
      );
    const row = await tx.schoolHoursSchedule.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        ...fields,
        recipientLabels,
        version: expectedVersion + 1,
        nextMonth: next?.month ?? null,
        nextDueAt: next?.dueAt ?? null,
      },
      update: {
        ...fields,
        recipientLabels,
        version: expectedVersion + 1,
        nextMonth: next?.month ?? null,
        nextDueAt: next?.dueAt ?? null,
        lastGenerationError: null,
      },
    });
    await tx.emailDelivery.updateMany({
      where: {
        category: schoolHoursCategory,
        status: { in: ["PENDING", "FAILED", "BLOCKED"] },
        OR: [
          { recipient: { notIn: input.recipientEmails } },
          ...(!input.enabled ? [{ schoolHoursReminderSourceId: null }] : []),
        ],
      },
      data: {
        status: "SKIPPED",
        lastError: input.enabled ? "RECIPIENT_REMOVED" : "SCHEDULE_OFF",
        completedAt: new Date(),
        leaseUntil: null,
      },
    });
    await audit(
      tx,
      actorId,
      "save",
      "program",
      {
        version: row.version,
        enabled: row.enabled,
        recipientCount: row.recipientEmails.length,
      },
      actorRow.name ?? actorRow.username ?? null,
    );
    return { config: schoolHoursConfig(row, row.timeZone) };
  });
}

async function preview(db: DomainDb, month: string) {
  const state = await accounting(db);
  const config = schoolHoursConfig(state.config, await getProgramTimeZone(db));
  const headSnapshot = state.head
    ? schoolHoursSnapshotSchema.parse(state.head.snapshot)
    : null;
  const sameMonth = state.head?.month === month;
  const priorEditions = sameMonth
    ? (
        await db.schoolHoursReport.findMany({
          where: {
            scheduleId: "program",
            month,
            revision: { lte: state.head!.revision },
          },
          orderBy: { revision: "asc" },
          select: { revision: true, snapshot: true },
        })
      ).map((edition) => ({
        revision: edition.revision,
        snapshot: schoolHoursSnapshotSchema.parse(edition.snapshot),
      }))
    : [];
  const blockers = [...state.blockers];
  if (!config.openingReviewedAt)
    blockers.push({
      code: "OPENING_NOT_REVIEWED",
      message: "Review the opening balances before the first school issue.",
    });
  if (state.head && month < state.head.month)
    blockers.push({
      code: "ANCESTOR_MONTH",
      message:
        "An older issue cannot replace a later committed balance. Include corrections in the next issue.",
    });
  if (month > programDateTimeInput(new Date(), config.timeZone).slice(0, 7))
    blockers.push({
      code: "FUTURE_MONTH",
      message: "Future report occurrences cannot be issued yet.",
    });
  const rows = state.participants.map((participant) => {
    const live = state.current.people.get(participant.beneficiaryId);
    const frozenName = (
      headSnapshot?.rows.find(
        (row) => row.beneficiaryId === participant.beneficiaryId,
      ) ??
      headSnapshot?.rows.find(
        (row) =>
          state.current.resolve(row.beneficiaryId) ===
          participant.beneficiaryId,
      )
    )?.nameParts;
    const previous = participant.alreadyReported ?? zero(),
      current = participant.current;
    const change = {
      earned: minus(current.earned, previous.earned),
      extras: minus(current.extras, previous.extras),
      deductions: minus(current.deductions, previous.deductions),
      crew: minus(current.crew, previous.crew),
    };
    const tutoringChange = sum(
        change.earned,
        change.extras,
        -change.deductions,
      ),
      crewChange = change.crew;
    // The source baseline advances in full, but only positive whole tenths are posted.
    // The signed remainder travels with this person's baseline, even across
    // months and ownership retirement. Preview and mail retries never consume it.
    const { hoursToAdd, carryOutHours } = quantizeSchoolHours(
      sum(tutoringChange, crewChange),
      participant.carryHours,
    );
    const oldRow = headSnapshot?.rows.filter(
      (row) =>
        state.current.resolve(row.beneficiaryId) === participant.beneficiaryId,
    );
    const oldMonth = oldRow?.length
      ? sum(...oldRow.map((row) => row.monthAmount))
      : null;
    const previousMonthAmount = sameMonth
      ? sumSchoolHoursPreviousMonthAmount(oldRow)
      : state.head?.month === shiftMonth(month, -1)
        ? oldMonth
        : null;
    const monthAmount = sameMonth ? sum(oldMonth ?? 0, hoursToAdd) : hoursToAdd;
    // School recipients may have applied an older edition and missed an email.
    // Freeze a correction from every prior edition; choosing a row is a school
    // ledger decision, never another advance of our financial baseline.
    const editionCorrections = priorEditions.map((edition) => {
      const amount = sum(
        ...edition.snapshot.rows
          .filter(
            (row) =>
              state.current.resolve(row.beneficiaryId) ===
              participant.beneficiaryId,
          )
          .map((row) => row.monthAmount),
      );
      return {
        revision: edition.revision,
        monthAmount: amount,
        correctionToCurrent: minus(monthAmount, amount),
      };
    });
    return {
      beneficiaryId: participant.beneficiaryId,
      exportName: participant.exportName,
      schoolAccountKey: participant.schoolAccountKey ?? "",
      nameParts: live?.nameParts ??
        frozenName ?? {
          firstName: null,
          lastName: null,
          preferredName: null,
          alternativeNames: null,
          legacyName: participant.exportName,
          confirmed: false,
        },
      current,
      previous,
      change,
      tutoringChange,
      crewChange,
      hoursToAdd,
      carryInHours: participant.carryHours,
      carryOutHours,
      monthAmount,
      previousEditionAmount: sameMonth ? oldMonth : null,
      previousMonthAmount,
      monthComparison:
        previousMonthAmount == null
          ? null
          : minus(monthAmount, previousMonthAmount),
      unchanged: keys.every((key) => change[key] === 0) && hoursToAdd === 0,
      priorEditions: editionCorrections,
    };
  });
  const totals = {
    people: rows.length,
    tutoringChange: 0,
    crewChange: 0,
    hoursToAdd: 0,
    monthAmount: 0,
  };
  for (const row of rows) {
    totals.tutoringChange = sum(totals.tutoringChange, row.tutoringChange);
    totals.crewChange = sum(totals.crewChange, row.crewChange);
    totals.hoursToAdd = sum(totals.hoursToAdd, row.hoursToAdd);
    totals.monthAmount = sum(totals.monthAmount, row.monthAmount);
  }
  const snapshot: SchoolHoursSnapshot = {
    schemaVersion: 1,
    postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
    month,
    revision: sameMonth ? state.head!.revision + 1 : 1,
    generatedAt: new Date().toISOString(),
    timeZone: config.timeZone,
    predecessorId: state.head?.id ?? null,
    supersedesId: sameMonth ? state.head!.id : null,
    rows,
    totals,
    includeStatistics: config.includeStatistics,
  };
  const contentHash = digest({
    configVersion: config.version,
    baselineVersion: config.baselineVersion,
    recipients: config.recipientEmails,
    snapshot: { ...snapshot, generatedAt: null },
    sources: state.current.sources,
    archivedSourceKeys: [...state.current.archivedSourceKeys].sort(),
    blockers,
  });
  return {
    ...snapshot,
    generatedAt: new Date(snapshot.generatedAt),
    configVersion: config.version,
    baselineVersion: config.baselineVersion,
    expectedHeadId: state.head?.id ?? null,
    contentHash,
    blockers,
    email: schoolHoursEmailCopy({
      brand: APP_TITLE,
      iconUrl: previewSchoolHoursIconUrl(),
      report: snapshot,
      reportUrl: "#school-report-preview",
      preview: true,
    }),
    state,
    snapshot,
  };
}

/** Resolve an email icon URL for preview mode without failing when production
 * lacks an HTTPS AUTH_URL (actual email delivery still enforces `emailOrigin()`). */
export function previewSchoolHoursIconUrl(): string | undefined {
  try {
    return `${emailOrigin()}/icon.png`;
  } catch {
    return undefined;
  }
}
export async function previewSchoolHours(db: DomainDb, month: string) {
  return snapshotTransaction(db, async (tx) => {
    const result = await preview(tx, month);
    return {
      ...result.snapshot,
      generatedAt: result.generatedAt,
      configVersion: result.configVersion,
      baselineVersion: result.baselineVersion,
      expectedHeadId: result.expectedHeadId,
      contentHash: result.contentHash,
      blockers: result.blockers,
      email: result.email,
      archivedSourceCount: result.state.current.archivedSourceKeys.size,
    };
  });
}

async function createReport(
  tx: TransactionDb,
  config: Pick<
    SchoolHoursSchedule,
    "version" | "baselineVersion" | "headReportId" | "timeZone" | "recipientEmails"
  >,
  month: string,
  generationKey: string,
  generationHash: string,
  actorId: string | null,
  actorName: string | null,
  reason: string | null,
  dueAt: Date | null,
  expected?: SchoolHoursGenerateInput,
  precomputedPreview?: Awaited<ReturnType<typeof preview>>,
) {
  const result = precomputedPreview ?? (await preview(tx, month));
  if (
    expected &&
    (expected.expectedVersion !== config.version ||
      expected.expectedBaselineVersion !== config.baselineVersion ||
      expected.expectedHeadId !== config.headReportId ||
      expected.expectedContentHash !== result.contentHash)
  )
    throw conflict();
  if (result.blockers.length) throw invalid(result.blockers[0]!.message);
  if (result.supersedesId && !reason)
    throw invalid("Give a reason for the incremental correction.");
  const id = randomUUID();
  const baseline: Baseline = {
    people: result.rows.map((row) => ({
      beneficiaryId: row.beneficiaryId,
      schoolAccountKey: row.schoolAccountKey,
      components: row.current,
      carryHours: row.carryOutHours ?? "0",
      provenanceUserIds: [
        ...new Set([
          ...(result.state.current.people.get(row.beneficiaryId)
            ?.provenanceUserIds ?? []),
          ...(result.state.previous.get(row.beneficiaryId)?.provenanceUserIds ??
            []),
        ]),
      ],
      provenanceTutorIds: [
        ...new Set([
          ...(result.state.current.people.get(row.beneficiaryId)
            ?.provenanceTutorIds ?? []),
          ...(result.state.previous.get(row.beneficiaryId)
            ?.provenanceTutorIds ?? []),
        ]),
      ],
    })),
    sources: result.state.current.sources,
    consumedOpeningIds: [
      ...new Set([
        ...result.state.consumedOpeningIds,
        ...result.state.opening.people.map((person) => person.beneficiaryId),
      ]),
    ].sort(),
  };
  const report = await tx.schoolHoursReport.create({
    data: {
      id,
      scheduleId: "program",
      month,
      revision: result.revision,
      predecessorId: config.headReportId,
      supersedesId: result.supersedesId,
      configVersion: config.version,
      baselineVersion: config.baselineVersion,
      timeZone: config.timeZone,
      generatedAt: new Date(result.snapshot.generatedAt),
      dueAt,
      snapshot: result.snapshot,
      sourceBaseline: baseline,
      intendedRecipients: config.recipientEmails,
      contentHash: result.contentHash,
      generationKey,
      generationHash,
      generatedById: actorId,
      reason,
      linkTokenHash: schoolHoursTokenHash(issueSchoolHoursToken(id, 1)),
    },
  });
  if (result.supersedesId) {
    await tx.schoolHoursReport.update({
      where: { id: result.supersedesId },
      data: { supersededById: id },
    });
    await tx.emailDelivery.updateMany({
      where: {
        schoolHoursReportId: result.supersedesId,
        status: { in: ["PENDING", "FAILED", "BLOCKED"] },
      },
      data: {
        status: "SKIPPED",
        lastError: "SUPERSEDED",
        completedAt: new Date(),
        leaseUntil: null,
      },
    });
  }
  const program = await tx.programSettings.findUnique({
    where: { id: "program" },
    select: { emailNotificationsEnabled: true },
  });
  const blocked = !program?.emailNotificationsEnabled
    ? "EMAIL_OFF"
    : !isEmailDeliveryAvailable("PROGRAM")
      ? "TRANSPORT_UNAVAILABLE"
      : null;
  const queued = blocked ? 0 : config.recipientEmails.length;
  await tx.emailDelivery.createMany({
    data: config.recipientEmails.map((recipient) => ({
      category: schoolHoursCategory,
      event: "school_hours_report",
      recipient,
      schoolHoursReportId: id,
      status: blocked ? "BLOCKED" : "PENDING",
      lastError: blocked,
      destination: `/admin/service-hours/school-reports/${id}`,
    })),
  });
  await tx.schoolHoursSchedule.update({
    where: { id: "program" },
    data: { headReportId: id, lastGenerationError: null },
  });
  await audit(
    tx,
    actorId,
    actorId ? "generate" : "sweep",
    id,
    {
      month,
      revision: report.revision,
      people: result.rows.length,
      recipientCount: config.recipientEmails.length,
      queued,
      predecessorId: config.headReportId,
      reason,
    },
    actorName,
  );
  return {
    reportId: id,
    revision: report.revision,
    queued,
  };
}

const generationAuditDetails = z.object({
  queued: z.number().int().nonnegative(),
});

export async function generateSchoolHours(
  db: DomainDb,
  raw: SchoolHoursGenerateInput,
  actorId: string,
) {
  const input = schoolHoursGenerateInput.parse(raw);
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const generationKey = `manual:${actorId}:${input.requestId}`,
      generationHash = digest(input);
    const old = await tx.schoolHoursReport.findUnique({
      where: { generationKey },
      select: {
        id: true,
        revision: true,
        generationHash: true,
        intendedRecipients: true,
      },
    });
    if (old) {
      if (old.generationHash !== generationHash) throw conflict();
      // The issuance audit commits with the report. Delivery rows can be
      // requeued or otherwise change state after the original receipt.
      const issuance = await tx.auditLog.findFirst({
        where: {
          entity: "SchoolHoursReport",
          entityId: old.id,
          operation: "schoolHours.generate",
          userId: actorId,
        },
        select: { details: true },
      });
      const evidence = generationAuditDetails.safeParse(issuance?.details);
      return {
        reportId: old.id,
        revision: old.revision,
        // Older audit entries omitted this count. Preserve their prior response.
        queued: evidence.success
          ? evidence.data.queued
          : old.intendedRecipients.length,
      };
    }
    if (!(await getFeatures(tx)).SERVICE_HOURS)
      throw invalid("Service hours is turned off.");
    const config = await tx.schoolHoursSchedule.findUnique({
      where: { id: "program" },
    });
    if (!config?.enabled)
      throw invalid("Enable school reporting before issuing a report.");
    return createReport(
      tx,
      config,
      input.month,
      generationKey,
      generationHash,
      actorId,
      actorRow.name ?? actorRow.username ?? null,
      input.reason ?? null,
      null,
      input,
    );
  });
}
export async function sweepSchoolHours(db: DomainDb, now = new Date()) {
  const due = await db.schoolHoursSchedule.findUnique({
    where: { id: "program" },
    select: {
      enabled: true,
      nextMonth: true,
      nextDueAt: true,
    },
  });
  if (
    !due?.enabled ||
    !due.nextMonth ||
    !due.nextDueAt ||
    due.nextDueAt > now ||
    !(await getFeatures(db)).SERVICE_HOURS
  ) {
    const nextWakeAt =
      due?.enabled && due.nextDueAt && due.nextDueAt > now
        ? due.nextDueAt
        : null;
    const msUntilDue = nextWakeAt
      ? Math.max(60_000, nextWakeAt.getTime() - now.getTime() - 60_000)
      : 15 * 60_000;
    return {
      generated: false,
      nextCheckDelayMs: Math.min(15 * 60_000, msUntilDue),
      nextWakeAt,
    };
  }
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    await lockEntity(tx, schoolHoursLock);
    const config = await tx.schoolHoursSchedule.findUnique({
      where: { id: "program" },
      select: {
        enabled: true,
        nextMonth: true,
        nextDueAt: true,
        lastGenerationError: true,
        timeZone: true,
        dateOverrides: true,
        headReportId: true,
        version: true,
        baselineVersion: true,
        recipientEmails: true,
      },
    });
    if (
      !config?.enabled ||
      !config.nextMonth ||
      !config.nextDueAt ||
      config.nextDueAt > now ||
      !(await getFeatures(tx)).SERVICE_HOURS
    )
      return { generated: false };
    const existing = await tx.schoolHoursReport.findFirst({
      where: { scheduleId: "program", month: config.nextMonth },
      select: { id: true },
    });
    const result = await preview(tx, config.nextMonth);
    const covered =
      !!existing ||
      (!!result.state.head && result.state.head.month > config.nextMonth);
    if (!covered && result.blockers.length) {
      if (config.lastGenerationError !== result.blockers[0]!.code) {
        await tx.schoolHoursSchedule.update({
          where: { id: "program" },
          data: { lastGenerationError: result.blockers[0]!.code },
        });
        await audit(tx, null, "sweepBlocked", "program", {
          month: config.nextMonth,
          blocker: result.blockers[0]!.code,
        });
      }
      return { generated: false, blocked: result.blockers[0]!.code };
    }
    // A manual later issue has already consumed all source history. Skip this
    // ancestor occurrence rather than trying to revise it or stalling forever.
    const receipt = covered
      ? null
      : await createReport(
          tx,
          config,
          config.nextMonth,
          `automatic:${config.nextMonth}`,
          digest({ month: config.nextMonth }),
          null,
          null,
          null,
          config.nextDueAt,
          undefined,
          result,
        );
    const nextMonth = shiftMonth(config.nextMonth, 1);
    const nextDueAt = schoolHoursDueAt(
      nextMonth,
      config.timeZone,
      config.dateOverrides as Record<string, string>,
    );
    await tx.schoolHoursSchedule.update({
      where: { id: "program" },
      data: {
        nextMonth,
        nextDueAt,
      },
    });
    if (covered)
      await audit(tx, null, "occurrenceSkipped", "program", {
        month: config.nextMonth,
        nextMonth,
        headReportId: config.headReportId,
        reason: "ALREADY_COVERED",
      });
    return { generated: !!receipt, ...receipt, nextWakeAt: nextDueAt };
  });
}

function deliveryCounts(deliveries: { status: string; attempts: number }[]) {
  const result = {
    queued: 0,
    retrying: 0,
    sending: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    blocked: 0,
  };
  for (const row of deliveries) {
    if (row.status === "PENDING")
      result[row.attempts ? "retrying" : "queued"]++;
    else if (row.status === "SENDING") result.sending++;
    else if (row.status === "SENT") result.sent++;
    else if (row.status === "FAILED") result.failed++;
    else if (row.status === "SKIPPED") result.skipped++;
    else if (row.status === "BLOCKED") result.blocked++;
  }
  return result;
}
export async function getSchoolHoursSettings(db: DomainDb, role: string) {
  const [row, reports, zone, features, program] = await Promise.all([
    db.schoolHoursSchedule.findUnique({
      where: { id: "program" },
      select: {
        enabled: true,
        recipientEmails: true,
        recipientLabels: true,
        timeZone: true,
        includeStatistics: true,
        dateOverrides: true,
        version: true,
        baselineVersion: true,
        openingReviewedAt: true,
        nextMonth: true,
        nextDueAt: true,
        headReportId: true,
      },
    }),
    db.schoolHoursReport.findMany({
      orderBy: { generatedAt: "desc" },
      take: 24,
      select: {
        id: true,
        month: true,
        revision: true,
        generatedAt: true,
        predecessorId: true,
        supersedesId: true,
        supersededById: true,
        linkRevokedAt: true,
        linkVersion: true,
        deliveries: {
          where: { schoolHoursReminderSourceId: null },
          select: { status: true, attempts: true },
        },
      },
    }),
    getProgramTimeZone(db),
    getFeatures(db),
    db.programSettings.findUnique({
      where: { id: "program" },
      select: { emailNotificationsEnabled: true },
    }),
  ]);
  return {
    config: schoolHoursConfig(row, zone),
    canApply: ["ADMIN", "HEAD"].includes(role),
    canEdit: ["ADMIN", "HEAD", "COORDINATOR"].includes(role),
    canGenerate: ["ADMIN", "HEAD"].includes(role),
    serviceHoursEnabled: features.SERVICE_HOURS,
    transportAvailable: isEmailDeliveryAvailable("PROGRAM"),
    optionalEmailEnabled: program?.emailNotificationsEnabled ?? false,
    headReportId: row?.headReportId ?? null,
    recentReports: reports.map((report) => ({
      id: report.id,
      month: report.month,
      revision: report.revision,
      generatedAt: report.generatedAt,
      predecessorId: report.predecessorId,
      supersedesId: report.supersedesId,
      supersededById: report.supersededById,
      revokedAt: report.linkRevokedAt,
      linkVersion: report.linkVersion,
      head: row?.headReportId === report.id,
      deliveryCounts: deliveryCounts(report.deliveries),
      status: report.supersededById
        ? "SUPERSEDED"
        : report.linkRevokedAt
          ? "REVOKED"
          : "ISSUED",
    })),
  };
}
export async function getSchoolHoursReport(
  db: DomainDb,
  id: string,
  options?: { includeLinkUrl?: boolean },
) {
  const report = await db.schoolHoursReport.findUnique({
    where: { id },
    select: {
      snapshot: true,
      generatedAt: true,
      configVersion: true,
      baselineVersion: true,
      reason: true,
      linkVersion: true,
      linkRevokedAt: true,
      linkTokenHash: true,
      supersededById: true,
      deliveries: {
        select: {
          id: true,
          recipient: true,
          status: true,
          attempts: true,
          lastError: true,
          completedAt: true,
          availableAt: true,
          schoolHoursLinkOpenedAt: true,
          schoolHoursReminderSourceId: true,
          schoolHoursScheduledFor: true,
        },
      },
    },
  });
  if (!report) throw new TRPCError({ code: "NOT_FOUND" });
  let linkUrl: string | null = null;
  if (
    options?.includeLinkUrl !== false &&
    !report.linkRevokedAt &&
    !report.supersededById
  ) {
    try {
      const token = issueSchoolHoursToken(id, report.linkVersion);
      if (schoolHoursTokenMatches(token, report.linkTokenHash))
        linkUrl = `/reports/service-hours/${token}`;
    } catch {
      /* History and CSV remain readable if link issuance is unavailable. */
    }
  }
  return {
    ...schoolHoursSnapshotSchema.parse(report.snapshot),
    generatedAt: report.generatedAt,
    id,
    configVersion: report.configVersion,
    baselineVersion: report.baselineVersion,
    reason: report.reason,
    deliveries: report.deliveries,
    linkVersion: report.linkVersion,
    revokedAt: report.linkRevokedAt,
    supersededById: report.supersededById,
    linkUrl,
  };
}
export async function schoolHoursCsv(db: DomainDb, id: string) {
  const report = await getSchoolHoursReport(db, id, { includeLinkUrl: false });
  return publicSchoolHoursCsv(
    publicSchoolHoursReport({
      ...report,
      generatedAt: report.generatedAt.toISOString(),
    }),
  );
}
export async function retrySchoolHoursReport(
  db: DomainDb,
  id: string,
  actorId: string,
) {
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const report = await tx.schoolHoursReport.findUnique({ where: { id } }),
      config = await tx.schoolHoursSchedule.findUnique({
        where: { id: "program" },
      });
    if (
      !report ||
      !config?.enabled ||
      report.linkRevokedAt ||
      report.supersededById
    )
      throw invalid(
        "This report cannot be sent. Check its current link and schedule.",
      );
    const result = await tx.emailDelivery.updateMany({
      where: {
        schoolHoursReportId: id,
        schoolHoursReminderSourceId: null,
        recipient: { in: config.recipientEmails },
        status: { in: ["FAILED", "BLOCKED"] },
      },
      data: {
        status: "PENDING",
        attempts: 0,
        availableAt: new Date(),
        completedAt: null,
        leaseUntil: null,
        lastError: null,
      },
    });
    await audit(
      tx,
      actorId,
      "retry",
      id,
      { retried: result.count },
      actorRow.name ?? actorRow.username ?? null,
    );
    return { retried: result.count };
  });
}
export async function changeSchoolHoursLink(
  db: DomainDb,
  id: string,
  actorId: string,
  reissue: boolean,
  expectedLinkVersion: number,
) {
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const report = await tx.schoolHoursReport.findUnique({ where: { id } });
    if (!report) throw new TRPCError({ code: "NOT_FOUND" });
    if (expectedLinkVersion !== report.linkVersion) throw conflict();
    if (reissue && report.supersededById)
      throw invalid("A superseded issue cannot receive a new link.");
    // Revocation changes the reviewed link state too. Advancing its version
    // prevents an older reissue confirmation from silently undoing revocation.
    // A fresh repeat revoke is a no-op and does not consume another version.
    if (!reissue && report.linkRevokedAt)
      return { revoked: true as const, linkVersion: report.linkVersion };
    const linkVersion = report.linkVersion + 1,
      token = reissue ? issueSchoolHoursToken(id, linkVersion) : null;
    await tx.schoolHoursReport.update({
      where: { id },
      data: reissue
        ? {
            linkVersion,
            linkTokenHash: schoolHoursTokenHash(token!),
            linkRevokedAt: null,
          }
        : { linkVersion, linkRevokedAt: new Date() },
    });
    // Settle reminders bound to the invalidated capability immediately, so a
    // fresh personal link never shows an old reminder as still scheduled.
    await tx.emailDelivery.updateMany({
      where: {
        schoolHoursReportId: id,
        schoolHoursReminderSourceId: { not: null },
        status: { in: ["PENDING", "BLOCKED", "FAILED"] },
      },
      data: {
        status: "SKIPPED",
        lastError: reissue ? "LINK_CHANGED" : "LINK_REVOKED",
        completedAt: new Date(),
        leaseUntil: null,
      },
    });
    await audit(
      tx,
      actorId,
      reissue ? "reissueLink" : "revokeLink",
      id,
      {
        linkVersion,
      },
      actorRow.name ?? actorRow.username ?? null,
    );
    return reissue
      ? { linkVersion, url: `/reports/service-hours/${token!}` }
      : { revoked: true as const, linkVersion };
  });
}

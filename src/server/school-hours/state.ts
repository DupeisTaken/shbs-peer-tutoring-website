import type { DomainDb } from "../transactions";
import { schoolHoursSnapshotSchema } from "../school-hours-input";
import {
  detectDuplicateSchoolAccountKeys,
  foldSchoolHoursPreviousPeople,
  resolveSchoolHoursConsumedOpeningIds,
  resolveSchoolHoursPersonBeneficiary,
  validateSchoolHoursBaselineSources,
  type SchoolHoursBaselineSource,
} from "./accounting";
import { collect } from "./collect";
import {
  digest,
  emptyBaseline,
  parseBaseline,
  zero,
  type Blocker,
  type Person,
} from "./shared";

/** Validate committed + unconsumed opening baseline sources without streaming
 * all live sources into Node when the SQL-aggregated collect path ran. */
async function validateBaselineSourcesSql(params: {
  db: DomainDb;
  committedSources: readonly SchoolHoursBaselineSource[];
  openingSources: readonly SchoolHoursBaselineSource[];
  consumedOpeningIds: ReadonlySet<string>;
  resolveBeneficiary: (id: string) => string | null;
  tutorKey: (id: string) => string | null;
  hasOwner: (ownerKind: "user" | "tutor", ownerId: string) => boolean;
}): Promise<Blocker[]> {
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
  if (sourcesToCheck.length === 0) return [];

  const sessionKeys: string[] = [];
  const sessionRecordIds: string[] = [];
  const sessionExpectedOwners: string[] = [];
  const sessionForceChecks: boolean[] = [];

  const adjKeys: string[] = [];
  const adjRecordIds: string[] = [];
  const adjExpectedOwners: string[] = [];
  const adjForceChecks: boolean[] = [];

  const patrolKeys: string[] = [];
  const patrolRecordIds: string[] = [];
  const patrolExpectedOwners: string[] = [];
  const patrolForceChecks: boolean[] = [];

  const unknownPrefixKeys = new Set<string>();

  for (const source of sourcesToCheck) {
    const oldOwner = params.resolveBeneficiary(source.beneficiaryId);
    const currentOwnerBeneficiary =
      source.ownerKind === "user"
        ? params.resolveBeneficiary(`user:${source.ownerId}`)
        : params.tutorKey(source.ownerId);
    const forceCheck = oldOwner !== currentOwnerBeneficiary;
    if (source.key.startsWith("session:")) {
      sessionKeys.push(source.key);
      sessionRecordIds.push(source.key.slice(8));
      sessionExpectedOwners.push(source.ownerId);
      sessionForceChecks.push(forceCheck);
    } else if (source.key.startsWith("adjustment:")) {
      adjKeys.push(source.key);
      adjRecordIds.push(source.key.slice(11));
      adjExpectedOwners.push(source.ownerId);
      adjForceChecks.push(forceCheck);
    } else if (source.key.startsWith("patrol:")) {
      patrolKeys.push(source.key);
      patrolRecordIds.push(source.key.slice(7));
      patrolExpectedOwners.push(source.ownerId);
      patrolForceChecks.push(forceCheck);
    } else {
      unknownPrefixKeys.add(source.key);
    }
  }

  const anomalies =
    sessionKeys.length > 0 || adjKeys.length > 0 || patrolKeys.length > 0
      ? await params.db.$queryRaw<
          { key: string; liveOwnerId: string | null; ownerKind: "user" | "tutor" }[]
        >`
          WITH prov AS MATERIALIZED (
            SELECT entity, "recordId"
            FROM "ImportedRecordProvenance"
            WHERE entity IN ('Session', 'ServiceHourAdjustment', 'Patrol')
          )
          SELECT
            e.k AS key,
            CASE WHEN ip."recordId" IS NULL THEN s."tutorId" ELSE NULL END AS "liveOwnerId",
            'tutor'::text AS "ownerKind"
          FROM UNNEST(
            ${sessionKeys}::text[],
            ${sessionRecordIds}::text[],
            ${sessionExpectedOwners}::text[],
            ${sessionForceChecks}::boolean[]
          ) AS e(k, rid, expected_owner, force_check)
          LEFT JOIN "Session" s ON s.id = e.rid
          LEFT JOIN prov ip ON ip.entity = 'Session' AND ip."recordId" = s.id
          WHERE s.id IS NULL
             OR ip."recordId" IS NOT NULL
             OR s."tutorId" <> e.expected_owner
             OR e.force_check
          UNION ALL
          SELECT
            e.k AS key,
            CASE WHEN ip."recordId" IS NULL THEN a."tutorId" ELSE NULL END AS "liveOwnerId",
            'tutor'::text AS "ownerKind"
          FROM UNNEST(
            ${adjKeys}::text[],
            ${adjRecordIds}::text[],
            ${adjExpectedOwners}::text[],
            ${adjForceChecks}::boolean[]
          ) AS e(k, rid, expected_owner, force_check)
          LEFT JOIN "ServiceHourAdjustment" a ON a.id = e.rid
          LEFT JOIN prov ip ON ip.entity = 'ServiceHourAdjustment' AND ip."recordId" = a.id
          WHERE a.id IS NULL
             OR ip."recordId" IS NOT NULL
             OR a."tutorId" <> e.expected_owner
             OR e.force_check
          UNION ALL
          SELECT
            e.k AS key,
            CASE WHEN ip."recordId" IS NULL THEN p."crewUserId" ELSE NULL END AS "liveOwnerId",
            'user'::text AS "ownerKind"
          FROM UNNEST(
            ${patrolKeys}::text[],
            ${patrolRecordIds}::text[],
            ${patrolExpectedOwners}::text[],
            ${patrolForceChecks}::boolean[]
          ) AS e(k, rid, expected_owner, force_check)
          LEFT JOIN "Patrol" p ON p.id = e.rid
          LEFT JOIN prov ip ON ip.entity = 'Patrol' AND ip."recordId" = p.id
          WHERE p.id IS NULL
             OR ip."recordId" IS NOT NULL
             OR p."crewUserId" <> e.expected_owner
             OR e.force_check
        `
      : [];

  const anomalyByKey = new Map(anomalies.map((row) => [row.key, row]));
  const blockers: Blocker[] = [];
  for (const source of sourcesToCheck) {
    if (unknownPrefixKeys.has(source.key)) {
      if (!params.hasOwner(source.ownerKind, source.ownerId)) {
        blockers.push({
          code: "OWNER_MISSING",
          beneficiaryId: source.beneficiaryId,
          message:
            "A source owner disappeared together with reported evidence. Restore or reconcile the account first.",
        });
      }
      continue;
    }
    const anomaly = anomalyByKey.get(source.key);
    if (!anomaly) continue;
    const oldOwner = params.resolveBeneficiary(source.beneficiaryId);
    if (anomaly.liveOwnerId !== null) {
      const nextBeneficiary =
        anomaly.ownerKind === "user"
          ? params.resolveBeneficiary(`user:${anomaly.liveOwnerId}`)
          : params.tutorKey(anomaly.liveOwnerId);
      if (nextBeneficiary && oldOwner !== nextBeneficiary) {
        blockers.push({
          code: "SOURCE_OWNER_CHANGED",
          beneficiaryId: nextBeneficiary,
          message:
            "A previously reported source moved to another owner. Reconcile ownership first.",
        });
      }
    } else if (!params.hasOwner(source.ownerKind, source.ownerId)) {
      blockers.push({
        code: "OWNER_MISSING",
        beneficiaryId: source.beneficiaryId,
        message:
          "A source owner disappeared together with reported evidence. Restore or reconcile the account first.",
      });
    }
  }
  return blockers;
}

export async function accounting(
  db: DomainDb,
  options?: { includeSources?: boolean },
) {
  const config = await db.schoolHoursSchedule.findUnique({
    where: { id: "program" },
  });
  const head = config?.headReportId
    ? await db.schoolHoursReport.findUniqueOrThrow({
        where: { id: config.headReportId },
      })
    : null;
  const current = await collect(db, options);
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
    ...(current.sourcesLoaded
      ? validateSchoolHoursBaselineSources({
          committedSources: committed.sources,
          openingSources: opening.sources,
          consumedOpeningIds,
          currentSources: current.sources,
          resolveBeneficiary: current.resolve,
          hasOwner: current.hasOwner,
        })
      : await validateBaselineSourcesSql({
          db,
          committedSources: committed.sources,
          openingSources: opening.sources,
          consumedOpeningIds,
          resolveBeneficiary: current.resolve,
          tutorKey: current.tutorKey,
          hasOwner: current.hasOwner,
        })),
  );
  blockers.push(
    ...detectDuplicateSchoolAccountKeys(previous, conflictingKeysByBeneficiary),
  );
  const priorRowByDirectId = new Map<string, (typeof priorRows)[number]>();
  const priorRowByResolvedId = new Map<string, (typeof priorRows)[number]>();
  for (const row of priorRows) {
    if (!priorRowByDirectId.has(row.beneficiaryId)) {
      priorRowByDirectId.set(row.beneficiaryId, row);
    }
    const resolved = current.resolve(row.beneficiaryId);
    if (resolved && !priorRowByResolvedId.has(resolved)) {
      priorRowByResolvedId.set(resolved, row);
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
      priorRowByDirectId.get(id) ?? priorRowByResolvedId.get(id);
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
      sourcesDigest: current.sourcesDigest,
      archivedSourcesDigest: current.archivedSourcesDigest,
      blockers,
    }),
  };
}

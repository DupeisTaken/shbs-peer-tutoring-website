import type { Prisma } from "../../../generated/prisma";
import { schoolHoursExportName } from "~/lib/school-hours-name";
import type { DomainDb } from "../transactions";
import {
  buildSchoolHoursOwnershipIndex,
  type SchoolHoursComponentKey,
} from "./accounting";
import {
  ExactDecimal,
  compareSourceKeys,
  compareUtf8,
  digest,
  doubleHex,
  hashJoinedLines,
  keys,
  nameSelect,
  zero,
  type Baseline,
  type Blocker,
  type CurrentPerson,
} from "./shared";

type AggregatedSourceBucketKind =
  | "session"
  | "adjustment_extra"
  | "adjustment_deduction"
  | "patrol";

type AggregatedSourceBucketRow = {
  kind: AggregatedSourceBucketKind | "archived";
  ownerId: string;
  cnt: number;
  sumText: string;
  hasInvalid: boolean;
  bucketHash: string;
};

type SourceBucketDigest = {
  kind: AggregatedSourceBucketKind;
  ownerId: string;
  beneficiaryId: string;
  count: number;
  bucketHash: string;
};

const BUCKET_KIND_SPEC: Record<
  AggregatedSourceBucketKind,
  { ownerKind: "user" | "tutor"; component: SchoolHoursComponentKey }
> = {
  session: { ownerKind: "tutor", component: "earned" },
  adjustment_extra: { ownerKind: "tutor", component: "extras" },
  adjustment_deduction: { ownerKind: "tutor", component: "deductions" },
  patrol: { ownerKind: "user", component: "crew" },
};

const BUCKET_KIND_ORDER: readonly AggregatedSourceBucketKind[] = [
  "session",
  "adjustment_extra",
  "adjustment_deduction",
  "patrol",
];

/** Explicit ownership and retirement edges are identity evidence. Names, shared
 * Person rows and email addresses never join beneficiaries.
 *
 * When `includeSources` is false (used by previews and read-only checks) and
 * `$queryRaw` is available, PostgreSQL aggregates exact decimal totals and
 * canonical SHA-256 per-bucket digests without streaming every raw row. Both
 * paths visit buckets in identical `(kind, UTF-8 ownerId)` order so participant
 * profiles, provenance, and `contentHash` match bit-for-bit. */
export async function collect(
  db: DomainDb,
  options?: { includeSources?: boolean },
) {
  const includeSources = options?.includeSources ?? true;
  const canUseSqlAgg =
    !includeSources && typeof (db as Partial<DomainDb>).$queryRaw === "function";

  const [users, tutors, imported, sqlBuckets] = await Promise.all([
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
    db.importedRecordProvenance.findMany({
      where: {
        entity: { in: ["Session", "ServiceHourAdjustment", "Patrol"] },
      },
      select: { entity: true, recordId: true },
    }),
    canUseSqlAgg
      ? db.$queryRaw<AggregatedSourceBucketRow[]>`
          WITH prov AS MATERIALIZED (
            SELECT entity, "recordId"
            FROM "ImportedRecordProvenance"
            WHERE entity IN ('Session', 'ServiceHourAdjustment', 'Patrol')
          )
          SELECT
            'session'::text AS kind,
            s."tutorId" AS "ownerId",
            COUNT(*)::int AS cnt,
            COALESCE(SUM(CASE
              WHEN s."shCount" >= 0
                AND s."shCount" <> 'Infinity'::double precision
                AND s."shCount" <> 'NaN'::double precision
              THEN (s."shCount"::text)::numeric
              ELSE 0
            END), 0)::text AS "sumText",
            COALESCE(bool_or(
              s."shCount" < 0
              OR s."shCount" = 'NaN'::double precision
              OR s."shCount" = 'Infinity'::double precision
              OR s."shCount" = '-Infinity'::double precision
            ), false) AS "hasInvalid",
            encode(sha256(convert_to(
              string_agg(
                s.id || ':' || encode(float8send(CASE WHEN s."shCount" = 0 THEN 0::double precision ELSE s."shCount" END), 'hex'),
                E'\n' ORDER BY convert_to(s.id, 'UTF8')
              ),
              'UTF8'
            )), 'hex') AS "bucketHash"
          FROM "Session" s
          WHERE NOT EXISTS (
            SELECT 1 FROM prov ip
            WHERE ip.entity = 'Session' AND ip."recordId" = s.id
          )
          GROUP BY s."tutorId"
          UNION ALL
          SELECT
            CASE WHEN a.type = 'EXTRA' THEN 'adjustment_extra' ELSE 'adjustment_deduction' END::text AS kind,
            a."tutorId" AS "ownerId",
            COUNT(*)::int AS cnt,
            COALESCE(SUM(CASE
              WHEN a.amount >= 0
                AND a.amount <> 'Infinity'::double precision
                AND a.amount <> 'NaN'::double precision
              THEN (a.amount::text)::numeric
              ELSE 0
            END), 0)::text AS "sumText",
            COALESCE(bool_or(
              a.amount < 0
              OR a.amount = 'NaN'::double precision
              OR a.amount = 'Infinity'::double precision
              OR a.amount = '-Infinity'::double precision
            ), false) AS "hasInvalid",
            encode(sha256(convert_to(
              string_agg(
                a.id || ':' || encode(float8send(CASE WHEN a.amount = 0 THEN 0::double precision ELSE a.amount END), 'hex'),
                E'\n' ORDER BY convert_to(a.id, 'UTF8')
              ),
              'UTF8'
            )), 'hex') AS "bucketHash"
          FROM "ServiceHourAdjustment" a
          WHERE NOT EXISTS (
            SELECT 1 FROM prov ip
            WHERE ip.entity = 'ServiceHourAdjustment' AND ip."recordId" = a.id
          )
          GROUP BY a."tutorId", a.type
          UNION ALL
          SELECT
            'patrol'::text AS kind,
            p."crewUserId" AS "ownerId",
            COUNT(*)::int AS cnt,
            COALESCE(SUM(CASE
              WHEN p.hours >= 0
                AND p.hours <> 'Infinity'::double precision
                AND p.hours <> 'NaN'::double precision
              THEN (p.hours::text)::numeric
              ELSE 0
            END), 0)::text AS "sumText",
            COALESCE(bool_or(
              p.hours < 0
              OR p.hours = 'NaN'::double precision
              OR p.hours = 'Infinity'::double precision
              OR p.hours = '-Infinity'::double precision
            ), false) AS "hasInvalid",
            encode(sha256(convert_to(
              string_agg(
                p.id || ':' || encode(float8send(CASE WHEN p.hours = 0 THEN 0::double precision ELSE p.hours END), 'hex'),
                E'\n' ORDER BY convert_to(p.id, 'UTF8')
              ),
              'UTF8'
            )), 'hex') AS "bucketHash"
          FROM "Patrol" p
          WHERE NOT EXISTS (
            SELECT 1 FROM prov ip
            WHERE ip.entity = 'Patrol' AND ip."recordId" = p.id
          )
          GROUP BY p."crewUserId"
          UNION ALL
          SELECT
            'archived'::text AS kind,
            ''::text AS "ownerId",
            COUNT(*)::int AS cnt,
            '0'::text AS "sumText",
            false AS "hasInvalid",
            COALESCE(encode(sha256(convert_to(
              string_agg(k, E'\n' ORDER BY convert_to(k, 'UTF8')),
              'UTF8'
            )), 'hex'), '') AS "bucketHash"
          FROM (
            SELECT 'session:' || s.id AS k
            FROM "Session" s
            JOIN prov ip ON ip.entity = 'Session' AND ip."recordId" = s.id
            UNION ALL
            SELECT 'adjustment:' || a.id AS k
            FROM "ServiceHourAdjustment" a
            JOIN prov ip ON ip.entity = 'ServiceHourAdjustment' AND ip."recordId" = a.id
            UNION ALL
            SELECT 'patrol:' || p.id AS k
            FROM "Patrol" p
            JOIN prov ip ON ip.entity = 'Patrol' AND ip."recordId" = p.id
          ) arch
        `
      : Promise.resolve(null),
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
  const userMap = new Map(users.map((user) => [user.id, user]));
  const tutorMap = new Map(tutors.map((tutor) => [tutor.id, tutor]));
  const {
    tutorKey,
    resolveBeneficiary: resolve,
    hasOwner,
  } = buildSchoolHoursOwnershipIndex(users, tutors);

  const ensurePerson = (
    people: Map<string, CurrentPerson>,
    componentTotals: Map<string, Record<(typeof keys)[number], Prisma.Decimal>>,
    kind: "user" | "tutor",
    ownerId: string,
    beneficiaryId: string,
  ) => {
    let person = people.get(beneficiaryId);
    if (!person) {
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
        earned: new ExactDecimal(0),
        extras: new ExactDecimal(0),
        deductions: new ExactDecimal(0),
        crew: new ExactDecimal(0),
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
    return person;
  };

  // Validate SQL aggregate response (real PG always emits the 'archived' row;
  // mock $queryRaw stubs return unrelated rows and cleanly fall through to ORM).
  // Also fall back to row-level ORM if any bucket contains an invalid value or
  // unresolvable owner so per-row blockers match identically.
  const archivedBucketRow = sqlBuckets?.find((row) => row.kind === "archived");
  if (sqlBuckets && archivedBucketRow) {
    const grouped: Record<
      AggregatedSourceBucketKind,
      AggregatedSourceBucketRow[]
    > = {
      session: [],
      adjustment_extra: [],
      adjustment_deduction: [],
      patrol: [],
    };
    let needsRawFallback = false;
    for (const row of sqlBuckets) {
      if (row.kind === "archived") continue;
      if (row.hasInvalid) {
        needsRawFallback = true;
        break;
      }
      const spec = BUCKET_KIND_SPEC[row.kind];
      const beneficiaryId =
        spec.ownerKind === "user"
          ? resolve(`user:${row.ownerId}`)
          : tutorKey(row.ownerId);
      if (!beneficiaryId) {
        needsRawFallback = true;
        break;
      }
      grouped[row.kind].push(row);
    }

    if (!needsRawFallback) {
      const people = new Map<string, CurrentPerson>();
      const componentTotals = new Map<
        string,
        Record<(typeof keys)[number], Prisma.Decimal>
      >();
      const bucketDigests: SourceBucketDigest[] = [];
      for (const bucketKind of BUCKET_KIND_ORDER) {
        const spec = BUCKET_KIND_SPEC[bucketKind];
        const rows = grouped[bucketKind];
        rows.sort((a, b) => compareUtf8(a.ownerId, b.ownerId));
        for (const row of rows) {
          const beneficiaryId =
            spec.ownerKind === "user"
              ? resolve(`user:${row.ownerId}`)!
              : tutorKey(row.ownerId)!;
          const person = ensurePerson(
            people,
            componentTotals,
            spec.ownerKind,
            row.ownerId,
            beneficiaryId,
          );
          const totals = componentTotals.get(beneficiaryId)!;
          totals[spec.component] = totals[spec.component].plus(
            new ExactDecimal(row.sumText),
          );
          const count = Number(row.cnt);
          person.sourceCount += count;
          bucketDigests.push({
            kind: bucketKind,
            ownerId: row.ownerId,
            beneficiaryId,
            count,
            bucketHash: row.bucketHash,
          });
        }
      }
      for (const person of people.values())
        for (const key of keys)
          person.components[key] = componentTotals
            .get(person.beneficiaryId)!
            [key].toNumber();
      return {
        people,
        sources: [] as Baseline["sources"],
        sourcesLoaded: false,
        sourcesDigest: digest(bucketDigests),
        archivedSourceCount: Number(archivedBucketRow.cnt),
        archivedSourcesDigest: archivedBucketRow.bucketHash,
        blockers: [] as Blocker[],
        resolve,
        tutorKey,
        hasOwner,
        userMap,
        tutorMap,
        importedSourceKeys,
      };
    }
  }

  // Full row path (used when `includeSources: true`, when `$queryRaw` is absent
  // or mocked, or when corrupt/unowned rows require exact per-row blockers).
  // Omit SQL `orderBy: { id: "asc" }` on Session so PG avoids sorting all rows;
  // rows are grouped and sorted deterministically by `(kind, UTF-8 ownerId, UTF-8 id)`.
  const [sessions, adjustments, patrols] = await Promise.all([
    db.session.findMany({
      select: { id: true, tutorId: true, shCount: true },
    }),
    db.serviceHourAdjustment.findMany({
      select: { id: true, tutorId: true, type: true, amount: true },
    }),
    db.patrol.findMany({
      select: { id: true, crewUserId: true, hours: true },
    }),
  ]);

  const archivedSourceKeys = new Set<string>();
  const archived = (entity: string, id: string, sourceKey: string) => {
    if (!importedKeys.has(`${entity}:${id}`)) return false;
    archivedSourceKeys.add(sourceKey);
    return true;
  };
  const blockers: Blocker[] = [];
  const rawBuckets: Record<
    AggregatedSourceBucketKind,
    Map<string, { id: string; key: string; value: number }[]>
  > = {
    session: new Map(),
    adjustment_extra: new Map(),
    adjustment_deduction: new Map(),
    patrol: new Map(),
  };

  function collectRow(
    bucketKind: AggregatedSourceBucketKind,
    ownerId: string,
    id: string,
    key: string,
    value: number,
  ) {
    const spec = BUCKET_KIND_SPEC[bucketKind];
    const beneficiaryId =
      spec.ownerKind === "user"
        ? resolve(`user:${ownerId}`)
        : tutorKey(ownerId);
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
    const bucketMap = rawBuckets[bucketKind];
    let list = bucketMap.get(ownerId);
    if (!list) {
      list = [];
      bucketMap.set(ownerId, list);
    }
    list.push({ id, key, value });
  }

  // Stored archive hours remain available in rosters/history. Importing evidence
  // alone never certifies new school credit, even for an already-reviewed owner.
  for (const row of sessions)
    if (!archived("Session", row.id, `session:${row.id}`))
      collectRow("session", row.tutorId, row.id, `session:${row.id}`, row.shCount);
  // Reconciliation IDs (meeting absences/interview awards) are logical source
  // keys, so delete/recreate with the same ID never becomes a second deduction.
  for (const row of adjustments)
    if (!archived("ServiceHourAdjustment", row.id, `adjustment:${row.id}`))
      collectRow(
        row.type === "EXTRA" ? "adjustment_extra" : "adjustment_deduction",
        row.tutorId,
        row.id,
        `adjustment:${row.id}`,
        row.amount,
      );
  for (const row of patrols)
    if (!archived("Patrol", row.id, `patrol:${row.id}`))
      collectRow("patrol", row.crewUserId, row.id, `patrol:${row.id}`, row.hours);

  const people = new Map<string, CurrentPerson>();
  const componentTotals = new Map<
    string,
    Record<(typeof keys)[number], Prisma.Decimal>
  >();
  const sources: Baseline["sources"] = [];
  const bucketDigests: SourceBucketDigest[] = [];

  for (const bucketKind of BUCKET_KIND_ORDER) {
    const spec = BUCKET_KIND_SPEC[bucketKind];
    const bucketMap = rawBuckets[bucketKind];
    const ownerIds = [...bucketMap.keys()].sort(compareUtf8);
    for (const ownerId of ownerIds) {
      const items = bucketMap.get(ownerId)!;
      items.sort((a, b) => compareUtf8(a.id, b.id));
      const beneficiaryId =
        spec.ownerKind === "user"
          ? resolve(`user:${ownerId}`)!
          : tutorKey(ownerId)!;
      const person = ensurePerson(
        people,
        componentTotals,
        spec.ownerKind,
        ownerId,
        beneficiaryId,
      );
      const totals = componentTotals.get(beneficiaryId)!;
      const hashLines: string[] = [];
      for (const item of items) {
        totals[spec.component] = totals[spec.component].plus(item.value);
        person.sourceCount++;
        hashLines.push(`${item.id}:${doubleHex(item.value)}`);
        sources.push({
          key: item.key,
          beneficiaryId,
          component: spec.component,
          value: item.value,
          ownerKind: spec.ownerKind,
          ownerId,
        });
      }
      bucketDigests.push({
        kind: bucketKind,
        ownerId,
        beneficiaryId,
        count: items.length,
        bucketHash: hashJoinedLines(hashLines),
      });
    }
  }
  for (const person of people.values())
    for (const key of keys)
      person.components[key] = componentTotals
        .get(person.beneficiaryId)!
        [key].toNumber();
  sources.sort((a, b) => compareSourceKeys(a.key, b.key));
  const archivedSourcesDigest = hashJoinedLines(
    [...archivedSourceKeys].sort(compareUtf8),
  );
  return {
    people,
    sources,
    sourcesLoaded: true,
    sourcesDigest: digest(bucketDigests),
    archivedSourceCount: archivedSourceKeys.size,
    archivedSourcesDigest,
    blockers,
    resolve,
    tutorKey,
    hasOwner,
    userMap,
    tutorMap,
    importedSourceKeys,
  };
}

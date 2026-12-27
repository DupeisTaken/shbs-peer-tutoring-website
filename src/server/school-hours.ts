import { createHash, randomUUID } from "node:crypto";
import { APP_TITLE } from "~/server/branding";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { Prisma, type SchoolHoursSchedule } from "../../generated/prisma";

// Match `PostingDecimal` (`school-hours-posting.ts`) so iterative row-by-row ORM
// accumulation and single-step PostgreSQL `numeric` aggregation produce bit-for-bit
// identical IEEE-754 `.toNumber()` values and `contentHash` digests.
const ExactDecimal = Prisma.Decimal.clone({ precision: 700 });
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
import { quantizeSchoolHours } from "./school-hours-posting";
import {
  publicSchoolHoursReport,
  schoolHoursCsv as publicSchoolHoursCsv,
} from "./school-hours-public";
import {
  SCHOOL_HOURS_KEYS,
  buildSchoolHoursOwnershipIndex,
  detectDuplicateSchoolAccountKeys,
  detectSchoolHoursIdentityCollapseConflict,
  emptySchoolHoursBaseline,
  emptySchoolHoursPeopleOnlyBaseline,
  foldSchoolHoursPreviousPeople,
  mergeSchoolHoursOpeningPeople,
  minusSchoolHoursDecimal,
  normalizeSchoolHoursAccountKey,
  parseSchoolHoursBaseline,
  parseSchoolHoursPeopleOnlyBaseline,
  resolveSchoolHoursConsumedOpeningIds,
  resolveSchoolHoursPersonBeneficiary,
  schoolHoursAccountKeyReconciliationSchema,
  schoolHoursBaselineSchema,
  schoolHoursPeopleOnlyBaselineSchema,
  schoolHoursPersonSchema,
  schoolHoursSourceSchema,
  sumSchoolHoursDecimal,
  sumSchoolHoursPreviousMonthAmount,
  validateSchoolHoursBaselineSources,
  zeroSchoolHoursComponents,
  type SchoolHoursAccountKeyReconciliation,
  type SchoolHoursBaseline,
  type SchoolHoursBaselinePerson,
  type SchoolHoursBaselineSource,
  type SchoolHoursBlocker,
  type SchoolHoursComponentKey,
  type SchoolHoursOwnershipIndex,
  type SchoolHoursOwnershipTutor,
  type SchoolHoursOwnershipUser,
  type SchoolHoursPeopleOnlyBaseline,
} from "./school-hours/accounting";

export {
  SCHOOL_HOURS_KEYS,
  buildSchoolHoursOwnershipIndex,
  detectDuplicateSchoolAccountKeys,
  detectSchoolHoursIdentityCollapseConflict,
  emptySchoolHoursBaseline,
  emptySchoolHoursPeopleOnlyBaseline,
  foldSchoolHoursPreviousPeople,
  mergeSchoolHoursOpeningPeople,
  minusSchoolHoursDecimal,
  normalizeSchoolHoursAccountKey,
  parseSchoolHoursBaseline,
  parseSchoolHoursPeopleOnlyBaseline,
  resolveSchoolHoursConsumedOpeningIds,
  resolveSchoolHoursPersonBeneficiary,
  schoolHoursAccountKeyReconciliationSchema,
  schoolHoursBaselineSchema,
  schoolHoursPeopleOnlyBaselineSchema,
  schoolHoursPersonSchema,
  schoolHoursSettingsInput,
  schoolHoursSnapshotSchema,
  schoolHoursSourceSchema,
  sumSchoolHoursDecimal,
  sumSchoolHoursPreviousMonthAmount,
  validateSchoolHoursBaselineSources,
  zeroSchoolHoursComponents,
  type SchoolHoursAccountKeyReconciliation,
  type SchoolHoursBaseline,
  type SchoolHoursBaselinePerson,
  type SchoolHoursBaselineSource,
  type SchoolHoursBlocker,
  type SchoolHoursComponentKey,
  type SchoolHoursOwnershipIndex,
  type SchoolHoursOwnershipTutor,
  type SchoolHoursOwnershipUser,
  type SchoolHoursPeopleOnlyBaseline,
};
export const schoolHoursLock = "school-hours-chain";
export const schoolHoursCategory = "school_hours";
const keys = SCHOOL_HOURS_KEYS;
const zero = zeroSchoolHoursComponents;
const sum = sumSchoolHoursDecimal;
const minus = minusSchoolHoursDecimal;
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sourceKeyCollator = new Intl.Collator();
const compareSourceKeys = (a: string, b: string) =>
  sourceKeyCollator.compare(a, b);
const doubleHexBuf = Buffer.allocUnsafe(8);
function doubleHex(value: number): string {
  doubleHexBuf.writeDoubleBE(value === 0 ? 0 : value, 0);
  return doubleHexBuf.toString("hex");
}
function compareUtf8(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca >= 0x80 || cb >= 0x80) {
      return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
    }
    if (ca !== cb) return ca - cb;
  }
  return a.length - b.length;
}
function hashJoinedLines(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return createHash("sha256").update(lines.join("\n"), "utf8").digest("hex");
}
const conflict = () =>
  new TRPCError({
    code: "CONFLICT",
    message: "The school report changed. Reload and review it again.",
  });
const invalid = (message: string) =>
  new TRPCError({ code: "BAD_REQUEST", message });
type Blocker = SchoolHoursBlocker;
type PeopleOnlyBaseline = SchoolHoursPeopleOnlyBaseline;
type Baseline = SchoolHoursBaseline;
type Person = SchoolHoursBaselinePerson;
const emptyPeopleOnlyBaseline = emptySchoolHoursPeopleOnlyBaseline;
const parsePeopleOnlyBaseline = parseSchoolHoursPeopleOnlyBaseline;
const emptyBaseline = emptySchoolHoursBaseline;
const parseBaseline = parseSchoolHoursBaseline;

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
  let opening: PeopleOnlyBaseline | null = null;
  let headId: string | null = null;
  let committed: PeopleOnlyBaseline = emptyPeopleOnlyBaseline();

  if (typeof rawQuery === "function") {
    const [row] = await db.$queryRaw<
      {
        hasSchedule?: boolean;
        headReportId: string | null;
        openingBaseline: unknown;
        headId: string | null;
        sourceBaseline: unknown;
      }[]
    >`
      SELECT
        (s."id" IS NOT NULL) AS "hasSchedule",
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
      FROM (VALUES ('program')) AS target(id)
      LEFT JOIN "SchoolHoursSchedule" s ON s."id" = target.id
      LEFT JOIN "SchoolHoursReport" r ON r."id" = s."headReportId"
    `;
    const validRow =
      row !== undefined &&
      typeof row === "object" &&
      row !== null &&
      "headReportId" in row &&
      "openingBaseline" in row &&
      "headId" in row &&
      "sourceBaseline" in row;
    if (validRow) {
      if (row.hasSchedule === false) return null;
      opening = parsePeopleOnlyBaseline(row.openingBaseline);
      if (!row.headReportId && opening.people.length === 0) return null;
      headId = row.headId;
      committed =
        row.headId != null
          ? parsePeopleOnlyBaseline(row.sourceBaseline)
          : emptyPeopleOnlyBaseline();
    }
  }
  if (!opening) {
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

  // Scope User/Tutor reads to only identities reachable from the candidate
  // collapse targets and baseline people/provenance instead of scanning the
  // entire User and Tutor tables.
  const seedUserIds = new Set<string>(params.userIds ?? []);
  const seedTutorIds = new Set<string>(params.tutorIds ?? []);
  for (const person of [...committed.people, ...opening.people]) {
    if (person.beneficiaryId.startsWith("user:")) {
      seedUserIds.add(person.beneficiaryId.slice(5));
    } else if (person.beneficiaryId.startsWith("tutor:")) {
      seedTutorIds.add(person.beneficiaryId.slice(6));
    }
    for (const uid of person.provenanceUserIds) seedUserIds.add(uid);
    for (const tid of person.provenanceTutorIds) seedTutorIds.add(tid);
  }
  const userOrClauses: Prisma.UserWhereInput[] = [];
  if (seedUserIds.size > 0) userOrClauses.push({ id: { in: [...seedUserIds] } });
  if (seedTutorIds.size > 0)
    userOrClauses.push({ tutorId: { in: [...seedTutorIds] } });

  const [initialUsers, tutors] = await Promise.all([
    userOrClauses.length > 0
      ? db.user.findMany({
          where: { OR: userOrClauses },
          select: { id: true, tutorId: true, mergedIntoId: true },
        })
      : Promise.resolve([]),
    seedTutorIds.size > 0
      ? db.tutor.findMany({
          where: { id: { in: [...seedTutorIds] } },
          select: { id: true, retainedOwner: { select: { userId: true } } },
        })
      : Promise.resolve([]),
  ]);
  const usersById = new Map(initialUsers.map((user) => [user.id, user]));
  const attemptedUserIds = new Set<string>(seedUserIds);
  for (const user of initialUsers) attemptedUserIds.add(user.id);
  const collectMissingUserIds = () => {
    const missing: string[] = [];
    for (const tutor of tutors) {
      const uid = tutor.retainedOwner?.userId;
      if (uid && !attemptedUserIds.has(uid)) {
        attemptedUserIds.add(uid);
        missing.push(uid);
      }
    }
    for (const user of usersById.values()) {
      if (user.mergedIntoId && !attemptedUserIds.has(user.mergedIntoId)) {
        attemptedUserIds.add(user.mergedIntoId);
        missing.push(user.mergedIntoId);
      }
    }
    return missing;
  };
  for (
    let missing = collectMissingUserIds();
    missing.length > 0;
    missing = collectMissingUserIds()
  ) {
    const extraUsers = await db.user.findMany({
      where: { id: { in: missing } },
      select: { id: true, tutorId: true, mergedIntoId: true },
    });
    for (const user of extraUsers) {
      usersById.set(user.id, user);
      attemptedUserIds.add(user.id);
    }
  }
  const users = [...usersById.values()];
  const { resolveBeneficiary: resolve } = buildSchoolHoursOwnershipIndex(
    users,
    tutors,
  );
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
async function collect(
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

async function accounting(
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

export async function schoolHoursBaselinePreview(db: DomainDb) {
  return snapshotTransaction(db, async (tx) => {
    const result = await accounting(tx, { includeSources: false });
    return {
      contentHash: result.contentHash,
      baselineVersion: result.config?.baselineVersion ?? 0,
      headReportId: result.head?.id ?? null,
      participants: result.participants,
      blockers: result.blockers,
      archivedSourceCount: result.current.archivedSourceCount,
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
    const result = await accounting(tx, { includeSources: true });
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
    ].sort((left, right) => compareSourceKeys(left.key, right.key));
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
      select: { id: true },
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
    const result = await accounting(tx, { includeSources: false });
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
    ].sort((a, b) => compareSourceKeys(a.beneficiaryId, b.beneficiaryId));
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
      select: { id: true },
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

const schoolHoursConfigSelect = {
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
} as const;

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
    const result = await accounting(db, { includeSources: false });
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
      select: schoolHoursConfigSelect,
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
      select: schoolHoursConfigSelect,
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

async function preview(
  db: DomainDb,
  month: string,
  options?: { includeSources?: boolean },
) {
  const state = await accounting(db, options);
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

  // Pre-index headSnapshot.rows and each prior edition by resolved beneficiary
  // in O(P * E) so per-participant assembly is O(1) instead of O(P^2 * E).
  type HeadSnapshotRow = SchoolHoursSnapshot["rows"][number];
  const headRowByDirectId = new Map<string, HeadSnapshotRow>();
  const headRowByResolvedId = new Map<string, HeadSnapshotRow>();
  const headRowsByResolvedId = new Map<string, HeadSnapshotRow[]>();
  if (headSnapshot) {
    for (const row of headSnapshot.rows) {
      if (!headRowByDirectId.has(row.beneficiaryId)) {
        headRowByDirectId.set(row.beneficiaryId, row);
      }
      const resolved = state.current.resolve(row.beneficiaryId);
      if (!resolved) continue;
      if (!headRowByResolvedId.has(resolved)) {
        headRowByResolvedId.set(resolved, row);
      }
      let list = headRowsByResolvedId.get(resolved);
      if (!list) {
        list = [];
        headRowsByResolvedId.set(resolved, list);
      }
      list.push(row);
    }
  }
  const priorEditionAmounts = priorEditions.map((edition) => {
    const byBeneficiary = new Map<string, number[]>();
    for (const row of edition.snapshot.rows) {
      const resolved = state.current.resolve(row.beneficiaryId);
      if (!resolved) continue;
      let amounts = byBeneficiary.get(resolved);
      if (!amounts) {
        amounts = [];
        byBeneficiary.set(resolved, amounts);
      }
      amounts.push(row.monthAmount);
    }
    return { revision: edition.revision, byBeneficiary };
  });

  const rows = state.participants.map((participant) => {
    const live = state.current.people.get(participant.beneficiaryId);
    const frozenName = (
      headRowByDirectId.get(participant.beneficiaryId) ??
      headRowByResolvedId.get(participant.beneficiaryId)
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
    const oldRow = headRowsByResolvedId.get(participant.beneficiaryId);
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
    const editionCorrections = priorEditionAmounts.map((edition) => {
      const amounts = edition.byBeneficiary.get(participant.beneficiaryId);
      const amount = amounts?.length ? sum(...amounts) : 0;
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
    sourcesDigest: state.current.sourcesDigest,
    archivedSourcesDigest: state.current.archivedSourcesDigest,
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
    const result = await preview(tx, month, { includeSources: false });
    return {
      ...result.snapshot,
      generatedAt: result.generatedAt,
      configVersion: result.configVersion,
      baselineVersion: result.baselineVersion,
      expectedHeadId: result.expectedHeadId,
      contentHash: result.contentHash,
      blockers: result.blockers,
      email: result.email,
      archivedSourceCount: result.state.current.archivedSourceCount,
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
    select: { revision: true },
  });
  if (result.supersedesId) {
    await tx.schoolHoursReport.update({
      where: { id: result.supersedesId },
      data: { supersededById: id },
      select: { id: true },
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
    select: { id: true },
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
      select: {
        enabled: true,
        version: true,
        baselineVersion: true,
        headReportId: true,
        timeZone: true,
        recipientEmails: true,
      },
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
          select: { id: true },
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
      select: { id: true },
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
    const [report, config] = await Promise.all([
      tx.schoolHoursReport.findUnique({
        where: { id },
        select: { linkRevokedAt: true, supersededById: true },
      }),
      tx.schoolHoursSchedule.findUnique({
        where: { id: "program" },
        select: { enabled: true, recipientEmails: true },
      }),
    ]);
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
    const report = await tx.schoolHoursReport.findUnique({
      where: { id },
      select: {
        linkVersion: true,
        supersededById: true,
        linkRevokedAt: true,
      },
    });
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
      select: { id: true },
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

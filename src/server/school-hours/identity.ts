import type { Prisma } from "../../../generated/prisma";
import type { DomainDb } from "../transactions";
import {
  buildSchoolHoursOwnershipIndex,
  detectSchoolHoursIdentityCollapseConflict,
  resolveSchoolHoursConsumedOpeningIds,
} from "./accounting";
import {
  emptyPeopleOnlyBaseline,
  parsePeopleOnlyBaseline,
  type PeopleOnlyBaseline,
} from "./shared";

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

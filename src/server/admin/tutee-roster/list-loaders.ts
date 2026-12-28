import {
  Prisma,
  type AcademicStatus,
  type Quarter,
  type SignupSource,
  type TuteeStatus,
} from "../../../../generated/prisma";
import { legacyAcademicRecordId } from "~/lib/historical-academics";
import { legacySignupDeclineView } from "~/lib/legacy-signup-decline";
import type { getActivePeriodOrNull } from "~/server/period";
import type { getSignupSettingsBundle } from "~/server/program/signup-fields";
import type { DomainDb } from "~/server/transactions";

type ActivePeriod = Awaited<ReturnType<typeof getActivePeriodOrNull>>;
type SignupBundle = Awaited<ReturnType<typeof getSignupSettingsBundle>> | null;

type RemovedTuteeRow = {
  tutee: {
    id: string;
    englishName: string;
    email: string | null;
    phone: string | null;
  };
};

type TuteeInvalidityEntry = {
  tuteeId: string;
  invalidReason: string | null;
  invalidatedAt: Date | null;
  invalidatedById: string | null;
  invalidatedByName: string | null;
  invalidityVersion: number;
};

type CorrectedAcademicRow = {
  id: string;
  tuteeId: string | null;
  rawGrade: string | null;
  schoolYear: string | null;
  academicallyGraduated: boolean;
  corrections: { rawGrade: string | null; schoolYear: string | null }[];
};

type RawTuteeListRow = {
  id: string;
  personId: string | null;
  historyIdentityRevision: number;
  signupSource: SignupSource;
  intakeTermId: string | null;
  signupSubmittedAt: Date | null;
  englishName: string;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  legacyName: string | null;
  alternativeNames: string | null;
  email: string | null;
  phone: string | null;
  preferredContact: string | null;
  gradeLevel: string | null;
  academicallyGraduated: boolean;
  notes: string | null;
  status: TuteeStatus;
  firstChoiceId: string | null;
  secondChoiceId: string | null;
  signedRulebook: boolean;
  signatureName: string | null;
  signedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  userId: string | null;
  userName: string | null;
  userAlternativeNames: string | null;
  userProfileVersion: number | null;
  userUsername: string | null;
  userEmail: string | null;
  userEmailVerifiedAt: Date | null;
  apUserId: string | null;
  apStatus: AcademicStatus | null;
  apGradeLevel: number | null;
  apRawGrade: string | null;
  apSchoolYear: string | null;
  apConfirmedAt: Date | null;
  apReconfirmRequired: boolean | null;
  s1Id: string | null;
  s1Name: string | null;
  s2Id: string | null;
  s2Name: string | null;
  termSchoolYear: string | null;
  termQuarter: Quarter | null;
  invTuteeId: string | null;
  invalidReason: string | null;
  invalidatedAt: Date | null;
  invalidatedById: string | null;
  invalidatedByName: string | null;
  invalidityVersion: number | null;
  lsdTuteeId: string | null;
  lsdTermId: string | null;
  lsdResolvedAt: Date | null;
  lsdResolvedById: string | null;
  lsdResolvedByName: string | null;
  lsdIntakeSnapshot: unknown;
};

type TuteeListEntry = {
  id: string;
  personId: string | null;
  historyIdentityRevision: number;
  signupSource: SignupSource;
  intakeTermId: string | null;
  signupSubmittedAt: Date | null;
  englishName: string;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  legacyName: string | null;
  alternativeNames: string | null;
  email: string | null;
  phone: string | null;
  preferredContact: string | null;
  gradeLevel: string | null;
  academicallyGraduated: boolean;
  notes: string | null;
  status: TuteeStatus;
  firstChoiceId: string | null;
  secondChoiceId: string | null;
  signedRulebook: boolean;
  signatureName: string | null;
  signedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  user: {
    id: string;
    name: string | null;
    alternativeNames: string | null;
    profileVersion: number;
    academicProfile: {
      userId: string;
      status: AcademicStatus;
      gradeLevel: number | null;
      rawGrade: string | null;
      schoolYear: string | null;
      confirmedAt: Date | null;
      reconfirmRequired: boolean;
    } | null;
    username: string | null;
    email: string;
    emailVerifiedAt: Date | null;
  } | null;
  firstChoice: { id: string; name: string } | null;
  secondChoice: { id: string; name: string } | null;
  availabilities: {
    tuteeId: string;
    slotId: string;
    slot: {
      id: string;
      label: string;
      dayOfWeek: number;
      startMin: number;
      endMin: number;
    };
  }[];
};

type LoadedTuteeList = {
  tutees: TuteeListEntry[];
  periods: Map<string, { schoolYear: string; quarter: Quarter }>;
  invaliditiesByTutee: Map<string, TuteeInvalidityEntry>;
  declinesByTutee: Map<string, ReturnType<typeof legacySignupDeclineView>>;
  removed: RemovedTuteeRow[];
  signupBundle: SignupBundle;
  correctedAcademics: CorrectedAcademicRow[];
};

type TuteeLoaderParams = {
  isViewer: boolean;
  scope: "current" | "all";
  active: ActivePeriod;
  removedPromise: Promise<RemovedTuteeRow[]>;
  signupBundlePromise: Promise<SignupBundle>;
};

export async function loadTuteeListLiveSql(
  db: DomainDb,
  params: TuteeLoaderParams,
): Promise<LoadedTuteeList> {
  const { isViewer, scope, active, removedPromise, signupBundlePromise } =
    params;
  const periods = new Map<string, { schoolYear: string; quarter: Quarter }>();
  const invaliditiesByTutee = new Map<string, TuteeInvalidityEntry>();
  const declinesByTutee = new Map<
    string,
    ReturnType<typeof legacySignupDeclineView>
  >();

  const currentWhereSql =
    scope === "current"
      ? active
        ? Prisma.sql`WHERE t.status <> 'INACTIVE'::"TuteeStatus" AND (t."intakeTermId" IS NULL OR t."intakeTermId" = ${active.termId})`
        : Prisma.sql`WHERE t.status <> 'INACTIVE'::"TuteeStatus" AND t."intakeTermId" IS NULL`
      : Prisma.empty;
  // Decision snapshots include private intake and ownership evidence. Observers
  // receive no property or query for this management-only retained lifecycle.
  const declineSelectSql = isViewer
    ? Prisma.sql`
        NULL::text AS "lsdTuteeId",
        NULL::text AS "lsdTermId",
        NULL::timestamp AS "lsdResolvedAt",
        NULL::text AS "lsdResolvedById",
        NULL::text AS "lsdResolvedByName",
        NULL::jsonb AS "lsdIntakeSnapshot"
      `
    : Prisma.sql`
        lsd."tuteeId" AS "lsdTuteeId",
        lsd."termId" AS "lsdTermId",
        lsd."resolvedAt" AS "lsdResolvedAt",
        lsd."resolvedById" AS "lsdResolvedById",
        lsd."resolvedByName" AS "lsdResolvedByName",
        lsd."intakeSnapshot" AS "lsdIntakeSnapshot"
      `;
  const declineJoinSql = isViewer
    ? Prisma.empty
    : Prisma.sql`LEFT JOIN "LegacySignupDecline" lsd ON lsd."tuteeId" = t.id`;

  const tuteeQuery = Prisma.sql`
    SELECT
      t.id,
      t."personId",
      t."historyIdentityRevision",
      t."signupSource"::text AS "signupSource",
      t."intakeTermId",
      t."signupSubmittedAt",
      t."englishName",
      t."firstName",
      t."lastName",
      t."preferredName",
      t."legacyName",
      t."alternativeNames",
      t.email,
      t.phone,
      t."preferredContact",
      t."gradeLevel",
      t."academicallyGraduated",
      t.notes,
      t.status::text AS status,
      t."firstChoiceId",
      t."secondChoiceId",
      t."signedRulebook",
      t."signatureName",
      t."signedAt",
      t."createdAt",
      t."updatedAt",
      u.id AS "userId",
      u.name AS "userName",
      u."alternativeNames" AS "userAlternativeNames",
      u."profileVersion" AS "userProfileVersion",
      u.username AS "userUsername",
      u.email AS "userEmail",
      u."emailVerifiedAt" AS "userEmailVerifiedAt",
      ap."userId" AS "apUserId",
      ap.status::text AS "apStatus",
      ap."gradeLevel" AS "apGradeLevel",
      ap."rawGrade" AS "apRawGrade",
      ap."schoolYear" AS "apSchoolYear",
      ap."confirmedAt" AS "apConfirmedAt",
      ap."reconfirmRequired" AS "apReconfirmRequired",
      s1.id AS "s1Id",
      s1.name AS "s1Name",
      s2.id AS "s2Id",
      s2.name AS "s2Name",
      tm."schoolYear" AS "termSchoolYear",
      tm.quarter::text AS "termQuarter",
      inv."tuteeId" AS "invTuteeId",
      inv."invalidReason",
      inv."invalidatedAt",
      inv."invalidatedById",
      inv."invalidatedByName",
      inv."invalidityVersion",
      ${declineSelectSql}
    FROM "Tutee" t
    LEFT JOIN "User" u ON u."studentId" = t.id
    LEFT JOIN "AcademicProfile" ap ON ap."userId" = u.id
    LEFT JOIN "Subject" s1 ON s1.id = t."firstChoiceId"
    LEFT JOIN "Subject" s2 ON s2.id = t."secondChoiceId"
    LEFT JOIN "Term" tm ON tm.id = t."intakeTermId"
    LEFT JOIN "TuteeRequestInvalidity" inv ON inv."tuteeId" = t.id
    ${declineJoinSql}
    ${currentWhereSql}
    ORDER BY t.status ASC, t."englishName" ASC
  `;
  const availQuery =
    scope === "current"
      ? Prisma.sql`
          SELECT ta."tuteeId", ta."slotId"
          FROM "TuteeAvailability" ta
          JOIN "Tutee" t ON t.id = ta."tuteeId"
          ${currentWhereSql}
        `
      : null;

  const [
    rawTutees,
    rawAvailabilities,
    slots,
    removed,
    signupBundle,
    allHistoricalAcademics,
  ] = await Promise.all([
    db.$queryRaw<RawTuteeListRow[]>(tuteeQuery),
    availQuery
      ? db.$queryRaw<{ tuteeId: string; slotId: string }[]>(availQuery)
      : db.tuteeAvailability.findMany({
          select: { tuteeId: true, slotId: true },
        }),
    db.timeSlot.findMany({
      select: {
        id: true,
        label: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
      },
    }),
    removedPromise,
    signupBundlePromise,
    scope === "all"
      ? db.historicalAcademicRecord.findMany({
          where: { tuteeId: { not: null } },
          select: {
            id: true,
            tuteeId: true,
            rawGrade: true,
            schoolYear: true,
            academicallyGraduated: true,
            corrections: {
              orderBy: { revision: "desc" },
              take: 1,
              select: { rawGrade: true, schoolYear: true },
            },
          },
        })
      : Promise.resolve(null),
  ]);

  const slotById = new Map(slots.map((slot) => [slot.id, slot]));
  const availsByTutee = new Map<string, TuteeListEntry["availabilities"]>();
  for (const avail of rawAvailabilities) {
    const slot = slotById.get(avail.slotId);
    if (!slot) continue;
    let list = availsByTutee.get(avail.tuteeId);
    if (!list) {
      list = [];
      availsByTutee.set(avail.tuteeId, list);
    }
    list.push({ tuteeId: avail.tuteeId, slotId: avail.slotId, slot });
  }

  const tutees: TuteeListEntry[] = rawTutees.map((r) => {
    if (r.intakeTermId && r.termSchoolYear && r.termQuarter) {
      periods.set(r.intakeTermId, {
        schoolYear: r.termSchoolYear,
        quarter: r.termQuarter,
      });
    }
    if (r.invTuteeId !== null) {
      invaliditiesByTutee.set(r.id, {
        tuteeId: r.invTuteeId,
        invalidReason: r.invalidReason,
        invalidatedAt: r.invalidatedAt,
        invalidatedById: r.invalidatedById,
        invalidatedByName: r.invalidatedByName,
        invalidityVersion: r.invalidityVersion ?? 0,
      });
    }
    if (!isViewer && r.lsdTuteeId !== null) {
      declinesByTutee.set(
        r.id,
        legacySignupDeclineView({
          termId: r.lsdTermId!,
          resolvedAt: r.lsdResolvedAt!,
          resolvedById: r.lsdResolvedById!,
          resolvedByName: r.lsdResolvedByName,
          intakeSnapshot: r.lsdIntakeSnapshot,
        }),
      );
    }
    return {
      id: r.id,
      personId: r.personId,
      historyIdentityRevision: r.historyIdentityRevision,
      signupSource: r.signupSource,
      intakeTermId: r.intakeTermId,
      signupSubmittedAt: r.signupSubmittedAt,
      englishName: r.englishName,
      firstName: r.firstName,
      lastName: r.lastName,
      preferredName: r.preferredName,
      legacyName: r.legacyName,
      alternativeNames: r.alternativeNames,
      email: r.email,
      phone: r.phone,
      preferredContact: r.preferredContact,
      gradeLevel: r.gradeLevel,
      academicallyGraduated: r.academicallyGraduated,
      notes: r.notes,
      status: r.status,
      firstChoiceId: r.firstChoiceId,
      secondChoiceId: r.secondChoiceId,
      signedRulebook: r.signedRulebook,
      signatureName: r.signatureName,
      signedAt: r.signedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      user:
        r.userId !== null
          ? {
              id: r.userId,
              name: r.userName,
              alternativeNames: r.userAlternativeNames,
              profileVersion: r.userProfileVersion ?? 0,
              academicProfile:
                r.apUserId !== null
                  ? {
                      userId: r.apUserId,
                      status: r.apStatus!,
                      gradeLevel: r.apGradeLevel,
                      rawGrade: r.apRawGrade,
                      schoolYear: r.apSchoolYear,
                      confirmedAt: r.apConfirmedAt,
                      reconfirmRequired: r.apReconfirmRequired ?? true,
                    }
                  : null,
              username: r.userUsername,
              email: r.userEmail!,
              emailVerifiedAt: r.userEmailVerifiedAt,
            }
          : null,
      firstChoice:
        r.s1Id !== null ? { id: r.s1Id, name: r.s1Name! } : null,
      secondChoice:
        r.s2Id !== null ? { id: r.s2Id, name: r.s2Name! } : null,
      availabilities: availsByTutee.get(r.id) ?? [],
    };
  });

  const correctedAcademics =
    allHistoricalAcademics !== null
      ? allHistoricalAcademics.filter(
          (row) =>
            row.tuteeId !== null &&
            row.id === legacyAcademicRecordId("TUTEE", row.tuteeId),
        )
      : [];

  return {
    tutees,
    periods,
    invaliditiesByTutee,
    declinesByTutee,
    removed,
    signupBundle,
    correctedAcademics,
  };
}

export async function loadTuteeListOrm(
  db: DomainDb,
  params: TuteeLoaderParams,
): Promise<LoadedTuteeList> {
  const { isViewer, scope, active, removedPromise, signupBundlePromise } =
    params;
  const periods = new Map<string, { schoolYear: string; quarter: Quarter }>();
  const invaliditiesByTutee = new Map<string, TuteeInvalidityEntry>();
  const declinesByTutee = new Map<
    string,
    ReturnType<typeof legacySignupDeclineView>
  >();

  const [tutees, removed, signupBundle] = await Promise.all([
    db.tutee.findMany({
      where:
        scope === "current"
          ? {
              status: { not: "INACTIVE" },
              ...(active
                ? {
                    OR: [
                      { intakeTermId: null },
                      { intakeTermId: active.termId },
                    ],
                  }
                : { intakeTermId: null }),
            }
          : undefined,
      orderBy: [{ status: "asc" }, { englishName: "asc" }],
      include: {
        user: {
          select: {
            id: true,
            name: true,
            alternativeNames: true,
            profileVersion: true,
            academicProfile: true,
            username: true,
            email: true,
            emailVerifiedAt: true,
          },
        },
        firstChoice: { select: { id: true, name: true } },
        secondChoice: { select: { id: true, name: true } },
        availabilities: {
          include: {
            slot: {
              select: {
                id: true,
                label: true,
                dayOfWeek: true,
                startMin: true,
                endMin: true,
              },
            },
          },
        },
      },
    }),
    removedPromise,
    signupBundlePromise,
  ]);

  const tuteeIds = tutees.map((row) => row.id);
  const intakeTermIds = [
    ...new Set(
      tutees.flatMap((row) => (row.intakeTermId ? [row.intakeTermId] : [])),
    ),
  ];
  const [enrollmentTerms, correctedAcademics, invalidities, declines] =
    await Promise.all([
      intakeTermIds.length
        ? db.term.findMany({
            where: { id: { in: intakeTermIds } },
            select: { id: true, schoolYear: true, quarter: true },
          })
        : Promise.resolve([]),
      tuteeIds.length
        ? db.historicalAcademicRecord.findMany({
            where: {
              id: {
                in: tuteeIds.map((id) => legacyAcademicRecordId("TUTEE", id)),
              },
            },
            select: {
              id: true,
              tuteeId: true,
              rawGrade: true,
              schoolYear: true,
              academicallyGraduated: true,
              corrections: {
                orderBy: { revision: "desc" },
                take: 1,
                select: { rawGrade: true, schoolYear: true },
              },
            },
          })
        : Promise.resolve([]),
      // Legacy public signup review is not part of participant-facing roster scalars.
      tuteeIds.length
        ? db.tuteeRequestInvalidity.findMany({
            where: { tuteeId: { in: tuteeIds } },
          })
        : Promise.resolve([]),
      // Decision snapshots include private intake and ownership evidence. Observers
      // receive no property or query for this management-only retained lifecycle.
      isViewer || !tuteeIds.length
        ? Promise.resolve([])
        : db.legacySignupDecline.findMany({
            where: { tuteeId: { in: tuteeIds } },
          }),
    ]);
  for (const { id, ...period } of enrollmentTerms) {
    periods.set(id, period);
  }
  for (const row of invalidities) {
    invaliditiesByTutee.set(row.tuteeId, row);
  }
  for (const row of declines) {
    declinesByTutee.set(row.tuteeId, legacySignupDeclineView(row));
  }

  return {
    tutees,
    periods,
    invaliditiesByTutee,
    declinesByTutee,
    removed,
    signupBundle,
    correctedAcademics,
  };
}

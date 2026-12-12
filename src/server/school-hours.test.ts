import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import {
  previewSchoolHours,
  schoolHoursBaselinePreview,
  sumSchoolHoursPreviousMonthAmount,
  validateSchoolHoursBaselineSources,
  type SchoolHoursBaselineSource,
} from "./school-hours";

const ZERO_COMPONENTS = { earned: 0, extras: 0, deductions: 0, crew: 0 };

function makeNameParts(firstName: string, lastName: string) {
  return {
    firstName,
    lastName,
    preferredName: null,
    alternativeNames: null,
    legacyName: `${firstName} ${lastName}`,
    confirmed: true,
  };
}

function makeSnapshotRow(params: {
  beneficiaryId: string;
  exportName: string;
  schoolAccountKey: string;
  monthAmount: number;
  previousMonthAmount: number | null;
  previousEditionAmount?: number | null;
}) {
  const [firstName = "Test", lastName = "User"] = params.exportName.split(" ");
  return {
    beneficiaryId: params.beneficiaryId,
    exportName: params.exportName,
    schoolAccountKey: params.schoolAccountKey,
    nameParts: makeNameParts(firstName, lastName),
    current: { earned: params.monthAmount, extras: 0, deductions: 0, crew: 0 },
    previous: ZERO_COMPONENTS,
    change: { earned: params.monthAmount, extras: 0, deductions: 0, crew: 0 },
    tutoringChange: params.monthAmount,
    crewChange: 0,
    hoursToAdd: params.monthAmount,
    carryInHours: "0",
    carryOutHours: "0",
    monthAmount: params.monthAmount,
    previousEditionAmount: params.previousEditionAmount ?? null,
    previousMonthAmount: params.previousMonthAmount,
    monthComparison:
      params.previousMonthAmount === null
        ? null
        : params.monthAmount - params.previousMonthAmount,
    unchanged: false,
    priorEditions: [],
  };
}

function makeMockDb(params: {
  users?: {
    id: string;
    name: string;
    firstName?: string | null;
    lastName?: string | null;
    tutorId?: string | null;
    mergedIntoId?: string | null;
  }[];
  tutors?: {
    id: string;
    englishName: string;
    firstName?: string | null;
    lastName?: string | null;
    nameFieldsConfirmed?: boolean;
    retainedOwner?: { userId: string } | null;
  }[];
  sessions?: { id: string; tutorId: string; shCount: number }[];
  adjustments?: { id: string; tutorId: string; type: string; amount: number }[];
  patrols?: { id: string; crewUserId: string; hours: number }[];
  openingBaseline?: unknown;
  headReport?: {
    id: string;
    month: string;
    revision: number;
    sourceBaseline: unknown;
    snapshot: unknown;
  } | null;
  priorEditions?: { revision: number; snapshot: unknown }[];
}) {
  const schedule = {
    id: "program",
    enabled: true,
    timeZone: "Asia/Shanghai",
    recipientEmails: ["school@example.edu"],
    recipientLabels: {},
    dateOverrides: {},
    version: 1,
    nextMonth: "2025-11",
    nextDueAt: new Date("2025-11-30T15:59:59.000Z"),
    headReportId: params.headReport?.id ?? null,
    openingBaseline: params.openingBaseline ?? null,
    openingReviewedAt: new Date("2025-09-01T00:00:00.000Z"),
    lastGenerationError: null,
  };

  return {
    schoolHoursSchedule: {
      findUnique: vi.fn(async () => schedule),
    },
    schoolHoursReport: {
      findUniqueOrThrow: vi.fn(async () => params.headReport),
      findMany: vi.fn(
        async () =>
          params.priorEditions ??
          (params.headReport
            ? [
                {
                  revision: params.headReport.revision,
                  snapshot: params.headReport.snapshot,
                },
              ]
            : []),
      ),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({ id: "program", timeZone: "Asia/Shanghai" })),
    },
    user: {
      findMany: vi.fn(async () =>
        (params.users ?? []).map((u) => ({
          id: u.id,
          firstName: u.firstName ?? u.name.split(" ")[0] ?? null,
          lastName: u.lastName ?? u.name.split(" ")[1] ?? null,
          preferredName: null,
          alternativeNames: null,
          legacyName: u.name,
          name: u.name,
          tutorId: u.tutorId ?? null,
          mergedIntoId: u.mergedIntoId ?? null,
        })),
      ),
    },
    tutor: {
      findMany: vi.fn(async () =>
        (params.tutors ?? []).map((t) => ({
          id: t.id,
          firstName: t.firstName ?? t.englishName.split(" ")[0] ?? null,
          lastName: t.lastName ?? t.englishName.split(" ")[1] ?? null,
          preferredName: null,
          alternativeNames: null,
          legacyName: t.englishName,
          englishName: t.englishName,
          nameFieldsConfirmed: t.nameFieldsConfirmed ?? true,
          retainedOwner: t.retainedOwner ?? null,
        })),
      ),
    },
    session: { findMany: vi.fn(async () => params.sessions ?? []) },
    serviceHourAdjustment: {
      findMany: vi.fn(async () => params.adjustments ?? []),
    },
    patrol: { findMany: vi.fn(async () => params.patrols ?? []) },
    importedRecordProvenance: { findMany: vi.fn(async () => []) },
  } as unknown as DomainDb;
}

describe("validateSchoolHoursBaselineSources (#1039)", () => {
  const makeSource = (
    overrides: Partial<SchoolHoursBaselineSource> & { key: string },
  ): SchoolHoursBaselineSource => ({
    beneficiaryId: "user:u1",
    component: "earned",
    value: 1,
    ownerKind: "tutor",
    ownerId: "t1",
    ...overrides,
  });

  it("checks unconsumed opening sources when committed sources exist and emits SOURCE_OWNER_CHANGED / OWNER_MISSING", () => {
    const blockers = validateSchoolHoursBaselineSources({
      committedSources: [makeSource({ key: "session:committed-1", beneficiaryId: "user:u1", ownerId: "t1" })],
      openingSources: [
        makeSource({ key: "session:consumed", beneficiaryId: "user:u1", ownerId: "t1" }),
        makeSource({ key: "session:moved", beneficiaryId: "user:u2", ownerId: "t2" }),
        makeSource({ key: "session:gone-owner", beneficiaryId: "user:u3", ownerId: "t3" }),
        makeSource({ key: "session:gone-keep-owner", beneficiaryId: "user:u4", ownerId: "t4" }),
      ],
      consumedOpeningIds: new Set(["user:u1"]),
      currentSources: [
        makeSource({ key: "session:committed-1", beneficiaryId: "user:u1", ownerId: "t1" }),
        makeSource({ key: "session:moved", beneficiaryId: "user:u9", ownerId: "t9" }),
      ],
      resolveBeneficiary: (id) => id,
      hasOwner: (_kind, ownerId) => ownerId !== "t3",
    });

    expect(blockers.map((b) => [b.code, b.beneficiaryId])).toEqual([
      ["SOURCE_OWNER_CHANGED", "user:u9"],
      ["OWNER_MISSING", "user:u3"],
    ]);
  });

  it("allows valid retirement/merge of an unconsumed opening owner into a committed survivor without false blockers", () => {
    const blockers = validateSchoolHoursBaselineSources({
      committedSources: [
        makeSource({ key: "session:s1", beneficiaryId: "user:survivor", ownerId: "t-survivor" }),
      ],
      openingSources: [
        makeSource({ key: "session:s2", beneficiaryId: "user:retired", ownerId: "t-retired" }),
      ],
      consumedOpeningIds: new Set(["user:survivor"]),
      currentSources: [
        makeSource({ key: "session:s1", beneficiaryId: "user:survivor", ownerId: "t-survivor" }),
        makeSource({ key: "session:s2", beneficiaryId: "user:survivor", ownerId: "t-retired" }),
      ],
      resolveBeneficiary: (id) => (id === "user:retired" ? "user:survivor" : id),
      hasOwner: () => true,
    });
    expect(blockers).toEqual([]);
  });

  it("deduplicates overlapping keys committed-first without duplicate blockers", () => {
    const blockers = validateSchoolHoursBaselineSources({
      committedSources: [
        makeSource({ key: "session:dup", beneficiaryId: "user:u1", ownerId: "t1" }),
      ],
      openingSources: [
        makeSource({ key: "session:dup", beneficiaryId: "user:u2", ownerId: "t2" }),
      ],
      consumedOpeningIds: new Set(),
      currentSources: [
        makeSource({ key: "session:dup", beneficiaryId: "user:u9", ownerId: "t9" }),
      ],
      resolveBeneficiary: (id) => id,
      hasOwner: () => true,
    });
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatchObject({
      code: "SOURCE_OWNER_CHANGED",
      beneficiaryId: "user:u9",
    });
  });

  it("validates all opening sources when no head report exists (committedSources empty)", () => {
    const blockers = validateSchoolHoursBaselineSources({
      committedSources: [],
      openingSources: [
        makeSource({ key: "session:init-1", beneficiaryId: "user:u1", ownerId: "t1" }),
      ],
      consumedOpeningIds: new Set(),
      currentSources: [
        makeSource({ key: "session:init-1", beneficiaryId: "user:u2", ownerId: "t2" }),
      ],
      resolveBeneficiary: (id) => id,
      hasOwner: () => true,
    });
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatchObject({
      code: "SOURCE_OWNER_CHANGED",
      beneficiaryId: "user:u2",
    });
  });
});

describe("sumSchoolHoursPreviousMonthAmount (#1039)", () => {
  it("sums non-null values with exact Decimal arithmetic and returns null only when all are null/empty", () => {
    expect(sumSchoolHoursPreviousMonthAmount(undefined)).toBeNull();
    expect(sumSchoolHoursPreviousMonthAmount([])).toBeNull();
    expect(
      sumSchoolHoursPreviousMonthAmount([
        { previousMonthAmount: null },
        { previousMonthAmount: null },
      ]),
    ).toBeNull();
    expect(
      sumSchoolHoursPreviousMonthAmount([
        { previousMonthAmount: 0.1 },
        { previousMonthAmount: 0.2 },
      ]),
    ).toBe(0.3);
    expect(
      sumSchoolHoursPreviousMonthAmount([
        { previousMonthAmount: null },
        { previousMonthAmount: 3.5 },
      ]),
    ).toBe(3.5);
    expect(
      sumSchoolHoursPreviousMonthAmount([
        { previousMonthAmount: null },
        { previousMonthAmount: 0 },
      ]),
    ).toBe(0);
  });
});

describe("schoolHoursBaselinePreview & previewSchoolHours end-to-end (#1039)", () => {
  it("emits SOURCE_OWNER_CHANGED and OWNER_MISSING for unconsumed opening sources after a head report exists", async () => {
    const db = makeMockDb({
      users: [
        { id: "u1", name: "Alice One", tutorId: "t1" },
        { id: "u2", name: "Bob Two", tutorId: "t2" },
        { id: "u3", name: "Carol Three", tutorId: null },
        { id: "u9", name: "Dave Nine", tutorId: "t9" },
      ],
      tutors: [
        { id: "t1", englishName: "Alice One" },
        { id: "t2", englishName: "Bob Two" },
        // t3 was deleted together with session:u3 while user u3 still exists
        { id: "t9", englishName: "Dave Nine" },
      ],
      sessions: [
        { id: "s1", tutorId: "t1", shCount: 2 },
        // s2 moved from t2 (u2) to t9 (u9)
        { id: "s2", tutorId: "t9", shCount: 1 },
      ],
      headReport: {
        id: "rep-1",
        month: "2025-09",
        revision: 1,
        sourceBaseline: {
          people: [
            {
              beneficiaryId: "user:u1",
              schoolAccountKey: "S1",
              components: { earned: 2, extras: 0, deductions: 0, crew: 0 },
              carryHours: "0",
              provenanceUserIds: ["u1"],
              provenanceTutorIds: ["t1"],
            },
          ],
          sources: [
            {
              key: "session:s1",
              beneficiaryId: "user:u1",
              component: "earned",
              value: 2,
              ownerKind: "tutor",
              ownerId: "t1",
            },
          ],
          consumedOpeningIds: ["user:u1"],
        },
        snapshot: {
          schemaVersion: 1,
          month: "2025-09",
          revision: 1,
          generatedAt: "2025-10-01T00:00:00.000Z",
          timeZone: "Asia/Shanghai",
          predecessorId: null,
          supersedesId: null,
          includeStatistics: false,
          rows: [
            makeSnapshotRow({
              beneficiaryId: "user:u1",
              exportName: "Alice One",
              schoolAccountKey: "S1",
              monthAmount: 2,
              previousMonthAmount: null,
            }),
          ],
          totals: {
            people: 1,
            tutoringChange: 2,
            crewChange: 0,
            hoursToAdd: 2,
            monthAmount: 2,
          },
        },
      },
      openingBaseline: {
        people: [
          {
            beneficiaryId: "user:u1",
            schoolAccountKey: "S1",
            components: { earned: 1, extras: 0, deductions: 0, crew: 0 },
            carryHours: "0",
            provenanceUserIds: ["u1"],
            provenanceTutorIds: ["t1"],
          },
          {
            beneficiaryId: "user:u2",
            schoolAccountKey: "S2",
            components: { earned: 1, extras: 0, deductions: 0, crew: 0 },
            carryHours: "0",
            provenanceUserIds: ["u2"],
            provenanceTutorIds: ["t2"],
          },
          {
            beneficiaryId: "user:u3",
            schoolAccountKey: "S3",
            components: { earned: 1, extras: 0, deductions: 0, crew: 0 },
            carryHours: "0",
            provenanceUserIds: ["u3"],
            provenanceTutorIds: ["t3"],
          },
        ],
        sources: [
          {
            key: "session:s2",
            beneficiaryId: "user:u2",
            component: "earned",
            value: 1,
            ownerKind: "tutor",
            ownerId: "t2",
          },
          {
            key: "session:s3",
            beneficiaryId: "user:u3",
            component: "earned",
            value: 1,
            ownerKind: "tutor",
            ownerId: "t3",
          },
        ],
      },
    });

    const preview = await schoolHoursBaselinePreview(db);
    expect(preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "SOURCE_OWNER_CHANGED",
          beneficiaryId: "user:u9",
        }),
        expect.objectContaining({
          code: "OWNER_MISSING",
          beneficiaryId: "user:u3",
        }),
      ]),
    );
  });

  it("sums previousMonthAmount across merged rows on same-month revision regardless of head row order", async () => {
    const buildPreview = async (
      rowOrder: "retired-first" | "survivor-first",
      prevA: number | null,
      prevB: number | null,
    ) => {
      const survivorRow = makeSnapshotRow({
        beneficiaryId: "user:u-survivor",
        exportName: "Survivor Name",
        schoolAccountKey: "S-MERGED",
        monthAmount: 2,
        previousMonthAmount: prevA,
      });
      const retiredRow = makeSnapshotRow({
        beneficiaryId: "user:u-retired",
        exportName: "Retired Name",
        schoolAccountKey: "S-MERGED",
        monthAmount: 1,
        previousMonthAmount: prevB,
      });
      const rows =
        rowOrder === "retired-first"
          ? [retiredRow, survivorRow]
          : [survivorRow, retiredRow];

      const headSnapshot = {
        schemaVersion: 1,
        month: "2025-10",
        revision: 1,
        generatedAt: "2025-10-20T00:00:00.000Z",
        timeZone: "Asia/Shanghai",
        predecessorId: null,
        supersedesId: null,
        includeStatistics: false,
        rows,
        totals: {
          people: 2,
          tutoringChange: 3,
          crewChange: 0,
          hoursToAdd: 3,
          monthAmount: 3,
        },
      };

      const db = makeMockDb({
        users: [
          { id: "u-survivor", name: "Survivor Name", tutorId: "t-survivor" },
          {
            id: "u-retired",
            name: "Retired Name",
            tutorId: "t-retired",
            mergedIntoId: "u-survivor",
          },
        ],
        tutors: [
          { id: "t-survivor", englishName: "Survivor Name" },
          { id: "t-retired", englishName: "Retired Name" },
        ],
        sessions: [
          { id: "s1", tutorId: "t-survivor", shCount: 2.5 },
          { id: "s2", tutorId: "t-retired", shCount: 1 },
        ],
        headReport: {
          id: "rep-oct-1",
          month: "2025-10",
          revision: 1,
          sourceBaseline: {
            people: [
              {
                beneficiaryId: "user:u-survivor",
                schoolAccountKey: "S-MERGED",
                components: { earned: 2, extras: 0, deductions: 0, crew: 0 },
                carryHours: "0",
                provenanceUserIds: ["u-survivor"],
                provenanceTutorIds: ["t-survivor"],
              },
              {
                beneficiaryId: "user:u-retired",
                schoolAccountKey: "S-MERGED",
                components: { earned: 1, extras: 0, deductions: 0, crew: 0 },
                carryHours: "0",
                provenanceUserIds: ["u-retired"],
                provenanceTutorIds: ["t-retired"],
              },
            ],
            sources: [
              {
                key: "session:s1",
                beneficiaryId: "user:u-survivor",
                component: "earned",
                value: 2,
                ownerKind: "tutor",
                ownerId: "t-survivor",
              },
              {
                key: "session:s2",
                beneficiaryId: "user:u-retired",
                component: "earned",
                value: 1,
                ownerKind: "tutor",
                ownerId: "t-retired",
              },
            ],
            consumedOpeningIds: ["user:u-survivor", "user:u-retired"],
          },
          snapshot: headSnapshot,
        },
        openingBaseline: { people: [], sources: [] },
      });
      return previewSchoolHours(db, "2025-10");
    };

    const bothNonNullA = await buildPreview("retired-first", 0.1, 0.2);
    const bothNonNullB = await buildPreview("survivor-first", 0.1, 0.2);
    expect(bothNonNullA.rows[0]).toMatchObject({
      beneficiaryId: "user:u-survivor",
      monthAmount: 3.5,
      previousMonthAmount: 0.3,
      monthComparison: 3.2,
    });
    expect(bothNonNullB.rows[0]).toEqual(bothNonNullA.rows[0]);

    const firstNullSecondNonNull = await buildPreview("retired-first", 3.5, null);
    expect(firstNullSecondNonNull.rows[0]).toMatchObject({
      monthAmount: 3.5,
      previousMonthAmount: 3.5,
      monthComparison: 0,
    });

    const firstNullSecondZero = await buildPreview("retired-first", 0, null);
    expect(firstNullSecondZero.rows[0]).toMatchObject({
      monthAmount: 3.5,
      previousMonthAmount: 0,
      monthComparison: 3.5,
    });

    const bothNull = await buildPreview("retired-first", null, null);
    expect(bothNull.rows[0]).toMatchObject({
      monthAmount: 3.5,
      previousMonthAmount: null,
      monthComparison: null,
    });
  });
});

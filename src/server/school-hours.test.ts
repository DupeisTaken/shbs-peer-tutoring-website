import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import {
  mergeSchoolHoursOpeningPeople,
  previewSchoolHours,
  resolveSchoolHoursConsumedOpeningIds,
  resolveSchoolHoursPersonBeneficiary,
  reviewSchoolHoursBaseline,
  schoolHoursBaselinePreview,
  sumSchoolHoursPreviousMonthAmount,
  validateSchoolHoursBaselineSources,
  type SchoolHoursBaselinePerson,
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
  baselineVersion?: number;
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
    baselineVersion: params.baselineVersion ?? 0,
    nextMonth: "2025-11",
    nextDueAt: new Date("2025-11-30T15:59:59.000Z"),
    headReportId: params.headReport?.id ?? null,
    openingBaseline: params.openingBaseline ?? null,
    openingReviewedAt: new Date("2025-09-01T00:00:00.000Z"),
    lastGenerationError: null,
  };

  const mock = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => [{ id: "admin-1" }]),
    schoolHoursSchedule: {
      findUnique: vi.fn(async () => schedule),
      upsert: vi.fn(
        async (args: {
          update: {
            openingBaseline: unknown;
            baselineVersion: number;
            openingReviewedAt: Date;
          };
        }) => {
          schedule.openingBaseline = args.update.openingBaseline ?? null;
          schedule.baselineVersion = args.update.baselineVersion;
          schedule.openingReviewedAt = args.update.openingReviewedAt;
          return schedule;
        },
      ),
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
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
    user: {
      findUnique: vi.fn(async () => ({
        role: "HEAD",
        name: "Head Admin",
        username: "head",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      })),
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
    _schedule: schedule,
  };
  return mock as unknown as DomainDb & { _schedule: typeof schedule };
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

describe("canonical opening.people replacement & legacy consumedOpeningIds (#1304)", () => {
  const makePerson = (
    overrides: Partial<SchoolHoursBaselinePerson> & {
      beneficiaryId: string;
      schoolAccountKey: string;
    },
  ): SchoolHoursBaselinePerson => ({
    components: { earned: 2, extras: 0, deductions: 0, crew: 0 },
    carryHours: "0",
    provenanceUserIds: [],
    provenanceTutorIds: [],
    ...overrides,
  });

  it("resolveSchoolHoursPersonBeneficiary uses direct resolution first, then unique live user provenance", () => {
    const resolve = (id: string) =>
      id === "tutor:t1"
        ? "user:u1"
        : id === "user:u-old"
          ? "user:u1"
          : id === "user:u1"
            ? "user:u1"
            : id === "user:u2"
              ? "user:u2"
              : null;

    expect(
      resolveSchoolHoursPersonBeneficiary(
        { beneficiaryId: "tutor:t1", provenanceUserIds: [] },
        resolve,
      ),
    ).toBe("user:u1");
    expect(
      resolveSchoolHoursPersonBeneficiary(
        { beneficiaryId: "tutor:deleted", provenanceUserIds: ["u-old", "u1"] },
        resolve,
      ),
    ).toBe("user:u1");
    expect(
      resolveSchoolHoursPersonBeneficiary(
        { beneficiaryId: "tutor:deleted", provenanceUserIds: ["u1", "u2"] },
        resolve,
      ),
    ).toBeNull();
    expect(
      resolveSchoolHoursPersonBeneficiary(
        { beneficiaryId: "tutor:deleted", provenanceUserIds: ["u-gone"] },
        resolve,
      ),
    ).toBeNull();
  });

  it("mergeSchoolHoursOpeningPeople replaces linked tutors, merged users, and deleted-tutor provenance entries while preserving unreviewed entries", () => {
    const resolve = (id: string) =>
      id === "tutor:t1" || id === "user:u-old" || id === "user:u1"
        ? "user:u1"
        : id === "tutor:t2"
          ? "tutor:t2"
          : null;

    const merged = mergeSchoolHoursOpeningPeople({
      existingPeople: [
        makePerson({
          beneficiaryId: "tutor:t1",
          schoolAccountKey: "S1",
          provenanceTutorIds: ["t1"],
        }),
        makePerson({
          beneficiaryId: "user:u-old",
          schoolAccountKey: "S1-OLD",
          provenanceUserIds: ["u-old"],
        }),
        makePerson({
          beneficiaryId: "tutor:t-deleted",
          schoolAccountKey: "S1-DEL",
          provenanceUserIds: ["u1"],
          provenanceTutorIds: ["t-deleted"],
        }),
        makePerson({
          beneficiaryId: "tutor:t2",
          schoolAccountKey: "S2",
          provenanceTutorIds: ["t2"],
        }),
        makePerson({
          beneficiaryId: "user:u-missing",
          schoolAccountKey: "S-GONE",
          provenanceUserIds: ["u-missing"],
        }),
      ],
      reviewedPeople: [
        makePerson({
          beneficiaryId: "user:u1",
          schoolAccountKey: "S1",
          components: { earned: 5, extras: 0, deductions: 0, crew: 1 },
          provenanceUserIds: ["u1", "u-old"],
          provenanceTutorIds: ["t1"],
        }),
      ],
      resolveBeneficiary: resolve,
    });

    expect(merged.people.map((p) => p.beneficiaryId)).toEqual([
      "tutor:t2",
      "user:u-missing",
      "user:u1",
    ]);
    expect(merged.people.find((p) => p.beneficiaryId === "user:u1")).toMatchObject({
      schoolAccountKey: "S1",
      components: { earned: 5, extras: 0, deductions: 0, crew: 1 },
    });
    expect([...merged.supersededOpeningIds].sort()).toEqual([
      "tutor:t-deleted",
      "tutor:t1",
      "user:u-old",
    ]);
  });

  it("resolveSchoolHoursConsumedOpeningIds honors explicit consumedOpeningIds verbatim and handles legacy committed snapshots without swallowing post-commit merges", () => {
    const resolve = (id: string) =>
      id === "tutor:t1" ||
      id === "user:u-old" ||
      id === "user:u-tutor-only" ||
      id === "user:u-no-src" ||
      id === "user:u-post-merge" ||
      id === "user:u1"
        ? "user:u1"
        : id;

    // Explicit consumedOpeningIds is preserved verbatim
    const explicit = resolveSchoolHoursConsumedOpeningIds({
      committed: {
        people: [
          makePerson({
            beneficiaryId: "user:u1",
            schoolAccountKey: "S1",
            provenanceUserIds: ["u1"],
            provenanceTutorIds: ["t1"],
          }),
        ],
        consumedOpeningIds: ["user:u1"],
      },
      openingPeople: [
        makePerson({
          beneficiaryId: "tutor:t1",
          schoolAccountKey: "S1",
          provenanceTutorIds: ["t1"],
        }),
      ],
      resolveBeneficiary: resolve,
    });
    expect([...explicit]).toEqual(["user:u1"]);

    // Legacy snapshot (no consumedOpeningIds) consumes pre-commit linked/merged entries
    // while keeping a post-commit independent participant with distinct schoolAccountKey.
    const legacy = resolveSchoolHoursConsumedOpeningIds({
      committed: {
        people: [
          makePerson({
            beneficiaryId: "user:u1",
            schoolAccountKey: "S1",
            provenanceUserIds: ["u1", "u-old"],
            provenanceTutorIds: ["t1", "t-old"],
          }),
        ],
      },
      openingPeople: [
        makePerson({
          beneficiaryId: "tutor:t1",
          schoolAccountKey: "S1",
          provenanceTutorIds: ["t1"],
        }),
        makePerson({
          beneficiaryId: "user:u-old",
          schoolAccountKey: "S1",
          provenanceUserIds: ["u-old"],
        }),
        makePerson({
          beneficiaryId: "user:u-tutor-only",
          schoolAccountKey: "S1",
          provenanceUserIds: ["u-tutor-only"],
          provenanceTutorIds: ["t-old"],
        }),
        makePerson({
          beneficiaryId: "user:u-no-src",
          schoolAccountKey: "S1",
          provenanceUserIds: ["u-no-src"],
        }),
        makePerson({
          beneficiaryId: "user:u-post-merge",
          schoolAccountKey: "S-DISTINCT-POST-COMMIT",
          provenanceUserIds: ["u-post-merge"],
        }),
      ],
      resolveBeneficiary: resolve,
    });

    expect(legacy.has("tutor:t1")).toBe(true);
    expect(legacy.has("user:u-old")).toBe(true);
    expect(legacy.has("user:u-tutor-only")).toBe(true);
    expect(legacy.has("user:u-no-src")).toBe(true);
    expect(legacy.has("user:u-post-merge")).toBe(false);
  });

  it("reviewSchoolHoursBaseline cleanly replaces tutor:T1 after linking to user:U1 with same or updated schoolAccountKey", async () => {
    const users: {
      id: string;
      name: string;
      tutorId?: string | null;
      mergedIntoId?: string | null;
    }[] = [];
    const db = makeMockDb({
      users,
      tutors: [
        { id: "t1", englishName: "Alice Tutor" },
        { id: "t2", englishName: "Bob Tutor" },
      ],
      sessions: [
        { id: "s1", tutorId: "t1", shCount: 5 },
        { id: "s2", tutorId: "t2", shCount: 3 },
      ],
      openingBaseline: { people: [], sources: [] },
    });

    // Step 1: Review unlinked tutors t1 and t2.
    const initial = await schoolHoursBaselinePreview(db);
    await reviewSchoolHoursBaseline(
      db,
      {
        expectedContentHash: initial.contentHash,
        expectedBaselineVersion: initial.baselineVersion,
        acknowledged: true,
        reason: "Initial unlinked opening review",
        participants: [
          {
            beneficiaryId: "tutor:t1",
            schoolAccountKey: "SCHOOL-A",
            earned: 4,
            extras: 0,
            deductions: 0,
            crew: 0,
            reviewed: true,
          },
          {
            beneficiaryId: "tutor:t2",
            schoolAccountKey: "SCHOOL-B",
            earned: 1,
            extras: 0,
            deductions: 0,
            crew: 0,
            reviewed: true,
          },
        ],
      },
      "admin-1",
    );

    // Step 2: Link tutor t1 to user u1.
    users.push({ id: "u1", name: "Alice User", tutorId: "t1" });

    // Step 3: Re-review user:u1 keeping the SAME schoolAccountKey ("SCHOOL-A").
    const afterLink = await schoolHoursBaselinePreview(db);
    expect(afterLink.blockers).toEqual([]);
    await reviewSchoolHoursBaseline(
      db,
      {
        expectedContentHash: afterLink.contentHash,
        expectedBaselineVersion: afterLink.baselineVersion,
        acknowledged: true,
        reason: "Update opening hours with same school identifier after tutor linking",
        participants: [
          {
            beneficiaryId: "user:u1",
            schoolAccountKey: "SCHOOL-A",
            earned: 3,
            extras: 0,
            deductions: 0,
            crew: 0,
            reviewed: true,
          },
        ],
      },
      "admin-1",
    );

    const savedSameKey = db._schedule.openingBaseline as {
      people: SchoolHoursBaselinePerson[];
      sources: SchoolHoursBaselineSource[];
    };
    expect(savedSameKey.people.map((p) => p.beneficiaryId)).toEqual([
      "tutor:t2",
      "user:u1",
    ]);
    expect(
      savedSameKey.people.find((p) => p.beneficiaryId === "user:u1"),
    ).toMatchObject({
      schoolAccountKey: "SCHOOL-A",
      components: { earned: 3, extras: 0, deductions: 0, crew: 0 },
    });

    // Step 4: Restore raw tutor:t1 entry and re-review user:u1 with an UPDATED schoolAccountKey.
    savedSameKey.people = [
      makePerson({
        beneficiaryId: "tutor:t1",
        schoolAccountKey: "SCHOOL-A",
        components: { earned: 4, extras: 0, deductions: 0, crew: 0 },
        provenanceTutorIds: ["t1"],
      }),
      ...savedSameKey.people.filter((p) => p.beneficiaryId !== "user:u1"),
    ];
    const beforeUpdatedKey = await schoolHoursBaselinePreview(db);
    await reviewSchoolHoursBaseline(
      db,
      {
        expectedContentHash: beforeUpdatedKey.contentHash,
        expectedBaselineVersion: beforeUpdatedKey.baselineVersion,
        acknowledged: true,
        reason: "Update opening baseline with new school identifier after linking",
        participants: [
          {
            beneficiaryId: "user:u1",
            schoolAccountKey: "SCHOOL-A-NEW",
            earned: 4,
            extras: 0,
            deductions: 0,
            crew: 0,
            reviewed: true,
          },
        ],
      },
      "admin-1",
    );

    const afterUpdatedKey = await schoolHoursBaselinePreview(db);
    expect(afterUpdatedKey.blockers).toEqual([]);
    expect(
      afterUpdatedKey.participants.find((p) => p.beneficiaryId === "user:u1"),
    ).toMatchObject({
      schoolAccountKey: "SCHOOL-A-NEW",
      alreadyReported: { earned: 4, extras: 0, deductions: 0, crew: 0 },
    });

    const reportPreview = await previewSchoolHours(db, "2025-10");
    expect(reportPreview.blockers).toEqual([]);
    expect(
      reportPreview.rows.find((r) => r.beneficiaryId === "user:u1"),
    ).toMatchObject({
      previous: { earned: 4, extras: 0, deductions: 0, crew: 0 },
      hoursToAdd: 1,
    });
  });

  it("reviewSchoolHoursBaseline collapses merged user:U_old and user:U1 into one entry and clears ACCOUNT_MAPPING_CONFLICT", async () => {
    const users = [
      { id: "u-old", name: "Alice Old", mergedIntoId: null as string | null },
      { id: "u1", name: "Alice New", mergedIntoId: null as string | null },
      { id: "u2", name: "Bob Other", mergedIntoId: null as string | null },
    ];
    const db = makeMockDb({
      users,
      patrols: [
        { id: "p1", crewUserId: "u-old", hours: 2 },
        { id: "p2", crewUserId: "u1", hours: 3 },
        { id: "p3", crewUserId: "u2", hours: 1 },
      ],
      openingBaseline: { people: [], sources: [] },
    });

    const initial = await schoolHoursBaselinePreview(db);
    await reviewSchoolHoursBaseline(
      db,
      {
        expectedContentHash: initial.contentHash,
        expectedBaselineVersion: initial.baselineVersion,
        acknowledged: true,
        reason: "Initial review before merge",
        participants: [
          {
            beneficiaryId: "user:u-old",
            schoolAccountKey: "KEY-OLD",
            earned: 0,
            extras: 0,
            deductions: 0,
            crew: 1,
            reviewed: true,
          },
          {
            beneficiaryId: "user:u1",
            schoolAccountKey: "KEY-NEW",
            earned: 0,
            extras: 0,
            deductions: 0,
            crew: 2,
            reviewed: true,
          },
          {
            beneficiaryId: "user:u2",
            schoolAccountKey: "KEY-BOB",
            earned: 0,
            extras: 0,
            deductions: 0,
            crew: 0,
            reviewed: true,
          },
        ],
      },
      "admin-1",
    );

    // Merge u-old into u1; distinct opening keys now trigger ACCOUNT_MAPPING_CONFLICT.
    users[0]!.mergedIntoId = "u1";
    const conflicted = await schoolHoursBaselinePreview(db);
    expect(conflicted.blockers).toContainEqual(
      expect.objectContaining({
        code: "ACCOUNT_MAPPING_CONFLICT",
        beneficiaryId: "user:u1",
      }),
    );

    // Reconcile user:u1 via reviewSchoolHoursBaseline (even reusing KEY-OLD).
    await reviewSchoolHoursBaseline(
      db,
      {
        expectedContentHash: conflicted.contentHash,
        expectedBaselineVersion: conflicted.baselineVersion,
        acknowledged: true,
        reason: "Reconcile merged accounts under one school identifier",
        participants: [
          {
            beneficiaryId: "user:u1",
            schoolAccountKey: "KEY-OLD",
            earned: 0,
            extras: 0,
            deductions: 0,
            crew: 3,
            reviewed: true,
          },
        ],
      },
      "admin-1",
    );

    const reconciled = await schoolHoursBaselinePreview(db);
    expect(reconciled.blockers).toEqual([]);
    expect(
      reconciled.participants.find((p) => p.beneficiaryId === "user:u1"),
    ).toMatchObject({
      schoolAccountKey: "KEY-OLD",
      alreadyReported: { earned: 0, extras: 0, deductions: 0, crew: 3 },
      current: { earned: 0, extras: 0, deductions: 0, crew: 5 },
    });

    // Attempting to reuse Bob's independent schoolAccountKey is still rejected.
    await expect(
      reviewSchoolHoursBaseline(
        db,
        {
          expectedContentHash: reconciled.contentHash,
          expectedBaselineVersion: reconciled.baselineVersion,
          acknowledged: true,
          reason: "Duplicate independent key must fail",
          participants: [
            {
              beneficiaryId: "user:u1",
              schoolAccountKey: "KEY-BOB",
              earned: 0,
              extras: 0,
              deductions: 0,
              crew: 3,
              reviewed: true,
            },
          ],
        },
        "admin-1",
      ),
    ).rejects.toThrow("Each independent participant needs a distinct school identifier.");
  });

  it("handles legacy committed snapshots predating consumedOpeningIds without doubling linked opening balances", async () => {
    const db = makeMockDb({
      users: [
        { id: "u1", name: "Alice Linked", tutorId: "t1" },
        { id: "u-post", name: "Post Commit", mergedIntoId: "u1" },
      ],
      tutors: [{ id: "t1", englishName: "Alice Linked" }],
      sessions: [{ id: "s1", tutorId: "t1", shCount: 5 }],
      patrols: [{ id: "p-post", crewUserId: "u-post", hours: 2 }],
      openingBaseline: {
        people: [
          makePerson({
            beneficiaryId: "tutor:t1",
            schoolAccountKey: "S1",
            components: { earned: 5, extras: 0, deductions: 0, crew: 0 },
            provenanceTutorIds: ["t1"],
          }),
          makePerson({
            beneficiaryId: "user:u-post",
            schoolAccountKey: "S-POST",
            components: { earned: 0, extras: 0, deductions: 0, crew: 2 },
            provenanceUserIds: ["u-post"],
          }),
        ],
        sources: [
          {
            key: "session:s1",
            beneficiaryId: "tutor:t1",
            component: "earned",
            value: 5,
            ownerKind: "tutor",
            ownerId: "t1",
          },
          {
            key: "patrol:p-post",
            beneficiaryId: "user:u-post",
            component: "crew",
            value: 2,
            ownerKind: "user",
            ownerId: "u-post",
          },
        ],
      },
      headReport: {
        id: "rep-legacy",
        month: "2025-09",
        revision: 1,
        sourceBaseline: {
          // Legacy snapshot: no consumedOpeningIds field!
          people: [
            makePerson({
              beneficiaryId: "user:u1",
              schoolAccountKey: "S1",
              components: { earned: 5, extras: 0, deductions: 0, crew: 0 },
              provenanceUserIds: ["u1"],
              provenanceTutorIds: ["t1"],
            }),
          ],
          sources: [
            {
              key: "session:s1",
              beneficiaryId: "user:u1",
              component: "earned",
              value: 5,
              ownerKind: "tutor",
              ownerId: "t1",
            },
          ],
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
              exportName: "Alice Linked",
              schoolAccountKey: "S1",
              monthAmount: 0,
              previousMonthAmount: null,
            }),
          ],
          totals: {
            people: 1,
            tutoringChange: 0,
            crewChange: 0,
            hoursToAdd: 0,
            monthAmount: 0,
          },
        },
      },
    });

    const next = await previewSchoolHours(db, "2025-10");
    // tutor:t1's opening earned=5 was already consumed by user:u1 (NOT doubled to 10!),
    // while user:u-post's post-commit crew=2 is preserved (NOT dropped) and raises ACCOUNT_MAPPING_CONFLICT.
    expect(next.rows[0]).toMatchObject({
      beneficiaryId: "user:u1",
      previous: { earned: 5, extras: 0, deductions: 0, crew: 2 },
      current: { earned: 5, extras: 0, deductions: 0, crew: 2 },
      hoursToAdd: 0,
    });
    expect(next.blockers).toEqual([
      expect.objectContaining({
        code: "ACCOUNT_MAPPING_CONFLICT",
        beneficiaryId: "user:u1",
      }),
    ]);
  });

  it("after a head report exists, still blocks overwriting committed participants while allowing updates to uncommitted linked opening entries", async () => {
    const users = [
      { id: "u1", name: "Alice Committed", tutorId: "t1" },
      { id: "u2", name: "Bob Uncommitted", tutorId: null as string | null },
    ];
    const db = makeMockDb({
      users,
      tutors: [
        { id: "t1", englishName: "Alice Committed" },
        { id: "t2", englishName: "Bob Uncommitted" },
      ],
      sessions: [
        { id: "s1", tutorId: "t1", shCount: 5 },
        { id: "s2", tutorId: "t2", shCount: 3 },
      ],
      openingBaseline: {
        people: [
          makePerson({
            beneficiaryId: "tutor:t1",
            schoolAccountKey: "S1",
            components: { earned: 5, extras: 0, deductions: 0, crew: 0 },
            provenanceTutorIds: ["t1"],
          }),
          makePerson({
            beneficiaryId: "tutor:t2",
            schoolAccountKey: "S2",
            components: { earned: 2, extras: 0, deductions: 0, crew: 0 },
            provenanceTutorIds: ["t2"],
          }),
        ],
        sources: [
          {
            key: "session:s2",
            beneficiaryId: "tutor:t2",
            component: "earned",
            value: 3,
            ownerKind: "tutor",
            ownerId: "t2",
          },
        ],
      },
      headReport: {
        id: "rep-1",
        month: "2025-09",
        revision: 1,
        sourceBaseline: {
          people: [
            makePerson({
              beneficiaryId: "tutor:t1",
              schoolAccountKey: "S1",
              components: { earned: 5, extras: 0, deductions: 0, crew: 0 },
              provenanceTutorIds: ["t1"],
            }),
          ],
          sources: [
            {
              key: "session:s1",
              beneficiaryId: "tutor:t1",
              component: "earned",
              value: 5,
              ownerKind: "tutor",
              ownerId: "t1",
            },
          ],
          consumedOpeningIds: ["tutor:t1"],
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
              beneficiaryId: "tutor:t1",
              exportName: "Alice Committed",
              schoolAccountKey: "S1",
              monthAmount: 0,
              previousMonthAmount: null,
            }),
          ],
          totals: {
            people: 1,
            tutoringChange: 0,
            crewChange: 0,
            hoursToAdd: 0,
            monthAmount: 0,
          },
        },
      },
    });

    // Link uncommitted tutor t2 to user u2.
    users[1]!.tutorId = "t2";
    const preview = await schoolHoursBaselinePreview(db);

    // Overwriting committed Alice (now resolved as user:u1) is still forbidden.
    await expect(
      reviewSchoolHoursBaseline(
        db,
        {
          expectedContentHash: preview.contentHash,
          expectedBaselineVersion: preview.baselineVersion,
          acknowledged: true,
          reason: "Must reject committed overwrite",
          participants: [
            {
              beneficiaryId: "user:u1",
              schoolAccountKey: "S1-CHANGED",
              earned: 0,
              extras: 0,
              deductions: 0,
              crew: 0,
              reviewed: true,
            },
          ],
        },
        "admin-1",
      ),
    ).rejects.toThrow("Committed balances cannot be overwritten.");

    // Updating uncommitted Bob (tutor:t2 -> user:u2) with same or updated key succeeds cleanly.
    await reviewSchoolHoursBaseline(
      db,
      {
        expectedContentHash: preview.contentHash,
        expectedBaselineVersion: preview.baselineVersion,
        acknowledged: true,
        reason: "Update uncommitted opening entry after linking",
        participants: [
          {
            beneficiaryId: "user:u2",
            schoolAccountKey: "S2",
            earned: 1,
            extras: 0,
            deductions: 0,
            crew: 0,
            reviewed: true,
          },
        ],
      },
      "admin-1",
    );

    const saved = db._schedule.openingBaseline as {
      people: SchoolHoursBaselinePerson[];
    };
    expect(saved.people.map((p) => p.beneficiaryId)).toEqual([
      "tutor:t1",
      "user:u2",
    ]);
    const afterUpdate = await schoolHoursBaselinePreview(db);
    expect(afterUpdate.blockers).toEqual([]);
    expect(
      afterUpdate.participants.find((p) => p.beneficiaryId === "user:u2"),
    ).toMatchObject({
      schoolAccountKey: "S2",
      alreadyReported: { earned: 1, extras: 0, deductions: 0, crew: 0 },
    });
  });
});

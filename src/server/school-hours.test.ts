import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import { previewCombine } from "./combine-accounts";
import { previewExactHistoryInvitation } from "./exact-history-invitations";
import {
  detectSchoolHoursIdentityCollapseConflict,
  findSchoolHoursCombineConflict,
  findSchoolHoursIdentityCollapseConflict,
  findSchoolHoursTutorLinkConflict,
  foldSchoolHoursPreviousPeople,
  generateSchoolHours,
  getSchoolHoursReport,
  getSchoolHoursSettings,
  mergeSchoolHoursOpeningPeople,
  previewSchoolHours,
  reconcileSchoolHoursAccountMapping,
  resolveSchoolHoursConsumedOpeningIds,
  resolveSchoolHoursPersonBeneficiary,
  reviewSchoolHoursBaseline,
  schoolHoursBaselinePreview,
  sumSchoolHoursPreviousMonthAmount,
  sweepSchoolHours,
  validateSchoolHoursBaselineSources,
  type SchoolHoursAccountKeyReconciliation,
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
  openingReviewedAt?: Date | null;
  baselineVersion?: number;
  headReport?: {
    id: string;
    month: string;
    revision: number;
    sourceBaseline: unknown;
    snapshot: unknown;
    contentHash?: string;
  } | null;
  priorEditions?: { revision: number; snapshot: unknown }[];
  actorRole?: string;
}) {
  const reports = new Map<
    string,
    {
      id: string;
      month: string;
      revision: number;
      sourceBaseline: unknown;
      snapshot: unknown;
      contentHash?: string;
      generationKey?: string;
      generationHash?: string;
      intendedRecipients?: string[];
    }
  >();
  if (params.headReport) {
    reports.set(params.headReport.id, params.headReport);
  }
  const auditEntries: unknown[] = [];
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
    openingReviewedAt:
      params.openingReviewedAt === undefined
        ? new Date("2025-09-01T00:00:00.000Z")
        : params.openingReviewedAt,
    lastGenerationError: null as string | null,
  };

  const mock = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
      if (sql.includes('"SchoolHoursSchedule"')) {
        const head = schedule.headReportId
          ? (reports.get(schedule.headReportId) ?? null)
          : null;
        const stripSources = (val: unknown) => {
          if (val && typeof val === "object" && !Array.isArray(val)) {
            const copy = { ...(val as Record<string, unknown>) };
            delete copy.sources;
            return copy;
          }
          return val ?? null;
        };
        return [
          {
            headReportId: schedule.headReportId,
            openingBaseline: stripSources(schedule.openingBaseline),
            headId: head?.id ?? null,
            sourceBaseline: head ? stripSources(head.sourceBaseline) : null,
          },
        ];
      }
      return [{ id: "admin-1" }];
    }),
    schoolHoursSchedule: {
      findUnique: vi.fn(async () => schedule),
      upsert: vi.fn(
        async (args: {
          update: {
            openingBaseline: unknown;
            baselineVersion: number;
            openingReviewedAt?: Date | null;
          };
        }) => {
          schedule.openingBaseline = args.update.openingBaseline ?? null;
          schedule.baselineVersion = args.update.baselineVersion;
          if (args.update.openingReviewedAt !== undefined) {
            schedule.openingReviewedAt = args.update.openingReviewedAt!;
          }
          return schedule;
        },
      ),
      update: vi.fn(
        async (args: {
          data: {
            headReportId?: string | null;
            lastGenerationError?: string | null;
          };
        }) => {
          if (args.data.headReportId !== undefined) {
            schedule.headReportId = args.data.headReportId;
          }
          if (args.data.lastGenerationError !== undefined) {
            schedule.lastGenerationError = args.data.lastGenerationError;
          }
          return schedule;
        },
      ),
    },
    schoolHoursReport: {
      findUnique: vi.fn(
        async (args: { where: { id?: string; generationKey?: string } }) => {
          if (args.where.id) return reports.get(args.where.id) ?? null;
          if (args.where.generationKey) {
            for (const row of reports.values()) {
              if (row.generationKey === args.where.generationKey) return row;
            }
          }
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(async (args: { where: { id: string } }) => {
        const found = reports.get(args.where.id);
        if (!found) throw new Error(`Missing report ${args.where.id}`);
        return found;
      }),
      create: vi.fn(
        async (args: {
          data: {
            id: string;
            month: string;
            revision: number;
            sourceBaseline: unknown;
            snapshot: unknown;
            contentHash: string;
            generationKey: string;
            generationHash: string;
            intendedRecipients: string[];
          };
        }) => {
          reports.set(args.data.id, args.data);
          return args.data;
        },
      ),
      findMany: vi.fn(
        async () =>
          params.priorEditions ??
          (schedule.headReportId && reports.get(schedule.headReportId)
            ? [
                {
                  revision: reports.get(schedule.headReportId)!.revision,
                  snapshot: reports.get(schedule.headReportId)!.snapshot,
                },
              ]
            : []),
      ),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        timeZone: "Asia/Shanghai",
        emailNotificationsEnabled: false,
      })),
    },
    programFeature: {
      findMany: vi.fn(async () => [{ key: "SERVICE_HOURS", enabled: true }]),
    },
    emailDelivery: {
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    auditLog: {
      create: vi.fn(async (args: { data: unknown }) => {
        auditEntries.push(args.data);
        return { id: `audit-${auditEntries.length}` };
      }),
    },
    user: {
      findUnique: vi.fn(async () => ({
        role: params.actorRole ?? "HEAD",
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
    _reports: reports,
    _auditEntries: auditEntries,
  };
  return mock as unknown as DomainDb & {
    _schedule: typeof schedule;
    _reports: typeof reports;
    _auditEntries: typeof auditEntries;
  };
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

    expect(preview.participants).toMatchObject([
      { beneficiaryId: "user:u1", needsReview: false, canEditOpening: false },
      { beneficiaryId: "user:u2", needsReview: false, canEditOpening: true },
    ]);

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

describe("account-key reconciliation and conflict prevention (#1443)", () => {
  const makePerson = (
    overrides: Partial<SchoolHoursBaselinePerson> & {
      beneficiaryId: string;
      schoolAccountKey: string;
    },
  ): SchoolHoursBaselinePerson => ({
    components: { ...ZERO_COMPONENTS },
    carryHours: "0",
    provenanceUserIds: [],
    provenanceTutorIds: [],
    ...overrides,
  });

  it("reconciles two merged committed users with distinct schoolAccountKeys, preserves Decimal balances/carries, keeps historical reports immutable, and generates the next report cleanly", async () => {
    const previousAuthSecret = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET = "test-school-hours-1443-secret";
    try {
      const users = [
        { id: "u1", name: "Alice Keep", mergedIntoId: null as string | null },
        { id: "u2", name: "Alice Duplicate", mergedIntoId: "u1" as string | null },
        { id: "u3", name: "Bob Independent", mergedIntoId: null as string | null },
      ];
      const headReport = {
        id: "rep-head-1",
        month: "2025-09",
        revision: 1,
        contentHash: "1".repeat(64),
        sourceBaseline: {
          people: [
            makePerson({
              beneficiaryId: "user:u1",
              schoolAccountKey: "S001",
              components: { earned: 0, extras: 0, deductions: 0, crew: 1.1 },
              carryHours: "0.04",
              provenanceUserIds: ["u1"],
            }),
            makePerson({
              beneficiaryId: "user:u2",
              schoolAccountKey: "S002",
              components: { earned: 0, extras: 0, deductions: 0, crew: 2.2 },
              carryHours: "0.08",
              provenanceUserIds: ["u2"],
            }),
            makePerson({
              beneficiaryId: "user:u3",
              schoolAccountKey: "S003",
              components: { earned: 0, extras: 0, deductions: 0, crew: 1 },
              carryHours: "0",
              provenanceUserIds: ["u3"],
            }),
          ],
          sources: [
            {
              key: "patrol:p1",
              beneficiaryId: "user:u1",
              component: "crew",
              value: 1.1,
              ownerKind: "user",
              ownerId: "u1",
            },
            {
              key: "patrol:p2",
              beneficiaryId: "user:u2",
              component: "crew",
              value: 2.2,
              ownerKind: "user",
              ownerId: "u2",
            },
            {
              key: "patrol:p3",
              beneficiaryId: "user:u3",
              component: "crew",
              value: 1,
              ownerKind: "user",
              ownerId: "u3",
            },
          ],
          consumedOpeningIds: ["user:u1", "user:u2", "user:u3"],
        },
        snapshot: {
          schemaVersion: 1,
          postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE" as const,
          month: "2025-09",
          revision: 1,
          generatedAt: "2025-09-30T04:00:00.000Z",
          timeZone: "Asia/Shanghai",
          predecessorId: null,
          supersedesId: null,
          includeStatistics: false,
          rows: [
            {
              ...makeSnapshotRow({
                beneficiaryId: "user:u1",
                exportName: "Alice Keep",
                schoolAccountKey: "S001",
                monthAmount: 1.1,
                previousMonthAmount: null,
              }),
              carryInHours: "0",
              carryOutHours: "0.04",
            },
            {
              ...makeSnapshotRow({
                beneficiaryId: "user:u2",
                exportName: "Alice Duplicate",
                schoolAccountKey: "S002",
                monthAmount: 2.2,
                previousMonthAmount: null,
              }),
              carryInHours: "0",
              carryOutHours: "0.08",
            },
            {
              ...makeSnapshotRow({
                beneficiaryId: "user:u3",
                exportName: "Bob Independent",
                schoolAccountKey: "S003",
                monthAmount: 1,
                previousMonthAmount: null,
              }),
              carryInHours: "0",
              carryOutHours: "0",
            },
          ],
          totals: {
            people: 3,
            tutoringChange: 0,
            crewChange: 4.3,
            hoursToAdd: 4.3,
            monthAmount: 4.3,
          },
        },
      };
      const originalHeadJson = JSON.stringify(headReport);
      const db = makeMockDb({
        users,
        patrols: [
          { id: "p1", crewUserId: "u1", hours: 1.1 },
          { id: "p2", crewUserId: "u2", hours: 2.2 },
          { id: "p3", crewUserId: "u3", hours: 1 },
        ],
        openingBaseline: { people: [], sources: [] },
        headReport,
      });

      const conflicted = await schoolHoursBaselinePreview(db);
      expect(conflicted.blockers).toEqual([
        expect.objectContaining({
          code: "ACCOUNT_MAPPING_CONFLICT",
          beneficiaryId: "user:u1",
        }),
      ]);
      expect(
        conflicted.participants.find((p) => p.beneficiaryId === "user:u1"),
      ).toMatchObject({
        conflictingSchoolAccountKeys: ["S001", "S002"],
        canEditOpening: false,
        alreadyReported: { earned: 0, extras: 0, deductions: 0, crew: 3.3 },
        carryHours: "0.12",
      });

      // Overwriting committed balances via reviewSchoolHoursBaseline remains blocked.
      await expect(
        reviewSchoolHoursBaseline(
          db,
          {
            expectedContentHash: conflicted.contentHash,
            expectedBaselineVersion: conflicted.baselineVersion,
            acknowledged: true,
            reason: "Must not overwrite committed balance",
            participants: [
              {
                beneficiaryId: "user:u1",
                schoolAccountKey: "S001",
                earned: 0,
                extras: 0,
                deductions: 0,
                crew: 3.3,
                reviewed: true,
              },
            ],
          },
          "admin-1",
        ),
      ).rejects.toThrow("Committed balances cannot be overwritten.");

      // Rejects choosing another independent participant's key.
      await expect(
        reconcileSchoolHoursAccountMapping(
          db,
          {
            expectedContentHash: conflicted.contentHash,
            expectedBaselineVersion: conflicted.baselineVersion,
            beneficiaryId: "user:u1",
            schoolAccountKey: "S003",
            acknowledged: true,
            reason: "Collision with Bob must fail",
          },
          "admin-1",
        ),
      ).rejects.toThrow(
        "Each independent participant needs a distinct school identifier.",
      );

      // Rejects non-conflicted participants and stale hashes.
      await expect(
        reconcileSchoolHoursAccountMapping(
          db,
          {
            expectedContentHash: conflicted.contentHash,
            expectedBaselineVersion: conflicted.baselineVersion,
            beneficiaryId: "user:u3",
            schoolAccountKey: "S003-NEW",
            acknowledged: true,
            reason: "Non-conflicted participant must fail",
          },
          "admin-1",
        ),
      ).rejects.toThrow(
        "This participant does not have a conflicting school account mapping to reconcile.",
      );
      await expect(
        reconcileSchoolHoursAccountMapping(
          db,
          {
            expectedContentHash: "0".repeat(64),
            expectedBaselineVersion: conflicted.baselineVersion,
            beneficiaryId: "user:u1",
            schoolAccountKey: "S001",
            acknowledged: true,
            reason: "Stale hash must fail",
          },
          "admin-1",
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Audited reconciliation succeeds and resolves the deadlock.
      const reconciled = await reconcileSchoolHoursAccountMapping(
        db,
        {
          expectedContentHash: conflicted.contentHash,
          expectedBaselineVersion: conflicted.baselineVersion,
          beneficiaryId: "user:u1",
          schoolAccountKey: "S001",
          acknowledged: true,
          reason: "Confirmed Alice's canonical school account is S001",
        },
        "admin-1",
      );
      expect(reconciled).toEqual({ baselineVersion: 1 });
      const reconcileAudit = db._auditEntries.find(
        (entry): entry is { operation: string; details: Record<string, unknown> } =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as { operation?: string }).operation ===
            "schoolHours.reconcileAccountMapping",
      );
      expect(reconcileAudit?.details).toMatchObject({
        headReportId: "rep-head-1",
        beneficiaryId: "user:u1",
        canonicalKey: "S001",
        reconciledKeys: ["S001", "S002"],
      });

      // Historical head report remains completely immutable.
      expect(JSON.stringify(headReport)).toBe(originalHeadJson);

      const afterBasis = await schoolHoursBaselinePreview(db);
      expect(afterBasis.blockers).toEqual([]);
      expect(
        afterBasis.participants.find((p) => p.beneficiaryId === "user:u1"),
      ).toMatchObject({
        schoolAccountKey: "S001",
        alreadyReported: { earned: 0, extras: 0, deductions: 0, crew: 3.3 },
        carryHours: "0.12",
      });
      expect(
        afterBasis.participants.find((p) => p.beneficiaryId === "user:u1"),
      ).not.toHaveProperty("conflictingSchoolAccountKeys");

      // Next report preview and generation succeed cleanly, posting the combined 0.12 carry -> 0.1 add + 0.02 carryOut.
      const nextPreview = await previewSchoolHours(db, "2025-10");
      expect(nextPreview.blockers).toEqual([]);
      expect(
        nextPreview.rows.find((r) => r.beneficiaryId === "user:u1"),
      ).toMatchObject({
        schoolAccountKey: "S001",
        previous: { earned: 0, extras: 0, deductions: 0, crew: 3.3 },
        carryInHours: "0.12",
        hoursToAdd: 0.1,
        carryOutHours: "0.02",
      });

      const issued = await generateSchoolHours(
        db,
        {
          month: "2025-10",
          expectedVersion: nextPreview.configVersion,
          expectedBaselineVersion: nextPreview.baselineVersion,
          expectedHeadId: nextPreview.expectedHeadId,
          expectedContentHash: nextPreview.contentHash,
          requestId: "11111111-1111-4111-8111-111111111111",
        },
        "admin-1",
      );
      const newHead = db._reports.get(issued.reportId)!;
      const newHeadAlice = (
        newHead.sourceBaseline as { people: SchoolHoursBaselinePerson[] }
      ).people.find((p) => p.beneficiaryId === "user:u1");
      expect(newHeadAlice).toMatchObject({
        schoolAccountKey: "S001",
        carryHours: "0.02",
      });
      expect(newHeadAlice?.provenanceUserIds).toEqual(
        expect.arrayContaining(["u1", "u2"]),
      );
      // Next month after head advances has zero blockers and single canonical key.
      const monthAfter = await previewSchoolHours(db, "2025-11");
      expect(monthAfter.blockers).toEqual([]);
      expect(
        monthAfter.rows.find((r) => r.beneficiaryId === "user:u1"),
      ).toMatchObject({
        schoolAccountKey: "S001",
        carryInHours: "0.02",
        hoursToAdd: 0,
      });
    } finally {
      if (previousAuthSecret === undefined) delete process.env.AUTH_SECRET;
      else process.env.AUTH_SECRET = previousAuthSecret;
    }
  });

  it("reconciles a committed user linked to a committed unlinked tutor with distinct schoolAccountKeys and rejects non-admin callers", async () => {
    const db = makeMockDb({
      users: [{ id: "u1", name: "Alice Crew", tutorId: "t1" }],
      tutors: [{ id: "t1", englishName: "Alice Tutor" }],
      patrols: [{ id: "p1", crewUserId: "u1", hours: 3 }],
      sessions: [{ id: "s1", tutorId: "t1", shCount: 5 }],
      openingBaseline: { people: [], sources: [] },
      headReport: {
        id: "rep-link-1",
        month: "2025-09",
        revision: 1,
        sourceBaseline: {
          people: [
            makePerson({
              beneficiaryId: "user:u1",
              schoolAccountKey: "S-USER",
              components: { earned: 0, extras: 0, deductions: 0, crew: 3 },
              carryHours: "0.02",
              provenanceUserIds: ["u1"],
            }),
            makePerson({
              beneficiaryId: "tutor:t1",
              schoolAccountKey: "S-TUTOR",
              components: { earned: 5, extras: 0, deductions: 0, crew: 0 },
              carryHours: "0.03",
              provenanceTutorIds: ["t1"],
            }),
          ],
          sources: [
            {
              key: "patrol:p1",
              beneficiaryId: "user:u1",
              component: "crew",
              value: 3,
              ownerKind: "user",
              ownerId: "u1",
            },
            {
              key: "session:s1",
              beneficiaryId: "tutor:t1",
              component: "earned",
              value: 5,
              ownerKind: "tutor",
              ownerId: "t1",
            },
          ],
          consumedOpeningIds: ["user:u1", "tutor:t1"],
        },
        snapshot: {
          schemaVersion: 1,
          month: "2025-09",
          revision: 1,
          generatedAt: "2025-09-30T04:00:00.000Z",
          timeZone: "Asia/Shanghai",
          predecessorId: null,
          supersedesId: null,
          includeStatistics: false,
          rows: [],
          totals: {
            people: 0,
            tutoringChange: 0,
            crewChange: 0,
            hoursToAdd: 0,
            monthAmount: 0,
          },
        },
      },
    });

    const conflicted = await schoolHoursBaselinePreview(db);
    expect(conflicted.blockers).toEqual([
      expect.objectContaining({
        code: "ACCOUNT_MAPPING_CONFLICT",
        beneficiaryId: "user:u1",
      }),
    ]);

    // Coordinator must be forbidden.
    const coordDb = makeMockDb({ actorRole: "COORDINATOR" });
    await expect(
      reconcileSchoolHoursAccountMapping(
        coordDb,
        {
          expectedContentHash: conflicted.contentHash,
          expectedBaselineVersion: conflicted.baselineVersion,
          beneficiaryId: "user:u1",
          schoolAccountKey: "S-TUTOR",
          acknowledged: true,
          reason: "Coordinator cannot reconcile",
        },
        "coord-1",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await reconcileSchoolHoursAccountMapping(
      db,
      {
        expectedContentHash: conflicted.contentHash,
        expectedBaselineVersion: conflicted.baselineVersion,
        beneficiaryId: "user:u1",
        schoolAccountKey: "S-TUTOR",
        acknowledged: true,
        reason: "Unify linked tutor and crew balances under S-TUTOR",
      },
      "admin-1",
    );

    const preview = await previewSchoolHours(db, "2025-10");
    expect(preview.blockers).toEqual([]);
    expect(preview.rows[0]).toMatchObject({
      beneficiaryId: "user:u1",
      schoolAccountKey: "S-TUTOR",
      previous: { earned: 5, extras: 0, deductions: 0, crew: 3 },
      carryInHours: "0.05",
      hoursToAdd: 0,
      carryOutHours: "0.05",
    });
  });

  it("fails closed when a new unexpected key appears outside reconciledKeys or after headReportId changes", () => {
    const baseReconciliation: SchoolHoursAccountKeyReconciliation = {
      beneficiaryId: "user:u1",
      canonicalKey: "S001",
      reconciledKeys: ["S001", "S002"],
      headReportId: "head-1",
    };

    // Exact keys + matching headReportId -> reconciled cleanly.
    const ok = foldSchoolHoursPreviousPeople({
      committedPeople: [
        makePerson({
          beneficiaryId: "user:u1",
          schoolAccountKey: "S001",
          components: { earned: 2, extras: 0, deductions: 0, crew: 0 },
        }),
        makePerson({
          beneficiaryId: "user:u2",
          schoolAccountKey: "S002",
          components: { earned: 0, extras: 0, deductions: 0, crew: 3 },
        }),
      ],
      openingPeople: [],
      consumedOpeningIds: new Set(),
      accountKeyReconciliations: [baseReconciliation],
      headReportId: "head-1",
      resolveBeneficiary: () => "user:u1",
    });
    expect(ok.blockers).toEqual([]);
    expect(ok.previous.get("user:u1")?.schoolAccountKey).toBe("S001");

    // A third conflicting key S003 enters -> fails closed immediately.
    const extraKey = foldSchoolHoursPreviousPeople({
      committedPeople: [
        makePerson({ beneficiaryId: "user:u1", schoolAccountKey: "S001" }),
        makePerson({ beneficiaryId: "user:u2", schoolAccountKey: "S002" }),
      ],
      openingPeople: [
        makePerson({ beneficiaryId: "user:u3", schoolAccountKey: "S003" }),
      ],
      consumedOpeningIds: new Set(),
      accountKeyReconciliations: [baseReconciliation],
      headReportId: "head-1",
      resolveBeneficiary: () => "user:u1",
    });
    expect(extraKey.blockers).toEqual([
      expect.objectContaining({
        code: "ACCOUNT_MAPPING_CONFLICT",
        beneficiaryId: "user:u1",
      }),
    ]);
    expect(extraKey.conflictingKeysByBeneficiary.get("user:u1")).toEqual([
      "S001",
      "S002",
      "S003",
    ]);

    // Stale headReportId -> fails closed even if keys happen to match S001/S002.
    const staleHead = foldSchoolHoursPreviousPeople({
      committedPeople: [
        makePerson({ beneficiaryId: "user:u1", schoolAccountKey: "S001" }),
        makePerson({ beneficiaryId: "user:u2", schoolAccountKey: "S002" }),
      ],
      openingPeople: [],
      consumedOpeningIds: new Set(),
      accountKeyReconciliations: [baseReconciliation],
      headReportId: "head-2",
      resolveBeneficiary: () => "user:u1",
    });
    expect(staleHead.blockers).toEqual([
      expect.objectContaining({
        code: "ACCOUNT_MAPPING_CONFLICT",
        beneficiaryId: "user:u1",
      }),
    ]);
  });

  it("detects school-hours combine and tutor-link conflicts across committed, mixed, opening-only, and 3-way collapses while allowing same-key or single-sided links", async () => {
    const db = makeMockDb({
      users: [
        { id: "u-commit", name: "Committed User" },
        { id: "u-commit-2", name: "Committed User 2" },
        { id: "u-open", name: "Opening User" },
        { id: "u-same", name: "Same Key User" },
        { id: "u-empty", name: "Empty User" },
      ],
      tutors: [
        { id: "t-commit", englishName: "Committed Tutor" },
        { id: "t-open", englishName: "Opening Tutor" },
        { id: "t-empty", englishName: "Empty Tutor" },
      ],
      openingBaseline: {
        people: [
          makePerson({
            beneficiaryId: "user:u-open",
            schoolAccountKey: "S-OPEN-U",
          }),
          makePerson({
            beneficiaryId: "tutor:t-open",
            schoolAccountKey: "S-OPEN-T",
          }),
          makePerson({
            beneficiaryId: "user:u-same",
            schoolAccountKey: "  S-COMMIT-1  ",
          }),
        ],
        sources: [],
      },
      headReport: {
        id: "rep-1",
        month: "2025-09",
        revision: 1,
        sourceBaseline: {
          people: [
            makePerson({
              beneficiaryId: "user:u-commit",
              schoolAccountKey: "S-COMMIT-1",
            }),
            makePerson({
              beneficiaryId: "user:u-commit-2",
              schoolAccountKey: "S-COMMIT-2",
            }),
            makePerson({
              beneficiaryId: "tutor:t-commit",
              schoolAccountKey: "S-TUTOR-COMMIT",
            }),
          ],
          sources: [],
          consumedOpeningIds: [],
        },
        snapshot: {
          schemaVersion: 1,
          month: "2025-09",
          revision: 1,
          generatedAt: "2025-09-30T04:00:00.000Z",
          timeZone: "Asia/Shanghai",
          predecessorId: null,
          supersedesId: null,
          includeStatistics: false,
          rows: [],
          totals: {
            people: 0,
            tutoringChange: 0,
            crewChange: 0,
            hoursToAdd: 0,
            monthAmount: 0,
          },
        },
      },
    });

    // Both committed with distinct keys -> blocked.
    await expect(
      findSchoolHoursCombineConflict(db, {
        survivorId: "u-commit",
        duplicateId: "u-commit-2",
      }),
    ).resolves.toMatchObject({
      combinedKeys: ["S-COMMIT-1", "S-COMMIT-2"],
      hasCommittedEntry: true,
    });

    // One committed + one unconsumed opening with distinct keys -> blocked.
    await expect(
      findSchoolHoursCombineConflict(db, {
        survivorId: "u-commit",
        duplicateId: "u-open",
      }),
    ).resolves.toMatchObject({
      combinedKeys: ["S-COMMIT-1", "S-OPEN-U"],
      hasCommittedEntry: true,
    });

    // Committed user + committed unlinked tutor with distinct keys -> blocked.
    await expect(
      findSchoolHoursTutorLinkConflict(db, {
        userId: "u-commit",
        tutorId: "t-commit",
      }),
    ).resolves.toMatchObject({
      combinedKeys: ["S-COMMIT-1", "S-TUTOR-COMMIT"],
      hasCommittedEntry: true,
    });

    // Committed user + opening unlinked tutor with distinct keys -> blocked.
    await expect(
      findSchoolHoursTutorLinkConflict(db, {
        userId: "u-commit",
        tutorId: "t-open",
      }),
    ).resolves.toMatchObject({
      combinedKeys: ["S-COMMIT-1", "S-OPEN-T"],
      hasCommittedEntry: true,
    });

    // 3-way collapse: empty retained user + two distinct duplicates -> blocked.
    await expect(
      findSchoolHoursIdentityCollapseConflict(db, {
        userIds: ["u-empty", "u-commit", "u-open"],
      }),
    ).resolves.toMatchObject({
      combinedKeys: ["S-COMMIT-1", "S-OPEN-U"],
    });

    // Same normalized key -> allowed.
    await expect(
      findSchoolHoursCombineConflict(db, {
        survivorId: "u-commit",
        duplicateId: "u-same",
      }),
    ).resolves.toBeNull();

    // Only one side has a key -> allowed.
    await expect(
      findSchoolHoursCombineConflict(db, {
        survivorId: "u-commit",
        duplicateId: "u-empty",
      }),
    ).resolves.toBeNull();
    await expect(
      findSchoolHoursTutorLinkConflict(db, {
        userId: "u-empty",
        tutorId: "t-commit",
      }),
    ).resolves.toBeNull();
    await expect(
      findSchoolHoursTutorLinkConflict(db, {
        userId: "u-commit",
        tutorId: "t-empty",
      }),
    ).resolves.toBeNull();

    // Both in openingBaseline with head === null -> blocked.
    expect(
      detectSchoolHoursIdentityCollapseConflict({
        committedPeople: [],
        openingPeople: [
          makePerson({ beneficiaryId: "user:a", schoolAccountKey: "S-A" }),
          makePerson({ beneficiaryId: "user:b", schoolAccountKey: "S-B" }),
        ],
        consumedOpeningIds: new Set(),
        headReportId: null,
        resolveBeneficiary: (id) => id,
        candidateBeneficiaryIds: ["user:a", "user:b"],
      }),
    ).toMatchObject({
      combinedKeys: ["S-A", "S-B"],
      hasCommittedEntry: false,
    });
  });

  it("previewCombine surfaces an actionable school-hours mapping conflict when combining two committed accounts with distinct keys", async () => {
    const makeUser = (id: string, email: string) => ({
      id,
      name: id,
      email,
      username: id,
      role: "CREW",
      tutorId: null,
      studentId: null,
      tuteeMember: false,
      canTranslate: false,
      crewStatus: "ACTIVE",
      tutorAccessRevoked: false,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
      passwordHash: "hash",
      emailVerifiedAt: new Date("2025-01-01T00:00:00Z"),
      mustChangePassword: false,
      academicProfile: null,
      schoolDeparture: null,
      emails: [],
    });
    const userMap = new Map([
      ["u1", makeUser("u1", "u1@example.test")],
      ["u2", makeUser("u2", "u2@example.test")],
    ]);
    const combineDb = {
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          userMap.get(where.id) ?? null,
        ),
        findMany: vi.fn(async () =>
          [...userMap.values()].map((u) => ({
            id: u.id,
            tutorId: u.tutorId,
            mergedIntoId: u.mergedIntoId,
          })),
        ),
        count: vi.fn(async () => 0),
      },
      tutor: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
      },
      tutee: { findUnique: vi.fn(async () => null) },
      term: { findFirst: vi.fn(async () => null) },
      studentSurvey: { count: vi.fn(async () => 0) },
      approvalRequest: { findMany: vi.fn(async () => []) },
      crewStatusRequest: { count: vi.fn(async () => 0) },
      studentRequestReview: { count: vi.fn(async () => 0) },
      studentProfileOwnership: { findMany: vi.fn(async () => []) },
      tutorProfileOwnership: { findMany: vi.fn(async () => []) },
      directMessage: { count: vi.fn(async () => 0) },
      policyAcceptance: { count: vi.fn(async () => 0) },
      notification: { count: vi.fn(async () => 0) },
      patrol: { count: vi.fn(async () => 0) },
      academicConfirmation: { count: vi.fn(async () => 0) },
      messagePermission: { findUnique: vi.fn(async () => null) },
      messageRestriction: { findUnique: vi.fn(async () => null) },
      schoolHoursSchedule: {
        findUnique: vi.fn(async () => ({
          headReportId: "rep-1",
          openingBaseline: { people: [], sources: [] },
        })),
      },
      schoolHoursReport: {
        findUnique: vi.fn(async () => ({
          id: "rep-1",
          sourceBaseline: {
            people: [
              makePerson({ beneficiaryId: "user:u1", schoolAccountKey: "S001" }),
              makePerson({ beneficiaryId: "user:u2", schoolAccountKey: "S002" }),
            ],
            sources: [],
            consumedOpeningIds: [],
          },
        })),
      },
    } as unknown as DomainDb;

    const review = await previewCombine(combineDb, {
      survivorId: "u1",
      duplicateId: "u2",
    });
    expect(review.conflicts).toContain(
      "Both accounts have different school service-hours identifiers. Resolve their school-hours account mapping before combining.",
    );

    // Same normalized key produces no school-hours conflict in previewCombine.
    (
      combineDb.schoolHoursReport.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      id: "rep-1",
      sourceBaseline: {
        people: [
          makePerson({ beneficiaryId: "user:u1", schoolAccountKey: "S001" }),
          makePerson({ beneficiaryId: "user:u2", schoolAccountKey: " S001 " }),
        ],
        sources: [],
        consumedOpeningIds: [],
      },
    });
    const cleanReview = await previewCombine(combineDb, {
      survivorId: "u1",
      duplicateId: "u2",
    });
    expect(cleanReview.conflicts).toEqual([]);
  });

  it("handles openingBaseline=null (Case A), head=null with preserved openingReviewedAt (Case C), rejects redundant no-op reconciliation (Case G), and preserves accountKeyReconciliations during reviewSchoolHoursBaseline (Case H)", async () => {
    // Case A: openingBaseline is null while both merged users are committed in head.
    const caseADb = makeMockDb({
      users: [
        { id: "u1", name: "Alice Keep", mergedIntoId: null },
        { id: "u2", name: "Alice Old", mergedIntoId: "u1" },
        { id: "u3", name: "Cara New", mergedIntoId: null },
      ],
      patrols: [
        { id: "p1", crewUserId: "u1", hours: 2 },
        { id: "p2", crewUserId: "u2", hours: 3 },
        { id: "p3", crewUserId: "u3", hours: 1 },
      ],
      openingBaseline: null,
      headReport: {
        id: "rep-null-opening",
        month: "2025-09",
        revision: 1,
        sourceBaseline: {
          people: [
            makePerson({
              beneficiaryId: "user:u1",
              schoolAccountKey: "S001",
              components: { earned: 0, extras: 0, deductions: 0, crew: 2 },
              carryHours: "0.04",
              provenanceUserIds: ["u1"],
            }),
            makePerson({
              beneficiaryId: "user:u2",
              schoolAccountKey: "S002",
              components: { earned: 0, extras: 0, deductions: 0, crew: 3 },
              carryHours: "0.05",
              provenanceUserIds: ["u2"],
            }),
          ],
          sources: [
            {
              key: "patrol:p1",
              beneficiaryId: "user:u1",
              component: "crew",
              value: 2,
              ownerKind: "user",
              ownerId: "u1",
            },
            {
              key: "patrol:p2",
              beneficiaryId: "user:u2",
              component: "crew",
              value: 3,
              ownerKind: "user",
              ownerId: "u2",
            },
          ],
          consumedOpeningIds: [],
        },
        snapshot: {
          schemaVersion: 1,
          month: "2025-09",
          revision: 1,
          generatedAt: "2025-09-30T04:00:00.000Z",
          timeZone: "Asia/Shanghai",
          predecessorId: null,
          supersedesId: null,
          includeStatistics: false,
          rows: [],
          totals: {
            people: 0,
            tutoringChange: 0,
            crewChange: 0,
            hoursToAdd: 0,
            monthAmount: 0,
          },
        },
      },
    });

    const beforeA = await schoolHoursBaselinePreview(caseADb);
    await reconcileSchoolHoursAccountMapping(
      caseADb,
      {
        expectedContentHash: beforeA.contentHash,
        expectedBaselineVersion: beforeA.baselineVersion,
        beneficiaryId: "user:u1",
        schoolAccountKey: "S001",
        acknowledged: true,
        reason: "Reconcile with null openingBaseline",
      },
      "admin-1",
    );
    const afterA = await schoolHoursBaselinePreview(caseADb);
    expect(
      afterA.blockers.filter((b) => b.code === "ACCOUNT_MAPPING_CONFLICT"),
    ).toEqual([]);
    expect(
      afterA.participants.find((p) => p.beneficiaryId === "user:u1"),
    ).toMatchObject({
      schoolAccountKey: "S001",
      alreadyReported: { earned: 0, extras: 0, deductions: 0, crew: 5 },
      carryHours: "0.09",
    });

    // Case G: redundant no-op re-submission to the same canonicalKey is rejected.
    const auditCountBefore = caseADb._auditEntries.length;
    await expect(
      reconcileSchoolHoursAccountMapping(
        caseADb,
        {
          expectedContentHash: afterA.contentHash,
          expectedBaselineVersion: afterA.baselineVersion,
          beneficiaryId: "user:u1",
          schoolAccountKey: "S001",
          acknowledged: true,
          reason: "Redundant no-op must fail",
        },
        "admin-1",
      ),
    ).rejects.toThrow(
      "This participant's school account mapping is already reconciled to that identifier.",
    );
    expect(caseADb._auditEntries.length).toBe(auditCountBefore);

    // Case H: reviewSchoolHoursBaseline for Cara rejects stealing S001 (canonical) or S002 (raw observed),
    // and preserves Alice's accountKeyReconciliation when Cara picks distinct S003.
    for (const stolenKey of ["S001", "S002"]) {
      await expect(
        reviewSchoolHoursBaseline(
          caseADb,
          {
            expectedContentHash: afterA.contentHash,
            expectedBaselineVersion: afterA.baselineVersion,
            acknowledged: true,
            reason: `Must reject stolen key ${stolenKey}`,
            participants: [
              {
                beneficiaryId: "user:u3",
                schoolAccountKey: stolenKey,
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
      ).rejects.toThrow(
        "Each independent participant needs a distinct school identifier.",
      );
    }

    await reviewSchoolHoursBaseline(
      caseADb,
      {
        expectedContentHash: afterA.contentHash,
        expectedBaselineVersion: afterA.baselineVersion,
        acknowledged: true,
        reason: "Review Cara with distinct S003 while preserving Alice reconciliation",
        participants: [
          {
            beneficiaryId: "user:u3",
            schoolAccountKey: "S003",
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
    const afterH = await schoolHoursBaselinePreview(caseADb);
    expect(afterH.blockers).toEqual([]);
    expect(
      afterH.participants.find((p) => p.beneficiaryId === "user:u1"),
    ).toMatchObject({ schoolAccountKey: "S001" });

    // Case C: head === null with openingReviewedAt === null preserves openingReviewedAt: null.
    const caseCDb = makeMockDb({
      users: [
        { id: "u1", name: "Alice Keep", mergedIntoId: null },
        { id: "u2", name: "Alice Old", mergedIntoId: "u1" },
      ],
      patrols: [
        { id: "p1", crewUserId: "u1", hours: 1 },
        { id: "p2", crewUserId: "u2", hours: 2 },
      ],
      openingReviewedAt: null,
      openingBaseline: {
        people: [
          makePerson({
            beneficiaryId: "user:u1",
            schoolAccountKey: "S001",
            components: { earned: 0, extras: 0, deductions: 0, crew: 1 },
            provenanceUserIds: ["u1"],
          }),
          makePerson({
            beneficiaryId: "user:u2",
            schoolAccountKey: "S002",
            components: { earned: 0, extras: 0, deductions: 0, crew: 2 },
            provenanceUserIds: ["u2"],
          }),
        ],
        sources: [],
      },
      headReport: null,
    });
    const beforeC = await schoolHoursBaselinePreview(caseCDb);
    await reconcileSchoolHoursAccountMapping(
      caseCDb,
      {
        expectedContentHash: beforeC.contentHash,
        expectedBaselineVersion: beforeC.baselineVersion,
        beneficiaryId: "user:u1",
        schoolAccountKey: "S002",
        acknowledged: true,
        reason: "Reconcile pre-head opening conflict",
      },
      "admin-1",
    );
    expect(caseCDb._schedule.openingReviewedAt).toBeNull();
    const afterC = await schoolHoursBaselinePreview(caseCDb);
    expect(afterC.blockers).toEqual([]);
    expect(
      afterC.participants.find((p) => p.beneficiaryId === "user:u1"),
    ).toMatchObject({
      schoolAccountKey: "S002",
      alreadyReported: { earned: 0, extras: 0, deductions: 0, crew: 3 },
    });
  });

  it("blocks previewExactHistoryInvitation before emailing when a historical tutor and recipient hold distinct schoolAccountKeys (#1443)", async () => {
    const recipientUser = {
      id: "u-recipient",
      email: "alice@example.test",
      emailVerifiedAt: new Date("2025-01-01T00:00:00Z"),
      passwordHash: "hash",
      mustChangePassword: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      sessionVersion: 1,
      person: null,
    };
    const adminRow = {
      id: "admin-1",
      name: "Head Admin",
      username: "head",
      role: "HEAD",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      sessionVersion: 1,
    };
    const makeInviteDb = (tutorKey: string) =>
      ({
        user: {
          findUnique: vi.fn(async () => adminRow),
          findUniqueOrThrow: vi.fn(async () => adminRow),
          findMany: vi.fn(async () => [
            { id: "u-recipient", tutorId: null, mergedIntoId: null },
          ]),
        },
        accountEmail: {
          findUnique: vi.fn(async () => ({
            email: "alice@example.test",
            createdAt: new Date("2025-01-01T00:00:00Z"),
            verifiedAt: new Date("2025-01-01T00:00:00Z"),
            user: recipientUser,
          })),
        },
        term: { findFirst: vi.fn(async () => null) },
        person: { findMany: vi.fn(async () => []) },
        tutor: {
          findMany: vi.fn(async () => [
            {
              id: "t-hist",
              englishName: "Alice Historical",
              status: "ARCHIVED",
              personId: null,
              historyIdentityRevision: 0,
              updatedAt: new Date("2025-01-01T00:00:00Z"),
              user: null,
              retainedOwner: null,
              email: null,
            },
          ]),
        },
        tutee: { findMany: vi.fn(async () => []) },
        studentProfileOwnership: { findMany: vi.fn(async () => []) },
        tutorProfileOwnership: { findMany: vi.fn(async () => []) },
        retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
        historyRowOwnership: { findMany: vi.fn(async () => []) },
        interviewAssignment: { findMany: vi.fn(async () => []) },
        pairing: { findMany: vi.fn(async () => []) },
        pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
        tutorStatusRequest: { findMany: vi.fn(async () => []) },
        tuteeRemovalRequest: { findMany: vi.fn(async () => []) },
        tutorApplication: { findMany: vi.fn(async () => []) },
        registrationCode: { findMany: vi.fn(async () => []) },
        studentRequestReview: { findMany: vi.fn(async () => []) },
        studentSurvey: { findMany: vi.fn(async () => []) },
        schoolHoursSchedule: {
          findUnique: vi.fn(async () => ({
            headReportId: "head-1",
            openingBaseline: { people: [], sources: [] },
          })),
        },
        schoolHoursReport: {
          findUnique: vi.fn(async () => ({
            id: "head-1",
            sourceBaseline: {
              people: [
                makePerson({
                  beneficiaryId: "user:u-recipient",
                  schoolAccountKey: "S001",
                }),
                makePerson({
                  beneficiaryId: "tutor:t-hist",
                  schoolAccountKey: tutorKey,
                }),
              ],
              sources: [],
              consumedOpeningIds: [],
            },
          })),
        },
      }) as unknown as DomainDb;

    const blocked = await previewExactHistoryInvitation(
      makeInviteDb("S002"),
      "admin-1",
      {
        sources: [{ kind: "TUTOR", id: "t-hist" }],
        email: "alice@example.test",
      },
    );
    expect(blocked.canInvite).toBe(false);
    expect(blocked.blocked).toContain("ACCOUNT_CONFLICT");

    const allowed = await previewExactHistoryInvitation(
      makeInviteDb(" S001 "),
      "admin-1",
      {
        sources: [{ kind: "TUTOR", id: "t-hist" }],
        email: "alice@example.test",
      },
    );
    expect(allowed.canInvite).toBe(true);
    expect(allowed.blocked).toEqual([]);
  });

  it("allows reviewSchoolHoursBaseline to reuse a retired consumed-opening schoolAccountKey after reconciliation and head advancement (#1443)", async () => {
    const previousAuthSecret = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET = "test-school-hours-1443-retired-key-secret";
    try {
      const users = [
        { id: "u1", name: "Alice Keep", mergedIntoId: null as string | null },
        { id: "u2", name: "Alice Old", mergedIntoId: "u1" as string | null },
      ];
      const patrols = [
        { id: "p1", crewUserId: "u1", hours: 1 },
        { id: "p2", crewUserId: "u2", hours: 2 },
      ];
      const db = makeMockDb({
        users,
        patrols,
        openingBaseline: {
          people: [
            makePerson({
              beneficiaryId: "user:u1",
              schoolAccountKey: "S001",
              components: { earned: 0, extras: 0, deductions: 0, crew: 1 },
              provenanceUserIds: ["u1"],
            }),
            makePerson({
              beneficiaryId: "user:u2",
              schoolAccountKey: "S002",
              components: { earned: 0, extras: 0, deductions: 0, crew: 2 },
              provenanceUserIds: ["u2"],
            }),
          ],
          sources: [
            {
              key: "patrol:p1",
              beneficiaryId: "user:u1",
              component: "crew",
              value: 1,
              ownerKind: "user",
              ownerId: "u1",
            },
            {
              key: "patrol:p2",
              beneficiaryId: "user:u2",
              component: "crew",
              value: 2,
              ownerKind: "user",
              ownerId: "u2",
            },
          ],
        },
        headReport: null,
      });

      // Reconcile merged opening accounts to S001, retiring S002 on next commit.
      const before = await schoolHoursBaselinePreview(db);
      await reconcileSchoolHoursAccountMapping(
        db,
        {
          expectedContentHash: before.contentHash,
          expectedBaselineVersion: before.baselineVersion,
          beneficiaryId: "user:u1",
          schoolAccountKey: "S001",
          acknowledged: true,
          reason: "Reconcile merged opening entries under S001",
        },
        "admin-1",
      );

      // Issue report 1 so both opening rows are consumed and S002 is retired.
      const reportPreview = await previewSchoolHours(db, "2025-10");
      expect(reportPreview.blockers).toEqual([]);
      await generateSchoolHours(
        db,
        {
          month: "2025-10",
          expectedVersion: reportPreview.configVersion,
          expectedBaselineVersion: reportPreview.baselineVersion,
          expectedHeadId: reportPreview.expectedHeadId,
          expectedContentHash: reportPreview.contentHash,
          requestId: "22222222-2222-4222-8222-222222222222",
        },
        "admin-1",
      );

      // A brand-new participant joins with the retired typo key S002.
      users.push({ id: "u3", name: "Dan New", mergedIntoId: null });
      patrols.push({ id: "p3", crewUserId: "u3", hours: 1 });
      const withDan = await schoolHoursBaselinePreview(db);
      await expect(
        reviewSchoolHoursBaseline(
          db,
          {
            expectedContentHash: withDan.contentHash,
            expectedBaselineVersion: withDan.baselineVersion,
            acknowledged: true,
            reason: "Assign retired consumed key S002 to Dan",
            participants: [
              {
                beneficiaryId: "user:u3",
                schoolAccountKey: "S002",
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
      ).resolves.toMatchObject({ baselineVersion: withDan.baselineVersion + 1 });

      const afterDan = await schoolHoursBaselinePreview(db);
      expect(afterDan.blockers).toEqual([]);
      expect(
        afterDan.participants.find((p) => p.beneficiaryId === "user:u3"),
      ).toMatchObject({ schoolAccountKey: "S002" });
    } finally {
      if (previousAuthSecret === undefined) delete process.env.AUTH_SECRET;
      else process.env.AUTH_SECRET = previousAuthSecret;
    }
  });
});

describe("school-hours JSONB projection and select pruning (W1-1)", () => {
  it("getSchoolHoursSettings omits openingBaseline, snapshot, and sourceBaseline via explicit select", async () => {
    const scheduleFindUnique = vi.fn(async () => ({
      enabled: true,
      recipientEmails: ["school@example.edu"],
      recipientLabels: {},
      timeZone: "Asia/Shanghai",
      includeStatistics: false,
      dateOverrides: {},
      version: 2,
      baselineVersion: 1,
      openingReviewedAt: new Date("2025-09-01T00:00:00.000Z"),
      nextMonth: "2025-11",
      nextDueAt: new Date("2025-11-30T15:59:59.000Z"),
      headReportId: "rep-1",
    }));
    const reportFindMany = vi.fn(async () => [
      {
        id: "rep-1",
        month: "2025-10",
        revision: 1,
        generatedAt: new Date("2025-10-31T15:59:59.000Z"),
        predecessorId: null,
        supersedesId: null,
        supersededById: null,
        linkRevokedAt: null,
        linkVersion: 1,
        deliveries: [{ status: "SENT", attempts: 1 }],
      },
    ]);
    const db = {
      schoolHoursSchedule: { findUnique: scheduleFindUnique },
      schoolHoursReport: { findMany: reportFindMany },
      programSettings: {
        findUnique: vi.fn(async () => ({
          timeZone: "Asia/Shanghai",
          emailNotificationsEnabled: true,
        })),
      },
      programFeature: {
        findMany: vi.fn(async () => [{ key: "SERVICE_HOURS", enabled: true }]),
      },
    } as unknown as DomainDb;

    const settings = await getSchoolHoursSettings(db, "HEAD");
    expect(settings.headReportId).toBe("rep-1");
    expect(settings.recentReports).toHaveLength(1);
    expect(settings.recentReports[0]?.deliveryCounts.sent).toBe(1);

    const scheduleArgs = (
      scheduleFindUnique.mock.calls[0] as unknown as [
        { select?: Record<string, unknown> },
      ]
    )[0];
    expect(scheduleArgs?.select).toBeDefined();
    expect(scheduleArgs?.select).not.toHaveProperty("openingBaseline");

    const reportArgs = (
      reportFindMany.mock.calls[0] as unknown as [
        { select?: Record<string, unknown>; include?: unknown },
      ]
    )[0];
    expect(reportArgs?.select).toBeDefined();
    expect(reportArgs?.include).toBeUndefined();
    expect(reportArgs?.select).not.toHaveProperty("snapshot");
    expect(reportArgs?.select).not.toHaveProperty("sourceBaseline");
  });

  it("getSchoolHoursReport omits sourceBaseline via explicit select", async () => {
    const reportFindUnique = vi.fn(async () => ({
      snapshot: {
        schemaVersion: 1,
        month: "2025-10",
        revision: 1,
        generatedAt: "2025-10-31T15:59:59.000Z",
        timeZone: "Asia/Shanghai",
        predecessorId: null,
        supersedesId: null,
        includeStatistics: false,
        rows: [],
        totals: {
          people: 0,
          tutoringChange: 0,
          crewChange: 0,
          hoursToAdd: 0,
          monthAmount: 0,
        },
      },
      generatedAt: new Date("2025-10-31T15:59:59.000Z"),
      configVersion: 1,
      baselineVersion: 1,
      reason: null,
      linkVersion: 1,
      linkRevokedAt: new Date("2025-11-01T00:00:00.000Z"),
      linkTokenHash: "hash",
      supersededById: null,
      deliveries: [],
    }));
    const db = {
      schoolHoursReport: { findUnique: reportFindUnique },
    } as unknown as DomainDb;

    const report = await getSchoolHoursReport(db, "rep-1");
    expect(report.id).toBe("rep-1");
    expect(report.month).toBe("2025-10");
    const reportArgs = (
      reportFindUnique.mock.calls[0] as unknown as [
        { select?: Record<string, unknown>; include?: unknown },
      ]
    )[0];
    expect(reportArgs?.select).toBeDefined();
    expect(reportArgs?.include).toBeUndefined();
    expect(reportArgs?.select).toHaveProperty("snapshot", true);
    expect(reportArgs?.select).not.toHaveProperty("sourceBaseline");
  });

  it("sweepSchoolHours omits openingBaseline on idle ticks and omits snapshot/sourceBaseline on existing-month check", async () => {
    const scheduleFindUnique = vi.fn(async () => ({
      enabled: true,
      nextMonth: "2025-12",
      nextDueAt: new Date("2025-12-31T15:59:59.000Z"),
    }));
    const db = {
      schoolHoursSchedule: { findUnique: scheduleFindUnique },
      programFeature: {
        findMany: vi.fn(async () => [{ key: "SERVICE_HOURS", enabled: true }]),
      },
    } as unknown as DomainDb;

    const idle = await sweepSchoolHours(db, new Date("2025-12-01T00:00:00.000Z"));
    expect(idle.generated).toBe(false);
    const idleArgs = (
      scheduleFindUnique.mock.calls[0] as unknown as [
        { select?: Record<string, unknown> },
      ]
    )[0];
    expect(idleArgs?.select).toEqual({
      enabled: true,
      nextMonth: true,
      nextDueAt: true,
    });

    // Due tick enters the transaction and must also omit openingBaseline on the
    // locked schedule read and omit snapshot/sourceBaseline on the existing-month check.
    const dueDb = makeMockDb({
      users: [{ id: "u1", name: "Alice One" }],
      patrols: [{ id: "p1", crewUserId: "u1", hours: 1 }],
      openingBaseline: {
        people: [
          {
            beneficiaryId: "user:u1",
            schoolAccountKey: "S001",
            components: ZERO_COMPONENTS,
            carryHours: "0",
            provenanceUserIds: ["u1"],
            provenanceTutorIds: [],
          },
        ],
        sources: [],
      },
      headReport: {
        id: "rep-nov",
        month: "2025-11",
        revision: 1,
        sourceBaseline: {
          people: [
            {
              beneficiaryId: "user:u1",
              schoolAccountKey: "S001",
              components: ZERO_COMPONENTS,
              carryHours: "0",
              provenanceUserIds: ["u1"],
              provenanceTutorIds: [],
            },
          ],
          sources: [],
          consumedOpeningIds: ["user:u1"],
        },
        snapshot: {
          schemaVersion: 1,
          month: "2025-11",
          revision: 1,
          generatedAt: "2025-11-30T15:59:59.000Z",
          timeZone: "Asia/Shanghai",
          predecessorId: null,
          supersedesId: null,
          includeStatistics: false,
          rows: [],
          totals: {
            people: 0,
            tutoringChange: 0,
            crewChange: 0,
            hoursToAdd: 0,
            monthAmount: 0,
          },
        },
      },
    });
    const reportFindFirst = vi.fn(async () => ({ id: "rep-nov" }));
    (
      dueDb.schoolHoursReport as unknown as {
        findFirst: typeof reportFindFirst;
      }
    ).findFirst = reportFindFirst;

    const dueResult = await sweepSchoolHours(
      dueDb,
      new Date("2025-12-01T00:00:00.000Z"),
    );
    expect(dueResult.generated).toBe(false);

    const scheduleCalls = (
      dueDb.schoolHoursSchedule.findUnique as ReturnType<typeof vi.fn>
    ).mock.calls as unknown as [{ select?: Record<string, unknown> }][];
    // Call 0: pre-tx due check; Call 1: locked in-tx schedule read.
    expect(scheduleCalls.length).toBeGreaterThanOrEqual(2);
    expect(scheduleCalls[0]?.[0]?.select).toEqual({
      enabled: true,
      nextMonth: true,
      nextDueAt: true,
    });
    expect(scheduleCalls[1]?.[0]?.select).toBeDefined();
    expect(scheduleCalls[1]?.[0]?.select).not.toHaveProperty("openingBaseline");

    expect(reportFindFirst).toHaveBeenCalledTimes(1);
    const existingMonthArgs = (
      reportFindFirst.mock.calls[0] as unknown as [
        { select?: Record<string, unknown> },
      ]
    )[0];
    expect(existingMonthArgs?.select).toEqual({ id: true });
    expect(existingMonthArgs?.select).not.toHaveProperty("snapshot");
    expect(existingMonthArgs?.select).not.toHaveProperty("sourceBaseline");
  });

  it("findSchoolHoursIdentityCollapseConflict strips sources via SQL JSONB projection and resolves multi-owner tutors cleanly", async () => {
    const queryRaw = vi.fn(async () => [
      {
        headReportId: "rep-1",
        openingBaseline: {
          people: [
            {
              beneficiaryId: "tutor:t1",
              schoolAccountKey: "S-T1",
              components: ZERO_COMPONENTS,
              carryHours: "0",
              provenanceUserIds: [],
              provenanceTutorIds: ["t1"],
            },
          ],
          // sources omitted by SQL `- 'sources'`
        },
        headId: "rep-1",
        sourceBaseline: {
          people: [
            {
              beneficiaryId: "user:u2",
              schoolAccountKey: "S-U2",
              components: ZERO_COMPONENTS,
              carryHours: "0",
              provenanceUserIds: ["u2"],
              provenanceTutorIds: [],
            },
          ],
          consumedOpeningIds: [],
          // sources omitted by SQL `- 'sources'`
        },
      },
    ]);
    const scheduleFindUnique = vi.fn();
    const reportFindUnique = vi.fn();
    const db = {
      $queryRaw: queryRaw,
      schoolHoursSchedule: { findUnique: scheduleFindUnique },
      schoolHoursReport: { findUnique: reportFindUnique },
      user: {
        findMany: vi.fn(async () => [
          { id: "u1-dup", tutorId: "t1", mergedIntoId: "u1" },
          { id: "u1", tutorId: "t1", mergedIntoId: null },
          { id: "u2", tutorId: null, mergedIntoId: null },
        ]),
      },
      tutor: {
        findMany: vi.fn(async () => [
          { id: "t1", retainedOwner: { userId: "u1" } },
        ]),
      },
    } as unknown as DomainDb;

    // Repeated calls resolve t1 -> user:u1 without mutating indexed owner lists.
    const conflict = await findSchoolHoursIdentityCollapseConflict(db, {
      userIds: ["u1", "u2"],
      tutorIds: ["t1"],
    });
    expect(conflict).toMatchObject({
      combinedKeys: ["S-T1", "S-U2"],
      hasCommittedEntry: true,
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sqlText = (
      queryRaw.mock.calls[0] as unknown as [TemplateStringsArray]
    )[0].join("?");
    expect(sqlText).toContain(`- 'sources'`);
    expect(scheduleFindUnique).not.toHaveBeenCalled();
    expect(reportFindUnique).not.toHaveBeenCalled();
  });
});

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SCHOOL_HOURS_KEYS,
  buildSchoolHoursOwnershipIndex,
  detectDuplicateSchoolAccountKeys,
  detectSchoolHoursIdentityCollapseConflict,
  emptySchoolHoursBaseline,
  foldSchoolHoursPreviousPeople,
  mergeSchoolHoursOpeningPeople,
  minusSchoolHoursDecimal,
  normalizeSchoolHoursAccountKey,
  parseSchoolHoursBaseline,
  resolveSchoolHoursConsumedOpeningIds,
  resolveSchoolHoursPersonBeneficiary,
  sumSchoolHoursDecimal,
  sumSchoolHoursPreviousMonthAmount,
  validateSchoolHoursBaselineSources,
  zeroSchoolHoursComponents,
  type SchoolHoursAccountKeyReconciliation,
  type SchoolHoursBaselinePerson,
  type SchoolHoursBaselineSource,
} from "./accounting";

const ZERO = zeroSchoolHoursComponents();

function makePerson(
  overrides: Partial<SchoolHoursBaselinePerson> & {
    beneficiaryId: string;
    schoolAccountKey: string;
  },
): SchoolHoursBaselinePerson {
  return {
    components: { ...ZERO },
    carryHours: "0",
    provenanceUserIds: [],
    provenanceTutorIds: [],
    ...overrides,
  };
}

function makeSource(
  overrides: Partial<SchoolHoursBaselineSource> & {
    key: string;
    beneficiaryId: string;
    ownerId: string;
  },
): SchoolHoursBaselineSource {
  return {
    component: "earned",
    value: 1,
    ownerKind: "tutor",
    ...overrides,
  };
}

describe("school-hours/accounting CLI-safe module contract", () => {
  it("imports only CLI-safe dependencies (no db, env, email, next, trpc, or server-only)", () => {
    const source = readFileSync(
      path.join(import.meta.dirname, "accounting.ts"),
      "utf8",
    );
    const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(
      (match) => match[1]!,
    );
    expect(specifiers.sort()).toEqual([
      "../../../generated/prisma",
      "../school-hours-input",
      "../school-hours-posting",
      "zod",
    ]);
    expect(source).not.toMatch(/server-only/);
  });

  it("exposes Decimal arithmetic, zero components, key normalization, and baseline parsing", () => {
    expect(SCHOOL_HOURS_KEYS).toEqual([
      "earned",
      "extras",
      "deductions",
      "crew",
    ]);
    expect(zeroSchoolHoursComponents()).toEqual({
      earned: 0,
      extras: 0,
      deductions: 0,
      crew: 0,
    });
    expect(sumSchoolHoursDecimal(0.1, 0.2)).toBe(0.3);
    expect(minusSchoolHoursDecimal(0.3, 0.1)).toBe(0.2);
    expect(normalizeSchoolHoursAccountKey("  S-101  ")).toBe("S-101");
    expect(parseSchoolHoursBaseline(null)).toEqual(emptySchoolHoursBaseline());
    expect(parseSchoolHoursBaseline(undefined)).toEqual(
      emptySchoolHoursBaseline(),
    );
    const parsed = parseSchoolHoursBaseline({
      people: [
        {
          beneficiaryId: "user:u1",
          schoolAccountKey: "S1",
          components: { earned: 2, extras: 0, deductions: 0, crew: 0 },
          provenanceUserIds: ["u1"],
          provenanceTutorIds: [],
        },
      ],
      sources: [],
    });
    expect(parsed.people[0]?.carryHours).toBe("0");
  });
});

describe("buildSchoolHoursOwnershipIndex (O(N) pre-indexed ownership)", () => {
  it("resolves direct users, chained merges, cycles, dangling merges, tutor owners, retained owners, and conflicts", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [
        { id: "u1", tutorId: "t1", mergedIntoId: null },
        { id: "u2", tutorId: "t2", mergedIntoId: "u1" },
        { id: "u3", tutorId: null, mergedIntoId: "u2" },
        // Cycle: c1 <-> c2
        { id: "c1", tutorId: "tCycle", mergedIntoId: "c2" },
        { id: "c2", tutorId: null, mergedIntoId: "c1" },
        // Dangling merge target
        { id: "d1", tutorId: "tDangling", mergedIntoId: "missing" },
        // Two independent roots claiming the same tutor
        { id: "x1", tutorId: "tConflict", mergedIntoId: null },
        { id: "x2", tutorId: "tConflict", mergedIntoId: null },
        // Direct user + retainedOwner resolving to same root
        { id: "r1", tutorId: "tSame", mergedIntoId: null },
        { id: "r2", tutorId: null, mergedIntoId: "r1" },
        // Direct user + retainedOwner resolving to different roots
        { id: "m1", tutorId: "tRetainConflict", mergedIntoId: null },
        { id: "m2", tutorId: null, mergedIntoId: null },
      ],
      [
        { id: "t1", retainedOwner: null },
        { id: "t2", retainedOwner: null },
        { id: "tUnlinked", retainedOwner: null },
        { id: "tRetainedOnly", retainedOwner: { userId: "u3" } },
        { id: "tCycle", retainedOwner: null },
        { id: "tDangling", retainedOwner: null },
        { id: "tConflict", retainedOwner: null },
        { id: "tSame", retainedOwner: { userId: "r2" } },
        { id: "tRetainConflict", retainedOwner: { userId: "m2" } },
      ],
    );

    expect(index.rootUser("u1")).toBe("u1");
    expect(index.rootUser("u2")).toBe("u1");
    expect(index.rootUser("u3")).toBe("u1");
    expect(index.rootUser("c1")).toBeNull();
    expect(index.rootUser("d1")).toBeNull();
    expect(index.rootUser("unknown")).toBeNull();

    expect(index.tutorKey("t1")).toBe("user:u1");
    expect(index.tutorKey("t2")).toBe("user:u1");
    expect(index.tutorKey("tUnlinked")).toBe("tutor:tUnlinked");
    expect(index.tutorKey("tRetainedOnly")).toBe("user:u1");
    expect(index.tutorKey("tSame")).toBe("user:r1");
    expect(index.tutorKey("tCycle")).toBeNull();
    expect(index.tutorKey("tDangling")).toBeNull();
    expect(index.tutorKey("tConflict")).toBeNull();
    expect(index.tutorKey("tRetainConflict")).toBeNull();
    expect(index.tutorKey("missingTutor")).toBeNull();

    expect(index.resolveBeneficiary("user:u3")).toBe("user:u1");
    expect(index.resolveBeneficiary("tutor:t2")).toBe("user:u1");
    expect(index.resolveBeneficiary("tutor:tUnlinked")).toBe("tutor:tUnlinked");
    expect(index.resolveBeneficiary("user:c1")).toBeNull();
    expect(index.resolveBeneficiary("other:u1")).toBeNull();

    expect(index.hasOwner("user", "u1")).toBe(true);
    expect(index.hasOwner("user", "missing")).toBe(false);
    expect(index.hasOwner("tutor", "t1")).toBe(true);
    expect(index.hasOwner("tutor", "missing")).toBe(false);
  });

  it("handles thousands of users and tutors in linear time", () => {
    const count = 2_000;
    const users = Array.from({ length: count }, (_, i) => ({
      id: `u${i}`,
      tutorId: `t${i}`,
      mergedIntoId: null,
    }));
    const tutors = Array.from({ length: count }, (_, i) => ({
      id: `t${i}`,
      retainedOwner: null,
    }));
    const index = buildSchoolHoursOwnershipIndex(users, tutors);
    for (let i = 0; i < count; i++) {
      expect(index.tutorKey(`t${i}`)).toBe(`user:u${i}`);
    }
  });
});

describe("resolveSchoolHoursConsumedOpeningIds (legacy double-fold reconciliation)", () => {
  it("recognizes pre-commit linked tutor and merged user opening entries via provenance on legacy snapshots without consumedOpeningIds", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [
        { id: "u1", tutorId: "t1", mergedIntoId: null },
        { id: "u2", tutorId: null, mergedIntoId: "u1" },
        { id: "u3", tutorId: null, mergedIntoId: "u1" },
      ],
      [{ id: "t1", retainedOwner: null }],
    );

    const committedPeople = [
      makePerson({
        beneficiaryId: "user:u1",
        schoolAccountKey: "S001",
        components: { earned: 5, extras: 0, deductions: 0, crew: 0 },
        provenanceUserIds: ["u1", "u2"],
        provenanceTutorIds: ["t1"],
      }),
    ];
    const openingPeople = [
      // Pre-commit tutor entry later linked to u1 (must be consumed -> no double-fold)
      makePerson({
        beneficiaryId: "tutor:t1",
        schoolAccountKey: "S001",
        provenanceTutorIds: ["t1"],
      }),
      // Pre-commit merged account entry (must be consumed -> no double-fold)
      makePerson({
        beneficiaryId: "user:u2",
        schoolAccountKey: "S001",
        provenanceUserIds: ["u2"],
      }),
      // Post-commit independent participant that later merged into u1 with a distinct key (must NOT be swallowed)
      makePerson({
        beneficiaryId: "user:u3",
        schoolAccountKey: "S003",
        provenanceUserIds: ["u3"],
      }),
    ];

    const consumed = resolveSchoolHoursConsumedOpeningIds({
      committed: { people: committedPeople },
      openingPeople,
      resolveBeneficiary: index.resolveBeneficiary,
    });

    expect(consumed.has("tutor:t1")).toBe(true);
    expect(consumed.has("user:u2")).toBe(true);
    expect(consumed.has("user:u3")).toBe(false);
  });

  it("matches legacy opening entries by canonical beneficiary + normalized schoolAccountKey", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [
        { id: "u1", tutorId: null, mergedIntoId: null },
        { id: "uLegacy", tutorId: null, mergedIntoId: "u1" },
      ],
      [],
    );
    const consumed = resolveSchoolHoursConsumedOpeningIds({
      committed: {
        people: [
          makePerson({
            beneficiaryId: "user:u1",
            schoolAccountKey: "S001",
            provenanceUserIds: ["u1"],
          }),
        ],
      },
      openingPeople: [
        makePerson({
          beneficiaryId: "user:uLegacy",
          schoolAccountKey: " S001 ",
        }),
      ],
      resolveBeneficiary: index.resolveBeneficiary,
    });

    expect(consumed.has("user:uLegacy")).toBe(true);
  });

  it("honors explicit consumedOpeningIds on modern reports without dropping unconsumed entries", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [
        { id: "u1", tutorId: null, mergedIntoId: null },
        { id: "u2", tutorId: null, mergedIntoId: "u1" },
      ],
      [],
    );
    const consumed = resolveSchoolHoursConsumedOpeningIds({
      committed: {
        people: [
          makePerson({
            beneficiaryId: "user:u1",
            schoolAccountKey: "S001",
            provenanceUserIds: ["u1"],
          }),
        ],
        consumedOpeningIds: ["user:u1"],
      },
      openingPeople: [
        makePerson({ beneficiaryId: "user:u1", schoolAccountKey: "S001" }),
        makePerson({ beneficiaryId: "user:u2", schoolAccountKey: "S001" }),
      ],
      resolveBeneficiary: index.resolveBeneficiary,
    });

    expect([...consumed]).toEqual(["user:u1"]);
  });
});

describe("foldSchoolHoursPreviousPeople (provenance union, Decimal math, reconciliations)", () => {
  it("unions provenance user/tutor IDs without mutating inputs, sums Decimal components/carry, and honors head-pinned reconciliations", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [
        { id: "u1", tutorId: "t1", mergedIntoId: null },
        { id: "u2", tutorId: "t2", mergedIntoId: "u1" },
      ],
      [
        { id: "t1", retainedOwner: null },
        { id: "t2", retainedOwner: null },
      ],
    );

    const committedEntry = makePerson({
      beneficiaryId: "user:u1",
      schoolAccountKey: " S001 ",
      components: { earned: 0.1, extras: 1, deductions: 0, crew: 0.2 },
      carryHours: "0.04",
      provenanceUserIds: ["u1"],
      provenanceTutorIds: ["t1"],
    });
    const unconsumedOpeningEntry = makePerson({
      beneficiaryId: "user:u2",
      schoolAccountKey: "S002",
      components: { earned: 0.2, extras: 0.5, deductions: 0.1, crew: 0.1 },
      carryHours: "0.03",
      provenanceUserIds: ["u2", "u1"],
      provenanceTutorIds: ["t2", "t1"],
    });

    const conflicted = foldSchoolHoursPreviousPeople({
      committedPeople: [committedEntry],
      openingPeople: [unconsumedOpeningEntry],
      consumedOpeningIds: new Set(),
      headReportId: "head-1",
      resolveBeneficiary: index.resolveBeneficiary,
    });

    expect(conflicted.blockers).toEqual([
      {
        code: "ACCOUNT_MAPPING_CONFLICT",
        beneficiaryId: "user:u1",
        message: "Combined account balances have different school identifiers.",
      },
    ]);
    expect(conflicted.conflictingKeysByBeneficiary.get("user:u1")).toEqual([
      "S001",
      "S002",
    ]);
    const foldedPerson = conflicted.previous.get("user:u1")!;
    expect(foldedPerson.components).toEqual({
      earned: 0.3,
      extras: 1.5,
      deductions: 0.1,
      crew: 0.3,
    });
    expect(foldedPerson.carryHours).toBe("0.07");
    expect(foldedPerson.provenanceUserIds).toEqual(["u1", "u2"]);
    expect(foldedPerson.provenanceTutorIds).toEqual(["t1", "t2"]);
    // Original arrays must remain unmutated.
    expect(committedEntry.provenanceUserIds).toEqual(["u1"]);
    expect(committedEntry.provenanceTutorIds).toEqual(["t1"]);

    const reconciliation: SchoolHoursAccountKeyReconciliation = {
      beneficiaryId: "user:u1",
      canonicalKey: " S002 ",
      reconciledKeys: ["S002", "S001"],
      headReportId: "head-1",
    };
    const reconciled = foldSchoolHoursPreviousPeople({
      committedPeople: [committedEntry],
      openingPeople: [unconsumedOpeningEntry],
      consumedOpeningIds: new Set(),
      accountKeyReconciliations: [reconciliation],
      headReportId: "head-1",
      resolveBeneficiary: index.resolveBeneficiary,
    });
    expect(reconciled.blockers).toEqual([]);
    expect(reconciled.previous.get("user:u1")?.schoolAccountKey).toBe("S002");

    // Stale headReportId fails closed.
    const stale = foldSchoolHoursPreviousPeople({
      committedPeople: [committedEntry],
      openingPeople: [unconsumedOpeningEntry],
      consumedOpeningIds: new Set(),
      accountKeyReconciliations: [
        { ...reconciliation, headReportId: "head-0" },
      ],
      headReportId: "head-1",
      resolveBeneficiary: index.resolveBeneficiary,
    });
    expect(stale.blockers.map((b) => b.code)).toEqual([
      "ACCOUNT_MAPPING_CONFLICT",
    ]);
  });

  it("falls back to unique live provenance user when tutor profile is removed, and emits OWNER_MISSING otherwise", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [{ id: "u1", tutorId: null, mergedIntoId: null }],
      [],
    );
    expect(
      resolveSchoolHoursPersonBeneficiary(
        { beneficiaryId: "tutor:deleted", provenanceUserIds: ["u1"] },
        index.resolveBeneficiary,
      ),
    ).toBe("user:u1");

    const missing = foldSchoolHoursPreviousPeople({
      committedPeople: [
        makePerson({
          beneficiaryId: "tutor:deleted",
          schoolAccountKey: "S999",
          provenanceUserIds: [],
        }),
      ],
      openingPeople: [],
      consumedOpeningIds: new Set(),
      headReportId: "head-1",
      resolveBeneficiary: index.resolveBeneficiary,
    });
    expect(missing.blockers.map((b) => b.code)).toEqual(["OWNER_MISSING"]);
  });
});

describe("validateSchoolHoursBaselineSources (committed + unconsumed opening deduplication)", () => {
  it("validates both committed and unconsumed opening sources, deduplicates by key, and ignores consumed opening sources", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [
        { id: "u1", tutorId: "t1", mergedIntoId: null },
        { id: "u2", tutorId: "t2", mergedIntoId: null },
      ],
      [
        { id: "t1", retainedOwner: null },
        { id: "t2", retainedOwner: null },
      ],
    );

    const blockers = validateSchoolHoursBaselineSources({
      committedSources: [
        // Moved from user:u1 to user:u2
        makeSource({
          key: "session:moved",
          beneficiaryId: "user:u1",
          ownerId: "t1",
        }),
      ],
      openingSources: [
        // Duplicate of committed key (must not produce duplicate blocker)
        makeSource({
          key: "session:moved",
          beneficiaryId: "user:u1",
          ownerId: "t1",
        }),
        // Consumed opening source whose owner disappeared (must be skipped)
        makeSource({
          key: "session:consumed",
          beneficiaryId: "tutor:tConsumed",
          ownerId: "tConsumed",
        }),
        // Unconsumed opening source whose owner disappeared (MUST be checked even with committed head!)
        makeSource({
          key: "session:unconsumed-missing",
          beneficiaryId: "tutor:tGone",
          ownerId: "tGone",
        }),
      ],
      consumedOpeningIds: new Set(["tutor:tConsumed"]),
      currentSources: [
        makeSource({
          key: "session:moved",
          beneficiaryId: "user:u2",
          ownerId: "t2",
        }),
      ],
      resolveBeneficiary: index.resolveBeneficiary,
      hasOwner: index.hasOwner,
    });

    expect(blockers).toEqual([
      {
        code: "SOURCE_OWNER_CHANGED",
        beneficiaryId: "user:u2",
        message:
          "A previously reported source moved to another owner. Reconcile ownership first.",
      },
      {
        code: "OWNER_MISSING",
        beneficiaryId: "tutor:tGone",
        message:
          "A source owner disappeared together with reported evidence. Restore or reconcile the account first.",
      },
    ]);
  });
});

describe("detectDuplicateSchoolAccountKeys", () => {
  it("flags independent beneficiaries sharing a normalized key or conflicting key", () => {
    const previous = new Map<string, SchoolHoursBaselinePerson>([
      [
        "user:a",
        makePerson({ beneficiaryId: "user:a", schoolAccountKey: "S001" }),
      ],
      [
        "user:b",
        makePerson({ beneficiaryId: "user:b", schoolAccountKey: " S001 " }),
      ],
      [
        "user:c",
        makePerson({ beneficiaryId: "user:c", schoolAccountKey: "S002" }),
      ],
      [
        "user:d",
        makePerson({ beneficiaryId: "user:d", schoolAccountKey: "S003" }),
      ],
    ]);
    // user:c also has an unresolved conflicting key S003 shared with user:d
    const conflicting = new Map<string, string[]>([
      ["user:c", ["S002", "S003"]],
    ]);

    const blockers = detectDuplicateSchoolAccountKeys(previous, conflicting);
    expect(blockers).toEqual([
      {
        code: "DUPLICATE_ACCOUNT_MAPPING",
        beneficiaryId: "user:b",
        message: "Two independent participants share one school identifier.",
      },
      {
        code: "DUPLICATE_ACCOUNT_MAPPING",
        beneficiaryId: "user:d",
        message: "Two independent participants share one school identifier.",
      },
    ]);
  });

  it("returns no blockers when all independent beneficiaries have distinct keys", () => {
    const previous = new Map<string, SchoolHoursBaselinePerson>([
      [
        "user:a",
        makePerson({ beneficiaryId: "user:a", schoolAccountKey: "S001" }),
      ],
      [
        "user:b",
        makePerson({ beneficiaryId: "user:b", schoolAccountKey: "S002" }),
      ],
    ]);
    expect(detectDuplicateSchoolAccountKeys(previous)).toEqual([]);
  });
});

describe("mergeSchoolHoursOpeningPeople, sumSchoolHoursPreviousMonthAmount, and detectSchoolHoursIdentityCollapseConflict", () => {
  it("replaces superseded opening entries by canonical beneficiary and sorts output", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [
        { id: "u1", tutorId: "t1", mergedIntoId: null },
        { id: "u2", tutorId: null, mergedIntoId: null },
      ],
      [{ id: "t1", retainedOwner: null }],
    );
    const merged = mergeSchoolHoursOpeningPeople({
      existingPeople: [
        makePerson({ beneficiaryId: "tutor:t1", schoolAccountKey: "S1" }),
        makePerson({ beneficiaryId: "user:u2", schoolAccountKey: "S2" }),
      ],
      reviewedPeople: [
        makePerson({ beneficiaryId: "user:u1", schoolAccountKey: "S1-NEW" }),
      ],
      resolveBeneficiary: index.resolveBeneficiary,
    });
    expect([...merged.supersededOpeningIds]).toEqual(["tutor:t1"]);
    expect(merged.people.map((p) => p.beneficiaryId)).toEqual([
      "user:u1",
      "user:u2",
    ]);
  });

  it("combines non-null previousMonthAmount values with exact Decimal arithmetic", () => {
    expect(sumSchoolHoursPreviousMonthAmount(undefined)).toBeNull();
    expect(
      sumSchoolHoursPreviousMonthAmount([{ previousMonthAmount: null }]),
    ).toBeNull();
    expect(
      sumSchoolHoursPreviousMonthAmount([
        { previousMonthAmount: 0.1 },
        { previousMonthAmount: null },
        { previousMonthAmount: 0.2 },
      ]),
    ).toBe(0.3);
  });

  it("detects identity collapse conflicts when independent beneficiaries hold distinct keys", () => {
    const index = buildSchoolHoursOwnershipIndex(
      [
        { id: "u1", tutorId: null, mergedIntoId: null },
        { id: "u2", tutorId: null, mergedIntoId: null },
      ],
      [],
    );
    const conflict = detectSchoolHoursIdentityCollapseConflict({
      committedPeople: [
        makePerson({ beneficiaryId: "user:u1", schoolAccountKey: "S001" }),
      ],
      openingPeople: [
        makePerson({ beneficiaryId: "user:u2", schoolAccountKey: "S002" }),
      ],
      consumedOpeningIds: new Set(),
      headReportId: "head-1",
      resolveBeneficiary: index.resolveBeneficiary,
      candidateBeneficiaryIds: ["user:u1", "user:u2"],
    });
    expect(conflict).toEqual({
      combinedKeys: ["S001", "S002"],
      beneficiaryKeys: {
        "user:u1": ["S001"],
        "user:u2": ["S002"],
      },
      hasCommittedEntry: true,
    });
  });
});

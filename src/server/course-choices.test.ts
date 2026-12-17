import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../generated/prisma";
import type { TransactionDb } from "./transactions";

const mocks = vi.hoisted(() => ({
  lockCatalogue: vi.fn(async () => undefined),
}));

vi.mock("./qualifications", () => ({
  lockCatalogue: mocks.lockCatalogue,
}));

import { ACTIVE_COURSE_SUBJECT_WHERE, courseChoices } from "./course-choices";
import { validateChoices } from "./student-signup-validation";

type SubjectRow = {
  id: string;
  name: string;
  baseName: string;
  active: boolean;
  levelId: string | null;
  level: { id: string; rank: number; prefix: string; active: boolean } | null;
  group: { id: string; name: string; rank: number } | null;
};

/** Evaluates the subset of Prisma.SubjectWhereInput used by courseChoices and validateChoices. */
function matchesSubjectWhere(
  row: SubjectRow,
  where: Prisma.SubjectWhereInput | undefined,
): boolean {
  if (!where) return true;
  if (where.active !== undefined && row.active !== where.active) return false;
  if (where.levelId === null && row.levelId !== null) return false;
  if (typeof where.levelId === "string" && row.levelId !== where.levelId)
    return false;
  if (where.id && typeof where.id === "object" && "in" in where.id) {
    const allowed = (where.id as { in?: readonly string[] }).in ?? [];
    if (!allowed.includes(row.id)) return false;
  }
  if (
    where.level &&
    typeof where.level === "object" &&
    "active" in where.level
  ) {
    if (!row.level || row.level.active !== where.level.active) return false;
  }
  if (Array.isArray(where.AND)) {
    if (!where.AND.every((clause) => matchesSubjectWhere(row, clause)))
      return false;
  }
  if (Array.isArray(where.OR)) {
    if (!where.OR.some((clause) => matchesSubjectWhere(row, clause)))
      return false;
  }
  return true;
}

const levels = [
  { id: "lvl-std", rank: 0, prefix: "", active: true },
  { id: "lvl-honors", rank: 1, prefix: "Honors", active: true },
  { id: "lvl-ap", rank: 2, prefix: "AP", active: false },
];

const catalogue: SubjectRow[] = [
  {
    id: "subj-unlevelled",
    name: "Biology",
    baseName: "Biology",
    active: true,
    levelId: null,
    level: null,
    group: null,
  },
  {
    id: "subj-std",
    name: "Calculus",
    baseName: "Calculus",
    active: true,
    levelId: "lvl-std",
    level: levels[0]!,
    group: { id: "grp-calc", name: "Calculus", rank: 0 },
  },
  {
    id: "subj-ap-inactive-level",
    name: "AP Calculus AB",
    baseName: "Calculus AB",
    active: true,
    levelId: "lvl-ap",
    level: levels[2]!,
    group: { id: "grp-calc", name: "Calculus", rank: 0 },
  },
  {
    id: "subj-ap-other-inactive-level",
    name: "AP Chemistry",
    baseName: "Chemistry",
    active: true,
    levelId: "lvl-ap",
    level: levels[2]!,
    group: { id: "grp-chem", name: "Chemistry", rank: 1 },
  },
  {
    id: "subj-inactive",
    name: "Honors Calculus",
    baseName: "Calculus",
    active: false,
    levelId: "lvl-honors",
    level: levels[1]!,
    group: { id: "grp-calc", name: "Calculus", rank: 0 },
  },
];

function createMockTx() {
  const queryRaw = vi.fn(async () => []);
  const subjectFindMany = vi.fn(
    async ({ where }: { where?: Prisma.SubjectWhereInput } = {}) =>
      catalogue.filter((row) => matchesSubjectWhere(row, where)),
  );
  const subjectCount = vi.fn(
    async ({ where }: { where?: Prisma.SubjectWhereInput } = {}) =>
      catalogue.filter((row) => matchesSubjectWhere(row, where)).length,
  );
  const subjectLevelFindMany = vi.fn(async () =>
    levels.map(({ id, rank, prefix }) => ({ id, rank, prefix })),
  );
  const timeSlotCount = vi.fn(
    async ({ where }: { where: { id: { in: string[] }; active: boolean } }) =>
      where.id.in.filter((id) => id === "slot-1" || id === "slot-2").length,
  );
  return {
    tx: {
      $queryRaw: queryRaw,
      subject: {
        findMany: subjectFindMany,
        count: subjectCount,
      },
      subjectLevel: {
        findMany: subjectLevelFindMany,
      },
      timeSlot: {
        count: timeSlotCount,
      },
    } as unknown as TransactionDb,
    queryRaw,
    subjectFindMany,
    subjectCount,
  };
}

const baseSurvey = {
  englishName: "Sam Tutee",
  email: "sam@example.test",
  preferredContact: "WeChat: sam",
  gradeLevel: "10",
  firstChoiceId: "subj-std",
  secondChoiceId: undefined as string | undefined,
  slotIds: ["slot-1", "slot-2"],
  signatureName: "Sam Tutee",
  agreed: true as const,
  policyRevision: "rev-1",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("courseChoices + ACTIVE_COURSE_SUBJECT_WHERE (#1287)", () => {
  it("excludes subjects whose SubjectLevel is inactive while retaining unlevelled and active-level offerings", async () => {
    const { tx } = createMockTx();
    const active = await courseChoices(tx, ACTIVE_COURSE_SUBJECT_WHERE);
    expect(active.map((s) => s.id)).toEqual(["subj-unlevelled", "subj-std"]);
  });

  it("still returns all offerings when called without an active filter", async () => {
    const { tx } = createMockTx();
    const all = await courseChoices(tx);
    expect(all.map((s) => s.id)).toEqual([
      "subj-unlevelled",
      "subj-std",
      "subj-inactive",
      "subj-ap-inactive-level",
      "subj-ap-other-inactive-level",
    ]);
  });
});

describe("validateChoices (#1287)", () => {
  it("accepts active unlevelled and active-level choices and acquires locks in WRITE mode", async () => {
    const { tx, queryRaw } = createMockTx();
    const ok = await validateChoices(tx, {
      ...baseSurvey,
      firstChoiceId: "subj-std",
      secondChoiceId: "subj-unlevelled",
    });
    expect(ok).toBe(true);
    expect(mocks.lockCatalogue).toHaveBeenCalledTimes(1);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("skips locks in READ_ONLY mode while enforcing deactivated-level rejection", async () => {
    const { tx, queryRaw } = createMockTx();
    const ok = await validateChoices(
      tx,
      {
        ...baseSurvey,
        firstChoiceId: "subj-ap-inactive-level",
      },
      [],
      "READ_ONLY",
    );
    expect(ok).toBe(false);
    expect(mocks.lockCatalogue).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("rejects newly chosen subjects whose SubjectLevel is inactive (first or second choice)", async () => {
    const { tx } = createMockTx();
    expect(
      await validateChoices(tx, {
        ...baseSurvey,
        firstChoiceId: "subj-ap-inactive-level",
      }),
    ).toBe(false);
    expect(
      await validateChoices(tx, {
        ...baseSurvey,
        firstChoiceId: "subj-std",
        secondChoiceId: "subj-ap-inactive-level",
      }),
    ).toBe(false);
  });

  it("rejects newly chosen subjects whose own active flag is false", async () => {
    const { tx } = createMockTx();
    expect(
      await validateChoices(tx, {
        ...baseSurvey,
        firstChoiceId: "subj-inactive",
      }),
    ).toBe(false);
  });

  it("preserves grandfathered retainedSubjectIds with an inactive SubjectLevel while still rejecting newly chosen inactive-level subjects", async () => {
    const { tx } = createMockTx();
    // Retained deactivated-level choice + active new choice => allowed
    expect(
      await validateChoices(
        tx,
        {
          ...baseSurvey,
          firstChoiceId: "subj-ap-inactive-level",
          secondChoiceId: "subj-std",
        },
        ["subj-ap-inactive-level"],
      ),
    ).toBe(true);

    // Retained deactivated-level choice + ANOTHER newly chosen deactivated-level choice => rejected
    expect(
      await validateChoices(
        tx,
        {
          ...baseSurvey,
          firstChoiceId: "subj-ap-inactive-level",
          secondChoiceId: "subj-ap-other-inactive-level",
        },
        ["subj-ap-inactive-level"],
      ),
    ).toBe(false);

    // Duplicate retained choice => rejected
    expect(
      await validateChoices(
        tx,
        {
          ...baseSurvey,
          firstChoiceId: "subj-ap-inactive-level",
          secondChoiceId: "subj-ap-inactive-level",
        },
        ["subj-ap-inactive-level"],
      ),
    ).toBe(false);
  });
});

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  executionParticipantId,
  executionParticipantIdsBatch,
  executionSourceIds,
  executionSourceIdsBatch,
} from "./participant-execution";
import {
  studentRequestExecutionAssignments,
  studentRequestExecutionAssignmentsBatch,
} from "./student-request-execution";
import {
  batchStudentScheduleRequestSources,
  studentRequestRows,
} from "./student-workflow";
import {
  getNavQueueCounts,
  getPendingSignupSummary,
} from "./admin/queue-counts";
import {
  historicalAcademicSnapshot,
  historicalAcademicSnapshotsBatch,
} from "./historical-academic-snapshot";
import {
  notificationOwnershipWhere,
  quarterBlockAccountWhere,
} from "./history-row-ownership";
import type { DomainDb } from "./transactions";

function countCalls(fns: ReturnType<typeof vi.fn>[]) {
  return fns.reduce((sum, fn) => sum + fn.mock.calls.length, 0);
}

describe("database query scalability & O(1) batching regressions", () => {
  it("batches participant execution resolution in 1 query regardless of participant count", async () => {
    const consolidations = Array.from({ length: 100 }, (_, i) => ({
      kind: "TUTEE",
      sourceId: `old-${i}`,
      targetId: i % 2 === 0 ? `mid-${i}` : `cur-${i}`,
      active: true,
    })).concat(
      Array.from({ length: 50 }, (_, i) => ({
        kind: "TUTEE",
        sourceId: `mid-${i * 2}`,
        targetId: `cur-${i * 2}`,
        active: true,
      })),
    );
    const byKey = new Map(consolidations.map((r) => [r.sourceId, r]));
    const findUnique = vi.fn(
      async ({ where }: { where: { kind_sourceId: { sourceId: string } } }) =>
        byKey.get(where.kind_sourceId.sourceId) ?? null,
    );
    const findMany = vi.fn(async () => consolidations);
    const db = {
      participantConsolidation: { findUnique, findMany },
    } as unknown as DomainDb;

    const sourceIds = [
      ...Array.from({ length: 100 }, (_, i) => `old-${i}`),
      ...Array.from({ length: 100 }, (_, i) => `standalone-${i}`),
    ];

    const batched = await executionParticipantIdsBatch(db, "TUTEE", sourceIds);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findUnique).not.toHaveBeenCalled();

    // Verify exact equivalence with single-row executionParticipantId on sampled chains.
    for (const id of ["old-0", "old-1", "old-42", "standalone-7"]) {
      expect(batched.get(id)).toBe(
        await executionParticipantId(db, "TUTEE", id),
      );
    }

    findMany.mockClear();
    const targets = Array.from({ length: 100 }, (_, i) => `cur-${i}`);
    const sourcesBatch = await executionSourceIdsBatch(db, "TUTEE", targets);
    expect(findMany).toHaveBeenCalledTimes(1);
    for (const target of ["cur-0", "cur-1", "cur-42"]) {
      const expected = await executionSourceIds(db, "TUTEE", target);
      expect(new Set(sourcesBatch.get(target))).toEqual(new Set(expected));
    }
  });

  it("batches studentRequestExecutionAssignments in O(1) queries for 200+ surveys", async () => {
    const N = 200;
    const surveys = Array.from({ length: N }, (_, i) => ({
      id: `survey-${i}`,
      tuteeId: `tutee-${i}`,
      intakeTermId: "term-active",
    }));

    // Half explicit mappings (including released tombstones), half legacy links.
    const explicitMappings = surveys.slice(0, 100).map((s, i) => ({
      surveyId: s.id,
      pairingId: `pairing-${i}`,
      tuteeId: s.tuteeId,
      sourceTuteeId: s.tuteeId,
      releasedAt: i % 5 === 0 ? new Date("2026-01-01T00:00:00Z") : null,
    }));
    const successors = [
      {
        sourcePairingId: "pairing-superseded",
        targetPairingId: "pairing-target",
      },
    ];
    const pairingTutees = surveys.map((s, i) => ({
      pairingId: i === 150 ? "pairing-target" : `pairing-${i}`,
      tuteeId: s.tuteeId,
      pairing: { termId: "term-active", term: { active: true } },
    }));

    const mappingFindMany = vi.fn(
      async ({ where }: { where: { surveyId: string | { in: string[] } } }) => {
        if (typeof where.surveyId === "string") {
          return explicitMappings.filter((m) => m.surveyId === where.surveyId);
        }
        const set = new Set(where.surveyId.in);
        return explicitMappings.filter((m) => set.has(m.surveyId));
      },
    );
    const successorFindMany = vi.fn(async () => successors);
    const pairingTuteeFindMany = vi.fn(
      async ({
        where,
        select,
      }: {
        where: {
          tuteeId?: string | { in: string[] };
          pairingId?: { in?: string[]; notIn?: string[] };
          OR?: { pairingId: string; tuteeId: string }[];
        };
        select?: { pairing?: unknown };
      }) => {
        const excluded = new Set(where.pairingId?.notIn ?? []);
        const included = where.pairingId?.in
          ? new Set(where.pairingId.in)
          : null;
        return pairingTutees
          .filter((pt) => {
            if (excluded.has(pt.pairingId)) return false;
            if (included && !included.has(pt.pairingId)) return false;
            if (where.OR) {
              return where.OR.some(
                (cond) =>
                  cond.pairingId === pt.pairingId &&
                  cond.tuteeId === pt.tuteeId,
              );
            }
            if (typeof where.tuteeId === "string") {
              return pt.tuteeId === where.tuteeId;
            }
            if (where.tuteeId && "in" in where.tuteeId) {
              return where.tuteeId.in.includes(pt.tuteeId);
            }
            return true;
          })
          .map((pt) =>
            select?.pairing
              ? pt
              : { pairingId: pt.pairingId, tuteeId: pt.tuteeId },
          );
      },
    );

    const db = {
      studentRequestExecutionAssignment: { findMany: mappingFindMany },
      pairingExecutionSuccessor: { findMany: successorFindMany },
      pairingTutee: { findMany: pairingTuteeFindMany },
    } as unknown as DomainDb;

    const batched = await studentRequestExecutionAssignmentsBatch(db, surveys);
    const batchedQueries = countCalls([
      mappingFindMany,
      successorFindMany,
      pairingTuteeFindMany,
    ]);
    // 4 total queries for 200 surveys (vs ~700 queries previously -> >100x reduction).
    expect(batchedQueries).toBeLessThanOrEqual(4);

    // Verify exact parity with single-row helper across explicit, released, legacy, and successor-target rows.
    for (const idx of [0, 1, 5, 99, 100, 150, 199]) {
      const row = surveys[idx]!;
      const single = await studentRequestExecutionAssignments(db, row);
      expect(batched.get(row.id)).toEqual(single);
    }
    // Row 0 had releasedAt != null -> must stay empty (tombstone never revives legacy).
    expect(batched.get("survey-0")).toEqual([]);
    // Row 150 was on pairing-target (a successor target without explicit mapping) -> excluded from legacy.
    expect(batched.get("survey-150")).toEqual([]);
    // Row 1 (explicit active) and Row 100 (legacy active) -> resolved.
    expect(batched.get("survey-1")).toHaveLength(1);
    expect(batched.get("survey-100")).toHaveLength(1);
  });

  it("keeps studentRequestRows and getNavQueueCounts O(1) SQL queries for 200 open surveys", async () => {
    const N = 200;
    const surveys = Array.from({ length: N }, (_, i) => ({
      id: `sv-${i}`,
      email: `s${i}@example.test`,
      intakeTermId: "term-1",
      tuteeId: `tu-${i}`,
      state: "OPEN" as const,
      confirmedAt: i < 160 ? new Date("2026-09-01T00:00:00Z") : null,
      invalidatedAt: i >= 180 ? new Date("2026-09-02T00:00:00Z") : null,
      invalidReason: null,
      invalidatedById: null,
      invalidatedByName: null,
      invalidityVersion: 0,
      submittedAt: new Date(2026, 8, 1, 0, i),
      editedAt: null,
      currentVersion: 0,
      firstAssignedAt: null,
      verificationDueAt: null,
      lastLinkSentAt: null,
      payload: {
        englishName: `Student ${i}`,
        email: `s${i}@example.test`,
        preferredContact: `s${i}@example.test`,
        firstChoiceId: "subj-math",
        slotIds: ["slot-1"],
        agreed: true,
        policyRevision: "rev-1",
      },
      currentPayload: null,
      reviews: [],
      signupAppeals: [],
    }));

    const queryCalls: string[] = [];
    const track = <T>(name: string, impl: (...args: unknown[]) => Promise<T>) =>
      vi.fn(async (...args: unknown[]) => {
        queryCalls.push(name);
        return impl(...args);
      });

    const tuteeFindMany = track("tutee.findMany", async (arg: unknown) => {
      // Ensure studentRequestRows no longer requests the unused `pairings` include.
      const opts = arg as { include?: Record<string, unknown> } | undefined;
      expect(opts?.include?.pairings).toBeUndefined();
      return [];
    });
    const timeSlotFindMany = track("timeSlot.findMany", async () => [
      {
        id: "slot-1",
        label: "Mon 3:30",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 975,
        active: true,
      },
    ]);

    const tx = {
      term: {
        findFirst: track("term.findFirst", async () => ({ id: "term-1" })),
      },
      studentSurvey: {
        findMany: track("studentSurvey.findMany", async () => surveys),
      },
      subject: {
        findMany: track("subject.findMany", async () => [
          { id: "subj-math", name: "Math" },
        ]),
      },
      tutee: { findMany: tuteeFindMany },
      timeSlot: { findMany: timeSlotFindMany },
      tuteeRequestInvalidity: {
        findMany: track("tuteeRequestInvalidity.findMany", async () => []),
      },
      studentRequestReview: {
        count: track("studentRequestReview.count", async () => 3),
      },
      studentRequestExecutionAssignment: {
        findMany: track(
          "studentRequestExecutionAssignment.findMany",
          async () => [],
        ),
      },
      pairingExecutionSuccessor: {
        findMany: track("pairingExecutionSuccessor.findMany", async () => []),
      },
      pairingTutee: {
        findMany: track("pairingTutee.findMany", async () =>
          surveys.slice(0, 60).map((s, i) => ({
            pairingId: `p-${i}`,
            tuteeId: s.tuteeId,
            pairing: { termId: "term-1" },
          })),
        ),
      },
      pairing: {
        findMany: track("pairing.findMany", async () =>
          surveys.slice(0, 60).map((_, i) => ({
            id: `p-${i}`,
            subject: "Math",
            tutor: { englishName: "Tutor A", user: { username: "tutora" } },
          })),
        ),
      },
      programFeature: {
        findMany: track("programFeature.findMany", async () => []),
      },
      programSettings: {
        findUnique: track("programSettings.findUnique", async () => null),
      },
      $queryRaw: track("$queryRaw", async () => [
        {
          tutorApplications: 2,
          tutorRequests: 1,
          tuteeRequests: 1,
          accountAppeals: 0,
          translationDrafts: 0,
          studentSupport: 1,
          pendingCards: 2,
          sessionFlags: 1,
          crewApplications: 0,
          crewRequests: 0,
          approvals: 4,
        },
      ]),
    };
    const db = {
      ...tx,
      $transaction: async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx),
    } as unknown as DomainDb;

    // 1. Hot request-board query: 200 surveys -> <= 10 SQL queries (vs ~810 previously).
    queryCalls.length = 0;
    const boardRows = await studentRequestRows(db, undefined, undefined, true);
    expect(boardRows).toHaveLength(N);
    expect(queryCalls.length).toBeLessThanOrEqual(10);

    // 2. Hot sidebar navQueueCounts: 200 surveys -> <= 12 SQL queries total
    //    and skips timeSlot / tutee availability queries completely!
    queryCalls.length = 0;
    timeSlotFindMany.mockClear();
    const counts = await getNavQueueCounts(db, "ADMIN");
    expect(timeSlotFindMany).not.toHaveBeenCalled();
    expect(queryCalls.length).toBeLessThanOrEqual(12);
    // 160 open confirmed - 60 matched = 100 unmatched + 3 pending reviews = 103
    expect(counts.signupRequests).toBe(103);
    expect(counts.approvals).toBe(4);
    expect(counts.activity).toBe(103 + 2 + 1 + 1 + 1 + 2 + 1 + 4);

    // 3. Lightweight getPendingSignupSummary matches exact counts.
    queryCalls.length = 0;
    const summary = await getPendingSignupSummary(db);
    expect(summary.matchingCount).toBe(100);
    expect(summary.unverifiedCount).toBe(20);
    expect(summary.studentReviewsCount).toBe(3);
    expect(queryCalls.length).toBeLessThanOrEqual(10);
  });

  it("batches tutorRoster schedule request sources in O(1) queries for 50 members", async () => {
    const members = Array.from({ length: 50 }, (_, i) => ({
      pairingId: `p-${i}`,
      tuteeId: `t-${i}`,
      termId: "term-1",
    }));
    const calls: string[] = [];
    const track = <T>(name: string, value: T) =>
      vi.fn(async () => {
        calls.push(name);
        return value;
      });
    const db = {
      pairingExecutionSuccessor: { findMany: track("successor", []) },
      studentRequestExecutionAssignment: { findMany: track("execAssign", []) },
      studentSurvey: {
        findMany: track(
          "survey",
          members.map((m, i) => ({
            id: `sv-${i}`,
            tuteeId: m.tuteeId,
            intakeTermId: "term-1",
            submittedAt: new Date("2026-09-01T00:00:00Z"),
            confirmedAt: new Date("2026-09-01T01:00:00Z"),
            verificationDueAt: null,
            editedAt: null,
            payload: { englishName: `Learner ${i}` },
            currentPayload: null,
            reviews: [],
          })),
        ),
      },
      term: { findMany: track("term", [{ id: "term-1", name: "26-27 Q1" }]) },
      pairingTutee: {
        findMany: track(
          "pairingTutee",
          members.map((m) => ({
            pairingId: m.pairingId,
            tuteeId: m.tuteeId,
            pairing: { termId: "term-1", term: { name: "26-27 Q1" } },
          })),
        ),
      },
    } as unknown as DomainDb;

    const map = await batchStudentScheduleRequestSources(
      db,
      "tutor-1",
      members,
    );
    expect(map.size).toBe(50);
    // 7 constant queries for 50 members (vs ~500+ queries previously).
    expect(calls.length).toBeLessThanOrEqual(7);
    expect(map.get("p-0:t-0")?.sources).toHaveLength(1);
    expect(map.get("p-49:t-49")?.sources[0]?.name).toBe("Learner 49");
  });

  it("batches historicalAcademicSnapshotsBatch in <=7 queries with identical fingerprints", async () => {
    const tutees = Array.from({ length: 20 }, (_, i) => ({
      id: `tu-${i}`,
      englishName: `Tutee ${i}`,
      gradeLevel: "10",
      academicallyGraduated: false,
      intakeTermId: "term-24",
      user: { id: `u-${i}` },
    }));
    const tutors = Array.from({ length: 10 }, (_, i) => ({
      id: `tr-${i}`,
      englishName: `Tutor ${i}`,
      gradeLevel: 11,
      academicallyGraduated: false,
      gradeSchoolYear: "24-25",
      gradeConfirmedAt: null,
      user: null,
    }));
    const users = tutees.map((t) => ({
      id: t.user.id,
      name: t.englishName,
      profileVersion: 1,
      academicProfile: null,
      mergedIntoId: null,
    }));
    const terms = [{ id: "term-24", schoolYear: "24-25" }];

    let totalQueries = 0;
    const bump = () => {
      totalQueries += 1;
    };
    const db = {
      historicalAcademicRecord: {
        findMany: vi.fn(async () => {
          bump();
          return [];
        }),
        findUnique: vi.fn(async () => {
          bump();
          return null;
        }),
      },
      tutee: {
        findMany: vi.fn(async () => {
          bump();
          return tutees;
        }),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          bump();
          return tutees.find((t) => t.id === where.id) ?? null;
        }),
      },
      tutor: {
        findMany: vi.fn(async () => {
          bump();
          return tutors;
        }),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          bump();
          return tutors.find((t) => t.id === where.id) ?? null;
        }),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => {
          bump();
          return [];
        }),
        findUnique: vi.fn(async () => {
          bump();
          return null;
        }),
      },
      tutorProfileOwnership: {
        findMany: vi.fn(async () => {
          bump();
          return [];
        }),
        findUnique: vi.fn(async () => {
          bump();
          return null;
        }),
      },
      term: {
        findMany: vi.fn(async () => {
          bump();
          return terms;
        }),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          bump();
          return terms.find((t) => t.id === where.id) ?? null;
        }),
      },
      user: {
        findMany: vi.fn(
          async ({ where }: { where: { id: { in: string[] } } }) => {
            bump();
            return users.filter((u) => where.id.in.includes(u.id));
          },
        ),
      },
    } as unknown as DomainDb;

    const ids = [
      ...tutees.map((t) => `legacy-tutee:${t.id}`),
      ...tutors.map((t) => `legacy-tutor:${t.id}`),
    ];
    const batch = await historicalAcademicSnapshotsBatch(db, ids);
    // 7 queries for 30 records (vs 180 queries sequentially).
    expect(totalQueries).toBeLessThanOrEqual(7);

    // Byte-for-byte identical fingerprint & payload against single-record reader.
    for (const recordId of [
      "legacy-tutee:tu-0",
      "legacy-tutee:tu-19",
      "legacy-tutor:tr-5",
    ]) {
      const single = await historicalAcademicSnapshot(db, recordId);
      const batched = batch.get(recordId)!;
      expect(batched.preserved).toBe(false);
      expect(batched.fingerprint).toBe(single.fingerprint);
      expect(batched.original).toEqual(single.original);
      expect(batched.current).toEqual(single.current);
      expect(batched.owners).toEqual(single.owners);
    }
  });

  it("omits OR/notIn predicates in history-row-ownership when no overrides exist", async () => {
    const db = {
      user: {
        findUnique: vi.fn(async () => ({
          mergedIntoId: null,
          recoveryVoidedAt: null,
        })),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn(async () => []),
      },
      historyRowOwnership: {
        findMany: vi.fn(async () => []),
      },
    } as unknown as DomainDb;

    expect(await notificationOwnershipWhere(db, "user-1")).toEqual({
      userId: { in: ["user-1"] },
    });
    expect(await quarterBlockAccountWhere(db, "user-1")).toEqual({
      userId: { in: ["user-1"] },
    });
  });

  it("keeps every index in the performance migration in exact parity with prisma/schema.prisma", () => {
    const schema = readFileSync(
      resolve(process.cwd(), "prisma/schema.prisma"),
      "utf8",
    );
    const migration = readFileSync(
      resolve(
        process.cwd(),
        "prisma/migrations/20261211120000_perf_query_indexes/migration.sql",
      ),
      "utf8",
    );
    const createIndexRegex = /CREATE INDEX "([^"]+)" ON "([^"]+)"\(([^)]+)\);/g;
    const matches = [...migration.matchAll(createIndexRegex)];
    expect(matches.length).toBeGreaterThanOrEqual(45);

    for (const [, indexName, modelName, rawCols] of matches) {
      const cols = rawCols!
        .split(",")
        .map((c) => c.trim().replace(/^"|"$/g, ""));
      // Verify Prisma default naming convention: <Model>_<col1>_<col2>_idx
      expect(indexName).toBe(`${modelName}_${cols.join("_")}_idx`);

      // Verify model block in schema.prisma declares @@index([cols])
      const modelMatch = new RegExp(
        `model\\s+${modelName}\\s*\\{([\\s\\S]*?)\\n\\}`,
      ).exec(schema);
      expect(
        modelMatch,
        `Missing model ${modelName} in schema.prisma`,
      ).toBeTruthy();
      expect(
        modelMatch![1],
        `Missing @@index([${cols.join(", ")}]) on model ${modelName}`,
      ).toContain(`@@index([${cols.join(", ")}])`);
    }
  });

  it("keeps Round-2 CONCURRENTLY index and EmailDelivery SetNull migrations safe and in exact parity with prisma/schema.prisma", () => {
    const schema = readFileSync(
      resolve(process.cwd(), "prisma/schema.prisma"),
      "utf8",
    );
    const migrationsDir = resolve(process.cwd(), "prisma/migrations");

    const setNullPath = resolve(
      migrationsDir,
      "20261212010000_email_delivery_user_set_null/migration.sql",
    );
    const setNullSql = readFileSync(setNullPath, "utf8");
    expect(setNullSql).toContain("SET LOCAL lock_timeout");
    expect(setNullSql).toContain("ON DELETE SET NULL");
    expect(setNullSql).not.toContain("VALIDATE CONSTRAINT");

    const validatePath = resolve(
      migrationsDir,
      "20261212010100_email_delivery_validate_constraints/migration.sql",
    );
    const validateSql = readFileSync(validatePath, "utf8");
    expect(validateSql).toContain("SET LOCAL lock_timeout");
    expect(validateSql).toContain(
      'VALIDATE CONSTRAINT "EmailDelivery_request_source_check"',
    );
    expect(validateSql).toContain(
      'VALIDATE CONSTRAINT "EmailDelivery_userId_fkey"',
    );

    const emailDeliveryBlock = /model\s+EmailDelivery\s*\{([\s\S]*?)\n\}/.exec(
      schema,
    );
    expect(emailDeliveryBlock).toBeTruthy();
    expect(emailDeliveryBlock![1]).toContain(
      "user User? @relation(fields: [userId], references: [id], onDelete: SetNull)",
    );

    const indexMigrationDirs = readdirSync(migrationsDir)
      .filter((name) => name.startsWith("2026121202"))
      .sort();
    expect(indexMigrationDirs).toHaveLength(19);

    const allNewMigrationPaths = [
      setNullPath,
      validatePath,
      ...indexMigrationDirs.map((dir) =>
        resolve(migrationsDir, dir, "migration.sql"),
      ),
    ];
    const lintOut = execFileSync(
      process.execPath,
      [
        resolve(process.cwd(), "scripts/check-migrations.mjs"),
        "--files",
        ...allNewMigrationPaths,
      ],
      { encoding: "utf8" },
    );
    expect(lintOut).toContain("OK (21 file(s) checked)");

    const seenIndexes = new Set<string>();
    for (const dir of indexMigrationDirs) {
      const filePath = resolve(migrationsDir, dir, "migration.sql");
      const sql = readFileSync(filePath, "utf8");

      const matches = [
        ...sql.matchAll(
          /CREATE INDEX CONCURRENTLY "([^"]+)" ON "([^"]+)"\(([^)]+)\);/g,
        ),
      ];
      expect(
        matches,
        `Expected single CONCURRENTLY index in ${dir}`,
      ).toHaveLength(1);
      const [, indexName, modelName, rawCols] = matches[0]!;
      const cols = rawCols!
        .split(",")
        .map((c) => c.trim().replace(/^"|"$/g, ""));
      expect(indexName).toBe(`${modelName}_${cols.join("_")}_idx`);
      expect(indexName!.length).toBeLessThanOrEqual(63);
      expect(seenIndexes.has(indexName!)).toBe(false);
      seenIndexes.add(indexName!);

      const modelMatch = new RegExp(
        `model\\s+${modelName}\\s*\\{([\\s\\S]*?)\\n\\}`,
      ).exec(schema);
      expect(
        modelMatch,
        `Missing model ${modelName} in schema.prisma`,
      ).toBeTruthy();
      expect(
        modelMatch![1],
        `Missing @@index([${cols.join(", ")}]) on model ${modelName}`,
      ).toContain(`@@index([${cols.join(", ")}])`);
    }
  });
});

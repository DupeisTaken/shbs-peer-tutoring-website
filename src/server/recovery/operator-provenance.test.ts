import { describe, expect, it, vi } from "vitest";
import { Prisma } from "../../../generated/prisma";
import { PROVENANCE_RECORD_TABLES } from "~/server/imported-records";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import {
  REFERENCE_CONFIGURATION_TABLES,
  SAFE_SUMMARY_FIELDS,
  applyArchiveProvenanceFromOperator,
  previewArchiveProvenance,
  type ProvenanceCandidateFile,
} from "./operator-provenance";

const PRIVATE_OR_SENSITIVE_FIELDS = new Set([
  "email",
  "passwordHash",
  "tokenHash",
  "codeHash",
  "notes",
  "reason",
  "comments",
  "body",
  "note",
  "absenceReason",
  "tutorAbsentReason",
  "decisionNote",
  "decisionComment",
  "signatureName",
  "phone",
  "preferredContact",
  "rawGrade",
  "grade",
  "apScore",
  "selfStudyNote",
  "comment",
  "reviewNote",
]);

function sqlText(query: unknown): string {
  if (Array.isArray(query)) return query.join("?");
  if (query && typeof query === "object" && "strings" in query) {
    const raw = query as { strings: readonly string[] };
    return raw.strings.join("?");
  }
  return String(query);
}

function sqlValues(query: unknown, rest: unknown[]): unknown[] {
  if (Array.isArray(query)) return rest;
  if (query && typeof query === "object" && "values" in query) {
    const values = (query as { values?: unknown }).values;
    if (Array.isArray(values)) return [...(values as unknown[])];
  }
  return rest;
}

describe("operator-provenance SAFE_SUMMARY_FIELDS and REFERENCE_CONFIGURATION_TABLES DMMF alignment (#1095)", () => {
  it("matches every model and field in SAFE_SUMMARY_FIELDS against Prisma DMMF scalar/enum columns without exposing private fields", () => {
    const modelsByName = new Map(
      Prisma.dmmf.datamodel.models.map((model) => [model.name, model]),
    );
    const provenanceSet = new Set<string>(PROVENANCE_RECORD_TABLES);

    for (const table of REFERENCE_CONFIGURATION_TABLES) {
      expect(provenanceSet.has(table), `reference table ${table}`).toBe(true);
      expect(modelsByName.has(table), `DMMF model ${table}`).toBe(true);
    }

    for (const [entity, fields] of Object.entries(SAFE_SUMMARY_FIELDS)) {
      expect(provenanceSet.has(entity), `summary table ${entity}`).toBe(true);
      const model = modelsByName.get(entity);
      expect(model, `missing DMMF model ${entity}`).toBeDefined();
      expect(
        new Set(fields).size,
        `${entity} summary fields must be unique`,
      ).toBe(fields.length);

      const fieldsByName = new Map(
        model!.fields.map((field) => [field.name, field]),
      );
      for (const fieldName of fields) {
        const meta = fieldsByName.get(fieldName);
        expect(meta, `${entity}.${fieldName} must exist in Prisma DMMF`).toBeDefined();
        expect(
          meta?.kind,
          `${entity}.${fieldName} must not be a relation`,
        ).not.toBe("object");
        expect(
          meta?.type,
          `${entity}.${fieldName} must not select Json or Bytes`,
        ).not.toMatch(/^(Json|Bytes)$/);
        expect(
          PRIVATE_OR_SENSITIVE_FIELDS.has(fieldName),
          `${entity}.${fieldName} must not expose private/free-text fields`,
        ).toBe(false);
      }
    }

    // Explicit regression pins for the drifted models fixed in #1095.
    expect(SAFE_SUMMARY_FIELDS.SessionTutee).not.toContain("createdAt");
    expect(SAFE_SUMMARY_FIELDS.ServiceHourAdjustment).not.toContain("createdById");
    expect(SAFE_SUMMARY_FIELDS.PatrolCreditWindow).not.toContain("creditAwardedAt");
    expect(SAFE_SUMMARY_FIELDS.Tutee).toContain("intakeTermId");
    expect(SAFE_SUMMARY_FIELDS.Tutee).not.toContain("termId");
    expect(SAFE_SUMMARY_FIELDS.RoomUnavailability).toContain("dayOfWeek");
    expect(SAFE_SUMMARY_FIELDS.RoomUnavailability).not.toContain("date");
    expect(SAFE_SUMMARY_FIELDS.SchoolCalendarDay).toEqual([
      "date",
      "isSchoolDay",
      "timetableWeekday",
      "active",
    ]);
  });
});

function createPreviewTx(options: {
  rows: Record<string, Record<string, unknown> | null>;
  activeTerms?: Array<{ id: string; startDate: Date | null; endDate: Date | null }>;
  timeZone?: string;
  rooms?: Record<string, { id: string } | null>;
  timeSlots?: Record<string, { active: boolean } | null>;
  pairingCount?: (where: Record<string, unknown>) => number;
  subjects?: Array<{ name: string; active: boolean }>;
}) {
  const tx = {
    $queryRaw: vi.fn(async (query: unknown) => {
      const text = sqlText(query);
      if (text.includes("session_replication_role")) {
        return [{ mode: "origin" }];
      }
      if (text.includes("FROM pg_trigger")) {
        return [
          {
            tableName: "ImportedRecordProvenance",
            triggerName: "recovery_change_journal",
            valid: true,
          },
          {
            tableName: "ArchiveProvenanceReceipt",
            triggerName: "recovery_change_journal",
            valid: true,
          },
          {
            tableName: "ArchiveProvenanceReceipt",
            triggerName: "archive_provenance_receipt_immutable",
            valid: true,
          },
        ];
      }
      if (text.includes("_prisma_migrations")) {
        return [{ migration_name: "20261212010000_email_delivery_user_set_null" }];
      }
      if (text.includes("SELECT to_jsonb(t) AS row FROM")) {
        const match = /FROM public\."([^"]+)"/.exec(text);
        const entity = match?.[1] ?? "";
        const row = options.rows[entity] ?? null;
        return row ? [{ row }] : [];
      }
      return [];
    }),
    user: {
      findUnique: vi.fn(async () => ({
        id: "admin-1",
        name: "Head Admin",
        role: "HEAD",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      })),
      findMany: vi.fn(async () => []),
    },
    schoolHoursSchedule: {
      findUnique: vi.fn(async () => null),
    },
    tutor: {
      findMany: vi.fn(async () => []),
    },
    session: {
      findMany: vi.fn(async () => []),
    },
    serviceHourAdjustment: {
      findMany: vi.fn(async () => []),
    },
    patrol: {
      findMany: vi.fn(async () => []),
    },
    importedRecordProvenance: {
      findMany: vi.fn(async () => []),
    },
    term: {
      findMany: vi.fn(async () => options.activeTerms ?? []),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({
        timeZone: options.timeZone ?? "Asia/Shanghai",
      })),
    },
    room: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        options.rooms ? (options.rooms[where.id] ?? null) : { id: where.id },
      ),
    },
    timeSlot: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        options.timeSlots ? (options.timeSlots[where.id] ?? null) : { active: false },
      ),
    },
    pairing: {
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        options.pairingCount ? options.pairingCount(where) : 0,
      ),
    },
    subject: {
      findMany: vi.fn(async () => options.subjects ?? []),
    },
    recoveryTrackedEntity: {
      findMany: vi.fn(async () => []),
    },
    recoveryEvent: {
      findMany: vi.fn(async () => []),
    },
    auditLog: {
      count: vi.fn(async () => 0),
    },
  };
  return tx as unknown as TransactionDb;
}

function candidateFile(
  candidates: ProvenanceCandidateFile["candidates"],
): ProvenanceCandidateFile {
  return {
    version: 1,
    kind: "archive-provenance-candidates",
    evidenceLabel: "unit-test",
    candidates,
  };
}

describe("operator-provenance isActiveReferenceConfiguration guards (#1095)", () => {
  it("rejects RoomUnavailability rows with ACTIVE_REFERENCE_CONFIGURATION regardless of active-term pairings", async () => {
    for (const activePairingCount of [0, 2]) {
      const tx = createPreviewTx({
        rows: {
          RoomUnavailability: {
            id: "ru-1",
            roomId: "room-1",
            dayOfWeek: 3,
            startMin: 600,
            endMin: 660,
            reason: "Private blackout reason",
            createdAt: "2024-01-01T00:00:00.000Z",
          },
        },
        activeTerms: [{ id: "term-active", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-31") }],
        pairingCount: () => activePairingCount,
      });

      const preview = await previewArchiveProvenance(
        tx,
        candidateFile([
          {
            entity: "RoomUnavailability",
            key: { id: "ru-1" },
            action: "MARK_IMPORTED",
          },
        ]),
        { actorId: "admin-1", now: new Date("2026-10-15T00:00:00.000Z") },
      );

      expect(preview.applicable).toBe(false);
      const codes = preview.candidates[0]!.blockers.map((b) => b.code);
      expect(codes).toContain("ACTIVE_REFERENCE_CONFIGURATION");
      expect(preview.candidates[0]!.safeSummary).toEqual({
        id: "ru-1",
        roomId: "room-1",
        dayOfWeek: 3,
        startMin: 600,
        endMin: 660,
      });
    }
  });

  it("guards RoomAllowedSlot against active slots, active-term room/slot pairings, and missing targets while permitting historical setups", async () => {
    const file = candidateFile([
      {
        entity: "RoomAllowedSlot",
        key: { roomId: "room-1", slotId: "slot-1" },
        action: "MARK_IMPORTED",
      },
    ]);
    const row = {
      roomId: "room-1",
      slotId: "slot-1",
      createdAt: "2024-01-01T00:00:00.000Z",
    };

    // 1. Active TimeSlot -> blocked
    const activeSlotPreview = await previewArchiveProvenance(
      createPreviewTx({
        rows: { RoomAllowedSlot: row },
        rooms: { "room-1": { id: "room-1" } },
        timeSlots: { "slot-1": { active: true } },
      }),
      file,
      { actorId: "admin-1" },
    );
    expect(activeSlotPreview.applicable).toBe(false);
    expect(activeSlotPreview.candidates[0]!.blockers.map((b) => b.code)).toContain(
      "ACTIVE_REFERENCE_CONFIGURATION",
    );

    // 2. Inactive TimeSlot, but room/slot referenced by an active-term pairing -> blocked
    const usedInActiveTermPreview = await previewArchiveProvenance(
      createPreviewTx({
        rows: { RoomAllowedSlot: row },
        activeTerms: [{ id: "term-1", startDate: null, endDate: null }],
        rooms: { "room-1": { id: "room-1" } },
        timeSlots: { "slot-1": { active: false } },
        pairingCount: () => 1,
      }),
      file,
      { actorId: "admin-1" },
    );
    expect(usedInActiveTermPreview.applicable).toBe(false);
    expect(
      usedInActiveTermPreview.candidates[0]!.blockers.map((b) => b.code),
    ).toContain("ACTIVE_REFERENCE_CONFIGURATION");

    // 3. Missing Room or TimeSlot -> fail-closed blocked
    const missingSlotPreview = await previewArchiveProvenance(
      createPreviewTx({
        rows: { RoomAllowedSlot: row },
        rooms: { "room-1": { id: "room-1" } },
        timeSlots: {},
      }),
      file,
      { actorId: "admin-1" },
    );
    expect(missingSlotPreview.applicable).toBe(false);
    expect(
      missingSlotPreview.candidates[0]!.blockers.map((b) => b.code),
    ).toContain("ACTIVE_REFERENCE_CONFIGURATION");

    // 4. Historical RoomAllowedSlot (existing room, inactive slot, 0 active-term pairings) -> allowed
    const historicalPreview = await previewArchiveProvenance(
      createPreviewTx({
        rows: { RoomAllowedSlot: row },
        activeTerms: [{ id: "term-1", startDate: null, endDate: null }],
        rooms: { "room-1": { id: "room-1" } },
        timeSlots: { "slot-1": { active: false } },
        pairingCount: () => 0,
      }),
      file,
      { actorId: "admin-1" },
    );
    expect(historicalPreview.applicable).toBe(true);
    expect(historicalPreview.candidates[0]!.blockers).toEqual([]);
  });

  it("evaluates SchoolCalendarDay against active flag, UTC/program-timezone dates, invalid dates, and active-term date windows", async () => {
    const runDay = (
      row: Record<string, unknown>,
      now: Date,
      activeTerms: Array<{ id: string; startDate: Date | null; endDate: Date | null }> = [],
      timeZone = "Asia/Shanghai",
    ) =>
      previewArchiveProvenance(
        createPreviewTx({
          rows: { SchoolCalendarDay: row },
          activeTerms,
          timeZone,
        }),
        candidateFile([
          {
            entity: "SchoolCalendarDay",
            key: { date: String(row.date) },
            action: "MARK_IMPORTED",
          },
        ]),
        { actorId: "admin-1", now },
      );

    // 1. active: true even on past date -> blocked
    const activePast = await runDay(
      { date: "2023-10-01", isSchoolDay: true, timetableWeekday: 1, active: true },
      new Date("2026-05-01T17:00:00.000Z"),
    );
    expect(activePast.applicable).toBe(false);
    expect(activePast.candidates[0]!.blockers.map((b) => b.code)).toContain(
      "ACTIVE_REFERENCE_CONFIGURATION",
    );

    // 2. active: false on program-timezone "today" behind UTC (UTC 2026-05-02T02:00Z = America/New_York 2026-05-01)
    // Exercises the row.date < todayUtc && row.date >= programToday branch directly.
    const programTodayBehindUtc = await runDay(
      { date: "2026-05-01", isSchoolDay: false, timetableWeekday: null, active: false },
      new Date("2026-05-02T02:00:00.000Z"),
      [],
      "America/New_York",
    );
    expect(programTodayBehindUtc.applicable).toBe(false);
    expect(
      programTodayBehindUtc.candidates[0]!.blockers.map((b) => b.code),
    ).toContain("ACTIVE_REFERENCE_CONFIGURATION");

    // 3. Out-of-range ISO-shaped date fails closed without throwing RangeError
    const invalidCalendarDate = await runDay(
      { date: "2026-13-01", isSchoolDay: false, timetableWeekday: null, active: false },
      new Date("2026-05-01T17:00:00.000Z"),
    );
    expect(invalidCalendarDate.applicable).toBe(false);
    expect(
      invalidCalendarDate.candidates[0]!.blockers.map((b) => b.code),
    ).toContain("ACTIVE_REFERENCE_CONFIGURATION");

    // 3. active: false on past date inside an active term's [startDate, endDate] -> blocked
    const insideActiveTerm = await runDay(
      { date: "2026-04-15", isSchoolDay: true, timetableWeekday: 3, active: false },
      new Date("2026-05-01T17:00:00.000Z"),
      [
        {
          id: "term-spring",
          startDate: new Date("2026-03-01T00:00:00.000Z"),
          endDate: new Date("2026-06-30T00:00:00.000Z"),
        },
      ],
    );
    expect(insideActiveTerm.applicable).toBe(false);
    expect(insideActiveTerm.candidates[0]!.blockers.map((b) => b.code)).toContain(
      "ACTIVE_REFERENCE_CONFIGURATION",
    );

    // 4. active: false strictly past and outside active term -> allowed with schema-aligned safeSummary
    const pastHistorical = await runDay(
      { date: "2024-02-10", isSchoolDay: false, timetableWeekday: null, active: false },
      new Date("2026-05-01T17:00:00.000Z"),
      [
        {
          id: "term-spring",
          startDate: new Date("2026-03-01T00:00:00.000Z"),
          endDate: new Date("2026-06-30T00:00:00.000Z"),
        },
      ],
    );
    expect(pastHistorical.applicable).toBe(true);
    expect(pastHistorical.candidates[0]!.blockers).toEqual([]);
    expect(pastHistorical.candidates[0]!.safeSummary).toEqual({
      date: "2024-02-10",
      isSchoolDay: false,
      timetableWeekday: null,
      active: false,
    });
  });

  it("blocks CourseGroup and SubjectLevel owning active subjects even with zero active-term pairings", async () => {
    for (const entity of ["CourseGroup", "SubjectLevel"] as const) {
      const preview = await previewArchiveProvenance(
        createPreviewTx({
          rows: {
            [entity]:
              entity === "CourseGroup"
                ? { id: "cg-1", name: "Math", rank: 1 }
                : { id: "sl-1", name: "AP", rank: 2, active: false },
          },
          subjects: [{ name: "AP Calculus", active: true }],
          pairingCount: () => 0,
        }),
        candidateFile([
          {
            entity,
            key: { id: entity === "CourseGroup" ? "cg-1" : "sl-1" },
            action: "MARK_IMPORTED",
          },
        ]),
        { actorId: "admin-1" },
      );
      expect(preview.applicable).toBe(false);
      expect(preview.candidates[0]!.blockers.map((b) => b.code)).toContain(
        "ACTIVE_REFERENCE_CONFIGURATION",
      );
    }
  });
});

describe("operator-provenance acquireSharedWriterFences canonical lock ordering (#1124)", () => {
  const STOP_AFTER_FENCES = "STOP_AFTER_FENCES";
  const VALID_HEX = "a".repeat(64);
  const VALID_UUID = "11111111-1111-4111-8111-111111111111";

  async function captureLocks(
    candidates: ProvenanceCandidateFile["candidates"],
    lookup: {
      flags?: Record<string, { sessionId: string }>;
      sessions?: Array<{ id: string; mergeGroupId: string | null }>;
      adjustments?: Record<string, { tutorId: string }>;
      removalRequests?: Record<string, { tuteeId: string }>;
      cards?: Record<string, { tuteeId: string }>;
    } = {},
  ): Promise<string[]> {
    const locks: string[] = [];
    // Omit $transaction so inTransaction() executes the callback inline with this mock tx.
    const tx = {
      $executeRaw: vi.fn(async (query: unknown, ...rest: unknown[]) => {
        const text = sqlText(query);
        const vals = sqlValues(query, rest);
        if (text.includes("pg_advisory_xact_lock_shared")) {
          locks.push(`shared:${String(vals[0])}`);
        } else if (text.includes("pg_advisory_xact_lock")) {
          locks.push(`exclusive:${String(vals[0])}`);
        }
        return 1;
      }),
      $queryRaw: vi.fn(async () => []),
      usernameNamespaceGuard: {
        upsert: vi.fn(async () => ({ id: 1, revision: 1n })),
      },
      user: {
        findUnique: vi.fn(async () => {
          throw new Error(STOP_AFTER_FENCES);
        }),
      },
      sessionFlag: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          lookup.flags?.[where.id] ?? null,
        ),
      },
      session: {
        findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
          const requested = new Set(where.id.in);
          return (lookup.sessions ?? []).filter((s) => requested.has(s.id));
        }),
      },
      serviceHourAdjustment: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          lookup.adjustments?.[where.id] ?? null,
        ),
      },
      tuteeRemovalRequest: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          lookup.removalRequests?.[where.id] ?? null,
        ),
      },
      disciplinaryCard: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          lookup.cards?.[where.id] ?? null,
        ),
      },
    };

    await expect(
      applyArchiveProvenanceFromOperator(
        tx as unknown as DomainDb,
        {
          candidates: candidateFile(candidates),
          planHash: VALID_HEX,
          expectedFingerprint: VALID_HEX,
          reason: "Canonical lock order verification",
          clientKey: VALID_UUID,
        },
        { id: "actor-1" },
      ),
    ).rejects.toThrow(STOP_AFTER_FENCES);

    return locks;
  }

  it("acquires lockAttendanceSchedule FIRST for SessionFlag candidates", async () => {
    const locks = await captureLocks(
      [{ entity: "SessionFlag", key: { id: "flag-1" }, action: "MARK_IMPORTED" }],
      {
        flags: { "flag-1": { sessionId: "sess-b" } },
        sessions: [{ id: "sess-b", mergeGroupId: "sess-a" }],
      },
    );

    expect(locks[0]).toBe("shared:attendance:catalogue-propagation");
    expect(locks.indexOf("shared:attendance:catalogue-propagation")).toBeLessThan(
      locks.indexOf("exclusive:program:period"),
    );
    expect(locks).toContain("exclusive:session-flag:sess-a");
    expect(locks).toContain("exclusive:session-flag:sess-b");
  });

  it("acquires lockAttendanceSchedule FIRST for flag:* ServiceHourAdjustment candidates, and omits it for ordinary adjustments", async () => {
    const flagAdjLocks = await captureLocks(
      [
        {
          entity: "ServiceHourAdjustment",
          key: { id: "flag:flag-2" },
          action: "MARK_IMPORTED",
        },
      ],
      {
        adjustments: { "flag:flag-2": { tutorId: "tutor-1" } },
        flags: { "flag-2": { sessionId: "sess-2" } },
        sessions: [{ id: "sess-2", mergeGroupId: null }],
      },
    );

    expect(flagAdjLocks[0]).toBe("shared:attendance:catalogue-propagation");
    expect(flagAdjLocks).toContain("exclusive:school-hours-chain");
    expect(flagAdjLocks).toContain("exclusive:session-flag:sess-2");

    const ordinaryAdjLocks = await captureLocks(
      [
        {
          entity: "ServiceHourAdjustment",
          key: { id: "adj-regular-1" },
          action: "MARK_IMPORTED",
        },
      ],
      { adjustments: { "adj-regular-1": { tutorId: "tutor-1" } } },
    );

    expect(ordinaryAdjLocks).not.toContain(
      "shared:attendance:catalogue-propagation",
    );
    expect(ordinaryAdjLocks[0]).toBe("exclusive:program:period");
    expect(ordinaryAdjLocks).toContain("exclusive:school-hours-chain");
    expect(
      ordinaryAdjLocks.some((l) => l.startsWith("exclusive:session-flag:")),
    ).toBe(false);
  });

  it("acquires tutee:* strictly before session-flag:* for SessionTutee and combined attendance batches", async () => {
    const locks = await captureLocks(
      [
        {
          entity: "SessionTutee",
          key: { sessionId: "sess-2", tuteeId: "tutee-b" },
          action: "MARK_IMPORTED",
        },
        { entity: "Session", key: { id: "sess-1" }, action: "MARK_IMPORTED" },
        { entity: "SessionFlag", key: { id: "flag-3" }, action: "MARK_IMPORTED" },
        {
          entity: "ServiceHourAdjustment",
          key: { id: "flag:flag-4" },
          action: "MARK_IMPORTED",
        },
        { entity: "Tutee", key: { id: "tutee-a" }, action: "MARK_IMPORTED" },
        {
          entity: "TuteeRemovalRequest",
          key: { id: "rem-1" },
          action: "MARK_IMPORTED",
        },
        {
          entity: "DisciplinaryCard",
          key: { id: "card-1" },
          action: "MARK_IMPORTED",
        },
        { entity: "Tutor", key: { id: "tutor-1" }, action: "MARK_IMPORTED" },
      ],
      {
        flags: {
          "flag-3": { sessionId: "sess-3" },
          "flag-4": { sessionId: "sess-4" },
        },
        sessions: [
          { id: "sess-1", mergeGroupId: null },
          { id: "sess-2", mergeGroupId: "sess-0" },
          { id: "sess-3", mergeGroupId: null },
          { id: "sess-4", mergeGroupId: null },
        ],
        adjustments: { "flag:flag-4": { tutorId: "tutor-1" } },
        removalRequests: { "rem-1": { tuteeId: "tutee-c" } },
        cards: { "card-1": { tuteeId: "tutee-d" } },
      },
    );

    expect(locks).toEqual([
      "shared:attendance:catalogue-propagation",
      "exclusive:program:period",
      "exclusive:identity:username-namespace",
      // lockAccountProfile re-acquires identity:username-namespace before account-profile:<id>.
      "exclusive:identity:username-namespace",
      "exclusive:account-profile:actor-1",
      "exclusive:school-hours-chain",
      "exclusive:program-record-transfer",
      "exclusive:tutee:tutee-a",
      "exclusive:tutee:tutee-b",
      "exclusive:tutee:tutee-c",
      "exclusive:tutee:tutee-d",
      "exclusive:session-flag:sess-0",
      "exclusive:session-flag:sess-1",
      "exclusive:session-flag:sess-2",
      "exclusive:session-flag:sess-3",
      "exclusive:session-flag:sess-4",
      "exclusive:membership:tutor:tutor-1",
    ]);
  });

  it("honors head-pinned accountKeyReconciliations in previewArchiveProvenance school-hours simulation (#1443)", async () => {
    const makeSimulationDb = (withReconciliation: boolean) => {
      const tx = createPreviewTx({
        rows: {
          Patrol: {
            id: "patrol-new",
            crewUserId: "u1",
            hours: 1,
            createdAt: "2025-10-01T00:00:00.000Z",
          },
        },
      });
      const mockTx = tx as unknown as {
        user: { findMany: ReturnType<typeof vi.fn> };
        patrol: { findMany: ReturnType<typeof vi.fn> };
        schoolHoursSchedule: { findUnique: ReturnType<typeof vi.fn> };
        schoolHoursReport: { findUniqueOrThrow: ReturnType<typeof vi.fn> };
      };
      mockTx.user.findMany = vi.fn(async () => [
        { id: "u1", tutorId: null, mergedIntoId: null },
        { id: "u2", tutorId: null, mergedIntoId: "u1" },
      ]);
      mockTx.patrol.findMany = vi.fn(async () => [
        { id: "patrol-1", crewUserId: "u1", hours: 2 },
        { id: "patrol-2", crewUserId: "u2", hours: 3 },
      ]);
      mockTx.schoolHoursSchedule.findUnique = vi.fn(async () => ({
        enabled: true,
        baselineVersion: withReconciliation ? 2 : 1,
        headReportId: "head-1",
        openingBaseline: {
          people: [],
          sources: [],
          ...(withReconciliation
            ? {
                accountKeyReconciliations: [
                  {
                    beneficiaryId: "user:u1",
                    canonicalKey: "S001",
                    reconciledKeys: ["S001", "S002"],
                    headReportId: "head-1",
                  },
                ],
              }
            : {}),
        },
      }));
      mockTx.schoolHoursReport = {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "head-1",
          sourceBaseline: {
            people: [
              {
                beneficiaryId: "user:u1",
                schoolAccountKey: "S001",
                components: { earned: 0, extras: 0, deductions: 0, crew: 2 },
                carryHours: "0",
                provenanceUserIds: ["u1"],
                provenanceTutorIds: [],
              },
              {
                beneficiaryId: "user:u2",
                schoolAccountKey: "S002",
                components: { earned: 0, extras: 0, deductions: 0, crew: 3 },
                carryHours: "0",
                provenanceUserIds: ["u2"],
                provenanceTutorIds: [],
              },
            ],
            sources: [
              {
                key: "patrol:patrol-1",
                beneficiaryId: "user:u1",
                component: "crew",
                value: 2,
                ownerKind: "user",
                ownerId: "u1",
              },
              {
                key: "patrol:patrol-2",
                beneficiaryId: "user:u2",
                component: "crew",
                value: 3,
                ownerKind: "user",
                ownerId: "u2",
              },
            ],
            consumedOpeningIds: [],
          },
        })),
      };
      return tx;
    };

    const file = candidateFile([
      {
        entity: "Patrol",
        key: { id: "patrol-new" },
        action: "MARK_IMPORTED",
      },
    ]);

    const conflicted = await previewArchiveProvenance(
      makeSimulationDb(false),
      file,
      { actorId: "admin-1" },
    );
    expect(
      conflicted.schoolHours.beforeBlockers.some(
        (b) => b.code === "ACCOUNT_MAPPING_CONFLICT",
      ),
    ).toBe(true);

    const reconciled = await previewArchiveProvenance(
      makeSimulationDb(true),
      file,
      { actorId: "admin-1" },
    );
    expect(
      reconciled.schoolHours.beforeBlockers.some(
        (b) => b.code === "ACCOUNT_MAPPING_CONFLICT",
      ),
    ).toBe(false);
    expect(
      reconciled.schoolHours.afterBlockers.some(
        (b) => b.code === "ACCOUNT_MAPPING_CONFLICT",
      ),
    ).toBe(false);
  });
});

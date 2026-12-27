import { describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { TRPCError } from "@trpc/server";
import { Prisma } from "../../../generated/prisma";
import {
  cleanServiceHoursSum,
  computeSessionHours,
  DEDUCTION,
  roundToHalfHour,
  sessionFactor,
  shCount,
  sumServiceHours,
  type SessionTutorStatus,
  type TuteeAttendanceStatus,
} from "~/lib/service-hours";
import {
  hasServiceHoursRecords,
  HOURS_SORT_KEYS,
  selectServiceHoursRows,
  serviceHoursSubtotal,
  type ServiceHoursRow,
  type ServiceHoursView,
} from "~/lib/service-hours-view";
import { formatMonthlyHours } from "~/lib/monthly-hours-format";
import {
  formatSchoolHours,
  formatSchoolHoursCarryMinutes,
  schoolHoursApproximation,
  schoolHoursRoundedDuration,
} from "~/lib/school-hours-format";
import {
  schoolHoursPriorEditions,
  type SchoolHoursPriorEdition,
} from "~/lib/school-hours-corrections";
import { schoolHoursExportName } from "~/lib/school-hours-name";
import {
  holdsSubmissionCredit,
  isNoActualSession,
  pairingIdsChangingFallbackCredit,
  resolvePlannedSessionDurationMin,
  slotEditChangesRecordedAttendance,
  zeroWindowBlockNeedsSlotUpdate,
  type SubmissionCreditFlag,
  type ZeroWindowCreditBlockMember,
} from "~/lib/attendance-submission";
import {
  isHistoricalTutee,
  matchesTuteeHistoryView,
  type TuteeHistoryView,
} from "~/lib/tutee-history";
import { tutorSubjectGroups } from "~/lib/tutor-details";
import {
  consolidateSessionBlocks,
  summarizeBlockAttendance,
  summarizeTuteeBlockAttendance,
  summarizeTutorSessionBlocks,
} from "~/lib/session-blocks";
import {
  buildSchoolHoursOwnershipIndex,
  detectDuplicateSchoolAccountKeys,
  detectSchoolHoursIdentityCollapseConflict,
  foldSchoolHoursPreviousPeople,
  minusSchoolHoursDecimal,
  normalizeSchoolHoursAccountKey,
  SCHOOL_HOURS_KEYS,
  sumSchoolHoursDecimal,
  type SchoolHoursAccountKeyReconciliation,
  type SchoolHoursBaselinePerson,
  type SchoolHoursOwnershipTutor,
  type SchoolHoursOwnershipUser,
} from "~/server/school-hours/accounting";
import {
  quantizeSchoolHours,
  sumSchoolHoursCarry,
} from "~/server/school-hours-posting";
import {
  schoolHoursCarrySchema,
  schoolHoursSnapshotSchema,
} from "~/server/school-hours-input";
import {
  monthlyHoursGenerateInput,
  monthlyHoursSettingsInput,
} from "~/server/monthly-hours-input";
import {
  aggregateSessionBlocksSql,
  serviceHoursSummary,
} from "~/server/service-hours-summary";
import {
  reviewInterviewCompletion,
  sameInterviewCompletionEvidence,
  type CompletionEvidence,
} from "~/server/interview-hours";
import { reconcileMeetingHours } from "~/server/meeting-hours";
import {
  foldCrewStats,
  loadCrewUsersWithMergeChains,
  type CrewUserNode,
  type PatrolAggRow,
} from "~/server/period-report-helpers";
import { assertPreservedNoShowCredit } from "~/server/attendance-schedule";
import { QUARTERS, type Quarter } from "~/lib/period";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import {
  boundedDateArb,
  ianaTimeZoneArb,
  permuteWithKeys,
  PROP_RUNS,
  PROTOTYPE_KEYS,
  safeIdArb,
  schoolYearArb,
  yearMonthArb,
} from "./helpers";

const ExactDecimal = Prisma.Decimal.clone({ precision: 700 });

const tutorStatusArb: fc.Arbitrary<SessionTutorStatus> = fc.constantFrom(
  "PRESENT",
  "RESCHEDULED",
  "EXTRA",
  "TUTOR_ABSENT",
);
const heldTutorStatusArb: fc.Arbitrary<
  Exclude<SessionTutorStatus, "TUTOR_ABSENT">
> = fc.constantFrom("PRESENT", "RESCHEDULED", "EXTRA");
const tuteeStatusArb: fc.Arbitrary<TuteeAttendanceStatus> = fc.constantFrom(
  "PRESENT",
  "EXCUSED_ABSENT",
  "UNEXCUSED_ABSENT",
);
const quarterArb: fc.Arbitrary<Quarter> = fc.constantFrom(...QUARTERS);

const realisticFractionalHoursArb: fc.Arbitrary<number> = fc.oneof(
  fc.integer({ min: -240, max: 240 }).map((mins) => mins / 60),
  fc.integer({ min: -200, max: 200 }).map((tenths) => tenths / 10),
  fc.constantFrom(0, -0, 0.1, 0.2, 0.3, 1 / 60, -1 / 60, 50 / 60, 70 / 60, 100, -100, 1000, -1000),
);

// ============================================================================
// Cluster 1: Conservation of credited hours across multi-session lifecycles
//            and combined multi-tutee blocks
// ============================================================================
describe("Post-#1553 Cluster 1: Multi-session credit conservation, clamping & combined blocks", () => {
  it("roundToHalfHour clamps negative/zero/non-finite durations to +0 and handles sub-minute and extreme durations monotonically", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double({ min: -1e6, max: 0, noNaN: true, noDefaultInfinity: true }),
          fc.constantFrom(-0, 0, -1, -10, -15, -60, NaN, Infinity, -Infinity),
        ),
        (badDuration) => {
          const out = roundToHalfHour(badDuration);
          expect(out).toBe(0);
          expect(Object.is(out, -0)).toBe(false);
          expect(shCount(badDuration, 3)).toBe(0);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.double({ min: 0.0001, max: 1e6, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.0001, max: 1e6, noNaN: true, noDefaultInfinity: true }),
        (a, b) => {
          const low = Math.min(a, b);
          const high = Math.max(a, b);
          const rLow = roundToHalfHour(low);
          const rHigh = roundToHalfHour(high);
          expect(rLow).toBeGreaterThanOrEqual(0);
          expect(Number.isInteger(rLow * 2)).toBe(true);
          expect(rLow).toBeLessThanOrEqual(rHigh);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Inverted windows (endMin < startMin) in computeSessionHours never credit negative hours.
    fc.assert(
      fc.property(
        tutorStatusArb,
        fc.array(tuteeStatusArb, { minLength: 0, maxLength: 6 }),
        fc.integer({ min: 1, max: 1400 }),
        fc.integer({ min: 1, max: 300 }),
        boundedDateArb,
        (tutorStatus, tuteeStatuses, endMin, overshoot, date) => {
          const startMin = endMin + overshoot;
          const computed = computeSessionHours({
            tutorStatus,
            tuteeStatuses,
            startMin,
            endMin,
            date,
          });
          expect(computed.shCount).toBe(0);
          expect(Object.is(computed.shCount, -0)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("multi-session lifecycle sequences (completed, rescheduled, extra, no-show, cancelled, reopened/amended) conserve exact tutor credit", () => {
    type SessionEvent = {
      id: string;
      tutorStatus: SessionTutorStatus;
      tutees: { tuteeId: string; status: TuteeAttendanceStatus }[];
      startMin: number;
      durationMin: number;
      plannedDurationMin: number;
      date: Date;
      amendment?: {
        tutorStatus: SessionTutorStatus;
        tutees: { tuteeId: string; status: TuteeAttendanceStatus }[];
        durationMin: number;
      };
    };

    const tuteeIds = ["st1", "st2", "st3", "st4"] as const;
    const tuteeListArb = fc
      .uniqueArray(fc.constantFrom(...tuteeIds), { minLength: 1, maxLength: 4 })
      .chain((ids) =>
        fc.tuple(
          ...ids.map((tuteeId) =>
            tuteeStatusArb.map((status) => ({ tuteeId, status })),
          ),
        ),
      );

    const eventArb: fc.Arbitrary<SessionEvent> = fc.record({
      id: safeIdArb(3, 10),
      tutorStatus: tutorStatusArb,
      tutees: tuteeListArb,
      startMin: fc.integer({ min: 480, max: 1080 }),
      durationMin: fc.integer({ min: 5, max: 180 }),
      plannedDurationMin: fc.integer({ min: 15, max: 120 }),
      date: boundedDateArb,
      amendment: fc.option(
        fc.record({
          tutorStatus: tutorStatusArb,
          tutees: tuteeListArb,
          durationMin: fc.integer({ min: 5, max: 180 }),
        }),
        { nil: undefined },
      ),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(eventArb, {
          minLength: 1,
          maxLength: 12,
          selector: (e) => e.id,
        }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 12,
          maxLength: 12,
        }),
        (events, permKeys) => {
          // Simulate applying each session, then amending/reopening those with an amendment.
          const finalRows = events.map((ev) => {
            const finalStatus = ev.amendment?.tutorStatus ?? ev.tutorStatus;
            const finalTutees = ev.amendment?.tutees ?? ev.tutees;
            const finalDuration = ev.amendment?.durationMin ?? ev.durationMin;
            const noSession = isNoActualSession({
              tutorStatus: finalStatus,
              tuteeStatuses: finalTutees.map((t) => t.status),
            });
            const startMin = noSession ? 0 : ev.startMin;
            const endMin = noSession ? 0 : ev.startMin + finalDuration;
            const computed = computeSessionHours({
              tutorStatus: finalStatus,
              tuteeStatuses: finalTutees.map((t) => t.status),
              startMin,
              endMin,
              date: ev.date,
              plannedDurationMin: ev.plannedDurationMin,
            });
            return {
              id: ev.id,
              tutorId: "tutor-1",
              mergeGroupId: null,
              shCount: computed.shCount,
              date: ev.date,
              tutees: finalTutees,
              finalStatus,
              noSession,
              finalDuration,
              plannedDurationMin: ev.plannedDurationMin,
            };
          });

          const expectedTotal = finalRows.reduce((acc, row) => {
            const factor = sessionFactor(
              row.finalStatus,
              row.tutees.map((t) => t.status),
            );
            const effDuration = row.noSession
              ? factor === 1
                ? row.plannedDurationMin
                : 0
              : row.finalDuration;
            return acc + shCount(effDuration, factor);
          }, 0);

          const summary = summarizeTutorSessionBlocks(finalRows);
          const permutedSummary = summarizeTutorSessionBlocks(
            permuteWithKeys(finalRows, permKeys),
          );

          expect(summary.get("tutor-1")).toEqual({
            sessions: finalRows.length,
            earned: expectedTotal,
          });
          expect(permutedSummary.get("tutor-1")).toEqual(summary.get("tutor-1"));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("combined-block multi-tutee sessions credit the tutor once (no double-counting) and deduplicate per-tutee attendance deterministically under permutations", () => {
    const tuteePool = ["u1", "u2", "u3", "u4", "u5"] as const;
    const blockArb = fc
      .record({
        blockId: safeIdArb(4, 10),
        siblingCount: fc.integer({ min: 1, max: 4 }),
        tutorStatus: heldTutorStatusArb,
        durationMin: fc.integer({ min: 15, max: 120 }),
        date: boundedDateArb,
      })
      .chain((base) =>
        fc
          .array(
            fc.record({
              subject: fc.constantFrom("Math", "Physics", "Chemistry", "English"),
              tutees: fc
                .uniqueArray(fc.constantFrom(...tuteePool), {
                  minLength: 1,
                  maxLength: 3,
                })
                .chain((ids) =>
                  fc.tuple(
                    ...ids.map((tuteeId) =>
                      tuteeStatusArb.map((status) => ({ tuteeId, status })),
                    ),
                  ),
                ),
            }),
            { minLength: base.siblingCount + 1, maxLength: base.siblingCount + 1 },
          )
          .map((rows) => ({ ...base, rows })),
      );

    fc.assert(
      fc.property(
        fc.uniqueArray(blockArb, {
          minLength: 1,
          maxLength: 6,
          selector: (b) => b.blockId,
        }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 30,
          maxLength: 30,
        }),
        (blocks, permKeys) => {
          type RawSession = {
            id: string;
            tutorId: string;
            mergeGroupId: string;
            date: Date;
            shCount: number;
            pairing: { subject: string };
            tutees: { tuteeId: string; status: TuteeAttendanceStatus }[];
          };

          const rawSessions: RawSession[] = [];
          const rawAttendance: {
            tuteeId: string;
            status: TuteeAttendanceStatus;
            session: { id: string; mergeGroupId: string };
          }[] = [];

          let expectedBlockCreditSum = 0;
          const expectedStatusTotals = new Map<TuteeAttendanceStatus, number>();

          for (const block of blocks) {
            // Canonical block attendance: primary row wins per tutee, else smallest sibling id.
            const blockTuteeStatus = new Map<string, TuteeAttendanceStatus>();
            const memberIds = block.rows.map((_, idx) =>
              idx === 0 ? block.blockId : `${block.blockId}_sib_${idx}`,
            );
            const sortedMemberIndices = block.rows
              .map((_, idx) => idx)
              .sort((a, b) => {
                const aPrim = a === 0 ? 1 : 0;
                const bPrim = b === 0 ? 1 : 0;
                if (aPrim !== bPrim) return bPrim - aPrim;
                return memberIds[a]! < memberIds[b]! ? -1 : 1;
              });

            for (const idx of sortedMemberIndices) {
              for (const entry of block.rows[idx]!.tutees) {
                if (!blockTuteeStatus.has(entry.tuteeId)) {
                  blockTuteeStatus.set(entry.tuteeId, entry.status);
                }
              }
            }
            for (const status of blockTuteeStatus.values()) {
              expectedStatusTotals.set(
                status,
                (expectedStatusTotals.get(status) ?? 0) + 1,
              );
            }

            const blockFactor = sessionFactor(block.tutorStatus, [
              ...blockTuteeStatus.values(),
            ]);
            const blockCredit = shCount(block.durationMin, blockFactor);
            expectedBlockCreditSum += blockCredit;

            block.rows.forEach((row, idx) => {
              const id = memberIds[idx]!;
              rawSessions.push({
                id,
                tutorId: "tutor-a",
                mergeGroupId: block.blockId,
                date: block.date,
                // Only primary carries block credit; siblings carry 0.
                shCount: idx === 0 ? blockCredit : 0,
                pairing: { subject: row.subject },
                tutees: row.tutees,
              });
              for (const entry of row.tutees) {
                rawAttendance.push({
                  tuteeId: entry.tuteeId,
                  status: entry.status,
                  session: { id, mergeGroupId: block.blockId },
                });
              }
            });
          }

          const permutedSessions = permuteWithKeys(rawSessions, permKeys);
          const permutedAttendance = permuteWithKeys(rawAttendance, permKeys);

          // 1. Tutor credited once per block (never multiplied by sibling count).
          const tutorSummary = summarizeTutorSessionBlocks(rawSessions);
          const tutorSummaryPerm = summarizeTutorSessionBlocks(permutedSessions);
          expect(tutorSummary.get("tutor-a")).toEqual({
            sessions: blocks.length,
            earned: expectedBlockCreditSum,
          });
          expect(tutorSummaryPerm.get("tutor-a")).toEqual(
            tutorSummary.get("tutor-a"),
          );

          // 2. Consolidated blocks preserve total credit and deduplicate tutees.
          const consolidated = consolidateSessionBlocks(permutedSessions);
          expect(consolidated).toHaveLength(blocks.length);
          expect(
            consolidated.reduce((sum, b) => sum + b.shCount, 0),
          ).toBe(expectedBlockCreditSum);
          for (const entry of consolidated) {
            const ids = entry.tutees.map((t) => t.tuteeId);
            expect(new Set(ids).size).toBe(ids.length);
          }

          // 3. Per-tutee block attendance is permutation-invariant and sums to grand attendance.
          const perTutee = summarizeTuteeBlockAttendance(rawAttendance);
          const perTuteePerm = summarizeTuteeBlockAttendance(permutedAttendance);
          expect(perTuteePerm).toEqual(perTutee);

          const grandAttendance = summarizeBlockAttendance(permutedAttendance);
          for (const status of [
            "PRESENT",
            "EXCUSED_ABSENT",
            "UNEXCUSED_ABSENT",
          ] as const) {
            expect(grandAttendance.get(status) ?? 0).toBe(
              expectedStatusTotals.get(status) ?? 0,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// Cluster 2: Exact Decimal precision, Shewchuk summation & formatting parity
// ============================================================================
describe("Post-#1553 Cluster 2: Decimal precision, Shewchuk summation, carry schema & formatters", () => {
  it("sumServiceHours is strictly permutation-invariant, eliminates cancellation drift, obeys odd symmetry & cancellation, and never returns -0", () => {
    // Regression: naive (1 + 1/60) - 1 === 0.016666666666666607 !== 1/60.
    expect(sumServiceHours([1, 1 / 60, -1])).toBe(1 / 60);
    expect(sumServiceHours([1000, 1 / 60, -1000])).toBe(1 / 60);
    expect(sumServiceHours([1e15, 0.25, -1e15])).toBe(0.25);

    fc.assert(
      fc.property(
        fc.array(realisticFractionalHoursArb, { minLength: 0, maxLength: 18 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 18,
          maxLength: 18,
        }),
        (values, permKeys) => {
          const direct = sumServiceHours(values);
          const permuted = sumServiceHours(permuteWithKeys(values, permKeys));
          expect(permuted).toBe(direct);
          expect(Object.is(direct, -0)).toBe(false);

          // Exact additive inverse cancellation.
          const cancelled = sumServiceHours([
            ...values,
            ...values.map((v) => -v),
          ]);
          expect(cancelled).toBe(0);
          expect(Object.is(cancelled, -0)).toBe(false);

          // Odd symmetry.
          const negated = sumServiceHours(values.map((v) => -v));
          expect(negated).toBe(direct === 0 ? 0 : -direct);

          // Clean idempotence.
          expect(cleanServiceHoursSum(direct)).toBe(direct);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sumSchoolHoursDecimal & minusSchoolHoursDecimal use 700-digit precision, stay permutation-invariant, and leave Prisma.Decimal global settings untouched", () => {
    const originalPrecision = Prisma.Decimal.precision;
    const originalRounding = Prisma.Decimal.rounding;

    // Regression: 20-digit Prisma.Decimal lost precision on 100 + 1/60 - 100.
    expect(sumSchoolHoursDecimal(100, 1 / 60, -100)).toBe(1 / 60);
    expect(sumSchoolHoursDecimal(100, -100, 1 / 60)).toBe(1 / 60);

    fc.assert(
      fc.property(
        fc.array(realisticFractionalHoursArb, { minLength: 1, maxLength: 16 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 16,
          maxLength: 16,
        }),
        (values, permKeys) => {
          const direct = sumSchoolHoursDecimal(...values);
          const permuted = sumSchoolHoursDecimal(
            ...permuteWithKeys(values, permKeys),
          );
          const exactExpected = values
            .reduce((acc, v) => acc.plus(v), new ExactDecimal(0))
            .toNumber();
          expect(direct).toBe(exactExpected);
          expect(permuted).toBe(exactExpected);

          const [a, b] = [values[0]!, values[values.length - 1]!];
          expect(minusSchoolHoursDecimal(a, b)).toBe(
            new ExactDecimal(a).minus(b).toNumber(),
          );
          expect(minusSchoolHoursDecimal(a, a)).toBe(0);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    expect(Prisma.Decimal.precision).toBe(originalPrecision);
    expect(Prisma.Decimal.rounding).toBe(originalRounding);
  });

  it("formatSchoolHoursCarryMinutes rejects invalid/blank/hex strings, preserves tiny 1e-324 carries as '≈ 0', and omits false '≈ ' on exact decimal minute carries", () => {
    for (const invalid of [
      "",
      "   ",
      "0x10",
      "0b101",
      "NaN",
      "Infinity",
      "-Infinity",
      "1e308",
      "1e309",
      "0.1 hours",
    ]) {
      expect(formatSchoolHoursCarryMinutes(invalid)).toBe("—");
    }

    // Regression: tiny valid carries that underflow JS Number() must never render as "0".
    for (const underflowTiny of [
      "1e-324",
      "-1e-324",
      "2e-324",
      "-2e-324",
      "5e-324",
      "-5e-324",
      "1e-400",
    ]) {
      expect(formatSchoolHoursCarryMinutes(underflowTiny)).toBe("≈ 0");
    }

    // Regression: exact decimal carries (0.03h = 1.8m, 0.06h = 3.6m, 0.09h = 5.4m) must not emit "≈ ".
    expect(formatSchoolHoursCarryMinutes("0.03")).toBe("1.8");
    expect(formatSchoolHoursCarryMinutes("-0.03")).toBe("-1.8");
    expect(formatSchoolHoursCarryMinutes("0.06")).toBe("3.6");
    expect(formatSchoolHoursCarryMinutes("0.09")).toBe("5.4");
    expect(formatSchoolHoursCarryMinutes("0.00001")).toBe("0.0006");
    // Genuine non-4-place carries must retain "≈ ".
    expect(formatSchoolHoursCarryMinutes("0.0300000000000001")).toBe("≈ 1.8");
    expect(formatSchoolHoursCarryMinutes("0.000001")).toBe("≈ 0.0001");

    // Property: any carry k * 10^-5 hours has exact 4-place minute value (k * 6 * 10^-4), never "≈ ".
    fc.assert(
      fc.property(
        fc.integer({ min: -500_000, max: 500_000 }).filter((k) => k !== 0),
        (k) => {
          const sign = k < 0 ? "-" : "";
          const absStr = String(Math.abs(k)).padStart(6, "0");
          const carryHours = `${sign}${absStr.slice(0, -5)}.${absStr.slice(-5)}`;
          const formatted = formatSchoolHoursCarryMinutes(carryHours);
          expect(formatted.startsWith("≈")).toBe(false);
          expect(formatted).not.toBe("—");
          expect(formatted).not.toBe("0");
          const expectedMin = new ExactDecimal(carryHours).times(60).toNumber();
          expect(Number(formatted)).toBe(expectedMin);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Property: sign symmetry for all non-zero carries formatted with numeric magnitude.
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10000 }).map((n) => (n / 1000).toString()),
        (posCarry) => {
          const pos = formatSchoolHoursCarryMinutes(posCarry);
          const neg = formatSchoolHoursCarryMinutes(`-${posCarry}`);
          if (pos === "≈ 0") {
            expect(neg).toBe("≈ 0");
          } else if (pos.startsWith("≈ ")) {
            expect(neg).toBe(`≈ -${pos.slice(2)}`);
          } else {
            expect(neg).toBe(`-${pos}`);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("schoolHoursCarrySchema enforces exact parity with sumSchoolHoursCarry and quantizeSchoolHours", () => {
    // Regression: strings that underflow Number() or exceed MAX_VALUE in Decimal must fail schema validation.
    for (const unsupported of [
      "1e-325",
      "-1e-325",
      "1e-999",
      `0.${"0".repeat(325)}1`,
      "1.7976931348623158e308",
      "-1.7976931348623158e308",
      "+0.1",
      ".5",
      "0x10",
      "",
    ]) {
      expect(schoolHoursCarrySchema.safeParse(unsupported).success).toBe(false);
    }

    const candidateCarryArb = fc.oneof(
      fc.constantFrom(
        "0",
        "-0",
        "1e-324",
        "-1e-324",
        "5e-324",
        "-5e-324",
        "1e-325",
        "1e-400",
        Number.MAX_VALUE.toString(),
        `-${Number.MAX_VALUE.toString()}`,
        "1.7976931348623158e308",
        "0.099999999999999",
        "-1.3333333333333333",
      ),
      fc
        .tuple(
          fc.constantFrom("", "-"),
          fc.integer({ min: 0, max: 999 }),
          fc.integer({ min: -340, max: 315 }),
        )
        .map(([sign, mant, exp]) => `${sign}${mant}e${exp}`),
    );

    fc.assert(
      fc.property(candidateCarryArb, (raw) => {
        const parsed = schoolHoursCarrySchema.safeParse(raw);
        if (parsed.success) {
          // Every schema-accepted carry MUST succeed in both posting primitives.
          expect(() => sumSchoolHoursCarry([parsed.data])).not.toThrow();
          expect(() => quantizeSchoolHours(0, parsed.data)).not.toThrow();
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Every carryOutHours emitted by quantizeSchoolHours must re-parse cleanly through schoolHoursCarrySchema.
    fc.assert(
      fc.property(realisticFractionalHoursArb, (rawChange) => {
        const step = quantizeSchoolHours(rawChange, "0");
        expect(schoolHoursCarrySchema.safeParse(step.carryOutHours).success).toBe(
          true,
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("cross-formatter parity: formatSchoolHours, schoolHoursRoundedDuration, schoolHoursApproximation, and formatMonthlyHours agree on sign and zero", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          realisticFractionalHoursArb,
          fc.double({ min: -1e5, max: 1e5, noNaN: true, noDefaultInfinity: true }),
        ),
        (value) => {
          const exactStr = formatSchoolHours(value, true);
          const monthlyStr = formatMonthlyHours(value);
          const approx = schoolHoursApproximation(value, true);
          const dur = schoolHoursRoundedDuration(value, true);

          expect(exactStr).not.toBe("-0");
          expect(monthlyStr).not.toBe("-0");
          if (value === 0) {
            expect(exactStr).toBe("0");
            expect(monthlyStr).toBe("0");
            expect(approx).toBeNull();
            expect(dur).toEqual({ hours: 0, minutes: 0, sign: "" });
          } else if (value > 0) {
            expect(exactStr.startsWith("+")).toBe(true);
            if (approx !== null) expect(approx.startsWith("+")).toBe(true);
            if (dur.hours > 0 || dur.minutes > 0) expect(dur.sign).toBe("+");
          } else {
            expect(exactStr.startsWith("-")).toBe(true);
            if (approx !== null) expect(approx.startsWith("-")).toBe(true);
            if (dur.hours > 0 || dur.minutes > 0) expect(dur.sign).toBe("-");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// Cluster 3: Multi-month school rollup conservation, folding & collapse guards
// ============================================================================
describe("Post-#1553 Cluster 3: School-level rollup conservation, Decimal fold & collapse conflict guards", () => {
  it("multi-month multi-tutor school rollup conserves exact opening + earned + adjustments === sum(monthly posted) + final carry for every tutor and school total", () => {
    const tutorCountArb = fc.integer({ min: 1, max: 6 });
    const monthCountArb = fc.integer({ min: 1, max: 8 });
    const monthlyDeltaArb = fc.record({
      earnedDelta: fc.integer({ min: 0, max: 40 }).map((n) => n / 2),
      extrasDelta: fc.integer({ min: 0, max: 120 }).map((n) => n / 60),
      deductionsDelta: fc.integer({ min: 0, max: 20 }).map((n) => n / 4),
      crewDelta: fc.integer({ min: 0, max: 20 }).map((n) => n / 2),
    });

    const scenarioArb = fc
      .tuple(tutorCountArb, monthCountArb)
      .chain(([tutorCount, monthCount]) =>
        fc.array(
          fc.record({
            openingCarry: fc.constantFrom("0", "0.03", "-0.14", "0.0666666666666666", "-1e-16"),
            openingComponents: fc.record({
              earned: fc.integer({ min: 0, max: 20 }).map((n) => n / 2),
              extras: fc.integer({ min: 0, max: 60 }).map((n) => n / 60),
              deductions: fc.integer({ min: 0, max: 12 }).map((n) => n / 4),
              crew: fc.integer({ min: 0, max: 10 }).map((n) => n / 2),
            }),
            departedAfterMonth: fc.option(
              fc.integer({ min: 0, max: monthCount - 1 }),
              { nil: null },
            ),
            months: fc.array(monthlyDeltaArb, {
              minLength: monthCount,
              maxLength: monthCount,
            }),
          }),
          { minLength: tutorCount, maxLength: tutorCount },
        ),
      );

    fc.assert(
      fc.property(scenarioArb, (tutors) => {
        const monthCount = tutors[0]!.months.length;
        const state: Array<{
          carry: string;
          prev: { earned: number; extras: number; deductions: number; crew: number };
          curr: { earned: number; extras: number; deductions: number; crew: number };
          totalPosted: InstanceType<typeof ExactDecimal>;
          totalRawDelta: InstanceType<typeof ExactDecimal>;
        }> = tutors.map((t) => ({
          carry: t.openingCarry,
          prev: { ...t.openingComponents },
          curr: { ...t.openingComponents },
          totalPosted: new ExactDecimal(0),
          totalRawDelta: new ExactDecimal(0),
        }));

        let schoolTotalPosted = new ExactDecimal(0);
        const schoolOpeningCarry = new ExactDecimal(
          sumSchoolHoursCarry(tutors.map((t) => t.openingCarry)),
        );
        let schoolTotalRawDelta = new ExactDecimal(0);

        for (let m = 0; m < monthCount; m++) {
          const monthPostedList: number[] = [];

          for (let i = 0; i < tutors.length; i++) {
            const tutor = tutors[i]!;
            const st = state[i]!;
            const activeThisMonth =
              tutor.departedAfterMonth === null || m <= tutor.departedAfterMonth;
            const delta = activeThisMonth
              ? tutor.months[m]!
              : { earnedDelta: 0, extrasDelta: 0, deductionsDelta: 0, crewDelta: 0 };

            st.curr = {
              earned: sumSchoolHoursDecimal(st.curr.earned, delta.earnedDelta),
              extras: sumSchoolHoursDecimal(st.curr.extras, delta.extrasDelta),
              deductions: sumSchoolHoursDecimal(
                st.curr.deductions,
                delta.deductionsDelta,
              ),
              crew: sumSchoolHoursDecimal(st.curr.crew, delta.crewDelta),
            };

            const change = {
              earned: minusSchoolHoursDecimal(st.curr.earned, st.prev.earned),
              extras: minusSchoolHoursDecimal(st.curr.extras, st.prev.extras),
              deductions: minusSchoolHoursDecimal(
                st.curr.deductions,
                st.prev.deductions,
              ),
              crew: minusSchoolHoursDecimal(st.curr.crew, st.prev.crew),
            };
            const tutoringChange = sumSchoolHoursDecimal(
              change.earned,
              change.extras,
              -change.deductions,
            );
            const rawChange = sumSchoolHoursDecimal(tutoringChange, change.crew);
            const quantized = quantizeSchoolHours(rawChange, st.carry);

            expect(quantized.hoursToAdd).toBeGreaterThanOrEqual(0);
            expect(
              new ExactDecimal(quantized.hoursToAdd).times(10).isInteger(),
            ).toBe(true);

            st.prev = { ...st.curr };
            st.carry = quantized.carryOutHours;
            st.totalPosted = st.totalPosted.plus(quantized.hoursToAdd);
            st.totalRawDelta = st.totalRawDelta.plus(rawChange);

            monthPostedList.push(quantized.hoursToAdd);
            schoolTotalRawDelta = schoolTotalRawDelta.plus(rawChange);
          }

          // School-level monthly rollup == sum of per-tutor posted hours.
          const schoolMonthTotal = sumSchoolHoursDecimal(...monthPostedList);
          const exactMonthSum = monthPostedList.reduce(
            (acc, v) => acc.plus(v),
            new ExactDecimal(0),
          );
          expect(schoolMonthTotal).toBe(exactMonthSum.toNumber());
          schoolTotalPosted = schoolTotalPosted.plus(exactMonthSum);
        }

        // Per-tutor exact conservation across all months.
        for (let i = 0; i < tutors.length; i++) {
          const lhs = state[i]!.totalPosted.plus(state[i]!.carry);
          const rhs = new ExactDecimal(tutors[i]!.openingCarry).plus(
            state[i]!.totalRawDelta,
          );
          expect(lhs.eq(rhs)).toBe(true);
        }

        // School-level exact conservation across all tutors and all months.
        const schoolFinalCarry = new ExactDecimal(
          sumSchoolHoursCarry(state.map((st) => st.carry)),
        );
        expect(
          schoolTotalPosted
            .plus(schoolFinalCarry)
            .eq(schoolOpeningCarry.plus(schoolTotalRawDelta)),
        ).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("foldSchoolHoursPreviousPeople accumulates components in exact Decimal without pairwise rounding drift under arbitrary permutations", () => {
    // Regression: pairwise .toNumber() folding [1000, 1/60, 1/60, ...] drifted depending on order.
    const makeEntry = (
      id: string,
      earned: number,
      carryHours = "0",
    ): SchoolHoursBaselinePerson => ({
      beneficiaryId: id,
      schoolAccountKey: "S001",
      components: { earned, extras: 0, deductions: 0, crew: 0 },
      carryHours,
      provenanceUserIds: [id.replace("user:", "")],
      provenanceTutorIds: [],
    });

    const regressionEntries = [
      makeEntry("user:big", 1000),
      ...Array.from({ length: 12 }, (_, i) => makeEntry(`user:m${i}`, 1 / 60)),
    ];
    const foldFwd = foldSchoolHoursPreviousPeople({
      committedPeople: regressionEntries,
      openingPeople: [],
      consumedOpeningIds: new Set(),
      headReportId: "h1",
      resolveBeneficiary: () => "user:canonical",
    });
    const foldRev = foldSchoolHoursPreviousPeople({
      committedPeople: [...regressionEntries].reverse(),
      openingPeople: [],
      consumedOpeningIds: new Set(),
      headReportId: "h1",
      resolveBeneficiary: () => "user:canonical",
    });
    expect(foldFwd.previous.get("user:canonical")?.components.earned).toBe(
      foldRev.previous.get("user:canonical")?.components.earned,
    );

    const nonNegValArb = fc.oneof(
      fc.integer({ min: 0, max: 120 }).map((n) => n / 60),
      fc.constantFrom(0, 0.1, 0.2, 1 / 60, 100, 1000),
    );
    const entryArb: fc.Arbitrary<SchoolHoursBaselinePerson> = fc.record({
      beneficiaryId: fc.constantFrom("user:a", "user:b", "user:c", "user:d", "tutor:t1"),
      schoolAccountKey: fc.constantFrom("S1", " S1 "),
      components: fc.record({
        earned: nonNegValArb,
        extras: nonNegValArb,
        deductions: nonNegValArb,
        crew: nonNegValArb,
      }),
      carryHours: fc.constantFrom("0", "0.03", "-0.02", "1e-16", "-1e-324"),
      provenanceUserIds: fc.subarray(["a", "b", "c", "a"]),
      provenanceTutorIds: fc.subarray(["t1", "t2", "t1"]),
    });

    fc.assert(
      fc.property(
        fc.array(entryArb, { minLength: 1, maxLength: 10 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 10,
          maxLength: 10,
        }),
        (entries, permKeys) => {
          const snapshot = structuredClone(entries);
          const resA = foldSchoolHoursPreviousPeople({
            committedPeople: entries,
            openingPeople: [],
            consumedOpeningIds: new Set(),
            headReportId: "head-1",
            resolveBeneficiary: () => "user:root",
          });
          const resB = foldSchoolHoursPreviousPeople({
            committedPeople: permuteWithKeys(entries, permKeys),
            openingPeople: [],
            consumedOpeningIds: new Set(),
            headReportId: "head-1",
            resolveBeneficiary: () => "user:root",
          });

          // Inputs never mutated.
          expect(entries).toEqual(snapshot);

          const pA = resA.previous.get("user:root")!;
          const pB = resB.previous.get("user:root")!;
          for (const key of SCHOOL_HOURS_KEYS) {
            const exact = entries
              .reduce(
                (acc, item) => acc.plus(item.components[key]),
                new ExactDecimal(0),
              )
              .toNumber();
            expect(pA.components[key]).toBe(exact);
            expect(pB.components[key]).toBe(exact);
          }
          expect(pA.carryHours).toBe(pB.carryHours);
          expect(new Set(pA.provenanceUserIds).size).toBe(
            pA.provenanceUserIds.length,
          );
          expect(new Set(pA.provenanceTutorIds).size).toBe(
            pA.provenanceTutorIds.length,
          );
          expect([...pA.provenanceUserIds].sort()).toEqual(
            [...pB.provenanceUserIds].sort(),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("buildSchoolHoursOwnershipIndex terminates on cycles, fails closed on multi-root tutor conflicts, and is idempotent on resolved beneficiaries", () => {
    const userIds = ["u1", "u2", "u3", "u4", "u5"] as const;
    const tutorIds = ["t1", "t2", "t3"] as const;

    const usersArb: fc.Arbitrary<SchoolHoursOwnershipUser[]> = fc.tuple(
      ...userIds.map((id) =>
        fc.record({
          id: fc.constant(id),
          tutorId: fc.option(fc.constantFrom(...tutorIds), { nil: null }),
          mergedIntoId: fc.option(fc.constantFrom(...userIds, "u-missing"), {
            nil: null,
          }),
        }),
      ),
    );
    const tutorsArb: fc.Arbitrary<SchoolHoursOwnershipTutor[]> = fc.tuple(
      ...tutorIds.map((id) =>
        fc.record({
          id: fc.constant(id),
          retainedOwner: fc.option(
            fc.record({ userId: fc.constantFrom(...userIds, "u-missing") }),
            { nil: null },
          ),
        }),
      ),
    );

    fc.assert(
      fc.property(usersArb, tutorsArb, (users, tutors) => {
        const index = buildSchoolHoursOwnershipIndex(users, tutors);

        for (const id of userIds) {
          const resolved = index.resolveBeneficiary(`user:${id}`);
          if (resolved !== null) {
            expect(resolved.startsWith("user:")).toBe(true);
            // Idempotence on resolved beneficiaries.
            expect(index.resolveBeneficiary(resolved)).toBe(resolved);
          }
        }
        for (const tid of tutorIds) {
          const resolved = index.resolveBeneficiary(`tutor:${tid}`);
          if (resolved !== null) {
            expect(index.resolveBeneficiary(resolved)).toBe(resolved);
          }
          // Verify multi-root conflict always returns null.
          const directUsers = users.filter((u) => u.tutorId === tid).map((u) => u.id);
          const retained = tutors.find((t) => t.id === tid)?.retainedOwner?.userId;
          const allOwners = retained ? [...directUsers, retained] : directUsers;
          const roots = [...new Set(allOwners.map(index.rootUser))];
          if (roots.includes(null) || roots.length > 1) {
            expect(resolved).toBeNull();
          }
        }
        expect(index.resolveBeneficiary("unknown:u1")).toBeNull();
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("detectSchoolHoursIdentityCollapseConflict blocks collapsing a reconciled multi-key beneficiary with another populated account, and detectDuplicateSchoolAccountKeys is permutation-invariant", () => {
    const makePerson = (
      beneficiaryId: string,
      schoolAccountKey: string,
    ): SchoolHoursBaselinePerson => ({
      beneficiaryId,
      schoolAccountKey,
      components: { earned: 1, extras: 0, deductions: 0, crew: 0 },
      carryHours: "0",
      provenanceUserIds: [],
      provenanceTutorIds: [],
    });

    // Regression: user:u1 reconciled ["S1", "S2"] -> "S1" (or "S3") must STILL conflict when combined with user:u2 holding "S1" (or "S3").
    fc.assert(
      fc.property(
        fc.constantFrom("S1", "S2", "S3"),
        (canonicalKey) => {
          const reconciliation: SchoolHoursAccountKeyReconciliation = {
            beneficiaryId: "user:u1",
            canonicalKey,
            reconciledKeys: ["S1", "S2"],
            headReportId: "head-1",
          };
          const conflict = detectSchoolHoursIdentityCollapseConflict({
            committedPeople: [
              makePerson("user:u1", "S1"),
              makePerson("user:uOld", "S2"),
              makePerson("user:u2", canonicalKey),
            ],
            openingPeople: [],
            consumedOpeningIds: new Set(),
            accountKeyReconciliations: [reconciliation],
            headReportId: "head-1",
            resolveBeneficiary: (id) =>
              id === "user:uOld" ? "user:u1" : id,
            candidateBeneficiaryIds: ["user:u1", "user:u2"],
          });
          expect(conflict).not.toBeNull();
          expect(conflict!.combinedKeys.length).toBeGreaterThanOrEqual(2);
          expect(conflict!.combinedKeys).toContain("S1");
          expect(conflict!.combinedKeys).toContain("S2");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // detectDuplicateSchoolAccountKeys permutation invariance and exact detection.
    const dupPoolArb = fc.uniqueArray(
      fc.record({
        beneficiaryId: fc.constantFrom("user:a", "user:b", "user:c", "user:d", "user:e"),
        schoolAccountKey: fc.constantFrom("K1", " K1 ", "K2", "K3"),
      }),
      { minLength: 0, maxLength: 5, selector: (r) => r.beneficiaryId },
    );

    fc.assert(
      fc.property(
        dupPoolArb,
        fc.array(fc.integer({ min: -100, max: 100 }), { minLength: 5, maxLength: 5 }),
        (rows, permKeys) => {
          const mapA = new Map(
            rows.map((r) => [
              r.beneficiaryId,
              makePerson(r.beneficiaryId, r.schoolAccountKey),
            ]),
          );
          const mapB = new Map(
            permuteWithKeys(rows, permKeys).map((r) => [
              r.beneficiaryId,
              makePerson(r.beneficiaryId, r.schoolAccountKey),
            ]),
          );
          const blockersA = detectDuplicateSchoolAccountKeys(mapA);
          const blockersB = detectDuplicateSchoolAccountKeys(mapB);
          expect(blockersB).toEqual(blockersA);

          const normalizedKeys = rows.map((r) =>
            normalizeSchoolHoursAccountKey(r.schoolAccountKey),
          );
          const hasAnyDup = new Set(normalizedKeys).size < normalizedKeys.length;
          expect(blockersA.length > 0).toBe(hasAnyDup);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// Cluster 4: View/subtotal sort invariance, SQL/JS summary parity & crew fold
// ============================================================================
describe("Post-#1553 Cluster 4: View subtotal invariance, service-hours summary & crewStats folding", () => {
  it("serviceHoursSubtotal is invariant to selectServiceHoursRows sorting and arbitrary permutations even under offsetting magnitudes", () => {
    const rowArb: fc.Arbitrary<ServiceHoursRow> = fc
      .record({
        tutorId: safeIdArb(3, 10),
        englishName: fc.constantFrom("Alice", "Bob", "Cara", "Dan", "Eve"),
        active: fc.boolean(),
        sessions: fc.integer({ min: 0, max: 10 }),
        adjustmentCount: fc.integer({ min: 0, max: 5 }),
        earned: fc.oneof(
          fc.integer({ min: 0, max: 20 }).map((n) => n / 2),
          fc.constantFrom(0, 1, 100, 1000),
        ),
        extras: fc.oneof(
          fc.integer({ min: 0, max: 60 }).map((n) => n / 60),
          fc.constantFrom(0, 1 / 60, 50 / 60, 70 / 60),
        ),
        punishments: fc.oneof(
          fc.integer({ min: 0, max: 16 }).map((n) => n / 4),
          fc.constantFrom(0, 1, 100, 1000),
        ),
      })
      .map((r) => ({
        ...r,
        total: sumServiceHours([r.earned, -r.punishments, r.extras]),
      }));

    const uniqueRowsArb = fc.uniqueArray(rowArb, {
      minLength: 0,
      maxLength: 14,
      selector: (r) => r.tutorId,
    });

    fc.assert(
      fc.property(
        uniqueRowsArb,
        fc.constantFrom(...HOURS_SORT_KEYS),
        fc.constantFrom<"asc" | "desc">("asc", "desc"),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 14,
          maxLength: 14,
        }),
        (rows, sortKey, sortDir, permKeys) => {
          const baseSubtotal = serviceHoursSubtotal(rows);
          const permutedSubtotal = serviceHoursSubtotal(
            permuteWithKeys(rows, permKeys),
          );
          expect(permutedSubtotal).toEqual(baseSubtotal);

          const sortedView: ServiceHoursView = {
            status: "all",
            activity: "all",
            search: "",
            panel: "summary",
            sortKey,
            sortDir,
          };
          const sortedRows = selectServiceHoursRows(rows, sortedView, "en");
          expect(serviceHoursSubtotal(sortedRows)).toEqual(baseSubtotal);

          // Active + inactive partition conserves count and record-activity partition conserves count.
          const activeRows = selectServiceHoursRows(
            rows,
            { ...sortedView, status: "active" },
            "en",
          );
          const inactiveRows = selectServiceHoursRows(
            rows,
            { ...sortedView, status: "inactive" },
            "en",
          );
          expect(activeRows.length + inactiveRows.length).toBe(rows.length);

          const withRecords = selectServiceHoursRows(
            rows,
            { ...sortedView, activity: "records" },
            "en",
          );
          const withoutRecords = selectServiceHoursRows(
            rows,
            { ...sortedView, activity: "none" },
            "en",
          );
          expect(withRecords.length + withoutRecords.length).toBe(rows.length);
          expect(withRecords.every(hasServiceHoursRecords)).toBe(true);
          expect(withoutRecords.every((r) => !hasServiceHoursRecords(r))).toBe(
            true,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("serviceHoursSummary is permutation-invariant over adjustments/sessions and aggregateSessionBlocksSql breaks sibling ties deterministically by s.id ASC", async () => {
    // 1. Verify SQL query includes deterministic `s.id ASC` tiebreaker matching JS summarizeTuteeBlockAttendance.
    const capturedSql: string[] = [];
    const sqlMock = {
      $queryRaw: vi.fn(async (query: Prisma.Sql) => {
        capturedSql.push(query.sql);
        return [];
      }),
    };
    await aggregateSessionBlocksSql(sqlMock as never, { month: "2026-09" });
    expect(capturedSql[1]).toContain("s.id ASC");

    // 2. Verify JS summary path under arbitrary permutations of sessions, attendance, and adjustments (including cancellation).
    const tutorIds = ["t1", "t2", "t3"] as const;
    const adjArb = fc.record({
      tutorId: fc.constantFrom(...tutorIds),
      type: fc.constantFrom("EXTRA", "PUNISHMENT"),
      amount: fc.oneof(
        fc.integer({ min: 0, max: 60 }).map((m) => m / 60),
        fc.constantFrom(0.1, 0.2, 1, 100),
      ),
      count: fc.integer({ min: 1, max: 4 }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(adjArb, { minLength: 0, maxLength: 10 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 10,
          maxLength: 10,
        }),
        async (adjs, permKeys) => {
          const tutors = tutorIds.map((id, idx) => ({
            id,
            englishName: `Tutor ${idx}`,
            status: idx === 2 ? "INACTIVE" : "ACTIVE",
          }));
          const sessions = [
            { id: "s1", tutorId: "t1", mergeGroupId: "s1", shCount: 1 },
            { id: "s1b", tutorId: "t1", mergeGroupId: "s1", shCount: 0 },
            { id: "s2", tutorId: "t2", mergeGroupId: null, shCount: 100 },
          ];
          const attendance = [
            {
              tuteeId: "st1",
              status: "PRESENT",
              session: { id: "s1", mergeGroupId: "s1" },
            },
            {
              tuteeId: "st1",
              status: "UNEXCUSED_ABSENT",
              session: { id: "s1b", mergeGroupId: "s1" },
            },
          ];

          const makeDb = (
            sessList: typeof sessions,
            adjList: typeof adjs,
            attList: typeof attendance,
          ) =>
            ({
              tutor: { findMany: async () => tutors },
              session: { findMany: async () => sessList },
              sessionTutee: { findMany: async () => attList },
              serviceHourAdjustment: {
                groupBy: async () =>
                  adjList.map((a) => ({
                    tutorId: a.tutorId,
                    type: a.type,
                    _sum: { amount: a.amount },
                    _count: { _all: a.count },
                  })),
              },
            }) as unknown as Pick<
              DomainDb,
              "tutor" | "session" | "serviceHourAdjustment" | "sessionTutee"
            >;

          const resA = await serviceHoursSummary(
            makeDb(sessions, adjs, attendance),
            { month: "2026-09" },
          );
          const resB = await serviceHoursSummary(
            makeDb(
              permuteWithKeys(sessions, permKeys),
              permuteWithKeys(adjs, permKeys),
              permuteWithKeys(attendance, permKeys),
            ),
            { month: "2026-09" },
          );

          expect(resB).toEqual(resA);
          // Primary row PRESENT overrides sibling UNEXCUSED_ABSENT regardless of order.
          expect(resA.totals.present).toBe(1);
          expect(resA.totals.unexcused).toBe(0);
          // Combined block counted as 1 session for t1, not 2.
          expect(resA.rows.find((r) => r.tutorId === "t1")?.sessions).toBe(1);
          // School-level totals match serviceHoursSubtotal(resA.rows).
          const sub = serviceHoursSubtotal(resA.rows);
          expect(resA.totals.earned).toBe(sub.earned);
          expect(resA.totals.extras).toBe(sub.extras);
          expect(resA.totals.punishments).toBe(sub.punishments);
          expect(resA.totals.total).toBe(sub.total);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("foldCrewStats eliminates IEEE-754 drift and stays permutation-invariant on fractional hours, and loadCrewUsersWithMergeChains queries each ID at most once", async () => {
    // Regression: [0.1, 0.2, 0.3] vs [0.3, 0.2, 0.1] previously yielded 0.6000000000000001 vs 0.6.
    const users = new Map<string, CrewUserNode>([
      ["u1", { id: "u1", name: "Alice", username: "a", mergedIntoId: null }],
      ["u2", { id: "u2", name: "Old1", username: "o1", mergedIntoId: "u1" }],
      ["u3", { id: "u3", name: "Old2", username: "o2", mergedIntoId: "u2" }],
    ]);
    const fracAgg: PatrolAggRow[] = [
      { crewUserId: "u1", _count: { _all: 1 }, _sum: { hours: 0.1 } },
      { crewUserId: "u2", _count: { _all: 1 }, _sum: { hours: 0.2 } },
      { crewUserId: "u3", _count: { _all: 1 }, _sum: { hours: 0.3 } },
    ];
    expect(foldCrewStats(fracAgg, users)[0]?.hours).toBe(0.6);
    expect(foldCrewStats([...fracAgg].reverse(), users)[0]?.hours).toBe(0.6);

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            crewUserId: fc.constantFrom("u1", "u2", "u3"),
            patrols: fc.integer({ min: 1, max: 5 }),
            hours: fc.oneof(
              fc.integer({ min: 0, max: 60 }).map((m) => m / 60),
              fc.constantFrom(0.1, 0.2, 0.3, 50 / 60, 45 / 60, 70 / 60),
            ),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 12,
          maxLength: 12,
        }),
        (entries, permKeys) => {
          const agg: PatrolAggRow[] = entries.map((e) => ({
            crewUserId: e.crewUserId,
            _count: { _all: e.patrols },
            _sum: { hours: e.hours },
          }));
          const folded = foldCrewStats(agg, users);
          const permuted = foldCrewStats(permuteWithKeys(agg, permKeys), users);
          expect(permuted).toEqual(folded);
          expect(folded).toHaveLength(1);
          expect(folded[0]!.hours).toBe(
            sumServiceHours(entries.map((e) => e.hours)),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // loadCrewUsersWithMergeChains never queries the same ID twice, even on cycles or voided chains.
    const nodeIds = ["c1", "c2", "c3", "c4", "c5"] as const;
    const graphArb = fc.tuple(
      ...nodeIds.map((id) =>
        fc.record({
          id: fc.constant(id),
          name: fc.constant(`User ${id}`),
          username: fc.constant(id),
          mergedIntoId: fc.option(fc.constantFrom(...nodeIds, "missing"), {
            nil: null,
          }),
          recoveryVoidedAt: fc.option(fc.constant(new Date("2026-01-01T00:00:00Z")), {
            nil: null,
          }),
        }),
      ),
    );

    await fc.assert(
      fc.asyncProperty(
        graphArb,
        fc.subarray([...nodeIds], { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 1, max: 4 }),
        async (nodes, starts, maxHops) => {
          const map = new Map<string, (typeof nodes)[number]>(
            nodes.map((n) => [n.id, n]),
          );
          const queriedIds: string[] = [];
          let calls = 0;
          const mockDb = {
            user: {
              findMany: async ({
                where,
              }: {
                where: { id: { in: string[] } };
              }) => {
                calls++;
                queriedIds.push(...where.id.in);
                return where.id.in
                  .map((id) => map.get(id))
                  .filter((n): n is NonNullable<typeof n> => Boolean(n));
              },
            },
          } as unknown as Pick<DomainDb, "user">;

          const loaded = await loadCrewUsersWithMergeChains(
            mockDb,
            starts,
            maxHops,
          );
          // Every ID queried at most once; total rounds bounded by maxHops + 1.
          expect(new Set(queriedIds).size).toBe(queriedIds.length);
          expect(calls).toBeLessThanOrEqual(maxHops + 1);
          for (const id of starts) {
            expect(loaded.has(id)).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// Cluster 5: Duplicate prevention, idempotence, slot/attendance guards,
//            schemas, history & tutor details invariants
// ============================================================================
describe("Post-#1553 Cluster 5: Interview dedup, meeting idempotence, slot guards, history & details", () => {
  it("sameInterviewCompletionEvidence rejects duplicate tutorId credits masking a missing attendee", () => {
    const completedAt = new Date("2026-06-15T10:00:00.000Z");

    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(3, 10), { minLength: 2, maxLength: 6 }),
        fc.integer({ min: 1, max: 480 }),
        schoolYearArb,
        quarterArb,
        (attendedIds, durationMin, schoolYear, quarter) => {
          const before: CompletionEvidence = {
            interviewCompletedAt: completedAt,
            interviewDurationMin: durationMin,
            interviewSchoolYear: schoolYear,
            interviewQuarter: quarter,
            interviewers: attendedIds.map((tutorId) => ({
              tutorId,
              attended: true,
            })),
          };
          const input = {
            completedAt,
            durationMin,
            attendedTutorIds: attendedIds,
          };
          const validCredits = attendedIds.map((tutorId) => ({
            tutorId,
            amount: durationMin / 60,
            month: "2026-06",
            schoolYear,
            quarter,
          }));
          expect(
            sameInterviewCompletionEvidence(before, validCredits, input),
          ).toBe(true);

          // Duplicate the first tutor's credit in place of the second tutor's credit -> MUST be rejected!
          const duplicatedCredits = [
            validCredits[0]!,
            { ...validCredits[0]! },
            ...validCredits.slice(2),
          ];
          expect(
            sameInterviewCompletionEvidence(before, duplicatedCredits, input),
          ).toBe(false);

          // reviewInterviewCompletion must NOT classify duplicated credits as EXACT_RECEIPT.
          expect(() =>
            reviewInterviewCompletion(
              { ...before, updatedAt: new Date("2026-06-16T00:00:00.000Z") },
              { credits: duplicatedCredits, eligibleTutorIds: attendedIds },
              input,
            ),
          ).toThrow(TRPCError);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("reconcileMeetingHours is strictly idempotent and shifts threshold monotonically when earlier absences are amended", async () => {
    const meetingRowArb = fc.record({
      id: safeIdArb(4, 10),
      meetingId: safeIdArb(4, 10),
      status: fc.constantFrom("PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT"),
      schoolYear: fc.constantFrom("25-26", "26-27"),
      quarter: quarterArb,
      dayOffset: fc.integer({ min: 0, max: 300 }),
      imported: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(meetingRowArb, {
          minLength: 0,
          maxLength: 14,
          selector: (r) => r.meetingId,
        }),
        async (rawMeetings) => {
          const rows = [...rawMeetings]
            .sort(
              (a, b) =>
                a.dayOffset - b.dayOffset || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            )
            .map((r) => ({
              id: r.id,
              meetingId: r.meetingId,
              status: r.status,
              meeting: {
                date: new Date(Date.UTC(2026, 0, 1 + r.dayOffset)),
                term: { schoolYear: r.schoolYear, quarter: r.quarter },
              },
              imported: r.imported,
            }));

          const runOnce = async (
            inputRows: typeof rows,
            existingAdj: Map<string, { id: string; amount: number; imported: boolean }>,
          ) => {
            const store = new Map(existingAdj);
            const provenance = [
              ...inputRows
                .filter((r) => r.imported)
                .map((r) => ({ entity: "MeetingAttendance", recordId: r.id })),
              ...[...store.values()]
                .filter((a) => a.imported)
                .map((a) => ({ entity: "ServiceHourAdjustment", recordId: a.id })),
            ];
            const tx = {
              $executeRaw: async () => 1,
              meetingAttendance: { findMany: async () => inputRows },
              serviceHourAdjustment: {
                findMany: async () =>
                  [...store.values()].map((a) => ({ id: a.id })),
                deleteMany: async ({
                  where,
                }: {
                  where: { id: { notIn: string[] } };
                }) => {
                  const keep = new Set(where.id.notIn);
                  for (const id of [...store.keys()]) {
                    if (id.startsWith("mtgabs_") && !keep.has(id)) {
                      store.delete(id);
                    }
                  }
                  return { count: 0 };
                },
                createMany: async ({
                  data,
                }: {
                  data: { id: string; amount: number }[];
                }) => {
                  for (const item of data) {
                    store.set(item.id, {
                      id: item.id,
                      amount: item.amount,
                      imported: false,
                    });
                  }
                  return { count: data.length };
                },
              },
              importedRecordProvenance: {
                findMany: async () => provenance,
              },
            } as unknown as TransactionDb;

            await reconcileMeetingHours(tx, "tutor-1");
            return store;
          };

          const initial = new Map<
            string,
            { id: string; amount: number; imported: boolean }
          >([
            [
              "mtgabs_archived_tutor-1",
              { id: "mtgabs_archived_tutor-1", amount: 0.25, imported: true },
            ],
          ]);

          const afterRun1 = await runOnce(rows, initial);
          const afterRun2 = await runOnce(rows, afterRun1);

          // Strict idempotence across repeated reconciliations.
          expect([...afterRun2.entries()].sort()).toEqual(
            [...afterRun1.entries()].sort(),
          );
          // Imported archive deduction is always preserved.
          expect(afterRun1.has("mtgabs_archived_tutor-1")).toBe(true);

          // Monotonicity: excusing any single native unexcused absence decreases or preserves deduction count by at most 1.
          const firstNativeUnexcusedIdx = rows.findIndex(
            (r) => !r.imported && r.status === "UNEXCUSED_ABSENT",
          );
          if (firstNativeUnexcusedIdx !== -1) {
            const amendedRows = rows.map((r, idx) =>
              idx === firstNativeUnexcusedIdx
                ? { ...r, status: "EXCUSED_ABSENT" as const }
                : r,
            );
            const afterAmend = await runOnce(amendedRows, afterRun1);
            const delta = afterRun1.size - afterAmend.size;
            expect(delta === 0 || delta === 1).toBe(true);
            // Total deduction hours match count * DEDUCTION.MISSED_MEETING_UNEXCUSED.
            const nativeDeductions = [...afterAmend.values()].filter(
              (a) => !a.imported,
            );
            expect(
              sumServiceHours(nativeDeductions.map((a) => a.amount)),
            ).toBe(nativeDeductions.length * DEDUCTION.MISSED_MEETING_UNEXCUSED);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("zeroWindowBlockNeedsSlotUpdate, pairingIdsChangingFallbackCredit, slotEditChangesRecordedAttendance & assertPreservedNoShowCredit enforce permutation-invariant block semantics", async () => {
    // Regression: empty members[] must return false (never vacuous true).
    expect(
      zeroWindowBlockNeedsSlotUpdate({
        primary: { shFactor: 1, shCount: 0 },
        members: [],
        durationMin: 60,
      }),
    ).toBe(false);

    const flagArb: fc.Arbitrary<SubmissionCreditFlag> = fc.record({
      state: fc.constantFrom("PENDING", "DISMISSED", "CONFIRMED"),
      expected: fc.constantFrom(-1, 0, 1, 2),
      observed: fc.constantFrom(-1, 0, 1, 2),
    });

    const memberArb: fc.Arbitrary<
      ZeroWindowCreditBlockMember & { mergeGroupId: string | null }
    > = fc.record({
      id: safeIdArb(3, 10),
      mergeGroupId: fc.option(fc.constantFrom("blk-1", "blk-2"), { nil: null }),
      startMin: fc.constantFrom(0, 600),
      endMin: fc.constantFrom(0, 660),
      shFactor: fc.constantFrom(0, 1, 2),
      shCount: fc.constantFrom(0, 0.5, 1, 1.5, 2),
      flags: fc.array(flagArb, { minLength: 0, maxLength: 3 }),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(memberArb, {
          minLength: 0,
          maxLength: 8,
          selector: (m) => m.id,
        }),
        fc.option(fc.integer({ min: 480, max: 900 }), { nil: null }),
        fc.integer({ min: 15, max: 120 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 8,
          maxLength: 8,
        }),
        (sessions, startMin, duration, permKeys) => {
          const endMin = startMin === null ? null : startMin + duration;
          const resA = slotEditChangesRecordedAttendance({
            sessions,
            startMin,
            endMin,
          });
          const resB = slotEditChangesRecordedAttendance({
            sessions: permuteWithKeys(sessions, permKeys),
            startMin,
            endMin,
          });
          expect(resB).toBe(resA);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // holdsSubmissionCredit requires non-DISMISSED and negative sentinel.
    fc.assert(
      fc.property(flagArb, (flag) => {
        expect(holdsSubmissionCredit(flag)).toBe(
          flag.state !== "DISMISSED" && (flag.expected < 0 || flag.observed < 0),
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // pairingIdsChangingFallbackCredit respects roundToHalfHour 10/11 and 30/31 pivots.
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: safeIdArb(3, 8),
            startMin: fc.integer({ min: 0, max: 900 }),
            duration: fc.integer({ min: -10, max: 120 }),
          }),
          { minLength: 0, maxLength: 8 },
        ),
        fc.integer({ min: 15, max: 120 }),
        (rawPairings, nextDurationMin) => {
          const pairings = rawPairings.map((p) => ({
            id: p.id,
            startMin: p.startMin,
            endMin: p.startMin + p.duration,
          }));
          const changed = pairingIdsChangingFallbackCredit(
            pairings,
            nextDurationMin,
          );
          const expected = pairings
            .filter(
              (p) =>
                roundToHalfHour(resolvePlannedSessionDurationMin({ pairing: p })) !==
                roundToHalfHour(nextDurationMin),
            )
            .map((p) => p.id);
          expect(changed).toEqual(expected);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // assertPreservedNoShowCredit: primary row status always takes precedence over sibling rows under any row order!
    const statusOrderCases = [
      { primary: "PRESENT" as const, sibling: "UNEXCUSED_ABSENT" as const, shouldThrow: false },
      { primary: "UNEXCUSED_ABSENT" as const, sibling: "EXCUSED_ABSENT" as const, shouldThrow: true },
      { primary: "EXCUSED_ABSENT" as const, sibling: "UNEXCUSED_ABSENT" as const, shouldThrow: false },
    ];
    for (const c of statusOrderCases) {
      const attRows = [
        {
          sessionId: "blk-primary",
          session: { mergeGroupId: "blk-primary" },
          tuteeId: "tutee-1",
          status: c.primary,
        },
        {
          sessionId: "blk-sibling",
          session: { mergeGroupId: "blk-primary" },
          tuteeId: "tutee-1",
          status: c.sibling,
        },
      ];
      for (const ordered of [attRows, [...attRows].reverse()]) {
        const tx = {
          session: {
            findMany: async () => [
              {
                id: "blk-sibling",
                mergeGroupId: "blk-primary",
                tutorStatus: "PRESENT",
              },
            ],
          },
          sessionTutee: {
            findMany: async () => ordered,
          },
        } as unknown as TransactionDb;

        if (c.shouldThrow) {
          await expect(
            assertPreservedNoShowCredit(tx, "slot-1"),
          ).rejects.toMatchObject({ code: "CONFLICT" });
        } else {
          await expect(
            assertPreservedNoShowCredit(tx, "slot-1"),
          ).resolves.toBeUndefined();
        }
      }
    }
  });

  it("schoolHoursPriorEditions rejects NaN/fractional/<2 revisions, schoolHoursExportName trims safely, and monthlyHours schemas enforce strict boundaries", () => {
    // Regression: NaN and non-integer revisions previously bypassed `revision < 2`.
    for (const badRev of [NaN, Infinity, -Infinity, -1, 0, 1, 1.5, 2.5]) {
      expect(
        schoolHoursPriorEditions(
          { previousEditionAmount: 1, hoursToAdd: 0.5 },
          badRev,
        ),
      ).toEqual([]);
    }

    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 10 }),
        fc.array(
          fc.record({
            revision: fc.integer({ min: 1, max: 9 }),
            monthAmount: realisticFractionalHoursArb,
            correctionToCurrent: realisticFractionalHoursArb,
          }),
          { minLength: 1, maxLength: 6 },
        ),
        (rev, priorEditions: SchoolHoursPriorEdition[]) => {
          const snapshot = priorEditions.map((e) => ({ ...e }));
          const out = schoolHoursPriorEditions(
            { priorEditions, previousEditionAmount: 0, hoursToAdd: 0 },
            rev,
          );
          expect(priorEditions).toEqual(snapshot);
          for (let i = 1; i < out.length; i++) {
            expect(out[i - 1]!.revision).toBeLessThanOrEqual(out[i]!.revision);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // schoolHoursExportName ignores preferredName alone when first/last are absent, and trims whitespace.
    expect(
      schoolHoursExportName({
        firstName: "   ",
        lastName: null,
        preferredName: "Nick",
        legacyName: "  Legacy Label  ",
        nameFieldsConfirmed: true,
      }),
    ).toBe("Legacy Label");

    // monthlyHoursSettingsInput & monthlyHoursGenerateInput strict validation.
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(1, 20), { minLength: 0, maxLength: 5 }),
        fc.integer({ min: 1, max: 28 }),
        fc.integer({ min: 0, max: 23 }),
        fc.integer({ min: 0, max: 59 }),
        ianaTimeZoneArb,
        yearMonthArb,
        (recipientUserIds, dayOfMonth, hour, minute, timeZone, month) => {
          const localTime = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
          const validSettings = {
            enabled: true,
            recipientUserIds,
            dayOfMonth,
            localTime,
            timeZone,
            expectedVersion: 0,
          };
          expect(monthlyHoursSettingsInput.safeParse(validSettings).success).toBe(
            true,
          );
          // Unknown extra key rejected by .strict().
          expect(
            monthlyHoursSettingsInput.safeParse({
              ...validSettings,
              extra: true,
            }).success,
          ).toBe(false);
          // Duplicate recipient rejected.
          if (recipientUserIds.length > 0) {
            expect(
              monthlyHoursSettingsInput.safeParse({
                ...validSettings,
                recipientUserIds: [...recipientUserIds, recipientUserIds[0]!],
              }).success,
            ).toBe(false);
          }
          // Day 29 rejected.
          expect(
            monthlyHoursSettingsInput.safeParse({
              ...validSettings,
              dayOfMonth: 29,
            }).success,
          ).toBe(false);

          const validGenerate = {
            month,
            expectedVersion: 1,
            expectedContentHash: "a".repeat(64),
            expectedLatestRevision: 0,
            requestId: "11111111-1111-4111-8111-111111111111",
          };
          expect(monthlyHoursGenerateInput.safeParse(validGenerate).success).toBe(
            true,
          );
          expect(
            monthlyHoursGenerateInput.safeParse({
              ...validGenerate,
              expectedContentHash: "G".repeat(64),
            }).success,
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // schoolHoursSnapshotSchema rejects non-carry rows missing carry under carry-aware policy and rejects invalid carry precision.
    const badCarrySnapshot = {
      schemaVersion: 1,
      postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
      month: "2026-09",
      revision: 1,
      generatedAt: "2026-09-30T04:00:00Z",
      timeZone: "Asia/Shanghai",
      predecessorId: null,
      supersedesId: null,
      includeStatistics: false,
      rows: [
        {
          beneficiaryId: "user:u1",
          exportName: "Alice",
          schoolAccountKey: "S1",
          nameParts: {
            firstName: "Alice",
            lastName: null,
            preferredName: null,
            alternativeNames: null,
            legacyName: null,
            confirmed: true,
          },
          current: { earned: 1, extras: 0, deductions: 0, crew: 0 },
          previous: { earned: 0, extras: 0, deductions: 0, crew: 0 },
          change: { earned: 1, extras: 0, deductions: 0, crew: 0 },
          tutoringChange: 1,
          crewChange: 0,
          hoursToAdd: 1,
          carryInHours: "0",
          carryOutHours: "1e-325",
          monthAmount: 1,
          previousEditionAmount: null,
          previousMonthAmount: null,
          monthComparison: null,
          unchanged: false,
        },
      ],
      totals: {
        people: 1,
        tutoringChange: 1,
        crewChange: 0,
        hoursToAdd: 1,
        monthAmount: 1,
      },
    };
    expect(schoolHoursSnapshotSchema.safeParse(badCarrySnapshot).success).toBe(
      false,
    );
  });

  it("tutee-history partitions rows cleanly and tutorSubjectGroups is strictly permutation-invariant across all four input arrays", () => {
    const tuteeRowArb = fc.record({
      status: fc.constantFrom("ACTIVE", "PENDING", "INACTIVE", ...PROTOTYPE_KEYS),
      intakeTermId: fc.option(fc.constantFrom("term-1", "term-2", ""), {
        nil: null,
      }),
    });

    fc.assert(
      fc.property(
        fc.array(tuteeRowArb, { minLength: 0, maxLength: 16 }),
        fc.option(fc.constantFrom("term-1", "term-2"), { nil: null }),
        (rows, activeTermId) => {
          const current = rows.filter((r) =>
            matchesTuteeHistoryView(
              isHistoricalTutee(r, activeTermId),
              "current",
            ),
          );
          const historical = rows.filter((r) =>
            matchesTuteeHistoryView(
              isHistoricalTutee(r, activeTermId),
              "historical",
            ),
          );
          const all = rows.filter((r) =>
            matchesTuteeHistoryView(isHistoricalTutee(r, activeTermId), "all"),
          );

          expect(all).toHaveLength(rows.length);
          expect(current.length + historical.length).toBe(rows.length);

          for (const row of rows) {
            const hist = isHistoricalTutee(row, activeTermId);
            if (row.status === "INACTIVE") {
              expect(hist).toBe(true);
            } else if (!row.intakeTermId) {
              // Undated non-inactive rows remain current regardless of activeTermId.
              expect(hist).toBe(false);
            } else {
              expect(hist).toBe(row.intakeTermId !== activeTermId);
            }
            const views: TuteeHistoryView[] = ["current", "historical", "all"];
            expect(
              views.filter((v) => matchesTuteeHistoryView(hist, v)).length,
            ).toBe(2);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // tutorSubjectGroups: strict permutation invariance across subjects, qualifications, grants, and willingness.
    const subjectIds = ["s1", "s2", "s3", "s4", "s5"] as const;
    const subjectsArb = fc.tuple(
      ...subjectIds.map((id, idx) =>
        fc.record({
          id: fc.constant(id),
          name: fc.constant(`Subject ${id}`),
          active: fc.boolean(),
          group: fc.option(
            fc.constantFrom(
              { id: "g-math", name: "Math", rank: 1 },
              { id: "g-sci", name: "Science", rank: 2 },
            ),
            { nil: null },
          ),
          level: fc.option(
            fc.record({
              id: fc.constant(`lvl-${idx % 3}`),
              name: fc.constant(`Level ${idx % 3}`),
              rank: fc.constant(idx % 3),
              active: fc.boolean(),
            }),
            { nil: null },
          ),
        }),
      ),
    );
    const qualsArb = fc.uniqueArray(
      fc.record({
        subjectId: fc.constantFrom(...subjectIds),
        status: fc.constantFrom("APPROVED", "PENDING", "REJECTED"),
      }),
      { minLength: 0, maxLength: 5, selector: (q) => q.subjectId },
    );
    const grantsArb = fc.array(
      fc.record({
        sourceSubjectId: fc.constantFrom(...subjectIds),
        subjectId: fc.constantFrom(...subjectIds),
      }),
      { minLength: 0, maxLength: 10 },
    );
    const willingnessArb = fc.uniqueArray(
      fc.record({
        subjectId: fc.constantFrom(...subjectIds),
        willing: fc.boolean(),
      }),
      { minLength: 0, maxLength: 5, selector: (w) => w.subjectId },
    );

    fc.assert(
      fc.property(
        subjectsArb,
        qualsArb,
        grantsArb,
        willingnessArb,
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 10,
          maxLength: 10,
        }),
        (subjects, quals, grants, willingness, permKeys) => {
          const outA = tutorSubjectGroups(subjects, quals, grants, willingness);
          const outB = tutorSubjectGroups(
            permuteWithKeys(subjects, permKeys),
            permuteWithKeys(quals, permKeys),
            permuteWithKeys(grants, permKeys),
            permuteWithKeys(willingness, permKeys),
          );
          expect(outB).toEqual(outA);

          const qualById = new Map<string, (typeof quals)[number]["status"]>(
            quals.map((q) => [q.subjectId, q.status]),
          );
          const willingById = new Map<string, boolean>(
            willingness.map((w) => [w.subjectId, w.willing]),
          );
          const flattened = outA.flatMap((g) => g.subjects);

          for (const row of flattened) {
            // Wholly unrecorded subjects are never included.
            expect(row.qualified || row.approval !== null || row.willing !== null).toBe(
              true,
            );
            // Every inheritedFrom source must be APPROVED and never equal to row.id.
            for (const src of row.inheritedFrom) {
              expect(src.id).not.toBe(row.id);
              expect(qualById.get(src.id)).toBe("APPROVED");
            }
            // Explicit false willingness is preserved.
            if (willingById.get(row.id) === false) {
              expect(row.willing).toBe(false);
            }
          }
          // Every subject with explicit willingness (including false) appears in output.
          for (const w of willingness) {
            expect(flattened.some((r) => r.id === w.subjectId)).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

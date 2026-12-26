import { afterEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { TRPCError } from "@trpc/server";
import { Prisma, type Headcount } from "../../../generated/prisma";
import {
  ABSENCE_LIMIT_PER_SEMESTER,
  cleanServiceHoursSum,
  computeSessionHours,
  DEDUCTION,
  monthKey,
  overLimitAbsenceDeduction,
  roundToHalfHour,
  sessionFactor,
  shCount,
  type SessionTutorStatus,
  type TuteeAttendanceStatus,
} from "~/lib/service-hours";
import {
  formatSchoolHours,
  formatSchoolHoursCarryMinutes,
  schoolHoursApproximation,
  schoolHoursRoundedDuration,
} from "~/lib/school-hours-format";
import { formatMonthlyHours } from "~/lib/monthly-hours-format";
import {
  detectSchoolHoursIdentityCollapseConflict,
  foldSchoolHoursPreviousPeople,
  mergeSchoolHoursOpeningPeople,
  normalizeSchoolHoursAccountKey,
  previewSchoolHoursIconUrl,
  resolveSchoolHoursConsumedOpeningIds,
  resolveSchoolHoursPersonBeneficiary,
  sumSchoolHoursPreviousMonthAmount,
  validateSchoolHoursBaselineSources,
  type SchoolHoursAccountKeyReconciliation,
  type SchoolHoursBaselinePerson,
  type SchoolHoursBaselineSource,
} from "~/server/school-hours";
import { emailOrigin } from "~/server/email/urls";
import {
  quantizeSchoolHours,
  sumSchoolHoursCarry,
} from "~/server/school-hours-posting";
import {
  hasServiceHoursRecords,
  HOURS_SORT_KEYS,
  selectServiceHoursRows,
  serviceHoursSubtotal,
  serviceHoursViewParser,
  type HoursSortKey,
  type ServiceHoursRow,
  type ServiceHoursView,
} from "~/lib/service-hours-view";
import {
  clearInterviewHours,
  INTERVIEW_HOURS_REASON,
  interviewHoursId,
  reviewInterviewCompletion,
  sameInterviewCompletionEvidence,
  sameRetainedInterviewServiceEvidence,
  type CompletionEvidence,
} from "~/server/interview-hours";
import {
  inspectInterviewAdjustmentSources,
  type AdjustmentSourceRow,
} from "~/server/interview-adjustment-source";
import {
  nextSchoolHoursOccurrence,
  schoolHoursDueAt,
  shiftMonth as shiftSchoolMonth,
} from "~/server/school-hours-time";
import {
  firstMonthlyHoursOccurrence,
  monthlyHoursDueAt,
  shiftMonth as shiftMonthlyMonth,
} from "~/server/monthly-hours-time";
import { schoolHoursExportName } from "~/lib/school-hours-name";
import { schoolHoursPreviewChanged, schoolHoursVisibleRows } from "~/lib/school-hours-visibility";
import {
  schoolHoursPriorEditions,
  type SchoolHoursPriorEdition,
} from "~/lib/school-hours-corrections";
import { parseSchoolHoursReportLocale } from "~/server/school-hours-report-locale";
import {
  schoolHoursEmailCopy,
  type SchoolHoursPublicReport,
  type SchoolHoursPublicRow,
} from "~/server/school-hours-email";
import { publicSchoolHoursReport } from "~/server/school-hours-public";
import { monthlyHoursEmailCopy } from "~/server/monthly-hours-email";
import {
  buildMonthlyHoursSnapshot,
  monthlyHoursCsv,
  monthlyHoursDeliveryCounts,
  type MonthlyHoursSnapshot,
} from "~/server/monthly-hours";
import {
  schoolHoursSettingsInput,
  schoolHoursSnapshotSchema,
} from "~/server/school-hours-input";
import {
  issueSchoolHoursToken,
  parseSchoolHoursToken,
  schoolHoursTokenHash,
  schoolHoursTokenMatches,
} from "~/server/school-hours-link";
import {
  issueSchoolHoursRecipientToken,
  parseSchoolHoursRecipientToken,
  schoolHoursRecipientTokenMatches,
} from "~/server/school-hours-recipient-token";
import {
  SchoolHoursRecipientFault,
  schoolHoursReminderTime,
} from "~/server/school-hours-recipient";
import { reconcileMeetingHours } from "~/server/meeting-hours";
import { serviceHoursSummary } from "~/server/service-hours-summary";
import {
  buildPeriodReportTruncation,
  foldCrewStats,
  MAX_RETIREMENT_CHAIN_HOPS,
  resolveCanonicalCrewUserId,
  sliceBoundedRows,
  type CrewUserNode,
  type PatrolAggRow,
} from "~/server/period-report-helpers";
import { headcountMin } from "~/server/crew/flags";
import {
  attendanceRatingField,
  autoAbsenceCardTuteeIds,
  isNoActualSession,
  resolvePlannedSessionDurationMin,
} from "~/lib/attendance-submission";
import { QUARTERS, type Quarter } from "~/lib/period";
import { programDateTimeInput } from "~/lib/program-time";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import {
  boundedDateArb,
  ianaTimeZoneArb,
  permuteWithKeys,
  PROP_RUNS,
  safeIdArb,
  schoolYearArb,
  yearMonthArb,
} from "./helpers";

const ExactDecimal = Prisma.Decimal.clone({ precision: 700 });
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const quarterArb: fc.Arbitrary<Quarter> = fc.constantFrom(...QUARTERS);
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
const quarterHourArb: fc.Arbitrary<number> = fc
  .integer({ min: 0, max: 40 })
  .map((q) => q / 4);
const pastDateArb: fc.Arbitrary<Date> = fc.date({
  min: new Date("2020-01-01T00:00:00.000Z"),
  max: new Date("2025-12-31T23:59:59.000Z"),
  noInvalidDate: true,
});
const localTimeArb: fc.Arbitrary<string> = fc
  .tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
  .map(
    ([hour, minute]) =>
      `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  );
const lowerAlphaArb = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split(""));
const lowerAlphaNumArb = fc.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyz0123456789".split(""),
);
const emailArb: fc.Arbitrary<string> = fc
  .tuple(
    lowerAlphaArb,
    fc.string({ unit: lowerAlphaNumArb, minLength: 2, maxLength: 10 }),
    lowerAlphaArb,
    fc.string({ unit: lowerAlphaNumArb, minLength: 2, maxLength: 8 }),
  )
  .map(([a, local, b, domain]) => `${a}${local}@${b}${domain}.example.com`);

function expectTrpcConflict(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TRPCError);
  if (caught instanceof TRPCError) {
    expect(caught.code).toBe("CONFLICT");
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

// ============================================================================
// 1. Core service-hour formula, 10/11-minute rounding pivot & deductions
// ============================================================================
describe("Cluster 1: Core service-hour formula, rounding pivot & deductions (3993807e7, e11db5b8f, 8561a93ce)", () => {
  it("sessionFactor enforces tutor-absent zero, excused-only zero, unexcused baseline, 1+p present, and permutation invariance", () => {
    fc.assert(
      fc.property(
        tutorStatusArb,
        fc.array(tuteeStatusArb, { minLength: 0, maxLength: 12 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 0,
          maxLength: 12,
        }),
        (tutorStatus, tuteeStatuses, keys) => {
          const factor = sessionFactor(tutorStatus, tuteeStatuses);
          const present = tuteeStatuses.filter((s) => s === "PRESENT").length;
          const unexcused = tuteeStatuses.filter(
            (s) => s === "UNEXCUSED_ABSENT",
          ).length;

          if (tutorStatus === "TUTOR_ABSENT") {
            expect(factor).toBe(0);
          } else if (present === 0 && unexcused === 0) {
            expect(factor).toBe(0);
          } else if (present === 0) {
            expect(factor).toBe(1);
          } else {
            expect(factor).toBe(1 + present);
          }

          const permuted = permuteWithKeys(tuteeStatuses, keys);
          expect(sessionFactor(tutorStatus, permuted)).toBe(factor);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sessionFactor yields 0 for empty or all-excused rosters even when held", () => {
    fc.assert(
      fc.property(
        heldTutorStatusArb,
        fc.integer({ min: 0, max: 10 }),
        (tutorStatus, excusedCount) => {
          const roster: TuteeAttendanceStatus[] = Array.from(
            { length: excusedCount },
            () => "EXCUSED_ABSENT",
          );
          expect(sessionFactor(tutorStatus, roster)).toBe(0);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("roundToHalfHour lands on the half-hour grid, is monotonic, and obeys exact 10/11 and 30/31 pivots", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 48 }),
        fc.integer({ min: 0, max: 59 }),
        (hours, remainder) => {
          const durationMin = hours * 60 + remainder;
          const rounded = roundToHalfHour(durationMin);

          expect(rounded).toBeGreaterThanOrEqual(0);
          expect(Number.isInteger(rounded * 2)).toBe(true);

          if (remainder <= 10) {
            expect(rounded).toBe(hours);
          } else if (remainder <= 30) {
            expect(rounded).toBe(hours + 0.5);
          } else {
            expect(rounded).toBe(hours + 1);
          }

          expect(roundToHalfHour(hours * 60 + 10)).toBe(hours);
          expect(roundToHalfHour(hours * 60 + 11)).toBe(hours + 0.5);
          expect(roundToHalfHour(hours * 60 + 30)).toBe(hours + 0.5);
          expect(roundToHalfHour(hours * 60 + 31)).toBe(hours + 1);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1440 }),
        fc.integer({ min: 0, max: 1440 }),
        (a, b) => {
          const low = Math.min(a, b);
          const high = Math.max(a, b);
          expect(roundToHalfHour(low)).toBeLessThanOrEqual(
            roundToHalfHour(high),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("shCount, overLimitAbsenceDeduction, monthKey, and computeSessionHours compose consistently", () => {
    fc.assert(
      fc.property(
        tutorStatusArb,
        fc.array(tuteeStatusArb, { minLength: 0, maxLength: 8 }),
        fc.integer({ min: 0, max: 1000 }),
        fc.integer({ min: 0, max: 360 }),
        boundedDateArb,
        fc.integer({ min: 0, max: 25 }),
        (tutorStatus, tuteeStatuses, startMin, duration, date, totalAbsences) => {
          const endMin = startMin + duration;
          const computed = computeSessionHours({
            tutorStatus,
            tuteeStatuses,
            startMin,
            endMin,
            date,
          });
          const expectedFactor = sessionFactor(tutorStatus, tuteeStatuses);

          expect(computed.durationMin).toBe(duration);
          expect(computed.shFactor).toBe(expectedFactor);
          expect(computed.shCount).toBe(shCount(duration, expectedFactor));
          expect(computed.shCount).toBe(
            roundToHalfHour(duration) * expectedFactor,
          );
          if (expectedFactor === 0) {
            expect(computed.shCount).toBe(0);
          }

          const key = monthKey(date);
          expect(computed.month).toBe(key);
          expect(key).toBe(date.toISOString().slice(0, 7));
          expect(/^\d{4}-(0[1-9]|1[0-2])$/.test(key)).toBe(true);

          const deduction = overLimitAbsenceDeduction(totalAbsences);
          if (totalAbsences <= ABSENCE_LIMIT_PER_SEMESTER) {
            expect(deduction).toBe(0);
          } else {
            expect(deduction).toBe(
              (totalAbsences - ABSENCE_LIMIT_PER_SEMESTER) *
                DEDUCTION.OVER_LIMIT_ABSENCE,
            );
          }
          expect(overLimitAbsenceDeduction(totalAbsences + 1)).toBe(
            totalAbsences >= ABSENCE_LIMIT_PER_SEMESTER
              ? deduction + 0.25
              : 0,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 2. Exact fractional service hours & display formatting
// ============================================================================
describe("Cluster 2: Exact fractional service hours & display formatting (4e9ee5bc3 / #817, a33e93635, 7a690c2cc)", () => {
  it("formatSchoolHours round-trips losslessly through Number, canonicalizes -0/+0, and applies sign", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double({
            min: -1e12,
            max: 1e12,
            noNaN: true,
            noDefaultInfinity: true,
          }),
          fc.constantFrom(
            0,
            -0,
            Number.MIN_VALUE,
            -Number.MIN_VALUE,
            1 / 3,
            -80 / 60,
          ),
        ),
        fc.boolean(),
        (value, signed) => {
          const formatted = formatSchoolHours(value, signed);
          expect(formatted).not.toBe("-0");
          expect(formatted).not.toBe("+0");

          const expectedNumeric = Object.is(value, -0) ? 0 : value;
          expect(Number(formatted)).toBe(expectedNumeric);

          if (expectedNumeric === 0) {
            expect(formatted).toBe("0");
          } else if (expectedNumeric > 0) {
            expect(formatted.startsWith("+")).toBe(signed);
            expect(formatted.startsWith("-")).toBe(false);
          } else {
            expect(formatted.startsWith("-")).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("schoolHoursRoundedDuration keeps minutes in 0..59, preserves exact sign symmetry including half-minutes, canonicalizes zero, and rejects non-finite", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double({
            min: -1e7,
            max: 1e7,
            noNaN: true,
            noDefaultInfinity: true,
          }),
          fc.integer({ min: 0, max: 5000 }).map((k) => (2 * k + 1) / 120),
          fc.constantFrom(
            0,
            -0,
            1e-9,
            -1e-9,
            0.5 / 60,
            -0.5 / 60,
            1e100,
            -1e100,
          ),
        ),
        fc.boolean(),
        (value, signed) => {
          const pos = schoolHoursRoundedDuration(Math.abs(value), signed);
          const neg = schoolHoursRoundedDuration(-Math.abs(value), signed);
          const direct = schoolHoursRoundedDuration(value, signed);

          for (const out of [pos, neg, direct]) {
            expect(out.minutes).toBeGreaterThanOrEqual(0);
            expect(out.minutes).toBeLessThanOrEqual(59);
            expect(Number.isInteger(out.minutes)).toBe(true);
            expect(out.hours).toBeGreaterThanOrEqual(0);
            expect(Number.isInteger(out.hours)).toBe(true);
          }

          expect(neg.hours).toBe(pos.hours);
          expect(neg.minutes).toBe(pos.minutes);

          if (pos.hours === 0 && pos.minutes === 0) {
            expect(pos.sign).toBe("");
            expect(neg.sign).toBe("");
          } else {
            expect(pos.sign).toBe(signed ? "+" : "");
            expect(neg.sign).toBe("-");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    for (const nonFinite of [NaN, Infinity, -Infinity]) {
      expect(() => schoolHoursRoundedDuration(nonFinite)).toThrow(RangeError);
    }
  });

  it("schoolHoursApproximation never formats nonzero values as zero and stays within 4-decimal rounding bound", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double({
            min: -1e6,
            max: 1e6,
            noNaN: true,
            noDefaultInfinity: true,
          }),
          fc.integer({ min: -500, max: 500 }).map((k) => k / 60),
          fc.double({
            min: -4.9e-5,
            max: 4.9e-5,
            noNaN: true,
            noDefaultInfinity: true,
          }),
          fc.constantFrom(
            0,
            -0,
            1e-12,
            -1e-12,
            Number.MIN_VALUE,
            -Number.MIN_VALUE,
          ),
        ),
        fc.boolean(),
        (value, signed) => {
          const approx = schoolHoursApproximation(value, signed);
          if (approx !== null) {
            expect(approx).not.toBe("0");
            expect(approx).not.toBe("+0");
            expect(approx).not.toBe("-0");
            const numeric = Number(approx);
            expect(numeric).not.toBe(0);
            expect(numeric).not.toBe(value);
            expect(Math.abs(numeric - value)).toBeLessThanOrEqual(5e-5 + 1e-9);
          } else if (Number.isFinite(value)) {
            const rounded = Number(value.toFixed(4));
            expect(rounded === value || rounded === 0).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    for (const nonFinite of [NaN, Infinity, -Infinity]) {
      expect(schoolHoursApproximation(nonFinite, true)).toBeNull();
      expect(schoolHoursApproximation(nonFinite, false)).toBeNull();
    }
  });

  it("formatSchoolHoursCarryMinutes handles non-finite, zero, tiny nonzero, and exact minute carries", () => {
    for (const invalid of ["NaN", "Infinity", "-Infinity", "not-a-number"]) {
      expect(formatSchoolHoursCarryMinutes(invalid)).toBe("—");
    }
    for (const zero of ["0", "-0", "0.000", "-0.0"]) {
      expect(formatSchoolHoursCarryMinutes(zero)).toBe("0");
    }

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 45 }).chain((exp) =>
          fc
            .constantFrom(1, -1)
            .map((sign) => `${sign < 0 ? "-" : ""}1e-${exp + 6}`),
        ),
        (tinyCarry) => {
          expect(formatSchoolHoursCarryMinutes(tinyCarry)).toBe("≈ 0");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: -500, max: 500 }).filter((k) => k !== 0),
        (wholeMinutes) => {
          const carryHours = (wholeMinutes / 60).toString();
          expect(formatSchoolHoursCarryMinutes(carryHours)).toBe(
            String(wholeMinutes),
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("formatMonthlyHours omits trailing zeros, never emits -0, and stays within 4-decimal rounding bound", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double({
            min: -1e6,
            max: 1e6,
            noNaN: true,
            noDefaultInfinity: true,
          }),
          fc.constantFrom(0, -0, -1e-10, 1e-10, 1.5, 2.25, -3.1),
        ),
        (value) => {
          const out = formatMonthlyHours(value);
          expect(out).not.toBe("-0");
          if (out.includes(".")) {
            expect(out.endsWith("0")).toBe(false);
          }
          expect(Math.abs(Number(out) - value)).toBeLessThanOrEqual(5e-5 + 1e-9);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 3. Tenth-hour quantization & exact Decimal carry conservation
// ============================================================================
describe("Cluster 3: Tenth-hour quantization & exact Decimal carry conservation (4e9ee5bc3, 7a690c2cc, 9ddb8cdfa)", () => {
  const safeChangeArb: fc.Arbitrary<number> = fc.oneof(
    fc.integer({ min: -240, max: 240 }).map((mins) => mins / 60),
    fc.double({ min: -500, max: 500, noNaN: true, noDefaultInfinity: true }),
    fc.constantFrom(
      0,
      -0,
      80 / 60,
      4 / 60,
      -80 / 60,
      -4 / 60,
      1e-16,
      -1e-16,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
    ),
  );
  const validCarryStrArb: fc.Arbitrary<string> = fc.oneof(
    fc.constant("0"),
    safeChangeArb.map((n) => (Object.is(n, -0) ? "0" : n.toString())),
    fc.constantFrom("1e-324", "-1e-324", "-3e-17", "0.099999999999999"),
  );

  it("quantizeSchoolHours enforces exact single-step Decimal conservation, non-negativity, tenth granularity, and zero-change idempotence", () => {
    fc.assert(
      fc.property(safeChangeArb, validCarryStrArb, (rawChange, carryIn) => {
        const result = quantizeSchoolHours(rawChange, carryIn);

        expect(result.hoursToAdd).toBeGreaterThanOrEqual(0);
        expect(Object.is(result.hoursToAdd, -0)).toBe(false);
        expect(new ExactDecimal(result.hoursToAdd).times(10).isInteger()).toBe(
          true,
        );

        const lhs = new ExactDecimal(result.hoursToAdd).plus(
          result.carryOutHours,
        );
        const rhs = new ExactDecimal(rawChange).plus(carryIn);
        expect(lhs.eq(rhs)).toBe(true);

        const repeated = quantizeSchoolHours(0, result.carryOutHours);
        expect(repeated).toEqual({
          hoursToAdd: 0,
          carryOutHours: result.carryOutHours,
        });
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("quantizeSchoolHours preserves exact cumulative Decimal conservation across multi-month sequences", () => {
    fc.assert(
      fc.property(
        fc.array(safeChangeArb, { minLength: 1, maxLength: 16 }),
        validCarryStrArb,
        (changes, initialCarry) => {
          let carry = initialCarry;
          let totalPosted = new ExactDecimal(0);
          let totalEarned = new ExactDecimal(initialCarry);

          for (const change of changes) {
            const step = quantizeSchoolHours(change, carry);
            expect(step.hoursToAdd).toBeGreaterThanOrEqual(0);
            expect(
              new ExactDecimal(step.hoursToAdd).times(10).isInteger(),
            ).toBe(true);

            totalPosted = totalPosted.plus(step.hoursToAdd);
            totalEarned = totalEarned.plus(change);
            carry = step.carryOutHours;

            expect(totalPosted.plus(carry).eq(totalEarned)).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("quantizeSchoolHours rejects non-finite rawChange and malformed carry strings with RangeError", () => {
    for (const badRaw of [NaN, Infinity, -Infinity]) {
      expect(() => quantizeSchoolHours(badRaw)).toThrow(RangeError);
    }
    for (const badCarry of [
      "NaN",
      "Infinity",
      "-Infinity",
      "0x10",
      "abc",
      "1e-325",
      "1e309",
      "",
    ]) {
      expect(() => quantizeSchoolHours(0, badCarry)).toThrow(RangeError);
      expect(() => sumSchoolHoursCarry([badCarry])).toThrow(RangeError);
    }
  });

  it("sumSchoolHoursCarry forms an exact commutative monoid with additive cancellation", () => {
    expect(sumSchoolHoursCarry([])).toBe("0");

    fc.assert(
      fc.property(
        fc.array(validCarryStrArb, { minLength: 0, maxLength: 10 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 0,
          maxLength: 10,
        }),
        validCarryStrArb,
        (values, keys, single) => {
          const sum = sumSchoolHoursCarry(values);
          const permuted = permuteWithKeys(values, keys);
          expect(sumSchoolHoursCarry(permuted)).toBe(sum);

          const expected = values.reduce(
            (acc, value) => acc.plus(value),
            new ExactDecimal(0),
          );
          expect(new ExactDecimal(sum).eq(expected)).toBe(true);

          const negated = new ExactDecimal(single).neg().toString();
          expect(sumSchoolHoursCarry([single, negated])).toBe("0");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 4. Service-hours roster filtering, sorting, subtotals & view-state parsing
// ============================================================================
describe("Cluster 4: Service-hours roster filtering, sorting, subtotals & view-state parsing (f3098c425, 4e9ee5bc3)", () => {
  const rowArb: fc.Arbitrary<ServiceHoursRow> = fc
    .record({
      tutorId: safeIdArb(3, 12),
      englishName: fc.constantFrom(
        "Alice Chen",
        "Bob Lin",
        "Charlie Wu",
        "Alex Zhang",
        "Dana Park",
      ),
      active: fc.boolean(),
      sessions: fc.integer({ min: 0, max: 15 }),
      adjustmentCount: fc.integer({ min: 0, max: 8 }),
      earned: quarterHourArb,
      extras: quarterHourArb,
      punishments: quarterHourArb,
    })
    .map((r) => ({
      ...r,
      total: r.earned - r.punishments + r.extras,
    }));

  const uniqueRowsArb: fc.Arbitrary<ServiceHoursRow[]> = fc.uniqueArray(
    rowArb,
    {
      minLength: 0,
      maxLength: 16,
      selector: (r) => r.tutorId,
    },
  );

  const viewArb: fc.Arbitrary<ServiceHoursView> = fc.record({
    status: fc.constantFrom("active", "inactive", "all"),
    activity: fc.constantFrom("all", "records", "none"),
    search: fc.constantFrom("", "alice", "  BOB  ", "z", "nonexistent"),
    panel: fc.constantFrom("summary", "breakdown"),
    sortKey: fc.constantFrom(...HOURS_SORT_KEYS),
    sortDir: fc.constantFrom("asc", "desc", "none"),
  });

  it("hasServiceHoursRecords distinguishes zero-net evidence from inactivity", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 0, max: 10 }),
        (sessions, adjustmentCount) => {
          const zeroNetRow: ServiceHoursRow = {
            tutorId: "t1",
            englishName: "Zero Net",
            active: true,
            sessions,
            adjustmentCount,
            earned: 0,
            extras: 0,
            punishments: 0,
            total: 0,
          };
          expect(hasServiceHoursRecords(zeroNetRow)).toBe(
            sessions > 0 || adjustmentCount > 0,
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("selectServiceHoursRows does not mutate input, partitions status/activity completely, sorts numeric keys monotonically, and preserves duplicate names", () => {
    const numericSortKeys: readonly Exclude<HoursSortKey, "englishName">[] = [
      "sessions",
      "earned",
      "extras",
      "punishments",
      "total",
    ];

    fc.assert(
      fc.property(
        uniqueRowsArb,
        viewArb,
        fc.constantFrom(...numericSortKeys),
        fc.constantFrom<"asc" | "desc">("asc", "desc"),
        (rows, view, numericKey, sortDir) => {
          const snapshot = rows.map((r) => ({ ...r }));
          selectServiceHoursRows(rows, view, "en");
          expect(rows).toEqual(snapshot);

          const baseView: ServiceHoursView = {
            status: "all",
            activity: "all",
            search: "",
            panel: "summary",
            sortKey: "englishName",
            sortDir: "none",
          };

          const active = selectServiceHoursRows(
            rows,
            { ...baseView, status: "active" },
            "en",
          );
          const inactive = selectServiceHoursRows(
            rows,
            { ...baseView, status: "inactive" },
            "en",
          );
          expect(active.length + inactive.length).toBe(rows.length);
          const activeIds = new Set(active.map((r) => r.tutorId));
          expect(inactive.every((r) => !activeIds.has(r.tutorId))).toBe(true);

          const withRecords = selectServiceHoursRows(
            rows,
            { ...baseView, activity: "records" },
            "en",
          );
          const withoutRecords = selectServiceHoursRows(
            rows,
            { ...baseView, activity: "none" },
            "en",
          );
          expect(withRecords.length + withoutRecords.length).toBe(rows.length);
          const recordIds = new Set(withRecords.map((r) => r.tutorId));
          expect(withoutRecords.every((r) => !recordIds.has(r.tutorId))).toBe(
            true,
          );

          const sorted = selectServiceHoursRows(
            rows,
            { ...baseView, sortKey: numericKey, sortDir },
            "en",
          );
          expect(sorted.length).toBe(rows.length);
          for (let i = 0; i < sorted.length - 1; i++) {
            const left = sorted[i];
            const right = sorted[i + 1];
            if (left !== undefined && right !== undefined) {
              if (sortDir === "asc") {
                expect(left[numericKey]).toBeLessThanOrEqual(right[numericKey]);
              } else {
                expect(left[numericKey]).toBeGreaterThanOrEqual(
                  right[numericKey],
                );
              }
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(2, 10), { minLength: 2, maxLength: 8 }),
        fc.constantFrom(...HOURS_SORT_KEYS),
        fc.constantFrom<"asc" | "desc" | "none">("asc", "desc", "none"),
        (ids, sortKey, sortDir) => {
          const duplicates: ServiceHoursRow[] = ids.map((tutorId, idx) => ({
            tutorId,
            englishName: "Same Name",
            active: true,
            sessions: idx,
            adjustmentCount: 0,
            earned: idx * 0.5,
            extras: 0,
            punishments: 0,
            total: idx * 0.5,
          }));
          const selected = selectServiceHoursRows(
            duplicates,
            {
              status: "all",
              activity: "all",
              search: "same name",
              panel: "summary",
              sortKey,
              sortDir,
            },
            "en",
          );
          expect(selected.map((r) => r.tutorId).sort()).toEqual(
            [...ids].sort(),
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("serviceHoursSubtotal is additive across arbitrary partitions", () => {
    fc.assert(
      fc.property(
        uniqueRowsArb,
        fc.integer({ min: 0, max: 16 }),
        (rows, k) => {
          const split = Math.min(k, rows.length);
          const left = rows.slice(0, split);
          const right = rows.slice(split);

          const full = serviceHoursSubtotal(rows);
          const sumLeft = serviceHoursSubtotal(left);
          const sumRight = serviceHoursSubtotal(right);

          expect(full.earned).toBe(sumLeft.earned + sumRight.earned);
          expect(full.extras).toBe(sumLeft.extras + sumRight.extras);
          expect(full.punishments).toBe(
            sumLeft.punishments + sumRight.punishments,
          );
          expect(full.total).toBe(sumLeft.total + sumRight.total);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("serviceHoursViewParser round-trips valid views, strips unknown fields, and rejects invalid shapes", () => {
    fc.assert(
      fc.property(
        viewArb,
        safeIdArb(1, 12).filter(
          (k) =>
            ![
              "status",
              "activity",
              "search",
              "panel",
              "sortKey",
              "sortDir",
            ].includes(k),
        ),
        fc.string({ maxLength: 30 }),
        (view, extraKey, extraValue) => {
          expect(serviceHoursViewParser(view)).toEqual(view);

          const polluted: Record<string, unknown> = {
            ...view,
            [extraKey]: extraValue,
          };
          const parsed = serviceHoursViewParser(polluted);
          expect(parsed).toEqual(view);
          expect(parsed).toBeDefined();
          if (parsed !== undefined) {
            expect(Object.hasOwn(parsed, extraKey)).toBe(false);
          }

          expect(
            serviceHoursViewParser({ ...view, status: "invalid" }),
          ).toBeUndefined();
          expect(serviceHoursViewParser(null)).toBeUndefined();
          expect(serviceHoursViewParser([])).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 5. Interview completion review, evidence verification & provenance precedence
// ============================================================================
describe("Cluster 5: Interview completion review, evidence verification & provenance precedence (d4c7ba412 / #655, ae2a61065, 5c2337f31)", () => {
  const validEvidenceArb = fc
    .record({
      panelIds: fc.uniqueArray(safeIdArb(3, 10), { minLength: 2, maxLength: 6 }),
      durationMin: fc.integer({ min: 1, max: 480 }),
      completedAt: pastDateArb,
      updatedAt: boundedDateArb,
      schoolYear: schoolYearArb,
      quarter: quarterArb,
    })
    .chain((base) =>
      fc
        .subarray(base.panelIds, {
          minLength: 1,
          maxLength: base.panelIds.length,
        })
        .map((attendedTutorIds) => {
          const attendedSet = new Set(attendedTutorIds);
          const before: CompletionEvidence & { updatedAt: Date } = {
            interviewCompletedAt: base.completedAt,
            interviewDurationMin: base.durationMin,
            interviewSchoolYear: base.schoolYear,
            interviewQuarter: base.quarter,
            interviewers: base.panelIds.map((tutorId) => ({
              tutorId,
              attended: attendedSet.has(tutorId),
            })),
            updatedAt: base.updatedAt,
          };
          const credits = attendedTutorIds.map((tutorId) => ({
            tutorId,
            amount: base.durationMin / 60,
            month: monthKey(base.completedAt),
            schoolYear: base.schoolYear,
            quarter: base.quarter,
          }));
          const input = {
            durationMin: base.durationMin,
            completedAt: new Date(base.completedAt.getTime()),
            attendedTutorIds: [...attendedTutorIds],
          };
          return { before, credits, input, panelIds: base.panelIds };
        }),
    );

  it("sameInterviewCompletionEvidence is permutation-invariant and rejects mutating any single dimension", () => {
    fc.assert(
      fc.property(
        validEvidenceArb,
        fc.array(fc.integer({ min: -100, max: 100 }), {
          minLength: 6,
          maxLength: 6,
        }),
        ({ before, credits, input, panelIds }, keys) => {
          expect(
            sameInterviewCompletionEvidence(before, credits, input, panelIds),
          ).toBe(true);

          const permInput = {
            ...input,
            attendedTutorIds: permuteWithKeys(input.attendedTutorIds, keys),
          };
          const permCredits = permuteWithKeys(credits, keys);
          const permBefore = {
            ...before,
            interviewers: permuteWithKeys(before.interviewers, keys),
          };
          expect(
            sameInterviewCompletionEvidence(
              permBefore,
              permCredits,
              permInput,
              panelIds,
            ),
          ).toBe(true);

          expect(
            sameInterviewCompletionEvidence(
              before,
              credits,
              {
                ...input,
                durationMin:
                  input.durationMin === 480 ? 479 : input.durationMin + 1,
              },
              panelIds,
            ),
          ).toBe(false);

          expect(
            sameInterviewCompletionEvidence(
              before,
              credits,
              {
                ...input,
                completedAt: new Date(input.completedAt.getTime() + 1000),
              },
              panelIds,
            ),
          ).toBe(false);

          expect(
            sameInterviewCompletionEvidence(
              before,
              credits.slice(1),
              input,
              panelIds,
            ),
          ).toBe(false);

          const firstCredit = credits[0];
          if (firstCredit !== undefined) {
            expect(
              sameInterviewCompletionEvidence(
                before,
                [
                  { ...firstCredit, amount: firstCredit.amount + 0.5 },
                  ...credits.slice(1),
                ],
                input,
                panelIds,
              ),
            ).toBe(false);

            expect(
              sameInterviewCompletionEvidence(
                before,
                [{ ...firstCredit, month: "1999-01" }, ...credits.slice(1)],
                input,
                panelIds,
              ),
            ).toBe(false);

            expect(
              sameInterviewCompletionEvidence(
                before,
                [
                  { ...firstCredit, schoolYear: "00-01-bad" },
                  ...credits.slice(1),
                ],
                input,
                panelIds,
              ),
            ).toBe(false);

            const otherQuarter: Quarter =
              firstCredit.quarter === "Q1" ? "Q2" : "Q1";
            expect(
              sameInterviewCompletionEvidence(
                before,
                [
                  { ...firstCredit, quarter: otherQuarter },
                  ...credits.slice(1),
                ],
                input,
                panelIds,
              ),
            ).toBe(false);
          }

          const firstAttended = input.attendedTutorIds[0];
          if (firstAttended !== undefined) {
            expect(
              sameInterviewCompletionEvidence(
                before,
                credits,
                {
                  ...input,
                  attendedTutorIds: [...input.attendedTutorIds, firstAttended],
                },
                panelIds,
              ),
            ).toBe(false);

            expect(
              sameInterviewCompletionEvidence(
                before,
                credits,
                input,
                panelIds.filter((id) => id !== firstAttended),
              ),
            ).toBe(false);
          }

          expect(
            sameInterviewCompletionEvidence(
              before,
              [],
              { ...input, attendedTutorIds: [] },
              panelIds,
            ),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("reviewInterviewCompletion enforces EXACT_RECEIPT, CORRECTION version check, and FIRST_COMPLETION transitions", () => {
    fc.assert(
      fc.property(validEvidenceArb, ({ before, credits, input, panelIds }) => {
        const context = { credits, eligibleTutorIds: panelIds };
        const staleUpdatedAt = new Date(before.updatedAt.getTime() - 60_000);

        expect(reviewInterviewCompletion(before, context, input)).toBe(
          "EXACT_RECEIPT",
        );
        expect(
          reviewInterviewCompletion(before, context, {
            ...input,
            expectedUpdatedAt: before.updatedAt,
          }),
        ).toBe("EXACT_RECEIPT");
        expect(
          reviewInterviewCompletion(before, context, {
            ...input,
            expectedUpdatedAt: staleUpdatedAt,
          }),
        ).toBe("EXACT_RECEIPT");

        const changedInput = {
          ...input,
          durationMin: input.durationMin === 480 ? 479 : input.durationMin + 1,
        };
        expect(
          reviewInterviewCompletion(before, context, {
            ...changedInput,
            expectedUpdatedAt: before.updatedAt,
          }),
        ).toBe("CORRECTION");

        expectTrpcConflict(() =>
          reviewInterviewCompletion(before, context, changedInput),
        );
        expectTrpcConflict(() =>
          reviewInterviewCompletion(before, context, {
            ...changedInput,
            expectedUpdatedAt: staleUpdatedAt,
          }),
        );

        const uncompleted = {
          ...before,
          interviewCompletedAt: null,
          interviewDurationMin: null,
          interviewSchoolYear: null,
          interviewQuarter: null,
          interviewers: before.interviewers.map((p) => ({
            ...p,
            attended: false,
          })),
        };
        const emptyContext = { credits: [], eligibleTutorIds: panelIds };

        expect(
          reviewInterviewCompletion(uncompleted, emptyContext, input),
        ).toBe("FIRST_COMPLETION");
        expect(
          reviewInterviewCompletion(uncompleted, emptyContext, {
            ...input,
            expectedUpdatedAt: before.updatedAt,
          }),
        ).toBe("FIRST_COMPLETION");
        expectTrpcConflict(() =>
          reviewInterviewCompletion(uncompleted, emptyContext, {
            ...input,
            expectedUpdatedAt: staleUpdatedAt,
          }),
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sameRetainedInterviewServiceEvidence accepts repaired panels with departed historical attendees and rejects corrupted/future evidence", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(3, 10), { minLength: 2, maxLength: 6 }),
        fc.integer({ min: 1, max: 480 }),
        pastDateArb,
        schoolYearArb,
        quarterArb,
        (allIds, durationMin, completedAt, schoolYear, quarter) => {
          const split = Math.max(1, Math.floor(allIds.length / 2));
          const currentPanelIds = allIds.slice(0, split);
          const departedAttendeeIds = allIds.slice(split);

          const before: CompletionEvidence = {
            interviewCompletedAt: completedAt,
            interviewDurationMin: durationMin,
            interviewSchoolYear: schoolYear,
            interviewQuarter: quarter,
            interviewers: currentPanelIds.map((tutorId) => ({
              tutorId,
              attended: false,
            })),
          };
          const credits = departedAttendeeIds.map((tutorId) => ({
            tutorId,
            amount: durationMin / 60,
            month: monthKey(completedAt),
            schoolYear,
            quarter,
          }));
          const input = {
            durationMin,
            completedAt: new Date(completedAt.getTime()),
            attendedTutorIds: [] as string[],
          };

          expect(
            sameRetainedInterviewServiceEvidence(before, credits, input),
          ).toBe(true);
          expect(sameInterviewCompletionEvidence(before, credits, input)).toBe(
            false,
          );

          expect(sameRetainedInterviewServiceEvidence(before, [], input)).toBe(
            false,
          );

          const futureDate = new Date(Date.now() + 86_400_000);
          expect(
            sameRetainedInterviewServiceEvidence(
              { ...before, interviewCompletedAt: futureDate },
              credits.map((c) => ({ ...c, month: monthKey(futureDate) })),
              { ...input, completedAt: futureDate },
            ),
          ).toBe(false);

          const firstCredit = credits[0];
          if (firstCredit !== undefined) {
            expect(
              sameRetainedInterviewServiceEvidence(
                before,
                [...credits, { ...firstCredit }],
                input,
              ),
            ).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("clearInterviewHours enforces provenance-first precedence over row-shape collision without calling deleteMany (5c2337f31)", async () => {
    await fc.assert(
      fc.asyncProperty(
        safeIdArb(3, 12),
        safeIdArb(3, 12),
        fc.constantFrom("wrong-type", "wrong-reason", "wrong-owner"),
        async (applicationId, tutorId, collisionKind) => {
          const canonicalId = interviewHoursId(applicationId, tutorId);
          const collidingRow = {
            id: canonicalId,
            tutorId:
              collisionKind === "wrong-owner" ? `${tutorId}_other` : tutorId,
            type: collisionKind === "wrong-type" ? "PUNISHMENT" : "EXTRA",
            reason:
              collisionKind === "wrong-reason"
                ? "Unrelated manual reason"
                : INTERVIEW_HOURS_REASON,
          };

          const deleteMany = vi.fn(async () => ({ count: 0 }));
          const importedDb = {
            serviceHourAdjustment: {
              findMany: vi.fn(async () => [collidingRow]),
              deleteMany,
            },
            interviewAssignment: {
              findMany: vi.fn(async () => [{ applicationId, tutorId }]),
            },
            importedRecordProvenance: {
              findFirst: vi.fn(async () => ({
                entity: "ServiceHourAdjustment",
              })),
            },
          };

          let caught: unknown;
          try {
            await clearInterviewHours(
              importedDb as unknown as DomainDb,
              applicationId,
              [tutorId],
            );
          } catch (err) {
            caught = err;
          }

          expect(caught).toBeInstanceOf(TRPCError);
          if (caught instanceof TRPCError) {
            expect(caught.code).toBe("CONFLICT");
            expect(caught.message).toContain("imported historical evidence");
          }
          expect(deleteMany).not.toHaveBeenCalled();

          const nativeDeleteMany = vi.fn(async () => ({ count: 0 }));
          const nativeDb = {
            serviceHourAdjustment: {
              findMany: vi.fn(async () => [collidingRow]),
              deleteMany: nativeDeleteMany,
            },
            interviewAssignment: {
              findMany: vi.fn(async () => [{ applicationId, tutorId }]),
            },
            importedRecordProvenance: {
              findFirst: vi.fn(async () => null),
            },
          };

          let nativeCaught: unknown;
          try {
            await clearInterviewHours(
              nativeDb as unknown as DomainDb,
              applicationId,
              [tutorId],
            );
          } catch (err) {
            nativeCaught = err;
          }
          expect(nativeCaught).toBeInstanceOf(TRPCError);
          if (nativeCaught instanceof TRPCError) {
            expect(nativeCaught.code).toBe("CONFLICT");
            expect(nativeCaught.message).toContain(
              "belongs to another adjustment",
            );
          }
          expect(nativeDeleteMany).not.toHaveBeenCalled();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("inspectInterviewAdjustmentSources classifies non-interview IDs as INDEPENDENT, >=2 claims as CONFLICTING_INTERVIEW, and unproven canonical rows never as LIVE_INTERVIEW", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          safeIdArb(3, 14).filter((id) => !id.startsWith("interview_")),
          { minLength: 1, maxLength: 5 },
        ),
        safeIdArb(3, 10),
        safeIdArb(3, 10),
        safeIdArb(3, 10),
        async (nonInterviewIds, partA, partB, partC) => {
          const queryRawUnused = vi.fn();
          const nonInterviewDb = {
            $queryRaw: queryRawUnused,
            tutorApplication: { findMany: vi.fn(async () => []) },
          };
          const nonInterviewRows: AdjustmentSourceRow[] = nonInterviewIds.map(
            (id) => ({
              id,
              tutorId: partA,
              type: "EXTRA",
              reason: INTERVIEW_HOURS_REASON,
            }),
          );
          const independentMap = await inspectInterviewAdjustmentSources(
            nonInterviewDb as unknown as DomainDb,
            nonInterviewRows,
          );
          expect(queryRawUnused).not.toHaveBeenCalled();
          for (const id of nonInterviewIds) {
            expect(independentMap.get(id)).toEqual({
              kind: "INDEPENDENT",
              applicationId: null,
              applicationIds: [],
              canDelete: true,
              correctionApplicationId: null,
            });
          }

          const app1 = `${partA}_${partB}`;
          const owner1 = partC;
          const app2 = partA;
          const owner2 = `${partB}_${partC}`;
          const ambiguousId = interviewHoursId(app1, owner1);
          expect(ambiguousId).toBe(interviewHoursId(app2, owner2));

          const ambiguousRow: AdjustmentSourceRow = {
            id: ambiguousId,
            tutorId: owner1,
            type: "EXTRA",
            reason: INTERVIEW_HOURS_REASON,
          };
          const ambiguousDb = {
            $queryRaw: vi
              .fn()
              .mockResolvedValueOnce([
                {
                  adjustmentId: ambiguousId,
                  applicationId: app1,
                  recordedTutorId: owner1,
                  canonicalShape: true,
                },
                {
                  adjustmentId: ambiguousId,
                  applicationId: app2,
                  recordedTutorId: owner2,
                  canonicalShape: true,
                },
              ])
              .mockResolvedValueOnce([]),
            tutorApplication: {
              findMany: vi.fn(async () =>
                [app1, app2].map((id) => ({
                  id,
                  interviewCompletedAt: new Date("2025-09-01T00:00:00Z"),
                  invalidatedAt: null,
                  status: "INTERVIEW",
                })),
              ),
            },
          };
          const ambiguousRes = await inspectInterviewAdjustmentSources(
            ambiguousDb as unknown as DomainDb,
            [ambiguousRow],
          );
          const ambiguousInfo = ambiguousRes.get(ambiguousId);
          expect(ambiguousInfo?.kind).toBe("CONFLICTING_INTERVIEW");
          expect(ambiguousInfo?.canDelete).toBe(false);
          expect(ambiguousInfo?.applicationId).toBeNull();

          const unprovenId = interviewHoursId(partA, partC);
          const unprovenRow: AdjustmentSourceRow = {
            id: unprovenId,
            tutorId: partC,
            type: "EXTRA",
            reason: INTERVIEW_HOURS_REASON,
          };
          const unprovenDb = {
            $queryRaw: vi
              .fn()
              .mockResolvedValueOnce([])
              .mockResolvedValueOnce([]),
            tutorApplication: {
              findMany: vi.fn(async () => [
                {
                  id: partA,
                  interviewCompletedAt: new Date("2025-09-01T00:00:00Z"),
                  invalidatedAt: null,
                  status: "INTERVIEW",
                },
              ]),
            },
          };
          const unprovenRes = await inspectInterviewAdjustmentSources(
            unprovenDb as unknown as DomainDb,
            [unprovenRow],
          );
          const unprovenInfo = unprovenRes.get(unprovenId);
          expect(unprovenInfo?.kind).toBe("UNRESOLVED_INTERVIEW");
          expect(unprovenInfo?.kind).not.toBe("LIVE_INTERVIEW");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// 6. School-hours & monthly-hours calendar, DST & UTC month-closure
// ============================================================================
describe("Cluster 6: School-hours & monthly-hours calendar, DST & UTC month-closure (f20ba9dd9, 9ddb8cdfa)", () => {
  it("shiftMonth obeys group laws (identity, inverse, additivity, year rollover) and rejects invalid inputs", () => {
    fc.assert(
      fc.property(
        yearMonthArb,
        fc.integer({ min: -120, max: 120 }),
        fc.integer({ min: -120, max: 120 }),
        (month, d1, d2) => {
          expect(shiftSchoolMonth(month, 0)).toBe(month);
          expect(shiftSchoolMonth(shiftSchoolMonth(month, d1), -d1)).toBe(
            month,
          );
          expect(shiftSchoolMonth(shiftSchoolMonth(month, d1), d2)).toBe(
            shiftSchoolMonth(month, d1 + d2),
          );
          expect(shiftMonthlyMonth(month, d1)).toBe(
            shiftSchoolMonth(month, d1),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(fc.integer({ min: 2000, max: 2098 }), (year) => {
        expect(shiftSchoolMonth(`${year}-12`, 1)).toBe(`${year + 1}-01`);
        expect(shiftSchoolMonth(`${year + 1}-01`, -1)).toBe(`${year}-12`);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    for (const invalid of ["2025-00", "2025-13", "25-01", "not-a-month", ""]) {
      expect(() => shiftSchoolMonth(invalid, 1)).toThrow();
    }
    expect(() => shiftSchoolMonth("2025-06", 1.5)).toThrow();
    expect(() => shiftSchoolMonth("2025-06", NaN)).toThrow();
  });

  it("schoolHoursDueAt resolves to last calendar day at 12:00 across leap years/zones, is monotonic, and rejects cross-month or impossible overrides", () => {
    fc.assert(
      fc.property(yearMonthArb, ianaTimeZoneArb, (month, timeZone) => {
        const [yearStr, monthStr] = month.split("-");
        const year = Number(yearStr);
        const monthNum = Number(monthStr);
        const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
        const dueAt = schoolHoursDueAt(month, timeZone);

        expect(programDateTimeInput(dueAt, timeZone)).toBe(
          `${month}-${String(lastDay).padStart(2, "0")}T12:00`,
        );

        const nextDueAt = schoolHoursDueAt(shiftSchoolMonth(month, 1), timeZone);
        expect(dueAt.getTime()).toBeLessThan(nextDueAt.getTime());

        const otherMonth = shiftSchoolMonth(month, 1);
        expect(() =>
          schoolHoursDueAt(month, timeZone, {
            [month]: `${otherMonth}-15T12:00`,
          }),
        ).toThrow();
      }),
      { numRuns: PROP_RUNS.standard },
    );

    expect(
      programDateTimeInput(schoolHoursDueAt("2024-02", "UTC"), "UTC"),
    ).toBe("2024-02-29T12:00");
    expect(
      programDateTimeInput(schoolHoursDueAt("2025-02", "UTC"), "UTC"),
    ).toBe("2025-02-28T12:00");
    expect(() =>
      schoolHoursDueAt("2025-02", "UTC", { "2025-02": "2025-02-29T12:00" }),
    ).toThrow();
    expect(() =>
      schoolHoursDueAt("2025-04", "UTC", { "2025-04": "2025-04-31T12:00" }),
    ).toThrow();
  });

  it("nextSchoolHoursOccurrence always returns the earliest strictly future occurrence", () => {
    fc.assert(
      fc.property(boundedDateArb, ianaTimeZoneArb, (now, timeZone) => {
        const next = nextSchoolHoursOccurrence(now, { timeZone });
        expect(next.dueAt.getTime()).toBeGreaterThan(now.getTime());

        const prevMonth = shiftSchoolMonth(next.month, -1);
        const prevDueAt = schoolHoursDueAt(prevMonth, timeZone);
        expect(prevDueAt.getTime()).toBeLessThanOrEqual(now.getTime());
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("monthlyHoursDueAt never fires before UTC month-end even in positive-offset zones on day 1, and firstMonthlyHoursOccurrence is strictly future", () => {
    fc.assert(
      fc.property(
        yearMonthArb,
        fc.integer({ min: 1, max: 28 }),
        localTimeArb,
        ianaTimeZoneArb,
        (reportMonth, dayOfMonth, localTime, timeZone) => {
          const dueAt = monthlyHoursDueAt(
            reportMonth,
            dayOfMonth,
            localTime,
            timeZone,
          );
          const utcMonthEnd = Date.parse(
            `${shiftMonthlyMonth(reportMonth, 1)}-01T00:00:00Z`,
          );
          expect(dueAt.getTime()).toBeGreaterThanOrEqual(utcMonthEnd);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        yearMonthArb,
        fc.constantFrom("Asia/Shanghai", "Asia/Kolkata", "Pacific/Chatham"),
        (reportMonth, positiveZone) => {
          const dueAt = monthlyHoursDueAt(reportMonth, 1, "00:00", positiveZone);
          const utcMonthEnd = Date.parse(
            `${shiftMonthlyMonth(reportMonth, 1)}-01T00:00:00Z`,
          );
          expect(dueAt.getTime()).toBe(utcMonthEnd);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: 1, max: 28 }),
        localTimeArb,
        ianaTimeZoneArb,
        (now, dayOfMonth, localTime, timeZone) => {
          const first = firstMonthlyHoursOccurrence(now, {
            dayOfMonth,
            localTime,
            timeZone,
          });
          expect(first.dueAt.getTime()).toBeGreaterThan(now.getTime());

          const prev = monthlyHoursDueAt(
            shiftMonthlyMonth(first.month, -1),
            dayOfMonth,
            localTime,
            timeZone,
          );
          expect(prev.getTime()).toBeLessThanOrEqual(now.getTime());
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 7. School-hours names, visibility, prior editions, public projection, email privacy & preview non-interactivity
// ============================================================================
describe("Cluster 7: School-hours names, visibility, prior editions, public projection, email privacy & schemas (0d9a67adf, 9ddb8cdfa, 4f2373079, f20ba9dd9)", () => {
  const nullableNamePartArb = fc.oneof(
    fc.constant(null),
    fc.constant(undefined),
    fc.constant(""),
    fc.constant("   "),
    safeIdArb(1, 12),
  );

  it("schoolHoursExportName always produces a non-empty fallback, ignores unconfirmed structured parts, and appends alternativeNames", () => {
    fc.assert(
      fc.property(
        fc.record({
          firstName: nullableNamePartArb,
          lastName: nullableNamePartArb,
          preferredName: nullableNamePartArb,
          alternativeNames: nullableNamePartArb,
          legacyName: nullableNamePartArb,
          name: nullableNamePartArb,
          englishName: nullableNamePartArb,
          nameFieldsConfirmed: fc.option(fc.boolean(), { nil: undefined }),
        }),
        (person) => {
          const out = schoolHoursExportName(person);
          expect(out.trim().length).toBeGreaterThan(0);

          const alt = person.alternativeNames?.trim();
          if (alt !== undefined && alt.length > 0) {
            expect(out.endsWith(` (${alt})`)).toBe(true);
          }

          const unconfirmedA = schoolHoursExportName({
            ...person,
            firstName: "StructuredFirstA",
            lastName: "StructuredLastA",
            preferredName: "NickA",
            nameFieldsConfirmed: false,
          });
          const unconfirmedB = schoolHoursExportName({
            ...person,
            firstName: "StructuredFirstB",
            lastName: "StructuredLastB",
            preferredName: "NickB",
            nameFieldsConfirmed: false,
          });
          expect(unconfirmedA).toBe(unconfirmedB);
          expect(unconfirmedA).not.toContain("StructuredFirstA");
          expect(unconfirmedA).not.toContain("StructuredLastA");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    expect(
      schoolHoursExportName({
        firstName: "  ",
        lastName: null,
        legacyName: "",
        englishName: "   ",
        name: null,
      }),
    ).toBe("Unnamed participant");
  });

  it("invalidates a preview on any independent change to settings or opening head/versions", () => {
    const distinctHead = (
      head: string | null,
      mode: "toggleNull" | "distinctId",
    ) => {
      if (head === null) return "h1";
      return mode === "toggleNull" ? null : `${head}-next`;
    };
    const distinctVersion = (value: number, direction: -1 | 1) =>
      direction < 0 && value > 0 ? value - 1 : value + 1;
    fc.assert(
      fc.property(
        fc.option(safeIdArb(1, 8), { nil: null }),
        fc.constantFrom<"toggleNull" | "distinctId">("toggleNull", "distinctId"),
        fc.constantFrom<"toggleNull" | "distinctId">("toggleNull", "distinctId"),
        fc.nat(),
        fc.nat(),
        fc.constantFrom<-1 | 1>(-1, 1),
        fc.constantFrom<-1 | 1>(-1, 1),
        fc.constantFrom<-1 | 1>(-1, 1),
        fc.boolean(),
        fc.subarray([
          "settingsHead",
          "settingsVersion",
          "settingsBaseline",
          "openingHead",
          "openingBaseline",
        ]),
        (
          headReportId,
          settingsHeadMode,
          openingHeadMode,
          version,
          baselineVersion,
          settingsVersionDir,
          settingsBaselineDir,
          openingBaselineDir,
          hasOpening,
          changes,
        ) => {
          const settingsChanged =
            changes.includes("settingsHead") ||
            changes.includes("settingsVersion") ||
            changes.includes("settingsBaseline");
          const openingChanged =
            hasOpening &&
            (changes.includes("openingHead") ||
              changes.includes("openingBaseline"));
          expect(
            schoolHoursPreviewChanged(
              {
                expectedHeadId: headReportId,
                configVersion: version,
                baselineVersion,
              },
              {
                headReportId: changes.includes("settingsHead")
                  ? distinctHead(headReportId, settingsHeadMode)
                  : headReportId,
                config: {
                  version: changes.includes("settingsVersion")
                    ? distinctVersion(version, settingsVersionDir)
                    : version,
                  baselineVersion: changes.includes("settingsBaseline")
                    ? distinctVersion(baselineVersion, settingsBaselineDir)
                    : baselineVersion,
                },
              },
              hasOpening
                ? {
                    headReportId: changes.includes("openingHead")
                      ? distinctHead(headReportId, openingHeadMode)
                      : headReportId,
                    baselineVersion: changes.includes("openingBaseline")
                      ? distinctVersion(baselineVersion, openingBaselineDir)
                      : baselineVersion,
                  }
                : undefined,
            ),
          ).toBe(settingsChanged || openingChanged);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit pins for distinct non-null head IDs and both version directions.
    const preview = {
      expectedHeadId: "h1",
      configVersion: 2,
      baselineVersion: 2,
    };
    expect(
      schoolHoursPreviewChanged(
        preview,
        { headReportId: "h2", config: { version: 2, baselineVersion: 2 } },
        { headReportId: "h1", baselineVersion: 2 },
      ),
    ).toBe(true);
    expect(
      schoolHoursPreviewChanged(
        preview,
        { headReportId: "h1", config: { version: 2, baselineVersion: 2 } },
        { headReportId: "h2", baselineVersion: 2 },
      ),
    ).toBe(true);
    expect(
      schoolHoursPreviewChanged(
        preview,
        { headReportId: "h1", config: { version: 2, baselineVersion: 2 } },
        { headReportId: "h1", baselineVersion: 3 },
      ),
    ).toBe(true);
    expect(
      schoolHoursPreviewChanged(
        preview,
        { headReportId: "h1", config: { version: 2, baselineVersion: 2 } },
        { headReportId: "h1", baselineVersion: 1 },
      ),
    ).toBe(true);
    expect(
      schoolHoursPreviewChanged(
        preview,
        { headReportId: "h1", config: { version: 2, baselineVersion: 2 } },
        { headReportId: "h1", baselineVersion: 2 },
      ),
    ).toBe(false);
  });

  it("schoolHoursVisibleRows hides unchanged rows on rev 1, keeps all on rev > 1, and never mutates input", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.array(
          fc.record({ id: safeIdArb(1, 8), unchanged: fc.boolean() }),
          { minLength: 0, maxLength: 15 },
        ),
        (revision, rows) => {
          const snapshot = rows.map((r) => ({ ...r }));
          const visible = schoolHoursVisibleRows({ revision, rows });

          expect(rows).toEqual(snapshot);
          expect(visible).not.toBe(rows);
          if (revision === 1) {
            expect(visible).toEqual(rows.filter((r) => !r.unchanged));
          } else {
            expect(visible).toEqual(rows);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("schoolHoursPriorEditions returns [] for rev < 2, sorts ascending without mutating input, and falls back to legacy predecessor", () => {
    const editionArb: fc.Arbitrary<SchoolHoursPriorEdition> = fc.record({
      revision: fc.integer({ min: 1, max: 20 }),
      monthAmount: quarterHourArb,
      correctionToCurrent: fc
        .integer({ min: -20, max: 20 })
        .map((q) => q / 4),
    });

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.array(editionArb, { minLength: 0, maxLength: 6 }),
        fc.option(quarterHourArb, { nil: null }),
        quarterHourArb,
        (revision, priorEditions, previousEditionAmount, hoursToAdd) => {
          const snapshot = priorEditions.map((e) => ({ ...e }));
          const out = schoolHoursPriorEditions(
            { priorEditions, previousEditionAmount, hoursToAdd },
            revision,
          );

          expect(priorEditions).toEqual(snapshot);

          if (revision < 2) {
            expect(out).toEqual([]);
          } else if (priorEditions.length > 0) {
            expect(out.length).toBe(priorEditions.length);
            for (let i = 0; i < out.length - 1; i++) {
              const left = out[i];
              const right = out[i + 1];
              if (left !== undefined && right !== undefined) {
                expect(left.revision).toBeLessThanOrEqual(right.revision);
              }
            }
          } else if (previousEditionAmount === null) {
            expect(out).toEqual([]);
          } else {
            expect(out).toEqual([
              {
                revision: revision - 1,
                monthAmount: previousEditionAmount,
                correctionToCurrent: hoursToAdd,
              },
            ]);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("parseSchoolHoursReportLocale strictly accepts only 'en' or 'zh'", () => {
    expect(parseSchoolHoursReportLocale("en")).toBe("en");
    expect(parseSchoolHoursReportLocale("zh")).toBe("zh");
    expect(parseSchoolHoursReportLocale(null)).toBeUndefined();
    expect(parseSchoolHoursReportLocale(undefined)).toBeUndefined();

    fc.assert(
      fc.property(
        fc.string({ maxLength: 24 }).filter((s) => s !== "en" && s !== "zh"),
        (other) => {
          expect(parseSchoolHoursReportLocale(other)).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("publicSchoolHoursReport enforces the privacy allowlist and strips internal snapshot fields", () => {
    fc.assert(
      fc.property(
        yearMonthArb,
        fc.integer({ min: 1, max: 5 }),
        ianaTimeZoneArb,
        fc.array(
          fc.record({
            beneficiaryId: safeIdArb(6, 14).map((id) => `SECRET_BEN_${id}`),
            exportName: safeIdArb(2, 10),
            schoolAccountKey: safeIdArb(2, 10),
            hoursToAdd: quarterHourArb,
            unchanged: fc.boolean(),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        (month, revision, timeZone, rowSpecs) => {
          const predecessorId = "SECRET_PREDECESSOR_ID";
          const supersedesId = "SECRET_SUPERSEDES_ID";
          const snapshot = {
            schemaVersion: 1 as const,
            postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE" as const,
            month,
            revision,
            generatedAt: "2025-10-31T04:00:00.000Z",
            timeZone,
            predecessorId,
            supersedesId,
            includeStatistics: true,
            rows: rowSpecs.map((spec) => ({
              beneficiaryId: spec.beneficiaryId,
              exportName: spec.exportName,
              schoolAccountKey: spec.schoolAccountKey,
              nameParts: {
                firstName: "First",
                lastName: "Last",
                preferredName: null,
                alternativeNames: null,
                legacyName: null,
                confirmed: true,
              },
              current: { earned: 2, extras: 0, deductions: 0, crew: 0 },
              previous: { earned: 1, extras: 0, deductions: 0, crew: 0 },
              change: { earned: 1, extras: 0, deductions: 0, crew: 0 },
              tutoringChange: 1,
              crewChange: 0,
              hoursToAdd: spec.hoursToAdd,
              carryInHours: "0",
              carryOutHours: "0",
              monthAmount: spec.hoursToAdd,
              previousEditionAmount: null,
              previousMonthAmount: null,
              monthComparison: null,
              unchanged: spec.unchanged,
              priorEditions: [],
            })),
            totals: {
              people: rowSpecs.length,
              tutoringChange: rowSpecs.length,
              crewChange: 0,
              hoursToAdd: rowSpecs.reduce((s, r) => s + r.hoursToAdd, 0),
              monthAmount: rowSpecs.reduce((s, r) => s + r.hoursToAdd, 0),
            },
          };

          const pub = publicSchoolHoursReport(snapshot);
          const pubRecord = pub as unknown as Record<string, unknown>;
          expect("predecessorId" in pubRecord).toBe(false);
          expect("supersedesId" in pubRecord).toBe(false);
          expect("schemaVersion" in pubRecord).toBe(false);

          const serialized = JSON.stringify(pub);
          expect(serialized).not.toContain(predecessorId);
          expect(serialized).not.toContain(supersedesId);

          const expectedVisible =
            revision === 1
              ? rowSpecs.filter((r) => !r.unchanged).length
              : rowSpecs.length;
          expect(pub.rows.length).toBe(expectedVisible);
          expect(pub.totals.people).toBe(expectedVisible);

          for (const row of pub.rows) {
            const rowRecord = row as unknown as Record<string, unknown>;
            for (const forbidden of [
              "beneficiaryId",
              "nameParts",
              "current",
              "previous",
              "change",
            ]) {
              expect(forbidden in rowRecord).toBe(false);
            }
          }
          for (const spec of rowSpecs) {
            expect(serialized).not.toContain(spec.beneficiaryId);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("schoolHoursEmailCopy is completely invariant to rows/totals, formats ZH revision with NBSP, and keeps previews link-free (0d9a67adf)", () => {
    fc.assert(
      fc.property(
        yearMonthArb,
        fc.integer({ min: 1, max: 12 }),
        ianaTimeZoneArb,
        fc.constantFrom<"en" | "zh">("en", "zh"),
        fc.boolean(),
        safeIdArb(6, 14),
        quarterHourArb,
        (month, revision, timeZone, locale, reminder, secretName, amount) => {
          const reportUrl = `https://example.test/reports/school/${secretName}`;
          const emptyReport: SchoolHoursPublicReport = {
            month,
            revision,
            generatedAt: "2025-10-31T04:00:00.000Z",
            timeZone,
            includeStatistics: true,
            postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
            rows: [],
            totals: {
              people: 0,
              tutoringChange: 0,
              crewChange: 0,
              hoursToAdd: 0,
              monthAmount: 0,
            },
          };
          const populatedRow: SchoolHoursPublicRow = {
            exportName: `LEAK_NAME_${secretName}`,
            schoolAccountKey: `LEAK_ACCT_${secretName}`,
            tutoringChange: amount,
            crewChange: 0.5,
            hoursToAdd: amount,
            monthAmount: amount,
            previousEditionAmount: null,
            previousMonthAmount: null,
            monthComparison: null,
            unchanged: false,
            carryInHours: "0.02",
            carryOutHours: "0.03",
          };
          const populatedReport: SchoolHoursPublicReport = {
            ...emptyReport,
            rows: [populatedRow],
            totals: {
              people: 1,
              tutoringChange: amount,
              crewChange: 0.5,
              hoursToAdd: amount,
              monthAmount: amount,
            },
          };

          const copyA = schoolHoursEmailCopy({
            locale,
            report: emptyReport,
            reportUrl,
            reminder,
          });
          const copyB = schoolHoursEmailCopy({
            locale,
            report: populatedReport,
            reportUrl,
            reminder,
          });

          expect(copyB).toEqual(copyA);
          expect(copyB.text).not.toContain(`LEAK_NAME_${secretName}`);
          expect(copyB.html).not.toContain(`LEAK_NAME_${secretName}`);
          expect(copyB.text).not.toContain(`LEAK_ACCT_${secretName}`);
          expect(copyB.html).not.toContain(`LEAK_ACCT_${secretName}`);

          if (locale === "zh") {
            expect(copyA.text).toContain(`第\u00a0${revision}\u00a0版`);
            if (revision > 1) {
              expect(copyA.subject).toContain(`第\u00a0${revision}\u00a0版`);
            } else {
              expect(copyA.subject).not.toContain(`第\u00a0${revision}\u00a0版`);
            }
          }

          const previewCopy = schoolHoursEmailCopy({
            locale,
            report: populatedReport,
            reportUrl,
            reminder,
            preview: true,
          });
          expect(/<a\b/i.test(previewCopy.html)).toBe(false);
          expect(/href=/i.test(previewCopy.html)).toBe(false);
          expect(previewCopy.text).not.toContain(reportUrl);
          expect(previewCopy.html).not.toContain(reportUrl);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("monthlyHoursEmailCopy keeps previews non-interactive, HTML-escapes XSS names, and never leaks reason", () => {
    const xssPayloadArb = fc.constantFrom(
      '<script>alert("xss")</script>',
      "<img src=x onerror=alert(1)>",
      '" onmouseover="steal()',
      "O'Brien & <Admin>",
    );

    fc.assert(
      fc.property(
        yearMonthArb,
        fc.integer({ min: 1, max: 6 }),
        ianaTimeZoneArb,
        xssPayloadArb,
        safeIdArb(6, 14),
        (month, revision, timeZone, xssName, secretToken) => {
          const privateReason = `PRIVATE_REASON_${secretToken}`;
          const reportUrl = `https://example.test/monthly/${secretToken}`;
          const unsubscribeUrl = `https://example.test/unsub/${secretToken}`;
          const snapshot: MonthlyHoursSnapshot = {
            schemaVersion: 1,
            month,
            rows: [
              {
                tutorId: "t1",
                englishName: xssName,
                active: true,
                sessions: 2,
                adjustmentCount: 1,
                earned: 2.5,
                extras: 0.5,
                punishments: 0.25,
                total: 2.75,
              },
            ],
            totals: {
              tutors: 1,
              sessions: 2,
              earned: 2.5,
              extras: 0.5,
              punishments: 0.25,
              total: 2.75,
            },
          };

          const live = monthlyHoursEmailCopy({
            snapshot,
            revision,
            generatedAt: new Date("2025-11-03T01:00:00Z"),
            timeZone,
            reason: privateReason,
            reportUrl,
            unsubscribeUrl,
          });
          expect(live.subject).not.toContain(privateReason);
          expect(live.text).not.toContain(privateReason);
          expect(live.html).not.toContain(privateReason);
          expect(live.html).not.toContain("<script");
          expect(live.html).not.toContain("<img");
          expect(live.html).not.toContain('onmouseover="steal()');

          const preview = monthlyHoursEmailCopy({
            snapshot,
            revision,
            generatedAt: new Date("2025-11-03T01:00:00Z"),
            timeZone,
            reason: privateReason,
            reportUrl,
            unsubscribeUrl,
            preview: true,
          });
          expect(/<a\b/i.test(preview.html)).toBe(false);
          expect(/href=/i.test(preview.html)).toBe(false);
          expect(preview.text).not.toContain(reportUrl);
          expect(preview.html).not.toContain(reportUrl);
          expect(preview.text).not.toContain(unsubscribeUrl);
          expect(preview.html).not.toContain(unsubscribeUrl);
          expect(preview.html).not.toContain(privateReason);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("monthlyHoursDeliveryCounts partitions every delivery into 7 buckets and splits PENDING by attempts === 0 vs > 0", () => {
    const statusArb = fc.constantFrom(
      "PENDING",
      "SENDING",
      "SENT",
      "FAILED",
      "BLOCKED",
      "SKIPPED",
      "CANCELLED",
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            status: statusArb,
            attempts: fc.integer({ min: 0, max: 5 }),
          }),
          { minLength: 0, maxLength: 30 },
        ),
        (deliveries) => {
          const counts = monthlyHoursDeliveryCounts(deliveries);
          const sum =
            counts.queued +
            counts.retrying +
            counts.sending +
            counts.sent +
            counts.failed +
            counts.skipped +
            counts.blocked;

          expect(sum).toBe(deliveries.length);
          expect(counts.queued).toBe(
            deliveries.filter((d) => d.status === "PENDING" && d.attempts === 0)
              .length,
          );
          expect(counts.retrying).toBe(
            deliveries.filter((d) => d.status === "PENDING" && d.attempts > 0)
              .length,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("schoolHoursSettingsInput and schoolHoursSnapshotSchema enforce cross-field recipient/date and non-negative posting constraints", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(emailArb, { minLength: 1, maxLength: 4 }),
        emailArb,
        yearMonthArb,
        ianaTimeZoneArb,
        (emails, extraEmail, month, timeZone) => {
          const firstEmail = emails[0];
          if (firstEmail === undefined) return;

          const valid = schoolHoursSettingsInput.safeParse({
            enabled: true,
            recipientEmails: emails.map((e) => e.toUpperCase()),
            recipientLabels: { [firstEmail.toUpperCase()]: "Office" },
            timeZone,
            includeStatistics: true,
            dateOverrides: { [month]: `${month}-15T12:00` },
            expectedVersion: 0,
          });
          expect(valid.success).toBe(true);
          if (valid.success) {
            expect(valid.data.recipientEmails).toEqual(emails);
          }

          const duplicate = schoolHoursSettingsInput.safeParse({
            enabled: true,
            recipientEmails: [firstEmail, firstEmail.toUpperCase()],
            timeZone,
            includeStatistics: false,
            dateOverrides: {},
            expectedVersion: 0,
          });
          expect(duplicate.success).toBe(false);

          if (!emails.includes(extraEmail)) {
            const orphanLabel = schoolHoursSettingsInput.safeParse({
              enabled: true,
              recipientEmails: emails,
              recipientLabels: { [extraEmail]: "Orphan" },
              timeZone,
              includeStatistics: false,
              dateOverrides: {},
              expectedVersion: 0,
            });
            expect(orphanLabel.success).toBe(false);
          }

          const crossMonth = schoolHoursSettingsInput.safeParse({
            enabled: true,
            recipientEmails: emails,
            timeZone,
            includeStatistics: false,
            dateOverrides: {
              [month]: `${shiftSchoolMonth(month, 1)}-10T12:00`,
            },
            expectedVersion: 0,
          });
          expect(crossMonth.success).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        yearMonthArb,
        fc.double({
          min: -50,
          max: -0.01,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        (month, negativeHours) => {
          const baseRow = {
            beneficiaryId: "b1",
            exportName: "Student",
            schoolAccountKey: "acct-1",
            nameParts: {
              firstName: "Student",
              lastName: "One",
              preferredName: null,
              alternativeNames: null,
              legacyName: null,
              confirmed: true,
            },
            current: { earned: 1, extras: 0, deductions: 0, crew: 0 },
            previous: { earned: 1, extras: 0, deductions: 0, crew: 0 },
            change: { earned: 0, extras: 0, deductions: 0, crew: 0 },
            tutoringChange: negativeHours,
            crewChange: 0,
            hoursToAdd: negativeHours,
            carryInHours: "0",
            carryOutHours: "0",
            monthAmount: 0,
            previousEditionAmount: null,
            previousMonthAmount: null,
            monthComparison: null,
            unchanged: false,
            priorEditions: [],
          };
          const baseSnapshot = {
            schemaVersion: 1,
            month,
            revision: 1,
            generatedAt: "2025-10-31T04:00:00.000Z",
            timeZone: "UTC",
            predecessorId: null,
            supersedesId: null,
            includeStatistics: false,
            rows: [baseRow],
            totals: {
              people: 1,
              tutoringChange: negativeHours,
              crewChange: 0,
              hoursToAdd: negativeHours,
              monthAmount: 0,
            },
          };

          expect(
            schoolHoursSnapshotSchema.safeParse({
              ...baseSnapshot,
              postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
            }).success,
          ).toBe(false);

          const { carryInHours, ...rowWithoutCarry } = baseRow;
          expect(carryInHours).toBe("0");
          expect(
            schoolHoursSnapshotSchema.safeParse({
              ...baseSnapshot,
              postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
              rows: [{ ...rowWithoutCarry, hoursToAdd: 0 }],
            }).success,
          ).toBe(false);

          expect(
            schoolHoursSnapshotSchema.safeParse({
              ...baseSnapshot,
              postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
              rows: [{ ...baseRow, hoursToAdd: 0 }],
            }).success,
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// 8. School-hours capability tokens & recipient link fencing
// ============================================================================
describe("Cluster 8: School-hours capability tokens & recipient link fencing (f20ba9dd9)", () => {
  const linkVersionArb = fc.integer({ min: 1, max: 999_999_999 });

  it("v1 and v2 capability tokens round-trip deterministically, reject tampering/non-canonical base64url/oversized inputs, enforce domain separation, and hide email/reportId", () => {
    vi.stubEnv("AUTH_SECRET", "property-test-signing-secret");

    fc.assert(
      fc.property(
        safeIdArb(6, 20).filter((s) => !s.includes("REP_")),
        safeIdArb(6, 20),
        emailArb,
        linkVersionArb,
        fc.integer({ min: 0, max: 42 }),
        (deliverySuffix, reportSuffix, recipient, linkVersion, flipPos) => {
          const deliveryId = `DEL_${deliverySuffix}`;
          const reportId = `REP_${reportSuffix}`;

          const v1 = issueSchoolHoursToken(reportId, linkVersion);
          expect(issueSchoolHoursToken(reportId, linkVersion)).toBe(v1);
          expect(parseSchoolHoursToken(v1)).toEqual({ reportId, linkVersion });
          const v1Hash = schoolHoursTokenHash(v1);
          expect(schoolHoursTokenMatches(v1, v1Hash)).toBe(true);

          const v1Parts = v1.split(".");
          const v1Sig = v1Parts[3];
          expect(v1Sig).toBeDefined();
          if (v1Sig !== undefined) {
            const origChar = v1Sig[flipPos] ?? "A";
            const flippedChar = origChar === "A" ? "B" : "A";
            const tamperedV1 = [
              v1Parts[0],
              v1Parts[1],
              v1Parts[2],
              `${v1Sig.slice(0, flipPos)}${flippedChar}${v1Sig.slice(flipPos + 1)}`,
            ].join(".");
            expect(schoolHoursTokenMatches(tamperedV1, v1Hash)).toBe(false);

            const lastIdx = BASE64URL_ALPHABET.indexOf(v1Sig.at(-1) ?? "A");
            const nonCanonicalChar = BASE64URL_ALPHABET[lastIdx ^ 1] ?? "B";
            const nonCanonicalV1 = `${v1.slice(0, -1)}${nonCanonicalChar}`;
            expect(parseSchoolHoursToken(nonCanonicalV1)).toBeNull();
          }

          expect(parseSchoolHoursToken(`${v1}${"a".repeat(321)}`)).toBeNull();

          const row = {
            id: deliveryId,
            schoolHoursReportId: reportId,
            recipient,
          };
          const v2 = issueSchoolHoursRecipientToken(row, linkVersion);
          expect(issueSchoolHoursRecipientToken(row, linkVersion)).toBe(v2);
          expect(parseSchoolHoursRecipientToken(v2)).toEqual({
            deliveryId,
            linkVersion,
          });
          expect(schoolHoursRecipientTokenMatches(v2, row, linkVersion)).toBe(
            true,
          );

          expect(v2).not.toContain(recipient);
          expect(v2).not.toContain(reportId);

          expect(
            schoolHoursRecipientTokenMatches(
              v2,
              { ...row, id: `${deliveryId}x` },
              linkVersion,
            ),
          ).toBe(false);
          expect(
            schoolHoursRecipientTokenMatches(
              v2,
              { ...row, schoolHoursReportId: `${reportId}x` },
              linkVersion,
            ),
          ).toBe(false);
          expect(
            schoolHoursRecipientTokenMatches(
              v2,
              { ...row, recipient: `other_${recipient}` },
              linkVersion,
            ),
          ).toBe(false);
          expect(
            schoolHoursRecipientTokenMatches(
              v2,
              row,
              linkVersion === 999_999_999 ? 1 : linkVersion + 1,
            ),
          ).toBe(false);

          const v2Parts = v2.split(".");
          const v2Sig = v2Parts[3];
          expect(v2Sig).toBeDefined();
          if (v2Sig !== undefined) {
            const origChar = v2Sig[flipPos] ?? "A";
            const flippedChar = origChar === "A" ? "B" : "A";
            const tamperedV2 = [
              v2Parts[0],
              v2Parts[1],
              v2Parts[2],
              `${v2Sig.slice(0, flipPos)}${flippedChar}${v2Sig.slice(flipPos + 1)}`,
            ].join(".");
            expect(
              schoolHoursRecipientTokenMatches(tamperedV2, row, linkVersion),
            ).toBe(false);

            const lastIdx = BASE64URL_ALPHABET.indexOf(v2Sig.at(-1) ?? "A");
            const nonCanonicalChar = BASE64URL_ALPHABET[lastIdx ^ 1] ?? "B";
            const nonCanonicalV2 = `${v2.slice(0, -1)}${nonCanonicalChar}`;
            expect(parseSchoolHoursRecipientToken(nonCanonicalV2)).toBeNull();
            expect(
              schoolHoursRecipientTokenMatches(
                nonCanonicalV2,
                row,
                linkVersion,
              ),
            ).toBe(false);
          }

          expect(
            parseSchoolHoursRecipientToken(`${v2}${"b".repeat(321)}`),
          ).toBeNull();

          expect(parseSchoolHoursRecipientToken(v1)).toBeNull();
          expect(parseSchoolHoursToken(v2)).toBeNull();
          const v1ForDelivery = issueSchoolHoursToken(deliveryId, linkVersion);
          expect(
            schoolHoursRecipientTokenMatches(
              v1ForDelivery.replace(/^v1\./, "v2."),
              row,
              linkVersion,
            ),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("capability tokens enforce AUTH_SECRET rotation, missing-secret fail-closed, and invalid identity/version rejection", () => {
    const row = {
      id: "synthetic-school-delivery",
      schoolHoursReportId: "synthetic-school-report",
      recipient: "school-office@example.test",
    };

    // 1. AUTH_SECRET rotation: v1 hash stays valid against stored digest while reissued token differs;
    // v2 recipient signatures immediately fail closed until reissued under the new secret.
    vi.stubEnv("AUTH_SECRET", "synthetic-secret-before-rotation");
    const v1Before = issueSchoolHoursToken(row.schoolHoursReportId, 1);
    const v1Hash = schoolHoursTokenHash(v1Before);
    const v2Before = issueSchoolHoursRecipientToken(row, 3);

    vi.stubEnv("AUTH_SECRET", "synthetic-secret-after-rotation");
    expect(schoolHoursTokenMatches(v1Before, v1Hash)).toBe(true);
    expect(
      schoolHoursTokenMatches(
        issueSchoolHoursToken(row.schoolHoursReportId, 1),
        v1Hash,
      ),
    ).toBe(false);
    expect(schoolHoursRecipientTokenMatches(v2Before, row, 3)).toBe(false);
    expect(issueSchoolHoursRecipientToken(row, 3)).not.toBe(v2Before);

    // 2. Missing/blank AUTH_SECRET fails closed for both v1 and v2 tokens.
    for (const missing of [undefined, "", "   "]) {
      vi.stubEnv("AUTH_SECRET", missing);
      expect(() =>
        issueSchoolHoursToken(row.schoolHoursReportId, 1),
      ).toThrow("Configure AUTH_SECRET");
      expect(() => issueSchoolHoursRecipientToken(row, 3)).toThrow(
        "Configure AUTH_SECRET",
      );
      expect(schoolHoursRecipientTokenMatches(v2Before, row, 3)).toBe(false);
    }

    // 3. Invalid IDs, versions, and stored recipient identities are rejected fail-closed.
    vi.stubEnv("AUTH_SECRET", "synthetic-secret-for-validation");
    for (const badId of ["", "../report", "bad.id", "id\n", "a".repeat(129)]) {
      expect(() => issueSchoolHoursToken(badId, 1)).toThrow(
        "Invalid report link identity",
      );
      expect(() =>
        issueSchoolHoursRecipientToken({ ...row, id: badId }, 1),
      ).toThrow("Invalid school report recipient link identity");
      expect(
        schoolHoursRecipientTokenMatches(v2Before, { ...row, id: badId }, 3),
      ).toBe(false);
      expect(() =>
        issueSchoolHoursRecipientToken(
          { ...row, schoolHoursReportId: badId },
          1,
        ),
      ).toThrow("Invalid school report recipient link identity");
      expect(
        schoolHoursRecipientTokenMatches(
          v2Before,
          { ...row, schoolHoursReportId: badId },
          3,
        ),
      ).toBe(false);
    }
    for (const badVersion of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1_000_000_000,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() =>
        issueSchoolHoursToken(row.schoolHoursReportId, badVersion),
      ).toThrow("Invalid report link identity");
      expect(() => issueSchoolHoursRecipientToken(row, badVersion)).toThrow(
        "Invalid school report recipient link identity",
      );
    }
    for (const badRecipient of [
      "",
      "a".repeat(255),
      " school-office@example.test",
      "school-office@example.test\nextra",
    ]) {
      expect(() =>
        issueSchoolHoursRecipientToken({ ...row, recipient: badRecipient }, 3),
      ).toThrow("Invalid school report recipient link identity");
      expect(
        schoolHoursRecipientTokenMatches(
          v2Before,
          { ...row, recipient: badRecipient },
          3,
        ),
      ).toBe(false);
    }
  });

  it("schoolHoursReminderTime enforces strict future wall-clock match and rejects past or DST-gap/fold times", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2022, max: 2032 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 28 }),
        fc.integer({ min: 6, max: 22 }),
        fc.integer({ min: 0, max: 59 }),
        fc.integer({ min: 1, max: 60 * 24 * 30 }),
        ianaTimeZoneArb,
        (year, month, day, hour, minute, minutesBefore, timeZone) => {
          const localTime = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
          const farPastNow = new Date("2020-01-01T00:00:00.000Z");
          const resolved = schoolHoursReminderTime(
            localTime,
            timeZone,
            farPastNow,
          );
          expect(programDateTimeInput(resolved, timeZone)).toBe(localTime);
          expect(resolved.getTime()).toBeGreaterThan(farPastNow.getTime());

          const strictFutureNow = new Date(
            resolved.getTime() - minutesBefore * 60_000,
          );
          const resolvedAgain = schoolHoursReminderTime(
            localTime,
            timeZone,
            strictFutureNow,
          );
          expect(resolvedAgain.getTime()).toBe(resolved.getTime());

          for (const notFuture of [
            resolved,
            new Date(resolved.getTime() + 60_000),
          ]) {
            let caught: unknown;
            try {
              schoolHoursReminderTime(localTime, timeZone, notFuture);
            } catch (err) {
              caught = err;
            }
            expect(caught).toBeInstanceOf(SchoolHoursRecipientFault);
            if (caught instanceof SchoolHoursRecipientFault) {
              expect(caught.code).toBe("invalidTime");
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    for (const [localTime, tz] of [
      ["2026-03-08T02:30", "America/New_York"],
      ["2026-11-01T01:30", "America/New_York"],
      ["2026-03-29T01:30", "Europe/London"],
      ["2026-10-25T01:30", "Europe/London"],
    ] as const) {
      let caught: unknown;
      try {
        schoolHoursReminderTime(
          localTime,
          tz,
          new Date("2020-01-01T00:00:00.000Z"),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SchoolHoursRecipientFault);
      if (caught instanceof SchoolHoursRecipientFault) {
        expect(caught.code).toBe("invalidTime");
      }
    }
  });
});

// ============================================================================
// 9. Meeting absence allowance & archive isolation, service-hours summary & crew headcount
// ============================================================================
describe("Cluster 9: Meeting absence allowance & archive isolation (83370bf85), service-hours summary & crew headcount", () => {
  it("reconcileMeetingHours enforces per-semester 3-absence allowance, isolates excused/present/imported rows, and rejects archive ID collisions before any write", async () => {
    const meetingRowArb = fc.record({
      suffix: safeIdArb(2, 8),
      status: fc.constantFrom<"PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT">(
        "PRESENT",
        "EXCUSED_ABSENT",
        "UNEXCUSED_ABSENT",
      ),
      schoolYear: fc.constantFrom("25-26", "26-27"),
      quarter: quarterArb,
      hasTerm: fc.boolean(),
      provenance: fc.constantFrom<
        "NATIVE" | "IMPORTED_ATTENDANCE" | "IMPORTED_MEETING"
      >("NATIVE", "IMPORTED_ATTENDANCE", "IMPORTED_MEETING"),
      date: boundedDateArb,
    });

    await fc.assert(
      fc.asyncProperty(
        safeIdArb(3, 10),
        fc.uniqueArray(meetingRowArb, {
          minLength: 0,
          maxLength: 18,
          selector: (r) => r.suffix,
        }),
        async (tutorId, specs) => {
          const rows = specs.map((spec) => ({
            id: `att_${spec.suffix}`,
            meetingId: `mtg_${spec.suffix}`,
            status: spec.status,
            meeting: {
              date: spec.date,
              term: spec.hasTerm
                ? { schoolYear: spec.schoolYear, quarter: spec.quarter }
                : null,
            },
          }));
          const origins: { entity: string; recordId: string }[] = [];
          for (const spec of specs) {
            if (spec.provenance === "IMPORTED_ATTENDANCE") {
              origins.push({
                entity: "MeetingAttendance",
                recordId: `att_${spec.suffix}`,
              });
            } else if (spec.provenance === "IMPORTED_MEETING") {
              origins.push({
                entity: "TutorMeeting",
                recordId: `mtg_${spec.suffix}`,
              });
            }
          }

          const created: {
            data: {
              id: string;
              tutorId: string;
              month: string;
              schoolYear: string;
              quarter: string;
              type: string;
              amount: number;
            };
          }[] = [];
          const deleteMany = vi.fn(async () => ({ count: 0 }));
          const create = vi.fn(async (arg: (typeof created)[number]) => {
            created.push(arg);
            return {};
          });
          const mockTx = {
            $executeRaw: vi.fn(async () => 1),
            meetingAttendance: { findMany: vi.fn(async () => rows) },
            serviceHourAdjustment: {
              findMany: vi.fn(async () => []),
              deleteMany,
              create,
            },
            importedRecordProvenance: {
              findMany: vi.fn(async () => origins),
            },
          };

          await reconcileMeetingHours(
            mockTx as unknown as TransactionDb,
            tutorId,
          );

          const bucketCounts = new Map<string, number>();
          for (const spec of specs) {
            if (spec.provenance !== "NATIVE") continue;
            if (!spec.hasTerm || spec.status !== "UNEXCUSED_ABSENT") continue;
            const semester =
              spec.quarter === "Q1" || spec.quarter === "Q2" ? 1 : 2;
            const key = `${spec.schoolYear}:${semester}`;
            bucketCounts.set(key, (bucketCounts.get(key) ?? 0) + 1);
          }
          let expectedDeductions = 0;
          for (const u of bucketCounts.values()) {
            expectedDeductions += Math.max(0, u - 3);
          }

          expect(created.length).toBe(expectedDeductions);
          for (const call of created) {
            expect(call.data.amount).toBe(DEDUCTION.MISSED_MEETING_UNEXCUSED);
            expect(call.data.type).toBe("PUNISHMENT");
            expect(call.data.tutorId).toBe(tutorId);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    await fc.assert(
      fc.asyncProperty(
        safeIdArb(3, 10),
        fc.integer({ min: 4, max: 7 }),
        async (tutorId, absenceCount) => {
          const rows = Array.from({ length: absenceCount }, (_, idx) => ({
            id: `att_${idx}`,
            meetingId: `mtg_${idx}`,
            status: "UNEXCUSED_ABSENT" as const,
            meeting: {
              date: new Date("2025-10-01T00:00:00Z"),
              term: {
                schoolYear: "25-26",
                quarter: idx % 2 === 0 ? "Q1" : "Q2",
              },
            },
          }));
          const collidingId = `mtgabs_mtg_3_${tutorId}`;
          const deleteMany = vi.fn(async () => ({ count: 0 }));
          const create = vi.fn(async () => ({}));
          const mockTx = {
            $executeRaw: vi.fn(async () => 1),
            meetingAttendance: { findMany: vi.fn(async () => rows) },
            serviceHourAdjustment: {
              findMany: vi.fn(async () => [{ id: collidingId }]),
              deleteMany,
              create,
            },
            importedRecordProvenance: {
              findMany: vi.fn(async () => [
                { entity: "ServiceHourAdjustment", recordId: collidingId },
              ]),
            },
          };

          let caught: unknown;
          try {
            await reconcileMeetingHours(
              mockTx as unknown as TransactionDb,
              tutorId,
            );
          } catch (err) {
            caught = err;
          }

          expect(caught).toBeInstanceOf(TRPCError);
          if (caught instanceof TRPCError) {
            expect(caught.code).toBe("CONFLICT");
          }
          expect(deleteMany).not.toHaveBeenCalled();
          expect(create).not.toHaveBeenCalled();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("serviceHoursSummary enforces row total formula, exact aggregate sums, and block-deduplicated attendance counts", async () => {
    const tutorArb = fc.record({
      id: safeIdArb(3, 10),
      englishName: fc.constantFrom("Alice", "Bob", "Alice", "Charlie"),
      status: fc.constantFrom<"ACTIVE" | "INACTIVE">("ACTIVE", "INACTIVE"),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(tutorArb, {
          minLength: 1,
          maxLength: 6,
          selector: (t) => t.id,
        }),
        fc.array(
          fc.record({
            id: safeIdArb(3, 10),
            tutorIdx: fc.integer({ min: 0, max: 10 }),
            groupIdx: fc.option(fc.integer({ min: 0, max: 3 }), { nil: null }),
            shCount: quarterHourArb,
          }),
          { minLength: 0, maxLength: 12 },
        ),
        fc.array(
          fc.record({
            tutorIdx: fc.integer({ min: 0, max: 10 }),
            type: fc.constantFrom<"EXTRA" | "PUNISHMENT">(
              "EXTRA",
              "PUNISHMENT",
            ),
            amount: quarterHourArb,
            count: fc.integer({ min: 1, max: 4 }),
          }),
          { minLength: 0, maxLength: 10 },
        ),
        fc.array(
          fc.record({
            tuteeId: fc.constantFrom("u1", "u2", "u3", "u4"),
            status: tuteeStatusArb,
            blockIdx: fc.integer({ min: 0, max: 4 }),
            isPrimary: fc.boolean(),
            rowSuffix: safeIdArb(2, 6),
          }),
          { minLength: 0, maxLength: 16 },
        ),
        async (tutors, rawSessions, rawAdjustments, rawAttendance) => {
          const sessionRows = rawSessions.map((s, idx) => {
            const tutor = tutors[s.tutorIdx % tutors.length];
            const tutorId = tutor?.id ?? "fallback";
            const id = `s_${idx}_${s.id}`;
            const mergeGroupId =
              s.groupIdx === null ? null : `grp_${tutorId}_${s.groupIdx}`;
            return { id, tutorId, mergeGroupId, shCount: s.shCount };
          });

          const adjustments = rawAdjustments.map((a) => {
            const tutor = tutors[a.tutorIdx % tutors.length];
            return {
              tutorId: tutor?.id ?? "fallback",
              type: a.type,
              _sum: { amount: a.amount },
              _count: { _all: a.count },
            };
          });

          const attendanceRows = rawAttendance.map((r, idx) => {
            const blockId = `blk_${r.blockIdx}`;
            return {
              tuteeId: r.tuteeId,
              status: r.status,
              session: {
                id: r.isPrimary ? blockId : `sib_${idx}_${r.rowSuffix}`,
                mergeGroupId: blockId,
              },
            };
          });

          const mockDb = {
            tutor: { findMany: vi.fn(async () => tutors) },
            session: { findMany: vi.fn(async () => sessionRows) },
            serviceHourAdjustment: { groupBy: vi.fn(async () => adjustments) },
            sessionTutee: { findMany: vi.fn(async () => attendanceRows) },
          };

          const summary = await serviceHoursSummary(
            mockDb as unknown as Pick<
              DomainDb,
              "tutor" | "session" | "serviceHourAdjustment" | "sessionTutee"
            >,
            { month: "2025-10" },
          );

          expect(summary.rows.length).toBe(tutors.length);

          for (const row of summary.rows) {
            expect(row.total).toBe(row.earned - row.punishments + row.extras);
          }

          expect(summary.totals.earned).toBe(
            summary.rows.reduce((s, r) => s + r.earned, 0),
          );
          expect(summary.totals.extras).toBe(
            summary.rows.reduce((s, r) => s + r.extras, 0),
          );
          expect(summary.totals.punishments).toBe(
            summary.rows.reduce((s, r) => s + r.punishments, 0),
          );
          expect(summary.totals.total).toBe(
            summary.rows.reduce((s, r) => s + r.total, 0),
          );
          expect(summary.totals.sessions).toBe(
            summary.rows.reduce((s, r) => s + r.sessions, 0),
          );

          const distinctPairs = new Set(
            attendanceRows.map(
              (r) =>
                `${r.session.mergeGroupId ?? r.session.id}:${r.tuteeId}`,
            ),
          );
          expect(
            summary.totals.present +
              summary.totals.excused +
              summary.totals.unexcused,
          ).toBe(distinctPairs.size);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("headcountMin maps Headcount buckets strictly monotonically to 0..4", () => {
    const ordered: readonly Headcount[] = [
      "ZERO",
      "ONE",
      "TWO",
      "THREE",
      "FOUR_PLUS",
    ];

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 4 }),
        (i, j) => {
          const leftBucket = ordered[i];
          const rightBucket = ordered[j];
          if (leftBucket !== undefined && rightBucket !== undefined) {
            const leftVal = headcountMin(leftBucket);
            const rightVal = headcountMin(rightBucket);
            expect(leftVal).toBe(i);
            expect(rightVal).toBe(j);
            expect(leftVal < rightVal).toBe(i < j);
            expect(leftVal === rightVal).toBe(i === j);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("attendanceRatingField normalizes null/blank/undefined radio values to undefined and parses Likert 1..5", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.constant(""),
          fc.stringMatching(/^\s+$/),
        ),
        (blank) => {
          const parsed = attendanceRatingField.safeParse(blank);
          expect(parsed.success).toBe(true);
          if (parsed.success) {
            expect(parsed.data).toBeUndefined();
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.boolean(),
        (rating, asString) => {
          const parsed = attendanceRatingField.safeParse(
            asString ? String(rating) : rating,
          );
          expect(parsed.success).toBe(true);
          if (parsed.success) {
            expect(parsed.data).toBe(rating);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ max: 0 }),
          fc.integer({ min: 6 }),
          fc.double({ min: 1.1, max: 4.9, noNaN: true }).filter((n) => !Number.isInteger(n)),
        ),
        (outOfRange) => {
          expect(attendanceRatingField.safeParse(outOfRange).success).toBe(
            false,
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("autoAbsenceCardTuteeIds never cards on TUTOR_ABSENT or overlapping review hold and deduplicates unexcused tutees otherwise", () => {
    const tuteeRowArb = fc.record({
      tuteeId: fc.constantFrom("t1", "t2", "t3", "t4"),
      status: fc.constantFrom<TuteeAttendanceStatus>(
        "PRESENT",
        "EXCUSED_ABSENT",
        "UNEXCUSED_ABSENT",
      ),
    });

    fc.assert(
      fc.property(
        fc.constantFrom<SessionTutorStatus>(
          "PRESENT",
          "RESCHEDULED",
          "EXTRA",
          "TUTOR_ABSENT",
        ),
        fc.array(tuteeRowArb, { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        (tutorStatus, tutees, overlappingReviewHold) => {
          const ids = autoAbsenceCardTuteeIds({
            tutorStatus,
            tutees,
            overlappingReviewHold,
          });
          if (tutorStatus === "TUTOR_ABSENT" || overlappingReviewHold) {
            expect(ids).toEqual([]);
          } else {
            const expected = [
              ...new Set(
                tutees
                  .filter((row) => row.status === "UNEXCUSED_ABSENT")
                  .map((row) => row.tuteeId),
              ),
            ];
            expect(ids).toEqual(expected);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isNoActualSession is permutation-invariant and matches tutor-absent or non-empty all-absent rosters", () => {
    fc.assert(
      fc.property(
        tutorStatusArb,
        fc.array(tuteeStatusArb, { minLength: 0, maxLength: 10 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 0,
          maxLength: 10,
        }),
        (tutorStatus, tuteeStatuses, keys) => {
          const result = isNoActualSession({ tutorStatus, tuteeStatuses });
          const expected =
            tutorStatus === "TUTOR_ABSENT" ||
            (tuteeStatuses.length > 0 &&
              tuteeStatuses.every((status) => status !== "PRESENT"));
          expect(result).toBe(expected);
          expect(
            isNoActualSession({
              tutorStatus,
              tuteeStatuses: permuteWithKeys(tuteeStatuses, keys),
            }),
          ).toBe(result);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("computeSessionHours stores 0 duration for 00:00–00:00 non-held sessions, preserves 1x planned baseline on unexcused no-shows, and 00:00–00:00 never overlaps any interval", () => {
    fc.assert(
      fc.property(
        tutorStatusArb,
        fc.array(tuteeStatusArb, { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 15, max: 180 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 1, max: 1440 }),
        pastDateArb,
        (tutorStatus, tuteeStatuses, plannedMin, rawA, rawB, date) => {
          const startMin = Math.min(rawA, rawB - 1);
          const endMin = Math.max(startMin + 1, rawB);
          // Half-open overlap check: [0, 0) never collides with any [startMin, endMin) or [0, 0).
          expect(0 < endMin && 0 > startMin).toBe(false);
          expect(startMin < 0 && endMin > 0).toBe(false);
          expect(0 < 0 && 0 > 0).toBe(false);

          const zeroComputed = computeSessionHours({
            tutorStatus,
            tuteeStatuses,
            startMin: 0,
            endMin: 0,
            date,
            plannedDurationMin: plannedMin,
          });
          expect(zeroComputed.durationMin).toBe(0);
          const factor = sessionFactor(tutorStatus, tuteeStatuses);
          expect(zeroComputed.shFactor).toBe(factor);
          expect(zeroComputed.shCount).toBe(
            factor === 1 ? shCount(plannedMin, factor) : 0,
          );

          // Positive actual windows always use actual duration, ignoring plannedDurationMin.
          const timedComputed = computeSessionHours({
            tutorStatus,
            tuteeStatuses,
            startMin,
            endMin,
            date,
            plannedDurationMin: plannedMin,
          });
          expect(timedComputed.durationMin).toBe(endMin - startMin);
          expect(timedComputed.shCount).toBe(
            shCount(endMin - startMin, factor),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolvePlannedSessionDurationMin prefers cohort > timeSlot > pairing > fallback > default 45", () => {
    const windowArb = fc.option(
      fc
        .tuple(fc.integer({ min: 0, max: 1300 }), fc.integer({ min: 1, max: 120 }))
        .map(([startMin, len]) => ({ startMin, endMin: startMin + len })),
      { nil: null },
    );
    fc.assert(
      fc.property(
        windowArb,
        windowArb,
        windowArb,
        fc.option(fc.integer({ min: 1, max: 180 }), { nil: null }),
        (planningCohort, timeSlot, pairing, fallbackMin) => {
          const resolved = resolvePlannedSessionDurationMin({
            planningCohort,
            timeSlot,
            pairing,
            fallbackMin,
          });
          const expected = planningCohort
            ? planningCohort.endMin - planningCohort.startMin
            : timeSlot
              ? timeSlot.endMin - timeSlot.startMin
              : pairing
                ? pairing.endMin - pairing.startMin
                : (fallbackMin ?? 45);
          expect(resolved).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// Cluster 10: School-hours unconsumed opening sources & merged same-month
// previousMonthAmount (#1039)
// ============================================================================
describe("Cluster 10: School-hours unconsumed opening source validation & merged same-month comparison (#1039)", () => {
  const sourceComponentArb = fc.constantFrom<
    SchoolHoursBaselineSource["component"]
  >("earned", "extras", "deductions", "crew");
  const ownerKindArb = fc.constantFrom<"user" | "tutor">("user", "tutor");
  const beneficiaryIdArb = fc.constantFrom("user:u1", "user:u2", "user:u3", "tutor:t1", "tutor:t2");
  const ownerIdArb = fc.constantFrom("u1", "u2", "u3", "t1", "t2");

  const baselineSourceArb: fc.Arbitrary<SchoolHoursBaselineSource> = fc.record({
    key: fc.constantFrom("s:1", "s:2", "s:3", "s:4", "s:5", "s:6", "s:7"),
    beneficiaryId: beneficiaryIdArb,
    component: sourceComponentArb,
    value: quarterHourArb,
    ownerKind: ownerKindArb,
    ownerId: ownerIdArb,
  });

  it("validateSchoolHoursBaselineSources validates committed and unconsumed opening sources identically, skips consumed ones, deduplicates keys committed-first, and is currentSources permutation-invariant", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(baselineSourceArb, {
          maxLength: 5,
          selector: (s) => s.key,
        }),
        fc.uniqueArray(baselineSourceArb, {
          maxLength: 5,
          selector: (s) => s.key,
        }),
        fc.subarray(["user:u1", "user:u2", "user:u3", "tutor:t1", "tutor:t2"]),
        fc.uniqueArray(baselineSourceArb, {
          maxLength: 6,
          selector: (s) => s.key,
        }),
        fc.dictionary(
          beneficiaryIdArb,
          fc.option(beneficiaryIdArb, { nil: null }),
          { noNullPrototype: true },
        ),
        fc.subarray(["user:u1", "user:u2", "user:u3", "tutor:t1", "tutor:t2"]),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 10,
          maxLength: 10,
        }),
        (
          committedSources,
          openingSources,
          consumedList,
          currentSources,
          resolveTable,
          liveOwnerTokens,
          permKeys,
        ) => {
          const consumedOpeningIds = new Set(consumedList);
          const liveOwners = new Set(liveOwnerTokens);
          const resolveBeneficiary = (id: string) =>
            Object.hasOwn(resolveTable, id) ? (resolveTable[id] ?? null) : id;
          const hasOwner = (ownerKind: "user" | "tutor", ownerId: string) =>
            liveOwners.has(`${ownerKind}:${ownerId}`);

          const blockers = validateSchoolHoursBaselineSources({
            committedSources,
            openingSources,
            consumedOpeningIds,
            currentSources,
            resolveBeneficiary,
            hasOwner,
          });

          // Permutation invariance on currentSources
          const permutedBlockers = validateSchoolHoursBaselineSources({
            committedSources,
            openingSources,
            consumedOpeningIds,
            currentSources: permuteWithKeys(currentSources, permKeys),
            resolveBeneficiary,
            hasOwner,
          });
          expect(permutedBlockers).toEqual(blockers);

          // Exact reference model: committed first, then unconsumed opening keys not in committed
          const committedKeys = new Set(committedSources.map((s) => s.key));
          const expectedChecked = [
            ...committedSources,
            ...openingSources.filter(
              (s) =>
                !consumedOpeningIds.has(s.beneficiaryId) &&
                !committedKeys.has(s.key),
            ),
          ];
          const currentByKey = new Map(currentSources.map((s) => [s.key, s]));
          const expectedCodes: { code: string; beneficiaryId: string }[] = [];
          for (const source of expectedChecked) {
            const next = currentByKey.get(source.key);
            const oldOwner = resolveBeneficiary(source.beneficiaryId);
            if (next && oldOwner !== next.beneficiaryId) {
              expectedCodes.push({
                code: "SOURCE_OWNER_CHANGED",
                beneficiaryId: next.beneficiaryId,
              });
            }
            if (!next && !hasOwner(source.ownerKind, source.ownerId)) {
              expectedCodes.push({
                code: "OWNER_MISSING",
                beneficiaryId: source.beneficiaryId,
              });
            }
          }

          expect(
            blockers.map((b) => ({
              code: b.code,
              beneficiaryId: b.beneficiaryId,
            })),
          ).toEqual(expectedCodes);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sumSchoolHoursPreviousMonthAmount computes exact Decimal sums across all non-null merged rows, preserves 0, returns null iff none are non-null, and is permutation-invariant", () => {
    const decimalTenthArb = fc
      .integer({ min: 0, max: 500 })
      .map((n) => new ExactDecimal(n).div(10).toNumber());
    const rowArb = fc.record({
      previousMonthAmount: fc.option(decimalTenthArb, { nil: null }),
    });

    fc.assert(
      fc.property(
        fc.array(rowArb, { minLength: 0, maxLength: 10 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 12,
          maxLength: 12,
        }),
        (rows, permKeys) => {
          const actual = sumSchoolHoursPreviousMonthAmount(rows);
          const permuted = sumSchoolHoursPreviousMonthAmount(
            permuteWithKeys(rows, permKeys),
          );
          expect(permuted).toEqual(actual);

          const nonNull = rows
            .map((r) => r.previousMonthAmount)
            .filter((v): v is number => v !== null);
          if (nonNull.length === 0) {
            expect(actual).toBeNull();
          } else {
            const expected = nonNull
              .reduce((acc, v) => acc.plus(v), new ExactDecimal(0))
              .toNumber();
            expect(actual).toBe(expected);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 11. Period report row bounding, truncation metadata & crewStats folding
// ============================================================================
describe("Cluster 11: Period report row bounding, truncation metadata & crewStats merge-chain folding (#1180)", () => {
  const crewNodePoolArb = fc
    .integer({ min: 1, max: 10 })
    .chain((size) => {
      const ids = Array.from({ length: size }, (_, idx) => `u-${idx}`);
      const targetArb = fc.oneof(
        fc.constant<string | null>(null),
        fc.constantFrom(...ids),
        fc.constant("u-dangling"),
      );
      return fc.tuple(
        fc.constant(ids),
        fc.array(
          fc.record({
            name: fc.option(
              fc.constantFrom("Alice", "Bob", "Carol", "Dave", "Eve"),
              { nil: null },
            ),
            username: fc.option(
              fc.constantFrom("alice", "bob", "carol", "dave", "eve"),
              { nil: null },
            ),
            mergedIntoId: targetArb,
            voided: fc.boolean(),
          }),
          { minLength: size, maxLength: size },
        ),
      );
    })
    .map(([ids, specs]) => {
      const map = new Map<string, CrewUserNode>();
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i]!;
        const spec = specs[i]!;
        map.set(id, {
          id,
          name: spec.name,
          username: spec.username,
          mergedIntoId: spec.mergedIntoId,
          recoveryVoidedAt: spec.voided
            ? new Date("2026-09-01T00:00:00.000Z")
            : null,
        });
      }
      return { ids, usersById: map };
    });

  it("resolveCanonicalCrewUserId always terminates on arbitrary graphs, never folds into/out of recoveryVoidedAt, and is idempotent", () => {
    fc.assert(
      fc.property(
        crewNodePoolArb,
        fc.integer({ min: 1, max: MAX_RETIREMENT_CHAIN_HOPS }),
        ({ ids, usersById }, maxHops) => {
          for (const id of [...ids, "u-missing"]) {
            const resolved = resolveCanonicalCrewUserId(id, usersById, maxHops);
            const start = usersById.get(id);
            const target = usersById.get(resolved);

            // Unknown or recovery-voided start nodes never redirect.
            if (!start || start.recoveryVoidedAt) {
              expect(resolved).toBe(id);
            } else if (resolved !== id) {
              // Any redirected target must be a known, live, non-voided terminal user.
              expect(target).toBeDefined();
              expect(target?.mergedIntoId).toBeNull();
              expect(target?.recoveryVoidedAt).toBeNull();
            }

            // Resolving an already-resolved canonical ID is always idempotent.
            expect(resolveCanonicalCrewUserId(resolved, usersById, maxHops)).toBe(
              resolved,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("foldCrewStats conserves total patrols and half-hour totals, deduplicates canonical users, is permutation-invariant, and sorts deterministically", () => {
    const patrolEntriesArb = crewNodePoolArb.chain(({ ids, usersById }) =>
      fc
        .array(
          fc.record({
            crewUserId: fc.constantFrom(...ids, "u-missing"),
            patrols: fc.integer({ min: 1, max: 12 }),
            halfHours: fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
          }),
          { minLength: 0, maxLength: 18 },
        )
        .chain((entries) =>
          fc.tuple(
            fc.constant(usersById),
            fc.constant<PatrolAggRow[]>(
              entries.map((entry) => ({
                crewUserId: entry.crewUserId,
                _count: { _all: entry.patrols },
                _sum: {
                  hours: entry.halfHours === null ? null : entry.halfHours * 0.5,
                },
              })),
            ),
            fc.array(fc.integer({ min: -1000, max: 1000 }), {
              minLength: entries.length,
              maxLength: entries.length,
            }),
          ),
        ),
    );

    fc.assert(
      fc.property(patrolEntriesArb, ([usersById, patrolAgg, permKeys]) => {
        const folded = foldCrewStats(patrolAgg, usersById);

        // Exact conservation of patrol counts and half-hour sums.
        const expectedPatrols = patrolAgg.reduce(
          (sum, row) => sum + row._count._all,
          0,
        );
        const expectedHours = patrolAgg.reduce(
          (sum, row) => sum + (row._sum.hours ?? 0),
          0,
        );
        expect(folded.reduce((sum, row) => sum + row.patrols, 0)).toBe(
          expectedPatrols,
        );
        expect(folded.reduce((sum, row) => sum + row.hours, 0)).toBe(
          expectedHours,
        );

        // Unique canonical userId per output row.
        expect(new Set(folded.map((row) => row.userId)).size).toBe(
          folded.length,
        );

        // Deterministic descending patrol order, then member name, then userId.
        for (let i = 1; i < folded.length; i++) {
          const prev = folded[i - 1]!;
          const curr = folded[i]!;
          const order =
            curr.patrols - prev.patrols ||
            prev.member.localeCompare(curr.member) ||
            prev.userId.localeCompare(curr.userId);
          expect(order).toBeLessThanOrEqual(0);
        }

        // Permutation invariance across raw patrol aggregate ordering.
        const permuted = permuteWithKeys(patrolAgg, permKeys);
        expect(foldCrewStats(permuted, usersById)).toEqual(folded);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sliceBoundedRows and buildPeriodReportTruncation cap outputs and accurately flag overflow", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 0,
          maxLength: 50,
        }),
        fc.integer({ min: 0, max: 40 }),
        (rows, limit) => {
          const page = sliceBoundedRows(rows, limit);
          expect(page.items.length).toBeLessThanOrEqual(limit);
          expect(page.items).toEqual(rows.slice(0, limit));
          expect(page.truncated).toBe(rows.length > limit);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1000 }),
        fc.record({
          sessions: fc.boolean(),
          cards: fc.boolean(),
          meetings: fc.boolean(),
          adjustments: fc.boolean(),
          flags: fc.boolean(),
          applications: fc.boolean(),
          signups: fc.boolean(),
          removals: fc.boolean(),
          statusRequests: fc.boolean(),
        }),
        (limit, sections) => {
          const meta = buildPeriodReportTruncation(limit, sections);
          expect(meta.limit).toBe(limit);
          expect(meta.sections).toEqual(sections);
          expect(meta.truncated).toBe(Object.values(sections).some(Boolean));
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// 12. Canonical opening.people replacement & legacy consumedOpeningIds (#1304)
// ============================================================================
describe("Cluster 12: Canonical opening.people replacement & legacy consumedOpeningIds (#1304)", () => {
  const canonicalUserIds = ["user:u1", "user:u2", "user:u3", "user:u4"] as const;
  const rawBeneficiaryIds = [
    "user:u1",
    "user:u2",
    "user:u3",
    "user:u4",
    "user:u-old-1",
    "user:u-old-2",
    "tutor:t1",
    "tutor:t2",
    "tutor:t3",
    "tutor:t-del",
  ] as const;
  const userIds = ["u1", "u2", "u3", "u4", "u-old-1", "u-old-2"] as const;
  const tutorIds = ["t1", "t2", "t3", "t-del"] as const;

  const componentsArb = fc.record({
    earned: quarterHourArb,
    extras: quarterHourArb,
    deductions: quarterHourArb,
    crew: quarterHourArb,
  });

  const personArb: fc.Arbitrary<SchoolHoursBaselinePerson> = fc.record({
    beneficiaryId: fc.constantFrom(...rawBeneficiaryIds),
    schoolAccountKey: fc.constantFrom(
      "K1",
      "K2",
      "K3",
      "K4",
      "K5",
      "K6",
      "K7",
      "K8",
    ),
    components: componentsArb,
    carryHours: fc.constant("0"),
    provenanceUserIds: fc.subarray([...userIds], { maxLength: 3 }),
    provenanceTutorIds: fc.subarray([...tutorIds], { maxLength: 2 }),
  });

  // Resolution table where canonical user IDs resolve to themselves and
  // non-canonical raw IDs map either to a canonical user ID, themselves, or null.
  const resolveTableArb: fc.Arbitrary<Record<string, string | null>> = fc
    .record({
      "user:u-old-1": fc.constantFrom<string | null>(
        "user:u1",
        "user:u2",
        "user:u-old-1",
        null,
      ),
      "user:u-old-2": fc.constantFrom<string | null>(
        "user:u1",
        "user:u3",
        "user:u-old-2",
        null,
      ),
      "tutor:t1": fc.constantFrom<string | null>(
        "user:u1",
        "user:u2",
        "tutor:t1",
        null,
      ),
      "tutor:t2": fc.constantFrom<string | null>(
        "user:u2",
        "user:u3",
        "tutor:t2",
        null,
      ),
      "tutor:t3": fc.constantFrom<string | null>(
        "user:u1",
        "user:u4",
        "tutor:t3",
        null,
      ),
      "tutor:t-del": fc.constant<string | null>(null),
    })
    .map((rest) => ({
      "user:u1": "user:u1",
      "user:u2": "user:u2",
      "user:u3": "user:u3",
      "user:u4": "user:u4",
      ...rest,
    }));

  it("resolveSchoolHoursPersonBeneficiary prioritizes direct resolution, falls back to unique live user provenance, and is provenance permutation-invariant", () => {
    fc.assert(
      fc.property(
        personArb,
        resolveTableArb,
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 3,
          maxLength: 3,
        }),
        (person, table, permKeys) => {
          const resolve = (id: string) =>
            Object.hasOwn(table, id) ? (table[id] ?? null) : null;

          const actual = resolveSchoolHoursPersonBeneficiary(person, resolve);
          const permuted = resolveSchoolHoursPersonBeneficiary(
            {
              beneficiaryId: person.beneficiaryId,
              provenanceUserIds: permuteWithKeys(
                person.provenanceUserIds,
                permKeys,
              ),
            },
            resolve,
          );
          expect(permuted).toBe(actual);

          const direct = resolve(person.beneficiaryId);
          if (direct !== null) {
            expect(actual).toBe(direct);
          } else {
            const liveRoots = [
              ...new Set(
                person.provenanceUserIds
                  .map((uid) => resolve(`user:${uid}`))
                  .filter((id): id is string => id !== null),
              ),
            ];
            expect(actual).toBe(liveRoots.length === 1 ? liveRoots[0]! : null);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("mergeSchoolHoursOpeningPeople replaces all superseded raw entries resolving to a reviewed canonical ID without duplicates or doubled balances, is permutation-invariant, and is idempotent", () => {
    const reviewedPersonArb: fc.Arbitrary<SchoolHoursBaselinePerson> = fc.record(
      {
        beneficiaryId: fc.constantFrom(...canonicalUserIds),
        schoolAccountKey: fc.constantFrom("R1", "R2", "R3", "R4", "K1", "K2"),
        components: componentsArb,
        carryHours: fc.constant("0"),
        provenanceUserIds: fc.subarray([...userIds], { maxLength: 3 }),
        provenanceTutorIds: fc.subarray([...tutorIds], { maxLength: 2 }),
      },
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(personArb, {
          minLength: 0,
          maxLength: 8,
          selector: (p) => p.beneficiaryId,
        }),
        fc.uniqueArray(reviewedPersonArb, {
          minLength: 1,
          maxLength: 4,
          selector: (p) => p.beneficiaryId,
        }),
        resolveTableArb,
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 8,
          maxLength: 8,
        }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 4,
          maxLength: 4,
        }),
        (existingPeople, reviewedPeople, table, existPerm, revPerm) => {
          const resolve = (id: string) =>
            Object.hasOwn(table, id) ? (table[id] ?? null) : null;

          const result = mergeSchoolHoursOpeningPeople({
            existingPeople,
            reviewedPeople,
            resolveBeneficiary: resolve,
          });

          // Permutation invariance on both inputs
          const permutedResult = mergeSchoolHoursOpeningPeople({
            existingPeople: permuteWithKeys(existingPeople, existPerm),
            reviewedPeople: permuteWithKeys(reviewedPeople, revPerm),
            resolveBeneficiary: resolve,
          });
          expect(permutedResult.people).toEqual(result.people);
          expect([...permutedResult.supersededOpeningIds].sort()).toEqual(
            [...result.supersededOpeningIds].sort(),
          );

          // Sorted deterministically by beneficiaryId
          for (let i = 1; i < result.people.length; i++) {
            expect(
              result.people[i - 1]!.beneficiaryId.localeCompare(
                result.people[i]!.beneficiaryId,
              ),
            ).toBeLessThanOrEqual(0);
          }

          // Every reviewed canonical ID appears EXACTLY ONCE among all resolved entries
          const reviewedIds = new Set(
            reviewedPeople.map((p) => p.beneficiaryId),
          );
          for (const reviewed of reviewedPeople) {
            const matching = result.people.filter(
              (entry) =>
                (resolveSchoolHoursPersonBeneficiary(entry, resolve) ??
                  entry.beneficiaryId) === reviewed.beneficiaryId,
            );
            expect(matching).toEqual([reviewed]);
          }

          // Every unreviewed existing entry is preserved verbatim; every superseded one is tracked
          for (const old of existingPeople) {
            const canonical =
              resolveSchoolHoursPersonBeneficiary(old, resolve) ??
              old.beneficiaryId;
            if (reviewedIds.has(canonical)) {
              expect(result.supersededOpeningIds.has(old.beneficiaryId)).toBe(
                true,
              );
            } else {
              expect(result.supersededOpeningIds.has(old.beneficiaryId)).toBe(
                false,
              );
              expect(result.people).toContainEqual(old);
            }
          }

          // Idempotence: re-applying the same reviewedPeople yields identical people
          const secondPass = mergeSchoolHoursOpeningPeople({
            existingPeople: result.people,
            reviewedPeople,
            resolveBeneficiary: resolve,
          });
          expect(secondPass.people).toEqual(result.people);
          expect([...secondPass.supersededOpeningIds].sort()).toEqual(
            [...reviewedIds].sort(),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveSchoolHoursConsumedOpeningIds honors explicit consumedOpeningIds verbatim and preserves post-commit distinct-key merges on legacy snapshots", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(personArb, {
          minLength: 0,
          maxLength: 4,
          selector: (p) => p.beneficiaryId,
        }),
        fc.uniqueArray(personArb, {
          minLength: 0,
          maxLength: 6,
          selector: (p) => p.beneficiaryId,
        }),
        fc.option(fc.subarray([...rawBeneficiaryIds], { maxLength: 5 }), {
          nil: undefined,
        }),
        resolveTableArb,
        (committedPeople, openingPeople, explicitConsumed, table) => {
          const resolve = (id: string) =>
            Object.hasOwn(table, id) ? (table[id] ?? null) : null;

          const consumed = resolveSchoolHoursConsumedOpeningIds({
            committed: {
              people: committedPeople,
              consumedOpeningIds: explicitConsumed,
            },
            openingPeople,
            resolveBeneficiary: resolve,
          });

          if (explicitConsumed !== undefined) {
            // Modern snapshots: exact raw list, never expanded by merges
            expect([...consumed].sort()).toEqual(
              [...new Set(explicitConsumed)].sort(),
            );
            return;
          }

          if (committedPeople.length === 0) {
            expect(consumed.size).toBe(0);
            return;
          }

          // Legacy snapshots: every committed beneficiaryId & provenance ID is consumed
          for (const cp of committedPeople) {
            expect(consumed.has(cp.beneficiaryId)).toBe(true);
            for (const uid of cp.provenanceUserIds) {
              expect(consumed.has(`user:${uid}`)).toBe(true);
            }
            for (const tid of cp.provenanceTutorIds) {
              expect(consumed.has(`tutor:${tid}`)).toBe(true);
            }
          }

          // Post-commit independent opening participant (disjoint ID, disjoint provenance,
          // distinct schoolAccountKey) is NEVER falsely marked consumed even when merged
          // into a committed survivor.
          const postCommitOpening: SchoolHoursBaselinePerson = {
            beneficiaryId: "user:u-independent-post-commit",
            schoolAccountKey: "S-UNIQUE-POST-COMMIT-KEY",
            components: { earned: 0, extras: 0, deductions: 0, crew: 10 },
            carryHours: "0",
            provenanceUserIds: ["u-independent-post-commit"],
            provenanceTutorIds: [],
          };
          const mergedResolve = (id: string) =>
            id === "user:u-independent-post-commit" ? "user:u1" : resolve(id);
          const withPostCommit = resolveSchoolHoursConsumedOpeningIds({
            committed: { people: committedPeople },
            openingPeople: [...openingPeople, postCommitOpening],
            resolveBeneficiary: mergedResolve,
          });
          expect(withPostCommit.has(postCommitOpening.beneficiaryId)).toBe(
            false,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 13. Monthly-hours snapshot & CSV IEEE-754 drift cleaning (#1446)
// ============================================================================
describe("Cluster 13: Monthly-hours snapshot & CSV IEEE-754 drift cleaning (#1446)", () => {
  const tenthHourArb = fc.integer({ min: 0, max: 30 }).map((n) => n / 10);
  const minuteFractionArb = fc.integer({ min: 0, max: 180 }).map((m) => m / 60);

  it("buildMonthlyHoursSnapshot cleans IEEE-754 summation drift on totals for decimal-tenth and minute-fraction inputs, is tutor-order invariant, and matches exact Decimal sums", async () => {
    const tutorArb = fc.record({
      id: safeIdArb(3, 10),
      englishName: fc.constantFrom("Alice", "Bob", "Carol", "Dave", "Alice"),
      status: fc.constantFrom<"ACTIVE" | "ARCHIVED">("ACTIVE", "ARCHIVED"),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(tutorArb, {
          minLength: 1,
          maxLength: 6,
          selector: (t) => t.id,
        }),
        fc.array(
          fc.record({
            tutorIdx: fc.integer({ min: 0, max: 10 }),
            earned: fc.oneof(tenthHourArb, fc.constantFrom(0.1, 0.2, 0.3)),
            extra: fc.oneof(tenthHourArb, fc.constantFrom(0.1, 0.2, 0.3)),
            punishment: fc.oneof(tenthHourArb, fc.constantFrom(0.1, 0.2, 0.3)),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 6,
          maxLength: 6,
        }),
        async (tutors, entries, permKeys) => {
          const sessionRows = entries.map((e, idx) => ({
            id: `s_${idx}`,
            tutorId: tutors[e.tutorIdx % tutors.length]!.id,
            mergeGroupId: null as string | null,
            shCount: e.earned,
          }));
          const adjustments = entries.flatMap((e) => {
            const tutorId = tutors[e.tutorIdx % tutors.length]!.id;
            return [
              {
                tutorId,
                type: "EXTRA" as const,
                _sum: { amount: e.extra },
                _count: { _all: 1 },
              },
              {
                tutorId,
                type: "PUNISHMENT" as const,
                _sum: { amount: e.punishment },
                _count: { _all: 1 },
              },
            ];
          });

          const makeMockDb = (tutorList: typeof tutors) =>
            ({
              tutor: { findMany: vi.fn(async () => tutorList) },
              session: { findMany: vi.fn(async () => sessionRows) },
              serviceHourAdjustment: {
                groupBy: vi.fn(async () => adjustments),
              },
              sessionTutee: { findMany: vi.fn(async () => []) },
            }) as unknown as DomainDb;

          const snapshot = await buildMonthlyHoursSnapshot(
            makeMockDb(tutors),
            "2025-10",
          );
          const permuted = await buildMonthlyHoursSnapshot(
            makeMockDb(permuteWithKeys(tutors, permKeys)),
            "2025-10",
          );

          // Permutation invariance of input tutor ordering
          expect(permuted).toEqual(snapshot);

          // Exact decimal sums match cleaned totals without IEEE-754 drift
          const exactEarned = entries
            .reduce((acc, e) => acc.plus(e.earned), new ExactDecimal(0))
            .toNumber();
          const exactExtras = entries
            .reduce((acc, e) => acc.plus(e.extra), new ExactDecimal(0))
            .toNumber();
          const exactPunishments = entries
            .reduce((acc, e) => acc.plus(e.punishment), new ExactDecimal(0))
            .toNumber();
          const exactTotal = new ExactDecimal(exactEarned)
            .minus(exactPunishments)
            .plus(exactExtras)
            .toNumber();

          expect(snapshot.totals.earned).toBe(exactEarned);
          expect(snapshot.totals.extras).toBe(exactExtras);
          expect(snapshot.totals.punishments).toBe(exactPunishments);
          expect(snapshot.totals.total).toBe(exactTotal);
          expect(Object.is(snapshot.totals.earned, -0)).toBe(false);
          expect(Object.is(snapshot.totals.extras, -0)).toBe(false);
          expect(Object.is(snapshot.totals.punishments, -0)).toBe(false);
          expect(Object.is(snapshot.totals.total, -0)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("buildMonthlyHoursSnapshot cleans multi-tutor minute sums that resolve to exact quarter/tenth hours while preserving repeating fractions", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 180 }), {
          minLength: 2,
          maxLength: 8,
        }),
        async (minuteShares) => {
          const tutors = minuteShares.map((_, idx) => ({
            id: `t_${idx}`,
            englishName: `Tutor ${String(idx).padStart(2, "0")}`,
            status: "ACTIVE" as const,
          }));
          const adjustments = minuteShares.map((mins, idx) => ({
            tutorId: `t_${idx}`,
            type: "EXTRA" as const,
            _sum: { amount: mins / 60 },
            _count: { _all: 1 },
          }));
          const mockDb = {
            tutor: { findMany: vi.fn(async () => tutors) },
            session: { findMany: vi.fn(async () => []) },
            serviceHourAdjustment: { groupBy: vi.fn(async () => adjustments) },
            sessionTutee: { findMany: vi.fn(async () => []) },
          } as unknown as DomainDb;

          const snapshot = await buildMonthlyHoursSnapshot(mockDb, "2025-10");
          const totalMinutes = minuteShares.reduce((s, m) => s + m, 0);
          const rawRowSum = minuteShares.reduce(
            (s, m) => s + cleanServiceHoursSum(m / 60),
            0,
          );
          const expectedCleaned = cleanServiceHoursSum(rawRowSum);

          expect(snapshot.totals.extras).toBe(expectedCleaned);
          expect(snapshot.totals.total).toBe(expectedCleaned);
          expect(
            Math.abs(snapshot.totals.extras - totalMinutes / 60),
          ).toBeLessThanOrEqual(1e-12 * Math.max(1, totalMinutes / 60));
          // Whenever total minutes divide cleanly into finite decimals (divisible by 3 mins),
          // exact finite decimal is preserved with zero floating-point drift.
          if (totalMinutes % 3 === 0) {
            const exact = new ExactDecimal(totalMinutes).div(60).toNumber();
            expect(snapshot.totals.extras).toBe(exact);
            expect(snapshot.totals.total).toBe(exact);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("monthlyHoursCsv emits clean totals even when reading a legacy snapshot persisted with IEEE-754 drift", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            tenthHourArb,
            minuteFractionArb,
            fc.constantFrom(0.1, 0.2, 50 / 60, 45 / 60, 70 / 60),
          ),
          { minLength: 2, maxLength: 6 },
        ),
        async (values) => {
          const driftedSum = values.reduce((a, b) => a + b, 0);
          const cleanedSum = cleanServiceHoursSum(driftedSum);
          const storedSnapshot: MonthlyHoursSnapshot = {
            schemaVersion: 1,
            month: "2025-10",
            rows: values.map((v, idx) => ({
              tutorId: `t_${idx}`,
              englishName: `Tutor ${idx}`,
              active: true,
              sessions: 1,
              adjustmentCount: 1,
              earned: v,
              extras: v,
              punishments: 0,
              total: v + v,
            })),
            totals: {
              tutors: values.length,
              sessions: values.length,
              earned: driftedSum,
              extras: driftedSum,
              punishments: -0,
              total: driftedSum + driftedSum,
            },
          };
          const mockDb = {
            monthlyHoursReport: {
              findUnique: vi.fn(async () => ({
                id: "rep_legacy",
                month: "2025-10",
                revision: 1,
                generatedAt: new Date("2025-11-03T01:00:00Z"),
                dueAt: null,
                timeZone: "Asia/Shanghai",
                configVersion: 1,
                reason: null,
                contentHash: "a".repeat(64),
                snapshot: storedSnapshot,
                intendedRecipients: [],
                deliveries: [],
              })),
            },
          } as unknown as DomainDb;

          const csv = await monthlyHoursCsv(mockDb, "rep_legacy");
          const lines = csv.content.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
          const totalLine = lines[lines.length - 1]!;
          expect(totalLine).toBe(
            `2025-10,1,,TOTAL,,${values.length},${cleanedSum},${cleanedSum},0,${cleanServiceHoursSum(driftedSum + driftedSum)}`,
          );
          expect(totalLine).not.toContain("-0");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// Cluster 14: School-hours account-key reconciliation & identity collapse (#1443)
// ============================================================================

describe("Cluster 14: School-hours account-key reconciliation & collapse prevention (#1443)", () => {
  const ExactDecimal = Prisma.Decimal;
  const tenthNonNegArb = fc
    .integer({ min: 0, max: 200 })
    .map((n) => new ExactDecimal(n).div(10).toNumber());
  const carryArb = fc
    .integer({ min: -50, max: 50 })
    .map((n) => new ExactDecimal(n).div(100).toString());
  const rawIdArb = fc.constantFrom(
    "user:u1",
    "user:u2",
    "user:u3",
    "user:u4",
    "tutor:t1",
    "tutor:t2",
  );
  const canonicalIdArb = fc.constantFrom("user:c1", "user:c2", "user:c3");
  const keyBaseArb = fc.constantFrom("S001", "S002", "S003", "S004", "S005");
  const paddedKeyArb = fc
    .tuple(
      fc.constantFrom("", " ", "  "),
      keyBaseArb,
      fc.constantFrom("", " ", "  "),
    )
    .map(([pre, key, post]) => `${pre}${key}${post}`);

  const personEntryArb = fc.record({
    beneficiaryId: rawIdArb,
    schoolAccountKey: paddedKeyArb,
    components: fc.record({
      earned: tenthNonNegArb,
      extras: tenthNonNegArb,
      deductions: tenthNonNegArb,
      crew: tenthNonNegArb,
    }),
    carryHours: carryArb,
    provenanceUserIds: fc.subarray(["u1", "u2", "u3", "u4"]),
    provenanceTutorIds: fc.subarray(["t1", "t2"]),
  });

  it("foldSchoolHoursPreviousPeople conserves exact Decimal balances and carries, honors exact headReportId-pinned reconciliations, and fails closed on extra keys or stale heads", () => {
    fc.assert(
      fc.property(
        fc.array(personEntryArb, { minLength: 1, maxLength: 6 }),
        fc.array(personEntryArb, { minLength: 0, maxLength: 5 }),
        fc.subarray([
          "user:u1",
          "user:u2",
          "user:u3",
          "user:u4",
          "tutor:t1",
          "tutor:t2",
        ]),
        fc.dictionary(rawIdArb, canonicalIdArb),
        fc.option(fc.constantFrom("head-1", "head-2"), { nil: null }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 12,
          maxLength: 12,
        }),
        (
          committedPeople,
          openingPeople,
          consumedArr,
          resolveTable,
          headReportId,
          permKeys,
        ) => {
          const consumedOpeningIds = new Set(consumedArr);
          const resolveBeneficiary = (id: string) =>
            Object.hasOwn(resolveTable, id) ? resolveTable[id]! : id;

          const base = foldSchoolHoursPreviousPeople({
            committedPeople,
            openingPeople,
            consumedOpeningIds,
            headReportId,
            resolveBeneficiary,
          });
          const permuted = foldSchoolHoursPreviousPeople({
            committedPeople: permuteWithKeys(committedPeople, permKeys),
            openingPeople: permuteWithKeys(openingPeople, permKeys),
            consumedOpeningIds,
            headReportId,
            resolveBeneficiary,
          });

          // Exact Decimal conservation and permutation invariance of sums, carries, observed keys,
          // and ACCOUNT_MAPPING_CONFLICT blocker ordering across multi-beneficiary conflicts.
          expect(
            permuted.blockers.filter(
              (b) => b.code === "ACCOUNT_MAPPING_CONFLICT",
            ),
          ).toEqual(
            base.blockers.filter((b) => b.code === "ACCOUNT_MAPPING_CONFLICT"),
          );
          expect([...permuted.observedKeysByBeneficiary.entries()].sort()).toEqual(
            [...base.observedKeysByBeneficiary.entries()].sort(),
          );
          expect([...permuted.conflictingKeysByBeneficiary.entries()].sort()).toEqual(
            [...base.conflictingKeysByBeneficiary.entries()].sort(),
          );
          for (const [id, person] of base.previous.entries()) {
            const permPerson = permuted.previous.get(id);
            expect(permPerson).toBeDefined();
            expect(permPerson!.schoolAccountKey).toBe(person.schoolAccountKey);
            expect(permPerson!.components).toEqual(person.components);
            expect(
              new ExactDecimal(permPerson!.carryHours).eq(
                new ExactDecimal(person.carryHours),
              ),
            ).toBe(true);
          }

          // Reconciling every conflicted beneficiary for the exact headReportId and observedKeys
          // clears all ACCOUNT_MAPPING_CONFLICT blockers while preserving exact balances and carries.
          const reconciliations: SchoolHoursAccountKeyReconciliation[] = [];
          for (const [id, observedKeys] of base.conflictingKeysByBeneficiary.entries()) {
            reconciliations.push({
              beneficiaryId: id,
              canonicalKey: observedKeys[0]!,
              reconciledKeys: observedKeys,
              headReportId,
            });
          }

          const reconciled = foldSchoolHoursPreviousPeople({
            committedPeople,
            openingPeople,
            consumedOpeningIds,
            accountKeyReconciliations: reconciliations,
            headReportId,
            resolveBeneficiary,
          });
          expect(
            reconciled.blockers.filter(
              (b) => b.code === "ACCOUNT_MAPPING_CONFLICT",
            ),
          ).toEqual([]);
          expect(reconciled.conflictingKeysByBeneficiary.size).toBe(0);
          for (const [id, person] of base.previous.entries()) {
            const after = reconciled.previous.get(id)!;
            expect(after.components).toEqual(person.components);
            expect(
              new ExactDecimal(after.carryHours).eq(
                new ExactDecimal(person.carryHours),
              ),
            ).toBe(true);
            const rec = reconciliations.find((r) => r.beneficiaryId === id);
            if (rec) {
              expect(after.schoolAccountKey).toBe(rec.canonicalKey);
            }
          }

          // Changing headReportId or adding an unexpected key outside reconciledKeys must fail closed.
          if (reconciliations.length > 0) {
            const nextHeadId = headReportId === "head-1" ? "head-2" : "head-1";
            const staleHead = foldSchoolHoursPreviousPeople({
              committedPeople,
              openingPeople,
              consumedOpeningIds,
              accountKeyReconciliations: reconciliations,
              headReportId: nextHeadId,
              resolveBeneficiary,
            });
            expect(
              staleHead.blockers.filter(
                (b) => b.code === "ACCOUNT_MAPPING_CONFLICT",
              ).length,
            ).toBe(reconciliations.length);

            const targetId = reconciliations[0]!.beneficiaryId;
            const extraEntry: SchoolHoursBaselinePerson = {
              beneficiaryId: targetId,
              schoolAccountKey: "S-UNEXPECTED-EXTRA",
              components: { earned: 0, extras: 0, deductions: 0, crew: 0 },
              carryHours: "0",
              provenanceUserIds: [],
              provenanceTutorIds: [],
            };
            const withUnexpectedKey = foldSchoolHoursPreviousPeople({
              committedPeople: [...committedPeople, extraEntry],
              openingPeople,
              consumedOpeningIds,
              accountKeyReconciliations: reconciliations,
              headReportId,
              resolveBeneficiary: (id) =>
                id === targetId ? targetId : resolveBeneficiary(id),
            });
            expect(
              withUnexpectedKey.blockers.some(
                (b) =>
                  b.code === "ACCOUNT_MAPPING_CONFLICT" &&
                  b.beneficiaryId === targetId,
              ),
            ).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("detectSchoolHoursIdentityCollapseConflict flags distinct normalized keys across committed/opening entries iff >= 2 distinct populated candidates disagree, and is permutation-invariant", () => {
    fc.assert(
      fc.property(
        fc.array(personEntryArb, { minLength: 0, maxLength: 6 }),
        fc.array(personEntryArb, { minLength: 0, maxLength: 6 }),
        fc.subarray([
          "user:u1",
          "user:u2",
          "user:u3",
          "user:u4",
          "tutor:t1",
          "tutor:t2",
        ]),
        fc.option(fc.constantFrom("head-1", "head-2"), { nil: null }),
        fc.array(rawIdArb, { minLength: 2, maxLength: 4 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 10,
          maxLength: 10,
        }),
        (
          committedPeople,
          openingPeople,
          consumedArr,
          headReportId,
          candidates,
          permKeys,
        ) => {
          const consumedOpeningIds = new Set(consumedArr);
          const resolveBeneficiary = (id: string) => id;

          const actual = detectSchoolHoursIdentityCollapseConflict({
            committedPeople,
            openingPeople,
            consumedOpeningIds,
            headReportId,
            resolveBeneficiary,
            candidateBeneficiaryIds: candidates,
          });
          const permuted = detectSchoolHoursIdentityCollapseConflict({
            committedPeople: permuteWithKeys(committedPeople, permKeys),
            openingPeople: permuteWithKeys(openingPeople, permKeys),
            consumedOpeningIds,
            headReportId,
            resolveBeneficiary,
            candidateBeneficiaryIds: permuteWithKeys(candidates, permKeys),
          });
          expect(permuted).toEqual(actual);

          // Reference oracle over normalized active keys per distinct candidate.
          const uniqueCandidates = [...new Set(candidates)];
          const active = [
            ...committedPeople,
            ...openingPeople.filter(
              (p) => !consumedOpeningIds.has(p.beneficiaryId),
            ),
          ];
          const keysByCandidate = new Map<string, Set<string>>();
          for (const person of active) {
            if (!uniqueCandidates.includes(person.beneficiaryId)) continue;
            let set = keysByCandidate.get(person.beneficiaryId);
            if (!set) {
              set = new Set<string>();
              keysByCandidate.set(person.beneficiaryId, set);
            }
            set.add(normalizeSchoolHoursAccountKey(person.schoolAccountKey));
          }
          const populatedCandidates = [...keysByCandidate.entries()].filter(
            ([, set]) => set.size > 0,
          );
          const unionKeys = [
            ...new Set(populatedCandidates.flatMap(([, set]) => [...set])),
          ].sort();

          if (populatedCandidates.length <= 1 || unionKeys.length <= 1) {
            expect(actual).toBeNull();
          } else {
            expect(actual).not.toBeNull();
            expect(actual!.combinedKeys).toEqual(unionKeys);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("previewSchoolHoursIconUrl degrades safely to undefined when production AUTH_URL is non-HTTPS or unset while emailOrigin() stays fail-closed", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          undefined,
          "",
          "   ",
          "http://localhost:3000",
          "http://127.0.0.1:3000",
          "http://school.example.test",
          "https://localhost:3000",
          "not-a-valid-url",
        ),
        (badOrigin) => {
          vi.stubEnv("NODE_ENV", "production");
          vi.stubEnv("AUTH_URL", badOrigin);
          expect(() => emailOrigin()).toThrow();
          expect(previewSchoolHoursIconUrl()).toBeUndefined();
          const preview = schoolHoursEmailCopy({
            brand: "SHBS Peer Tutoring",
            iconUrl: previewSchoolHoursIconUrl(),
            report: {
              postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
              month: "2026-10",
              revision: 1,
              generatedAt: "2026-10-31T00:00:00.000Z",
              timeZone: "Asia/Shanghai",
              rows: [],
              totals: {
                people: 0,
                tutoringChange: 0,
                crewChange: 0,
                hoursToAdd: 0,
                monthAmount: 0,
              },
              includeStatistics: false,
            },
            reportUrl: "#school-report-preview",
            preview: true,
          });
          expect(preview.html).toContain("View Month Report (preview only)");
          expect(preview.html).not.toContain("<img");
          vi.unstubAllEnvs();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_URL", "https://tutoring.example.test");
    expect(previewSchoolHoursIconUrl()).toBe(
      "https://tutoring.example.test/icon.png",
    );
    vi.unstubAllEnvs();
  });
});

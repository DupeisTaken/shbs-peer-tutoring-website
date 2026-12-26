import { z } from "zod";
import {
  QUARTERS,
  type Quarter,
  crossesSemester,
  crossesYear,
  nextPeriod,
  periodLabel,
  quarterSemester,
  semesterQuarters,
} from "~/lib/period";
import { termDateKey } from "~/lib/period-end-date";
import { recruitmentStatus, recruitmentWindow } from "~/lib/recruitment";
import { monthKey } from "~/lib/service-hours";
import { consolidateSessionBlocks } from "~/lib/session-blocks";
import { cuid, monthInput } from "~/server/admin/management-helpers";
import {
  generatePeriodReport,
  periodReportInput,
} from "~/server/admin/period-report";
import {
  adminOnlyProcedure,
  adminProcedure,
  viewerProcedure,
} from "~/server/api/trpc";
import { getActivePeriod, getActivePeriodOrNull } from "~/server/period";
import {
  applyProgramRefresh,
  refreshProgramInput,
} from "~/server/program/refresh";
import {
  cancelProgramRefresh,
  cancelRefreshInput,
  readRefreshSchedule,
  scheduleProgramRefresh,
  scheduleRefreshInput,
} from "~/server/program/scheduled-refresh";
import { serviceHoursSummary } from "~/server/service-hours-summary";

export const adminPeriodsReportsProcedures = {
  terms: viewerProcedure.query(({ ctx }) =>
    ctx.db.term.findMany({ orderBy: { createdAt: "desc" } }),
  ),

  sessions: viewerProcedure
    .input(
      z
        .object({ tutorId: cuid.optional(), month: monthInput.optional() })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      // Default to the current month so this never loads the program's entire history.
      // The submissions page lets a coordinator pick any month; broader views get pagination later.
      const month = input?.month ?? monthKey(new Date());
      const rows = await ctx.db.session.findMany({
        where: {
          month,
          ...(input?.tutorId ? { tutorId: input.tutorId } : {}),
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
        include: {
          tutor: { select: { englishName: true } },
          pairing: { select: { subject: true } },
          tutees: { include: { tutee: { select: { englishName: true } } } },
        },
      });
      // Combined pairing blocks store one Session row per pairing linked by mergeGroupId;
      // collapse them here so attendance lists show one session with all tutees and subjects.
      return consolidateSessionBlocks(rows);
    }),

  // --------------------------------------------------------------------------
  // Program period (current quarter/semester) + history
  // --------------------------------------------------------------------------
  /** The active period plus a preview of what the next refresh would advance to. */
  currentPeriod: viewerProcedure.query(async ({ ctx }) => {
    const active = await getActivePeriodOrNull(ctx.db);
    if (!active) return null;
    // Quarter System off => semester mode. The current label uses the current effective mode; the
    // "next" preview uses the about-to-apply mode (a staged toggle activates at the next refresh).
    const qs = await ctx.db.programFeature.findUnique({
      where: { key: "QUARTER_SYSTEM" },
      select: { enabled: true, pendingEnabled: true },
    });
    const curSemester = !(qs?.enabled ?? true);
    const nextSemester = !(qs?.pendingEnabled ?? qs?.enabled ?? true);
    const from = { schoolYear: active.schoolYear, quarter: active.quarter };
    const np = nextPeriod(from, nextSemester);
    const yearCross = crossesYear(from, np);
    return {
      // These flags distinguish proposal access from direct application in Program & Refresh.
      canEdit: ["ADMIN", "HEAD"].includes(ctx.session.role),
      canApply: ctx.session.role === "HEAD",
      termId: active.termId,
      schoolYear: active.schoolYear,
      quarter: active.quarter,
      semester: active.semester,
      quarterSystemEnabled: !curSemester,
      startDate: termDateKey(active.startDate),
      endDate: termDateKey(active.endDate),
      name: curSemester ? periodLabel(from, true) : active.name,
      recruitment: {
        tutor: recruitmentWindow(active, "tutor"),
        tutee: recruitmentWindow(active, "tutee"),
      },
      signupOpensAt: active.signupOpensAt,
      signupPreviewUrl: active.signupPreviewUrl,
      signupIsOpen:
        recruitmentStatus(recruitmentWindow(active, "tutee")) === "open",
      next: {
        schoolYear: np.schoolYear,
        quarter: np.quarter,
        semester: quarterSemester(np.quarter),
        name: periodLabel(np, nextSemester),
        crossesSemester: crossesSemester(from, np),
        crossesYear: yearCross,
        // Quarter mode: G12 graduate entering Q4. Semester mode: at the year boundary (no Q4).
        graduates: nextSemester ? yearCross : np.quarter === "Q4",
      },
    };
  }),

  /** Every program period on record (one per quarter ever activated) — for history selectors. */
  periods: viewerProcedure.query(({ ctx }) =>
    ctx.db.term.findMany({
      orderBy: [{ schoolYear: "desc" }, { quarter: "desc" }],
      select: { schoolYear: true, quarter: true, active: true },
    }),
  ),

  /**
   * Per-tutor service hours + program attendance for a period. Scope resolution:
   *   quarter given -> that quarter; else semester given -> that semester's two quarters;
   *   else a schoolYear given (no semester/quarter) -> the whole year;
   *   else (no input) -> the active period's current semester (the live "this semester" view).
   */
  periodSummary: viewerProcedure
    .input(
      z
        .object({
          schoolYear: z.string().optional(),
          semester: z.enum(["S1", "S2"]).optional(),
          quarter: z.enum(QUARTERS).optional(),
          // Narrow to a single calendar month ("YYYY-MM"); overrides the period scope above.
          month: monthInput.optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const active = await getActivePeriod(ctx.db);
      const schoolYear = input?.schoolYear ?? active.schoolYear;
      let quarters: Quarter[];
      let label: string;
      if (input?.quarter) {
        quarters = [input.quarter];
        label = `${schoolYear} ${input.quarter}`;
      } else if (input?.semester) {
        quarters = semesterQuarters(input.semester);
        label = `${schoolYear} ${input.semester}`;
      } else if (input?.schoolYear) {
        quarters = [...QUARTERS];
        label = schoolYear;
      } else {
        quarters = semesterQuarters(active.semester);
        label = `${schoolYear} ${active.semester}`;
      }
      // Service hours are month-stamped, so a month filter is exact; otherwise scope by the
      // quarter(s) of the chosen period.
      const periodWhere = input?.month
        ? { month: input.month }
        : { schoolYear, quarter: { in: quarters } };
      if (input?.month) label = input.month;

      const { rows, totals } = await serviceHoursSummary(ctx.db, periodWhere);

      return {
        scope: { schoolYear, quarters, label },
        rows,
        totals,
      };
    }),

  /**
   * Comprehensive program report for a period — general stats + detailed entries — backing the
   * Reports page and its print/CSV exports. Scope resolves like periodSummary (quarter / semester /
   * whole year / month). Service-hour data (sessions, adjustments) is scoped by its exact
   * schoolYear+quarter (or month) stamp; everything else (cards, meetings, applications, signups,
   * removals, requests) is scoped by a calendar window derived from the matching Term rows (a
   * term's createdAt marks its start, the next term's its end). `depth` controls how much is
   * gathered (summary → detailed → full). PII (emails/phone/contact) is masked for VIEWER or
   * whenever `maskPii` is set, so any admin can export an anonymized copy.
   */
  periodReport: viewerProcedure
    .input(periodReportInput)
    .query(({ ctx, input }) =>
      generatePeriodReport(ctx.db, input, {
        maskManagementData: ctx.portalAccess.maskManagementData,
        userId: ctx.session.user.id,
      }),
    ),

  /** Head applies now; Admin submits the exact refresh for Head review. */
  refresh: adminOnlyProcedure
    .input(refreshProgramInput)
    .mutation(({ ctx, input }) =>
      applyProgramRefresh(ctx.db, input, ctx.session.user),
    ),

  refreshSchedule: adminProcedure
    .input(z.object({ id: z.string().min(1).optional() }).optional())
    .query(async ({ ctx, input }) => ({
      ...(await readRefreshSchedule(ctx.db, input?.id)),
      canEdit: ["ADMIN", "HEAD"].includes(ctx.session.role),
      canApply: ctx.session.role === "HEAD",
    })),

  scheduleRefresh: adminOnlyProcedure
    .input(scheduleRefreshInput)
    .mutation(({ ctx, input }) =>
      scheduleProgramRefresh(ctx.db, input, ctx.session.user),
    ),

  cancelRefresh: adminOnlyProcedure
    .input(cancelRefreshInput)
    .mutation(({ ctx, input }) =>
      cancelProgramRefresh(ctx.db, input, ctx.session.user),
    ),
};

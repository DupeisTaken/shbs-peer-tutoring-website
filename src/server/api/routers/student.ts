import { z } from "zod";
import {
  planCardAppealDecision,
  type CardAppealDecisionPlan,
} from "~/lib/discipline";
import {
  schoolCalendarHoliday,
  schoolCalendarHolidayReset,
  schoolCalendarHolidayUpdate,
  schoolCalendarReset,
  schoolCalendarWrite,
} from "~/lib/school-calendar";
import {
  adminProcedure,
  createTRPCRouter,
  protectedProcedure,
} from "~/server/api/trpc";
import {
  resetSchoolCalendar,
  resetSchoolCalendarHoliday,
  saveSchoolCalendar,
  saveSchoolCalendarHoliday,
  updateSchoolCalendarHoliday,
} from "~/server/program/school-calendar";
import {
  decideCardAppeal,
  listCardAppeals,
  submitCardAppeal,
} from "~/server/students/appeals";
import { appealDeadline } from "~/server/students/calendar";
import {
  fetchFeedbackPage,
  getFeedbackSettings,
  setFeedbackSettings,
  submitStudentFeedback,
} from "~/server/students/feedback";
import {
  acceptStudentPortalPolicy,
  getPolicyAcceptanceRecords,
  getStudentPolicy,
} from "~/server/students/policy";
import { getStudentPortalSnapshot } from "~/server/students/portal-read";

export { planCardAppealDecision, type CardAppealDecisionPlan };
export { appealDeadline };

const text = z.string().trim().min(1).max(2000);
const pageNumber = z.number().int().min(0).max(10000);
const paging = z
  .object({ page: pageNumber.default(0) })
  .default({ page: 0 });
const studentMeInput = z
  .object({
    page: pageNumber.default(0),
    cardsPage: pageNumber.optional(),
    appealsPage: pageNumber.optional(),
  })
  .default({ page: 0 });

export const studentRouter = createTRPCRouter({
  acceptanceRecords: adminProcedure
    .input(
      z.object({
        userId: z.string().min(1).max(128),
        page: pageNumber.default(0),
      }),
    )
    .query(({ ctx, input }) => getPolicyAcceptanceRecords(ctx.db, input)),
  calendar: adminProcedure.query(({ ctx }) =>
    ctx.db.schoolCalendarDay.findMany({ orderBy: { date: "asc" } }),
  ),
  setCalendarDay: adminProcedure
    .input(schoolCalendarWrite)
    .mutation(({ ctx, input }) =>
      saveSchoolCalendar(ctx.db, input, ctx.session.user.id),
    ),
  setCalendarHoliday: adminProcedure
    .input(schoolCalendarHoliday)
    .mutation(({ ctx, input }) =>
      saveSchoolCalendarHoliday(ctx.db, input, ctx.session.user.id),
    ),
  updateCalendarHoliday: adminProcedure
    .input(schoolCalendarHolidayUpdate)
    .mutation(({ ctx, input }) =>
      updateSchoolCalendarHoliday(ctx.db, input, ctx.session.user.id),
    ),
  resetCalendarHoliday: adminProcedure
    .input(schoolCalendarHolidayReset)
    .mutation(({ ctx, input }) =>
      resetSchoolCalendarHoliday(ctx.db, input, ctx.session.user.id),
    ),
  resetCalendarDay: adminProcedure
    .input(schoolCalendarReset)
    .mutation(({ ctx, input }) =>
      resetSchoolCalendar(ctx.db, input, ctx.session.user.id),
    ),
  policy: protectedProcedure
    .input(z.object({ slug: z.enum(["tutee-policy", "tutor-policy"]) }))
    .query(({ ctx, input }) =>
      getStudentPolicy(ctx.db, ctx.session.user.id, input.slug),
    ),
  acceptPolicy: protectedProcedure
    .input(
      z.object({
        slug: z.enum(["tutee-policy", "tutor-policy"]),
        revision: z.string(),
        signature: z.string().trim().min(1).max(120),
        ticket: z.string().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      acceptStudentPortalPolicy(ctx.db, ctx.session.user.id, input),
    ),
  me: protectedProcedure
    .input(studentMeInput)
    .query(({ ctx, input }) =>
      getStudentPortalSnapshot(ctx.db, ctx.session.user.id, input),
    ),
  feedbackSettings: protectedProcedure.query(({ ctx }) =>
    getFeedbackSettings(ctx.db),
  ),
  setFeedbackSettings: adminProcedure
    .input(
      z.object({
        share: z.boolean(),
        expectedShare: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setFeedbackSettings(ctx.db, ctx.session.user.id, input),
    ),
  feedback: protectedProcedure
    .input(
      z.object({
        sessionId: z.string(),
        rating: z.number().int().min(1).max(5),
        body: text,
      }),
    )
    .mutation(({ ctx, input }) =>
      submitStudentFeedback(ctx.db, ctx.session.user.id, input),
    ),
  feedbackList: protectedProcedure
    .input(paging)
    .query(async ({ ctx, input }) =>
      (
        await fetchFeedbackPage(
          ctx.db,
          ctx.session,
          ctx.portalAccess,
          input.page,
        )
      ).rows,
    ),
  feedbackListPage: protectedProcedure
    .input(paging)
    .query(({ ctx, input }) =>
      fetchFeedbackPage(ctx.db, ctx.session, ctx.portalAccess, input.page),
    ),
  appeal: protectedProcedure
    .input(z.object({ cardId: z.string(), body: text }))
    .mutation(({ ctx, input }) =>
      submitCardAppeal(ctx.db, ctx.session.user.id, input),
    ),
  appeals: adminProcedure
    .input(
      z
        .object({
          page: pageNumber.default(0),
          state: z.enum(["PENDING", "RESOLVED"]).default("PENDING"),
        })
        .default({ page: 0, state: "PENDING" }),
    )
    .query(({ ctx, input }) => listCardAppeals(ctx.db, input)),
  decideAppeal: adminProcedure
    .input(
      z.object({
        id: z.string(),
        overturn: z.boolean(),
        reason: text,
        expectedUpdatedAt: z.coerce.date(),
      }),
    )
    .mutation(({ ctx, input }) =>
      decideCardAppeal(ctx.db, ctx.session.user.id, input),
    ),
});

import { z } from "zod";
import { adminProcedure, createTRPCRouter } from "~/server/api/trpc";
import { interviewCompletionInput } from "~/server/interview-hours";
import {
  completeInterviewService,
  getInterviewCompletionEvidence,
  listInterviewOptions,
  setTutorQualification,
} from "~/server/interviews/management";

export {
  buildInterviewOptionsWhere,
  type InterviewOptionsFilterInput,
} from "~/server/interviews/management";

export const interviewManagementRouter = createTRPCRouter({
  // Counts/legacy history stay readable without fabricating service evidence.
  // Open the exact, authorized service source only when staff request its editor.
  completionEvidence: adminProcedure
    .input(z.object({ applicationId: z.string().min(1) }))
    .query(({ ctx, input }) =>
      getInterviewCompletionEvidence(ctx.db, input.applicationId),
    ),
  options: adminProcedure
    .input(
      z
        .object({
          page: z.number().int().min(0).max(10_000).default(0),
          search: z.string().trim().max(100).default(""),
          completion: z.enum(["OPEN", "COMPLETED", "ALL"]).default("OPEN"),
          status: z
            .enum([
              "",
              "PENDING",
              "INTERVIEW",
              "ACCEPTED",
              "REJECTED",
              "RECALLED",
            ])
            .default(""),
          sort: z
            .enum([
              "COMPLETED_DESC",
              "COMPLETED_ASC",
              "CREATED_DESC",
              "CREATED_ASC",
              "NAME_ASC",
              "NAME_DESC",
            ])
            .default("CREATED_DESC"),
          applicationId: z.string().min(1).optional(),
        })
        .default({
          page: 0,
          search: "",
          completion: "OPEN",
          status: "",
          sort: "CREATED_DESC",
        }),
    )
    .query(({ ctx, input }) => listInterviewOptions(ctx.db, input)),
  qualify: adminProcedure
    .input(
      z.object({
        tutorId: z.string(),
        subjectId: z.string(),
        qualified: z.boolean(),
        reason: z.string().trim().min(1).max(1000).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setTutorQualification(ctx.db, ctx.session.user, input),
    ),
  complete: adminProcedure
    .input(interviewCompletionInput)
    .mutation(({ ctx, input }) =>
      completeInterviewService(
        ctx.db,
        {
          id: ctx.session.user.id,
          name: ctx.session.user.name,
          role: ctx.session.role,
        },
        input,
      ),
    ),
});

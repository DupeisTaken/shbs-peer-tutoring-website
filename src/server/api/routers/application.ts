import { z } from "zod";
import { optionalPersonNameFields } from "~/lib/person-name";
import {
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from "~/server/api/trpc";
import { publicSignupPolicy } from "~/server/policy-acceptance";
import {
  getTutorApplicationOptions,
  submitPublicTutorApplication,
  submitSignedInTutorApplication,
  tutorSubjectsInput,
} from "~/server/tutors/application-submission";

/**
 * Public tutor-application intake. Submitting does NOT create a login — it records an
 * application for the admin team to review and assign interviewers to. Subject choices come
 * from the admin-managed catalog.
 */
export const applicationRouter = createTRPCRouter({
  /** Active subjects for the application's subject pickers (with their level). */
  options: publicProcedure.query(({ ctx }) =>
    getTutorApplicationOptions(ctx.db, ctx.session?.user.id),
  ),

  /**
   * The tutor policy/handbook (admin-editable) shown in the application agreement modal, in the
   * requested UI locale. Falls back to the English version when that language isn't translated.
   */
  policy: publicProcedure
    .input(z.object({ locale: z.string().optional() }).optional())
    .query(({ ctx, input }) =>
      publicSignupPolicy(ctx.db, "tutor-policy", input?.locale),
    ),

  submit: publicProcedure
    .input(
      z.object({
        ...optionalPersonNameFields,
        name: z.string().trim().max(200),
        email: z.string().trim().email().max(254),
        agreed: z.literal(true),
        policyRevision: z.string().min(1),
        preferredContact: z.string().trim().max(200).default(""),
        subjects: tutorSubjectsInput,
      }),
    )
    .mutation(({ ctx, input }) =>
      submitPublicTutorApplication(ctx.db, ctx.headers, input),
    ),

  /** Signed-in verified accounts apply using their canonical account email and name. */
  submitSignedIn: protectedProcedure
    .input(
      z.object({
        agreed: z.literal(true),
        policyRevision: z.string().min(1),
        preferredContact: z.string().trim().max(200).default(""),
        subjects: tutorSubjectsInput,
      }),
    )
    .mutation(({ ctx, input }) =>
      submitSignedInTutorApplication(
        ctx.db,
        ctx.headers,
        ctx.session.user.id,
        input,
      ),
    ),
});

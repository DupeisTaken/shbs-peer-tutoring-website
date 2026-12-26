import { z } from "zod";
import {
  cuid,
  optionalReason,
  TUTOR_APP_STATUS,
} from "~/server/admin/management-helpers";
import {
  adminOnlyProcedure,
  adminProcedure,
  viewerProcedure,
} from "~/server/api/trpc";
import { applicationAccountSetup } from "~/server/application-account-setup";
import { expectedUpdatedAt } from "~/server/concurrency";
import {
  requestInvalidityInput,
  setApplicationInvalidity,
  setSignupInvalidity,
} from "~/server/request-invalidity";
import {
  assignApplicationInterviewers,
  deleteAdminApplication,
  listAdminTutorApplications,
  setAdminApplicationStatus,
} from "~/server/tutors/application-admin";
import {
  applicationIdentityCorrectionInput,
  applicationIdentitySnapshot,
  correctApplicationIdentity,
} from "~/server/tutors/application-identity";

export const adminApplicationsProcedures = {
  setApplicationInvalidity: adminProcedure
    .input(requestInvalidityInput)
    .mutation(({ ctx, input }) =>
      setApplicationInvalidity(ctx.db, input, ctx.session.user),
    ),

  setSignupInvalidity: adminProcedure
    .input(requestInvalidityInput)
    .mutation(({ ctx, input }) =>
      setSignupInvalidity(ctx.db, input, ctx.session.user),
    ),

  /** Application-specific credentials are loaded only by an authorized open action. */
  applicationAccountSetup: adminProcedure
    .input(z.object({ applicationId: cuid }))
    .query(({ ctx, input }) =>
      applicationAccountSetup(ctx.db, input.applicationId),
    ),

  /** Read submitted evidence and the effective promotion identity without changing either. */
  applicationIdentity: adminProcedure
    .input(z.object({ applicationId: cuid }))
    .query(({ ctx, input }) =>
      applicationIdentitySnapshot(ctx.db, input.applicationId),
    ),

  // Coordinator proposals are intercepted before the Admin/Head application gate.
  // The domain helper rechecks live authority under promotion and review replay locks.
  correctApplicationIdentity: adminOnlyProcedure
    .input(applicationIdentityCorrectionInput)
    .mutation(({ ctx, input }) =>
      correctApplicationIdentity(ctx.db, input, { id: ctx.session.user.id }),
    ),

  tutorApplications: viewerProcedure.query(({ ctx }) =>
    listAdminTutorApplications(ctx.db, ctx.portalAccess.maskManagementData),
  ),

  /** Assign three to eight panelists; open qualification reviews support audited repair. */
  assignInterviewers: adminProcedure
    .input(
      z.object({
        applicationId: cuid,
        tutorIds: z
          .array(cuid)
          .min(3, "Pick at least three interviewers")
          .max(8),
        headTutorId: cuid,
        expectedUpdatedAt,
        repairReason: z.string().trim().min(1).max(1000).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      assignApplicationInterviewers(
        ctx.db,
        {
          userId: ctx.session.user.id,
          role: ctx.session.role,
          tutorId: ctx.session.tutorId,
        },
        input,
      ),
    ),

  setApplicationStatus: adminProcedure
    .input(
      z.object({
        id: cuid,
        status: z.enum(TUTOR_APP_STATUS),
        expectedUpdatedAt,
        reason: optionalReason,
      }),
    )
    .mutation(({ ctx, input }) =>
      setAdminApplicationStatus(ctx.db, ctx.session.user, input),
    ),

  deleteApplication: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      deleteAdminApplication(
        ctx.db,
        {
          userId: ctx.session.user.id,
          userName: ctx.session.user.name,
          role: ctx.session.role,
        },
        input,
      ),
    ),
};

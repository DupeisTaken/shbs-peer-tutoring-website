import { TRPCError } from "@trpc/server";
import { departureRouter } from "./routers/departure";
import { recordInspectorRouter } from "./routers/record-inspector";
import { recoveryRouter } from "./routers/recovery";
import { accountInvitationRouter } from "./routers/account-invitation";
import { historicalAcademicsRouter } from "./routers/historical-academics";
import { assignmentRouter } from "./routers/assignment";
import { tuteeHistoryRouter } from "./routers/tutee-history";
import { personCombineRouter } from "./routers/person-combine";
import { tutorHistoryRouter } from "./routers/tutor-history";
import { recordTransferRouter } from "./routers/record-transfer";
import { approvalRouter } from "./routers/approval";
import { qualificationApplicationRouter } from "./routers/qualification-application";
import {
  createCallerFactory,
  createTRPCRouter,
  publicProcedure,
} from "~/server/api/trpc";
import {
  registerAppRouterDispatch,
  type RegisteredAppRouter,
} from "./dispatch";
import { databaseScope } from "~/server/db-scope";
import { isShuttingDown } from "~/server/shutdown";
import { tutorRouter } from "~/server/api/routers/tutor";
import { sessionPlanningRouter } from "~/server/api/routers/session-planning";
import { pairingGroupsRouter } from "~/server/api/routers/pairing-groups";
import { tutorDetailsRouter } from "~/server/api/routers/tutor-details";
import { tuteeRouter } from "~/server/api/routers/tutee";
import { applicationRouter } from "~/server/api/routers/application";
import { adminRouter } from "~/server/api/routers/admin";
import { notificationRouter } from "~/server/api/routers/notification";
import { localizationRouter } from "~/server/api/routers/localization";
import { i18nRouter } from "~/server/api/routers/i18n";
import { registrationRouter } from "~/server/api/routers/registration";
import { accountRouter } from "~/server/api/routers/account";
import { crewRouter } from "~/server/api/routers/crew";
import { programRouter } from "~/server/api/routers/program";
import { viewerRouter } from "~/server/api/routers/viewer";
import { homeRouter } from "~/server/api/routers/home";
import { correctionsRouter } from "~/server/api/routers/corrections";
import { monthlyHoursRouter } from "~/server/api/routers/monthly-hours";
import { schoolHoursRouter } from "~/server/api/routers/school-hours";
import { studentWorkflowRouter } from "~/server/api/routers/student-workflow";

/**
 * This is the primary router for your server.
 *
 * All routers added in /api/routers should be manually added here.
 * Feature routers (tutor, admin, attendance, etc.) are added in later phases.
 */
import { studentRouter } from "./routers/student";
import { messagingRouter } from "./routers/messaging";

import { interviewManagementRouter } from "./routers/interview-management";
import { subjectAvailabilityRouter } from "./routers/subject-availability";
import { translationIntentRouter } from "./routers/translation-intent";
import { translationReviewRouter } from "./routers/translation-review";
import { personalScheduleRouter } from "./routers/personal-schedule";

export const HEALTH_DB_TIMEOUT_MS = 3_000;
export const HEALTH_CACHE_TTL_MS = 1_500;

export type HealthProbeDb = {
  $queryRaw: (
    query: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<unknown>;
};

let healthCacheUntil = 0;
let inFlightHealthProbe: Promise<void> | null = null;
let healthProbeSeq = 0;

export function resetHealthProbeCacheForTest(): void {
  healthCacheUntil = 0;
  inFlightHealthProbe = null;
  healthProbeSeq += 1;
}

/**
 * Readiness/liveness probe backing `appRouter.health`.
 * Immediately fails closed with 503 during shutdown, coalesces concurrent
 * `SELECT 1` DB checks into one in-flight probe with a brief healthy cache,
 * and bounds each DB check to `HEALTH_DB_TIMEOUT_MS`.
 */
export async function probeHealth(
  db: HealthProbeDb,
  options?: { skipDbCheck?: boolean },
): Promise<{ ok: true; ts: number }> {
  if (isShuttingDown()) {
    healthCacheUntil = 0;
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "Server is shutting down.",
    });
  }

  if (options?.skipDbCheck) {
    return { ok: true, ts: Date.now() };
  }

  const now = Date.now();
  if (now < healthCacheUntil) {
    return { ok: true, ts: now };
  }

  if (!inFlightHealthProbe) {
    const probeId = ++healthProbeSeq;
    inFlightHealthProbe = (async () => {
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const dbQuery = Promise.resolve(db.$queryRaw`SELECT 1`);
        // Suppress unhandled rejections if the timeout wins the race before dbQuery settles.
        void dbQuery.catch(() => undefined);
        await Promise.race([
          dbQuery,
          new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(() => {
              reject(new Error("Health DB probe timed out."));
            }, HEALTH_DB_TIMEOUT_MS);
            timeoutTimer.unref?.();
          }),
        ]);
        if (isShuttingDown()) {
          healthCacheUntil = 0;
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "Server is shutting down.",
          });
        }
        healthCacheUntil = Date.now() + HEALTH_CACHE_TTL_MS;
      } catch (error) {
        healthCacheUntil = 0;
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "Database health check failed.",
          cause: error,
        });
      } finally {
        clearTimeout(timeoutTimer);
        if (probeId === healthProbeSeq) {
          inFlightHealthProbe = null;
        }
      }
    })();
  }

  await inFlightHealthProbe;
  if (isShuttingDown()) {
    healthCacheUntil = 0;
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "Server is shutting down.",
    });
  }
  return { ok: true, ts: Date.now() };
}

export const appRouter = createTRPCRouter({
  monthlyHours: monthlyHoursRouter,
  schoolHours: schoolHoursRouter,
  recordInspector: recordInspectorRouter,
  recovery: recoveryRouter,
  historicalAcademics: historicalAcademicsRouter,
  tuteeHistory: tuteeHistoryRouter,
  departure: departureRouter,
  personCombine: personCombineRouter,
  tutorHistory: tutorHistoryRouter,
  recordTransfer: recordTransferRouter,
  assignment: assignmentRouter,
  qualificationApplication: qualificationApplicationRouter,
  approval: approvalRouter,
  /** Lightweight liveness check. */
  interviewManagement: interviewManagementRouter,
  subjectAvailability: subjectAvailabilityRouter,
  translationIntent: translationIntentRouter,
  translationReview: translationReviewRouter,
  student: studentRouter,
  messaging: messagingRouter,
  health: publicProcedure.query(({ ctx }) =>
    probeHealth(ctx.db, {
      skipDbCheck:
        process.env.NODE_ENV === "test" || Boolean(process.env.VITEST),
    }),
  ),
  studentWorkflow: studentWorkflowRouter,
  tutor: tutorRouter,
  sessionPlanning: sessionPlanningRouter,
  personalSchedule: personalScheduleRouter,
  pairingGroups: pairingGroupsRouter,
  tutorDetails: tutorDetailsRouter,
  tutee: tuteeRouter,
  application: applicationRouter,
  admin: adminRouter,
  notification: notificationRouter,
  localization: localizationRouter,
  i18n: i18nRouter,
  registration: registrationRouter,
  accountInvitation: accountInvitationRouter,
  account: accountRouter,
  crew: crewRouter,
  program: programRouter,
  viewer: viewerRouter,
  home: homeRouter,
  corrections: correctionsRouter,
});

// export type definition of API
export type AppRouter = typeof appRouter;

/**
 * Create a server-side caller for the tRPC API.
 * @example
 * const trpc = createCaller(createContext);
 */
export const createCaller = createCallerFactory(appRouter);

registerAppRouterDispatch(
  {
    appRouter: appRouter as unknown as RegisteredAppRouter,
    createCaller,
  },
  databaseScope,
);

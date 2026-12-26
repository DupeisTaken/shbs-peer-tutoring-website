import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { planningTimeInput } from "~/lib/session-planning";
import {
  createTRPCRouter,
  publicProcedure,
  protectedProcedure,
  activeTutorProcedure,
} from "../trpc";
import {
  readSessionAgenda,
  readSessionAgendaHistory,
  refreshTutorSessionPlanning,
  suggestSessionTime,
  proposeSession,
  proposeSessionCancellation,
  respondSession,
  requestSeparateSession,
  formalizeSeparateSessions,
  previewSessionLocation,
  applyNewSessionSchedule,
} from "~/server/session-planning";
import {
  sessionCalendarStatus,
  rotateSessionCalendarToken,
  revokeSessionCalendarTokens,
} from "~/server/session-planning-calendar";
import { retrySessionNotice } from "~/server/session-planning-delivery";
import { trustedClientIp } from "~/server/auth/client-ip";
import { rateLimit } from "~/server/rate-limit";
import {
  readSchedulePollFingerprint,
  schedulePollFingerprintInput,
} from "~/server/session-planning/poll-fingerprint";
import {
  excuseTuteeSession,
  cancelTuteeSessionExcuse,
  reviewTuteeSessionExcuse,
  readTuteeExcuseSummary,
} from "~/server/session-planning/tutee-excuse";

const MAX_SPLIT_CHILD_OFFERS = 100;
const MAX_EXPECTED_TUTEES = 100;
const entityId = z.string().min(1).max(128);
const versioned = z.object({
  expectedVersion: z.number().int().positive(),
  clientKey: z.string().uuid(),
});
const requestInput = versioned.extend({ requestId: entityId });
const timeInput = planningTimeInput.extend({
  cohortId: entityId,
  ...versioned.shape,
});
export const sessionPlanningRouter = createTRPCRouter({
  previewLocation: protectedProcedure
    .input(
      planningTimeInput
        .extend({
          mode: z.enum(["propose", "suggest", "alternative"]),
          cohortId: entityId.optional(),
          expectedVersion: z.number().int().positive().optional(),
          pairingId: entityId.optional(),
          expectedTuteeIds: z.array(entityId).min(1).max(MAX_EXPECTED_TUTEES).optional(),
          scope: z.enum(["ONE", "ALL"]),
          tuteeId: z.string().optional(),
          kind: z.enum(["RESCHEDULE", "EXTRA"]),
          pausedOnly: z.boolean().optional(),
          requestId: z.string().optional(),
          requestVersion: z.number().int().positive().optional(),
          offerId: z.string().optional(),
        })
        .superRefine((input, ctx) => {
          if (input.pairingId) {
            if (input.cohortId !== undefined || input.expectedVersion !== undefined) {
              ctx.addIssue({
                code: "custom",
                message: "Supply either a session cohort or a pairing source, not both.",
                path: ["pairingId"],
              });
            }
            if (input.mode !== "propose" || input.kind !== "EXTRA") {
              ctx.addIssue({
                code: "custom",
                message: "Pairing-backed previews apply only to extra session proposals.",
                path: ["pairingId"],
              });
            }
            if (input.pausedOnly || input.requestId || input.requestVersion || input.offerId) {
              ctx.addIssue({
                code: "custom",
                message: "Pairing-backed extra previews cannot include cohort request flags.",
                path: ["pairingId"],
              });
            }
          } else {
            if (!input.cohortId || input.expectedVersion === undefined) {
              ctx.addIssue({
                code: "custom",
                message: "Select a dated session or active pairing.",
                path: ["cohortId"],
              });
            }
            if (input.expectedTuteeIds !== undefined) {
              ctx.addIssue({
                code: "custom",
                message: "Expected roster checks apply only to pairing-backed extra previews.",
                path: ["expectedTuteeIds"],
              });
            }
          }
        }),
    )
    .query(({ ctx, input }) =>
      previewSessionLocation(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
  history: protectedProcedure
    .input(
      z.object({
        role: z.enum(["tutor", "tutee"]),
        view: z.enum(["history", "all"]).optional(),
        cursor: z
          .object({ startsAt: z.date(), id: z.string().min(1) })
          .optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    )
    .query(({ ctx, input }) =>
      readSessionAgendaHistory(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
  calendarStatus: protectedProcedure.query(({ ctx }) =>
    sessionCalendarStatus(ctx.db, ctx.session.user.id),
  ),
  rotateCalendar: protectedProcedure.mutation(({ ctx }) =>
    rotateSessionCalendarToken(ctx.db, ctx.session.user.id),
  ),
  revokeCalendar: protectedProcedure.mutation(({ ctx }) =>
    revokeSessionCalendarTokens(ctx.db, ctx.session.user.id),
  ),
  retryNotice: protectedProcedure
    .input(z.object({ noticeId: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      retrySessionNotice(ctx.db, input.noticeId, ctx.session.user.id),
    ),
  // Runs full fail-closed account, verification, historyAccessRevision and role
  // checks inside the single read-only SQL CTE so foreground schedule polling
  // executes 1 SQL query instead of 4 per poll cycle.
  pollFingerprint: publicProcedure
    .input(schedulePollFingerprintInput)
    .query(({ ctx, input }) => {
      const ip = trustedClientIp(ctx.headers);
      if (
        !rateLimit(`live-poll:fp:ip:${ip}`, { max: 600, windowMs: 60_000 }).ok
      ) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS" });
      }
      if (!ctx.session?.user) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }
      // Charge per-user and global budgets only for authenticated callers so
      // cookie-less traffic cannot exhaust signed-in live-poll capacity.
      if (
        !rateLimit(`live-poll:fp:user:${ctx.session.user.id}`, {
          max: 60,
          windowMs: 60_000,
        }).ok ||
        !rateLimit("live-poll:fp:global", { max: 2_400, windowMs: 60_000 }).ok
      ) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS" });
      }
      return readSchedulePollFingerprint(
        ctx.db,
        {
          id: ctx.session.user.id,
          tutorId: ctx.session.tutorId,
          historyAccessRevision: ctx.session.historyAccessRevision,
        },
        input,
      );
    }),
  agenda: protectedProcedure
    .input(
      z.object({
        role: z.enum(["tutor", "tutee"]),
        includeRecurringSchedule: z.boolean().optional(),
        compactNotices: z.boolean().optional(),
        activeCalendarOnly: z.boolean().optional(),
      }),
    )
    .query(({ ctx, input }) =>
      readSessionAgenda(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input.role,
        undefined,
        {
          includeRecurringSchedule: input.includeRecurringSchedule,
          compactNotices: input.compactNotices,
          activeCalendarOnly: input.activeCalendarOnly,
        },
      ),
    ),
  refreshSchedule: activeTutorProcedure.mutation(({ ctx }) =>
    refreshTutorSessionPlanning(ctx.db, {
      id: ctx.session.user.id,
      tutorId: ctx.session.tutorId,
    }),
  ),
  suggest: protectedProcedure
    .input(
      timeInput.extend({
        pausedOnly: z.boolean().optional(),
        tuteeId: entityId.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      suggestSessionTime(ctx.db, { id: ctx.session.user.id }, input),
    ),
  propose: activeTutorProcedure
    .input(
      planningTimeInput
        .extend({
          clientKey: z.string().uuid(),
          cohortId: entityId.optional(),
          expectedVersion: z.number().int().positive().optional(),
          pairingId: entityId.optional(),
          expectedTuteeIds: z.array(entityId).min(1).max(MAX_EXPECTED_TUTEES).optional(),
          scope: z.enum(["ONE", "ALL"]),
          tuteeId: z.string().optional(),
          kind: z.enum(["RESCHEDULE", "EXTRA"]),
          suggestionId: z.string().optional(),
          pausedOnly: z.boolean().optional(),
        })
        .superRefine((input, ctx) => {
          if (input.pairingId) {
            if (input.cohortId !== undefined || input.expectedVersion !== undefined) {
              ctx.addIssue({
                code: "custom",
                message: "Supply either a session cohort or a pairing source, not both.",
                path: ["pairingId"],
              });
            }
            if (input.kind !== "EXTRA") {
              ctx.addIssue({
                code: "custom",
                message: "Pairing-backed proposals apply only to extra sessions.",
                path: ["kind"],
              });
            }
            if (input.suggestionId || input.pausedOnly) {
              ctx.addIssue({
                code: "custom",
                message: "Pairing-backed extra proposals cannot include cohort exception options.",
                path: ["pairingId"],
              });
            }
          } else {
            if (!input.cohortId || input.expectedVersion === undefined) {
              ctx.addIssue({
                code: "custom",
                message: "Select a dated session or active pairing.",
                path: ["cohortId"],
              });
            }
            if (input.expectedTuteeIds !== undefined) {
              ctx.addIssue({
                code: "custom",
                message: "Expected roster checks apply only to pairing-backed extra proposals.",
                path: ["expectedTuteeIds"],
              });
            }
          }
        }),
    )
    .mutation(({ ctx, input }) =>
      proposeSession(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
  proposeCancellation: activeTutorProcedure
    .input(
      versioned.extend({
        cohortId: z.string().min(1),
        scope: z.enum(["ONE", "ALL"]),
        tuteeId: z.string().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      proposeSessionCancellation(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
  respond: protectedProcedure
    .input(
      requestInput.extend({
        offerId: z.string().min(1),
        decision: z.enum(["ACCEPT", "REJECT"]),
        alternative: planningTimeInput.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      respondSession(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
  requestSplit: protectedProcedure
    .input(requestInput)
    .mutation(({ ctx, input }) =>
      requestSeparateSession(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
  formalizeSplit: activeTutorProcedure
    .input(
      requestInput.extend({
        childOffers: z
          .record(entityId, planningTimeInput)
          .refine(
            (rec) => Object.keys(rec).length <= MAX_SPLIT_CHILD_OFFERS,
            `At most ${MAX_SPLIT_CHILD_OFFERS} child offers may be provided.`,
          )
          .optional(),
        cancel: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      formalizeSeparateSessions(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
  applyNewSchedule: activeTutorProcedure
    .input(versioned.extend({ cohortId: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      applyNewSessionSchedule(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
  tuteeExcuseSummary: protectedProcedure
    .input(z.object({ cohortId: z.string().min(1).max(128).optional() }).optional())
    .query(({ ctx, input }) =>
      readTuteeExcuseSummary(ctx.db, { id: ctx.session.user.id }, input),
    ),
  excuseTuteeSession: protectedProcedure
    .input(
      z.object({
        cohortId: z.string().min(1),
        reason: z.string().trim().min(1).max(500),
        expectedCohortVersion: z.number().int().positive(),
        expectedExcuseVersion: z.number().int().positive().nullable(),
      }),
    )
    .mutation(({ ctx, input }) =>
      excuseTuteeSession(ctx.db, { id: ctx.session.user.id }, input),
    ),
  cancelTuteeSessionExcuse: protectedProcedure
    .input(
      z.object({
        cohortId: z.string().min(1),
        expectedCohortVersion: z.number().int().positive(),
        expectedExcuseVersion: z.number().int().positive(),
      }),
    )
    .mutation(({ ctx, input }) =>
      cancelTuteeSessionExcuse(ctx.db, { id: ctx.session.user.id }, input),
    ),
  reviewTuteeSessionExcuse: activeTutorProcedure
    .input(
      z.object({
        excuseId: z.string().min(1),
        decision: z.enum(["APPROVE", "REJECT"]),
        note: z.string().trim().max(500).optional(),
        expectedVersion: z.number().int().positive(),
        expectedCohortVersion: z.number().int().positive(),
      }),
    )
    .mutation(({ ctx, input }) =>
      reviewTuteeSessionExcuse(
        ctx.db,
        { id: ctx.session.user.id, tutorId: ctx.session.tutorId },
        input,
      ),
    ),
});

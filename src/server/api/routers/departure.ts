import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createTRPCRouter, protectedProcedure, adminOnlyProcedure } from "../trpc";
import { departureChange } from "~/lib/school-departure";
import { changeSchoolDeparture } from "~/server/school-departure";
import { queueProposal } from "~/server/approvals";
import { portalAccess } from "~/lib/portal-access";
import { rateLimit } from "~/server/rate-limit";

export const DEPARTURE_REQUEST_RATE_LIMIT = {
  max: 5,
  windowMs: 15 * 60_000,
} as const;

export const departureRouter = createTRPCRouter({
  state: protectedProcedure
    .input(z.object({ userId: z.string().optional() }).default({}))
    .query(async ({ ctx, input }) => {
      const userId = input.userId ?? ctx.session.user.id;
      if (
        userId !== ctx.session.user.id &&
        !["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role)
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      const user = await ctx.db.user.findUniqueOrThrow({
        where: { id: userId },
        include: {
          schoolDeparture: true,
          departureEvents: { orderBy: { revision: "desc" }, take: 20 },
        },
      });
      return {
        retired: !!user.mergedIntoId || !!user.recoveryVoidedAt,
        departure: user.schoolDeparture,
        events: user.departureEvents,
        access: portalAccess(user),
        role: ctx.session.role,
        retained: {
          role: user.role,
          crew: !!user.crewStatus,
          translator: user.canTranslate,
        },
      };
    }),
  request: protectedProcedure
    .input(departureChange.omit({ userId: true }))
    .mutation(async ({ ctx, input }) => {
      // Standalone external viewers are not school participants and cannot queue departure reviews.
      if (ctx.session.role === "VIEWER")
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Viewer accounts cannot submit school departure requests.",
        });
      // Students can request a factual departure/return, not undo a staff access revocation.
      if (["REVOKE", "RESTORE"].includes(input.action))
        throw new TRPCError({ code: "FORBIDDEN" });
      const limit = rateLimit(
        `departure:request:${ctx.session.user.id}`,
        DEPARTURE_REQUEST_RATE_LIMIT,
      );
      if (!limit.ok)
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many departure requests. Try again later.",
        });
      return queueProposal(ctx.session, "departure.setState", {
        ...input,
        userId: ctx.session.user.id,
      });
    }),
  setState: adminOnlyProcedure
    .input(departureChange)
    .mutation(({ ctx, input }) =>
      changeSchoolDeparture(ctx.db, input, ctx.session.user.id),
    ),
});

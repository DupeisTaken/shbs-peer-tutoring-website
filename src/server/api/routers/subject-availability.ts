import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  createTRPCRouter,
  adminProcedure,
  activeTutorProcedure,
  tutorProcedure,
} from "~/server/api/trpc";
import { subjectOrderBy } from "~/lib/course-catalogue";
import { recordSubjectWillingness } from "~/server/subject-willingness";
import { tutorSubjectRows } from "~/lib/subject-availability";
import { inTransaction } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";

const willingnessInput = z.object({
  subjectId: z.string().min(1),
  willing: z.boolean(),
});

/** Staff subject records are usable even when the optional interview module is off. */
export const subjectAvailabilityRouter = createTRPCRouter({
  options: adminProcedure.query(async ({ ctx }) => {
    const [
      tutors,
      subjects,
      qualifications,
      grants,
      willingness,
      pendingRequests,
    ] = await Promise.all([
      ctx.db.tutor.findMany({
        select: {
          id: true,
          englishName: true,
          // The authorized current handle supplies a UI fallback for optional names.
          username: true,
          status: true,
          user: { select: { tutorAccessRevoked: true } },
        },
        orderBy: [{ englishName: "asc" }, { id: "asc" }],
      }),
      ctx.db.subject.findMany({
        select: {
          id: true,
          name: true,
          active: true,
          groupId: true,
          group: { select: { name: true } },
          level: { select: { name: true, active: true } },
        },
        orderBy: [...subjectOrderBy],
      }),
      ctx.db.tutorQualification.findMany(),
      // Stored provenance is authoritative; never recalculate from today's level ranks.
      ctx.db.qualificationGrant.findMany({
        where: { qualification: { status: "APPROVED" } },
      }),
      ctx.db.tutorSubjectWillingness.findMany(),
      ctx.db.tutorApplication.findMany({
        where: {
          type: { not: "INITIAL" },
          status: { in: ["PENDING", "INTERVIEW"] },
        },
        select: { requestedTutorId: true, requestedSubjectId: true },
      }),
    ]);
    return {
      tutors,
      subjects,
      qualifications,
      grants,
      willingness,
      pendingRequests,
    };
  }),
  setWillingness: adminProcedure
    .input(willingnessInput.extend({ tutorId: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      recordSubjectWillingness(ctx.db, input, ctx.session.user.id),
    ),
  mine: tutorProcedure.query(({ ctx }) =>
    ctx.db.tutorSubjectWillingness.findMany({
      where: { tutorId: ctx.session.tutorId },
      orderBy: { subjectId: "asc" },
    }),
  ),
  // Load the catalogue only when the editor opens. Every private record is self-scoped.
  mySubjects: tutorProcedure.query(async ({ ctx }) => {
    const tutorId = ctx.session.tutorId;
    const [tutor, subjects, qualifications, grants, willingness] =
      await Promise.all([
        ctx.db.tutor.findUnique({
          where: { id: tutorId },
          select: { status: true },
        }),
        ctx.db.subject.findMany({
          select: {
            id: true,
            name: true,
            active: true,
            groupId: true,
            group: { select: { name: true } },
            level: { select: { name: true, active: true } },
          },
          orderBy: [...subjectOrderBy],
        }),
        ctx.db.tutorQualification.findMany({ where: { tutorId } }),
        ctx.db.qualificationGrant.findMany({
          where: { tutorId, qualification: { status: "APPROVED" } },
        }),
        ctx.db.tutorSubjectWillingness.findMany({ where: { tutorId } }),
      ]);
    return {
      canEdit: tutor?.status === "ACTIVE",
      // Only saved approved grants belong in the tutor editor, including inherited grants.
      // Staff retain the complete catalogue; hiding old intent here never deletes it.
      rows: tutorSubjectRows(
        tutorId,
        subjects,
        qualifications,
        grants,
        willingness,
      ).filter((row) => row.qualified),
    };
  }),
  // tutorId is derived from the fresh authorized session, never accepted from the caller.
  setMine: activeTutorProcedure
    .input(willingnessInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: username-namespace -> User FOR SHARE -> policy:tutor-policy
        // -> course-catalogue -> subject-willingness:* (inside recordSubjectWillingness).
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const account = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            role: true,
            name: true,
            username: true,
            tutorId: true,
            tutorAccessRevoked: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            schoolDeparture: { select: { reason: true } },
            tutor: { select: { status: true } },
          },
        });
        if (
          !account ||
          account.role === "VIEWER" ||
          account.tutorId !== ctx.session.tutorId ||
          account.tutorAccessRevoked ||
          account.suspendedAt ||
          account.mergedIntoId ||
          account.recoveryVoidedAt ||
          account.schoolDeparture?.reason ||
          account.tutor?.status !== "ACTIVE"
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This action requires an active tutor account.",
          });
        }
        await lockPolicy(tx, "tutor-policy");
        await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
        return recordSubjectWillingness(
          tx,
          { ...input, tutorId: ctx.session.tutorId },
          ctx.session.user.id,
          {
            verifiedSelfService: {
              userName: account.name ?? account.username ?? null,
              role: account.role,
            },
          },
        );
      }),
    ),
});

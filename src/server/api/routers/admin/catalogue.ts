import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { courseImportInput } from "~/lib/course-import";
import {
  activeManagementActor,
  cuid,
} from "~/server/admin/management-helpers";
import { adminProcedure, viewerProcedure } from "~/server/api/trpc";
import { lockUsernameNamespace } from "~/server/auth/username";
import { staleConflict } from "~/server/concurrency";
import {
  courseGroupInput,
  reorderCatalogue,
  saveCourseGroup,
  writeVariant,
} from "~/server/course-catalogue";
import { courseChoices } from "~/server/course-choices";
import { importCourseGroups } from "~/server/course-import";
import {
  findDatabaseErrorCode,
  isUniqueConstraintError,
} from "~/server/pg-errors";
import { lockCatalogue } from "~/server/qualifications";
import { inTransaction } from "~/server/transactions";

export const adminCatalogueProcedures = {
  subjects: viewerProcedure.query(({ ctx }) => courseChoices(ctx.db)),

  /** Concrete approved eligibility; consumers must not infer it from application intents. */
  subjectEligibility: viewerProcedure.query(({ ctx }) =>
    ctx.db.qualificationGrant.findMany({
      where: { qualification: { status: "APPROVED" } },
      distinct: ["tutorId", "subjectId"],
      select: { tutorId: true, subjectId: true },
    }),
  ),

  courseGroups: viewerProcedure.query(({ ctx }) =>
    ctx.db.courseGroup.findMany({
      orderBy: [{ rank: "asc" }, { id: "asc" }],
      include: {
        subjects: {
          include: { level: true },
          orderBy: [
            { level: { rank: "asc" } },
            { level: { id: "asc" } },
            { id: "asc" },
          ],
        },
      },
    }),
  ),

  saveCourseGroup: adminProcedure
    .input(courseGroupInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Direct adminProcedure (trpc.ts) and approval.decide replay (approval.ts)
        // already hold username-namespace and User FOR SHARE before course-catalogue;
        // avoid double-bumping UsernameNamespaceGuard (#1186) while re-checking live authority.
        if (!ctx.catalogueActorPrelocked) {
          await lockUsernameNamespace(tx);
        }
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: ctx.catalogueActorPrelocked,
        });
        return saveCourseGroup(tx, input);
      }),
    ),

  reorderCatalogue: adminProcedure
    .input(
      z.object({
        kind: z.enum(["levels", "groups"]),
        ids: z.array(cuid).max(500),
        expectedIds: z.array(cuid).max(500).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        return reorderCatalogue(tx, input.kind, input.ids, input.expectedIds);
      }),
    ),

  subjectLevels: viewerProcedure.query(({ ctx }) =>
    ctx.db.subjectLevel.findMany({
      orderBy: [{ rank: "asc" }, { id: "asc" }],
    }),
  ),

  createSubjectLevel: adminProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(60),
        prefix: z.string().trim().max(60).optional(),
        rank: z.number().int().min(-100_000).max(100_000).default(0),
        apScored: z.boolean().default(false),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        try {
          return await tx.subjectLevel.create({
            data: {
              ...input,
              prefix:
                input.prefix ??
                (input.name.toLowerCase() === "standard" ? "" : input.name),
            },
          });
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "A subject level with that name already exists.",
              cause: error,
            });
          }
          throw error;
        }
      }),
    ),

  updateSubjectLevel: adminProcedure
    .input(
      z.object({
        id: cuid,
        name: z.string().trim().min(1).max(60).optional(),
        prefix: z.string().trim().max(60).optional(),
        rank: z.number().int().min(-100_000).max(100_000).optional(),
        apScored: z.boolean().optional(),
        active: z.boolean().optional(),
        expectedLevel: z
          .object({
            name: z.string(),
            prefix: z.string(),
            rank: z.number().int(),
            apScored: z.boolean(),
            active: z.boolean(),
          })
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Direct adminProcedure (trpc.ts) and approval.decide replay (approval.ts)
        // already hold username-namespace and User FOR SHARE before course-catalogue.
        if (!ctx.catalogueActorPrelocked) {
          await lockUsernameNamespace(tx);
        }
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: ctx.catalogueActorPrelocked,
        });
        await lockCatalogue(tx);
        const { id, expectedLevel, ...data } = input;
        const current = await tx.subjectLevel.findUnique({
          where: { id },
          select: {
            name: true,
            prefix: true,
            rank: true,
            apScored: true,
            active: true,
          },
        });
        if (!current) {
          if (expectedLevel) {
            staleConflict();
          }
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Subject level not found.",
          });
        }
        if (
          expectedLevel &&
          (current.name !== expectedLevel.name ||
            current.prefix !== expectedLevel.prefix ||
            current.rank !== expectedLevel.rank ||
            current.apScored !== expectedLevel.apScored ||
            current.active !== expectedLevel.active)
        ) {
          staleConflict();
        }
        const level = await (async () => {
          try {
            return await tx.subjectLevel.update({ where: { id }, data });
          } catch (error) {
            if (isUniqueConstraintError(error)) {
              throw new TRPCError({
                code: "CONFLICT",
                message: "A subject level with that name already exists.",
                cause: error,
              });
            }
            if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
              throw new TRPCError({
                code: "NOT_FOUND",
                message: "Subject level not found.",
                cause: error,
              });
            }
            throw error;
          }
        })();
        if (input.prefix !== undefined) {
          const variants = await tx.subject.findMany({
            where: { levelId: id },
          });
          for (const variant of variants)
            await writeVariant(tx, {
              id: variant.id,
              baseName: variant.baseName || variant.name,
              levelId: id,
              active: variant.active,
            });
        }
        return level;
      }),
    ),

  deleteSubjectLevel: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        const existing = await tx.subjectLevel.findUnique({
          where: { id: input.id },
          select: { id: true },
        });
        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Subject level not found.",
          });
        }
        if (await tx.subject.count({ where: { levelId: input.id } }))
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This level has subject variants. Retain it to preserve their meaning.",
          });
        return tx.subjectLevel.delete({ where: { id: input.id } });
      }),
    ),

  // Compatibility endpoints keep base-name semantics and the same transactional invariants.
  createSubject: adminProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(120),
        levelId: cuid.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const group = await saveCourseGroup(tx, {
          name: input.name,
          offerings: [{ baseName: input.name, levelId: input.levelId ?? null }],
        });
        return tx.subject.findFirstOrThrow({ where: { groupId: group.id } });
      }),
    ),

  updateSubject: adminProcedure
    .input(
      z.object({
        id: cuid,
        name: z.string().trim().min(1).max(160),
        levelId: cuid.nullable().optional(),
        active: z.boolean(),
        expectedSubject: z
          .object({
            name: z.string(),
            levelId: z.string().nullable(),
            active: z.boolean(),
          })
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Direct adminProcedure (trpc.ts) and approval.decide replay (approval.ts)
        // already hold username-namespace and User FOR SHARE before course-catalogue.
        if (!ctx.catalogueActorPrelocked) {
          await lockUsernameNamespace(tx);
        }
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: ctx.catalogueActorPrelocked,
        });
        await lockCatalogue(tx);
        const before = await tx.subject.findUnique({
          where: { id: input.id },
        });
        if (!before) {
          if (input.expectedSubject) {
            staleConflict();
          }
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Subject not found.",
          });
        }
        if (
          input.expectedSubject &&
          (before.name !== input.expectedSubject.name ||
            before.levelId !== input.expectedSubject.levelId ||
            before.active !== input.expectedSubject.active)
        ) {
          staleConflict();
        }
        return writeVariant(tx, {
          id: input.id,
          baseName: input.name,
          levelId:
            input.levelId === undefined ? before.levelId : input.levelId,
          active: input.active,
        });
      }),
    ),

  // Archive instead of deleting: surveys and historical scalar references must remain resolvable.
  deleteSubject: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        const existing = await tx.subject.findUnique({
          where: { id: input.id },
          select: { id: true },
        });
        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Subject not found.",
          });
        }
        return tx.subject.update({
          where: { id: input.id },
          data: { active: false },
        });
      }),
    ),

  batchUpdateSubjects: adminProcedure
    .input(
      z.object({
        ids: z.array(cuid).min(1).max(500),
        levelId: cuid.nullable().optional(),
        active: z.boolean().optional(),
        expectedSubjects: z
          .array(
            z.object({
              id: z.string().min(1),
              levelId: z.string().nullable(),
              active: z.boolean(),
            }),
          )
          .max(500)
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Direct adminProcedure (trpc.ts) and approval.decide replay (approval.ts)
        // already hold username-namespace and User FOR SHARE before course-catalogue.
        if (!ctx.catalogueActorPrelocked) {
          await lockUsernameNamespace(tx);
        }
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: ctx.catalogueActorPrelocked,
        });
        await lockCatalogue(tx);
        const uniqueIds = [...new Set(input.ids)];
        const variants = await tx.subject.findMany({
          where: { id: { in: uniqueIds } },
        });
        if (input.expectedSubjects) {
          const expectedById = new Map(
            input.expectedSubjects.map((row) => [row.id, row]),
          );
          if (
            expectedById.size !== input.expectedSubjects.length ||
            expectedById.size !== uniqueIds.length ||
            uniqueIds.some((id) => !expectedById.has(id)) ||
            variants.length !== uniqueIds.length
          ) {
            staleConflict();
          }
          for (const variant of variants) {
            const expected = expectedById.get(variant.id);
            if (!expected) {
              staleConflict();
            }
            if (
              variant.levelId !== expected.levelId ||
              variant.active !== expected.active
            ) {
              staleConflict();
            }
          }
        }
        for (const variant of variants)
          await writeVariant(tx, {
            id: variant.id,
            baseName: variant.baseName || variant.name,
            levelId:
              input.levelId === undefined ? variant.levelId : input.levelId,
            active: input.active ?? variant.active,
          });
        return { count: variants.length };
      }),
    ),

  importCourseGroups: adminProcedure
    .input(courseImportInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        return importCourseGroups(tx, input);
      }),
    ),

  importSubjects: adminProcedure
    .input(
      z.object({
        subjects: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(120),
              level: z.string().trim().max(60).optional(),
            }),
          )
          .min(1)
          .max(500),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        const levels = await tx.subjectLevel.findMany();
        let created = 0;
        for (const row of input.subjects) {
          const level = row.level
            ? levels.find(
                (l) => l.name.toLowerCase() === row.level!.toLowerCase(),
              )
            : null;
          if (row.level && !level)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Unknown level: ${row.level}`,
            });
          const name = [level?.prefix, row.name].filter(Boolean).join(" ");
          if (await tx.subject.count({ where: { name } })) continue;
          await saveCourseGroup(tx, {
            name: row.name,
            offerings: [{ baseName: row.name, levelId: level?.id ?? null }],
          });
          created++;
        }
        return { created, received: input.subjects.length };
      }),
    ),
};

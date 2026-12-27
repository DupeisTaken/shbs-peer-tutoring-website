import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { courseName } from "~/lib/course-catalogue";
import { staleConflict } from "~/server/concurrency";
import { lockCatalogue } from "~/server/qualifications";
import { isUniqueConstraintError } from "~/server/pg-errors";
import type { TransactionDb } from "~/server/transactions";

const noNullByte = (value: string) => !value.includes("\u0000");

export const expectedCourseGroupSchema = z.object({
  name: z.string().max(120),
  subjects: z
    .array(
      z.object({
        subjectId: z.string().min(1).max(128),
        baseName: z.string().max(160),
        levelId: z.string().max(128).nullable(),
        active: z.boolean(),
      }),
    )
    .max(100),
});

export const courseGroupInput = z
  .object({
    id: z.string().min(1).max(128).optional(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine(noNullByte, "Course group name cannot contain NUL characters."),
    offerings: z
      .array(
        z.object({
          subjectId: z.string().min(1).max(128).optional(),
          levelId: z.string().min(1).max(128).nullable(),
          baseName: z
            .string()
            .trim()
            .min(1)
            .max(160)
            .refine(noNullByte, "Course name cannot contain NUL characters."),
        }),
      )
      .min(1)
      .max(100),
    expectedGroup: expectedCourseGroupSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.id) {
      for (const [index, offering] of value.offerings.entries()) {
        if (offering.subjectId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["offerings", index, "subjectId"],
            message:
              "Cannot reference an existing subject when creating a new course group.",
          });
        }
      }
    }
  });

export async function assertCourseGroupCas(
  tx: TransactionDb,
  id: string,
  expectedGroup: z.infer<typeof expectedCourseGroupSchema>,
) {
  const currentGroup = await tx.courseGroup.findUnique({
    where: { id },
    select: { id: true, name: true },
  });
  if (currentGroup?.name !== expectedGroup.name) {
    staleConflict();
  }
  const currentSubjects = await tx.subject.findMany({
    where: { groupId: id },
    select: {
      id: true,
      name: true,
      baseName: true,
      levelId: true,
      active: true,
    },
    orderBy: { id: "asc" },
  });
  const expectedById = new Map(
    expectedGroup.subjects.map((subject) => [subject.subjectId, subject]),
  );
  if (
    expectedById.size !== expectedGroup.subjects.length ||
    currentSubjects.length !== expectedById.size
  ) {
    staleConflict();
  }
  for (const subject of currentSubjects) {
    const expected = expectedById.get(subject.id);
    if (
      expected?.baseName !== (subject.baseName || subject.name) ||
      expected.levelId !== subject.levelId ||
      expected.active !== subject.active
    ) {
      staleConflict();
    }
  }
  return currentSubjects;
}

/** Names in legacy pairings are synchronized in the same transaction as the variant. */
export async function writeVariant(
  tx: TransactionDb,
  input: {
    id?: string;
    groupId?: string;
    baseName: string;
    levelId: string | null;
    active: boolean;
  },
) {
  const before = input.id
    ? await tx.subject.findUnique({ where: { id: input.id } })
    : null;
  if (input.id && !before) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Subject not found.",
    });
  }
  const level = input.levelId
    ? await tx.subjectLevel.findUnique({ where: { id: input.levelId } })
    : null;
  if (input.levelId && !level) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Subject level not found.",
    });
  }
  if (
    before &&
    before.levelId !== input.levelId &&
    (await tx.qualificationGrant.count({ where: { subjectId: before.id } }))
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This variant has recorded grants. Add a new level variant instead.",
    });
  const name = courseName(input.baseName, level?.prefix ?? "");
  if (before && before.name !== name)
    await tx.pairing.updateMany({
      where: { subject: before.name },
      data: { subject: name },
    });
  const data = {
    name,
    baseName: input.baseName,
    levelId: input.levelId,
    active: input.active,
    ...(input.groupId ? { groupId: input.groupId } : {}),
  };
  try {
    return before
      ? await tx.subject.update({ where: { id: before.id }, data })
      : await tx.subject.create({ data });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "A subject with that name already exists.",
        cause: error,
      });
    }
    throw error;
  }
}

/** Callers must acquire `lockUsernameNamespace` and verify the live management actor before entering `lockCatalogue`. */
export async function saveCourseGroup(
  tx: TransactionDb,
  input: z.infer<typeof courseGroupInput>,
) {
  await lockCatalogue(tx);
  if (!input.id && input.offerings.some((o) => o.subjectId)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Cannot reference an existing subject when creating a new course group.",
    });
  }
  if (input.id && input.expectedGroup) {
    await assertCourseGroupCas(tx, input.id, input.expectedGroup);
  } else if (input.id) {
    const existingGroup = await tx.courseGroup.findUnique({
      where: { id: input.id },
      select: { id: true },
    });
    if (!existingGroup) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Course group not found.",
      });
    }
  }
  if (
    new Set(input.offerings.map((o) => o.levelId)).size !==
      input.offerings.length ||
    new Set(input.offerings.flatMap((o) => (o.subjectId ? [o.subjectId] : [])))
      .size !== input.offerings.filter((o) => o.subjectId).length
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose each level and existing variant only once.",
    });
  const maxRank =
    (await tx.courseGroup.aggregate({ _max: { rank: true } }))._max.rank ?? -1;
  let group;
  try {
    group = input.id
      ? await tx.courseGroup.update({
          where: { id: input.id },
          data: { name: input.name },
        })
      : await tx.courseGroup.create({
          data: { name: input.name, rank: maxRank + 1 },
        });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "A course group with that name already exists.",
        cause: error,
      });
    }
    throw error;
  }
  const previous = await tx.subject.findMany({ where: { groupId: group.id } });
  const retained: string[] = [];
  for (const offering of input.offerings) {
    // Re-enable an archived level in place, retaining every reference and grant ID.
    const existing =
      offering.subjectId ??
      previous.find((s) => s.levelId === offering.levelId)?.id;
    const variant = await writeVariant(tx, {
      id: existing,
      groupId: group.id,
      baseName: offering.baseName,
      levelId: offering.levelId,
      active: true,
    });
    retained.push(variant.id);
  }
  await tx.subject.updateMany({
    where: { groupId: group.id, id: { notIn: retained } },
    data: { active: false },
  });
  return group;
}

/** Callers must acquire `lockUsernameNamespace` and verify the live management actor before entering `lockCatalogue`. */
export async function reorderCatalogue(
  tx: TransactionDb,
  kind: "levels" | "groups",
  ids: string[],
  expectedIds?: string[],
) {
  await lockCatalogue(tx);
  const rows =
    kind === "levels"
      ? await tx.subjectLevel.findMany({
          orderBy: [{ rank: "asc" }, { id: "asc" }],
        })
      : await tx.courseGroup.findMany({
          orderBy: [{ rank: "asc" }, { id: "asc" }],
        });
  const currentIds = rows.map((row) => row.id);
  if (
    expectedIds &&
    (expectedIds.length !== currentIds.length ||
      currentIds.some((id, index) => id !== expectedIds[index]))
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: "The catalogue changed. Refresh before reordering.",
    });
  if (
    ids.length !== rows.length ||
    new Set(ids).size !== rows.length ||
    rows.some((row) => !ids.includes(row.id))
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: "The catalogue changed. Refresh before reordering.",
    });
  for (const [rank, id] of ids.entries()) {
    if (kind === "levels")
      await tx.subjectLevel.update({ where: { id }, data: { rank } });
    else await tx.courseGroup.update({ where: { id }, data: { rank } });
  }
  return { ok: true };
}

import { z } from "zod";

// The proposal parser and direct writes share the same range rules. Keeping the
// refinement in the schema rejects invalid requests before they enter review.
const period = {
  dayOfWeek: z.number().int().min(1).max(7),
  startMin: z.number().int().min(0).max(1439),
  endMin: z.number().int().min(1).max(1440),
  reason: z.string().trim().max(200).optional(),
};
const ordered = (value: { startMin: number; endMin: number }) =>
  value.endMin > value.startMin;
const rangeError = { message: "End must be after start.", path: ["endMin"] };

export const expectedRoomBlockSchema = z.object({
  dayOfWeek: z.number().int().min(1).max(7),
  startMin: z.number().int().min(0).max(1439),
  endMin: z.number().int().min(1).max(1440),
  reason: z.string().nullable(),
});

export const createRoomBlockSchema = z
  .object({ roomId: z.string().min(1), ...period })
  .refine(ordered, rangeError);
export const updateRoomBlockSchema = z
  .object({
    id: z.string().min(1),
    ...period,
    expectedBlock: expectedRoomBlockSchema.optional(),
  })
  .refine(ordered, rangeError);
export const removeRoomBlockSchema = z.object({ id: z.string().min(1) });
export const batchCreateRoomBlocksSchema = z
  .object({
    roomIds: z.array(z.string().min(1)).min(1).max(200),
    daysOfWeek: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    startMin: period.startMin,
    endMin: period.endMin,
    reason: period.reason,
  })
  .refine(ordered, rangeError)
  .refine(
    (value) => new Set(value.roomIds).size === value.roomIds.length,
    { message: "Duplicate rooms are not allowed.", path: ["roomIds"] },
  )
  .refine(
    (value) => new Set(value.daysOfWeek).size === value.daysOfWeek.length,
    { message: "Duplicate days are not allowed.", path: ["daysOfWeek"] },
  );
export const batchRemoveRoomBlocksSchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(500),
  })
  .refine(
    (value) => new Set(value.ids).size === value.ids.length,
    { message: "Duplicate blocked periods are not allowed.", path: ["ids"] },
  );
export const batchUpdateRoomBlocksSchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(500),
    roomIds: z.array(z.string().min(1)).min(1).max(200),
    daysOfWeek: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    startMin: period.startMin,
    endMin: period.endMin,
    reason: period.reason,
  })
  .refine(ordered, rangeError)
  .refine(
    (value) => new Set(value.ids).size === value.ids.length,
    { message: "Duplicate blocked periods are not allowed.", path: ["ids"] },
  )
  .refine(
    (value) => new Set(value.roomIds).size === value.roomIds.length,
    { message: "Duplicate rooms are not allowed.", path: ["roomIds"] },
  )
  .refine(
    (value) => new Set(value.daysOfWeek).size === value.daysOfWeek.length,
    { message: "Duplicate days are not allowed.", path: ["daysOfWeek"] },
  );
export const updateRoomAvailabilitySchema = z.object({
  roomId: z.string().min(1),
  restrictToAllowedSlots: z.boolean(),
  allowedSlotIds: z.array(z.string().min(1)).max(500),
});

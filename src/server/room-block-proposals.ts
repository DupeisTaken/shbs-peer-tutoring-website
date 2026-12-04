import {
  createRoomBlockSchema,
  updateRoomBlockSchema,
  removeRoomBlockSchema,
  batchCreateRoomBlocksSchema,
  batchUpdateRoomBlocksSchema,
  batchRemoveRoomBlocksSchema,
  updateRoomAvailabilitySchema,
} from "~/lib/room-blocks";
import {
  assertRoomAvailabilityChangeAllowed,
  assertRoomBlackoutAvailable,
  roomBlockForWrite,
} from "./room-bookings";
import type { TransactionDb } from "./transactions";

/** Requests must be feasible when submitted, but never reserve a room. The
 * actual mutation checks again in the approval transaction before applying it. */
export async function validateRoomBlockProposal(
  db: TransactionDb,
  operation: string,
  value: unknown,
) {
  if (operation === "admin.createRoomUnavailability") {
    await assertRoomBlackoutAvailable(db, createRoomBlockSchema.parse(value));
  } else if (operation === "admin.updateRoomUnavailability") {
    const input = updateRoomBlockSchema.parse(value);
    const block = await roomBlockForWrite(db, input.id);
    await assertRoomBlackoutAvailable(db, {
      ...input,
      roomId: block.roomId,
      excludeBlockId: block.id,
    });
  } else if (operation === "admin.deleteRoomUnavailability") {
    await roomBlockForWrite(db, removeRoomBlockSchema.parse(value).id);
  } else if (operation === "admin.batchCreateRoomUnavailabilities") {
    const input = batchCreateRoomBlocksSchema.parse(value);
    for (const roomId of input.roomIds) {
      for (const dayOfWeek of input.daysOfWeek) {
        await assertRoomBlackoutAvailable(db, {
          roomId,
          dayOfWeek,
          startMin: input.startMin,
          endMin: input.endMin,
        });
      }
    }
  } else if (operation === "admin.batchUpdateRoomUnavailabilities") {
    const input = batchUpdateRoomBlocksSchema.parse(value);
    for (const id of input.ids) {
      await roomBlockForWrite(db, id);
    }
    for (const roomId of input.roomIds) {
      for (const dayOfWeek of input.daysOfWeek) {
        await assertRoomBlackoutAvailable(db, {
          roomId,
          dayOfWeek,
          startMin: input.startMin,
          endMin: input.endMin,
          excludeBlockIds: input.ids,
        });
      }
    }
  } else if (operation === "admin.batchDeleteRoomUnavailabilities") {
    const input = batchRemoveRoomBlocksSchema.parse(value);
    for (const id of input.ids) {
      await roomBlockForWrite(db, id);
    }
  } else if (operation === "admin.updateRoomAvailability") {
    await assertRoomAvailabilityChangeAllowed(
      db,
      updateRoomAvailabilitySchema.parse(value),
    );
  }
}

import type { TransactionDb } from "~/server/transactions";
import { lockCatalogue } from "~/server/qualifications";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import { lockSessionPlanning } from "~/server/session-planning";

export async function lockCorrectionAssignments(tx: TransactionDb) {
  await lockCatalogue(tx);
  await lockPlannedRoomSchedule(tx);
  await lockSessionPlanning(tx);
}

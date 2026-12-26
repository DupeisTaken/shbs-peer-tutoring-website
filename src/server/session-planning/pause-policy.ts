import { type TutoringPauseRange, isRegularTutoringPaused } from "~/lib/tutoring-policy";
import type { TransactionDb } from "~/server/transactions";


export const affirmativeAcceptance = new Set(["AUTHOR", "MATCHED", "EXPLICIT"]);


/** Room assignments are non-binding: a room deleted between offer creation and
 * acceptance/split falls back to roomId = null without invalidating explicit consent. */
export async function nonBindingRoomMatches(
  tx: TransactionDb,
  offer: { roomId: string | null; online: boolean },
  target: { roomId: string | null; online: boolean },
): Promise<boolean> {
  if (offer.online !== target.online) return false;
  if (offer.roomId === target.roomId) return true;
  if (
    offer.online ||
    target.roomId !== null ||
    offer.roomId === null ||
    typeof tx.room?.findUnique !== "function"
  ) {
    return false;
  }
  return !(await tx.room.findUnique({
    where: { id: offer.roomId },
    select: { id: true },
  }));
}


export async function pauseRanges(tx: TransactionDb) {
  return tx.programCalendarDay.findMany({ where: { active: true, schedulingEffect: "PAUSE_REGULAR" } });
}


export function tutoringPauseNoticeRange(date: string, ranges: readonly TutoringPauseRange[]) {
  // Every matching interval contains this date, so its union is contiguous.
  const applicable = ranges.filter((range) => range.active !== false &&
    range.schedulingEffect === "PAUSE_REGULAR" && range.date <= date && range.endDate >= date);
  if (!applicable.length) return undefined;
  return {
    pauseStartDate: applicable.map((range) => range.date).sort()[0]!,
    pauseEndDate: applicable.map((range) => range.endDate).sort().at(-1)!,
  };
}


export async function offerRequiresExplicitAgreement(tx: TransactionDb, offer: { id: string; date: string }) {
  if (isRegularTutoringPaused(offer.date, await pauseRanges(tx))) return true;
  // Once transport may have delivered explicit-only terms, every completion
  // and decision for that exact offer must honor them, even after policy reset.
  return !!(await tx.sessionNotice.count({ where: { offerId: offer.id, attemptStartedAt: { not: null },
    context: { path: ["requiresExplicitAcceptance"], equals: true },
  } }));
}

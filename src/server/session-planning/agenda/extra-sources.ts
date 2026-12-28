import type { Prisma } from "../../../../generated/prisma";
import {
  eligibleExtraPairingDefaultDate,
  DEFAULT_EXTRA_START_MIN,
  plannedWindow,
  addPlanningDays,
} from "~/lib/session-planning";
import { termDateKey } from "~/lib/period-end-date";
import { pairingEntries } from "~/lib/pairing-groups";
import type { TransactionDb } from "~/server/transactions";
import { supersededPairingIds } from "~/server/participant-execution";
import type { extraPairingInclude } from "../core";
import type { SessionRefreshSchedule } from "../refresh-boundary";
import type { RecurringSchedule } from "../schedule-calc";

export type ExtraPairingSourceRow = Prisma.PairingGetPayload<{
  include: typeof extraPairingInclude;
}>;

export type ActiveExtraPairingSource = {
  id: string;
  primaryPairingId: string;
  pairingIds: string[];
  subjects: string[];
  tutees: { id: string; name: string }[];
  roomId: string | null;
  roomName: string | null;
  recurringSchedule: RecurringSchedule;
  defaultDate: string;
  defaultStartMin: number;
};

export async function resolveActiveExtraPairingSources(
  tx: TransactionDb,
  params: {
    extraPairingSources: ExtraPairingSourceRow[] | undefined;
    today: string;
    refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>;
    now: Date;
    timeZone: string;
    roomNameById: ReadonlyMap<string, string>;
  },
): Promise<ActiveExtraPairingSource[] | undefined> {
  const {
    extraPairingSources,
    today,
    refreshSchedules,
    now,
    timeZone,
    roomNameById,
  } = params;
  if (!extraPairingSources) return undefined;
  if (!extraPairingSources.length) return [];
  const superseded =
    typeof tx.pairingExecutionSuccessor?.findMany === "function"
      ? new Set(
          await supersededPairingIds(
            tx,
            extraPairingSources.map((row) => row.id),
          ),
        )
      : new Set<string>();
  const liveRows = extraPairingSources.filter(
    (row) => !superseded.has(row.id),
  );
  const result: ActiveExtraPairingSource[] = [];
  for (const entry of pairingEntries(liveRows)) {
    if (entry.groupStatus === "needsRepair") continue;
    const tuteeById = new Map<string, { id: string; name: string }>();
    for (const pairing of entry.pairings) {
      for (const member of pairing.tutees) {
        if (!tuteeById.has(member.tuteeId)) {
          tuteeById.set(member.tuteeId, {
            id: member.tuteeId,
            name: member.tutee.englishName,
          });
        }
      }
    }
    const sortedTuteeIds = [...tuteeById.keys()].sort();
    if (!sortedTuteeIds.length) continue;
    const term = entry.primary.term;
    const refresh = refreshSchedules.get(term.id);
    const termStartDate = termDateKey(term.startDate);
    const termEndDate = termDateKey(term.endDate);
    const refreshExecuteAt =
      refresh?.state === "SCHEDULED" ? refresh.executeAt : null;
    let defaultDate = eligibleExtraPairingDefaultDate({
      today,
      termStartDate,
      termEndDate,
      refreshExecuteAt,
      now,
      timeZone,
    });
    if (!defaultDate) continue;
    const defaultStartMin =
      entry.primary.scheduleConfirmed &&
      entry.primary.startMin >= 0 &&
      entry.primary.startMin <= 1395
        ? entry.primary.startMin
        : DEFAULT_EXTRA_START_MIN;
    // If today's default start clock has already passed, prefill tomorrow
    // when tomorrow still fits within the term and refresh boundary.
    if (defaultDate === today) {
      let todaySlotPassed = false;
      try {
        todaySlotPassed =
          plannedWindow(
            { date: today, startMin: defaultStartMin, online: true },
            timeZone,
          ).startsAt <= now;
      } catch {
        todaySlotPassed = false;
      }
      if (todaySlotPassed) {
        const tomorrow = addPlanningDays(today, 1);
        const nextDate = eligibleExtraPairingDefaultDate({
          today,
          termStartDate:
            termStartDate && termStartDate > tomorrow
              ? termStartDate
              : tomorrow,
          termEndDate,
          refreshExecuteAt,
          now,
          timeZone,
        });
        if (nextDate) defaultDate = nextDate;
      }
    }
    result.push({
      id: entry.id,
      primaryPairingId: entry.primary.id,
      pairingIds: entry.pairings.map((row) => row.id),
      subjects: [...new Set(entry.pairings.map((row) => row.subject))],
      tutees: sortedTuteeIds.map((id) => tuteeById.get(id)!),
      roomId: entry.primary.roomId,
      roomName: entry.primary.roomId
        ? (roomNameById.get(entry.primary.roomId) ?? null)
        : null,
      recurringSchedule: {
        dayOfWeek: entry.primary.dayOfWeek,
        startMin: entry.primary.startMin,
        endMin: entry.primary.endMin,
        scheduleConfirmed: entry.primary.scheduleConfirmed,
      },
      defaultDate,
      defaultStartMin,
    });
  }
  return result;
}

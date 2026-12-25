import { TRPCError } from "@trpc/server";
import { periodLabel } from "~/lib/period";
import {
  PERIOD_END_DATE_BEFORE_START_MESSAGE,
  PERIOD_END_DATE_CONFLICT_MESSAGE,
  parseTermDateKey,
  setPeriodEndDateInputSchema,
  termDateKey,
  type SetPeriodEndDateInput,
} from "~/lib/period-end-date";
import { programDateKey } from "~/lib/program-time";
import { recordAudit } from "~/server/audit/log";
import { assertNextRecruitmentActor } from "~/server/program/next-recruitment";
import { getProgramTimeZone } from "~/server/program/time-zone";
import {
  lockPlanningEntry,
  reconcilePendingRequestsAfterTermEnd,
} from "~/server/session-planning";
import { inTransaction, type DomainDb } from "~/server/transactions";

export type PeriodEndDateSettingsView = {
  canEdit: boolean;
  canApply: boolean;
  termId: string;
  periodName: string;
  schoolYear: string;
  quarter: string;
  quarterSystemEnabled: boolean;
  startDate: string | null;
  endDate: string | null;
  timeZone: string;
  scheduledRefreshExecuteAt: Date | null;
  scheduledRefreshDate: string | null;
};

export async function getPeriodEndDateSettings(
  db: DomainDb,
  role: string,
): Promise<PeriodEndDateSettingsView> {
  const [active, qs, timeZone] = await Promise.all([
    db.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        schoolYear: true,
        quarter: true,
        name: true,
        startDate: true,
        endDate: true,
      },
    }),
    db.programFeature.findUnique({
      where: { key: "QUARTER_SYSTEM" },
      select: { enabled: true },
    }),
    getProgramTimeZone(db),
  ]);
  if (!active) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Create an active program period first.",
    });
  }
  const scheduledRefresh = await db.scheduledProgramRefresh.findFirst({
    where: {
      sourceTermId: active.id,
      state: "SCHEDULED",
    },
    orderBy: { executeAt: "asc" },
    select: { executeAt: true },
  });
  const quarterSystemEnabled = qs?.enabled ?? true;
  const periodName = quarterSystemEnabled
    ? active.name
    : periodLabel(
        { schoolYear: active.schoolYear, quarter: active.quarter },
        true,
      );
  return {
    canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(role),
    canApply: ["HEAD", "ADMIN"].includes(role),
    termId: active.id,
    periodName,
    schoolYear: active.schoolYear,
    quarter: active.quarter,
    quarterSystemEnabled,
    startDate: termDateKey(active.startDate),
    endDate: termDateKey(active.endDate),
    timeZone,
    scheduledRefreshExecuteAt: scheduledRefresh?.executeAt ?? null,
    scheduledRefreshDate: scheduledRefresh?.executeAt
      ? programDateKey(scheduledRefresh.executeAt, timeZone)
      : null,
  };
}

export async function savePeriodEndDate(
  db: DomainDb,
  rawInput: SetPeriodEndDateInput,
  actor: { id: string; name?: string | null },
  now = new Date(),
): Promise<{
  termId: string;
  endDate: string | null;
  staleRequestsClosed: number;
  futureScheduledAfterEndDate: number;
}> {
  const input = setPeriodEndDateInputSchema.parse(rawInput);
  return inTransaction(db, async (tx) => {
    // Canonical planning lock order:
    // program:period -> username-namespace -> active planning Users (+ actor)
    // FOR SHARE -> planned-room-schedule -> session-planning.
    await lockPlanningEntry(tx, [actor.id]);
    const actorRecord = await assertNextRecruitmentActor(tx, actor.id, [
      "ADMIN",
      "HEAD",
    ]);
    const actorName =
      actorRecord.name !== undefined || actorRecord.username !== undefined
        ? (actorRecord.name ?? actorRecord.username ?? null)
        : (actor.name ?? null);
    const active = await tx.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        startDate: true,
        endDate: true,
      },
    });
    if (!active) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Create an active program period first.",
      });
    }
    if (active.id !== input.expectedTermId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The program period changed. Reload before saving.",
      });
    }
    const currentEndDate = termDateKey(active.endDate);
    if (currentEndDate !== input.expectedEndDate) {
      throw new TRPCError({
        code: "CONFLICT",
        message: PERIOD_END_DATE_CONFLICT_MESSAGE,
      });
    }
    const currentStartDate = termDateKey(active.startDate);
    if (input.endDate && currentStartDate && input.endDate < currentStartDate) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: PERIOD_END_DATE_BEFORE_START_MESSAGE,
      });
    }
    const nextEndDate = input.endDate ? parseTermDateKey(input.endDate) : null;
    await tx.term.update({
      where: { id: active.id },
      data: { endDate: nextEndDate },
    });
    const reconciled = await reconcilePendingRequestsAfterTermEnd(
      tx,
      active.id,
      input.endDate,
      now,
    );
    await recordAudit(
      {
        userId: actor.id,
        userName: actorName,
        role: actorRecord.role,
        action: input.endDate
          ? `Set quarter end date to ${input.endDate}`
          : "Cleared quarter end date",
        entity: "Term",
        entityId: active.id,
        operation: "program.setPeriodEndDate",
        before: { endDate: currentEndDate },
        after: { endDate: input.endDate },
      },
      tx,
    );
    return {
      termId: active.id,
      endDate: input.endDate,
      staleRequestsClosed: reconciled.staleRequestsClosed,
      futureScheduledAfterEndDate: reconciled.futureScheduledAfterEndDate,
    };
  });
}

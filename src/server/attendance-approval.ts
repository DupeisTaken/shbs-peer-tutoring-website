import { z } from "zod";
import {
  applyAccountProfileLockPlan,
  planAccountProfileLocks,
} from "~/server/account-profile-lock";
import { lockAttendanceSchedule } from "~/server/attendance-schedule";
import { lockUsernameNamespace } from "~/server/auth/username";
import { lockCorrectionAssignments } from "~/server/corrections/lock-state";
import { resolveTuteeLockPlan } from "~/server/corrections/tutee-lock-plan";
import { lockPatrolCreditOwner } from "~/server/crew/patrol-credit";
import { lockCatalogue } from "~/server/qualifications";
import { lockSessionPlanning } from "~/server/session-planning";
import { lockEntity, type TransactionDb } from "~/server/transactions";

export function isAttendanceApproval(operation: string) {
  return [
    "admin.updateTimeSlot",
    "corrections.correctAttendance",
    "corrections.correctPatrol",
  ].includes(operation);
}

/** Pre-lock the patrol credit owner's account-profile:* retirement chain in canonical
 * order (after username-namespace, before User FOR SHARE and approval:<id>). */
export async function lockAttendanceApprovalPatrolOwner(
  tx: TransactionDb,
  value: unknown,
): Promise<string | null> {
  const parsed = z.object({ id: z.string() }).safeParse(value);
  if (!parsed.success) return null;
  const author = await tx.patrol.findUnique({
    where: { id: parsed.data.id },
    select: { crewUserId: true },
  });
  if (author) await lockPatrolCreditOwner(tx, author.crewUserId, true);
  return parsed.data.id;
}

const attendanceCorrectionLockValueSchema = z.object({
  id: z.string().optional(),
  tutees: z.array(z.object({ tuteeId: z.string() })).optional(),
});

function unwrapAttendanceLockValue(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !("id" in value) &&
    !("tutees" in value) &&
    "json" in value
  ) {
    return value.json;
  }
  return value;
}

/** These approvals need READ COMMITTED: PostgreSQL establishes a serializable snapshot
 * before an advisory-lock wait, which would hide attendance committed during that wait.
 * Acquire the barrier first, then retain review evidence with the same domain locks as
 * ordinary writers. All other approval operations keep their serializable transaction. */
export async function lockAttendanceApproval(
  tx: TransactionDb,
  operation: string,
  userIds: string[],
  options?: {
    value?: unknown;
    actorId?: string;
    deferDomainLocks?: boolean;
  },
) {
  await lockAttendanceSchedule(tx, operation === "admin.updateTimeSlot");
  await lockEntity(tx, "program:period");
  // Acquire the username namespace fence before account-profile:* and User FOR SHARE rows
  // across every attendance approval operation: time-slot continuation reconciliation, patrol
  // credit ownership, and attendance correction checkpoints (via captureCheckpoint)
  // all acquire this fence, so taking it here prevents AB-BA deadlocks with
  // account/profile/role writers.
  await lockUsernameNamespace(tx);
  if (
    operation === "corrections.correctAttendance" &&
    options?.value !== undefined
  ) {
    const parsed = attendanceCorrectionLockValueSchema.safeParse(
      unwrapAttendanceLockValue(options.value),
    );
    const preflightRawTuteeIds = new Set<string>(
      parsed.success ? (parsed.data.tutees?.map((t) => t.tuteeId) ?? []) : [],
    );
    if (
      parsed.success &&
      parsed.data.id &&
      typeof tx.session?.findUnique === "function"
    ) {
      const preflightRequested = await tx.session.findUnique({
        where: { id: parsed.data.id },
        select: { id: true, mergeGroupId: true },
      });
      if (preflightRequested && typeof tx.session?.findMany === "function") {
        const preflightPrimaryId =
          preflightRequested.mergeGroupId ?? preflightRequested.id;
        const preflightSessions = await tx.session.findMany({
          where: {
            OR: [
              { id: preflightPrimaryId },
              { mergeGroupId: preflightPrimaryId },
            ],
          },
          select: { tutees: { select: { tuteeId: true } } },
        });
        for (const row of preflightSessions) {
          for (const tt of row.tutees) preflightRawTuteeIds.add(tt.tuteeId);
        }
      }
    }
    // Pre-lock sorted account-profile:* and sorted User rows (FOR UPDATE dominating FOR SHARE)
    // before approval:<id> so dual-role reviewers/requesters never upgrade FOR SHARE -> FOR UPDATE
    // or acquire account-profile:* after approval:<id> during correctAttendance replay.
    const actorId = options.actorId ?? userIds[0] ?? "";
    const shareUserIds = options.actorId
      ? [...userIds, options.actorId]
      : userIds;
    const plan = await resolveTuteeLockPlan(tx, actorId, [
      ...preflightRawTuteeIds,
    ]);
    await applyAccountProfileLockPlan(
      tx,
      planAccountProfileLocks(plan.profileLockUserIds, shareUserIds),
    );
  } else {
    if (
      operation === "corrections.correctPatrol" &&
      options?.value !== undefined
    ) {
      await lockAttendanceApprovalPatrolOwner(tx, options.value);
    }
    const shareUserIds = options?.actorId
      ? [...userIds, options.actorId]
      : userIds;
    // FOR SHARE protects role/suspension checks too; KEY SHARE would permit those updates.
    // Acquire User FOR SHARE BEFORE course-catalogue/session-planning to preserve canonical DAG.
    for (const id of [...new Set(shareUserIds)].sort())
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
  }
  if (operation === "admin.updateTimeSlot" && !options?.deferDomainLocks) {
    await lockCatalogue(tx);
    await lockSessionPlanning(tx);
  }
}

/** Hold the affected record's writer lock before computing the immutable proposal's
 * fingerprint. The replayed handler reacquires these transaction-scoped locks safely. */
export async function lockAttendanceApprovalTarget(
  tx: TransactionDb,
  operation: string,
  value: unknown,
  options?: {
    prelockedPatrolId?: string | null;
    acquireDeferredDomainLocks?: boolean;
  },
) {
  const { id } = z.object({ id: z.string() }).parse(value);
  if (operation === "admin.updateTimeSlot") {
    if (options?.acquireDeferredDomainLocks) {
      await lockCatalogue(tx);
      await lockSessionPlanning(tx);
    }
    await tx.$queryRaw`SELECT id FROM "TimeSlot" WHERE id = ${id} FOR UPDATE`;
  } else if (operation === "corrections.correctAttendance") {
    if (options?.acquireDeferredDomainLocks) {
      await lockCorrectionAssignments(tx);
    }
    const session = await tx.session.findUnique({
      where: { id },
      select: { id: true, mergeGroupId: true },
    });
    await lockEntity(
      tx,
      `attendance-correction:${session?.mergeGroupId ?? id}`,
    );
  } else {
    if (options?.prelockedPatrolId !== id) {
      const author = await tx.patrol.findUnique({
        where: { id },
        select: { crewUserId: true },
      });
      if (author) await lockPatrolCreditOwner(tx, author.crewUserId, true);
    }
    await lockEntity(tx, `patrol:${id}`);
  }
}

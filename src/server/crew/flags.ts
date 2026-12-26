/**
 * Crew-vs-self-report validation.
 *
 * The crew records how many *students* are in each room (a Headcount bucket) with a timestamp. We
 * compare that against what the tutor entered: if the crew saw **fewer students than the tutor
 * marked present** for the session running in that room at that time, the entry is suspect and we
 * raise a `SessionFlag` (PENDING) for an admin to review — like the removal queues.
 *
 * `syncSessionFlag` keeps exactly one flag per session as a pure reflection of the evidence: it
 * raises/updates a PENDING flag while a discrepancy exists and withdraws an un-actioned one when it
 * no longer does. It runs both when a tutor submits attendance and when a patrol is recorded, so
 * whichever arrives second triggers the check. Node runtime only.
 */
import { TRPCError } from "@trpc/server";
import type { Headcount } from "../../../generated/prisma";
import { holdsSubmissionCredit } from "~/lib/attendance-submission";

import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import {
  programDateKey,
  programMinuteOfDay,
  programDayStart,
  programDayEnd,
} from "~/lib/program-time";
import { importedRecordKey } from "~/server/imported-records";
type Db = DomainDb;

/** Minimum students an observation guarantees (4+ is treated as ≥4 — never an under-count below 4). */
export function headcountMin(h: Headcount): number {
  switch (h) {
    case "ZERO":
      return 0;
    case "ONE":
      return 1;
    case "TWO":
      return 2;
    case "THREE":
      return 3;
    case "FOUR_PLUS":
      return 4;
  }
}

/** A small grace (minutes) around a session window so a patrol just inside the door still matches. */
export const MATCH_GRACE_MIN = 15;

export type FlagReconsiderationSource = "attendance" | "patrol" | "catalogue";

/**
 * Pure check for whether a patrol observation matches an in-person session's
 * room, program-timezone calendar date, and `[startMin - MATCH_GRACE_MIN, endMin + MATCH_GRACE_MIN]`
 * window. Uses UTC YYYY-MM-DD prefix of `session.date` so non-midnight timestamps
 * on the same UTC date still match cleanly.
 */
export function patrolOverlapsSessionWindow(
  session: {
    actualRoomId: string | null;
    online?: boolean;
    date: Date;
    startMin: number;
    endMin: number;
  },
  observation: { roomId: string; observedAt: Date },
  timeZone: string,
): boolean {
  if (
    session.endMin <= session.startMin ||
    session.online ||
    !session.actualRoomId ||
    session.actualRoomId !== observation.roomId
  ) {
    return false;
  }
  if (
    programDateKey(observation.observedAt, timeZone) !==
    session.date.toISOString().slice(0, 10)
  ) {
    return false;
  }
  const minute = programMinuteOfDay(observation.observedAt, timeZone);
  return (
    minute >= session.startMin - MATCH_GRACE_MIN &&
    minute <= session.endMin + MATCH_GRACE_MIN
  );
}

/**
 * Resolve a user ID transitively through a `mergedIntoId` map to its terminal
 * non-merged survivor. Guards against cycles by returning `null` if a cycle is detected.
 */
export function resolveMergedSurvivorId(
  userId: string,
  mergedIntoById: ReadonlyMap<string, string>,
): string | null {
  const seen = new Set<string>();
  let current = userId;
  while (true) {
    if (seen.has(current)) return null;
    seen.add(current);
    const next = mergedIntoById.get(current);
    if (!next) return current;
    current = next;
  }
}

/** A change to actual attendance or patrol evidence invalidates its reviewed flag and linked deduction.
 * Callers preserve the previous state in their audit snapshot before invoking this helper.
 * Patrol and catalogue edits preserve submission warnings and their adjustments.
 * A new catalogue window needs a fresh decision target for pending warnings. */
export async function reconsiderSessionFlag(
  tx: TransactionDb,
  sessionId: string,
  options?: { source?: FlagReconsiderationSource },
) {
  const source = options?.source ?? "attendance";
  await lockEntity(tx, `session-flag:${sessionId}`);
  const [flag, session] = await Promise.all([
    tx.sessionFlag.findUnique({ where: { sessionId } }),
    tx.session.findUnique({
      where: { id: sessionId },
      select: { id: true, mergeGroupId: true },
    }),
  ]);
  if (session && (await frozenFlagEvidence(tx, session, flag))) {
    // Imported warnings cannot be renewed. Do not let a stale approval
    // target a new window or a different no-show credit amount.
    if (
      source === "catalogue" &&
      flag?.state === "PENDING" &&
      holdsSubmissionCredit(flag)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Review the imported attendance warning before changing this slot.",
      });
    return;
  }
  if (flag) {
    const isSubmissionWarning =
      (flag.expected ?? 0) < 0 || (flag.observed ?? 0) < 0;
    if (isSubmissionWarning) {
      if (source !== "attendance") {
        if (source === "catalogue" && flag.state === "PENDING") {
          // Decisions identify the evidence by flag id. Preserve the reasons
          // and queue age, but reject any dialog opened on the old window.
          const { id, ...warning } = flag;
          await tx.sessionFlag.delete({ where: { id } });
          await tx.sessionFlag.create({ data: warning });
          return;
        }
        // Approved/DISMISSED submission warnings can still be evaluated for crew discrepancies.
        if (flag.state === "DISMISSED") {
          await syncSessionFlag(tx, sessionId);
        }
        return;
      }
      await tx.serviceHourAdjustment.deleteMany({
        where: { id: `flag:${flag.id}` },
      });
      // An explicit attendance correction reviewed this submission-warning flag;
      // clear it before checking crew patrol evidence against the corrected record.
      await tx.sessionFlag.delete({ where: { id: flag.id } });
    } else {
      await tx.serviceHourAdjustment.deleteMany({
        where: { id: `flag:${flag.id}` },
      });
      await tx.sessionFlag.update({
        where: { id: flag.id },
        data: {
          state: "PENDING",
          resolvedAt: null,
          resolvedById: null,
          resolvedByName: null,
          decisionNote: null,
        },
      });
    }
  }
  await syncSessionFlag(tx, sessionId);
}

/**
 * Reconcile a session's discrepancy flag with the current crew evidence. Returns whether a flag is
 * (now) raised. Sessions that ran online or without a recorded room are never flagged.
 */
export async function syncSessionFlag(
  db: Db,
  sessionId: string,
): Promise<{ flagged: boolean }> {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, `session-flag:${sessionId}`);
    return reconcileFlag(tx, sessionId);
  });
}

async function reconcileFlag(
  db: Db,
  sessionId: string,
): Promise<{ flagged: boolean }> {
  const session = await db.session.findUnique({
    where: { id: sessionId },
    select: {
      id: true,
      tutorId: true,
      tutorStatus: true,
      online: true,
      actualRoomId: true,
      date: true,
      startMin: true,
      endMin: true,
      mergeGroupId: true,
    },
  });
  if (!session) return { flagged: false };

  const existing = await db.sessionFlag.findUnique({
    where: { sessionId },
    select: { id: true, state: true, expected: true, observed: true },
  });
  if (await frozenFlagEvidence(db, session, existing))
    return { flagged: false };
  // An admin already acted on a crew flag or an unapproved submission warning
  // (expected < 0 or observed < 0, state !== DISMISSED) — leave it intact. A DISMISSED
  // (approved) submission-warning sentinel row remains eligible for crew patrol evaluation.
  const isSubmissionWarning =
    existing !== null &&
    ((existing.expected ?? 0) < 0 || (existing.observed ?? 0) < 0);
  const isDismissedSubmissionWarning =
    isSubmissionWarning && existing.state === "DISMISSED";
  if (
    existing &&
    !isDismissedSubmissionWarning &&
    (existing.state !== "PENDING" || isSubmissionWarning)
  )
    return { flagged: existing.state === "PENDING" };

  const clearFlag = async () => {
    if (existing && !isDismissedSubmissionWarning)
      await db.sessionFlag.delete({ where: { id: existing.id } });
    return { flagged: false };
  };

  // In a merged block (several subjects, one room) only the primary session carries the flag — the
  // crew counts everyone in the room, so we compare against the block's combined roster, not one
  // sibling. (mergeGroupId == own id on the primary; == primary's id on siblings; null standalone.)
  const isPrimary =
    session.mergeGroupId == null || session.mergeGroupId === session.id;
  if (!isPrimary) return clearFlag();
  // Never raise a crew patrol flag on a merged block while any sibling still
  // holds submission credit (keeps the block under its submission hold first).
  if (
    session.mergeGroupId &&
    typeof db.sessionFlag?.findMany === "function"
  ) {
    const siblingFlags = await db.sessionFlag.findMany({
      where: {
        session: { mergeGroupId: session.id, id: { not: session.id } },
      },
      select: { state: true, expected: true, observed: true },
    });
    if (siblingFlags.some(holdsSubmissionCredit)) return clearFlag();
  }
  if (
    session.tutorStatus === "TUTOR_ABSENT" ||
    session.online ||
    !session.actualRoomId
  )
    return clearFlag();

  // Expected students = distinct tutees marked PRESENT across the block (the crew counts students,
  // not the tutor, so we don't add 1 for the tutor).
  const present = await db.sessionTutee.findMany({
    where: {
      status: "PRESENT",
      session: session.mergeGroupId
        ? { OR: [{ id: session.id }, { mergeGroupId: session.id }] }
        : { id: session.id },
    },
    select: { tuteeId: true },
    distinct: ["tuteeId"],
  });
  const expected = present.length;
  if (expected <= 0) return clearFlag();

  const timeZone = await getProgramTimeZone(db);
  // Crew observations in the same room, same day, within the session's time window (+ grace).
  const obs = await db.patrolObservation.findMany({
    where: {
      roomId: session.actualRoomId,
      observedAt: {
        gte: programDayStart(session.date.toISOString().slice(0, 10), timeZone),
        lte: programDayEnd(session.date.toISOString().slice(0, 10), timeZone),
      },
    },
    select: { id: true, patrolId: true, headcount: true, observedAt: true },
  });
  const importedObservations = await db.importedRecordProvenance.findMany({
    where: {
      OR: [
        {
          entity: "PatrolObservation",
          recordId: { in: obs.map((row) => row.id) },
        },
        { entity: "Patrol", recordId: { in: obs.map((row) => row.patrolId) } },
      ],
    },
    select: { entity: true, recordId: true },
  });
  const archived = new Set(
    importedObservations.map((row) => `${row.entity}:${row.recordId}`),
  );
  const matching = obs.filter(
    (o) =>
      !archived.has(`PatrolObservation:${o.id}`) &&
      !archived.has(`Patrol:${o.patrolId}`) &&
      patrolOverlapsSessionWindow(
        session,
        { roomId: session.actualRoomId!, observedAt: o.observedAt },
        timeZone,
      ),
  );
  if (matching.length === 0) return clearFlag();

  // The crew's *lowest* observed count is the strongest under-count evidence.
  // A lower bound is not evidence of an undercount: 4+ may mean five or fifty students.
  const exact = matching.filter((o) => o.headcount !== "FOUR_PLUS");
  if (!exact.length) return clearFlag();
  const observed = Math.min(...exact.map((o) => headcountMin(o.headcount)));
  if (observed >= expected) return clearFlag();

  // Discrepancy: raise or refresh the PENDING flag. When a DISMISSED submission-warning
  // sentinel row transitions into a crew patrol discrepancy flag, replace it with a
  // fresh row (new id) so a retried/double-clicked DISMISS on the old flagId can never
  // silently dismiss the newly raised crew patrol flag.
  if (existing && isDismissedSubmissionWarning) {
    await db.sessionFlag.delete({ where: { id: existing.id } });
    await db.sessionFlag.create({
      data: { sessionId, tutorId: session.tutorId, expected, observed },
    });
  } else if (existing) {
    await db.sessionFlag.update({
      where: { id: existing.id },
      data: { expected, observed },
    });
  } else {
    await db.sessionFlag.create({
      data: { sessionId, tutorId: session.tutorId, expected, observed },
    });
  }
  return { flagged: true };
}

/** Automatic comparison never reinterprets an imported block, flag decision or
 * deduction. Explicit reviewed source corrections remain separate operations. */
export async function frozenFlagEvidence(
  db: Db,
  session: { id: string; mergeGroupId: string | null },
  flag: { id: string } | null,
) {
  const blockIds = session.mergeGroupId
    ? (
        await db.session.findMany({
          where: {
            OR: [
              { id: session.mergeGroupId },
              { mergeGroupId: session.mergeGroupId },
            ],
          },
          select: { id: true },
        })
      ).map((row) => row.id)
    : [session.id];
  const attendance = await db.sessionTutee.findMany({
    where: { sessionId: { in: blockIds } },
    select: { sessionId: true, tuteeId: true },
  });
  return !!(await db.importedRecordProvenance.findFirst({
    where: {
      OR: [
        { entity: "Session", recordId: { in: blockIds } },
        {
          entity: "SessionTutee",
          recordId: {
            in: attendance.map((row) =>
              importedRecordKey(row, ["sessionId", "tuteeId"]),
            ),
          },
        },
        ...(flag
          ? [
              { entity: "SessionFlag", recordId: flag.id },
              { entity: "ServiceHourAdjustment", recordId: `flag:${flag.id}` },
            ]
          : []),
      ],
    },
    select: { recordId: true },
  }));
}

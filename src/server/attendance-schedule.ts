import { managementNotificationRecipients } from "~/server/notifications/create";
import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../generated/prisma";
import {
  sessionFactor,
  shCount,
  type SessionTutorStatus,
  type TuteeAttendanceStatus,
} from "~/lib/service-hours";
import {
  holdsSubmissionCredit,
  pairingIdsChangingFallbackCredit,
  zeroWindowBlockNeedsSlotUpdate,
} from "~/lib/attendance-submission";
import { reconsiderSessionFlag } from "~/server/crew/flags";
import { lockEntity, type TransactionDb } from "~/server/transactions";
import { importedRecordKey } from "~/server/imported-records";
import { supersededPairingIds } from "~/server/participant-execution";
import {
  roomUnitInclude,
  roomUnitMembers,
  type RoomUnitMember,
} from "~/server/room-allocation";

export { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";

async function assertPendingNoShowFactorNotOne(
  tx: TransactionDb,
  pending: readonly {
    id: string;
    mergeGroupId: string | null;
    tutorStatus: SessionTutorStatus;
  }[],
) {
  if (!pending.length) return;
  // Use the same block roster and factor as dismissal. Imported warnings
  // can belong to a sibling, and only factor one uses the slot duration.
  const ids = [...new Set(pending.map((row) => row.mergeGroupId ?? row.id))];
  const attendance = await tx.sessionTutee.findMany({
    where: {
      OR: [
        { sessionId: { in: ids } },
        { session: { mergeGroupId: { in: ids } } },
      ],
    },
    select: {
      sessionId: true,
      session: { select: { mergeGroupId: true } },
      tuteeId: true,
      status: true,
    },
  });
  const rosters = new Map(
    ids.map((id) => [id, new Map<string, TuteeAttendanceStatus>()]),
  );
  const isPrimaryRow = (row: (typeof attendance)[number]) =>
    row.session.mergeGroupId == null ||
    row.session.mergeGroupId === row.sessionId;
  const orderedAttendance = [...attendance].sort(
    (a, b) =>
      Number(isPrimaryRow(b)) - Number(isPrimaryRow(a)) ||
      (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0),
  );
  for (const row of orderedAttendance) {
    const id = row.session.mergeGroupId ?? row.sessionId;
    const roster = rosters.get(id);
    if (roster && !roster.has(row.tuteeId)) {
      roster.set(row.tuteeId, row.status);
    }
  }
  for (const flagSession of pending) {
    const roster = rosters.get(flagSession.mergeGroupId ?? flagSession.id);
    if (
      roster &&
      sessionFactor(flagSession.tutorStatus, [...roster.values()]) === 1
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Review pending no-show warnings before changing this slot's service hours.",
      });
  }
}

/** Preserved history cannot renew an approval target. Dismissal still reads
 * the live slot for a legacy no-show, so finish those decisions before a
 * slot edit would change the amount being approved. */
export async function assertPreservedNoShowCredit(
  tx: TransactionDb,
  slotId: string,
  preservedBlockIds?: string[],
) {
  const pending = await tx.session.findMany({
    where: {
      timeSlotId: slotId,
      ...(preservedBlockIds && {
        OR: [
          { id: { in: preservedBlockIds } },
          { mergeGroupId: { in: preservedBlockIds } },
        ],
      }),
      planningCohortId: null,
      startMin: 0,
      endMin: 0,
      tutorStatus: { not: "TUTOR_ABSENT" },
      flags: {
        some: {
          state: "PENDING",
          OR: [{ expected: { lt: 0 } }, { observed: { lt: 0 } }],
        },
      },
    },
    select: { id: true, mergeGroupId: true, tutorStatus: true },
  });
  await assertPendingNoShowFactorNotOne(tx, pending);
}

/** A zero-window no-show with neither a cohort nor a stamped slot falls back to
 * its pairing's copied window on dismissal. Block slot edits that would change
 * that rounded credit for any confirmed pairing unit `allocateSlotCohort` updates,
 * without treating unrelated historical sessions as catalogue-owned. */
export async function assertPairingFallbackNoShowCredit(
  tx: TransactionDb,
  slotId: string,
  nextDurationMin: number,
  options: { activeOnly?: boolean } = {},
) {
  const linked = await tx.pairing.findMany({
    where: {
      AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
      timeSlotId: slotId,
      scheduleConfirmed: true,
      ...(options.activeOnly ? { term: { active: true } } : {}),
    },
    include: roomUnitInclude,
    orderBy: { id: "asc" },
  });
  if (!linked.length) return;
  const affected: RoomUnitMember[] = [];
  const seen = new Set<string>();
  for (const member of linked) {
    if (seen.has(member.id)) continue;
    const unit = await roomUnitMembers(tx, member);
    for (const row of unit) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      affected.push(row);
    }
  }
  const pairingIds = pairingIdsChangingFallbackCredit(
    affected,
    nextDurationMin,
  );
  if (!pairingIds.length) return;
  const pending = await tx.session.findMany({
    where: {
      pairingId: { in: pairingIds },
      timeSlotId: null,
      planningCohortId: null,
      startMin: 0,
      endMin: 0,
      tutorStatus: { not: "TUTOR_ABSENT" },
      flags: {
        some: {
          state: "PENDING",
          OR: [{ expected: { lt: 0 } }, { observed: { lt: 0 } }],
        },
      },
    },
    select: { id: true, mergeGroupId: true, tutorStatus: true },
  });
  await assertPendingNoShowFactorNotOne(tx, pending);
}

/** Called while holding the exclusive attendance barrier, in the same transaction as the
 * catalogue and pairing updates. A merged block is indivisible even if legacy siblings have
 * different catalogue links. Only its primary row receives service credit. */
export async function propagateSlotAttendance(
  tx: TransactionDb,
  slotId: string,
  window: { startMin: number; endMin: number },
  actor: { id: string; name?: string | null },
  baselineChanged = true,
) {
  const linked = await tx.session.findMany({
    where: { timeSlotId: slotId },
    select: { id: true, mergeGroupId: true },
  });
  if (!linked.length) return 0;
  const blockIds = [
    ...new Set(linked.map((session) => session.mergeGroupId ?? session.id)),
  ].sort();
  const sessions = await tx.session.findMany({
    where: {
      OR: [{ id: { in: blockIds } }, { mergeGroupId: { in: blockIds } }],
    },
    select: {
      id: true,
      tutorId: true,
      date: true,
      mergeGroupId: true,
      timeSlotId: true,
      startMin: true,
      endMin: true,
      durationMin: true,
      shFactor: true,
      shCount: true,
      online: true,
      actualRoomId: true,
    },
    orderBy: { id: "asc" },
  });
  // Import uses this same fence for attendance, flags and their amendments.
  // Hold it before origin/roster reads, including blocks that may stay frozen.
  for (const id of sessions.map((session) => session.id).sort())
    await lockEntity(tx, `session-flag:${id}`);
  const attendance = await tx.sessionTutee.findMany({
    where: { sessionId: { in: sessions.map((session) => session.id) } },
    select: { sessionId: true, tuteeId: true },
  });
  const attendanceKeys = new Map(
    attendance.map((row) => [
      importedRecordKey(row, ["sessionId", "tuteeId"]),
      row.sessionId,
    ]),
  );
  const imported = await tx.importedRecordProvenance.findMany({
    where: {
      OR: [
        {
          entity: "Session",
          recordId: { in: sessions.map((session) => session.id) },
        },
        {
          entity: "SessionTutee",
          recordId: { in: [...attendanceKeys.keys()] },
        },
      ],
    },
    select: { entity: true, recordId: true },
  });
  const importedIds = new Set(
    imported.map((row) =>
      row.entity === "Session"
        ? row.recordId
        : attendanceKeys.get(row.recordId),
    ),
  );
  // A catalogue edit changes native attendance under its own policy. Imported
  // blocks keep their original clock/credit, including any mixed-origin sibling.
  const frozenBlocks = new Set(
    sessions
      .filter((session) => importedIds.has(session.id))
      .map((session) => session.mergeGroupId ?? session.id),
  );
  if (baselineChanged && frozenBlocks.size)
    await assertPreservedNoShowCredit(tx, slotId, [...frozenBlocks]);
  const nativeSessions = sessions.filter(
    (session) => !frozenBlocks.has(session.mergeGroupId ?? session.id),
  );
  const blocks = blockIds
    .filter((id) => !frozenBlocks.has(id))
    .map((id) => {
      const primary = sessions.find((session) => session.id === id);
      if (!primary)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "An attendance block is missing its primary record. Correct its history before changing this slot.",
        });
      const members = sessions.filter(
        (session) => (session.mergeGroupId ?? session.id) === id,
      );
      if (
        members.some(
          (session) =>
            session.tutorId !== primary.tutorId ||
            session.date.getTime() !== primary.date.getTime(),
        )
      )
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "A combined attendance block has inconsistent tutor or date records. Correct it before changing this slot.",
        });
      return { id, primary, members };
    });
  const durationMin = window.endMin - window.startMin;
  const isZeroNoSessionBlock = (block: (typeof blocks)[number]) =>
    block.members.every(
      (session) => session.startMin === 0 && session.endMin === 0,
    );
  const timedBlocks = blocks.filter((block) => !isZeroNoSessionBlock(block));
  const changedTimed = timedBlocks.filter((block) =>
    block.members.some(
      (session) =>
        session.startMin !== window.startMin ||
        session.endMin !== window.endMin,
    ),
  );
  // A pending no-show still depends on the slot for its eventual credit.
  // Look up holds across every member of each block before comparing rounded
  // hours; resolved zero-credit holds stay no-ops unless credit leaked.
  const affectedIds = nativeSessions.map((session) => session.id);
  const nativeFlags = await tx.sessionFlag.findMany({
    where: { sessionId: { in: affectedIds } },
  });
  const flagsBySessionId = new Map<string, typeof nativeFlags>();
  for (const flag of nativeFlags) {
    const list = flagsBySessionId.get(flag.sessionId) ?? [];
    list.push(flag);
    flagsBySessionId.set(flag.sessionId, list);
  }
  const heldSessionIds = new Set(
    nativeFlags.filter(holdsSubmissionCredit).map((flag) => flag.sessionId),
  );
  const pendingHoldSessionIds = new Set(
    nativeFlags
      .filter((flag) => flag.state === "PENDING" && holdsSubmissionCredit(flag))
      .map((flag) => flag.sessionId),
  );
  const heldBlockIds = new Set(
    blocks
      .filter((block) =>
        block.members.some((row) => heldSessionIds.has(row.id)),
      )
      .map((block) => block.id),
  );
  const changedZeroCredit = blocks.filter((block) =>
    zeroWindowBlockNeedsSlotUpdate({
      primary: block.primary,
      members: block.members.map((row) => ({
        ...row,
        flags: flagsBySessionId.get(row.id) ?? [],
      })),
      durationMin,
    }),
  );
  const changed = [...changedTimed, ...changedZeroCredit];
  if (!changed.length) return nativeSessions.length;
  const days = [
    ...new Map(
      timedBlocks.map(({ primary }) => [
        `${primary.tutorId}:${primary.date.toISOString().slice(0, 10)}`,
        { tutorId: primary.tutorId, date: primary.date },
      ]),
    ).values(),
  ];
  const otherSessions = days.length
    ? await tx.session.findMany({
        where: { id: { notIn: affectedIds }, OR: days },
        select: {
          id: true,
          tutorId: true,
          date: true,
          startMin: true,
          endMin: true,
        },
      })
    : [];
  // Validate the final state, including collisions between two timed blocks affected by the same
  // slot edit. Internal merged siblings share time legitimately and are compared as one block.
  for (const block of changedTimed) {
    const sameDay = (row: { tutorId: string; date: Date }) =>
      row.tutorId === block.primary.tutorId &&
      row.date.getTime() === block.primary.date.getTime();
    if (
      timedBlocks.some((other) => other.id !== block.id && sameDay(other.primary)) ||
      otherSessions.some(
        (other) =>
          sameDay(other) &&
          other.startMin < window.endMin &&
          other.endMin > window.startMin,
      )
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This slot change would overlap saved attendance for a tutor. Correct the affected blocks before changing the slot.",
      });
  }

  // The source locks also keep the old decision/deduction snapshot stable while
  // recording which native flag evidence is being reconsidered (only timed blocks
  // whose clock window changed need flag reconsideration; 00:00–00:00 credit-only
  // refreshes keep their window and attendance evidence untouched).
  const changedIds = changed.flatMap((block) =>
    block.members.map((session) => session.id),
  );
  const changedTimedIds = changedTimed.flatMap((block) =>
    block.members.map((session) => session.id),
  );
  const changedIdSet = new Set(changedIds);
  const flags = nativeFlags.filter((flag) => changedIdSet.has(flag.sessionId));
  // Slot propagation changes the patrol window, but cannot approve a
  // submission or reverse a penalty attached to its warning.
  const timedIds = new Set(changedTimedIds);
  const patrolFlags = flags.filter(
    (flag) =>
      timedIds.has(flag.sessionId) && flag.expected >= 0 && flag.observed >= 0,
  );
  const adjustments = patrolFlags.length
    ? await tx.serviceHourAdjustment.findMany({
        where: { id: { in: patrolFlags.map((flag) => `flag:${flag.id}`) } },
      })
    : [];
  if (changedTimedIds.length) {
    await tx.session.updateMany({
      where: { id: { in: changedTimedIds } },
      data: { ...window, durationMin },
    });
  }
  const primaryCredits = new Map<number, string[]>();
  for (const block of changed) {
    if (heldBlockIds.has(block.id)) continue;
    const credit = shCount(durationMin, block.primary.shFactor);
    const ids = primaryCredits.get(credit) ?? [];
    ids.push(block.id);
    primaryCredits.set(credit, ids);
  }
  // Bulk writes keep long historical catalogues practical without one update per session.
  for (const [credit, ids] of primaryCredits)
    await tx.session.updateMany({
      where: { id: { in: ids } },
      data: { shCount: credit },
    });
  const zeroCreditIds = changed.flatMap((block) =>
    block.members
      .filter((row) => row.id !== block.id || heldBlockIds.has(block.id))
      .map((row) => row.id),
  );
  if (zeroCreditIds.length)
    await tx.session.updateMany({
      where: { id: { in: zeroCreditIds } },
      data: { shFactor: 0, shCount: 0 },
    });
  const flaggedIds = new Set(flags.map((flag) => flag.sessionId));
  for (const block of changedZeroCredit) {
    for (const row of block.members)
      if (pendingHoldSessionIds.has(row.id))
        await reconsiderSessionFlag(tx, row.id, { source: "catalogue" });
  }
  for (const block of changedTimed) {
    // Roomless/online records and blocks still held by a submission warning
    // cannot gain crew discrepancy evidence; existing flags still need clearing/renewal.
    if (
      flaggedIds.has(block.id) ||
      (!heldBlockIds.has(block.id) &&
        !block.primary.online &&
        block.primary.actualRoomId)
    )
      await reconsiderSessionFlag(tx, block.id, { source: "catalogue" });
    for (const row of block.members)
      if (row.id !== block.id && flaggedIds.has(row.id))
        await reconsiderSessionFlag(tx, row.id, { source: "catalogue" });
  }
  await tx.auditLog.create({
    data: {
      userId: actor.id,
      userName: actor.name,
      entity: "TimeSlot",
      entityId: slotId,
      action: "Updated historical attendance through catalogue slot change",
      details: JSON.parse(
        JSON.stringify({
          before: nativeSessions.filter((session) =>
            changedIds.includes(session.id),
          ),
          previousFlags: flags,
          removedFlagAdjustments: adjustments,
          after: {
            ...window,
            durationMin,
            blockIds: changed.map((block) => block.id),
            sessionIds: changedIds,
            timedBlockIds: changedTimed.map((block) => block.id),
            timedSessionIds: changedTimedIds,
            creditOnlyBlockIds: changedZeroCredit.map((block) => block.id),
          },
        }),
      ) as Prisma.InputJsonValue,
    },
  });
  const heads = await managementNotificationRecipients(
    tx,
    "attendance_history_updated",
  );
  if (heads.length) {
    const enParts: string[] = [];
    const zhParts: string[] = [];
    if (changedTimed.length) {
      const oldWindows = notificationList(
        changedTimed.map(
          ({ primary }) => `${clock(primary.startMin)}–${clock(primary.endMin)}`,
        ),
      );
      enParts.push(
        `${changedTimed.length} historical teaching block(s) changed from ${oldWindows} to ${clock(window.startMin)}–${clock(window.endMin)}. Patrol discrepancies were rechecked. Submission warnings still require a separate review.`,
      );
      zhParts.push(
        `${changedTimed.length} 个历史教学时段由 ${oldWindows} 改为 ${clock(window.startMin)}–${clock(window.endMin)}，已重新核查巡查人数差异。提交提示类标记仍需单独审核。`,
      );
    }
    if (changedZeroCredit.length) {
      enParts.push(
        `${changedZeroCredit.length} absence record(s) kept 00:00–00:00. Eligible credit uses the ${durationMin}-minute slot. Hours under review remain at zero.`,
      );
      zhParts.push(
        `${changedZeroCredit.length} 条缺席记录保持 00:00–00:00。符合条件的服务时数按 ${durationMin} 分钟时段计算，待审核的时数仍为零。`,
      );
    }
    await tx.notification.createMany({
      data: heads.map(({ id }) => ({
        userId: id,
        title: "Catalogue change updated historical attendance",
        ...notificationInAppEvent(
          "attendance_history_updated",
          {
            count: changed.length,
          },
          {
            en: enParts.join(" "),
            zh: zhParts.join(""),
          },
        ),
        body: enParts.join(" "),
        link: "/admin/audit",
      })),
    });
  }
  return nativeSessions.length;
}
import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationList } from "~/lib/notification-facts";
const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

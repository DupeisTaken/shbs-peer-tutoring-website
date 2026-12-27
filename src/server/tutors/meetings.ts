import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationInstant } from "~/lib/notification-facts";
import { canExcusePersonalMeeting } from "~/lib/personal-schedule";
import {
  meetingForTutorExcuse,
  selfMeetingExcuseIds,
  staffMeetingAttendanceConflict,
} from "~/server/meeting-excuse";
import { reconcileMeetingHours } from "~/server/meeting-hours";
import {
  meetingPeriodContext,
  meetingPeriods as loadMeetingPeriods,
  meetingPeriodsOverlap,
  meetingScope,
  recordedMeetingPeriod,
  type meetingPeriodInput,
} from "~/server/meeting-periods";
import { notifyAdmins } from "~/server/notifications/create";
import { assertFeatureEnabled } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { getProgramTimingSettings } from "~/server/program/timing-settings";
import { inTransaction, type DomainDb } from "~/server/transactions";

export const excuseMeetingInput = z.object({
  meetingId: z.string().cuid("Select a valid meeting."),
  reason: z.string().trim().max(500).optional(),
});

export const cancelMeetingExcuseInput = z.object({
  meetingId: z.string().cuid("Select a valid meeting."),
});

export async function meetingPeriods(
  db: DomainDb,
  tutorId: string,
  canParticipate: boolean,
) {
  await assertFeatureEnabled(db, "MEETINGS");
  const callerTutor = canParticipate
    ? await db.tutor.findUnique({
        where: { id: tutorId },
        select: { status: true },
      })
    : null;
  const activeParticipant = canParticipate && callerTutor?.status === "ACTIVE";
  return loadMeetingPeriods(db, tutorId, activeParticipant);
}

/** The current linked tutor's evidence only. Retained historical identities keep
 * their existing owned personal-history route; this read accepts no tutor ID. */
export async function meetingRecords(
  db: DomainDb,
  tutorId: string,
  canParticipate: boolean,
  input: z.infer<typeof meetingPeriodInput>,
) {
  await assertFeatureEnabled(db, "MEETINGS");
  const callerTutor = canParticipate
    ? await db.tutor.findUnique({
        where: { id: tutorId },
        select: { status: true },
      })
    : null;
  const activeParticipant = canParticipate && callerTutor?.status === "ACTIVE";
  if (!activeParticipant && input.period === "upcomingOutside") {
    return [];
  }
  const now = new Date();
  const { current } = await meetingPeriodContext(db);
  const historical =
    !["current", "upcomingOutside"].includes(input.period) &&
    !meetingPeriodsOverlap(input.period, current?.key);
  const meetings = await db.tutorMeeting.findMany({
    where: {
      AND: [
        await meetingScope(db, input.period, now, input.outsideCurrent),
        // A retained semester key can overlap today's quarter without granting
        // access to other tutors' past evidence in its other quarter.
        // Inactive and departed tutors only read meetings with their own attendance record.
        activeParticipant
          ? {
              OR: [
                { attendances: { some: { tutorId } } },
                { date: { gte: now } },
                ...(current ? [recordedMeetingPeriod(current.key)] : []),
              ],
            }
          : {
              attendances: { some: { tutorId } },
            },
      ],
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: {
      id: true,
      title: true,
      date: true,
      attendances: {
        where: { tutorId },
        select: { id: true, status: true, reason: true, excusedAt: true },
      },
    },
  });
  const [selfExcuses, timing] = await Promise.all([
    selfMeetingExcuseIds(
      db,
      meetings.flatMap((meeting) => meeting.attendances),
    ),
    getProgramTimingSettings(db),
  ]);
  return meetings.map((meeting) => {
    const own = meeting.attendances[0];
    const excused = !!own && selfExcuses.has(own.id);
    return {
      id: meeting.id,
      title: meeting.title,
      date: meeting.date,
      status: own?.status ?? null,
      reason: own?.reason ?? null,
      upcoming: meeting.date >= now,
      excused,
      excuseCutoffMinutes: timing.meetingExcuseCutoffMinutes,
      canExcuse:
        activeParticipant &&
        !historical &&
        (!own || excused) &&
        canExcusePersonalMeeting(
          meeting.date,
          now,
          timing.meetingExcuseCutoffMinutes,
        ),
      serverNow: now,
    };
  });
}

/** Upcoming task count deliberately stays independent of period/history browsing. */
export async function myMeetings(
  db: DomainDb,
  tutorId: string,
  canParticipate: boolean,
) {
  await assertFeatureEnabled(db, "MEETINGS");
  if (!canParticipate) return [];
  const callerTutor = await db.tutor.findUnique({
    where: { id: tutorId },
    select: { status: true },
  });
  if (callerTutor?.status !== "ACTIVE") return [];
  const now = new Date();
  const meetings = await db.tutorMeeting.findMany({
    where: { date: { gte: now } },
    orderBy: { date: "asc" },
    select: {
      id: true,
      title: true,
      date: true,
      attendances: {
        where: { tutorId },
        select: { id: true, status: true, reason: true, excusedAt: true },
      },
    },
  });
  const [selfExcuses, timing] = await Promise.all([
    selfMeetingExcuseIds(
      db,
      meetings.flatMap((meeting) => meeting.attendances),
    ),
    getProgramTimingSettings(db),
  ]);
  return meetings.map((m) => {
    const mine = m.attendances[0] ?? null;
    const excused = !!mine && selfExcuses.has(mine.id);
    return {
      id: m.id,
      title: m.title,
      date: m.date,
      status: mine?.status ?? null,
      reason: mine?.reason ?? null,
      excused,
      excuseCutoffMinutes: timing.meetingExcuseCutoffMinutes,
      // Staff attendance requires staff correction, even before the cutoff.
      canExcuse:
        (!mine || excused) &&
        canExcusePersonalMeeting(
          m.date,
          now,
          timing.meetingExcuseCutoffMinutes,
        ),
    };
  });
}

/**
 * Self-excuse an absence from an upcoming meeting (sets the tutor's attendance to EXCUSED_ABSENT
 * with a reason + timestamp). Allowed only until 45 min before the meeting; an active tutor only.
 * Surfaces to coordinators on /admin/meetings (panel + notification). Clears any stray
 * unexcused-absence deduction for this meeting.
 */
export async function excuseMeeting(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof excuseMeetingInput>,
) {
  const reason = input.reason?.trim() ? input.reason.trim() : null;
  await inTransaction(db, async (tx) => {
    const currentMeeting = await meetingForTutorExcuse(tx, {
      userId,
      tutorId,
      meetingId: input.meetingId,
    });
    const timing = await getProgramTimingSettings(tx);
    if (
      !canExcusePersonalMeeting(
        currentMeeting.date,
        new Date(),
        timing.meetingExcuseCutoffMinutes,
      )
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Too late to excuse — this meeting is within ${timing.meetingExcuseCutoffMinutes} minutes.`,
      });
    }
    const current = await tx.meetingAttendance.findUnique({
      where: {
        meetingId_tutorId: {
          meetingId: input.meetingId,
          tutorId,
        },
      },
    });
    const excusedAt = new Date();
    if (current) {
      if (!(await selfMeetingExcuseIds(tx, [current])).has(current.id))
        staffMeetingAttendanceConflict();
      // Keep source ownership in the write predicate as well as the fenced read.
      const changed = await tx.meetingAttendance.updateMany({
        where: {
          id: current.id,
          status: "EXCUSED_ABSENT",
          excusedAt: current.excusedAt,
        },
        data: { reason, excusedAt },
      });
      if (changed.count !== 1) staffMeetingAttendanceConflict();
    } else {
      await tx.meetingAttendance.create({
        data: {
          meetingId: input.meetingId,
          tutorId,
          status: "EXCUSED_ABSENT",
          reason,
          excusedAt,
        },
      });
    }
    await reconcileMeetingHours(tx, tutorId);
    const [tutor, timeZone] = await Promise.all([
      tx.tutor.findUnique({
        where: { id: tutorId },
        select: { englishName: true },
      }),
      getProgramTimeZone(tx),
    ]);
    await notifyAdmins(
      {
        ...notificationInAppEvent("meeting_absence_excused", undefined, {
          en: `${tutor?.englishName ?? "A tutor"} will be absent from the meeting “${currentMeeting.title}” on ${notificationInstant(currentMeeting.date, timeZone, "en")}.`,
          zh: `${tutor?.englishName ?? "辅导伙伴"} 将缺席 ${notificationInstant(currentMeeting.date, timeZone, "zh")} 的会议“${currentMeeting.title}”。`,
        }),
        title: "Meeting absence excused",
        body: `${tutor?.englishName ?? "A tutor"} will miss "${currentMeeting.title}".`,
        link: "/admin/meetings",
      },
      undefined,
      tx,
    );
  });
  return { ok: true };
}

/** Cancel a self-excuse (only one the tutor submitted, and only while still >=45 min out). */
export function cancelMeetingExcuse(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof cancelMeetingExcuseInput>,
) {
  return inTransaction(db, async (tx) => {
    const meeting = await meetingForTutorExcuse(tx, {
      userId,
      tutorId,
      meetingId: input.meetingId,
    });
    const timing = await getProgramTimingSettings(tx);
    if (
      !canExcusePersonalMeeting(
        meeting.date,
        new Date(),
        timing.meetingExcuseCutoffMinutes,
      )
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Too late to change — this meeting is within ${timing.meetingExcuseCutoffMinutes} minutes.`,
      });
    }
    const current = await tx.meetingAttendance.findUnique({
      where: {
        meetingId_tutorId: {
          meetingId: input.meetingId,
          tutorId,
        },
      },
    });
    if (!current) return { ok: true };
    if (!(await selfMeetingExcuseIds(tx, [current])).has(current.id))
      staffMeetingAttendanceConflict();
    const removed = await tx.meetingAttendance.deleteMany({
      where: {
        id: current.id,
        status: "EXCUSED_ABSENT",
        excusedAt: current.excusedAt,
      },
    });
    if (removed.count !== 1) staffMeetingAttendanceConflict();
    await reconcileMeetingHours(tx, tutorId);
    return { ok: true };
  });
}

import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { Prisma } from "../../generated/prisma";
import {
  renderSessionCalendar,
  type SessionCalendarEvent,
} from "~/lib/session-calendar";
import { portalAccess } from "~/lib/portal-access";
import { emailOrigin } from "~/server/email/urls";
import { ownedStudentIds } from "~/server/student-ownership";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
} from "~/server/session-planning/refresh-boundary";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const forbidden = () =>
  new TRPCError({
    code: "FORBIDDEN",
    message: "A current participant account is required.",
  });

async function calendarAudience(database: DomainDb, userId: string) {
  const user = await database.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
      tutorId: true,
      tutorAccessRevoked: true,
      tuteeMember: true,
      schoolDeparture: {
        select: {
          reason: true,
          observerRevoked: true,
          tutorDerived: true,
        },
      },
      tutor: { select: { status: true } },
    },
  });
  if (!user) return null;
  if (
    !user.emailVerifiedAt ||
    user.mustChangePassword ||
    !portalAccess(user).canParticipate
  )
    return null;
  const tutorId =
    user.tutorId && !user.tutorAccessRevoked && user.tutor?.status === "ACTIVE"
      ? user.tutorId
      : null;
  const owned = user.tuteeMember ? await ownedStudentIds(database, userId) : [];
  const students = owned.length
    ? await database.tutee.findMany({
        // A released continuation remains a pending participant. Its existing private
        // calendar must receive cancellation tombstones instead of retaining old events.
        where: { id: { in: owned }, status: { in: ["ACTIVE", "PENDING"] } },
        select: { id: true },
      })
    : [];
  const tuteeIds = students.map((student) => student.id);
  return tutorId || tuteeIds.length ? { tutorId, tuteeIds } : null;
}

/** Tokens are account capabilities with no write authority. Plaintext is returned once;
 * a lost URL is recovered by rotation, never by retaining a retrievable credential. */
export async function rotateSessionCalendarToken(
  database: DomainDb,
  userId: string,
) {
  const origin = emailOrigin();
  return inTransaction(database, async (tx) => {
    await lockEntity(tx, `session-calendar:${userId}`);
    if (!(await calendarAudience(tx, userId))) throw forbidden();
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    await tx.sessionCalendarToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
    const created = await tx.sessionCalendarToken.create({
      data: { userId, tokenHash: hashToken(token) },
    });
    await tx.auditLog.create({
      data: {
        userId,
        operation: "sessionPlanning.rotateCalendar",
        entity: "SessionCalendarToken",
        action: "Rotated private tutoring calendar subscription",
        details: { createdAt: created.createdAt.toISOString() },
      },
    });
    return {
      url: `${origin}/api/session-calendar/${token}`,
      createdAt: created.createdAt,
    };
  });
}

export async function revokeSessionCalendarTokens(
  database: DomainDb,
  userId: string,
) {
  return inTransaction(database, async (tx) => {
    await lockEntity(tx, `session-calendar:${userId}`);
    // A signed-in owner can revoke even after participant access has ended,
    // provided the login itself is still valid and verified.
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        emailVerifiedAt: true,
        mustChangePassword: true,
      },
    });
    if (!user) throw forbidden();
    if (
      user.mergedIntoId ||
      user.recoveryVoidedAt ||
      !user.emailVerifiedAt ||
      user.mustChangePassword
    )
      throw forbidden();
    const result = await tx.sessionCalendarToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.auditLog.create({
      data: {
        userId,
        operation: "sessionPlanning.revokeCalendar",
        entity: "SessionCalendarToken",
        action: "Revoked private tutoring calendar subscriptions",
        details: { revoked: result.count },
      },
    });
    return { revoked: result.count };
  });
}

export async function sessionCalendarStatus(
  database: DomainDb,
  userId: string,
) {
  const token = await database.sessionCalendarToken.findFirst({
    where: { userId, revokedAt: null },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return {
    active: !!token,
    createdAt: token?.createdAt ?? null,
    available: !!(await calendarAudience(database, userId)),
  };
}

/** Fetch is read-only. It never publishes plans, settles proposals or submits consent.
 * Every request rechecks live account and participant ownership from one consistent
 * RepeatableRead snapshot without taking an exclusive advisory lock. */
export async function sessionCalendarFeed(
  database: DomainDb,
  token: string,
  now = new Date(),
): Promise<string | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const tokenHash = hashToken(token);
  return inTransaction(
    database,
    async (tx) => {
      const capability = await tx.sessionCalendarToken.findUnique({
        where: { tokenHash },
        select: { userId: true, revokedAt: true },
      });
      if (!capability || capability.revokedAt) return null;
      const audience = await calendarAudience(tx, capability.userId);
      if (!audience) return null;
      const refreshSchedules = await readSessionRefreshSchedules(tx);
      // Keep recent cancellations long enough for slow subscription refresh. Do not
      // truncate a large feed silently: dropping events can erase cached commitments.
      const since = new Date(now.getTime() - 120 * 86_400_000);
      const executedPlans = audience.tutorId
        ? await tx.sessionPlanExecution.findMany({
            where: { tutorId: audience.tutorId },
            select: { planId: true },
          })
        : [];
      const executedParticipants = audience.tuteeIds.length
        ? await tx.sessionParticipantExecution.findMany({
            where: { tuteeId: { in: audience.tuteeIds } },
            select: { participantId: true },
          })
        : [];
      const cohorts = audience.tutorId
        ? await tx.sessionPlanCohort.findMany({
            where: {
              plan: {
                OR: [
                  { tutorId: audience.tutorId },
                  { id: { in: executedPlans.map((row) => row.planId) } },
                ],
              },
              status: { in: ["SCHEDULED", "RECORDED", "CANCELLED"] },
              OR: [
                { startsAt: { gte: since } },
                { status: "CANCELLED", updatedAt: { gte: since } },
              ],
            },
            orderBy: [{ startsAt: "asc" }, { id: "asc" }],
            include: {
              plan: { select: { termId: true } },
              sessions: { select: { id: true } },
            },
            take: 5001,
          })
        : [];
      const participants = audience.tuteeIds.length
        ? await tx.sessionPlanParticipant.findMany({
            where: {
              status: { in: ["SCHEDULED", "CANCELLED"] },
              cohort: {
                is: {
                  status: { in: ["SCHEDULED", "RECORDED", "CANCELLED"] },
                },
              },
              AND: [
                {
                  OR: [
                    { tuteeId: { in: audience.tuteeIds } },
                    {
                      id: {
                        in: executedParticipants.map(
                          (row) => row.participantId,
                        ),
                      },
                    },
                  ],
                },
                {
                  // Retain individual cancellation tombstones within the 120-day window
                  // even when the parent cohort stayed SCHEDULED/RECORDED before `since`.
                  OR: [
                    {
                      cohort: {
                        is: {
                          OR: [
                            { startsAt: { gte: since } },
                            { status: "CANCELLED", updatedAt: { gte: since } },
                          ],
                        },
                      },
                    },
                    { status: "CANCELLED", updatedAt: { gte: since } },
                  ],
                },
              ],
            },
            include: {
              cohort: {
                include: {
                  plan: { select: { termId: true } },
                  sessions: { select: { id: true } },
                },
              },
            },
            orderBy: { id: "asc" },
            take: 5001,
          })
        : [];
      if (cohorts.length > 5000 || participants.length > 5000)
        throw new Error("Calendar feed exceeds the bounded publication limit.");
      // An exact execution row overrides original-profile ownership. A restored
      // source capability must not regain a commitment now executed elsewhere.
      const [planAuthorities, participantAuthorities] = await Promise.all([
        cohorts.length
          ? tx.sessionPlanExecution.findMany({
              where: {
                planId: { in: [...new Set(cohorts.map((row) => row.planId))] },
              },
              select: { planId: true, tutorId: true },
            })
          : Promise.resolve([]),
        participants.length
          ? tx.sessionParticipantExecution.findMany({
              where: {
                participantId: { in: participants.map((row) => row.id) },
              },
              select: { participantId: true, tuteeId: true },
            })
          : Promise.resolve([]),
      ]);
      const planAuthorityByPlanId = new Map(
        planAuthorities.map((mapping) => [mapping.planId, mapping.tutorId]),
      );
      const participantAuthorityById = new Map(
        participantAuthorities.map((mapping) => [
          mapping.participantId,
          mapping.tuteeId,
        ]),
      );
      const ownedTuteeIds = new Set(audience.tuteeIds);
      const visibleCohorts = cohorts.filter((row) => {
        const authorityTutorId = planAuthorityByPlanId.get(row.planId);
        return (
          authorityTutorId === undefined ||
          authorityTutorId === audience.tutorId
        );
      });
      const visibleParticipants = participants.filter((row) => {
        const authorityTuteeId = participantAuthorityById.get(row.id);
        return (
          authorityTuteeId === undefined || ownedTuteeIds.has(authorityTuteeId)
        );
      });
      const roomIds = [
        ...new Set(
          [
            ...visibleCohorts.map((cohort) => cohort.roomId),
            ...visibleParticipants.map(
              (participant) => participant.cohort?.roomId,
            ),
          ].filter((id): id is string => !!id),
        ),
      ];
      const rooms = roomIds.length
        ? await tx.room.findMany({
            where: { id: { in: roomIds } },
            select: { id: true, name: true },
          })
        : [];
      const locations = new Map(rooms.map((room) => [room.id, room.name]));
      const events: SessionCalendarEvent[] = visibleCohorts.map((cohort) => ({
        uid: `cohort-${cohort.id}@shbs-session`,
        // Source versions also advance before maintenance catches up; cancellation
        // or replacement never sends an older SEQUENCE for the same stable UID.
        revision:
          cohort.version +
          (refreshSchedules.get(cohort.plan.termId)?.version ?? 0),
        startsAt: cohort.startsAt,
        endsAt: cohort.endsAt,
        updatedAt: new Date(
          Math.max(
            cohort.updatedAt.getTime(),
            refreshSchedules.get(cohort.plan.termId)?.updatedAt.getTime() ?? 0,
          ),
        ),
        cancelled:
          cohort.status === "CANCELLED" ||
          cohort.refreshSuppressed ||
          (!cohort.sessions.length &&
            cohort.status !== "RECORDED" &&
            sessionRefreshSuppressed(
              cohort,
              refreshSchedules.get(cohort.plan.termId),
              now,
            )),
        location: cohort.online
          ? "Online / 线上"
          : locations.get(cohort.roomId ?? ""),
      }));
      for (const participant of visibleParticipants) {
        const cohort = participant.cohort;
        if (
          !cohort ||
          !["SCHEDULED", "RECORDED", "CANCELLED"].includes(cohort.status)
        )
          continue;
        events.push({
          uid: `commitment-${participant.id}@shbs-session`,
          revision:
            participant.version +
            (refreshSchedules.get(cohort.plan.termId)?.version ?? 0),
          startsAt: cohort.startsAt,
          endsAt: cohort.endsAt,
          updatedAt: new Date(
            Math.max(
              participant.updatedAt.getTime(),
              cohort.updatedAt.getTime(),
              refreshSchedules.get(cohort.plan.termId)?.updatedAt.getTime() ??
                0,
            ),
          ),
          cancelled:
            participant.status === "CANCELLED" ||
            cohort.status === "CANCELLED" ||
            cohort.refreshSuppressed ||
            (!cohort.sessions.length &&
              cohort.status !== "RECORDED" &&
              sessionRefreshSuppressed(
                cohort,
                refreshSchedules.get(cohort.plan.termId),
                now,
              )),
          location: cohort.online
            ? "Online / 线上"
            : locations.get(cohort.roomId ?? ""),
        });
      }
      return renderSessionCalendar(events);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { Prisma } from "../../generated/prisma";
import {
  areAllScheduledCohortParticipantsExcused,
  computeSessionCalendarRevision,
  isParticipantEffectivelyExcused,
  renderSessionCalendar,
  type SessionCalendarEvent,
} from "~/lib/session-calendar";
import { portalAccess } from "~/lib/portal-access";
import { emailOrigin } from "~/server/email/urls";
import { findAccountPolicy } from "~/server/policy-acceptance";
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

function latestTimestamp(base: Date, others: readonly (Date | undefined)[]) {
  let max = base.getTime();
  for (const candidate of others) {
    if (candidate) {
      const time = candidate.getTime();
      if (time > max) max = time;
    }
  }
  return new Date(max);
}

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
  // Match the production tutee consent boundary (trpc.ts / student/layout.tsx /
  // session-planning/index.ts): dual-role accounts (user.tutorId != null, even if
  // tutor access is revoked or inactive) must accept tutee-policy before receiving
  // tutee calendar events or qualifying for calendar tokens via tutee membership.
  const canUseTuteeRole =
    user.tuteeMember &&
    (!user.tutorId ||
      Boolean(await findAccountPolicy(database, userId, "tutee-policy")));
  const owned = canUseTuteeRole ? await ownedStudentIds(database, userId) : [];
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
              participants: {
                where: { status: "SCHEDULED" },
                select: { id: true, tuteeId: true, status: true },
              },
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
      const cohortParticipantIds = [
        ...new Set(
          visibleCohorts.flatMap((cohort) =>
            (cohort.participants ?? [])
              .filter((participant) => participant.status === "SCHEDULED")
              .map((participant) => participant.id)
              .filter((id) => !participantAuthorityById.has(id)),
          ),
        ),
      ];
      const planIds = [
        ...new Set(
          [
            ...visibleCohorts.map((cohort) => cohort.planId),
            ...visibleParticipants.map(
              (participant) => participant.cohort?.planId,
            ),
          ].filter((id): id is string => !!id),
        ),
      ];
      const [rooms, cohortParticipantAuthorities, tuteeExcuses] =
        await Promise.all([
          roomIds.length
            ? tx.room.findMany({
                where: { id: { in: roomIds } },
                select: { id: true, name: true },
              })
            : Promise.resolve([]),
          cohortParticipantIds.length
            ? tx.sessionParticipantExecution.findMany({
                where: { participantId: { in: cohortParticipantIds } },
                select: { participantId: true, tuteeId: true },
              })
            : Promise.resolve([]),
          planIds.length
            ? tx.sessionTuteeExcuse.findMany({
                where: { cohort: { planId: { in: planIds } } },
                select: {
                  cohortId: true,
                  tuteeId: true,
                  status: true,
                  version: true,
                  updatedAt: true,
                  cohort: { select: { planId: true } },
                },
              })
            : Promise.resolve([]),
        ]);
      for (const mapping of cohortParticipantAuthorities) {
        participantAuthorityById.set(mapping.participantId, mapping.tuteeId);
      }
      const excusesByCohortId = new Map<
        string,
        (typeof tuteeExcuses)[number][]
      >();
      const excusesByPlanId = new Map<
        string,
        (typeof tuteeExcuses)[number][]
      >();
      for (const excuse of tuteeExcuses) {
        const byCohort = excusesByCohortId.get(excuse.cohortId);
        if (byCohort) byCohort.push(excuse);
        else excusesByCohortId.set(excuse.cohortId, [excuse]);

        const byPlan = excusesByPlanId.get(excuse.cohort.planId);
        if (byPlan) byPlan.push(excuse);
        else excusesByPlanId.set(excuse.cohort.planId, [excuse]);
      }
      const locations = new Map(rooms.map((room) => [room.id, room.name]));
      const events: SessionCalendarEvent[] = visibleCohorts.map((cohort) => {
        const refreshSchedule = refreshSchedules.get(cohort.plan.termId);
        const cohortExcuses = excusesByCohortId.get(cohort.id) ?? [];
        const scheduledParticipants = (cohort.participants ?? [])
          .filter((participant) => participant.status === "SCHEDULED")
          .map((participant) => {
            const authorityTuteeId = participantAuthorityById.get(
              participant.id,
            );
            return {
              tuteeIds:
                authorityTuteeId && authorityTuteeId !== participant.tuteeId
                  ? [participant.tuteeId, authorityTuteeId]
                  : [participant.tuteeId],
            };
          });
        const allTuteesExcused = areAllScheduledCohortParticipantsExcused(
          scheduledParticipants,
          cohortExcuses,
        );
        return {
          uid: `cohort-${cohort.id}@shbs-session`,
          // Source versions also advance before maintenance catches up; cancellation,
          // excuse transitions, or replacement never send an older SEQUENCE for the
          // same stable UID.
          revision: computeSessionCalendarRevision({
            baseVersion: cohort.version,
            refreshVersion: refreshSchedule?.version ?? 0,
            excuseVersions: cohortExcuses.map((excuse) => excuse.version),
          }),
          startsAt: cohort.startsAt,
          endsAt: cohort.endsAt,
          updatedAt: latestTimestamp(cohort.updatedAt, [
            refreshSchedule?.updatedAt,
            ...cohortExcuses.map((excuse) => excuse.updatedAt),
          ]),
          cancelled:
            cohort.status === "CANCELLED" ||
            cohort.refreshSuppressed ||
            allTuteesExcused ||
            (!cohort.sessions.length &&
              cohort.status !== "RECORDED" &&
              sessionRefreshSuppressed(cohort, refreshSchedule, now)),
          location: cohort.online
            ? "Online / 线上"
            : locations.get(cohort.roomId ?? ""),
        };
      });
      for (const participant of visibleParticipants) {
        const cohort = participant.cohort;
        if (
          !cohort ||
          !["SCHEDULED", "RECORDED", "CANCELLED"].includes(cohort.status)
        )
          continue;
        const refreshSchedule = refreshSchedules.get(cohort.plan.termId);
        const authorityTuteeId = participantAuthorityById.get(participant.id);
        const participantTuteeIds =
          authorityTuteeId && authorityTuteeId !== participant.tuteeId
            ? [participant.tuteeId, authorityTuteeId]
            : [participant.tuteeId];
        const participantTuteeIdSet = new Set(participantTuteeIds);
        const cohortExcuses = excusesByCohortId.get(cohort.id) ?? [];
        const participantExcused = isParticipantEffectivelyExcused(
          participantTuteeIds,
          cohortExcuses,
        );
        // Retain excuse version contributions across every cohort in the same plan so
        // moving/splitting a participant onto a fresh cohort never regresses SEQUENCE.
        const participantPlanExcuses = (
          excusesByPlanId.get(cohort.planId) ?? []
        ).filter((excuse) => participantTuteeIdSet.has(excuse.tuteeId));
        events.push({
          uid: `commitment-${participant.id}@shbs-session`,
          revision: computeSessionCalendarRevision({
            baseVersion: participant.version,
            refreshVersion: refreshSchedule?.version ?? 0,
            excuseVersions: participantPlanExcuses.map(
              (excuse) => excuse.version,
            ),
          }),
          startsAt: cohort.startsAt,
          endsAt: cohort.endsAt,
          updatedAt: latestTimestamp(participant.updatedAt, [
            cohort.updatedAt,
            refreshSchedule?.updatedAt,
            ...participantPlanExcuses.map((excuse) => excuse.updatedAt),
          ]),
          cancelled:
            participant.status === "CANCELLED" ||
            cohort.status === "CANCELLED" ||
            cohort.refreshSuppressed ||
            participantExcused ||
            (!cohort.sessions.length &&
              cohort.status !== "RECORDED" &&
              sessionRefreshSuppressed(cohort, refreshSchedule, now)),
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

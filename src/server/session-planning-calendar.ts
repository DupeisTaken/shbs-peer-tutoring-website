import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { Prisma } from "../../generated/prisma";
import { EXTRA_SOURCE_GENERATION_PREFIX } from "~/lib/session-planning";
import {
  computeSessionCalendarRevision,
  isParticipantEffectivelyExcused,
  MAX_ICS_SEQUENCE,
  renderSessionCalendar,
  type SessionCalendarEvent,
} from "~/lib/session-calendar";
import type { TuteeExcuseStatus } from "~/lib/tutee-excuse";
import { portalAccess } from "~/lib/portal-access";
import { lockAccountProfile } from "~/server/account-profile";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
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

export interface CalendarRecordedSessionSnapshot {
  id: string;
  mergeGroupId?: string | null;
  tutorStatus?: string | null;
  updatedAt?: Date;
  tutees?: readonly {
    tuteeId: string;
    status: string;
  }[];
}

/** Expand participant tutee IDs across active consolidation chains (including
 * intermediate hops such as tutee1 -> tutee2 -> tutee3) so excuses and recorded
 * SessionTutee rows match regardless of which hop in the chain they were keyed on. */
export function expandConsolidatedTuteeIds(
  seedIds: readonly string[],
  consolidations: readonly { sourceId: string; targetId: string }[],
): string[] {
  const expanded = new Set<string>(seedIds);
  if (expanded.size === 0 || consolidations.length === 0) {
    return [...expanded];
  }
  const neighbors = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    const list = neighbors.get(from);
    if (list) list.push(to);
    else neighbors.set(from, [to]);
  };
  for (const row of consolidations) {
    link(row.sourceId, row.targetId);
    link(row.targetId, row.sourceId);
  }
  const queue = [...expanded];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const next of neighbors.get(current) ?? []) {
      if (!expanded.has(next)) {
        expanded.add(next);
        queue.push(next);
      }
    }
  }
  return [...expanded];
}

/** Tutee IDs recorded PRESENT on a held (non-TUTOR_ABSENT) session for a cohort. */
export function recordedPresentTuteeIds(
  sessions: readonly CalendarRecordedSessionSnapshot[],
): Set<string> {
  const present = new Set<string>();
  for (const session of sessions) {
    if (session.tutorStatus === "TUTOR_ABSENT") continue;
    for (const row of session.tutees ?? []) {
      if (row.status === "PRESENT") {
        present.add(row.tuteeId);
      }
    }
  }
  return present;
}

/** True when a participant has an effective excuse on the cohort and was NOT
 * recorded PRESENT on a held session for that cohort. */
export function isParticipantExcusedWithoutPresentAttendance(
  participantTuteeIds: readonly string[],
  cohortExcuses: readonly { tuteeId: string; status: TuteeExcuseStatus }[],
  presentTuteeIds: ReadonlySet<string>,
): boolean {
  if (participantTuteeIds.some((id) => presentTuteeIds.has(id))) {
    return false;
  }
  return isParticipantEffectivelyExcused(participantTuteeIds, cohortExcuses);
}

/** True when a cohort has at least one scheduled participant and every scheduled
 * participant is effectively excused without being recorded PRESENT on a held session. */
export function areAllScheduledParticipantsExcusedWithoutPresentAttendance(
  scheduledParticipants: readonly { tuteeIds: readonly string[] }[],
  cohortExcuses: readonly { tuteeId: string; status: TuteeExcuseStatus }[],
  presentTuteeIds: ReadonlySet<string>,
): boolean {
  if (scheduledParticipants.length === 0) return false;
  return scheduledParticipants.every((participant) =>
    isParticipantExcusedWithoutPresentAttendance(
      participant.tuteeIds,
      cohortExcuses,
      presentTuteeIds,
    ),
  );
}

/** Monotonic revision contribution from recorded attendance on a cohort.
 * Returns 0 when no matching recorded session exists, 1 on initial recording,
 * and strictly increments by 1 for each append-only attendance correction
 * (keyed by primary block ID `mergeGroupId ?? id`), independent of wall-clock
 * timestamps, sub-second quantization, or cross-server clock skew. */
export function computeRecordedAttendanceRevision(
  sessions: readonly CalendarRecordedSessionSnapshot[],
  participantTuteeIds?: readonly string[],
  correctionCountByBlockId?: ReadonlyMap<string, number>,
): number {
  const idSet = participantTuteeIds ? new Set(participantTuteeIds) : null;
  const relevant = idSet
    ? sessions.filter((session) =>
        (session.tutees ?? []).some((row) => idSet.has(row.tuteeId)),
      )
    : sessions;
  if (relevant.length === 0) return 0;
  const blockIds = new Set(
    relevant.map((session) => session.mergeGroupId ?? session.id),
  );
  let totalCorrections = 0;
  if (correctionCountByBlockId) {
    for (const blockId of blockIds) {
      const count = correctionCountByBlockId.get(blockId) ?? 0;
      if (Number.isFinite(count) && count > 0) {
        totalCorrections += Math.floor(count);
      }
    }
  }
  return Math.min(MAX_ICS_SEQUENCE, 1 + totalCorrections);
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
    // Acquire canonical period/identity/account locks before reading live audience
    // so rotation serializes against concurrent combine/departure/revocation/delete
    // writers (skipped only on minimal unit-test mocks without `$queryRaw`).
    if (typeof tx.$queryRaw === "function") {
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      await lockAccountProfile(tx, userId);
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    }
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
    if (typeof tx.$queryRaw === "function") {
      await lockUsernameNamespace(tx);
      await lockAccountProfile(tx, userId);
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    }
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
      // Keep recent cancellations long enough for slow subscription refresh. Do not
      // truncate a large feed silently: dropping events can erase cached commitments.
      const since = new Date(now.getTime() - 120 * 86_400_000);
      const [refreshSchedules, executedPlans, executedParticipants] =
        await Promise.all([
          readSessionRefreshSchedules(tx),
          audience.tutorId
            ? tx.sessionPlanExecution.findMany({
                where: { tutorId: audience.tutorId },
                select: { planId: true },
              })
            : Promise.resolve([]),
          audience.tuteeIds.length
            ? tx.sessionParticipantExecution.findMany({
                where: { tuteeId: { in: audience.tuteeIds } },
                select: { participantId: true },
              })
            : Promise.resolve([]),
        ]);
      const executedPlanIds = executedPlans.map((row) => row.planId);
      const executedParticipantIds = executedParticipants.map(
        (row) => row.participantId,
      );
      const cohortInclude = {
        plan: { select: { termId: true } },
        sessions: {
          select: {
            id: true,
            mergeGroupId: true,
            tutorStatus: true,
            updatedAt: true,
            tutees: {
              select: {
                tuteeId: true,
                status: true,
              },
            },
          },
        },
        participants: {
          where: { status: "SCHEDULED" },
          select: { id: true, tuteeId: true, status: true },
        },
      } satisfies Prisma.SessionPlanCohortInclude;
      const cohortWindowWhere = {
        status: { in: ["SCHEDULED", "RECORDED", "CANCELLED"] },
        OR: [
          { startsAt: { gte: since } },
          { status: "CANCELLED", updatedAt: { gte: since } },
        ],
      } satisfies Prisma.SessionPlanCohortWhereInput;
      const participantInclude = {
        cohort: {
          include: {
            plan: { select: { termId: true } },
            sessions: {
              select: {
                id: true,
                mergeGroupId: true,
                tutorStatus: true,
                updatedAt: true,
                tutees: {
                  select: {
                    tuteeId: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
      } satisfies Prisma.SessionPlanParticipantInclude;
      const participantCommonWhere = {
        plan: {
          generationKey: {
            not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
          },
        },
        status: { in: ["SCHEDULED", "CANCELLED"] },
        cohort: {
          is: {
            status: { in: ["SCHEDULED", "RECORDED", "CANCELLED"] },
          },
        },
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
      } satisfies Prisma.SessionPlanParticipantWhereInput;
      const [cohorts, participants] = await Promise.all([
        (async () => {
          if (!audience.tutorId) return [];
          const nativeQuery = tx.sessionPlanCohort.findMany({
            where: {
              plan: {
                generationKey: {
                  not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                },
                tutorId: audience.tutorId,
              },
              ...cohortWindowWhere,
            },
            orderBy: [{ startsAt: "asc" }, { id: "asc" }],
            include: cohortInclude,
            take: 5001,
          });
          if (!executedPlanIds.length) return nativeQuery;
          const [nativeRows, executedRows] = await Promise.all([
            nativeQuery,
            tx.sessionPlanCohort.findMany({
              where: {
                planId: { in: executedPlanIds },
                plan: {
                  generationKey: {
                    not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                  },
                },
                ...cohortWindowWhere,
              },
              orderBy: [{ startsAt: "asc" }, { id: "asc" }],
              include: cohortInclude,
              take: 5001,
            }),
          ]);
          const byId = new Map<string, (typeof nativeRows)[number]>();
          for (const row of nativeRows) byId.set(row.id, row);
          for (const row of executedRows) byId.set(row.id, row);
          return [...byId.values()].sort(
            (a, b) =>
              a.startsAt.getTime() - b.startsAt.getTime() ||
              (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          );
        })(),
        (async () => {
          if (!audience.tuteeIds.length) return [];
          const nativeQuery = tx.sessionPlanParticipant.findMany({
            where: {
              tuteeId: { in: audience.tuteeIds },
              ...participantCommonWhere,
            },
            include: participantInclude,
            orderBy: { id: "asc" },
            take: 5001,
          });
          if (!executedParticipantIds.length) return nativeQuery;
          const [nativeRows, executedRows] = await Promise.all([
            nativeQuery,
            tx.sessionPlanParticipant.findMany({
              where: {
                id: { in: executedParticipantIds },
                ...participantCommonWhere,
              },
              include: participantInclude,
              orderBy: { id: "asc" },
              take: 5001,
            }),
          ]);
          const byId = new Map<string, (typeof nativeRows)[number]>();
          for (const row of nativeRows) byId.set(row.id, row);
          for (const row of executedRows) byId.set(row.id, row);
          return [...byId.values()].sort((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
          );
        })(),
      ]);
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
      const recordedSessionBlockIds = [
        ...new Set(
          [
            ...visibleCohorts.flatMap((cohort) => cohort.sessions),
            ...visibleParticipants.flatMap(
              (participant) => participant.cohort?.sessions ?? [],
            ),
          ].map((session) => session.mergeGroupId ?? session.id),
        ),
      ];
      const [
        rooms,
        cohortParticipantAuthorities,
        tuteeExcuses,
        attendanceCorrectionLogs,
        tuteeConsolidations,
      ] = await Promise.all([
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
        recordedSessionBlockIds.length &&
        typeof tx.auditLog?.findMany === "function"
          ? tx.auditLog.findMany({
              where: {
                entity: "Session",
                operation: "corrections.correctAttendance",
                entityId: { in: recordedSessionBlockIds },
              },
              select: {
                entityId: true,
                createdAt: true,
              },
            })
          : Promise.resolve([]),
        (visibleCohorts.length || visibleParticipants.length) &&
        typeof tx.participantConsolidation?.findMany === "function"
          ? tx.participantConsolidation.findMany({
              where: { kind: "TUTEE", active: true },
              select: { sourceId: true, targetId: true },
            })
          : Promise.resolve([]),
      ]);
      const correctionCountByBlockId = new Map<string, number>();
      const latestCorrectionAtByBlockId = new Map<string, Date>();
      for (const entry of attendanceCorrectionLogs) {
        if (!entry.entityId) continue;
        correctionCountByBlockId.set(
          entry.entityId,
          (correctionCountByBlockId.get(entry.entityId) ?? 0) + 1,
        );
        const existing = latestCorrectionAtByBlockId.get(entry.entityId);
        if (!existing || entry.createdAt.getTime() > existing.getTime()) {
          latestCorrectionAtByBlockId.set(entry.entityId, entry.createdAt);
        }
      }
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
        const presentTuteeIds = recordedPresentTuteeIds(cohort.sessions);
        const attendanceRevision = computeRecordedAttendanceRevision(
          cohort.sessions,
          undefined,
          correctionCountByBlockId,
        );
        const cohortCorrectionDates = [
          ...new Set(
            cohort.sessions.map((session) => session.mergeGroupId ?? session.id),
          ),
        ].map((blockId) => latestCorrectionAtByBlockId.get(blockId));
        const scheduledParticipants = (cohort.participants ?? [])
          .filter((participant) => participant.status === "SCHEDULED")
          .map((participant) => {
            const authorityTuteeId = participantAuthorityById.get(
              participant.id,
            );
            const seedIds =
              authorityTuteeId && authorityTuteeId !== participant.tuteeId
                ? [participant.tuteeId, authorityTuteeId]
                : [participant.tuteeId];
            return {
              tuteeIds: expandConsolidatedTuteeIds(seedIds, tuteeConsolidations),
            };
          });
        const allTuteesExcused =
          areAllScheduledParticipantsExcusedWithoutPresentAttendance(
            scheduledParticipants,
            cohortExcuses,
            presentTuteeIds,
          );
        return {
          uid: `cohort-${cohort.id}@shbs-session`,
          // Source versions also advance before maintenance catches up; cancellation,
          // excuse transitions, recorded attendance, or replacement never send an
          // older SEQUENCE for the same stable UID.
          revision: computeSessionCalendarRevision({
            baseVersion: cohort.version,
            refreshVersion: refreshSchedule?.version ?? 0,
            excuseVersions: [
              ...cohortExcuses.map((excuse) => excuse.version),
              ...(attendanceRevision > 0 ? [attendanceRevision] : []),
            ],
          }),
          startsAt: cohort.startsAt,
          endsAt: cohort.endsAt,
          updatedAt: latestTimestamp(cohort.updatedAt, [
            refreshSchedule?.updatedAt,
            ...cohortExcuses.map((excuse) => excuse.updatedAt),
            ...cohort.sessions.map((session) => session.updatedAt),
            ...cohortCorrectionDates,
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
        const seedTuteeIds =
          authorityTuteeId && authorityTuteeId !== participant.tuteeId
            ? [participant.tuteeId, authorityTuteeId]
            : [participant.tuteeId];
        const participantTuteeIds = expandConsolidatedTuteeIds(
          seedTuteeIds,
          tuteeConsolidations,
        );
        const participantTuteeIdSet = new Set(participantTuteeIds);
        const cohortExcuses = excusesByCohortId.get(cohort.id) ?? [];
        const presentTuteeIds = recordedPresentTuteeIds(cohort.sessions);
        const participantExcused = isParticipantExcusedWithoutPresentAttendance(
          participantTuteeIds,
          cohortExcuses,
          presentTuteeIds,
        );
        const participantSessions = cohort.sessions.filter((session) =>
          (session.tutees ?? []).some((row) =>
            participantTuteeIdSet.has(row.tuteeId),
          ),
        );
        const participantCorrectionDates = [
          ...new Set(
            participantSessions.map(
              (session) => session.mergeGroupId ?? session.id,
            ),
          ),
        ].map((blockId) => latestCorrectionAtByBlockId.get(blockId));
        const attendanceRevision = computeRecordedAttendanceRevision(
          cohort.sessions,
          participantTuteeIds,
          correctionCountByBlockId,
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
            excuseVersions: [
              ...participantPlanExcuses.map((excuse) => excuse.version),
              ...(attendanceRevision > 0 ? [attendanceRevision] : []),
            ],
          }),
          startsAt: cohort.startsAt,
          endsAt: cohort.endsAt,
          updatedAt: latestTimestamp(participant.updatedAt, [
            cohort.updatedAt,
            refreshSchedule?.updatedAt,
            ...participantPlanExcuses.map((excuse) => excuse.updatedAt),
            ...participantSessions.map((session) => session.updatedAt),
            ...participantCorrectionDates,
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

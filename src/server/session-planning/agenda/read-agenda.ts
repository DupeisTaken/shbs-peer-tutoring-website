import type { Prisma } from "../../../../generated/prisma";
import {
  EXTRA_SOURCE_PLAN_KIND,
  EXTRA_SOURCE_GENERATION_PREFIX,
  planningWeeks,
  extraSessionWindowStatus,
} from "~/lib/session-planning";
import { termDateKey } from "~/lib/period-end-date";
import { readSessionRefreshSchedules } from "../refresh-boundary";
import { sessionNoticeContext } from "~/server/session-planning-notice-copy";
import { createProgramDateTimeParser } from "~/lib/program-time";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import { type DomainDb, inTransaction } from "~/server/transactions";
import { isLivePrismaClient } from "~/server/db-scope";
import { getProgramAgendaSettings } from "~/server/program/timing-settings-reader";
import { DEFAULT_PROGRAM_TIMING_SETTINGS } from "~/lib/program-timing";
import { executionAssignments } from "~/server/participant-execution";
import { type Actor, requestInclude, extraPairingInclude } from "../core";
import { pauseRanges } from "../pause-policy";
import type { RecurringSchedule, PairingScheduleDetail } from "../schedule-calc";
import {
  agendaActorContext,
  agendaCohortBaseSelect,
  agendaCohortWithTermSelect,
  type AgendaCohortRow,
  toAgendaCohortRow,
  loadCohortExcuses,
} from "./shared";
import { projectLiveAgendaCohorts } from "./cohort-projection";
import { resolveActiveExtraPairingSources } from "./extra-sources";
import {
  loadFormalizableSuggestions,
  filterAndProjectVisibleSuggestions,
} from "./suggestions";
import { projectAgendaRequests } from "./requests";

export async function readSessionAgenda(
  db: DomainDb,
  actor: Actor,
  role: "tutor" | "tutee",
  now = new Date(),
  options: {
    includeRecurringSchedule?: boolean;
    compactNotices?: boolean;
    activeCalendarOnly?: boolean;
  } = {},
) {
  return inTransaction(
    db,
    async (tx) => {
      const context = await agendaActorContext(tx, actor, role);
      const { owned, account, tutor, visibility, allowedPlanIds } = context;
      const hasVisiblePlans =
        !isLivePrismaClient(tx) ||
        allowedPlanIds === null ||
        allowedPlanIds.length > 0;
      const planScopeWhere: Prisma.SessionPlanCohortWhereInput =
        allowedPlanIds !== null
          ? { planId: { in: allowedPlanIds } }
          : { plan: visibility };
      const includeTermForMoves = Boolean(
        options.includeRecurringSchedule && role === "tutor",
      );
      const hydrateCohortsByWhere = async (
        where: Prisma.SessionPlanCohortWhereInput,
      ): Promise<AgendaCohortRow[]> => {
        if (includeTermForMoves) {
          return (
            await tx.sessionPlanCohort.findMany({
              where,
              select: agendaCohortWithTermSelect,
            })
          ).map(toAgendaCohortRow);
        }
        return (
          await tx.sessionPlanCohort.findMany({
            where,
            select: agendaCohortBaseSelect,
          })
        ).map(toAgendaCohortRow);
      };
      const agendaSettings = await getProgramAgendaSettings(tx);
      const timeZone = agendaSettings.timeZone;
      const publication = {
        ...planningWeeks(now, timeZone),
        timeZone,
        normalized: 0,
      };
      const [requests, tutoringPauses, refreshSchedules] = await Promise.all([
        hasVisiblePlans
          ? tx.sessionPlanningRequest.findMany({
              where: {
                ...(allowedPlanIds !== null
                  ? { planId: { in: allowedPlanIds } }
                  : { plan: visibility }),
                status: { in: ["PENDING", "SPLIT_REQUESTED"] },
              },
              include: requestInclude,
              orderBy: { createdAt: "desc" },
              take: 100,
            })
          : Promise.resolve([]),
        pauseRanges(tx),
        readSessionRefreshSchedules(tx),
      ]);
      const { suggestions, suggestionCohortsById } =
        await loadFormalizableSuggestions(tx, {
          hasVisiblePlans,
          allowedPlanIds,
          visibility,
          planScopeWhere,
          role,
          owned,
          now,
          refreshSchedules,
          tutoringPauses,
          hydrateCohortsByWhere,
        });
      const cachedSourceCohorts = [
        ...new Set([
          ...suggestions.map((suggestion) => suggestion.cohortId),
          ...requests.map((request) => request.cohortId),
        ]),
      ].flatMap((id) => {
        const row = suggestionCohortsById.get(id);
        return row ? [row] : [];
      });
      const sourceIds = [
        ...new Set(
          requests
            .map((request) => request.cohortId)
            .filter((id) => !suggestionCohortsById.has(id)),
        ),
      ];
      // Bound publication and overdue work independently: old attendance backlog
      // cannot consume every slot and hide this week's actionable sessions. Sources
      // of loaded requests/suggestions remain available regardless of those limits.
      // Query bounded cohort IDs first, deduplicate, then hydrate ONCE with a narrow select.
      const nonExtraPlanFilter: Prisma.SessionPlanWhereInput =
        allowedPlanIds !== null
          ? {
              AND: [
                {
                  generationKey: {
                    not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                  },
                },
              ],
            }
          : {
              AND: [
                visibility,
                {
                  generationKey: {
                    not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                  },
                },
              ],
            };
      const [windowIdRows, backlogIdRows, futureExtraIdRows] = hasVisiblePlans
        ? await Promise.all([
            tx.sessionPlanCohort.findMany({
              where: {
                ...(allowedPlanIds !== null
                  ? { planId: { in: allowedPlanIds } }
                  : {}),
                plan: nonExtraPlanFilter,
                refreshSuppressed: false,
                date: { gte: publication.start, lte: publication.end },
              },
              select: { id: true },
              orderBy: [{ startsAt: "asc" }, { id: "asc" }],
              take: 300,
            }),
            tx.sessionPlanCohort.findMany({
              where: {
                ...(allowedPlanIds !== null
                  ? { planId: { in: allowedPlanIds } }
                  : {}),
                plan: nonExtraPlanFilter,
                refreshSuppressed: false,
                endsAt: { lte: now },
                status: "SCHEDULED",
                sessions: { none: {} },
              },
              select: { id: true },
              orderBy: [{ startsAt: "desc" }, { id: "desc" }],
              take: 301,
            }),
            // All can manage agreed extras beyond the publication window. Keep this
            // live authority separate from read-only historical regular sessions.
            tx.sessionPlanCohort.findMany({
              where: {
                ...(allowedPlanIds !== null
                  ? { planId: { in: allowedPlanIds } }
                  : {}),
                plan:
                  allowedPlanIds !== null
                    ? { kind: "EXTRA" }
                    : { AND: [visibility, { kind: "EXTRA" }] },
                refreshSuppressed: false,
                date: { gt: publication.end },
                startsAt: { gt: now },
                status: "SCHEDULED",
                sessions: { none: {} },
              },
              select: { id: true },
              orderBy: [{ startsAt: "asc" }, { id: "asc" }],
              take: 300,
            }),
          ])
        : [[], [], []];
      const neededCohortIds = [
        ...new Set([
          ...windowIdRows.map((row) => row.id),
          ...backlogIdRows.slice(0, 300).map((row) => row.id),
          ...sourceIds,
          ...futureExtraIdRows.map((row) => row.id),
        ]),
      ];
      const cachedNeededCohorts = neededCohortIds.flatMap((id) => {
        const row = suggestionCohortsById.get(id);
        return row ? [row] : [];
      });
      const toHydrateIds = neededCohortIds.filter(
        (id) => !suggestionCohortsById.has(id),
      );
      const hydratedRows = toHydrateIds.length
        ? await hydrateCohortsByWhere({
            ...planScopeWhere,
            id: { in: toHydrateIds },
          })
        : [];
      const rows = [
        ...new Map(
          [
            ...hydratedRows,
            ...cachedNeededCohorts,
            ...cachedSourceCohorts,
          ].map((row) => [row.id, row]),
        ).values(),
      ].sort(
        (left, right) =>
          left.startsAt.getTime() - right.startsAt.getTime() ||
          left.id.localeCompare(right.id),
      );
      const [roomRows, calendar, excusesByCohort] = await Promise.all([
        tx.room.findMany({
          orderBy: { name: "asc" },
          select: { id: true, name: true },
        }),
        tx.schoolCalendarDay.findMany(),
        loadCohortExcuses(
          tx,
          rows.map((row) => row.id),
        ),
      ]);
      const roomNameById = new Map(
        roomRows.map((room) => [room.id, room.name]),
      );
      const calendarSnapshot = createSchoolCalendarSnapshot(calendar);
      const rowById = new Map(rows.map((row) => [row.id, row]));
      const plansWithPendingMoveBlocker = new Set<string>();
      for (const req of requests) {
        if (
          req.kind !== "EXTRA" &&
          (req.status === "PENDING" || req.status === "SPLIT_REQUESTED")
        ) {
          plansWithPendingMoveBlocker.add(req.planId);
        }
      }
      const tuteeNameById = new Map<string, string>();
      for (const item of rows) {
        for (const person of item.plan.participants) {
          if (!tuteeNameById.has(person.tuteeId)) {
            tuteeNameById.set(person.tuteeId, person.tutee.englishName);
          }
        }
      }
      // Read execution only for the bounded agenda results. Published actors and
      // roster keys remain the evidence used to match consent and personal access.
      const liveRows = rows.filter((row) => !row.sessions.length);
      const planIds = [...new Set(liveRows.map((row) => row.planId))];
      const relevantPlans =
        role === "tutee"
          ? [
              ...rows.map((row) => row.plan),
              ...requests.map((request) => request.plan),
            ]
          : liveRows.map((row) => row.plan);
      const participantIds = [
        ...new Set(
          relevantPlans.flatMap((plan) =>
            plan.participants.map((person) => person.id),
          ),
        ),
      ];
      const currentResponses = requests.flatMap(
        (request) =>
          request.offers.find((offer) => offer.id === request.currentOfferId)
            ?.responses ?? [],
      );
      const [planExecutions, participantExecutions, responseExecutions] =
        await Promise.all([
          planIds.length
            ? tx.sessionPlanExecution.findMany({
                where: { planId: { in: planIds } },
              })
            : [],
          participantIds.length
            ? tx.sessionParticipantExecution.findMany({
                where: { participantId: { in: participantIds } },
                select: { participantId: true, tuteeId: true },
              })
            : [],
          currentResponses.length
            ? tx.sessionResponseExecution.findMany({
                where: {
                  responseId: {
                    in: currentResponses.map((response) => response.id),
                  },
                },
                select: {
                  responseId: true,
                  userId: true,
                  profileKind: true,
                  profileId: true,
                },
              })
            : [],
        ]);
      const executionByPlan = new Map(
        planExecutions.map((row) => [row.planId, row]),
      );
      // A dated move or mapped school day is not the recurring assignment's slot.
      // Only the extra-session picker requests current clocks; ordinary agenda
      // callers retain their existing projection and perform no additional read.
      const currentPairingIds = options.includeRecurringSchedule
        ? [
            ...new Set(
              rows.flatMap((row) => {
                const execution = executionByPlan.get(row.planId);
                const mappings = execution
                  ? new Map(
                      executionAssignments
                        .parse(execution.assignments)
                        .map((mapping) => [
                          mapping.sourcePairingId,
                          mapping.targetPairingId,
                        ]),
                    )
                  : null;
                return row.plan.assignments.map(
                  (assignment) =>
                    mappings?.get(assignment.pairingId) ?? assignment.pairingId,
                );
              }),
            ),
          ]
        : [];
      const canTutorWrite =
        role === "tutor" &&
        tutor?.status === "ACTIVE" &&
        !account.tutorAccessRevoked;
      const [currentPairings, tutorExtraPairings] = await Promise.all([
        currentPairingIds.length
          ? tx.pairing.findMany({
              where: { id: { in: currentPairingIds } },
              select: {
                id: true,
                dayOfWeek: true,
                startMin: true,
                endMin: true,
                scheduleConfirmed: true,
                roomId: true,
                scheduleEffectiveFrom: true,
              },
            })
          : Promise.resolve([]),
        canTutorWrite &&
        options.includeRecurringSchedule &&
        tutor?.id &&
        typeof tx.pairing?.findMany === "function"
          ? tx.pairing.findMany({
              where: {
                tutorId: tutor.id,
                term: { active: true },
                tutor: { status: "ACTIVE" },
              },
              include: extraPairingInclude,
              orderBy: { id: "asc" },
            })
          : Promise.resolve([]),
      ]);
      const extraPairingSources =
        !options.includeRecurringSchedule || !canTutorWrite
          ? undefined
          : tutorExtraPairings;
      const activeExtraPairingSources = await resolveActiveExtraPairingSources(
        tx,
        {
          extraPairingSources,
          today: publication.today,
          refreshSchedules,
          now,
          timeZone,
          roomNameById,
        },
      );
      const recurringSchedules = new Map<string, RecurringSchedule>(
        currentPairings.map(
          ({ id, dayOfWeek, startMin, endMin, scheduleConfirmed }) => [
            id,
            { dayOfWeek, startMin, endMin, scheduleConfirmed },
          ],
        ),
      );
      const currentPairingDetails = new Map<string, PairingScheduleDetail>(
        currentPairings.map(({ id, ...detail }) => [id, detail]),
      );
      const agendaDateTimeParser = options.includeRecurringSchedule
        ? createProgramDateTimeParser()
        : null;
      const executingStudent = new Map(
        participantExecutions.map((row) => [row.participantId, row.tuteeId]),
      );
      const executionByResponse = new Map(
        responseExecutions.map((row) => [row.responseId, row]),
      );
      const pendingIds = new Set(
        currentResponses
          .filter((response) => response.state === "PENDING")
          .map((response) => response.id),
      );
      const pendingExecutions = responseExecutions.filter((row) =>
        pendingIds.has(row.responseId),
      );
      const tutorIds = [
        ...new Set([
          ...planExecutions.map((row) => row.tutorId),
          ...pendingExecutions
            .filter((row) => row.profileKind === "TUTOR")
            .map((row) => row.profileId),
        ]),
      ];
      const studentIds = [
        ...new Set([
          ...executingStudent.values(),
          ...pendingExecutions
            .filter((row) => row.profileKind === "TUTEE")
            .map((row) => row.profileId),
        ]),
      ];
      const [tutorProfiles, studentProfiles] = await Promise.all([
        tutorIds.length
          ? tx.tutor.findMany({
              where: { id: { in: tutorIds } },
              select: { id: true, englishName: true },
            })
          : [],
        studentIds.length
          ? tx.tutee.findMany({
              where: { id: { in: studentIds } },
              select: { id: true, englishName: true },
            })
          : [],
      ]);
      const tutorNames = new Map(
        tutorProfiles.map((row) => [row.id, row.englishName]),
      );
      const studentNames = new Map(
        studentProfiles.map((row) => [row.id, row.englishName]),
      );
      const currentStudents = new Set(context.currentStudentIds);
      const ownedSources = (plan: {
        participants: readonly { id: string; tuteeId: string }[];
      }) =>
        plan.participants
          .filter((person) =>
            currentStudents.has(
              executingStudent.get(person.id) ?? person.tuteeId,
            ),
          )
          .map((person) => person.tuteeId);
      const cohorts = await projectLiveAgendaCohorts(tx, {
        rows,
        role,
        context,
        ownedSources,
        excusesByCohort,
        refreshSchedules,
        roomNameById,
        calendarSnapshot,
        tutoringPauses,
        now,
        includeRecurringSchedule: Boolean(options.includeRecurringSchedule),
        executionByPlan,
        executingStudent,
        tutorNames,
        studentNames,
        recurringSchedules,
        currentPairingDetails,
        plansWithPendingMoveBlocker,
        agendaDateTimeParser,
      });
      const projected = await projectAgendaRequests(tx, {
        requests,
        rowById,
        role,
        actor,
        owned,
        ownedSources,
        tutoringPauses,
        refreshSchedules,
        calendarSnapshot,
        executionByResponse,
        tutorNames,
        studentNames,
        now,
      });
      const notices = await tx.sessionNotice.findMany({
        where: options.compactNotices
          ? {
              recipientUserId: actor.id,
              OR: [{ status: { not: "SENT" } }, { event: "deadline_missed" }],
            }
          : { recipientUserId: actor.id },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          id: true,
          requestId: true,
          event: true,
          status: true,
          lastError: true,
          acceptedAt: true,
          createdAt: true,
          context: true,
        },
      });
      const referencedRequestCohortIds = new Set(
        projected.map((request) => request.cohortId),
      );
      const visibleCohorts = cohorts.filter(
        (cohort) =>
          cohort.kind !== EXTRA_SOURCE_PLAN_KIND ||
          referencedRequestCohortIds.has(cohort.id),
      );
      // Optional at the type boundary for older consumers/fixtures, but always
      // returned by this reader. Newest work is bounded without claiming a total.
      const projectedCohortById = new Map(
        visibleCohorts.map((cohort) => [cohort.id, cohort]),
      );
      const projectedSuggestions = await filterAndProjectVisibleSuggestions(
        tx,
        {
          suggestions,
          rowById,
          projectedCohortById,
          role,
          ownedSources,
          now,
          refreshSchedules,
          tutoringPauses,
          executionByPlan,
          executingStudent,
          studentNames,
          tuteeNameById,
        },
      );
      const backlogPage: { attendanceBacklogHasMore?: boolean } = {
        attendanceBacklogHasMore: backlogIdRows.length > 300,
      };
      const visibleCalendarDays = options.activeCalendarOnly
        ? calendar.filter(
            (day: { date: string; active?: boolean }) =>
              day.active !== false && day.date >= publication.start,
          )
        : calendar;
      const activeTerm =
        typeof tx.term?.findFirst === "function"
          ? await tx.term.findFirst({
              where: { active: true },
              orderBy: { createdAt: "desc" },
              select: { id: true, startDate: true, endDate: true },
            })
          : null;
      const activeTermStartDate = termDateKey(activeTerm?.startDate);
      const activeTermEndDate = termDateKey(activeTerm?.endDate);
      const activeTermRefresh = activeTerm
        ? refreshSchedules.get(activeTerm.id)
        : undefined;
      const extraSessionWindow = activeTerm
        ? {
            ...extraSessionWindowStatus({
              today: publication.today,
              termStartDate: activeTermStartDate,
              termEndDate: activeTermEndDate,
              refreshExecuteAt:
                activeTermRefresh?.state === "SCHEDULED"
                  ? activeTermRefresh.executeAt
                  : null,
              now,
              timeZone: publication.timeZone,
            }),
            endDate: activeTermEndDate,
          }
        : undefined;
      return {
        ...backlogPage,
        timeZone: publication.timeZone,
        ...(extraSessionWindow ? { extraSessionWindow } : {}),
        ...(agendaSettings.tuteeSessionExcuseCutoffDays !==
          DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffDays ||
        agendaSettings.tuteeSessionExcuseCutoffTimeEnabled !==
          DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffTimeEnabled ||
        agendaSettings.tuteeSessionExcuseCutoffMinutes !==
          DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffMinutes
          ? {
              tuteeExcuseCutoff: {
                cutoffDays: agendaSettings.tuteeSessionExcuseCutoffDays,
                cutoffTimeEnabled:
                  agendaSettings.tuteeSessionExcuseCutoffTimeEnabled,
                cutoffMinutes: agendaSettings.tuteeSessionExcuseCutoffMinutes,
              },
            }
          : {}),
        windowStart: publication.start,
        windowEnd: publication.end,
        canTutorWrite,
        ...(activeExtraPairingSources !== undefined
          ? { extraPairingSources: activeExtraPairingSources }
          : {}),
        weeklyPublication: {
          // Deprecated compatibility field; never expose the publisher's global
          // diagnostic count through an individual participant's agenda.
          unavailable: 0,
          normalized: publication.normalized,
          preparedThrough: publication.prepareEnd,
        },
        rooms: roomRows,
        ...(tutoringPauses.length
          ? {
              tutoringPauses: tutoringPauses.map(
                ({ date, endDate, schedulingEffect, active }) => ({
                  date,
                  endDate,
                  schedulingEffect,
                  active,
                }),
              ),
            }
          : {}),
        schoolCalendarDays: visibleCalendarDays.map(
          (day: {
            date: string;
            isSchoolDay: boolean;
            timetableWeekday?: number | null;
            active?: boolean;
          }) => ({
            date: day.date,
            isSchoolDay: day.isSchoolDay,
            timetableWeekday: day.timetableWeekday ?? null,
            active: day.active !== false,
          }),
        ),
        cohorts: visibleCohorts,
        requests: projected,
        suggestions: projectedSuggestions,
        notices: notices.map((row) => ({
          ...row,
          context: sessionNoticeContext(row.context),
          actionRequired: row.event === "deadline_missed",
        })),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { programDateKey } from "~/lib/program-time";
import { DEFAULT_PROGRAM_TIMING_SETTINGS } from "~/lib/program-timing";
import { type SchoolCalendarOverride } from "~/lib/school-calendar";
import {
  consolidateStudentSessionBlocks,
  paginateStudentSessionBlocks,
  selectBlockFeedback,
} from "~/lib/session-blocks";
import {
  executionSourceIdsBatch,
  supersededPairingIds,
} from "~/server/participant-execution";
import { filterCurrentSessionPlanIds } from "~/server/session-planning";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "~/server/session-planning/refresh-boundary";
import { filterPlanSubjectsForTutees } from "~/server/session-planning/tutee-excuse";
import { ownedStudentIds } from "~/server/student-ownership";
import { inTransaction, type DomainDb } from "~/server/transactions";
import { appealDeadline, shiftDateKey } from "./calendar";

export function getStudentPortalSnapshot(
  db: DomainDb,
  userId: string,
  input: {
    page: number;
    cardsPage?: number;
    appealsPage?: number;
  },
) {
  return inTransaction(
    db,
    async (tx) => {
      const [owned, user] = await Promise.all([
        ownedStudentIds(tx, userId),
        tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { studentId: true, name: true, email: true },
        }),
      ]);
      const cardsPage = input.cardsPage ?? input.page;
      const appealsPage = input.appealsPage ?? input.page;
      const ownedSet = new Set(owned);
      const pairingOwnerIds =
        user.studentId && !ownedSet.has(user.studentId)
          ? [...owned, user.studentId]
          : owned;
      const [
        studentRow,
        allOwnedPairings,
        sessionRows,
        cardRows,
        appealRows,
        programSettings,
      ] = await Promise.all([
        user.studentId
          ? tx.tutee.findUnique({
              where: { id: user.studentId },
              select: {
                id: true,
                englishName: true,
                status: true,
                intakeTermId: true,
              },
            })
          : Promise.resolve(null),
        // A verified account can retain several profiles across intakes. Query pairings once
        // across explicit ownership and project both `schedule` and `student.pairings` from it
        // instead of issuing duplicate Pairing/Room/Tutor/User joins.
        pairingOwnerIds.length
          ? tx.pairing.findMany({
              where: {
                term: { active: true },
                tutees: {
                  some: {
                    tuteeId: { in: pairingOwnerIds },
                  },
                },
              },
              orderBy: [
                { dayOfWeek: "asc" },
                { startMin: "asc" },
                { id: "asc" },
              ],
              select: {
                id: true,
                subject: true,
                timeSlotId: true,
                groupId: true,
                scheduleConfirmed: true,
                roomMode: true,
                roomNeedsAssignment: true,
                dayOfWeek: true,
                startMin: true,
                endMin: true,
                room: { select: { name: true } },
                tutor: {
                  select: {
                    englishName: true,
                    user: { select: { username: true } },
                  },
                },
                tutees: {
                  where: { tuteeId: { in: pairingOwnerIds } },
                  select: {
                    tuteeId: true,
                    tutee: { select: { status: true } },
                  },
                },
              },
            })
          : Promise.resolve([]),
        owned.length
          ? typeof tx.$queryRaw === "function"
            ? tx
                .$queryRaw<{ blockKey: string }[]>`
                    SELECT COALESCE(s."mergeGroupId", s.id) AS "blockKey"
                    FROM "SessionTutee" st
                    JOIN "Session" s ON s.id = st."sessionId"
                    WHERE st."tuteeId" = ANY(${owned}::text[])
                    GROUP BY COALESCE(s."mergeGroupId", s.id)
                    ORDER BY MAX(s.date) DESC, COALESCE(s."mergeGroupId", s.id) DESC
                    LIMIT 21 OFFSET ${input.page * 20}
                  `
                .then((rows) => ({
                  kind: "sql" as const,
                  blockKeys: rows.slice(0, 20).map((r) => r.blockKey),
                  sessionsMore: rows.length > 20,
                }))
            : tx.sessionTutee
                .findMany({
                  where: { tuteeId: { in: owned } },
                  select: {
                    tuteeId: true,
                    status: true,
                    absenceReason: true,
                    session: {
                      select: {
                        id: true,
                        mergeGroupId: true,
                        date: true,
                        pairing: { select: { subject: true } },
                      },
                    },
                  },
                })
                .then((rows) => ({
                  kind: "memory" as const,
                  ...paginateStudentSessionBlocks(rows, input.page, 20),
                }))
          : Promise.resolve({
              kind: "memory" as const,
              sessions: [],
              sessionsMore: false,
            }),
        owned.length
          ? tx.disciplinaryCard.findMany({
              where: { tuteeId: { in: owned } },
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 21,
              skip: cardsPage * 20,
              select: {
                id: true,
                color: true,
                reason: true,
                reviewStatus: true,
                createdAt: true,
              },
            })
          : Promise.resolve([]),
        owned.length
          ? tx.studentAppeal.findMany({
              where: { studentId: { in: owned } },
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 21,
              skip: appealsPage * 20,
            })
          : Promise.resolve([]),
        typeof tx.programSettings?.findUnique === "function"
          ? tx.programSettings.findUnique({
              where: { id: "program" },
              select: {
                timeZone: true,
                cardAppealWindowSchoolDays: true,
              },
            })
          : Promise.resolve(null),
      ]);
      const timeZone = programSettings?.timeZone ?? DEFAULT_TIME_ZONE;
      const cardAppealWindowSchoolDays =
        programSettings?.cardAppealWindowSchoolDays ??
        DEFAULT_PROGRAM_TIMING_SETTINGS.cardAppealWindowSchoolDays;
      const schedule = allOwnedPairings
        .filter((row) =>
          row.tutees.some(
            (pt) => ownedSet.has(pt.tuteeId) && pt.tutee.status !== "INACTIVE",
          ),
        )
        .map((row) => ({
          id: row.id,
          subject: row.subject,
          timeSlotId: row.timeSlotId,
          groupId: row.groupId,
          scheduleConfirmed: row.scheduleConfirmed,
          roomMode: row.roomMode,
          roomNeedsAssignment: row.roomNeedsAssignment,
          dayOfWeek: row.dayOfWeek,
          startMin: row.startMin,
          endMin: row.endMin,
          room: row.room,
          tutor: row.tutor,
        }));
      const studentPairingRows = studentRow
        ? allOwnedPairings.filter((row) =>
            row.tutees.some((pt) => pt.tuteeId === studentRow.id),
          )
        : [];
      const sessionsMore = sessionRows.sessionsMore;
      const cardsMore = cardRows.length > 20;
      const cards = cardRows.slice(0, 20);
      const appealsMore = appealRows.length > 20;
      const appeals = appealRows.slice(0, 20);

      const cardKeys = cards
        .map((card) => programDateKey(card.createdAt, timeZone))
        .sort();
      const candidates = [
        ...new Set([
          ...schedule.map((row) => row.id),
          ...studentPairingRows.map((row) => row.id),
        ]),
      ];
      const [
        calendar,
        appealedCardIds,
        consolidatedSessions,
        supersededList,
        selfExcuses,
      ] = await Promise.all([
        cards.length
          ? tx.schoolCalendarDay.findMany({
              where: {
                date: {
                  gte: cardKeys[0]!,
                  lte: shiftDateKey(cardKeys.at(-1)!, 366),
                },
              },
            })
          : Promise.resolve([] as SchoolCalendarOverride[]),
        // Appeal history is paginated independently, so derive the action state from every
        // card on this page instead of assuming its appeal appears on the same history page.
        cards.length
          ? tx.studentAppeal.findMany({
              where: {
                cardId: { in: cards.map((card) => card.id) },
                studentId: { in: owned },
              },
              select: { cardId: true, state: true },
            })
          : Promise.resolve([]),
        sessionRows.kind === "sql"
          ? sessionRows.blockKeys.length
            ? tx.sessionTutee
                .findMany({
                  where: {
                    tuteeId: { in: owned },
                    session: {
                      OR: [
                        { id: { in: sessionRows.blockKeys } },
                        { mergeGroupId: { in: sessionRows.blockKeys } },
                      ],
                    },
                  },
                  select: {
                    tuteeId: true,
                    status: true,
                    absenceReason: true,
                    session: {
                      select: {
                        id: true,
                        mergeGroupId: true,
                        date: true,
                        pairing: { select: { subject: true } },
                      },
                    },
                  },
                })
                .then((rawRows) => {
                  const blockOrder = new Map(
                    sessionRows.blockKeys.map((key, idx) => [key, idx]),
                  );
                  return consolidateStudentSessionBlocks(rawRows).sort(
                    (a, b) =>
                      (blockOrder.get(a.blockKey) ?? Number.MAX_SAFE_INTEGER) -
                      (blockOrder.get(b.blockKey) ?? Number.MAX_SAFE_INTEGER),
                  );
                })
            : Promise.resolve([])
          : Promise.resolve(sessionRows.sessions),
        // A transfer retains the original assignment for attendance. Both current
        // schedule views omit those originals, including independently owned profiles.
        supersededPairingIds(tx, candidates),
        owned.length && typeof tx.sessionTuteeExcuse?.findMany === "function"
          ? Promise.all([
              executionSourceIdsBatch(tx, "TUTEE", owned),
              typeof tx.scheduledProgramRefresh?.findMany === "function"
                ? readSessionRefreshSchedules(tx)
                : Promise.resolve(new Map<string, SessionRefreshSchedule>()),
            ]).then(async ([sourceMap, refreshSchedules]) => {
              const excuseTuteeIds = [
                ...new Set([...owned, ...[...sourceMap.values()].flat()]),
              ];
              const excuseTuteeIdSet = new Set(excuseTuteeIds);
              const pinnedParticipants =
                typeof tx.sessionParticipantExecution?.findMany ===
                  "function" &&
                typeof tx.sessionPlanParticipant?.findMany === "function"
                  ? await tx.sessionParticipantExecution
                      .findMany({
                        where: { tuteeId: { in: excuseTuteeIds } },
                        select: { participantId: true },
                      })
                      .then(async (rows) => {
                        if (!rows.length) return [];
                        const participants =
                          await tx.sessionPlanParticipant.findMany({
                            where: {
                              id: {
                                in: rows.map((r) => r.participantId),
                              },
                              status: "SCHEDULED",
                              cohortId: { not: null },
                            },
                            select: {
                              id: true,
                              cohortId: true,
                              tuteeId: true,
                            },
                          });
                        return participants.filter(
                          (
                            p,
                          ): p is {
                            id: string;
                            cohortId: string;
                            tuteeId: string;
                          } => p.cohortId !== null,
                        );
                      })
                  : [];
              const pinnedParticipantByKey = new Set(
                pinnedParticipants.map((p) => `${p.cohortId}\0${p.tuteeId}`),
              );
              const allParticipantTuteeIds = [
                ...new Set([
                  ...excuseTuteeIds,
                  ...pinnedParticipants.map((p) => p.tuteeId),
                ]),
              ];
              const rows = await tx.sessionTuteeExcuse.findMany({
                where: {
                  OR: [
                    { tuteeId: { in: excuseTuteeIds } },
                    ...pinnedParticipants.map((p) => ({
                      cohortId: p.cohortId,
                      tuteeId: p.tuteeId,
                    })),
                  ],
                  status: {
                    in: ["EXCUSED", "APPROVED", "PENDING_TUTOR", "REJECTED"],
                  },
                  cohort: {
                    status: "SCHEDULED",
                    sessions: { none: {} },
                    refreshSuppressed: false,
                    sourceInvalidated: false,
                    participants: {
                      some: {
                        tuteeId: { in: allParticipantTuteeIds },
                        status: "SCHEDULED",
                      },
                    },
                  },
                },
                orderBy: [{ cohort: { startsAt: "desc" } }, { id: "desc" }],
                select: {
                  id: true,
                  cohortId: true,
                  tuteeId: true,
                  status: true,
                  isLate: true,
                  reason: true,
                  submittedAt: true,
                  reviewedAt: true,
                  reviewNote: true,
                  cohort: {
                    select: {
                      planId: true,
                      date: true,
                      startsAt: true,
                      endsAt: true,
                      participants: {
                        where: {
                          tuteeId: { in: allParticipantTuteeIds },
                          status: "SCHEDULED",
                        },
                        select: { id: true, tuteeId: true },
                      },
                      plan: {
                        select: {
                          id: true,
                          termId: true,
                          tutorId: true,
                          assignments: {
                            orderBy: [
                              { primary: "desc" },
                              { subject: "asc" },
                              { pairingId: "asc" },
                            ],
                            select: {
                              pairingId: true,
                              subject: true,
                              tuteeIds: true,
                            },
                          },
                          continuationMembers: {
                            select: {
                              pairingId: true,
                              tuteeId: true,
                              releasedAt: true,
                            },
                          },
                          tutor: { select: { englishName: true } },
                        },
                      },
                    },
                  },
                },
              });
              if (rows.length === 0) return [];
              const now = new Date();
              const planIds = rows
                .map((row) => row.cohort.planId)
                .filter(
                  (planId): planId is string => typeof planId === "string",
                );
              const currentPlanIds =
                planIds.length > 0
                  ? await filterCurrentSessionPlanIds(tx, planIds, {
                      readOnly: true,
                    })
                  : null;
              const unsuppressedRows = rows.filter(
                (excuse) =>
                  (typeof excuse.cohort.planId !== "string" ||
                    !currentPlanIds ||
                    currentPlanIds.has(excuse.cohort.planId)) &&
                  !sessionRefreshSuppressed(
                    excuse.cohort,
                    refreshSchedules.get(excuse.cohort.plan.termId),
                    now,
                  ),
              );
              if (unsuppressedRows.length === 0) return [];
              const matchedParticipantIds = unsuppressedRows.flatMap(
                (excuse) => {
                  const matching = excuse.cohort.participants.find(
                    (p) => p.tuteeId === excuse.tuteeId,
                  );
                  return matching ? [matching.id] : [];
                },
              );
              const participantOverrides =
                matchedParticipantIds.length &&
                typeof tx.sessionParticipantExecution?.findMany === "function"
                  ? await tx.sessionParticipantExecution.findMany({
                      where: {
                        participantId: { in: matchedParticipantIds },
                      },
                      select: { participantId: true, tuteeId: true },
                    })
                  : [];
              const overrideTuteeByParticipantId = new Map(
                participantOverrides.map((o) => [o.participantId, o.tuteeId]),
              );
              const visibleRows = unsuppressedRows
                .filter((excuse) => {
                  const matching = excuse.cohort.participants.find(
                    (p) => p.tuteeId === excuse.tuteeId,
                  );
                  if (!matching) return false;
                  const overrideTuteeId = overrideTuteeByParticipantId.get(
                    matching.id,
                  );
                  if (overrideTuteeId) {
                    return excuseTuteeIdSet.has(overrideTuteeId);
                  }
                  return (
                    excuseTuteeIdSet.has(excuse.tuteeId) ||
                    pinnedParticipantByKey.has(
                      `${excuse.cohortId}\0${excuse.tuteeId}`,
                    )
                  );
                })
                .slice(0, 20);
              if (visibleRows.length === 0) return [];
              const planExecutions =
                typeof tx.sessionPlanExecution?.findMany === "function"
                  ? await tx.sessionPlanExecution.findMany({
                      where: {
                        planId: {
                          in: [
                            ...new Set(
                              visibleRows.map((e) => e.cohort.plan.id),
                            ),
                          ],
                        },
                      },
                      select: { planId: true, tutorId: true },
                    })
                  : [];
              const execTutorIdByPlanId = new Map(
                planExecutions.map((row) => [row.planId, row.tutorId]),
              );
              const overrideTutorIds = [
                ...new Set(
                  visibleRows.flatMap((excuse) => {
                    const execTutorId = execTutorIdByPlanId.get(
                      excuse.cohort.plan.id,
                    );
                    return execTutorId &&
                      execTutorId !== excuse.cohort.plan.tutorId
                      ? [execTutorId]
                      : [];
                  }),
                ),
              ];
              const overrideTutors =
                overrideTutorIds.length &&
                typeof tx.tutor?.findMany === "function"
                  ? await tx.tutor.findMany({
                      where: { id: { in: overrideTutorIds } },
                      select: { id: true, englishName: true },
                    })
                  : [];
              const overrideTutorNameById = new Map(
                overrideTutors.map((t) => [t.id, t.englishName]),
              );
              return visibleRows.map((excuse) => {
                const execTutorId = execTutorIdByPlanId.get(
                  excuse.cohort.plan.id,
                );
                const tutorName =
                  (execTutorId
                    ? overrideTutorNameById.get(execTutorId)
                    : undefined) ?? excuse.cohort.plan.tutor.englishName;
                const subjects = filterPlanSubjectsForTutees(
                  excuse.cohort.plan.assignments,
                  [excuse.tuteeId, ...excuseTuteeIds],
                  excuse.cohort.plan.continuationMembers,
                  excuse.cohort.startsAt,
                );
                return {
                  id: excuse.id,
                  cohortId: excuse.cohortId,
                  status: excuse.status,
                  isLate: excuse.isLate,
                  reason: excuse.reason,
                  submittedAt: excuse.submittedAt,
                  reviewedAt: excuse.reviewedAt,
                  reviewNote: excuse.reviewNote,
                  date: excuse.cohort.date,
                  startsAt: excuse.cohort.startsAt,
                  endsAt: excuse.cohort.endsAt,
                  subjects,
                  tutorName,
                };
              });
            })
          : Promise.resolve([]),
      ]);
      const allBlockSessionIds = [
        ...new Set(consolidatedSessions.flatMap((block) => block.sessionIds)),
      ];
      const feedback =
        owned.length && allBlockSessionIds.length
          ? await tx.studentFeedback.findMany({
              where: {
                studentId: { in: owned },
                sessionId: { in: allBlockSessionIds },
              },
            })
          : [];
      const appealedCards = new Set(appealedCardIds.map((row) => row.cardId));
      const appealedCardStates = new Map<
        string,
        "PENDING" | "UPHELD" | "REJECTED"
      >(
        appealedCardIds.flatMap((row) =>
          row.state === "PENDING" ||
          row.state === "UPHELD" ||
          row.state === "REJECTED"
            ? ([[row.cardId, row.state]] as const)
            : [],
        ),
      );
      const superseded = new Set(supersededList);
      return {
        serverNow: new Date().toISOString(),
        user,
        student: studentRow && {
          ...studentRow,
          pairings: studentPairingRows
            .filter((row) => !superseded.has(row.id))
            .map((row) => ({
              pairing: {
                subject: row.subject,
                timeSlotId: row.timeSlotId,
                scheduleConfirmed: row.scheduleConfirmed,
                roomMode: row.roomMode,
                roomNeedsAssignment: row.roomNeedsAssignment,
                dayOfWeek: row.dayOfWeek,
                startMin: row.startMin,
                endMin: row.endMin,
                room: row.room,
                tutor: row.tutor,
              },
            })),
        },
        schedule: schedule.filter((row) => !superseded.has(row.id)),
        sessions: consolidatedSessions.map((block) => ({
          status: block.status,
          absenceReason: block.absenceReason ?? null,
          session: block.session,
          feedback: selectBlockFeedback(
            block.session.id,
            block.sessionIds,
            feedback,
          ),
        })),
        sessionsMore,
        selfExcuses,
        cards: cards.map((c) => ({
          ...c,
          deadline: appealDeadline(
            c.createdAt,
            calendar,
            timeZone,
            cardAppealWindowSchoolDays,
          ),
          hasExistingAppeal: appealedCards.has(c.id),
          existingAppealState: appealedCardStates.get(c.id) ?? null,
        })),
        cardsMore,
        appeals,
        appealsMore,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

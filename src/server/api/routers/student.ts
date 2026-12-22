import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationCard } from "~/lib/notification-facts";
import {
  combineSessionSubjects,
  consolidateStudentSessionBlocks,
  isPrimaryBlockSession,
  paginateStudentSessionBlocks,
  selectBlockFeedback,
  sessionBlockKey,
} from "~/lib/session-blocks";
import { accountHistoryIds } from "~/server/account-history";
import { lockAccountProfile } from "~/server/account-profile-lock";
import {
  currentPolicy,
  findAccountPolicy,
  lockPolicy,
  publishedPolicy,
  requirePolicy,
} from "~/server/policy-acceptance";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  createTRPCRouter,
  protectedProcedure,
  adminProcedure,
} from "~/server/api/trpc";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import {
  applicablePolicySlugs,
  policyActionTarget,
  policySnapshotDocuments,
} from "~/lib/policy-evidence";
import { consumeStudentAction } from "~/server/student-workflow";
import { ownedStudentIds } from "~/server/student-ownership";
import {
  executionParticipantId,
  executionSourceIdsBatch,
  supersededPairingIds,
} from "~/server/participant-execution";
import { notifyAdmins, notifyUsers } from "~/server/notifications/create";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import { filterCurrentSessionPlanIds } from "~/server/session-planning";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-review";
import { assertFeatureEnabled } from "~/server/program/features";
import { requireSchoolParticipation } from "~/server/school-departure";
import { safeAuditSnapshot } from "~/server/audit/evidence";

import { getProgramTimeZone } from "~/server/program/time-zone";
import { getProgramTimingSettings } from "~/server/program/timing-settings";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "~/server/session-planning/refresh-boundary";
import { programDateKey, programDayEnd } from "~/lib/program-time";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import {
  resolveSchoolCalendarDay,
  schoolCalendarWrite,
  schoolCalendarHoliday,
  schoolCalendarHolidayUpdate,
  schoolCalendarHolidayReset,
  schoolCalendarReset,
  type SchoolCalendarOverride,
} from "~/lib/school-calendar";
import {
  saveSchoolCalendar,
  saveSchoolCalendarHoliday,
  updateSchoolCalendarHoliday,
  resetSchoolCalendarHoliday,
  resetSchoolCalendar,
} from "~/server/program/school-calendar";
import {
  planCardAppealDecision,
  type CardAppealDecisionPlan,
} from "~/lib/discipline";
import { filterPlanSubjectsForTutees } from "~/server/session-planning/tutee-excuse";
export { planCardAppealDecision, type CardAppealDecisionPlan };
const staff = (role: string) => ["HEAD", "ADMIN", "COORDINATOR"].includes(role);
const text = z.string().trim().min(1).max(2000);
const pageNumber = z.number().int().min(0).max(10000);
const paging = z
  .object({ page: pageNumber.default(0) })
  .default({ page: 0 });
const studentMeInput = z
  .object({
    page: pageNumber.default(0),
    cardsPage: pageNumber.optional(),
    appealsPage: pageNumber.optional(),
  })
  .default({ page: 0 });

function shiftDateKey(dateKey: string, days: number) {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function fetchFeedbackPage(
  db: DomainDb,
  session: { role: string; tutorId: string | null },
  portalAccess: { canParticipate: boolean },
  page: number,
) {
  return inTransaction(
    db,
    async (tx) => {
      const isStaff = staff(session.role);
      if (!isStaff) {
        if (!portalAccess.canParticipate || !session.tutorId) {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
        const [settings, callerTutor] = await Promise.all([
          tx.studentSettings.findUnique({ where: { id: "program" } }),
          tx.tutor.findUnique({
            where: { id: session.tutorId },
            select: { status: true },
          }),
        ]);
        const shared = settings?.shareFeedbackWithTutors ?? false;
        if (!shared || callerTutor?.status !== "ACTIVE") {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
      }
      const rawRows = !isStaff
        ? await tx.$queryRaw<
            {
              id: string;
              studentId: string;
              sessionId: string;
              rating: number;
              body: string;
              updatedAt: Date;
            }[]
          >`
            SELECT f.id, f."studentId", f."sessionId", f.rating, f.body, f."updatedAt"
            FROM "StudentFeedback" f
            JOIN "Session" s ON s.id = f."sessionId"
            WHERE s."tutorId" = ${session.tutorId!}
            ORDER BY f."updatedAt" DESC, f.id DESC
            LIMIT 21 OFFSET ${page * 20}
          `
        : await tx.studentFeedback.findMany({
            orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
            take: 21,
            skip: page * 20,
          });
      const more = rawRows.length > 20;
      const rows = rawRows.slice(0, 20);
      const [students, lessons] = await Promise.all([
        rows.length
          ? tx.tutee.findMany({
              where: { id: { in: rows.map((r) => r.studentId) } },
              select: { id: true, englishName: true },
            })
          : Promise.resolve([]),
        rows.length
          ? tx.session.findMany({
              where: { id: { in: rows.map((r) => r.sessionId) } },
              select: {
                id: true,
                mergeGroupId: true,
                pairing: { select: { subject: true } },
              },
            })
          : Promise.resolve([]),
      ]);
      const studentById = new Map(students.map((s) => [s.id, s.englishName]));
      const lessonById = new Map(lessons.map((l) => [l.id, l]));
      const mergedBlockKeys = [
        ...new Set(
          lessons
            .filter((l) => l.mergeGroupId !== null)
            .map((l) => sessionBlockKey(l)),
        ),
      ];
      const mergedSubjectByPair = new Map<string, string>();
      if (mergedBlockKeys.length > 0) {
        const studentIds = [...new Set(rows.map((r) => r.studentId))];
        const blockRows = await tx.sessionTutee.findMany({
          where: {
            tuteeId: { in: studentIds },
            session: {
              OR: [
                { id: { in: mergedBlockKeys } },
                { mergeGroupId: { in: mergedBlockKeys } },
              ],
            },
          },
          select: {
            tuteeId: true,
            session: {
              select: {
                id: true,
                mergeGroupId: true,
                pairing: { select: { subject: true } },
              },
            },
          },
        });
        const grouped = new Map<
          string,
          { id: string; mergeGroupId: string | null; subject: string }[]
        >();
        for (const item of blockRows) {
          const pairKey = `${sessionBlockKey(item.session)}\0${item.tuteeId}`;
          const list = grouped.get(pairKey);
          const entry = {
            id: item.session.id,
            mergeGroupId: item.session.mergeGroupId,
            subject: item.session.pairing.subject,
          };
          if (list) list.push(entry);
          else grouped.set(pairKey, [entry]);
        }
        for (const [pairKey, entries] of grouped) {
          entries.sort(
            (a, b) =>
              Number(isPrimaryBlockSession(b)) -
                Number(isPrimaryBlockSession(a)) ||
              (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          );
          const combined = combineSessionSubjects(entries.map((e) => e.subject));
          if (combined) mergedSubjectByPair.set(pairKey, combined);
        }
      }
      return {
        more,
        rows: rows.map((r) => {
          const lesson = lessonById.get(r.sessionId);
          const combinedSubject =
            lesson && lesson.mergeGroupId !== null
              ? mergedSubjectByPair.get(
                  `${sessionBlockKey(lesson)}\0${r.studentId}`,
                )
              : undefined;
          return {
            ...r,
            studentName: studentById.get(r.studentId) ?? "Deleted tutee",
            subject:
              combinedSubject ?? lesson?.pairing.subject ?? "Archived session",
          };
        }),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}
/** Weekday deadline uses the configured school calendar; staff may still correct cards independently. */
export function appealDeadline(
  date: Date,
  overrides: readonly SchoolCalendarOverride[] = [],
  timeZone = DEFAULT_TIME_ZONE,
  windowSchoolDays = 5,
) {
  const day = new Date(`${programDateKey(date, timeZone)}T00:00:00Z`);
  for (let remaining = Math.max(1, windowSchoolDays); remaining > 0;) {
    day.setUTCDate(day.getUTCDate() + 1);
    // Timetable substitutions never change counting; reset overrides use ordinary weekdays.
    if (
      resolveSchoolCalendarDay(day.toISOString().slice(0, 10), overrides)
        .isSchoolDay
    )
      remaining--;
  }
  return programDayEnd(day.toISOString().slice(0, 10), timeZone);
}
export const studentRouter = createTRPCRouter({
  acceptanceRecords: adminProcedure
    .input(
      z.object({
        userId: z.string().min(1).max(128),
        page: pageNumber.default(0),
      }),
    )
    .query(async ({ ctx, input }) =>
      inTransaction(
        ctx.db,
        async (tx) => {
          // Scope by immutable account ID, even when contact details are missing.
          // Never match names/email or return the old cross-user support feed.
          const user = await tx.user.findUnique({
            where: {
              id: input.userId,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            },
            select: {
              studentId: true,
              tutorId: true,
              tuteeMember: true,
              tutorAccessRevoked: true,
            },
          });
          if (!user) throw new TRPCError({ code: "NOT_FOUND" });
          const rows = await tx.policyAcceptance.findMany({
            where: {
              userId: { in: await accountHistoryIds(tx, input.userId) },
            },
            orderBy: [{ acceptedAt: "desc" }, { id: "desc" }],
            take: 21,
            skip: input.page * 20,
          });
          const current = await Promise.all(
            applicablePolicySlugs(user)
              .concat(
                user.tutorId &&
                  !user.tutorAccessRevoked &&
                  !user.tuteeMember &&
                  !user.studentId
                  ? ["tutee-policy"]
                  : [],
              )
              .map(async (slug) => {
                const policy = await publishedPolicy(tx, slug);
                if (!policy)
                  return {
                    slug,
                    documents: [],
                    acceptedAt: null,
                    published: false,
                  };
                const acceptance = await findAccountPolicy(
                  tx,
                  input.userId,
                  slug,
                  policy.revision,
                );
                return {
                  slug,
                  documents: policy.documents,
                  acceptedAt: acceptance?.acceptedAt ?? null,
                  published: true,
                };
              }),
          );
          return {
            current,
            more: rows.length > 20,
            rows: rows.slice(0, 20).map((r) => ({
              id: r.id,
              slug: r.slug,
              signature: r.signature,
              revision: r.revision,
              acceptedAt: r.acceptedAt,
              documents: policySnapshotDocuments(r.snapshot),
            })),
          };
        },
        { isolationLevel: "RepeatableRead" },
      ),
    ),
  calendar: adminProcedure.query(({ ctx }) =>
    ctx.db.schoolCalendarDay.findMany({ orderBy: { date: "asc" } }),
  ),
  setCalendarDay: adminProcedure
    .input(schoolCalendarWrite)
    .mutation(({ ctx, input }) =>
      saveSchoolCalendar(ctx.db, input, ctx.session.user.id),
    ),
  setCalendarHoliday: adminProcedure
    .input(schoolCalendarHoliday)
    .mutation(({ ctx, input }) =>
      saveSchoolCalendarHoliday(ctx.db, input, ctx.session.user.id),
    ),
  updateCalendarHoliday: adminProcedure
    .input(schoolCalendarHolidayUpdate)
    .mutation(({ ctx, input }) =>
      updateSchoolCalendarHoliday(ctx.db, input, ctx.session.user.id),
    ),
  resetCalendarHoliday: adminProcedure
    .input(schoolCalendarHolidayReset)
    .mutation(({ ctx, input }) =>
      resetSchoolCalendarHoliday(ctx.db, input, ctx.session.user.id),
    ),
  resetCalendarDay: adminProcedure
    .input(schoolCalendarReset)
    .mutation(({ ctx, input }) =>
      resetSchoolCalendar(ctx.db, input, ctx.session.user.id),
    ),

  policy: protectedProcedure
    .input(z.object({ slug: z.enum(["tutee-policy", "tutor-policy"]) }))
    .query(async ({ ctx, input }) =>
      inTransaction(
        ctx.db,
        async (tx) => {
          const policy = await currentPolicy(tx, input.slug);
          const accepted = await findAccountPolicy(
            tx,
            ctx.session.user.id,
            input.slug,
            policy.revision,
          );
          return { ...policy, accepted: !!accepted };
        },
        { isolationLevel: "RepeatableRead" },
      ),
    ),
  acceptPolicy: protectedProcedure
    .input(
      z.object({
        slug: z.enum(["tutee-policy", "tutor-policy"]),
        revision: z.string(),
        signature: z.string().trim().min(1).max(120),
        ticket: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical order: username-namespace -> account-profile:<userId> -> User FOR UPDATE -> policy:<slug>.
        await lockAccountProfile(tx, ctx.session.user.id);
        await lockPolicy(tx, input.slug);
        const user = await tx.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
        });
        if (
          user.role === "VIEWER" ||
          user.suspendedAt ||
          user.mergedIntoId ||
          user.recoveryVoidedAt ||
          (input.slug !== "tutee-policy" &&
            (!applicablePolicySlugs(user).includes(input.slug) ||
              user.tutorAccessRevoked))
        )
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              user.role === "VIEWER"
                ? "Viewer cannot acquire participant membership."
                : "This account cannot accept that policy.",
          });
        await requireSchoolParticipation(tx, ctx.session.user.id);
        const current = await currentPolicy(tx, input.slug);
        if (current.revision !== input.revision)
          throw new TRPCError({
            code: "CONFLICT",
            message: "Policy changed. Read the latest version.",
          });
        // Tutee policy always requires a timed confirmation ticket. Tutor consent on the
        // legacy PolicyConsent form submits a typed signature without a timer ticket, while
        // any supplied ticket must still match the slug-scoped policyActionTarget.
        if (input.slug === "tutee-policy" || input.ticket !== undefined)
          await consumeStudentAction(
            tx,
            input.ticket ?? "",
            ctx.session.user.id,
            "POLICY",
            policyActionTarget(input.slug, current.revision),
          );
        await tx.policyAcceptance.upsert({
          where: {
            userId_slug_revision: {
              userId: ctx.session.user.id,
              slug: input.slug,
              revision: input.revision,
            },
          },
          update: {},
          create: {
            userId: ctx.session.user.id,
            slug: input.slug,
            revision: input.revision,
            signature: input.signature,
            snapshot: current.documents,
          },
        });
        if (input.slug === "tutee-policy")
          await tx.user.update({
            where: { id: user.id },
            data: { tuteeMember: true, profileVersion: { increment: 1 } },
          });
        return { ok: true };
      }),
    ),
  me: protectedProcedure.input(studentMeInput).query(async ({ ctx, input }) =>
    inTransaction(
      ctx.db,
      async (tx) => {
        const [owned, user] = await Promise.all([
          ownedStudentIds(tx, ctx.session.user.id),
          tx.user.findUniqueOrThrow({
            where: { id: ctx.session.user.id },
            select: { studentId: true, name: true, email: true },
          }),
        ]);
        const cardsPage = input.cardsPage ?? input.page;
        const appealsPage = input.appealsPage ?? input.page;
        const [
          student,
          schedule,
          sessionRows,
          cardRows,
          appealRows,
          timeZone,
        ] = await Promise.all([
          user.studentId
            ? tx.tutee.findUnique({
                where: { id: user.studentId },
                select: {
                  id: true,
                  englishName: true,
                  status: true,
                  intakeTermId: true,
                  pairings: {
                    where: { pairing: { term: { active: true } } },
                    select: {
                      pairingId: true,
                      pairing: {
                        select: {
                          subject: true,
                          timeSlotId: true,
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
                        },
                      },
                    },
                  },
                },
              })
            : Promise.resolve(null),
          // A verified account can retain several profiles across intakes. Query pairings once
          // across explicit ownership, so the current pointer cannot hide another current subject.
          owned.length
            ? tx.pairing.findMany({
                where: {
                  term: { active: true },
                  tutees: {
                    some: {
                      tuteeId: { in: owned },
                      tutee: { status: { not: "INACTIVE" } },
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
          getProgramTimeZone(tx),
        ]);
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
            ...(student?.pairings.map((row) => row.pairingId) ?? []),
          ]),
        ];
        const [
          calendar,
          appealedCardIds,
          consolidatedSessions,
          supersededList,
          timing,
          selfExcuses,
        ] =
          await Promise.all([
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
            getProgramTimingSettings(tx),
            owned.length && typeof tx.sessionTuteeExcuse?.findMany === "function"
              ? Promise.all([
                  executionSourceIdsBatch(tx, "TUTEE", owned),
                  typeof tx.scheduledProgramRefresh?.findMany === "function"
                    ? readSessionRefreshSchedules(tx)
                    : Promise.resolve(new Map<string, SessionRefreshSchedule>()),
                ]).then(async ([sourceMap, refreshSchedules]) => {
                  const excuseTuteeIds = [
                    ...new Set([
                      ...owned,
                      ...[...sourceMap.values()].flat(),
                    ]),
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
                    pinnedParticipants.map(
                      (p) => `${p.cohortId}\0${p.tuteeId}`,
                    ),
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
                        in: [
                          "EXCUSED",
                          "APPROVED",
                          "PENDING_TUTOR",
                          "REJECTED",
                        ],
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
                    .filter((planId): planId is string => typeof planId === "string");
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
                    typeof tx.sessionParticipantExecution?.findMany ===
                      "function"
                      ? await tx.sessionParticipantExecution.findMany({
                          where: {
                            participantId: { in: matchedParticipantIds },
                          },
                          select: { participantId: true, tuteeId: true },
                        })
                      : [];
                  const overrideTuteeByParticipantId = new Map(
                    participantOverrides.map((o) => [
                      o.participantId,
                      o.tuteeId,
                    ]),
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
          student: student && {
            ...student,
            pairings: student.pairings
              .filter((row) => !superseded.has(row.pairingId))
              .map(({ pairing }) => ({ pairing })),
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
              timing.cardAppealWindowSchoolDays,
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
    ),
  ),
  feedbackSettings: protectedProcedure.query(
    async ({ ctx }) =>
      (await ctx.db.studentSettings.findUnique({ where: { id: "program" } }))
        ?.shareFeedbackWithTutors ?? false,
  ),
  setFeedbackSettings: adminProcedure
    .input(
      z.object({
        share: z.boolean(),
        expectedShare: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Acquire username namespace before User FOR SHARE to match the canonical lock hierarchy.
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const actor = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            name: true,
            username: true,
            role: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            schoolDeparture: { select: { reason: true } },
          },
        });
        if (
          !actor ||
          !["HEAD", "ADMIN"].includes(actor.role) ||
          actor.suspendedAt ||
          actor.mergedIntoId ||
          actor.recoveryVoidedAt ||
          actor.schoolDeparture?.reason
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        await lockEntity(tx, "student-settings:program");
        const current = await tx.studentSettings.findUnique({
          where: { id: "program" },
          select: { shareFeedbackWithTutors: true },
        });
        const currentShare = current?.shareFeedbackWithTutors ?? false;
        if (
          input.expectedShare !== undefined &&
          currentShare !== input.expectedShare
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "The setting changed. Reload and try again.",
          });
        await tx.studentSettings.upsert({
          where: { id: "program" },
          update: { shareFeedbackWithTutors: input.share },
          create: { shareFeedbackWithTutors: input.share },
        });
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: actor.name ?? actor.username ?? null,
            operation: "student.setFeedbackSettings",
            action: `Feedback visibility: ${input.share ? "staff and assigned tutors" : "staff only"}`,
            entity: "StudentSettings",
            entityId: "program",
          },
        });
        return { ok: true };
      }),
    ),
  feedback: protectedProcedure
    .input(
      z.object({
        sessionId: z.string(),
        rating: z.number().int().min(1).max(5),
        body: text,
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const actor = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            role: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            tuteeMember: true,
            schoolDeparture: { select: { reason: true } },
          },
        });
        if (
          !actor ||
          actor.role === "VIEWER" ||
          actor.suspendedAt ||
          actor.mergedIntoId ||
          actor.recoveryVoidedAt ||
          (!actor.tuteeMember && !actor.schoolDeparture?.reason)
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        const owned = await ownedStudentIds(tx, ctx.session.user.id);
        const attendance = await tx.sessionTutee.findFirst({
          where: { sessionId: input.sessionId, tuteeId: { in: owned } },
          include: {
            tutee: { select: { englishName: true } },
            session: {
              select: {
                id: true,
                mergeGroupId: true,
                date: true,
                pairing: { select: { subject: true } },
                tutor: { select: { englishName: true } },
              },
            },
          },
        });
        if (!attendance) throw new TRPCError({ code: "FORBIDDEN" });
        if (!actor.schoolDeparture?.reason) {
          await lockPolicy(tx, "tutee-policy");
          await requirePolicy(tx, ctx.session.user.id, "tutee-policy");
        }
        if (attendance.session.mergeGroupId === null) {
          await lockEntity(
            tx,
            `student-feedback:${attendance.tuteeId}:${input.sessionId}`,
          );
          const existing = await tx.studentFeedback.findUnique({
            where: {
              studentId_sessionId: {
                studentId: attendance.tuteeId,
                sessionId: input.sessionId,
              },
            },
            select: { rating: true, body: true },
          });
          const isUnchangedRetry =
            existing !== null &&
            existing.rating === input.rating &&
            existing.body === input.body;
          const row = await tx.studentFeedback.upsert({
            where: {
              studentId_sessionId: {
                studentId: attendance.tuteeId,
                sessionId: input.sessionId,
              },
            },
            update: { rating: input.rating, body: input.body },
            create: { studentId: attendance.tuteeId, ...input },
          });
          if (!isUnchangedRetry) {
            await notifyAdmins(
              {
                ...notificationInAppEvent("tutee_feedback_received", undefined, {
                  en: `Tutee ${attendance.tutee.englishName} submitted feedback for ${attendance.session.pairing.subject} with ${attendance.session.tutor.englishName} on ${attendance.session.date.toISOString().slice(0, 10)}.`,
                  zh: `学习伙伴 ${attendance.tutee.englishName} 提交了 ${attendance.session.date.toISOString().slice(0, 10)} 与辅导伙伴 ${attendance.session.tutor.englishName} 的 ${attendance.session.pairing.subject} 辅导反馈。`,
                }),
                title: "Tutee feedback received",
                link: "/admin/student-support",
              },
              undefined,
              tx,
            );
          }
          return row;
        }

        const blockKey = sessionBlockKey(attendance.session);
        const blockAttendances = await tx.sessionTutee.findMany({
          where: {
            tuteeId: { in: owned },
            session: {
              OR: [{ id: blockKey }, { mergeGroupId: blockKey }],
            },
          },
          include: {
            tutee: { select: { englishName: true } },
            session: {
              select: {
                id: true,
                mergeGroupId: true,
                date: true,
                pairing: { select: { subject: true } },
                tutor: { select: { englishName: true } },
              },
            },
          },
        });
        const orderedBlock = (
          blockAttendances.length ? blockAttendances : [attendance]
        ).sort(
          (a, b) =>
            Number(isPrimaryBlockSession(b.session)) -
              Number(isPrimaryBlockSession(a.session)) ||
            (a.session.id < b.session.id
              ? -1
              : a.session.id > b.session.id
                ? 1
                : 0) ||
            (a.tuteeId < b.tuteeId ? -1 : a.tuteeId > b.tuteeId ? 1 : 0),
        );
        const canonical = orderedBlock[0]!;
        const blockSessionIds = [
          ...new Set(orderedBlock.map((entry) => entry.session.id)),
        ];
        const combinedSubject =
          combineSessionSubjects(
            orderedBlock.map((entry) => entry.session.pairing.subject),
          ) || canonical.session.pairing.subject;

        await lockEntity(
          tx,
          `student-feedback:${canonical.tuteeId}:${blockKey}`,
        );
        const existingRows = await tx.studentFeedback.findMany({
          where: {
            studentId: { in: owned },
            sessionId: { in: blockSessionIds },
          },
          select: {
            id: true,
            studentId: true,
            sessionId: true,
            rating: true,
            body: true,
            updatedAt: true,
          },
        });
        const existing = selectBlockFeedback(
          canonical.session.id,
          blockSessionIds,
          existingRows,
        );
        const isUnchangedRetry =
          existing !== null &&
          existing.rating === input.rating &&
          existing.body === input.body;
        const row = await tx.studentFeedback.upsert({
          where: {
            studentId_sessionId: {
              studentId: canonical.tuteeId,
              sessionId: canonical.session.id,
            },
          },
          update: { rating: input.rating, body: input.body },
          create: {
            studentId: canonical.tuteeId,
            sessionId: canonical.session.id,
            rating: input.rating,
            body: input.body,
          },
        });
        const staleFeedbackIds = existingRows
          .filter(
            (item) =>
              item.studentId !== canonical.tuteeId ||
              item.sessionId !== canonical.session.id,
          )
          .map((item) => item.id);
        if (staleFeedbackIds.length > 0) {
          await tx.studentFeedback.deleteMany({
            where: { id: { in: staleFeedbackIds } },
          });
        }
        if (!isUnchangedRetry) {
          await notifyAdmins(
            {
              ...notificationInAppEvent("tutee_feedback_received", undefined, {
                en: `Tutee ${canonical.tutee.englishName} submitted feedback for ${combinedSubject} with ${canonical.session.tutor.englishName} on ${canonical.session.date.toISOString().slice(0, 10)}.`,
                zh: `学习伙伴 ${canonical.tutee.englishName} 提交了 ${canonical.session.date.toISOString().slice(0, 10)} 与辅导伙伴 ${canonical.session.tutor.englishName} 的 ${combinedSubject} 辅导反馈。`,
              }),
              title: "Tutee feedback received",
              link: "/admin/student-support",
            },
            undefined,
            tx,
          );
        }
        return row;
      }),
    ),
  feedbackList: protectedProcedure
    .input(paging)
    .query(async ({ ctx, input }) =>
      (
        await fetchFeedbackPage(
          ctx.db,
          ctx.session,
          ctx.portalAccess,
          input.page,
        )
      ).rows,
    ),
  feedbackListPage: protectedProcedure
    .input(paging)
    .query(({ ctx, input }) =>
      fetchFeedbackPage(ctx.db, ctx.session, ctx.portalAccess, input.page),
    ),
  appeal: protectedProcedure
    .input(z.object({ cardId: z.string(), body: text }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        await assertFeatureEnabled(tx, "DISCIPLINE");
        const actor = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            role: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            tuteeMember: true,
            schoolDeparture: { select: { reason: true } },
          },
        });
        if (
          !actor ||
          actor.role === "VIEWER" ||
          actor.suspendedAt ||
          actor.mergedIntoId ||
          actor.recoveryVoidedAt ||
          (!actor.tuteeMember && !actor.schoolDeparture?.reason)
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        const initialOwned = await ownedStudentIds(tx, ctx.session.user.id);
        const initialCard = await tx.disciplinaryCard.findUnique({
          where: { id: input.cardId },
          select: { id: true, tuteeId: true },
        });
        if (!initialCard || !initialOwned.includes(initialCard.tuteeId))
          throw new TRPCError({ code: "FORBIDDEN" });
        if (!actor.schoolDeparture?.reason) {
          await lockPolicy(tx, "tutee-policy");
          await requirePolicy(tx, ctx.session.user.id, "tutee-policy");
        }
        await lockEntity(tx, `tutee:${initialCard.tuteeId}`);
        const owned = await ownedStudentIds(tx, ctx.session.user.id);
        const card = await tx.disciplinaryCard.findUnique({
          where: { id: input.cardId },
        });
        if (!card || !owned.includes(card.tuteeId))
          throw new TRPCError({ code: "FORBIDDEN" });
        if (card.reviewStatus === "INVALID")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This card has already been invalidated.",
          });
        const timing = await getProgramTimingSettings(tx);
        const timeZone = await getProgramTimeZone(tx);
        const cardDateKey = programDateKey(card.createdAt, timeZone);
        const calendar = await tx.schoolCalendarDay.findMany({
          where: {
            date: { gte: cardDateKey, lte: shiftDateKey(cardDateKey, 366) },
          },
        });
        if (
          appealDeadline(
            card.createdAt,
            calendar,
            timeZone,
            timing.cardAppealWindowSchoolDays,
          ) < new Date()
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              timing.cardAppealWindowSchoolDays === 5
                ? "The five-school-day appeal window has ended. Contact the team."
                : `The ${timing.cardAppealWindowSchoolDays}-school-day appeal window has ended. Contact the team.`,
          });
        const existing = await tx.studentAppeal.findFirst({
          where: { cardId: card.id },
          select: { id: true },
        });
        if (existing)
          throw new TRPCError({
            code: "CONFLICT",
            message: "This card already has an appeal.",
          });
        try {
          await tx.studentAppeal.create({
            data: { studentId: card.tuteeId, ...input },
          });
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "P2002"
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "This card already has an appeal.",
            });
          }
          throw error;
        }
        const tutee = await tx.tutee.findUniqueOrThrow({
          where: { id: card.tuteeId },
          select: { englishName: true },
        });
        await notifyAdmins(
          {
            ...notificationInAppEvent("tutee_card_appeal", undefined, {
              en: `Tutee ${tutee.englishName} appealed the ${notificationCard(card.color, "en")} issued on ${cardDateKey}. Awaiting review.`,
              zh: `学习伙伴 ${tutee.englishName} 对 ${cardDateKey} 发出的${notificationCard(card.color, "zh")}提出申诉，待审核。`,
            }),
            title: "Tutee card appeal",
            link: "/admin/student-support",
          },
          undefined,
          tx,
        );
        return { ok: true };
      }),
    ),
  appeals: adminProcedure
    .input(
      z
        .object({
          page: pageNumber.default(0),
          state: z.enum(["PENDING", "RESOLVED"]).default("PENDING"),
        })
        .default({ page: 0, state: "PENDING" }),
    )
    .query(async ({ ctx, input }) =>
      inTransaction(
        ctx.db,
        async (tx) => {
          const where =
            input.state === "PENDING"
              ? { state: "PENDING" }
              : { state: { in: ["UPHELD", "REJECTED"] } };
          const [rows, total] = await Promise.all([
            tx.studentAppeal.findMany({
              where,
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 20,
              skip: input.page * 20,
            }),
            tx.studentAppeal.count({ where }),
          ]);
          const [students, cards] = await Promise.all([
            rows.length
              ? tx.tutee.findMany({
                  where: { id: { in: rows.map((r) => r.studentId) } },
                  select: { id: true, englishName: true },
                })
              : Promise.resolve([]),
            rows.length
              ? tx.disciplinaryCard.findMany({
                  where: { id: { in: rows.map((r) => r.cardId) } },
                  select: { id: true, reason: true },
                })
              : Promise.resolve([]),
          ]);
          const studentById = new Map(
            students.map((s) => [s.id, s.englishName]),
          );
          const cardReasonById = new Map(cards.map((c) => [c.id, c.reason]));
          return {
            rows: rows.map((r) => ({
              ...r,
              studentName: studentById.get(r.studentId) ?? "Deleted tutee",
              cardReason: cardReasonById.get(r.cardId),
            })),
            total,
          };
        },
        { isolationLevel: "RepeatableRead" },
      ),
    ),
  decideAppeal: adminProcedure
    .input(
      z.object({
        id: z.string(),
        overturn: z.boolean(),
        reason: text,
        expectedUpdatedAt: z.coerce.date(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Recovery and ordinary card review take the period fence before card
        // rows. Appeal decisions must not hold a card while waiting for it.
        await lockEntity(tx, "program:period");
        // Acquire username namespace before assignment/profile/tutee locks so
        // syncPunishmentRemoval -> captureCheckpoint cannot invert lock order or
        // upgrade the acting reviewer from FOR SHARE to FOR UPDATE.
        await lockUsernameNamespace(tx);
        const appeal = await tx.studentAppeal.findUniqueOrThrow({
          where: { id: input.id },
        });
        let overturnTuteeIds: string[] = [];
        let targetOwnerIds: string[] = [];
        if (input.overturn) {
          const executionId = await executionParticipantId(
            tx,
            "TUTEE",
            appeal.studentId,
          );
          overturnTuteeIds = [...new Set([appeal.studentId, executionId])].sort();
          const owners = new Set<string>();
          for (const tuteeId of overturnTuteeIds) {
            for (const ownerId of await participantOwnerIds(tx, "TUTEE", tuteeId))
              owners.add(ownerId);
          }
          targetOwnerIds = [...owners].sort();
        }
        for (const ownerId of targetOwnerIds) {
          await lockEntity(tx, `account-profile:${ownerId}`);
        }
        const targetOwnerSet = new Set(targetOwnerIds);
        for (const userId of [
          ...new Set([ctx.session.user.id, ...targetOwnerIds]),
        ].sort()) {
          if (targetOwnerSet.has(userId)) {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
          } else {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
          }
        }
        const actor = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            name: true,
            username: true,
            role: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
          },
        });
        if (
          !actor ||
          !["HEAD", "ADMIN"].includes(actor.role) ||
          actor.suspendedAt ||
          actor.mergedIntoId ||
          actor.recoveryVoidedAt
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        await assertFeatureEnabled(tx, "DISCIPLINE");
        if (input.overturn) {
          await lockCorrectionAssignments(tx);
          for (const tuteeId of overturnTuteeIds) {
            const survey = await tx.studentSurvey.findUnique({
              where: { tuteeId },
            });
            if (survey) await lockStudentRequestReview(tx, survey);
            else await lockLegacySignupReview(tx, tuteeId);
            await lockEntity(tx, `tutee:${tuteeId}`);
          }
        } else {
          await lockEntity(tx, `tutee:${appeal.studentId}`);
        }
        const liveAppeal = await tx.studentAppeal.findUniqueOrThrow({
          where: { id: input.id },
        });
        if (
          liveAppeal.state !== "PENDING" ||
          liveAppeal.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This appeal was already reviewed. Refresh the page.",
          });
        }
        const before = await tx.disciplinaryCard.findUniqueOrThrow({
          where: { id: appeal.cardId },
        });
        const plan = planCardAppealDecision(
          before.reviewStatus,
          input.overturn,
          before.reviewedById,
        );
        if (!plan.allowed) {
          throw new TRPCError({
            code: plan.code,
            message: plan.message,
          });
        }
        const updated = await tx.studentAppeal.updateMany({
          where: {
            id: input.id,
            state: "PENDING",
            updatedAt: input.expectedUpdatedAt,
          },
          data: {
            state: plan.nextAppealState,
            decision: input.reason,
            decidedById: ctx.session.user.id,
          },
        });
        if (!updated.count)
          throw new TRPCError({
            code: "CONFLICT",
            message: "This appeal was already reviewed. Refresh the page.",
          });
        if (plan.shouldInvalidateCard) {
          const { withAutomaticRecoveryCheckpoint } =
            await import("~/server/recovery/checkpoint");
          await withAutomaticRecoveryCheckpoint(
            tx,
            { adapter: "CARD", sourceId: before.id },
            { id: ctx.session.user.id },
            async () => {
              await tx.disciplinaryCard.update({
                where: { id: appeal.cardId },
                data: {
                  reviewStatus: "INVALID",
                  reviewNote: input.reason,
                  reviewedAt: new Date(),
                  reviewedById: ctx.session.user.id,
                },
              });
              await syncPunishmentRemoval(tx, appeal.studentId, {
                prelockedProfiles: true,
              });
            },
            { allowedRoles: ["ADMIN", "HEAD"], prelockedProfiles: true },
          );
        } else if (plan.shouldRecordStaffReview) {
          // Stamp staff review provenance on an unreviewed VALID card (such as an
          // auto-issued excuse red card) when Admin/Head rejects its appeal, without
          // altering reviewStatus or clobbering any prior review metadata (#1426).
          const stamped = await tx.disciplinaryCard.updateMany({
            where: {
              id: appeal.cardId,
              reviewStatus: "VALID",
              reviewedById: null,
            },
            data: {
              reviewedById: ctx.session.user.id,
              reviewedAt: before.reviewedAt ?? new Date(),
              reviewNote: before.reviewNote ?? input.reason,
            },
          });
          if (!stamped.count) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This disciplinary card changed while reviewing the appeal. Refresh the page.",
            });
          }
        }
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: actor.name ?? actor.username ?? null,
            operation: "student.decideAppeal",
            entity: "StudentAppeal",
            entityId: appeal.id,
            action: plan.auditAction,
            details: {
              before: safeAuditSnapshot(before, "DisciplinaryCard"),
              appeal: safeAuditSnapshot(
                {
                  ...appeal,
                  state: plan.nextAppealState,
                  decision: input.reason,
                  decidedById: ctx.session.user.id,
                },
                "StudentAppeal",
              ),
              overturn: input.overturn,
              ...(plan.cardAlreadyInvalid ? { cardAlreadyInvalid: true } : {}),
            },
          },
        });
        const historyOwner = await tx.studentProfileOwnership.findUnique({
          where: { tuteeId: appeal.studentId },
        });
        const owner = await tx.user.findUnique({
          where: historyOwner
            ? { id: historyOwner.userId }
            : { studentId: appeal.studentId },
        });
        if (owner) {
          const cardDate = programDateKey(
            before.createdAt,
            await getProgramTimeZone(tx),
          );
          const noticeCopy =
            plan.noticeKind === "already_invalid"
              ? {
                  en: `Your appeal of the ${notificationCard(before.color, "en")} from ${cardDate} was approved. The card was already invalidated and did not change.`,
                  zh: `你对 ${cardDate} ${notificationCard(before.color, "zh")}的申诉已通过；该卡此前已作废，状态未更改。`,
                }
              : plan.noticeKind === "upheld_invalidated"
                ? {
                    en: `Your appeal of the ${notificationCard(before.color, "en")} from ${cardDate} was approved and the card was removed.`,
                    zh: `你对 ${cardDate} ${notificationCard(before.color, "zh")}的申诉已通过，该卡已撤销。`,
                  }
                : {
                    en: `Your appeal of the ${notificationCard(before.color, "en")} from ${cardDate} was declined and the card stays active.`,
                    zh: `你对 ${cardDate} ${notificationCard(before.color, "zh")}的申诉未通过，该卡仍然有效。`,
                  };
          await notifyUsers(
            [owner.id],
            {
              ...notificationInAppEvent(
                "tutee_appeal_reviewed",
                undefined,
                noticeCopy,
              ),
              title: "Your appeal was reviewed",
              link: "/student?view=support",
            },
            tx,
          );
        }
        return { ok: true };
      }),
    ),
});

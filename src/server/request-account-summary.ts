import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../generated/prisma";
import { academicSummary } from "~/lib/academics";
import { hasReadyCredentials } from "~/lib/account-readiness";
import { accountHistoryIds, accountHistoryReaderId } from "./account-history";
import { inTransaction, type DomainDb } from "./transactions";

const accountUserSelect = {
  id: true,
  createdAt: true,
  name: true,
  username: true,
  email: true,
  emailVerifiedAt: true,
  passwordHash: true,
  mustChangePassword: true,
  role: true,
  tuteeMember: true,
  crewStatus: true,
  tutorId: true,
  tutorAccessRevoked: true,
  suspendedAt: true,
  suspendedReason: true,
  mergedIntoId: true,
  recoveryVoidedAt: true,
  studentId: true,
  academicProfile: true,
} as const;

export type RequestAccountSummaryInput = {
  surveyId?: string;
  tuteeId?: string;
};

/**
 * Staff-only account & participation snapshot for a signup request on `/admin/requests`.
 * Preserves strict ownership boundaries: only direct live `Tutee.user`, retained
 * `StudentProfileOwnership`, or an explicitly assigned `RetiredHistoryOwnership`
 * reader resolves an account; email matching alone never grants ownership.
 */
export async function requestAccountSummary(
  db: DomainDb,
  input: RequestAccountSummaryInput,
) {
  if (!input.surveyId && !input.tuteeId) {
    throw new TRPCError({ code: "BAD_REQUEST" });
  }

  return inTransaction(
    db,
    async (tx) => {
      const [activeTerm, survey] = await Promise.all([
        tx.term.findFirst({
          where: { active: true },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            schoolYear: true,
            quarter: true,
            startDate: true,
            signupOpensAt: true,
            signupFirstOpenedAt: true,
          },
        }),
        input.surveyId
          ? tx.studentSurvey.findUnique({
              where: { id: input.surveyId },
              select: {
                id: true,
                tuteeId: true,
                intakeTermId: true,
                confirmedAt: true,
                submittedAt: true,
                state: true,
              },
            })
          : Promise.resolve(null),
      ]);

      if (input.surveyId && !survey) {
        throw new TRPCError({ code: "NOT_FOUND" });
      }
      if (
        survey?.tuteeId &&
        input.tuteeId &&
        survey.tuteeId !== input.tuteeId
      ) {
        throw new TRPCError({ code: "BAD_REQUEST" });
      }

      const primaryTuteeId = input.tuteeId ?? survey?.tuteeId ?? null;

      let ownerUser: Prisma.UserGetPayload<{
        select: typeof accountUserSelect;
      }> | null = null;

      if (primaryTuteeId) {
        const [primaryTutee, ownership] = await Promise.all([
          tx.tutee.findUnique({
            where: { id: primaryTuteeId },
            select: {
              id: true,
              user: { select: accountUserSelect },
            },
          }),
          tx.studentProfileOwnership.findUnique({
            where: { tuteeId: primaryTuteeId },
            select: { userId: true },
          }),
        ]);

        if (input.tuteeId && !primaryTutee) {
          throw new TRPCError({ code: "NOT_FOUND" });
        }

        const candidateOwnerIds = [
          primaryTutee?.user?.id,
          ownership?.userId,
        ].filter((id): id is string => Boolean(id));

        for (const candidateId of candidateOwnerIds) {
          // Direct live match avoids an extra query; merged/retired sources
          // resolve through RetiredHistoryOwnership (failing closed on
          // quarantined or recovery-voided accounts).
          if (
            primaryTutee?.user?.id === candidateId &&
            !primaryTutee.user.mergedIntoId &&
            !primaryTutee.user.recoveryVoidedAt
          ) {
            ownerUser = primaryTutee.user;
            break;
          }
          const resolvedReaderId = await accountHistoryReaderId(
            tx,
            candidateId,
          );
          if (!resolvedReaderId) continue;
          const resolved = await tx.user.findUnique({
            where: { id: resolvedReaderId },
            select: accountUserSelect,
          });
          if (
            resolved &&
            !resolved.mergedIntoId &&
            !resolved.recoveryVoidedAt
          ) {
            ownerUser = resolved;
            break;
          }
        }
      }

      // Collect all tutee records owned by the surviving account (including any
      // explicitly assigned retired source accounts via accountHistoryIds).
      let allTuteeIds: string[] = primaryTuteeId ? [primaryTuteeId] : [];
      if (ownerUser) {
        const historyUserIds = await accountHistoryIds(tx, ownerUser.id);
        const [ownershipRows, historyUsers] = await Promise.all([
          tx.studentProfileOwnership.findMany({
            where: { userId: { in: historyUserIds } },
            select: { tuteeId: true },
          }),
          historyUserIds.length > 1
            ? tx.user.findMany({
                where: { id: { in: historyUserIds } },
                select: { studentId: true },
              })
            : Promise.resolve([{ studentId: ownerUser.studentId }]),
        ]);
        allTuteeIds = [
          ...new Set([
            ...ownershipRows.map((row) => row.tuteeId),
            ...historyUsers.flatMap((u) => (u.studentId ? [u.studentId] : [])),
            ...(primaryTuteeId ? [primaryTuteeId] : []),
          ]),
        ];
      }

      const [
        enrollments,
        sessionStatusCounts,
        sessionTutees,
        currentPairingRows,
        disciplineCardCounts,
        disciplineCards,
        removals,
      ] = allTuteeIds.length
        ? await Promise.all([
            tx.tutee.findMany({
              where: { id: { in: allTuteeIds } },
              select: {
                id: true,
                englishName: true,
                gradeLevel: true,
                status: true,
                signupSource: true,
                intakeTermId: true,
                createdAt: true,
                signupSubmittedAt: true,
              },
              orderBy: [{ createdAt: "desc" }, { id: "asc" }],
            }),
            tx.sessionTutee.groupBy({
              by: ["status"],
              where: { tuteeId: { in: allTuteeIds } },
              _count: { _all: true },
            }),
            tx.sessionTutee.findMany({
              where: { tuteeId: { in: allTuteeIds } },
              orderBy: [{ session: { date: "desc" } }, { sessionId: "asc" }],
              take: 200,
              select: {
                status: true,
                absenceReason: true,
                session: {
                  select: {
                    id: true,
                    date: true,
                    schoolYear: true,
                    quarter: true,
                    startMin: true,
                    endMin: true,
                    tutorStatus: true,
                    pairingId: true,
                    pairing: {
                      select: {
                        id: true,
                        subject: true,
                        termId: true,
                        term: {
                          select: {
                            id: true,
                            name: true,
                            schoolYear: true,
                            quarter: true,
                            active: true,
                          },
                        },
                      },
                    },
                    tutor: {
                      select: {
                        id: true,
                        englishName: true,
                        user: { select: { username: true } },
                      },
                    },
                  },
                },
              },
            }),
            activeTerm
              ? tx.pairingTutee.findMany({
                  where: {
                    tuteeId: { in: allTuteeIds },
                    pairing: { termId: activeTerm.id },
                  },
                  select: {
                    pairing: {
                      select: {
                        id: true,
                        subject: true,
                        tutor: {
                          select: {
                            englishName: true,
                            user: { select: { username: true } },
                          },
                        },
                      },
                    },
                  },
                  orderBy: { pairing: { createdAt: "asc" } },
                })
              : Promise.resolve([]),
            tx.disciplinaryCard.groupBy({
              by: ["color"],
              where: {
                tuteeId: { in: allTuteeIds },
                reviewStatus: "VALID",
              },
              _count: { _all: true },
            }),
            tx.disciplinaryCard.findMany({
              where: {
                tuteeId: { in: allTuteeIds },
                reviewStatus: "VALID",
              },
              select: {
                id: true,
                color: true,
                reason: true,
                createdAt: true,
              },
              orderBy: { createdAt: "desc" },
              take: 20,
            }),
            tx.tuteeRemovalRequest.findMany({
              where: { tuteeId: { in: allTuteeIds } },
              select: {
                id: true,
                kind: true,
                state: true,
                reason: true,
                removedPeriodKey: true,
                createdAt: true,
                resolvedAt: true,
              },
              orderBy: { createdAt: "desc" },
              take: 10,
            }),
          ])
        : [[], [], [], [], [], [], []];

      const termIds = [
        ...new Set(
          enrollments.flatMap((e) => (e.intakeTermId ? [e.intakeTermId] : [])),
        ),
      ];
      const terms = termIds.length
        ? await tx.term.findMany({
            where: { id: { in: termIds } },
            select: {
              id: true,
              name: true,
              schoolYear: true,
              quarter: true,
              active: true,
            },
          })
        : [];
      const termById = new Map(terms.map((term) => [term.id, term]));

      let presentCount = 0;
      let excusedCount = 0;
      let unexcusedCount = 0;
      for (const bucket of sessionStatusCounts) {
        if (bucket.status === "PRESENT") presentCount = bucket._count._all;
        else if (bucket.status === "EXCUSED_ABSENT")
          excusedCount = bucket._count._all;
        else if (bucket.status === "UNEXCUSED_ABSENT")
          unexcusedCount = bucket._count._all;
      }
      const totalSessions = presentCount + excusedCount + unexcusedCount;

      type HistoricalPairingBucket = {
        pairingId: string;
        subject: string;
        tutorName: string;
        tutorUsername: string | null;
        termId: string | null;
        termName: string;
        schoolYear: string;
        quarter: string;
        isCurrentTerm: boolean;
        totalSessions: number;
        presentCount: number;
        excusedCount: number;
        unexcusedCount: number;
        firstSessionDate: Date;
        lastSessionDate: Date;
        seenSessionIds: Set<string>;
        sessions: Array<{
          id: string;
          date: Date;
          status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
          absenceReason: string | null;
          tutorStatus: string;
          startMin: number;
          endMin: number;
        }>;
      };

      const pairingBuckets = new Map<string, HistoricalPairingBucket>();
      for (const row of sessionTutees) {
        const s = row.session;
        const termName = s.pairing.term?.name ?? `${s.schoolYear} ${s.quarter}`;
        const existing = pairingBuckets.get(s.pairingId);
        const sessionEntry = {
          id: s.id,
          date: s.date,
          status: row.status,
          absenceReason: row.absenceReason,
          tutorStatus: s.tutorStatus,
          startMin: s.startMin,
          endMin: s.endMin,
        };
        if (existing) {
          if (existing.seenSessionIds.has(s.id)) continue;
          existing.seenSessionIds.add(s.id);
          existing.totalSessions += 1;
          if (row.status === "PRESENT") existing.presentCount += 1;
          else if (row.status === "EXCUSED_ABSENT") existing.excusedCount += 1;
          else existing.unexcusedCount += 1;
          if (s.date < existing.firstSessionDate)
            existing.firstSessionDate = s.date;
          if (s.date > existing.lastSessionDate)
            existing.lastSessionDate = s.date;
          existing.sessions.push(sessionEntry);
        } else {
          pairingBuckets.set(s.pairingId, {
            pairingId: s.pairingId,
            subject: s.pairing.subject,
            tutorName: s.tutor.englishName,
            tutorUsername: s.tutor.user?.username ?? null,
            termId: s.pairing.termId ?? null,
            termName,
            schoolYear: s.schoolYear,
            quarter: s.quarter,
            isCurrentTerm:
              activeTerm !== null && s.pairing.termId === activeTerm.id,
            totalSessions: 1,
            presentCount: row.status === "PRESENT" ? 1 : 0,
            excusedCount: row.status === "EXCUSED_ABSENT" ? 1 : 0,
            unexcusedCount: row.status === "UNEXCUSED_ABSENT" ? 1 : 0,
            firstSessionDate: s.date,
            lastSessionDate: s.date,
            seenSessionIds: new Set([s.id]),
            sessions: [sessionEntry],
          });
        }
      }

      const historicalPairings = [...pairingBuckets.values()]
        .map(({ seenSessionIds: _seen, ...bucket }) => bucket)
        .sort(
          (a, b) =>
            b.lastSessionDate.getTime() - a.lastSessionDate.getTime() ||
            a.pairingId.localeCompare(b.pairingId),
        );

      const priorTermKeys = new Set<string>();
      for (const enrollment of enrollments) {
        if (
          enrollment.intakeTermId &&
          enrollment.intakeTermId !== activeTerm?.id
        ) {
          priorTermKeys.add(enrollment.intakeTermId);
        }
      }
      for (const hp of historicalPairings) {
        if (!hp.isCurrentTerm) {
          priorTermKeys.add(hp.termId ?? `${hp.schoolYear}:${hp.quarter}`);
        }
      }

      // Compare account registration against the earliest start of the active
      // term's recruitment window so pre-term signups are not misclassified as
      // returning students.
      const activeTermOriginMs = [
        activeTerm?.startDate?.getTime(),
        activeTerm?.signupOpensAt?.getTime(),
        activeTerm?.signupFirstOpenedAt?.getTime(),
      ].filter((ms): ms is number => typeof ms === "number");
      const earliestActiveTermMs = activeTermOriginMs.length
        ? Math.min(...activeTermOriginMs)
        : null;
      const registeredBeforeActiveTerm = Boolean(
        ownerUser &&
        earliestActiveTermMs !== null &&
        ownerUser.createdAt.getTime() < earliestActiveTermMs,
      );
      const isReturning =
        priorTermKeys.size > 0 ||
        enrollments.length > 1 ||
        registeredBeforeActiveTerm;

      const accountStatus: "registered" | "setup_pending" | "unlinked" =
        !ownerUser
          ? "unlinked"
          : hasReadyCredentials(ownerUser)
            ? "registered"
            : "setup_pending";

      const seenCurrentPairingIds = new Set<string>();
      const currentPairings = currentPairingRows
        .filter((row) => {
          if (seenCurrentPairingIds.has(row.pairing.id)) return false;
          seenCurrentPairingIds.add(row.pairing.id);
          return true;
        })
        .map((row) => ({
          id: row.pairing.id,
          subject: row.pairing.subject,
          tutorName: row.pairing.tutor.englishName,
          tutorUsername: row.pairing.tutor.user?.username ?? null,
        }));

      let validYellowCards = 0;
      let validRedCards = 0;
      for (const bucket of disciplineCardCounts) {
        if (bucket.color === "YELLOW") validYellowCards = bucket._count._all;
        else if (bucket.color === "RED") validRedCards = bucket._count._all;
      }

      return {
        activeTermName: activeTerm?.name ?? null,
        account: {
          status: accountStatus,
          awaitingConfirmation: Boolean(survey && !survey.confirmedAt),
          userId: ownerUser?.id ?? null,
          username: ownerUser?.username ?? null,
          name: ownerUser?.name ?? null,
          email: ownerUser?.email ?? null,
          registeredAt: ownerUser?.createdAt ?? null,
          emailVerifiedAt: ownerUser?.emailVerifiedAt ?? null,
          suspendedAt: ownerUser?.suspendedAt ?? null,
          suspendedReason: ownerUser?.suspendedReason ?? null,
          role: ownerUser?.role ?? null,
          tuteeMember: ownerUser?.tuteeMember ?? false,
          isTutor: Boolean(ownerUser?.tutorId && !ownerUser.tutorAccessRevoked),
          isCrew: ownerUser?.crewStatus === "ACTIVE",
          academic: ownerUser
            ? academicSummary(ownerUser.academicProfile, activeTerm?.schoolYear)
            : null,
        },
        standing: {
          isReturning,
          totalSessions,
          presentCount,
          excusedCount,
          unexcusedCount,
          priorTermCount: priorTermKeys.size,
          enrollmentCount: enrollments.length,
          validYellowCards,
          validRedCards,
          sessionsTruncated: totalSessions > sessionTutees.length,
        },
        currentPairings,
        historicalPairings,
        enrollments: enrollments.map((e) => {
          const term = e.intakeTermId ? termById.get(e.intakeTermId) : null;
          return {
            id: e.id,
            name: e.englishName,
            gradeLevel: e.gradeLevel,
            status: e.status,
            signupSource: e.signupSource,
            termName: term?.name ?? null,
            isCurrentTerm:
              activeTerm !== null && e.intakeTermId === activeTerm.id,
            submittedAt: e.signupSubmittedAt ?? e.createdAt,
          };
        }),
        disciplineCards,
        removals,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

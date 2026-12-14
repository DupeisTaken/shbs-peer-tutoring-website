import type { Prisma } from "../../generated/prisma";

export type SurveyLivenessSnapshot = {
  intakeTermId: string;
  state: string;
  confirmedAt: Date | null;
  verificationDueAt: Date | null;
};

/**
 * True when an unconfirmed StudentSurvey's verification deadline has already
 * elapsed, even before the background expiry sweeper transitions it to
 * `DISQUALIFIED`.
 */
export function isOverdueUnconfirmedSurvey(
  survey: Pick<SurveyLivenessSnapshot, "confirmedAt" | "verificationDueAt">,
  now: Date = new Date(),
): boolean {
  return (
    survey.confirmedAt === null &&
    survey.verificationDueAt !== null &&
    survey.verificationDueAt <= now
  );
}

/**
 * Only live, confirmable unconfirmed surveys in the active term may block
 * account deletion, combine, login retirement, or participation transfer.
 * Ended-term rows (or any row when no term is active) and overdue rows
 * (`verificationDueAt <= now`) can never be confirmed, resent, or recalled.
 */
export function isLiveUnconfirmedSurvey(
  survey: SurveyLivenessSnapshot,
  activeTermId: string | null,
  now: Date = new Date(),
): boolean {
  if (!activeTermId) return false;
  return (
    survey.intakeTermId === activeTermId &&
    survey.state === "OPEN" &&
    survey.confirmedAt === null &&
    !isOverdueUnconfirmedSurvey(survey, now)
  );
}

/**
 * Prisma `where` filter matching `isLiveUnconfirmedSurvey` for a known active term.
 * Callers must short-circuit (zero blockers) when no active term exists.
 */
export function liveUnconfirmedSurveyWhere(
  activeTermId: string,
  now: Date,
  extra?: Prisma.StudentSurveyWhereInput,
): Prisma.StudentSurveyWhereInput {
  const deadlineClause: Prisma.StudentSurveyWhereInput = {
    OR: [{ verificationDueAt: null }, { verificationDueAt: { gt: now } }],
  };
  if (extra && "OR" in extra) {
    return {
      intakeTermId: activeTermId,
      state: "OPEN",
      confirmedAt: null,
      AND: [extra, deadlineClause],
    };
  }
  return {
    ...extra,
    intakeTermId: activeTermId,
    state: "OPEN",
    confirmedAt: null,
    ...deadlineClause,
  };
}

/**
 * Project a review-UI `dueAt` for a live unconfirmed survey without ever
 * surfacing a past timestamp (e.g. an expired 24-hour email link when
 * `verificationDueAt` is null).
 */
export function liveUnconfirmedSurveyDueAt(
  survey: { verificationDueAt: Date | null; expiresAt: Date },
  now: Date,
): Date | null {
  if (survey.verificationDueAt) {
    return survey.verificationDueAt > now ? survey.verificationDueAt : null;
  }
  return survey.expiresAt > now ? survey.expiresAt : null;
}

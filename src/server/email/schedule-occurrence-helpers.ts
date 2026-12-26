import type { Prisma } from "../../../generated/prisma";
import {
  effectiveNotificationPreference,
  notificationLockFor,
} from "~/lib/notification-categories";
import { portalAccess } from "~/lib/portal-access";
import { isEffectiveTuteeExcuse } from "~/lib/tutee-excuse";
import { findAccountPolicy } from "~/server/policy-acceptance";
import type { DomainDb } from "~/server/transactions";

/**
 * Shared Prisma `User` filter for reminder-eligible accounts (used by both
 * event reminders and weekly schedule digests).
 */
export function reminderAccountWhere(locks?: unknown): Prisma.UserWhereInput {
  return {
    AND: notificationLockFor(locks, "reminders").emailLocked
      ? []
      : [
          {
            OR: [
              {
                notificationPreferences: {
                  some: { category: "reminders", emailEnabled: true },
                },
              },
              {
                emailEventReminders: true,
                notificationPreferences: { none: { category: "reminders" } },
              },
            ],
          },
        ],
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    role: { not: "VIEWER" },
    OR: [{ schoolDeparture: null }, { schoolDeparture: { reason: null } }],
  };
}

export type ReminderAddressAccount = Parameters<
  typeof effectiveNotificationPreference
>[0] &
  Parameters<typeof portalAccess>[0] & {
    email: string;
    emailSecondaryRecipients: boolean;
    emails: ReadonlyArray<{ email: string; verifiedAt: Date | null }>;
    notificationPreferences: Parameters<
      typeof effectiveNotificationPreference
    >[2];
  };

/**
 * Resolve verified email destinations for an account when reminder email
 * delivery and active portal participation are both permitted.
 */
export function eligibleReminderAddresses(
  user: ReminderAddressAccount,
  locks?: unknown,
): string[] {
  if (
    !effectiveNotificationPreference(
      user,
      "reminders",
      user.notificationPreferences,
      locks,
    ).emailEnabled ||
    !portalAccess(user).canParticipate
  ) {
    return [];
  }
  return user.emails
    .filter(
      (address) =>
        address.verifiedAt !== null &&
        (address.email === user.email || user.emailSecondaryRecipients),
    )
    .map((address) => address.email);
}

/**
 * Enforce the production tutee consent boundary: dual-role accounts
 * (`user.tutorId != null`, even if tutor access is revoked or inactive) must
 * accept `tutee-policy` before receiving tutee-role reminder content.
 */
export async function canUseTuteeReminderRole(
  client: DomainDb,
  user: { id: string; tuteeMember: boolean; tutorId: string | null },
): Promise<boolean> {
  if (!user.tuteeMember) return false;
  if (!user.tutorId) return true;
  return Boolean(await findAccountPolicy(client, user.id, "tutee-policy"));
}

export type CohortParticipantLike = {
  id: string;
  cohortId: string | null;
  status: string;
  calendarSuppressed: boolean;
  tutoringPauseSuppressed?: boolean;
  tuteeId: string;
  tutee: { status: string };
};

export type CohortParticipantsSource<
  TParticipant extends CohortParticipantLike,
> = {
  id: string;
  evidence: { tuteeIds: readonly string[] };
  plan: { participants: readonly TParticipant[] };
};

export type ResolvedCohortParticipants<
  TParticipant extends CohortParticipantLike,
> = {
  scheduledParticipants: Array<{
    person: TParticipant;
    originalTuteeId: string | undefined;
  }>;
  activeEntries: Array<{
    person: TParticipant;
    identityIds: Set<string>;
  }>;
  participants: TParticipant[];
  students: string[];
  attendanceTuteeIds: string[];
};

/**
 * Resolve active, unexcused participants for a dated `SessionPlanCohort`,
 * preserving both original and execution-transferred tutee IDs so excuses and
 * attendance lookups match across participant transfers.
 *
 * Callers opt in to `excludeTutoringPauseSuppressed` for weekly digests while
 * dated event reminders preserve their existing filter.
 */
export async function resolveActiveCohortParticipants<
  TParticipant extends CohortParticipantLike,
>(
  client: DomainDb,
  cohort: CohortParticipantsSource<TParticipant>,
  options?: { excludeTutoringPauseSuppressed?: boolean },
): Promise<ResolvedCohortParticipants<TParticipant> | null> {
  const excludeTutoringPauseSuppressed =
    options?.excludeTutoringPauseSuppressed === true;
  const alignedEvidence =
    cohort.evidence.tuteeIds.length === cohort.plan.participants.length;
  const scheduledParticipants = cohort.plan.participants
    .map((person, index) => ({
      person,
      originalTuteeId: alignedEvidence
        ? cohort.evidence.tuteeIds[index]
        : undefined,
    }))
    .filter(
      ({ person }) =>
        person.cohortId === cohort.id &&
        person.status === "SCHEDULED" &&
        !person.calendarSuppressed &&
        (!excludeTutoringPauseSuppressed || !person.tutoringPauseSuppressed) &&
        person.tutee.status === "ACTIVE",
    )
    .sort((a, b) => a.person.tuteeId.localeCompare(b.person.tuteeId));
  if (!scheduledParticipants.length) return null;

  const effectiveExcuses =
    typeof client.sessionTuteeExcuse?.findMany === "function"
      ? await client.sessionTuteeExcuse.findMany({
          where: {
            cohortId: cohort.id,
            status: { in: ["EXCUSED", "APPROVED"] },
          },
          select: { tuteeId: true, status: true },
        })
      : [];
  const excusedTuteeIds = new Set(
    effectiveExcuses
      .filter((row) => isEffectiveTuteeExcuse(row.status))
      .map((row) => row.tuteeId),
  );

  const executionByParticipantId = new Map<string, string>();
  const dbOriginalByParticipantId = new Map<string, string>();
  if (excusedTuteeIds.size > 0) {
    const participantIds = scheduledParticipants
      .map(({ person }) => person.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    if (participantIds.length > 0) {
      const [mappings, originals] = await Promise.all([
        typeof client.sessionParticipantExecution?.findMany === "function"
          ? client.sessionParticipantExecution.findMany({
              where: { participantId: { in: participantIds } },
              select: { participantId: true, tuteeId: true },
            })
          : Promise.resolve([]),
        !alignedEvidence &&
        typeof client.sessionPlanParticipant?.findMany === "function"
          ? client.sessionPlanParticipant.findMany({
              where: { id: { in: participantIds } },
              select: { id: true, tuteeId: true },
            })
          : Promise.resolve([]),
      ]);
      for (const mapping of mappings) {
        executionByParticipantId.set(mapping.participantId, mapping.tuteeId);
      }
      for (const row of originals) {
        dbOriginalByParticipantId.set(row.id, row.tuteeId);
      }
    }
  }

  const participantEntries = scheduledParticipants.map(
    ({ person, originalTuteeId }) => {
      const identityIds = new Set<string>([person.tuteeId]);
      if (originalTuteeId) identityIds.add(originalTuteeId);
      const mappedExec = executionByParticipantId.get(person.id);
      if (mappedExec) identityIds.add(mappedExec);
      const dbOriginal = dbOriginalByParticipantId.get(person.id);
      if (dbOriginal) identityIds.add(dbOriginal);
      return { person, identityIds };
    },
  );

  const excludedIdentityIds = new Set<string>(excusedTuteeIds);
  const activeEntries: typeof participantEntries = [];
  for (const entry of participantEntries) {
    let isExcused = false;
    for (const id of entry.identityIds) {
      if (excusedTuteeIds.has(id)) {
        isExcused = true;
        break;
      }
    }
    if (isExcused) {
      for (const id of entry.identityIds) excludedIdentityIds.add(id);
    } else {
      activeEntries.push(entry);
    }
  }
  if (!activeEntries.length) return null;

  const participants = activeEntries.map(({ person }) => person);
  const students = participants.map((person) => person.tuteeId);
  const attendanceTuteeIds = [
    ...new Set([
      ...activeEntries.flatMap(({ identityIds }) => [...identityIds]),
      ...(!alignedEvidence
        ? cohort.evidence.tuteeIds.filter((id) => !excludedIdentityIds.has(id))
        : []),
    ]),
  ];

  return {
    scheduledParticipants,
    activeEntries,
    participants,
    students,
    attendanceTuteeIds,
  };
}

/**
 * Attendance suppression predicate for dated `SessionPlanCohort` occurrences.
 * Kept strictly separate from recurring pairing suppression because exact
 * `planningCohortId` records suppress regardless of recorded start/end window.
 */
export async function isDatedCohortSuppressedByAttendance(
  client: DomainDb,
  params: {
    cohortId: string;
    date: string;
    startMin: number;
    endMin: number;
    allScheduledPairingIds: string[];
    attendanceTuteeIds: string[];
  },
): Promise<boolean> {
  const dayStart = new Date(`${params.date}T00:00:00Z`);
  return (
    (await client.session.count({
      where: {
        date: { gte: dayStart, lt: new Date(dayStart.getTime() + 86_400_000) },
        AND: [
          {
            OR: [
              // Exact dated cohort record suppresses regardless of recorded window (including 00:00–00:00).
              { planningCohortId: params.cohortId },
              {
                planningCohortId: null,
                pairingId: { in: params.allScheduledPairingIds },
                startMin: 0,
                endMin: 0,
              },
              {
                pairingId: { in: params.allScheduledPairingIds },
                startMin: { lt: params.endMin },
                endMin: { gt: params.startMin },
              },
            ],
          },
          {
            OR: [
              { tutorStatus: { in: ["TUTOR_ABSENT", "RESCHEDULED"] } },
              {
                tutees: {
                  some: {
                    tuteeId: { in: params.attendanceTuteeIds },
                    status: { in: ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT"] },
                  },
                },
              },
            ],
          },
        ],
      },
    })) > 0
  );
}

/**
 * Attendance suppression predicate for unpublished recurring `Pairing`
 * occurrences. Filters by `pairingId`, `tutorId`, school-date label, and
 * overlapping (or all-day 0–0) block.
 */
export async function isRecurringPairingSuppressedByAttendance(
  client: DomainDb,
  params: {
    pairingIds: string[];
    tutorId: string;
    date: string;
    startMin: number;
    endMin: number;
    studentIds: string[];
  },
): Promise<boolean> {
  const dayStart = new Date(`${params.date}T00:00:00Z`);
  return (
    (await client.session.count({
      where: {
        pairingId: { in: params.pairingIds },
        tutorId: params.tutorId,
        date: { gte: dayStart, lt: new Date(dayStart.getTime() + 86_400_000) },
        AND: [
          {
            OR: [
              {
                startMin: { lt: params.endMin },
                endMin: { gt: params.startMin },
              },
              { startMin: 0, endMin: 0 },
            ],
          },
          {
            OR: [
              { tutorStatus: { in: ["TUTOR_ABSENT", "RESCHEDULED"] } },
              {
                tutees: {
                  some: {
                    tuteeId: { in: params.studentIds },
                    status: { in: ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT"] },
                  },
                },
              },
            ],
          },
        ],
      },
    })) > 0
  );
}

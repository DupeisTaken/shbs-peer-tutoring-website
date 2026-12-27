import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma";
import { programDateKey } from "~/lib/program-time";
import { isSessionAbsoluteExpired, type Role } from "~/server/auth/config";
import type { DomainDb } from "~/server/transactions";

export const schedulePollFingerprintInput = z.object({
  role: z.enum(["tutor", "tutee"]),
  includeRecurringSchedule: z.boolean().optional(),
  includeInterviews: z.boolean().optional(),
  includeMeetings: z.boolean().optional(),
});

export type SchedulePollFingerprintInput = z.infer<
  typeof schedulePollFingerprintInput
>;

export type SchedulePollFingerprint = {
  agenda: string;
  calendar: string;
  interviews?: string;
  meetings?: string;
};

type FingerprintRow = {
  accountAlive: boolean;
  accountRole: string | null;
  accountVerified: boolean;
  accountOk: boolean;
  tutorExists: boolean;
  tutorRevoked: boolean;
  tutorStatus: string | null;
  tuteeMember: boolean;
  hasTutorId: boolean;
  hasTuteePolicy: boolean;
  timeZone: string;
  meetingExcuseCutoffMinutes: number;
  tuteeSessionExcuseCutoffDays: number;
  tuteeSessionExcuseCutoffTimeEnabled: boolean;
  tuteeSessionExcuseCutoffMinutes: number;
  // Agenda bucket aggregates
  cohortCount: bigint;
  cohortMaxUpdatedAt: Date | null;
  cohortVersionSum: bigint;
  cohortEndedScheduledCount: bigint;
  cohortStartedScheduledCount: bigint;
  cohortPastTuteeExcuseCutoffCount: bigint;
  excuseCount: bigint;
  excuseMaxUpdatedAt: Date | null;
  excuseVersionSum: bigint;
  participantCount: bigint;
  participantMaxUpdatedAt: Date | null;
  participantVersionSum: bigint;
  sessionCount: bigint;
  sessionMaxUpdatedAt: Date | null;
  requestCount: bigint;
  requestOpenCount: bigint;
  requestMaxUpdatedAt: Date | null;
  requestVersionSum: bigint;
  responseCount: bigint;
  responsePendingCount: bigint;
  responseMaxDeliveredAt: Date | null;
  responseMaxRespondedAt: Date | null;
  responseMaxDeadline: Date | null;
  suggestionCount: bigint;
  suggestionUnusedCount: bigint;
  suggestionMaxCreatedAt: Date | null;
  suggestionMaxUsedAt: Date | null;
  suggestionVersionSum: bigint;
  noticeCount: bigint;
  noticeActionableCount: bigint;
  noticeMaxUpdatedAt: Date | null;
  executionCount: bigint;
  executionRevisionSum: bigint;
  schoolCalCount: bigint;
  schoolCalMaxUpdatedAt: Date | null;
  schoolCalVersionSum: bigint;
  schoolCalRevSum: bigint;
  programCalCount: bigint;
  programCalMaxUpdatedAt: Date | null;
  programCalVersionSum: bigint;
  refreshCount: bigint;
  refreshMaxUpdatedAt: Date | null;
  refreshVersionSum: bigint;
  activeTermId: string | null;
  activeTermStartDate: Date | null;
  activeTermEndDate: Date | null;
  roomCount: bigint;
  roomHashSum: bigint;
  pairingCount: bigint;
  pairingRoomVersionSum: bigint;
  pairingHashSum: bigint;
  // Interviews bucket aggregates (only populated when active tutor + includeInterviews)
  interviewFeatureEnabled: boolean;
  serviceHoursFeatureEnabled: boolean;
  interviewAssignmentCount: bigint;
  interviewHeadCount: bigint;
  interviewAppMaxUpdatedAt: Date | null;
  interviewCompletedMaxAt: Date | null;
  interviewValidCount: bigint;
  interviewPastOpenCount: bigint;
  interviewUnscheduledCount: bigint;
  interviewVoteCount: bigint;
  interviewVoteHashSum: bigint;
  interviewPendingApprovalCount: bigint;
  interviewPendingApprovalMaxAt: Date | null;
  // Meetings bucket aggregates (only populated when active tutor + includeMeetings)
  meetingsFeatureEnabled: boolean;
  meetingCount: bigint;
  meetingMaxDate: Date | null;
  meetingUpcomingCount: bigint;
  meetingExcusableCount: bigint;
  meetingHashSum: bigint;
  meetingAttendanceCount: bigint;
  meetingAttendanceMaxExcusedAt: Date | null;
  meetingAttendanceHashSum: bigint;
};

function digest(parts: readonly unknown[]): string {
  const normalized = parts.map((value) => {
    if (value instanceof Date) return value.toISOString();
    if (value === null || value === undefined) return "";
    if (typeof value === "bigint" || typeof value === "number" || typeof value === "boolean")
      return String(value);
    return JSON.stringify(value);
  });
  return createHash("sha256")
    .update(normalized.join("|"))
    .digest("hex")
    .slice(0, 12);
}

/**
 * Ultra-lightweight, read-only revision fingerprint for participant schedule polling.
 * Executes ONE aggregate SQL round-trip with zero locks and returns ~75–120 bytes of
 * 12-char digests so open tabs skip full agenda/personalSchedule/schoolCalendar fetches
 * whenever nothing changed.
 */
export async function readSchedulePollFingerprint(
  db: DomainDb,
  actor: {
    id: string;
    tutorId?: string | null;
    historyAccessRevision?: number | null;
    sessionVersion?: number | null;
    authTime?: unknown;
    requireAuthTime?: boolean;
  },
  input: SchedulePollFingerprintInput,
  now = new Date(),
): Promise<SchedulePollFingerprint> {
  const checkSessionVersion = actor.sessionVersion !== undefined;
  if (checkSessionVersion && !Number.isSafeInteger(actor.sessionVersion)) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Session expired. Sign in again before continuing.",
    });
  }
  const isTutorRole = input.role === "tutor";
  const includeRecurring = isTutorRole && input.includeRecurringSchedule === true;
  const includeInterviews = isTutorRole && input.includeInterviews === true;
  const includeMeetings = isTutorRole && input.includeMeetings === true;
  const expectedHistoryRevision = actor.historyAccessRevision ?? 0;
  const expectedSessionVersion = checkSessionVersion ? actor.sessionVersion! : 0;

  const withKeyword = isTutorRole
    ? Prisma.sql`WITH`
    : Prisma.sql`WITH RECURSIVE`;

  const roleCtes = isTutorRole
    ? Prisma.sql`
      visible_plans(id, "timeZone") AS MATERIALIZED (
        SELECT p.id, p."timeZone"
        FROM actor a
        JOIN "SessionPlan" p ON p."tutorId" = a."tutorId"
        WHERE NOT EXISTS (
          SELECT 1 FROM "SessionPlanExecution" pe WHERE pe."planId" = p.id
        )
        UNION
        SELECT p.id, p."timeZone"
        FROM actor a
        JOIN "SessionPlanExecution" pe ON pe."tutorId" = a."tutorId"
        JOIN "SessionPlan" p ON p.id = pe."planId"
      )`
    : Prisma.sql`
      retirement_family(id) AS (
        SELECT id FROM actor
        UNION
        SELECT u.id
        FROM "User" u
        JOIN retirement_family f ON u."mergedIntoId" = f.id
      ),
      policy_owners(id) AS (
        SELECT id FROM actor
        UNION
        SELECT r."sourceUserId"
        FROM "RetiredHistoryOwnership" r
        JOIN retirement_family f ON f.id = r."sourceUserId"
        JOIN "User" src ON src.id = r."sourceUserId"
        WHERE r."readerUserId" = ${actor.id}
          AND r.state = 'ASSIGNED'
          AND src."mergedIntoId" IS NOT NULL
          AND src."recoveryVoidedAt" IS NULL
      ),
      owned_students(id) AS (
        SELECT a."studentId" AS id FROM actor a WHERE a."studentId" IS NOT NULL
        UNION
        SELECT spo."tuteeId" AS id
        FROM "StudentProfileOwnership" spo
        WHERE spo."userId" = ${actor.id}
      ),
      current_students(id) AS MATERIALIZED (
        SELECT t.id
        FROM "Tutee" t
        JOIN owned_students os ON os.id = t.id
        WHERE t.status = 'ACTIVE'
      ),
      visible_plans(id, "timeZone") AS MATERIALIZED (
        SELECT p.id, p."timeZone"
        FROM (
          SELECT spp."planId" AS id
          FROM current_students cs
          JOIN "SessionPlanParticipant" spp ON spp."tuteeId" = cs.id
          WHERE NOT EXISTS (
            SELECT 1 FROM "SessionParticipantExecution" spe WHERE spe."participantId" = spp.id
          )
          UNION
          SELECT spp."planId" AS id
          FROM current_students cs
          JOIN "SessionParticipantExecution" spe ON spe."tuteeId" = cs.id
          JOIN "SessionPlanParticipant" spp ON spp.id = spe."participantId"
        ) vp_ids
        JOIN "SessionPlan" p ON p.id = vp_ids.id
      )`;

  const optionalCtes: Prisma.Sql[] = [];

  if (includeInterviews || includeMeetings) {
    optionalCtes.push(Prisma.sql`
      feature_flags AS MATERIALIZED (
        SELECT
          COALESCE(BOOL_OR(f.enabled) FILTER (WHERE f.key = 'INTERVIEWS'), true) AS "interviewFeatureEnabled",
          COALESCE(BOOL_OR(f.enabled) FILTER (WHERE f.key = 'SERVICE_HOURS'), true) AS "serviceHoursFeatureEnabled",
          COALESCE(BOOL_OR(f.enabled) FILTER (WHERE f.key = 'MEETINGS'), true) AS "meetingsFeatureEnabled"
        FROM "ProgramFeature" f
        WHERE f.key IN ('INTERVIEWS', 'SERVICE_HOURS', 'MEETINGS')
      )`);
  }

  if (includeRecurring) {
    optionalCtes.push(Prisma.sql`
      pairing_agg AS MATERIALIZED (
        SELECT
          COUNT(*)::bigint AS "pairingCount",
          COALESCE(SUM(p."roomVersion"), 0)::bigint AS "pairingRoomVersionSum",
          COALESCE(SUM(hashtext(
            p.id || ':' || p."dayOfWeek" || ':' || p."startMin" || ':' || p."endMin" || ':' ||
            COALESCE(p."roomId", '') || ':' || COALESCE(p."scheduleEffectiveFrom", '') || ':' || p."scheduleConfirmed"::text || ':' ||
            COALESCE(p."groupId", '') || ':' || COALESCE(pg."primaryPairingId", '') || ':' || p.subject || ':' || t.active::text || ':' ||
            COALESCE(t."startDate"::text, '') || ':' || COALESCE(t."endDate"::text, '') || ':' ||
            COALESCE((
              SELECT string_agg(pt."tuteeId" || ':' || tu."englishName", ',' ORDER BY pt."tuteeId")
              FROM "PairingTutee" pt
              JOIN "Tutee" tu ON tu.id = pt."tuteeId" AND tu.status <> 'INACTIVE'
              WHERE pt."pairingId" = p.id
            ), '')
          )::bigint), 0)::bigint AS "pairingHashSum"
        FROM (
          SELECT spa."pairingId" AS id
          FROM visible_plans vp
          JOIN "SessionPlanAssignment" spa ON spa."planId" = vp.id
          UNION
          SELECT p2.id
          FROM actor a
          JOIN "Pairing" p2 ON p2."tutorId" = a."tutorId"
        ) pids
        JOIN "Pairing" p ON p.id = pids.id
        JOIN "Term" t ON t.id = p."termId"
        LEFT JOIN "PairingGroup" pg ON pg.id = p."groupId"
      )`);
  }

  if (includeInterviews) {
    optionalCtes.push(Prisma.sql`
      my_interview_assignments AS MATERIALIZED (
        SELECT ia."applicationId", ia."isHead"
        FROM actor a
        JOIN "InterviewAssignment" ia ON ia."tutorId" = a."tutorId"
        WHERE a."tutorStatus" = 'ACTIVE'
      ),
      interview_app_agg AS (
        SELECT
          COUNT(*)::bigint AS "interviewAssignmentCount",
          COUNT(*) FILTER (WHERE ia."isHead")::bigint AS "interviewHeadCount",
          MAX(app."updatedAt") AS "interviewAppMaxUpdatedAt",
          MAX(app."interviewCompletedAt") AS "interviewCompletedMaxAt",
          COUNT(*) FILTER (WHERE app."invalidatedAt" IS NULL)::bigint AS "interviewValidCount",
          COUNT(*) FILTER (
            WHERE app."invalidatedAt" IS NULL AND app.status IN ('PENDING', 'INTERVIEW') AND app."interviewAt" <= ${now}
          )::bigint AS "interviewPastOpenCount",
          COUNT(*) FILTER (
            WHERE app."invalidatedAt" IS NULL AND app.status IN ('PENDING', 'INTERVIEW') AND app."interviewAt" IS NULL
          )::bigint AS "interviewUnscheduledCount"
        FROM my_interview_assignments ia
        JOIN "TutorApplication" app ON app.id = ia."applicationId"
      ),
      interview_vote_agg AS (
        SELECT
          COUNT(*)::bigint AS "interviewVoteCount",
          COALESCE(SUM(hashtext(iv."applicationId" || ':' || iv."tutorId" || ':' || iv.accept::text || ':' || COALESCE(iv.comment, ''))::bigint), 0)::bigint AS "interviewVoteHashSum"
        FROM my_interview_assignments ia
        JOIN "InterviewVote" iv ON iv."applicationId" = ia."applicationId"
      ),
      interview_approval_agg AS (
        SELECT
          COUNT(*)::bigint AS "interviewPendingApprovalCount",
          MAX(ar."createdAt") AS "interviewPendingApprovalMaxAt"
        FROM "ApprovalRequest" ar
        WHERE ar.state = 'PENDING'
          AND ar.operation IN ('tutor.decideInterview', 'interviewManagement.complete')
      ),
      interview_agg AS MATERIALIZED (
        SELECT
          ff."interviewFeatureEnabled",
          ff."serviceHoursFeatureEnabled",
          iaa."interviewAssignmentCount",
          iaa."interviewHeadCount",
          iaa."interviewAppMaxUpdatedAt",
          iaa."interviewCompletedMaxAt",
          iaa."interviewValidCount",
          iaa."interviewPastOpenCount",
          iaa."interviewUnscheduledCount",
          iva."interviewVoteCount",
          iva."interviewVoteHashSum",
          iapa."interviewPendingApprovalCount",
          iapa."interviewPendingApprovalMaxAt"
        FROM feature_flags ff
        CROSS JOIN interview_app_agg iaa
        CROSS JOIN interview_vote_agg iva
        CROSS JOIN interview_approval_agg iapa
      )`);
  }

  if (includeMeetings) {
    optionalCtes.push(Prisma.sql`
      meeting_rows_agg AS (
        SELECT
          COUNT(*)::bigint AS "meetingCount",
          MAX(m.date) AS "meetingMaxDate",
          COUNT(*) FILTER (WHERE m.date >= ${now})::bigint AS "meetingUpcomingCount",
          COUNT(*) FILTER (
            WHERE m.date >= (${now}::timestamp + make_interval(mins => tc."meetingExcuseCutoffMinutes"))
          )::bigint AS "meetingExcusableCount",
          COALESCE(SUM(hashtext(m.id || ':' || m.title)::bigint), 0)::bigint AS "meetingHashSum"
        FROM "TutorMeeting" m
        CROSS JOIN timing_cfg tc
      ),
      meeting_att_agg AS (
        SELECT
          COUNT(*)::bigint AS "meetingAttendanceCount",
          MAX(ma."excusedAt") AS "meetingAttendanceMaxExcusedAt",
          COALESCE(SUM(hashtext(ma.id || ':' || ma.status::text || ':' || COALESCE(ma.reason, ''))::bigint), 0)::bigint AS "meetingAttendanceHashSum"
        FROM actor a
        JOIN "MeetingAttendance" ma ON ma."tutorId" = a."tutorId"
        WHERE a."tutorStatus" = 'ACTIVE'
      ),
      meeting_agg AS MATERIALIZED (
        SELECT
          ff."meetingsFeatureEnabled",
          mra."meetingCount",
          mra."meetingMaxDate",
          mra."meetingUpcomingCount",
          mra."meetingExcusableCount",
          mra."meetingHashSum",
          maa."meetingAttendanceCount",
          maa."meetingAttendanceMaxExcusedAt",
          maa."meetingAttendanceHashSum"
        FROM feature_flags ff
        CROSS JOIN meeting_rows_agg mra
        CROSS JOIN meeting_att_agg maa
      )`);
  }

  const optionalCtesSql = optionalCtes.length
    ? Prisma.sql`, ${Prisma.join(optionalCtes, ", ")}`
    : Prisma.empty;

  const hasTuteePolicySelect = isTutorRole
    ? Prisma.sql`false AS "hasTuteePolicy"`
    : Prisma.sql`EXISTS (
        SELECT 1 FROM "PolicyAcceptance" pa
        WHERE pa."userId" IN (SELECT id FROM policy_owners)
          AND pa.slug = 'tutee-policy'
      ) AS "hasTuteePolicy"`;

  const pairingSelect = includeRecurring
    ? Prisma.sql`
      pra."pairingCount",
      pra."pairingRoomVersionSum",
      pra."pairingHashSum"`
    : Prisma.sql`
      0::bigint AS "pairingCount",
      0::bigint AS "pairingRoomVersionSum",
      0::bigint AS "pairingHashSum"`;

  const interviewSelect = includeInterviews
    ? Prisma.sql`
      ia."interviewFeatureEnabled",
      ia."serviceHoursFeatureEnabled",
      ia."interviewAssignmentCount",
      ia."interviewHeadCount",
      ia."interviewAppMaxUpdatedAt",
      ia."interviewCompletedMaxAt",
      ia."interviewValidCount",
      ia."interviewPastOpenCount",
      ia."interviewUnscheduledCount",
      ia."interviewVoteCount",
      ia."interviewVoteHashSum",
      ia."interviewPendingApprovalCount",
      ia."interviewPendingApprovalMaxAt"`
    : Prisma.sql`
      true AS "interviewFeatureEnabled",
      true AS "serviceHoursFeatureEnabled",
      0::bigint AS "interviewAssignmentCount",
      0::bigint AS "interviewHeadCount",
      NULL::timestamp AS "interviewAppMaxUpdatedAt",
      NULL::timestamp AS "interviewCompletedMaxAt",
      0::bigint AS "interviewValidCount",
      0::bigint AS "interviewPastOpenCount",
      0::bigint AS "interviewUnscheduledCount",
      0::bigint AS "interviewVoteCount",
      0::bigint AS "interviewVoteHashSum",
      0::bigint AS "interviewPendingApprovalCount",
      NULL::timestamp AS "interviewPendingApprovalMaxAt"`;

  const meetingSelect = includeMeetings
    ? Prisma.sql`
      ma."meetingsFeatureEnabled",
      ma."meetingCount",
      ma."meetingMaxDate",
      ma."meetingUpcomingCount",
      ma."meetingExcusableCount",
      ma."meetingHashSum",
      ma."meetingAttendanceCount",
      ma."meetingAttendanceMaxExcusedAt",
      ma."meetingAttendanceHashSum"`
    : Prisma.sql`
      true AS "meetingsFeatureEnabled",
      0::bigint AS "meetingCount",
      NULL::timestamp AS "meetingMaxDate",
      0::bigint AS "meetingUpcomingCount",
      0::bigint AS "meetingExcusableCount",
      0::bigint AS "meetingHashSum",
      0::bigint AS "meetingAttendanceCount",
      NULL::timestamp AS "meetingAttendanceMaxExcusedAt",
      0::bigint AS "meetingAttendanceHashSum"`;

  const optionalJoins: Prisma.Sql[] = [];
  if (includeRecurring) optionalJoins.push(Prisma.sql`CROSS JOIN pairing_agg pra`);
  if (includeInterviews) optionalJoins.push(Prisma.sql`CROSS JOIN interview_agg ia`);
  if (includeMeetings) optionalJoins.push(Prisma.sql`CROSS JOIN meeting_agg ma`);
  const optionalJoinsSql = optionalJoins.length
    ? Prisma.join(optionalJoins, "\n    ")
    : Prisma.empty;

  const query = Prisma.sql`
    ${withKeyword} actor AS MATERIALIZED (
      SELECT
        u.id,
        u.role,
        u."tutorId",
        u."studentId",
        u."tutorAccessRevoked",
        u."tuteeMember",
        u."suspendedAt",
        u."mergedIntoId",
        u."recoveryVoidedAt",
        u."mustChangePassword",
        u."emailVerifiedAt",
        u."sessionVersion",
        u."historyAccessRevision",
        sd.reason AS "departureReason",
        t.id AS "tutorRecordId",
        t.status AS "tutorStatus"
      FROM "User" u
      LEFT JOIN "SchoolDeparture" sd ON sd."userId" = u.id
      LEFT JOIN "Tutor" t ON t.id = u."tutorId"
      WHERE u.id = ${actor.id}
    ),
    ${roleCtes},
    timing_cfg AS MATERIALIZED (
      SELECT
        COALESCE(ps."timeZone", 'Asia/Shanghai') AS "timeZone",
        COALESCE(ps."meetingExcuseCutoffMinutes", 45) AS "meetingExcuseCutoffMinutes",
        COALESCE(ps."tuteeSessionExcuseCutoffDays", 1) AS "tuteeSessionExcuseCutoffDays",
        COALESCE(ps."tuteeSessionExcuseCutoffTimeEnabled", true) AS "tuteeSessionExcuseCutoffTimeEnabled",
        COALESCE(ps."tuteeSessionExcuseCutoffMinutes", 1320) AS "tuteeSessionExcuseCutoffMinutes"
      FROM (SELECT 1) s
      LEFT JOIN "ProgramSettings" ps ON ps.id = 'program'
    ),
    visible_cohorts AS MATERIALIZED (
      SELECT
        c.id,
        c.date,
        c.status,
        c.version,
        c."startsAt",
        c."endsAt",
        c."updatedAt",
        c."refreshSuppressed",
        vp."timeZone"
      FROM visible_plans vp
      JOIN "SessionPlanCohort" c ON c."planId" = vp.id
    ),
    visible_participants AS MATERIALIZED (
      SELECT
        p.id,
        p."updatedAt",
        p.version
      FROM visible_plans vp
      JOIN "SessionPlanParticipant" p ON p."planId" = vp.id
    ),
    visible_requests AS MATERIALIZED (
      SELECT
        r.id,
        r.status,
        r.version,
        r."updatedAt"
      FROM visible_plans vp
      JOIN "SessionPlanningRequest" r ON r."planId" = vp.id
    ),
    cohort_agg AS (
      SELECT
        COUNT(*)::bigint AS "cohortCount",
        MAX(c."updatedAt") AS "cohortMaxUpdatedAt",
        COALESCE(SUM(c.version), 0)::bigint AS "cohortVersionSum",
        COUNT(*) FILTER (
          WHERE c."endsAt" <= ${now} AND c.status = 'SCHEDULED' AND NOT c."refreshSuppressed"
        )::bigint AS "cohortEndedScheduledCount",
        COUNT(*) FILTER (
          WHERE c."startsAt" <= ${now} AND c.status = 'SCHEDULED'
        )::bigint AS "cohortStartedScheduledCount",
        COUNT(*) FILTER (
          WHERE c.status = 'SCHEDULED'
            AND (
              (tc."tuteeSessionExcuseCutoffDays" <= 0 AND c."startsAt" <= ${now})
              OR (
                tc."tuteeSessionExcuseCutoffDays" > 0
                AND NOT tc."tuteeSessionExcuseCutoffTimeEnabled"
                AND ${now}::timestamptz
                    >= ((c.date::date - tc."tuteeSessionExcuseCutoffDays" + 1)::timestamp
                        AT TIME ZONE c."timeZone")
              )
              OR (
                tc."tuteeSessionExcuseCutoffDays" > 0
                AND tc."tuteeSessionExcuseCutoffTimeEnabled"
                AND ${now}::timestamptz
                    > (((c.date::date - tc."tuteeSessionExcuseCutoffDays")::timestamp
                        + make_interval(mins => tc."tuteeSessionExcuseCutoffMinutes"))
                       AT TIME ZONE c."timeZone")
              )
            )
        )::bigint AS "cohortPastTuteeExcuseCutoffCount"
      FROM visible_cohorts c
      CROSS JOIN timing_cfg tc
    ),
    excuse_agg AS (
      SELECT
        COUNT(*)::bigint AS "excuseCount",
        MAX(e."updatedAt") AS "excuseMaxUpdatedAt",
        COALESCE(SUM(e.version), 0)::bigint AS "excuseVersionSum"
      FROM visible_cohorts vc
      JOIN "SessionTuteeExcuse" e ON e."cohortId" = vc.id
    ),
    participant_agg AS (
      SELECT
        COUNT(*)::bigint AS "participantCount",
        MAX(p."updatedAt") AS "participantMaxUpdatedAt",
        COALESCE(SUM(p.version), 0)::bigint AS "participantVersionSum"
      FROM visible_participants p
    ),
    session_agg AS (
      SELECT
        COUNT(*)::bigint AS "sessionCount",
        MAX(s."updatedAt") AS "sessionMaxUpdatedAt"
      FROM visible_cohorts vc
      JOIN "Session" s ON s."planningCohortId" = vc.id
    ),
    exec_agg AS (
      SELECT
        (pe.cnt + spe.cnt + sre.cnt)::bigint AS "executionCount",
        (pe.rev + spe.rev + sre.rev)::bigint AS "executionRevisionSum"
      FROM
        (
          SELECT COUNT(*)::bigint AS cnt, COALESCE(SUM(e.revision), 0)::bigint AS rev
          FROM visible_plans vp
          JOIN "SessionPlanExecution" e ON e."planId" = vp.id
        ) pe,
        (
          SELECT COUNT(*)::bigint AS cnt, COALESCE(SUM(e.revision), 0)::bigint AS rev
          FROM visible_participants vp
          JOIN "SessionParticipantExecution" e ON e."participantId" = vp.id
        ) spe,
        (
          SELECT COUNT(*)::bigint AS cnt, COALESCE(SUM(e.revision), 0)::bigint AS rev
          FROM "SessionResponseExecution" e
          WHERE e."userId" = ${actor.id}
        ) sre
    ),
    agenda_plan_agg AS MATERIALIZED (
      SELECT
        ca."cohortCount",
        ca."cohortMaxUpdatedAt",
        ca."cohortVersionSum",
        ca."cohortEndedScheduledCount",
        ca."cohortStartedScheduledCount",
        ca."cohortPastTuteeExcuseCutoffCount",
        exa."excuseCount",
        exa."excuseMaxUpdatedAt",
        exa."excuseVersionSum",
        pa."participantCount",
        pa."participantMaxUpdatedAt",
        pa."participantVersionSum",
        sa."sessionCount",
        sa."sessionMaxUpdatedAt",
        ea."executionCount",
        ea."executionRevisionSum"
      FROM cohort_agg ca
      CROSS JOIN excuse_agg exa
      CROSS JOIN participant_agg pa
      CROSS JOIN session_agg sa
      CROSS JOIN exec_agg ea
    ),
    request_agg AS (
      SELECT
        COUNT(*)::bigint AS "requestCount",
        COUNT(*) FILTER (WHERE r.status IN ('PENDING', 'SPLIT_REQUESTED'))::bigint AS "requestOpenCount",
        MAX(r."updatedAt") AS "requestMaxUpdatedAt",
        COALESCE(SUM(r.version), 0)::bigint AS "requestVersionSum"
      FROM visible_requests r
    ),
    response_agg AS (
      SELECT
        COUNT(*)::bigint AS "responseCount",
        COUNT(*) FILTER (WHERE resp.state = 'PENDING')::bigint AS "responsePendingCount",
        MAX(resp."deliveredAt") AS "responseMaxDeliveredAt",
        MAX(resp."respondedAt") AS "responseMaxRespondedAt",
        MAX(resp.deadline) AS "responseMaxDeadline"
      FROM visible_requests r
      JOIN "SessionPlanningOffer" o ON o."requestId" = r.id
      JOIN "SessionPlanningResponse" resp ON resp."offerId" = o.id
      WHERE r.status IN ('PENDING', 'SPLIT_REQUESTED')
    ),
    suggestion_agg AS (
      SELECT
        COUNT(*)::bigint AS "suggestionCount",
        COUNT(*) FILTER (WHERE sg."usedAt" IS NULL)::bigint AS "suggestionUnusedCount",
        MAX(sg."createdAt") AS "suggestionMaxCreatedAt",
        MAX(sg."usedAt") AS "suggestionMaxUsedAt",
        COALESCE(SUM(sg.version), 0)::bigint AS "suggestionVersionSum"
      FROM visible_plans vp
      JOIN "SessionPlanningSuggestion" sg ON sg."planId" = vp.id
    ),
    notice_agg AS (
      SELECT
        COUNT(*)::bigint AS "noticeCount",
        COUNT(*) FILTER (
          WHERE n.status <> 'SENT' OR n.event = 'deadline_missed'
        )::bigint AS "noticeActionableCount",
        MAX(n."updatedAt") AS "noticeMaxUpdatedAt"
      FROM "SessionNotice" n
      WHERE n."recipientUserId" = ${actor.id}
    ),
    agenda_flow_agg AS MATERIALIZED (
      SELECT
        ra."requestCount",
        ra."requestOpenCount",
        ra."requestMaxUpdatedAt",
        ra."requestVersionSum",
        rpa."responseCount",
        rpa."responsePendingCount",
        rpa."responseMaxDeliveredAt",
        rpa."responseMaxRespondedAt",
        rpa."responseMaxDeadline",
        sga."suggestionCount",
        sga."suggestionUnusedCount",
        sga."suggestionMaxCreatedAt",
        sga."suggestionMaxUsedAt",
        sga."suggestionVersionSum",
        na."noticeCount",
        na."noticeActionableCount",
        na."noticeMaxUpdatedAt"
      FROM request_agg ra
      CROSS JOIN response_agg rpa
      CROSS JOIN suggestion_agg sga
      CROSS JOIN notice_agg na
    ),
    school_cal_agg AS (
      SELECT
        COUNT(*)::bigint AS "schoolCalCount",
        MAX(sc."updatedAt") AS "schoolCalMaxUpdatedAt",
        COALESCE(SUM(sc.version), 0)::bigint AS "schoolCalVersionSum",
        COALESCE(SUM(sc."scheduleRevision"), 0)::bigint AS "schoolCalRevSum"
      FROM "SchoolCalendarDay" sc
    ),
    program_cal_agg AS (
      SELECT
        COUNT(*)::bigint AS "programCalCount",
        MAX(pc."updatedAt") AS "programCalMaxUpdatedAt",
        COALESCE(SUM(pc.version), 0)::bigint AS "programCalVersionSum"
      FROM "ProgramCalendarDay" pc
    ),
    refresh_agg AS (
      SELECT
        COUNT(*)::bigint AS "refreshCount",
        MAX(sr."updatedAt") AS "refreshMaxUpdatedAt",
        COALESCE(SUM(sr.version), 0)::bigint AS "refreshVersionSum"
      FROM "ScheduledProgramRefresh" sr
    ),
    active_term AS (
      SELECT
        t.id AS "activeTermId",
        t."startDate" AS "activeTermStartDate",
        t."endDate" AS "activeTermEndDate"
      FROM "Term" t
      WHERE t.active = true
      ORDER BY t."createdAt" DESC
      LIMIT 1
    ),
    room_agg AS (
      SELECT
        COUNT(*)::bigint AS "roomCount",
        COALESCE(SUM(hashtext(r.id || ':' || r.name || ':' || r."programOrder")::bigint), 0)::bigint AS "roomHashSum"
      FROM "Room" r
    ),
    agenda_global_agg AS MATERIALIZED (
      SELECT
        sca."schoolCalCount",
        sca."schoolCalMaxUpdatedAt",
        sca."schoolCalVersionSum",
        sca."schoolCalRevSum",
        pca."programCalCount",
        pca."programCalMaxUpdatedAt",
        pca."programCalVersionSum",
        rfa."refreshCount",
        rfa."refreshMaxUpdatedAt",
        rfa."refreshVersionSum",
        at."activeTermId",
        at."activeTermStartDate",
        at."activeTermEndDate",
        rma."roomCount",
        rma."roomHashSum"
      FROM school_cal_agg sca
      CROSS JOIN program_cal_agg pca
      CROSS JOIN refresh_agg rfa
      LEFT JOIN active_term at ON true
      CROSS JOIN room_agg rma
    )${optionalCtesSql}
    SELECT
      (
        a.id IS NOT NULL
        AND a."mergedIntoId" IS NULL
        AND a."recoveryVoidedAt" IS NULL
        AND a."historyAccessRevision" = ${expectedHistoryRevision}
        AND (${!checkSessionVersion} OR a."sessionVersion" = ${expectedSessionVersion})
      ) AS "accountAlive",
      a.role::text AS "accountRole",
      (
        a."mustChangePassword" IS NOT TRUE
        AND a."emailVerifiedAt" IS NOT NULL
      ) AS "accountVerified",
      (
        a.id IS NOT NULL
        AND a.role <> 'VIEWER'
        AND a."suspendedAt" IS NULL
        AND a."mergedIntoId" IS NULL
        AND a."recoveryVoidedAt" IS NULL
        AND a."departureReason" IS NULL
      ) AS "accountOk",
      (a."tutorRecordId" IS NOT NULL) AS "tutorExists",
      COALESCE(a."tutorAccessRevoked", false) AS "tutorRevoked",
      a."tutorStatus",
      COALESCE(a."tuteeMember", false) AS "tuteeMember",
      (a."tutorId" IS NOT NULL) AS "hasTutorId",
      ${hasTuteePolicySelect},
      tc."timeZone",
      tc."meetingExcuseCutoffMinutes",
      tc."tuteeSessionExcuseCutoffDays",
      tc."tuteeSessionExcuseCutoffTimeEnabled",
      tc."tuteeSessionExcuseCutoffMinutes",
      apa."cohortCount",
      apa."cohortMaxUpdatedAt",
      apa."cohortVersionSum",
      apa."cohortEndedScheduledCount",
      apa."cohortStartedScheduledCount",
      apa."cohortPastTuteeExcuseCutoffCount",
      apa."excuseCount",
      apa."excuseMaxUpdatedAt",
      apa."excuseVersionSum",
      apa."participantCount",
      apa."participantMaxUpdatedAt",
      apa."participantVersionSum",
      apa."sessionCount",
      apa."sessionMaxUpdatedAt",
      afa."requestCount",
      afa."requestOpenCount",
      afa."requestMaxUpdatedAt",
      afa."requestVersionSum",
      afa."responseCount",
      afa."responsePendingCount",
      afa."responseMaxDeliveredAt",
      afa."responseMaxRespondedAt",
      afa."responseMaxDeadline",
      afa."suggestionCount",
      afa."suggestionUnusedCount",
      afa."suggestionMaxCreatedAt",
      afa."suggestionMaxUsedAt",
      afa."suggestionVersionSum",
      afa."noticeCount",
      afa."noticeActionableCount",
      afa."noticeMaxUpdatedAt",
      apa."executionCount",
      apa."executionRevisionSum",
      aga."schoolCalCount",
      aga."schoolCalMaxUpdatedAt",
      aga."schoolCalVersionSum",
      aga."schoolCalRevSum",
      aga."programCalCount",
      aga."programCalMaxUpdatedAt",
      aga."programCalVersionSum",
      aga."refreshCount",
      aga."refreshMaxUpdatedAt",
      aga."refreshVersionSum",
      aga."activeTermId",
      aga."activeTermStartDate",
      aga."activeTermEndDate",
      aga."roomCount",
      aga."roomHashSum",
      ${pairingSelect},
      ${interviewSelect},
      ${meetingSelect}
    FROM (SELECT 1) seed
    LEFT JOIN actor a ON true
    CROSS JOIN timing_cfg tc
    CROSS JOIN agenda_plan_agg apa
    CROSS JOIN agenda_flow_agg afa
    CROSS JOIN agenda_global_agg aga
    ${optionalJoinsSql}
  `;

  const [row] = await db.$queryRaw<FingerprintRow[]>(query);

  if (!row?.accountAlive) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "History access changed. Sign in again before continuing.",
    });
  }
  if (
    (actor.requireAuthTime || actor.authTime !== undefined) &&
    (!row.accountRole ||
      isSessionAbsoluteExpired(
        actor.authTime,
        row.accountRole as Role,
        now.getTime(),
      ))
  ) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Session expired. Sign in again before continuing.",
    });
  }
  if (!row.accountVerified || !row.accountOk) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This account cannot read scheduling updates.",
    });
  }
  if (isTutorRole && (!row.tutorExists || row.tutorRevoked)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Tutor access is required.",
    });
  }
  if (
    !isTutorRole &&
    (!row.tuteeMember || (row.hasTutorId && !row.hasTuteePolicy))
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Accept the tutee policy before entering the tutee area.",
    });
  }

  const todayKey = programDateKey(now, row.timeZone);
  const calendar = digest([
    todayKey,
    row.timeZone,
    row.schoolCalCount,
    row.schoolCalMaxUpdatedAt,
    row.schoolCalVersionSum,
    row.schoolCalRevSum,
    row.programCalCount,
    row.programCalMaxUpdatedAt,
    row.programCalVersionSum,
  ]);
  const agenda = digest([
    todayKey,
    row.timeZone,
    row.tuteeSessionExcuseCutoffDays,
    row.tuteeSessionExcuseCutoffTimeEnabled,
    row.tuteeSessionExcuseCutoffMinutes,
    row.tutorStatus,
    row.tutorRevoked,
    row.tuteeMember,
    row.cohortCount,
    row.cohortMaxUpdatedAt,
    row.cohortVersionSum,
    row.cohortEndedScheduledCount,
    row.cohortStartedScheduledCount,
    row.cohortPastTuteeExcuseCutoffCount,
    row.excuseCount,
    row.excuseMaxUpdatedAt,
    row.excuseVersionSum,
    row.participantCount,
    row.participantMaxUpdatedAt,
    row.participantVersionSum,
    row.sessionCount,
    row.sessionMaxUpdatedAt,
    row.requestCount,
    row.requestOpenCount,
    row.requestMaxUpdatedAt,
    row.requestVersionSum,
    row.responseCount,
    row.responsePendingCount,
    row.responseMaxDeliveredAt,
    row.responseMaxRespondedAt,
    row.responseMaxDeadline,
    row.suggestionCount,
    row.suggestionUnusedCount,
    row.suggestionMaxCreatedAt,
    row.suggestionMaxUsedAt,
    row.suggestionVersionSum,
    row.noticeCount,
    row.noticeActionableCount,
    row.noticeMaxUpdatedAt,
    row.executionCount,
    row.executionRevisionSum,
    calendar,
    row.refreshCount,
    row.refreshMaxUpdatedAt,
    row.refreshVersionSum,
    row.activeTermId,
    row.activeTermStartDate,
    row.activeTermEndDate,
    row.roomCount,
    row.roomHashSum,
    ...(includeRecurring
      ? [row.pairingCount, row.pairingRoomVersionSum, row.pairingHashSum]
      : []),
  ]);

  const activeTutor = isTutorRole && row.tutorStatus === "ACTIVE";
  const result: SchedulePollFingerprint = { agenda, calendar };
  if (activeTutor && includeInterviews) {
    result.interviews = digest([
      todayKey,
      row.interviewFeatureEnabled,
      row.serviceHoursFeatureEnabled,
      row.interviewAssignmentCount,
      row.interviewHeadCount,
      row.interviewAppMaxUpdatedAt,
      row.interviewCompletedMaxAt,
      row.interviewValidCount,
      row.interviewPastOpenCount,
      row.interviewUnscheduledCount,
      row.interviewVoteCount,
      row.interviewVoteHashSum,
      row.interviewPendingApprovalCount,
      row.interviewPendingApprovalMaxAt,
    ]);
  }
  if (activeTutor && includeMeetings) {
    result.meetings = digest([
      todayKey,
      row.meetingExcuseCutoffMinutes,
      row.meetingsFeatureEnabled,
      row.meetingCount,
      row.meetingMaxDate,
      row.meetingUpcomingCount,
      row.meetingExcusableCount,
      row.meetingHashSum,
      row.meetingAttendanceCount,
      row.meetingAttendanceMaxExcusedAt,
      row.meetingAttendanceHashSum,
    ]);
  }
  return result;
}

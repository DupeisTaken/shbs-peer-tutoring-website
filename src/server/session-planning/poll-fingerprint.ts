import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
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

  const [row] = await db.$queryRaw<FingerprintRow[]>`
    WITH RECURSIVE actor AS MATERIALIZED (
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
    visible_plans(id) AS MATERIALIZED (
      SELECT p.id
      FROM "SessionPlan" p
      LEFT JOIN "SessionPlanExecution" pe ON pe."planId" = p.id
      CROSS JOIN actor a
      WHERE ${isTutorRole} AND COALESCE(pe."tutorId", p."tutorId") = a."tutorId"
      UNION
      SELECT DISTINCT spp."planId" AS id
      FROM "SessionPlanParticipant" spp
      LEFT JOIN "SessionParticipantExecution" spe ON spe."participantId" = spp.id
      WHERE ${!isTutorRole}
        AND COALESCE(spe."tuteeId", spp."tuteeId") IN (SELECT id FROM current_students)
    ),
    timing_cfg AS MATERIALIZED (
      SELECT
        COALESCE((SELECT ps."meetingExcuseCutoffMinutes" FROM "ProgramSettings" ps WHERE ps.id = 'program'), 45) AS "meetingExcuseCutoffMinutes",
        COALESCE((SELECT ps."tuteeSessionExcuseCutoffDays" FROM "ProgramSettings" ps WHERE ps.id = 'program'), 1) AS "tuteeSessionExcuseCutoffDays",
        COALESCE((SELECT ps."tuteeSessionExcuseCutoffTimeEnabled" FROM "ProgramSettings" ps WHERE ps.id = 'program'), true) AS "tuteeSessionExcuseCutoffTimeEnabled",
        COALESCE((SELECT ps."tuteeSessionExcuseCutoffMinutes" FROM "ProgramSettings" ps WHERE ps.id = 'program'), 1320) AS "tuteeSessionExcuseCutoffMinutes"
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
                        AT TIME ZONE sp."timeZone")
              )
              OR (
                tc."tuteeSessionExcuseCutoffDays" > 0
                AND tc."tuteeSessionExcuseCutoffTimeEnabled"
                AND ${now}::timestamptz
                    > (((c.date::date - tc."tuteeSessionExcuseCutoffDays")::timestamp
                        + make_interval(mins => tc."tuteeSessionExcuseCutoffMinutes"))
                       AT TIME ZONE sp."timeZone")
              )
            )
        )::bigint AS "cohortPastTuteeExcuseCutoffCount"
      FROM "SessionPlanCohort" c
      JOIN "SessionPlan" sp ON sp.id = c."planId"
      CROSS JOIN timing_cfg tc
      WHERE c."planId" IN (SELECT id FROM visible_plans)
    ),
    excuse_agg AS (
      SELECT
        COUNT(*)::bigint AS "excuseCount",
        MAX(e."updatedAt") AS "excuseMaxUpdatedAt",
        COALESCE(SUM(e.version), 0)::bigint AS "excuseVersionSum"
      FROM "SessionTuteeExcuse" e
      JOIN "SessionPlanCohort" c ON c.id = e."cohortId"
      WHERE c."planId" IN (SELECT id FROM visible_plans)
    ),
    participant_agg AS (
      SELECT
        COUNT(*)::bigint AS "participantCount",
        MAX(p."updatedAt") AS "participantMaxUpdatedAt",
        COALESCE(SUM(p.version), 0)::bigint AS "participantVersionSum"
      FROM "SessionPlanParticipant" p
      WHERE p."planId" IN (SELECT id FROM visible_plans)
    ),
    session_agg AS (
      SELECT
        COUNT(*)::bigint AS "sessionCount",
        MAX(s."updatedAt") AS "sessionMaxUpdatedAt"
      FROM "Session" s
      JOIN "SessionPlanCohort" c ON c.id = s."planningCohortId"
      WHERE c."planId" IN (SELECT id FROM visible_plans)
    ),
    request_agg AS (
      SELECT
        COUNT(*)::bigint AS "requestCount",
        COUNT(*) FILTER (WHERE r.status IN ('PENDING', 'SPLIT_REQUESTED'))::bigint AS "requestOpenCount",
        MAX(r."updatedAt") AS "requestMaxUpdatedAt",
        COALESCE(SUM(r.version), 0)::bigint AS "requestVersionSum"
      FROM "SessionPlanningRequest" r
      WHERE r."planId" IN (SELECT id FROM visible_plans)
    ),
    response_agg AS (
      SELECT
        COUNT(*)::bigint AS "responseCount",
        COUNT(*) FILTER (WHERE resp.state = 'PENDING')::bigint AS "responsePendingCount",
        MAX(resp."deliveredAt") AS "responseMaxDeliveredAt",
        MAX(resp."respondedAt") AS "responseMaxRespondedAt",
        MAX(resp.deadline) AS "responseMaxDeadline"
      FROM "SessionPlanningResponse" resp
      JOIN "SessionPlanningOffer" o ON o.id = resp."offerId"
      JOIN "SessionPlanningRequest" r ON r.id = o."requestId"
      WHERE r."planId" IN (SELECT id FROM visible_plans)
        AND r.status IN ('PENDING', 'SPLIT_REQUESTED')
    ),
    suggestion_agg AS (
      SELECT
        COUNT(*)::bigint AS "suggestionCount",
        COUNT(*) FILTER (WHERE sg."usedAt" IS NULL)::bigint AS "suggestionUnusedCount",
        MAX(sg."createdAt") AS "suggestionMaxCreatedAt",
        MAX(sg."usedAt") AS "suggestionMaxUsedAt",
        COALESCE(SUM(sg.version), 0)::bigint AS "suggestionVersionSum"
      FROM "SessionPlanningSuggestion" sg
      WHERE sg."planId" IN (SELECT id FROM visible_plans)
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
    exec_agg AS (
      SELECT
        (pe.cnt + spe.cnt + sre.cnt)::bigint AS "executionCount",
        (pe.rev + spe.rev + sre.rev)::bigint AS "executionRevisionSum"
      FROM
        (
          SELECT COUNT(*)::bigint AS cnt, COALESCE(SUM(revision), 0)::bigint AS rev
          FROM "SessionPlanExecution"
          WHERE "planId" IN (SELECT id FROM visible_plans)
        ) pe,
        (
          SELECT COUNT(*)::bigint AS cnt, COALESCE(SUM(e.revision), 0)::bigint AS rev
          FROM "SessionParticipantExecution" e
          JOIN "SessionPlanParticipant" spp ON spp.id = e."participantId"
          WHERE spp."planId" IN (SELECT id FROM visible_plans)
        ) spe,
        (
          SELECT COUNT(*)::bigint AS cnt, COALESCE(SUM(revision), 0)::bigint AS rev
          FROM "SessionResponseExecution"
          WHERE "userId" = ${actor.id}
        ) sre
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
    pairing_agg AS (
      SELECT
        CASE WHEN ${includeRecurring} THEN COUNT(*)::bigint ELSE 0::bigint END AS "pairingCount",
        CASE WHEN ${includeRecurring} THEN COALESCE(SUM(p."roomVersion"), 0)::bigint ELSE 0::bigint END AS "pairingRoomVersionSum",
        CASE WHEN ${includeRecurring} THEN COALESCE(SUM(hashtext(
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
        )::bigint), 0)::bigint ELSE 0::bigint END AS "pairingHashSum"
      FROM "Pairing" p
      JOIN "Term" t ON t.id = p."termId"
      LEFT JOIN "PairingGroup" pg ON pg.id = p."groupId"
      WHERE ${includeRecurring}
        AND p.id IN (
          SELECT spa."pairingId"
          FROM "SessionPlanAssignment" spa
          WHERE spa."planId" IN (SELECT id FROM visible_plans)
          UNION
          SELECT p2.id
          FROM "Pairing" p2
          CROSS JOIN actor a
          WHERE p2."tutorId" = a."tutorId"
        )
    ),
    interview_agg AS (
      SELECT
        COALESCE((SELECT f.enabled FROM "ProgramFeature" f WHERE f.key = 'INTERVIEWS'), true) AS "interviewFeatureEnabled",
        COALESCE((SELECT f.enabled FROM "ProgramFeature" f WHERE f.key = 'SERVICE_HOURS'), true) AS "serviceHoursFeatureEnabled",
        CASE WHEN ${includeInterviews} THEN (
          SELECT COUNT(*)::bigint FROM "InterviewAssignment" ia CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "interviewAssignmentCount",
        CASE WHEN ${includeInterviews} THEN (
          SELECT COUNT(*) FILTER (WHERE ia."isHead")::bigint FROM "InterviewAssignment" ia CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "interviewHeadCount",
        CASE WHEN ${includeInterviews} THEN (
          SELECT MAX(app."updatedAt") FROM "InterviewAssignment" ia
          JOIN "TutorApplication" app ON app.id = ia."applicationId"
          CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE NULL::timestamp END AS "interviewAppMaxUpdatedAt",
        CASE WHEN ${includeInterviews} THEN (
          SELECT MAX(app."interviewCompletedAt") FROM "InterviewAssignment" ia
          JOIN "TutorApplication" app ON app.id = ia."applicationId"
          CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE NULL::timestamp END AS "interviewCompletedMaxAt",
        CASE WHEN ${includeInterviews} THEN (
          SELECT COUNT(*) FILTER (WHERE app."invalidatedAt" IS NULL)::bigint
          FROM "InterviewAssignment" ia
          JOIN "TutorApplication" app ON app.id = ia."applicationId"
          CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "interviewValidCount",
        CASE WHEN ${includeInterviews} THEN (
          SELECT COUNT(*) FILTER (
            WHERE app."invalidatedAt" IS NULL AND app.status IN ('PENDING', 'INTERVIEW') AND app."interviewAt" <= ${now}
          )::bigint
          FROM "InterviewAssignment" ia
          JOIN "TutorApplication" app ON app.id = ia."applicationId"
          CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "interviewPastOpenCount",
        CASE WHEN ${includeInterviews} THEN (
          SELECT COUNT(*) FILTER (
            WHERE app."invalidatedAt" IS NULL AND app.status IN ('PENDING', 'INTERVIEW') AND app."interviewAt" IS NULL
          )::bigint
          FROM "InterviewAssignment" ia
          JOIN "TutorApplication" app ON app.id = ia."applicationId"
          CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "interviewUnscheduledCount",
        CASE WHEN ${includeInterviews} THEN (
          SELECT COUNT(*)::bigint FROM "InterviewVote" iv
          JOIN "InterviewAssignment" ia ON ia."applicationId" = iv."applicationId"
          CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "interviewVoteCount",
        CASE WHEN ${includeInterviews} THEN (
          SELECT COALESCE(SUM(hashtext(iv."applicationId" || ':' || iv."tutorId" || ':' || iv.accept::text || ':' || COALESCE(iv.comment, ''))::bigint), 0)::bigint
          FROM "InterviewVote" iv
          JOIN "InterviewAssignment" ia ON ia."applicationId" = iv."applicationId"
          CROSS JOIN actor a
          WHERE ia."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "interviewVoteHashSum",
        CASE WHEN ${includeInterviews} THEN (
          SELECT COUNT(*)::bigint FROM "ApprovalRequest" ar
          WHERE ar.state = 'PENDING' AND ar.operation IN ('tutor.decideInterview', 'interviewManagement.complete')
        ) ELSE 0::bigint END AS "interviewPendingApprovalCount",
        CASE WHEN ${includeInterviews} THEN (
          SELECT MAX(ar."createdAt") FROM "ApprovalRequest" ar
          WHERE ar.state = 'PENDING' AND ar.operation IN ('tutor.decideInterview', 'interviewManagement.complete')
        ) ELSE NULL::timestamp END AS "interviewPendingApprovalMaxAt"
    ),
    meeting_agg AS (
      SELECT
        COALESCE((SELECT f.enabled FROM "ProgramFeature" f WHERE f.key = 'MEETINGS'), true) AS "meetingsFeatureEnabled",
        CASE WHEN ${includeMeetings} THEN (
          SELECT COUNT(*)::bigint FROM "TutorMeeting" m
        ) ELSE 0::bigint END AS "meetingCount",
        CASE WHEN ${includeMeetings} THEN (
          SELECT MAX(m.date) FROM "TutorMeeting" m
        ) ELSE NULL::timestamp END AS "meetingMaxDate",
        CASE WHEN ${includeMeetings} THEN (
          SELECT COUNT(*) FILTER (WHERE m.date >= ${now})::bigint FROM "TutorMeeting" m
        ) ELSE 0::bigint END AS "meetingUpcomingCount",
        CASE WHEN ${includeMeetings} THEN (
          SELECT COUNT(*) FILTER (
            WHERE m.date >= (${now}::timestamp + make_interval(mins => (SELECT tc."meetingExcuseCutoffMinutes" FROM timing_cfg tc)))
          )::bigint FROM "TutorMeeting" m
        ) ELSE 0::bigint END AS "meetingExcusableCount",
        CASE WHEN ${includeMeetings} THEN (
          SELECT COALESCE(SUM(hashtext(m.id || ':' || m.title)::bigint), 0)::bigint FROM "TutorMeeting" m
        ) ELSE 0::bigint END AS "meetingHashSum",
        CASE WHEN ${includeMeetings} THEN (
          SELECT COUNT(*)::bigint FROM "MeetingAttendance" ma CROSS JOIN actor a
          WHERE ma."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "meetingAttendanceCount",
        CASE WHEN ${includeMeetings} THEN (
          SELECT MAX(ma."excusedAt") FROM "MeetingAttendance" ma CROSS JOIN actor a
          WHERE ma."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE NULL::timestamp END AS "meetingAttendanceMaxExcusedAt",
        CASE WHEN ${includeMeetings} THEN (
          SELECT COALESCE(SUM(hashtext(ma.id || ':' || ma.status::text || ':' || COALESCE(ma.reason, ''))::bigint), 0)::bigint
          FROM "MeetingAttendance" ma CROSS JOIN actor a
          WHERE ma."tutorId" = a."tutorId" AND a."tutorStatus" = 'ACTIVE'
        ) ELSE 0::bigint END AS "meetingAttendanceHashSum"
    )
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
      EXISTS (
        SELECT 1 FROM "PolicyAcceptance" pa
        WHERE pa."userId" IN (SELECT id FROM policy_owners)
          AND pa.slug = 'tutee-policy'
      ) AS "hasTuteePolicy",
      COALESCE((SELECT ps."timeZone" FROM "ProgramSettings" ps WHERE ps.id = 'program'), 'Asia/Shanghai') AS "timeZone",
      tc."meetingExcuseCutoffMinutes",
      tc."tuteeSessionExcuseCutoffDays",
      tc."tuteeSessionExcuseCutoffTimeEnabled",
      tc."tuteeSessionExcuseCutoffMinutes",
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
      na."noticeMaxUpdatedAt",
      ea."executionCount",
      ea."executionRevisionSum",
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
      rma."roomHashSum",
      pra."pairingCount",
      pra."pairingRoomVersionSum",
      pra."pairingHashSum",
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
      ia."interviewPendingApprovalMaxAt",
      ma."meetingsFeatureEnabled",
      ma."meetingCount",
      ma."meetingMaxDate",
      ma."meetingUpcomingCount",
      ma."meetingExcusableCount",
      ma."meetingHashSum",
      ma."meetingAttendanceCount",
      ma."meetingAttendanceMaxExcusedAt",
      ma."meetingAttendanceHashSum"
    FROM (SELECT 1) seed
    LEFT JOIN actor a ON true
    CROSS JOIN timing_cfg tc
    CROSS JOIN cohort_agg ca
    CROSS JOIN excuse_agg exa
    CROSS JOIN participant_agg pa
    CROSS JOIN session_agg sa
    CROSS JOIN request_agg ra
    CROSS JOIN response_agg rpa
    CROSS JOIN suggestion_agg sga
    CROSS JOIN notice_agg na
    CROSS JOIN exec_agg ea
    CROSS JOIN school_cal_agg sca
    CROSS JOIN program_cal_agg pca
    CROSS JOIN refresh_agg rfa
    LEFT JOIN active_term at ON true
    CROSS JOIN room_agg rma
    CROSS JOIN pairing_agg pra
    CROSS JOIN interview_agg ia
    CROSS JOIN meeting_agg ma
  `;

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

-- Add configurable program timing intervals, tutee self-excused absence records,
-- and notification topic/email-context routing for tutee excuse events.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "SessionTuteeExcuseStatus" AS ENUM ('EXCUSED', 'PENDING_TUTOR', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterTable: ProgramSettings configurable operational time intervals
ALTER TABLE "ProgramSettings"
  ADD COLUMN "tuteeSessionExcuseCutoffHours" INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN "meetingExcuseCutoffMinutes" INTEGER NOT NULL DEFAULT 45,
  ADD COLUMN "sessionResponseWindowHours" INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN "cardAppealWindowSchoolDays" INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN "subjectDropCooldownDays" INTEGER NOT NULL DEFAULT 14,
  ADD COLUMN "optOutCooldownDays" INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN "signupVerificationWindowDays" INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN "tuteeConsecutiveExcuseAlertThreshold" INTEGER NOT NULL DEFAULT 4,
  ADD COLUMN "timingIntervalsVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable: SessionTuteeExcuse
CREATE TABLE "SessionTuteeExcuse" (
  "id" TEXT NOT NULL,
  "cohortId" TEXT NOT NULL,
  "tuteeId" TEXT NOT NULL,
  "submittedById" TEXT NOT NULL,
  "status" "SessionTuteeExcuseStatus" NOT NULL,
  "isLate" BOOLEAN NOT NULL DEFAULT false,
  "reason" TEXT NOT NULL,
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3),
  "reviewedById" TEXT,
  "reviewNote" TEXT,
  "cancelledAt" TIMESTAMP(3),
  "adminAlertedAt" TIMESTAMP(3),
  "version" INTEGER NOT NULL DEFAULT 1,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "SessionTuteeExcuse_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SessionTuteeExcuse_cohortId_fkey" FOREIGN KEY ("cohortId") REFERENCES "SessionPlanCohort"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SessionTuteeExcuse_tuteeId_fkey" FOREIGN KEY ("tuteeId") REFERENCES "Tutee"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex (new table)
CREATE UNIQUE INDEX "SessionTuteeExcuse_cohortId_tuteeId_key" ON "SessionTuteeExcuse"("cohortId", "tuteeId");
CREATE INDEX "SessionTuteeExcuse_tuteeId_submittedAt_idx" ON "SessionTuteeExcuse"("tuteeId", "submittedAt");
CREATE INDEX "SessionTuteeExcuse_cohortId_status_idx" ON "SessionTuteeExcuse"("cohortId", "status");

-- Attach causal recovery change-journal trigger to SessionTuteeExcuse.
CREATE TRIGGER recovery_change_journal
  AFTER INSERT OR UPDATE OR DELETE ON "SessionTuteeExcuse"
  FOR EACH ROW EXECUTE FUNCTION recovery_capture_change();

-- Align SQL notification topic routing and email context with tutee self-excuse events.
CREATE OR REPLACE FUNCTION notification_topic(evt TEXT, recipient_role TEXT, target TEXT) RETURNS TEXT LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF notification_review_role(recipient_role, evt) THEN RETURN 'reviews'; END IF;
  IF evt IN ('primary_changed','secondary_added','secondary_removed','security_changed','information_changed',
    'viewer_registered','tutor_setup_needed','account_suspended','account_reinstated','account_appeal_requested','account_appeal_approved','account_appeal_declined') THEN RETURN 'account'; END IF;
  IF evt = 'message_received' THEN RETURN 'messages'; END IF;
  IF evt IN ('tutor_application_pending','qualification_requested','qualification_approved','qualification_rejected',
    'crew_application_pending','interview_panel_assigned','interview_scheduled','interview_votes_ready','interview_approved') THEN RETURN 'applications'; END IF;
  IF evt IN ('interview_upcoming','meeting_upcoming','tutoring_upcoming') THEN RETURN 'reminders'; END IF;
  IF evt IN ('management_review_pending','management_head_review_pending','management_approved','management_rejected','translation_review_pending') THEN RETURN 'management'; END IF;
  IF evt = 'announcement_published' THEN RETURN 'announcements'; END IF;
  IF evt IN ('tutor_optout_requested','tutor_reentry_requested','crew_optout_requested','crew_reentry_requested',
    'membership_optout_approved','membership_reentry_approved','membership_declined','tutor_reactivated','tutor_opted_out','school_departure_updated') THEN RETURN 'membership'; END IF;
  IF evt IN ('tutee_optout_requested','tutee_optout_cancelled','tutee_removed','student_assignment_updated','student_continuation_released','recovery_workflow_draft',
    'student_availability_updated','student_request_recalled','student_signup_rejected','student_request_expired',
    'student_withdrawal_pending','student_withdrawal_approved','student_withdrawal_declined',
    'student_subject_drop_pending','student_subject_drop_approved','student_subject_drop_declined','student_subject_reopened',
    'student_schedule_review_pending','student_schedule_review_approved','student_schedule_review_declined',
    'request_invalidity_appeal_pending','room_assignment_needed') THEN RETURN 'tutoring'; END IF;
  IF evt IN ('attendance_cards_pending','attendance_room_reported','attendance_review_warning','attendance_review_penalty',
    'attendance_review_escalated','attendance_history_updated','record_corrected','tutee_feedback_received','tutee_card_appeal',
    'tutee_appeal_reviewed','meeting_absence_excused',
    'tutee_session_excused','tutee_late_excuse_requested','tutee_excuse_cancelled',
    'tutee_excuse_approved','tutee_excuse_rejected','tutee_consecutive_excused_absences') THEN RETURN 'attendance'; END IF;
  IF evt IS DISTINCT FROM 'program_update' AND target = '/messages' THEN RETURN 'messages'; END IF;
  RETURN 'program';
END $$;

CREATE OR REPLACE FUNCTION notification_email_context(evt TEXT, source_context JSONB) RETURNS JSONB LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE result JSONB := '{}'::jsonb; detail JSONB; allowed TEXT[]; fields JSONB;
BEGIN
  IF evt='message_received' THEN
    IF jsonb_typeof(source_context->'actorName')='string' AND length(source_context->>'actorName') BETWEEN 1 AND 160 AND btrim(source_context->>'actorName')<>'' THEN
      RETURN jsonb_build_object('emailDetail',jsonb_build_object(
        'en',btrim(source_context->>'actorName') || ' sent you a private message. Open your inbox to read it.',
        'zh',btrim(source_context->>'actorName') || ' 向您发送了私信。请打开收件箱阅读。'));
    END IF;
    RETURN NULL;
  END IF;
  IF evt='announcement_published' THEN
    IF jsonb_typeof(source_context->'announcementTitle')='string' AND length(source_context->>'announcementTitle') BETWEEN 1 AND 200
      AND btrim(source_context->>'announcementTitle')<>'' AND source_context->>'announcementAction' IN ('published','updated') THEN
      RETURN jsonb_build_object('emailDetail',jsonb_build_object(
        'en','Announcement “' || btrim(source_context->>'announcementTitle') || '” was ' || (source_context->>'announcementAction') || '. Open it to read the announcement.',
        'zh','公告《' || btrim(source_context->>'announcementTitle') || '》' || CASE WHEN source_context->>'announcementAction'='updated' THEN '已更新' ELSE '已发布' END || '。请打开查看。'));
    END IF;
    RETURN NULL;
  END IF;
  IF evt IN ('security_changed','information_changed') THEN
    allowed := CASE WHEN evt='security_changed' THEN ARRAY['password','twoFactorEnabled','twoFactorDisabled']
      ELSE ARRAY['name','firstName','lastName','preferredName','username','alternativeNames','role','suspended','reinstated','tutorAccessRevoked','tutorAccessRestored',
        'tuteeAdded','tuteeRemoved','translationEnabled','translationDisabled','crewStatus'] END;
    IF jsonb_typeof(source_context->'changedFields')='array' THEN
      SELECT jsonb_agg(field) INTO fields FROM (
        SELECT DISTINCT value #>> '{}' AS field FROM jsonb_array_elements(source_context->'changedFields')
        WHERE jsonb_typeof(value)='string' AND value #>> '{}' = ANY(allowed)
      ) selected;
      IF fields IS NOT NULL THEN result := jsonb_build_object('changedFields',fields); END IF;
    END IF;
    RETURN NULLIF(result,'{}'::jsonb);
  END IF;
  -- Calendar notices keep only structured schedule facts, never staff notes.
  IF evt IN ('school_calendar_changed','school_calendar_reset','school_calendar_upcoming') THEN
    RETURN jsonb_build_object('schoolDate',source_context->'schoolDate',
      'isSchoolDay',source_context->'isSchoolDay','timetableWeekday',source_context->'timetableWeekday',
      'calendarRevision',source_context->'calendarRevision','timeZone',source_context->'timeZone');
  END IF;
  IF evt IN ('attendance_cards_pending','attendance_history_updated') THEN
    result := jsonb_build_object('count',source_context->'count');
  ELSIF evt IN ('interview_scheduled','interview_upcoming','meeting_upcoming','tutoring_upcoming') THEN
    result := jsonb_build_object('startsAt',source_context->'startsAt','timeZone',source_context->'timeZone');
  END IF;
  IF notification_review_event(evt) OR evt IN (
    'account_suspended','account_reinstated','account_appeal_approved','account_appeal_declined',
    'qualification_approved','qualification_rejected','viewer_registered','tutor_setup_needed',
    'interview_panel_assigned','interview_scheduled','interview_votes_ready','interview_approved',
    'management_approved','management_rejected','membership_optout_approved','membership_reentry_approved',
    'membership_declined','tutee_optout_cancelled','tutee_removed','attendance_room_reported',
    'attendance_review_warning','attendance_review_penalty','attendance_review_escalated','attendance_history_updated',
    'record_corrected','tutee_feedback_received','tutee_appeal_reviewed','student_assignment_updated',
    'student_availability_updated','student_request_recalled','student_signup_rejected','student_request_expired',
    'student_withdrawal_approved','student_withdrawal_declined',
    'student_subject_drop_approved','student_subject_drop_declined','student_subject_reopened',
    'student_schedule_review_approved','student_schedule_review_declined','tutor_reactivated','tutor_opted_out',
    'meeting_absence_excused','school_departure_updated','meeting_upcoming','interview_upcoming','tutoring_upcoming',
    'tutee_session_excused','tutee_late_excuse_requested','tutee_excuse_cancelled',
    'tutee_excuse_approved','tutee_excuse_rejected','tutee_consecutive_excused_absences'
  ) THEN
    detail := COALESCE(source_context->'emailDetail',source_context->'inAppDetail');
    IF jsonb_typeof(detail)='object' AND jsonb_typeof(detail->'en')='string' AND jsonb_typeof(detail->'zh')='string'
      AND length(detail->>'en') BETWEEN 1 AND 1000 AND length(detail->>'zh') BETWEEN 1 AND 1000
      AND btrim(detail->>'en')<>'' AND btrim(detail->>'zh')<>'' THEN
      result := result || jsonb_build_object('emailDetail',jsonb_build_object('en',btrim(detail->>'en'),'zh',btrim(detail->>'zh')));
    END IF;
  END IF;
  RETURN NULLIF(result,'{}'::jsonb);
END $$;

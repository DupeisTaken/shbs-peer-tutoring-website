-- Add auto red-card threshold per excused absences, link auto-issued excuse
-- disciplinary cards back to SessionTuteeExcuse, and update SQL notification routing.
SET lock_timeout = '5s';

-- AlterTable: ProgramSettings configurable excused-absence red-card threshold (0 disables)
ALTER TABLE "ProgramSettings"
  ADD COLUMN "tuteeExcusedAbsencesPerRedCard" INTEGER NOT NULL DEFAULT 3;

-- AlterTable: DisciplinaryCard optional link to the triggering SessionTuteeExcuse
ALTER TABLE "DisciplinaryCard"
  ADD COLUMN "excuseId" TEXT;

ALTER TABLE "DisciplinaryCard"
  ADD CONSTRAINT "DisciplinaryCard_excuseId_fkey"
  FOREIGN KEY ("excuseId") REFERENCES "SessionTuteeExcuse"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "DisciplinaryCard_excuseId_idx" ON "DisciplinaryCard"("excuseId");

-- Align SQL notification topic routing and email context: replace admin consecutive-excuse
-- warning with the tutee auto red-card notice.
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
    'tutee_excuse_approved','tutee_excuse_rejected','tutee_excuse_red_card') THEN RETURN 'attendance'; END IF;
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
    'tutee_excuse_approved','tutee_excuse_rejected','tutee_excuse_red_card'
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

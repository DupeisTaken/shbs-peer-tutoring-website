-- Add scheduleEffectiveFrom (program-timezone YYYY-MM-DD Monday) on Pairing so
-- recurring slot edits respect the end-of-week cutoff while keeping current-week
-- sessions intact. Update pairing_group_owner and recovery_safe_row accordingly.
BEGIN;

ALTER TABLE "Pairing" ADD COLUMN "scheduleEffectiveFrom" TEXT;

ALTER TABLE "Pairing"
  ADD CONSTRAINT pairing_schedule_effective_from_format
  CHECK ("scheduleEffectiveFrom" IS NULL OR "scheduleEffectiveFrom" ~ '^\d{4}-\d{2}-\d{2}$');

-- Keep group siblings synchronized on scheduleEffectiveFrom; independent single-row
-- edits detach just like other schedule/room fields.
CREATE OR REPLACE FUNCTION enforce_pairing_group_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW."tutorId" <> OLD."tutorId" OR NEW."termId" <> OLD."termId") THEN
    NEW."groupId" := NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."groupId" IS NOT NULL AND NEW."groupId" = OLD."groupId"
    AND (NEW."roomId" IS DISTINCT FROM OLD."roomId" OR NEW."scheduleConfirmed" <> OLD."scheduleConfirmed"
      OR NEW."scheduleEffectiveFrom" IS DISTINCT FROM OLD."scheduleEffectiveFrom"
      OR NEW."dayOfWeek" <> OLD."dayOfWeek" OR NEW."startMin" <> OLD."startMin" OR NEW."endMin" <> OLD."endMin"
      OR (NEW."timeSlotId" IS NOT NULL AND NEW."timeSlotId" IS DISTINCT FROM OLD."timeSlotId"))
    AND NOT (NEW."roomId" IS NOT DISTINCT FROM OLD."roomId" AND NEW."scheduleConfirmed" AND NEW."timeSlotId" IS NOT NULL
      AND NEW."scheduleEffectiveFrom" IS NOT DISTINCT FROM OLD."scheduleEffectiveFrom"
      AND NEW."timeSlotId" = OLD."timeSlotId" AND EXISTS (SELECT 1 FROM "TimeSlot" s WHERE s.id=NEW."timeSlotId"
      AND s."dayOfWeek"=NEW."dayOfWeek" AND s."startMin"=NEW."startMin" AND s."endMin"=NEW."endMin")) THEN
    NEW."groupId" := NULL;
  END IF;
  IF NEW."groupId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "PairingGroup" g WHERE g.id = NEW."groupId" AND g."tutorId" = NEW."tutorId" AND g."termId" = NEW."termId"
  ) THEN RAISE EXCEPTION 'Pairing group ownership mismatch' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END; $$;

DROP TRIGGER pairing_group_owner ON "Pairing";
CREATE TRIGGER pairing_group_owner
  BEFORE INSERT OR UPDATE OF "groupId", "tutorId", "termId", "roomId", "timeSlotId", "scheduleConfirmed", "scheduleEffectiveFrom", "dayOfWeek", "startMin", "endMin"
  ON "Pairing" FOR EACH ROW EXECUTE FUNCTION enforce_pairing_group_owner();

-- Retain scheduleEffectiveFrom in safe scalar recovery evidence.
CREATE OR REPLACE FUNCTION public.recovery_safe_row(row_data JSONB) RETURNS JSONB LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
 SELECT COALESCE(jsonb_object_agg(key,value),'{}'::jsonb) || CASE WHEN row_data->'source'->>'type'='staff' THEN jsonb_build_object('registrationCodeId',row_data->'source'->>'id') ELSE '{}'::jsonb END FROM jsonb_each(row_data)
 WHERE key = 'id' OR key LIKE '%Id' OR key IN ('status','state','role','tutorAccessRevoked','tuteeMember','crewStatus','canTranslate','sessionVersion','profileVersion','historyIdentityRevision','updatedAt','usedAt','expiresAt','firstAssignedAt','verificationDueAt','confirmedAt','publicSignupEmailConfirmedAt','recoveryVoidedAt','preferredAssignedBlocks','workloadPreferenceVersion','roomVersion','roomShortageKey','roomMode','roomNeedsAssignment','scheduleConfirmed','scheduleEffectiveFrom','dayOfWeek','startMin','endMin','subject','signupOpeningStateSince','signupFirstOpenedAt','continuationQuarterTransition','schedulingEffect');
$$;

COMMIT;

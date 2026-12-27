-- Optimize recovery trigger and scheduling trigger-verification functions without
-- changing trigger attachments, exemption lists, or verified invariants:
--   1. public.recovery_planning_references: add ROWS 10 planner hint and split
--      User OR join into indexable UNION branches (User_tutorId_key / User_studentId_key).
--   2. public.recovery_capture_change: compute changed_columns lazily only when a
--      tracked root actually records a RecoveryChange, split ProgramFeature vs
--      general RecoveryTrackedEntity lookup to use index scans instead of Seq Scans,
--      and invoke recovery_planning_references() only on the 12 planning tables and
--      at most once per row write.
--   3. public.scheduling_verify_maintenance_triggers: replace 74 correlated
--      pg_trigger subqueries with one set-based pg_class/pg_trigger aggregation
--      verifying the exact same 37 tables, trigger definitions, session_replication_role,
--      and tutoring_policy_history_integrity().
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog, public;

CREATE OR REPLACE FUNCTION public.recovery_planning_references(table_name text, row_data jsonb)
 RETURNS TABLE(entity text, record_id text)
 LANGUAGE plpgsql
 STABLE
 ROWS 10
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
 IF table_name IS NULL OR table_name NOT IN ('SessionPlan','SessionPlanAssignment','SessionPlanCohort','SessionPlanParticipant','SessionTuteeExcuse','SessionPlanningSuggestion','SessionPlanningRequest','SessionPlanningOffer','SessionPlanningResponse','SessionPlanningReceipt','SessionNotice','SessionCalendarToken') THEN
   RETURN;
 END IF;
 RETURN QUERY
 WITH parent AS (
   SELECT COALESCE(CASE WHEN table_name='SessionPlan' THEN row_data->>'id' END,
     row_data->>'planId',
     (SELECT c."planId" FROM "SessionPlanCohort" c WHERE c.id=row_data->>'cohortId'),
     (SELECT q."planId" FROM "SessionPlanningRequest" q WHERE q.id=COALESCE(row_data->>'requestId',
       (SELECT o."requestId" FROM "SessionPlanningOffer" o WHERE o.id=COALESCE(row_data->>'offerId',
         (SELECT r."offerId" FROM "SessionPlanningResponse" r WHERE r.id=row_data->>'responseId')))))) AS id
 ), direct AS (
   SELECT 'SessionPlan'::text AS entity,p.id AS record_id FROM parent p
   UNION SELECT 'Tutor',p."tutorId" FROM "SessionPlan" p JOIN parent x ON x.id=p.id
   UNION SELECT 'Tutee',row_data->>'tuteeId' FROM parent
   UNION SELECT 'Tutee',p."tuteeId" FROM "SessionPlanParticipant" p JOIN parent x ON x.id=p."planId"
   UNION SELECT 'Tutee',value FROM parent,jsonb_array_elements_text(CASE WHEN jsonb_typeof(row_data->'tuteeIds')='array' THEN row_data->'tuteeIds' ELSE '[]'::jsonb END)
   UNION SELECT 'User',row_data->>key FROM parent,unnest(ARRAY['actorId','actorUserId','recipientUserId','userId','submittedById','reviewedById']) key
 ), owned AS (
   SELECT 'User'::text AS entity,u.id AS record_id FROM "User" u JOIN direct d
     ON d.entity='Tutor' AND d.record_id=u."tutorId"
   UNION SELECT 'User'::text AS entity,u.id AS record_id FROM "User" u JOIN direct d
     ON d.entity='Tutee' AND d.record_id=u."studentId"
   UNION SELECT 'User',o."userId" FROM "StudentProfileOwnership" o JOIN direct d ON d.entity='Tutee' AND d.record_id=o."tuteeId"
   UNION SELECT 'User',o."userId" FROM "TutorProfileOwnership" o JOIN direct d ON d.entity='Tutor' AND d.record_id=o."tutorId"
 )
 SELECT DISTINCT refs.entity, refs.record_id
 FROM (SELECT * FROM direct UNION ALL SELECT * FROM owned) refs
 WHERE refs.record_id IS NOT NULL;
END
$function$;

CREATE OR REPLACE FUNCTION public.recovery_capture_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
 is_planning_table BOOLEAN := TG_TABLE_NAME IN (
   'SessionPlan','SessionPlanAssignment','SessionPlanCohort','SessionPlanParticipant',
   'SessionTuteeExcuse','SessionPlanningSuggestion','SessionPlanningRequest',
   'SessionPlanningOffer','SessionPlanningResponse','SessionPlanningReceipt',
   'SessionNotice','SessionCalendarToken'
 );
 new_json JSONB := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
 old_json JSONB := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
 b JSONB := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE CASE
   WHEN TG_TABLE_NAME IN ('ProgramCalendarDay','ProgramCalendarPolicyRevision') THEN public.recovery_calendar_policy_safe_row(old_json)
   WHEN TG_TABLE_NAME='ProgramFeature' THEN jsonb_build_object('id',old_json->'key','key',old_json->'key','enabled',old_json->'enabled','pendingEnabled',old_json->'pendingEnabled','revision',old_json->'revision','updatedAt',old_json->'updatedAt')
   WHEN TG_TABLE_NAME='DisciplinaryCard' THEN public.recovery_safe_row(old_json) || jsonb_build_object('source',old_json->'source','color',old_json->'color','reviewStatus',old_json->'reviewStatus')
   WHEN is_planning_table THEN public.recovery_planning_safe_row(old_json)
   ELSE public.recovery_safe_row(old_json)
 END END;
 a JSONB := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE CASE
   WHEN TG_TABLE_NAME IN ('ProgramCalendarDay','ProgramCalendarPolicyRevision') THEN public.recovery_calendar_policy_safe_row(new_json)
   WHEN TG_TABLE_NAME='ProgramFeature' THEN jsonb_build_object('id',new_json->'key','key',new_json->'key','enabled',new_json->'enabled','pendingEnabled',new_json->'pendingEnabled','revision',new_json->'revision','updatedAt',new_json->'updatedAt')
   WHEN TG_TABLE_NAME='DisciplinaryCard' THEN public.recovery_safe_row(new_json) || jsonb_build_object('source',new_json->'source','color',new_json->'color','reviewStatus',new_json->'reviewStatus')
   WHEN is_planning_table THEN public.recovery_planning_safe_row(new_json)
   ELSE public.recovery_safe_row(new_json)
 END END;
 r JSONB := COALESCE(a,b);
 root_id TEXT;
 event_id TEXT;
 active_root TEXT := NULLIF(current_setting('shbs.recovery_action',true),'');
 event_kind TEXT := NULLIF(current_setting('shbs.recovery_kind',true),'');
 record_id TEXT;
 compensating_root TEXT := NULLIF(current_setting('shbs.recovery_compensating',true),'');
 changed_columns JSONB := NULL;
 changed_columns_computed BOOLEAN := FALSE;
 ref_ids TEXT[];
 planning_entities TEXT[] := ARRAY[]::TEXT[];
 planning_record_ids TEXT[] := ARRAY[]::TEXT[];
 planning_session_plan_ids TEXT[] := ARRAY[]::TEXT[];
 root_ids TEXT[];
BEGIN
 -- Boolean suppression is no longer a valid protocol: mixed-version callers fail
 -- atomically instead of hiding changes from every overlapping recovery root.
 IF compensating_root='1' THEN
   RAISE EXCEPTION 'Recovery compensation must identify one action' USING ERRCODE='23514';
 END IF;
 -- Mailbox challenges and guess counters are preparation, not a committed
 -- membership event. Consumption/expiry/generation changes remain visible.
 IF TG_TABLE_NAME IN ('RegistrationCode','AccountInvitation') AND TG_OP='UPDATE' AND a=b THEN RETURN NEW; END IF;

 IF is_planning_table THEN
   SELECT
     COALESCE(array_agg(refs.entity), ARRAY[]::TEXT[]),
     COALESCE(array_agg(refs.record_id), ARRAY[]::TEXT[]),
     COALESCE(array_agg(refs.record_id) FILTER (WHERE refs.entity = 'SessionPlan'), ARRAY[]::TEXT[])
   INTO planning_entities, planning_record_ids, planning_session_plan_ids
   FROM public.recovery_planning_references(TG_TABLE_NAME, COALESCE(new_json, old_json)) refs;
 END IF;

 IF TG_TABLE_NAME = 'ProgramFeature' THEN
   SELECT ARRAY(
     SELECT DISTINCT x.aid FROM (
       SELECT t."actionId" AS aid
       FROM "RecoveryTrackedEntity" t
       WHERE t.entity = 'ProgramFeature' AND t."recordId" = r->>'key'
       UNION
       SELECT active_root WHERE active_root IS NOT NULL
     ) x
     ORDER BY 1
   ) INTO root_ids;
 ELSE
   SELECT ARRAY(
     SELECT DISTINCT value #>> '{}'
     FROM (
       SELECT value FROM jsonb_each(COALESCE(a,'{}'))
       UNION ALL
       SELECT value FROM jsonb_each(COALESCE(b,'{}'))
     ) refs
     WHERE jsonb_typeof(value) = 'string'
   ) INTO ref_ids;

   SELECT ARRAY(
     SELECT DISTINCT x.aid FROM (
       SELECT t."actionId" AS aid
       FROM "RecoveryTrackedEntity" t
       WHERE t.entity <> 'ProgramFeature'
         AND cardinality(ref_ids) > 0
         AND t."recordId" = ANY(ref_ids)
       UNION
       SELECT t."actionId" AS aid
       FROM unnest(planning_entities, planning_record_ids) AS refs(entity, record_id)
       JOIN "RecoveryTrackedEntity" t
         ON t.entity = refs.entity AND t."recordId" = refs.record_id
       WHERE is_planning_table AND cardinality(planning_entities) > 0
       UNION
       SELECT active_root WHERE active_root IS NOT NULL
     ) x
     ORDER BY 1
   ) INTO root_ids;
 END IF;

 FOREACH root_id IN ARRAY root_ids
 LOOP
   -- A compensation suppresses its own evidence only; every other root must
   -- see this transaction, including roots reached through planning references.
   IF root_id=compensating_root THEN CONTINUE; END IF;
   -- Serialize every descendant with apply. Serializable apply also retries or
   -- rejects a stale snapshot after a waiting writer commits.
   PERFORM pg_advisory_xact_lock(hashtextextended('recovery:' || root_id,0));
   IF EXISTS(SELECT 1 FROM "RecoveryReceipt" WHERE "actionId"=root_id) THEN
     -- A completed void cannot acquire new descendants through a stale writer.
     IF TG_OP <> 'DELETE' AND
       ((TG_TABLE_NAME IN ('Pairing','Session','QualificationGrant','SessionPlan') AND r->>'tutorId' = (SELECT "after"->'tutor'->>'id' FROM "RecoveryAction" WHERE id=root_id))
         OR (TG_TABLE_NAME='PairingTutee' AND EXISTS(SELECT 1 FROM "Pairing" p JOIN "RecoveryAction" ra ON ra.id=root_id WHERE p.id=r->>'pairingId' AND p."tutorId"=ra."after"->'tutor'->>'id')))
       AND NOT EXISTS(SELECT 1 FROM "TutorApplication" admitted JOIN "RecoveryAction" ra ON ra.id=root_id
         WHERE admitted.type='INITIAL' AND admitted.status='ACCEPTED' AND admitted."promotedTutorId"=ra."after"->'tutor'->>'id'
           AND (admitted.id<>ra."applicationId" OR EXISTS(SELECT 1 FROM "RecoveryAction" fresh
             WHERE fresh.id<>root_id AND fresh."applicationId"=admitted.id AND fresh."after"->'tutor'->>'id'=admitted."promotedTutorId"
               AND NOT EXISTS(SELECT 1 FROM "RecoveryReceipt" voided WHERE voided."actionId"=fresh.id))))
       AND (SELECT "before"->'tutor'->>'status' IS DISTINCT FROM 'ACTIVE' FROM "RecoveryAction" WHERE id=root_id) THEN
       RAISE EXCEPTION 'Admission was voided; reload assignment state' USING ERRCODE='40001';
     END IF;
     CONTINUE;
   END IF;
   IF NOT changed_columns_computed THEN
     changed_columns := CASE
       WHEN TG_OP='UPDATE' THEN
         (SELECT COALESCE(jsonb_agg(key ORDER BY key),'[]'::jsonb) FROM jsonb_each(new_json)
          WHERE value IS DISTINCT FROM old_json->key)
       WHEN TG_TABLE_NAME='NotificationPreference' THEN
         (SELECT jsonb_agg(key ORDER BY key) FROM jsonb_each(COALESCE(new_json, old_json)))
       ELSE NULL
     END;
     changed_columns_computed := TRUE;
   END IF;
   INSERT INTO "RecoveryFence"("actionId","revision") VALUES(root_id,1)
     ON CONFLICT ("actionId") DO UPDATE SET revision="RecoveryFence".revision+1;
   event_id := md5(root_id || ':' || txid_current()::text);
   INSERT INTO "RecoveryEvent"("id","actionId","transactionId","kind") VALUES
    (event_id,root_id,txid_current()::text,COALESCE(CASE WHEN compensating_root IS NOT NULL THEN 'RECOVERY_COMPENSATION' END,CASE WHEN root_id=active_root THEN event_kind END,CASE WHEN TG_TABLE_NAME IN ('Pairing','PairingTutee') AND TG_OP='INSERT' THEN 'ASSIGNMENT' WHEN TG_TABLE_NAME='AccountInvitation' THEN 'INVITATION' ELSE 'UNSUPPORTED' END))
    ON CONFLICT ("actionId","transactionId") DO NOTHING;
   INSERT INTO "RecoveryChange"("actionId","eventId","entity","operation","recordKey","before","after","changedFields")
    VALUES(root_id,event_id,TG_TABLE_NAME,TG_OP,
      CASE WHEN TG_TABLE_NAME='ProgramCalendarDay' THEN jsonb_build_object('date',r->'date') WHEN TG_TABLE_NAME='ProgramFeature' THEN jsonb_build_object('key',r->'key') WHEN TG_TABLE_NAME='NotificationPreference' THEN
        jsonb_build_object('userId',r->'userId','category',CASE WHEN TG_OP='DELETE' THEN old_json->'category' ELSE new_json->'category' END)
      ELSE COALESCE((SELECT jsonb_object_agg(key,value) FROM jsonb_each(r) WHERE key='id' OR key LIKE '%Id' OR (TG_TABLE_NAME='SessionPlanningReceipt' AND key='clientKey')),'{}') END,b,a,changed_columns);
   record_id := CASE WHEN TG_TABLE_NAME='ProgramCalendarDay' THEN r->>'date' ELSE r->>'id' END;
   IF record_id IS NOT NULL THEN
     INSERT INTO "RecoveryTrackedEntity" VALUES(root_id,TG_TABLE_NAME,record_id) ON CONFLICT DO NOTHING;
   END IF;
   -- A participant/account alias can introduce a root after its plan was created.
   -- Retain the parent identity so subsequent cohort/offer changes remain causal.
   IF is_planning_table AND cardinality(planning_session_plan_ids) > 0 THEN
     INSERT INTO "RecoveryTrackedEntity"("actionId",entity,"recordId")
       SELECT root_id,'SessionPlan',plan_id FROM unnest(planning_session_plan_ids) AS plan_id
       ON CONFLICT DO NOTHING;
   END IF;
   -- Pairing membership propagates scope to its student, but never to unrelated
   -- foreign keys such as the administrator, programme term or shared subject.
   IF TG_TABLE_NAME='PairingTutee' THEN
     INSERT INTO "RecoveryTrackedEntity" VALUES(root_id,'Tutee',r->>'tuteeId') ON CONFLICT DO NOTHING;
   END IF;
 END LOOP;
 RETURN COALESCE(NEW,OLD);
END $function$;

CREATE OR REPLACE FUNCTION public.scheduling_verify_maintenance_triggers()
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
 ok BOOLEAN;
BEGIN
 IF current_setting('session_replication_role') <> 'origin' THEN
   RETURN FALSE;
 END IF;
 WITH required_tables(name) AS (
   SELECT unnest(ARRAY[
     'Pairing','PairingGroup','PairingTutee','Tutor','Tutee','User',
     'TutorProfileOwnership','StudentProfileOwnership','Term','ProgramSettings','ScheduledProgramRefresh',
     'ProgramCalendarDay','SchoolCalendarDay','SchoolDeparture','PolicyAcceptance','StudentContinuationPairing',
     'StudentContinuationAssignment','SessionPlanContinuationMember',
     'SessionPlan','SessionPlanAssignment','SessionPlanCohort',
     'SessionPlanParticipant','SessionPlanningRequest','SessionPlanningOffer',
     'SessionPlanningResponse','Room','RoomUnavailability',
     'HistoryRowOwnership','PairingExecutionSuccessor','ParticipantConsolidation',
     'PersonCombineReceipt','RetiredHistoryOwnership','SessionParticipantExecution',
     'SessionPlanExecution','SessionResponseExecution',
     'StudentRequestExecutionAssignment','StudentSurvey'
   ])
 ),
 source_oids AS (
   SELECT rt.name, c.oid AS relid
   FROM required_tables rt
   LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = 'public'
   LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = rt.name AND c.relkind IN ('r','p')
 ),
 source_trigger_counts AS (
   SELECT
     t.tgrelid,
     bool_or(t.tgname = 'scheduling_source_dirty' AND t.tgtype = 29) AS has_dirty,
     bool_or(t.tgname = 'scheduling_source_truncated' AND t.tgtype = 32) AS has_truncated
   FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid IN (SELECT relid FROM source_oids WHERE relid IS NOT NULL)
     AND t.tgname IN ('scheduling_source_dirty', 'scheduling_source_truncated')
     AND NOT t.tgisinternal
     AND t.tgenabled IN ('O','A')
     AND t.tgqual IS NULL
     AND t.tgattr = ''::int2vector
     AND t.tgconstraint = 0
     AND NOT t.tgdeferrable
     AND NOT t.tginitdeferred
     AND t.tgnargs = 0
     AND t.tgfoid = 'public.scheduling_mark_dirty()'::regprocedure
   GROUP BY t.tgrelid
 ),
 meta_trigger_ok AS (
   SELECT
     bool_or(t.tgname = 'scheduling_metadata_deleted' AND t.tgtype = 8 AND t.tgoldtable::text IS NOT DISTINCT FROM 'deleted_events') AS has_deleted,
     bool_or(t.tgname = 'scheduling_metadata_truncated' AND t.tgtype = 32 AND t.tgoldtable::text IS NULL) AS has_truncated
   FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'public."SchedulingDirtyEvent"'::regclass
     AND t.tgname IN ('scheduling_metadata_deleted', 'scheduling_metadata_truncated')
     AND t.tgenabled IN ('O','A')
     AND NOT t.tgisinternal
     AND t.tgqual IS NULL
     AND t.tgattr = ''::int2vector
     AND t.tgnargs = 0
     AND t.tgconstraint = 0
     AND NOT t.tgdeferrable
     AND NOT t.tginitdeferred
     AND t.tgfoid = 'public.scheduling_invalidate_deleted_metadata()'::regprocedure
 )
 SELECT
   NOT EXISTS (
     SELECT 1
     FROM source_oids s
     LEFT JOIN source_trigger_counts tc ON tc.tgrelid = s.relid
     WHERE s.relid IS NULL
       OR NOT COALESCE(tc.has_dirty, false)
       OR NOT COALESCE(tc.has_truncated, false)
   )
   AND EXISTS (
     SELECT 1 FROM meta_trigger_ok m
     WHERE COALESCE(m.has_deleted, false) AND COALESCE(m.has_truncated, false)
   )
   AND public.tutoring_policy_history_integrity()
 INTO ok;
 RETURN COALESCE(ok, FALSE);
END
$function$;

COMMIT;

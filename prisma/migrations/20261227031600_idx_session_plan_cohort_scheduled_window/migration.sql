CREATE INDEX CONCURRENTLY "SessionPlanCohort_scheduled_active_endsAt_startsAt_idx" ON "SessionPlanCohort"("endsAt", "startsAt") WHERE "status" = 'SCHEDULED' AND NOT "refreshSuppressed";

CREATE INDEX CONCURRENTLY "SessionPlanningRequest_open_updatedAt_id_idx" ON "SessionPlanningRequest"("status", "updatedAt", "id") WHERE "status" IN ('PENDING', 'SPLIT_REQUESTED');

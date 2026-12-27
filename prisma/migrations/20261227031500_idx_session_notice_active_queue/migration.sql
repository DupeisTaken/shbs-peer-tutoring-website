CREATE INDEX CONCURRENTLY "SessionNotice_active_availableAt_idx" ON "SessionNotice"("status", "availableAt", "priority") WHERE "status" IN ('PENDING', 'SENDING');

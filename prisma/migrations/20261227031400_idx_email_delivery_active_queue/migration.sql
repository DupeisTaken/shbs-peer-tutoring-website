CREATE INDEX CONCURRENTLY "EmailDelivery_active_availableAt_idx" ON "EmailDelivery"("status", "availableAt") WHERE "status" IN ('PENDING', 'SENDING');

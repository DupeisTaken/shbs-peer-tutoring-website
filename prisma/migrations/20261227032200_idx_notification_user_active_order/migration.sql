CREATE INDEX CONCURRENTLY "Notification_userId_createdAt_id_active_idx" ON "Notification"("userId", "createdAt" DESC, "id" DESC) WHERE "recoveryWithdrawnAt" IS NULL;

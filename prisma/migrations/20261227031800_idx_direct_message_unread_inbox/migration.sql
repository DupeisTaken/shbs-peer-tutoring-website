CREATE INDEX CONCURRENTLY "DirectMessage_recipientId_unread_createdAt_id_idx" ON "DirectMessage"("recipientId", "createdAt" DESC, "id" DESC) WHERE "readAt" IS NULL;

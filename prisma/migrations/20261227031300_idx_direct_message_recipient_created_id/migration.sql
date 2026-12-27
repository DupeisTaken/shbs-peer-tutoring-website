CREATE INDEX CONCURRENTLY "DirectMessage_recipientId_createdAt_id_idx" ON "DirectMessage"("recipientId", "createdAt" DESC, "id" DESC);

CREATE INDEX CONCURRENTLY "DirectMessage_senderId_createdAt_id_idx" ON "DirectMessage"("senderId", "createdAt" DESC, "id" DESC);

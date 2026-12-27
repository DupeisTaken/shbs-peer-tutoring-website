CREATE INDEX CONCURRENTLY "SessionNotice_recipientUserId_createdAt_idx" ON "SessionNotice"("recipientUserId", "createdAt" DESC);

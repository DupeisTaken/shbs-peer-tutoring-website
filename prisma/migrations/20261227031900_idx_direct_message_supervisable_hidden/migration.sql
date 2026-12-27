CREATE INDEX CONCURRENTLY "DirectMessage_supervisable_hidden_createdAt_id_idx" ON "DirectMessage"("createdAt" DESC, "id" DESC) WHERE "supervisable" = true AND "hiddenAt" IS NOT NULL;

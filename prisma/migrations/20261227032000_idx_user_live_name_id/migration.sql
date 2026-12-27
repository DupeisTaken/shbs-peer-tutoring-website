CREATE INDEX CONCURRENTLY "User_live_name_id_idx" ON "User"("name" ASC, "id" ASC) WHERE "mergedIntoId" IS NULL AND "recoveryVoidedAt" IS NULL;

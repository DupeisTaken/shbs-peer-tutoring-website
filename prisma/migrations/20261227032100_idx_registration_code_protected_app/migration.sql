CREATE INDEX CONCURRENTLY "RegistrationCode_protected_applicationId_idx" ON "RegistrationCode"("applicationId") WHERE "applicationId" IS NOT NULL AND ("tutorId" IS NOT NULL OR "usedAt" IS NOT NULL);

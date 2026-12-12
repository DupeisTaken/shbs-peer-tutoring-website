CREATE INDEX CONCURRENTLY "EmailVerificationCode_userId_purpose_consumedAt_idx" ON "EmailVerificationCode"("userId", "purpose", "consumedAt");

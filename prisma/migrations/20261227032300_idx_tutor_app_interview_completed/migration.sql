CREATE INDEX CONCURRENTLY "TutorApplication_interviewCompletedAt_idx" ON "TutorApplication"("id") WHERE "interviewCompletedAt" IS NOT NULL;

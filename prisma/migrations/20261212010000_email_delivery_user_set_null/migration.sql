BEGIN;
SET LOCAL lock_timeout = '5s';

-- Allow retained EmailDelivery receipts to detach (userId = NULL) when a User is deleted,
-- while preserving strict source/column exclusivity for request_service and school_hours rows.
-- Validation runs in the follow-up migration under SHARE UPDATE EXCLUSIVE so this DDL holds
-- ACCESS EXCLUSIVE only for metadata updates.
ALTER TABLE "EmailDelivery" DROP CONSTRAINT "EmailDelivery_request_source_check";
ALTER TABLE "EmailDelivery" ADD CONSTRAINT "EmailDelivery_request_source_check" CHECK (
  (category NOT IN ('request_service', 'school_hours') AND
   "schoolHoursReportId" IS NULL AND
   "requestKind" IS NULL AND "requestId" IS NULL AND
   "requestVersion" IS NULL AND "requestInvalid" IS NULL AND "requestReason" IS NULL AND
   "requestSubmittedAt" IS NULL AND "requestTimeZone" IS NULL) OR
  (category = 'request_service' AND "userId" IS NULL AND
   "requestKind" IS NOT NULL AND "requestKind" IN ('application', 'survey', 'signup') AND "requestId" IS NOT NULL AND
   "requestVersion" IS NOT NULL AND "requestVersion" > 0 AND "requestInvalid" IS NOT NULL AND
   "requestReason" IS NOT NULL AND "requestTimeZone" IS NOT NULL) OR
  (category = 'school_hours' AND "userId" IS NULL AND "schoolHoursReportId" IS NOT NULL AND
   "monthlyHoursReportId" IS NULL AND "requestKind" IS NULL AND "requestId" IS NULL AND
   "requestVersion" IS NULL AND "requestInvalid" IS NULL AND "requestReason" IS NULL AND
   "requestSubmittedAt" IS NULL AND "requestTimeZone" IS NULL)
) NOT VALID;

-- Retain EmailDelivery evidence on User deletion instead of cascading deletes or failing with P2003.
ALTER TABLE "EmailDelivery" DROP CONSTRAINT "EmailDelivery_userId_fkey";
ALTER TABLE "EmailDelivery" ADD CONSTRAINT "EmailDelivery_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
COMMIT;

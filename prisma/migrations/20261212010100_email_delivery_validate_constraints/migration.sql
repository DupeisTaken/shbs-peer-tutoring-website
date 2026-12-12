BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the NOT VALID constraints from 20261212010000 in a separate transaction
-- so PostgreSQL takes SHARE UPDATE EXCLUSIVE instead of holding ACCESS EXCLUSIVE during table scans.
ALTER TABLE "EmailDelivery" VALIDATE CONSTRAINT "EmailDelivery_request_source_check";
ALTER TABLE "EmailDelivery" VALIDATE CONSTRAINT "EmailDelivery_userId_fkey";
COMMIT;

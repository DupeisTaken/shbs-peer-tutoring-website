BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the NOT VALID constraint from 20261217120000 in a separate transaction
-- so PostgreSQL takes SHARE UPDATE EXCLUSIVE instead of holding ACCESS EXCLUSIVE during table scans.
ALTER TABLE "DisciplinaryCard" VALIDATE CONSTRAINT "DisciplinaryCard_excuseId_fkey";
COMMIT;

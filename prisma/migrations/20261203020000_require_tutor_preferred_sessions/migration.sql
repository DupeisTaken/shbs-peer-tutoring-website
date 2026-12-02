-- Require every tutor to have a bounded preferred session count (0-4).
-- Backfill any existing unset preferences before enforcing NOT NULL:
-- inactive tutors stay at locked zero; active tutors default to 1.
UPDATE "Tutor" SET "preferredAssignedBlocks" = 0 WHERE status <> 'ACTIVE' AND "preferredAssignedBlocks" IS NULL;
UPDATE "Tutor" SET "preferredAssignedBlocks" = 1 WHERE status = 'ACTIVE' AND "preferredAssignedBlocks" IS NULL;

ALTER TABLE "Tutor"
  ALTER COLUMN "preferredAssignedBlocks" SET DEFAULT 1,
  ALTER COLUMN "preferredAssignedBlocks" SET NOT NULL;

ALTER TABLE "Tutor"
  DROP CONSTRAINT "Tutor_preferredAssignedBlocks_range",
  ADD CONSTRAINT "Tutor_preferredAssignedBlocks_range"
    CHECK ("preferredAssignedBlocks" BETWEEN 0 AND 4);

SET lock_timeout = '5s';

ALTER TABLE "ProgramSettings"
  ADD COLUMN "tuteeSessionExcuseCutoffDays" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "tuteeSessionExcuseCutoffTimeEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "tuteeSessionExcuseCutoffMinutes" INTEGER NOT NULL DEFAULT 1320;

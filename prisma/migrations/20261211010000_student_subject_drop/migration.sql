-- AlterEnum
ALTER TYPE "StudentReviewKind" ADD VALUE IF NOT EXISTS 'SUBJECT_DROP';

-- AlterTable
ALTER TABLE "StudentRequestReview"
ADD COLUMN "subjectId" TEXT,
ADD COLUMN "reopenEligibleAt" TIMESTAMP(3),
ADD COLUMN "reopenedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "StudentSurvey"
ADD COLUMN "priorityAt" TIMESTAMP(3);

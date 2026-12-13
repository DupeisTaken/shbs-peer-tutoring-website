-- Drop 12 single-column B-tree indexes strictly subsumed by composite indexes
-- sharing the exact same leading column(s) (see GitHub issue #1219).
SET lock_timeout = '5s';

-- Subsumed by TutorStatusRequest_state_createdAt_idx
DROP INDEX IF EXISTS "TutorStatusRequest_state_idx";

-- Subsumed by RegistrationCode_usedAt_expiresAt_idx
DROP INDEX IF EXISTS "RegistrationCode_usedAt_idx";

-- Subsumed by TuteeRemovalRequest_state_resolvedAt_idx
DROP INDEX IF EXISTS "TuteeRemovalRequest_state_idx";

-- Subsumed by Pairing_termId_tutorId_idx and Pairing_termId_scheduleConfirmed_idx
DROP INDEX IF EXISTS "Pairing_termId_idx";

-- Subsumed by Session_actualRoomId_date_idx
DROP INDEX IF EXISTS "Session_actualRoomId_idx";

-- Subsumed by Patrol_crewUserId_creditAwardedAt_idx and Patrol_crewUserId_createdAt_idx
DROP INDEX IF EXISTS "Patrol_crewUserId_idx";

-- Subsumed by Patrol_termId_crewUserId_idx
DROP INDEX IF EXISTS "Patrol_termId_idx";

-- Subsumed by SessionFlag_state_createdAt_idx
DROP INDEX IF EXISTS "SessionFlag_state_idx";

-- Subsumed by SessionTutee_tuteeId_status_idx
DROP INDEX IF EXISTS "SessionTutee_tuteeId_idx";

-- Subsumed by TutorApplication_status_invalidatedAt_createdAt_idx
DROP INDEX IF EXISTS "TutorApplication_status_idx";

-- Subsumed by DisciplinaryCard_tuteeId_createdAt_id_idx and DisciplinaryCard_tuteeId_reviewStatus_color_idx
DROP INDEX IF EXISTS "DisciplinaryCard_tuteeId_idx";

-- Subsumed by DisciplinaryCard_reviewStatus_createdAt_idx
DROP INDEX IF EXISTS "DisciplinaryCard_reviewStatus_idx";

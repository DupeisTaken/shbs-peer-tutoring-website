-- CreateIndex
CREATE INDEX "User_crewStatus_mergedIntoId_idx" ON "User"("crewStatus", "mergedIntoId");

-- CreateIndex
CREATE INDEX "User_role_mergedIntoId_idx" ON "User"("role", "mergedIntoId");

-- CreateIndex
CREATE INDEX "AuditLog_entity_operation_createdAt_idx" ON "AuditLog"("entity", "operation", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_operation_createdAt_id_idx" ON "AuditLog"("operation", "createdAt", "id");

-- CreateIndex
CREATE INDEX "AuditLog_entity_entityId_createdAt_idx" ON "AuditLog"("entity", "entityId", "createdAt");

-- CreateIndex
CREATE INDEX "ApprovalRequest_state_operation_idx" ON "ApprovalRequest"("state", "operation");

-- CreateIndex
CREATE INDEX "ApprovalRequest_createdAt_id_idx" ON "ApprovalRequest"("createdAt", "id");

-- CreateIndex
CREATE INDEX "Notification_userId_createdAt_idx" ON "Notification"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "Term_active_createdAt_idx" ON "Term"("active", "createdAt");

-- CreateIndex
CREATE INDEX "TutorStatusRequest_state_createdAt_idx" ON "TutorStatusRequest"("state", "createdAt");

-- CreateIndex
CREATE INDEX "TutorStatusRequest_createdAt_idx" ON "TutorStatusRequest"("createdAt");

-- CreateIndex
CREATE INDEX "RegistrationCode_usedAt_expiresAt_idx" ON "RegistrationCode"("usedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "RegistrationCode_createdAt_idx" ON "RegistrationCode"("createdAt");

-- CreateIndex
CREATE INDEX "Tutee_intakeTermId_idx" ON "Tutee"("intakeTermId");

-- CreateIndex
CREATE INDEX "Tutee_createdAt_idx" ON "Tutee"("createdAt");

-- CreateIndex
CREATE INDEX "TuteeRemovalRequest_kind_state_eligibleAt_idx" ON "TuteeRemovalRequest"("kind", "state", "eligibleAt");

-- CreateIndex
CREATE INDEX "TuteeRemovalRequest_requestedByTutorId_kind_state_idx" ON "TuteeRemovalRequest"("requestedByTutorId", "kind", "state");

-- CreateIndex
CREATE INDEX "TuteeRemovalRequest_state_resolvedAt_idx" ON "TuteeRemovalRequest"("state", "resolvedAt");

-- CreateIndex
CREATE INDEX "TuteeRemovalRequest_createdAt_idx" ON "TuteeRemovalRequest"("createdAt");

-- CreateIndex
CREATE INDEX "Pairing_termId_tutorId_idx" ON "Pairing"("termId", "tutorId");

-- CreateIndex
CREATE INDEX "Pairing_termId_scheduleConfirmed_idx" ON "Pairing"("termId", "scheduleConfirmed");

-- CreateIndex
CREATE INDEX "Session_month_date_createdAt_idx" ON "Session"("month", "date", "createdAt");

-- CreateIndex
CREATE INDEX "Session_tutorId_date_idx" ON "Session"("tutorId", "date");

-- CreateIndex
CREATE INDEX "Session_actualRoomId_date_idx" ON "Session"("actualRoomId", "date");

-- CreateIndex
CREATE INDEX "Patrol_createdAt_id_idx" ON "Patrol"("createdAt", "id");

-- CreateIndex
CREATE INDEX "Patrol_crewUserId_createdAt_idx" ON "Patrol"("crewUserId", "createdAt");

-- CreateIndex
CREATE INDEX "Patrol_termId_crewUserId_idx" ON "Patrol"("termId", "crewUserId");

-- CreateIndex
CREATE INDEX "SessionFlag_state_createdAt_idx" ON "SessionFlag"("state", "createdAt");

-- CreateIndex
CREATE INDEX "SessionFlag_createdAt_idx" ON "SessionFlag"("createdAt");

-- CreateIndex
CREATE INDEX "SessionTutee_tuteeId_status_idx" ON "SessionTutee"("tuteeId", "status");

-- CreateIndex
CREATE INDEX "ServiceHourAdjustment_month_createdAt_idx" ON "ServiceHourAdjustment"("month", "createdAt");

-- CreateIndex
CREATE INDEX "ServiceHourAdjustment_schoolYear_quarter_idx" ON "ServiceHourAdjustment"("schoolYear", "quarter");

-- CreateIndex
CREATE INDEX "ServiceHourAdjustment_createdAt_idx" ON "ServiceHourAdjustment"("createdAt");

-- CreateIndex
CREATE INDEX "TutorApplication_status_invalidatedAt_createdAt_idx" ON "TutorApplication"("status", "invalidatedAt", "createdAt");

-- CreateIndex
CREATE INDEX "TutorApplication_createdAt_idx" ON "TutorApplication"("createdAt");

-- CreateIndex
CREATE INDEX "DisciplinaryCard_tuteeId_createdAt_id_idx" ON "DisciplinaryCard"("tuteeId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "DisciplinaryCard_tuteeId_reviewStatus_color_idx" ON "DisciplinaryCard"("tuteeId", "reviewStatus", "color");

-- CreateIndex
CREATE INDEX "DisciplinaryCard_reviewStatus_createdAt_idx" ON "DisciplinaryCard"("reviewStatus", "createdAt");

-- CreateIndex
CREATE INDEX "DisciplinaryCard_createdAt_idx" ON "DisciplinaryCard"("createdAt");

-- CreateIndex
CREATE INDEX "StudentSurvey_intakeTermId_submittedAt_id_idx" ON "StudentSurvey"("intakeTermId", "submittedAt", "id");

-- CreateIndex
CREATE INDEX "TuteeRequestInvalidity_invalidatedAt_idx" ON "TuteeRequestInvalidity"("invalidatedAt");

-- CreateIndex
CREATE INDEX "StudentRequestReview_legacyIntakeTermId_state_idx" ON "StudentRequestReview"("legacyIntakeTermId", "state");

-- CreateIndex
CREATE INDEX "PolicyAcceptance_userId_acceptedAt_id_idx" ON "PolicyAcceptance"("userId", "acceptedAt", "id");

-- CreateIndex
CREATE INDEX "StudentFeedback_updatedAt_id_idx" ON "StudentFeedback"("updatedAt", "id");

-- CreateIndex
CREATE INDEX "StudentFeedback_sessionId_idx" ON "StudentFeedback"("sessionId");

-- CreateIndex
CREATE INDEX "StudentAppeal_state_createdAt_id_idx" ON "StudentAppeal"("state", "createdAt", "id");

-- CreateIndex
CREATE INDEX "StudentAppeal_studentId_createdAt_id_idx" ON "StudentAppeal"("studentId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ParticipantConsolidation_kind_active_idx" ON "ParticipantConsolidation"("kind", "active");

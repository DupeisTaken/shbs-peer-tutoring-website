-- CreateIndex
CREATE INDEX "TutorMeeting_date_idx" ON "TutorMeeting"("date");

-- CreateIndex
CREATE INDEX "TutorMeeting_termId_idx" ON "TutorMeeting"("termId");

-- CreateIndex
CREATE INDEX "EmailDelivery_userId_idx" ON "EmailDelivery"("userId");

-- CreateIndex
CREATE INDEX "SessionNotice_recipientUserId_idx" ON "SessionNotice"("recipientUserId");

-- CreateIndex
CREATE INDEX "SessionNotice_responseId_idx" ON "SessionNotice"("responseId");

-- CreateIndex
CREATE INDEX "SessionPlanParticipant_tuteeId_idx" ON "SessionPlanParticipant"("tuteeId");

-- CreateIndex
CREATE INDEX "StudentRequestReview_surveyId_state_idx" ON "StudentRequestReview"("surveyId", "state");

-- CreateIndex
CREATE INDEX "StudentRequestReview_legacyTuteeId_legacyIntakeTermId_idx" ON "StudentRequestReview"("legacyTuteeId", "legacyIntakeTermId");

-- CreateIndex
CREATE INDEX "Pairing_roomId_idx" ON "Pairing"("roomId");

-- CreateIndex
CREATE INDEX "Pairing_timeSlotId_idx" ON "Pairing"("timeSlotId");

-- CreateIndex
CREATE INDEX "DisciplinaryCard_sessionId_idx" ON "DisciplinaryCard"("sessionId");

-- CreateIndex
CREATE INDEX "SessionPlan_termId_idx" ON "SessionPlan"("termId");

-- CreateIndex
CREATE INDEX "SessionPlanningRequest_planId_idx" ON "SessionPlanningRequest"("planId");

-- CreateIndex
CREATE INDEX "SessionPlanningRequest_parentRequestId_idx" ON "SessionPlanningRequest"("parentRequestId");

-- CreateIndex
CREATE INDEX "Person_mergedIntoId_idx" ON "Person"("mergedIntoId");

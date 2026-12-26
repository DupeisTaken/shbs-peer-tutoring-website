# Prisma Schema Domain Map

`prisma/schema.prisma` remains a single schema file so Prisma migrations,
foreign-key review and recovery catalog checks stay atomic. This map groups all
**167 models** by domain to aid navigation and change scoping.

For shared test parsing of models, enums, fields and primary keys, see
`src/test/prisma-schema-parser.ts`.

## Domain overview

| Domain | Models | Related reference |
| --- | ---: | --- |
| [Identity, accounts & access control](#identity-accounts--access-control) | 20 | [Identity lifecycle](identity-lifecycle.md) |
| [Academic profiles & historical record claims](#academic-profiles--historical-record-claims) | 11 | [Identity lifecycle](identity-lifecycle.md) |
| [Program configuration, terms, calendar & catalogues](#program-configuration-terms-calendar--catalogues) | 15 | [Technical report](technical-report.md#architecture) |
| [Tutors, qualifications & recruitment](#tutors-qualifications--recruitment) | 12 | [Technical report](technical-report.md#architecture) |
| [Tutees, signups, surveys & intake protection](#tutees-signups-surveys--intake-protection) | 25 | [Signup protection](signup-protection.md), [CAPTCHA](captcha.md) |
| [Pairings, dated session planning & execution](#pairings-dated-session-planning--execution) | 25 | [Session planning](session-planning.md), [Scheduling delivery](session-planning-delivery.md) |
| [Crew patrols, tutor meetings & discipline / support](#crew-patrols-tutor-meetings--discipline--support) | 12 | [Technical report](technical-report.md#architecture) |
| [Service hours & school reports](#service-hours--school-reports) | 5 | [School reports](school-hours.md), [Legacy monthly reports](monthly-service-hours.md) |
| [Communications, notifications & announcements](#communications-notifications--announcements) | 11 | [Notification inventory](notification-events.md) |
| [Policies, website content & localization](#policies-website-content--localization) | 16 | [Technical report](technical-report.md#architecture) |
| [Governance, audit, archives & causal recovery](#governance-audit-archives--causal-recovery) | 15 | [Recovery contracts](recovery.md) |
| **Total** | **167** | |

## Identity, accounts & access control

20 models — authentication credentials, email bindings, invitations, person
records, combine/partition receipts, history ownership and school departures.

- `User`
- `AccountEmail`
- `AccountInvitation`
- `RegistrationCode`
- `ViewerSignup`
- `AccountAppeal`
- `EmailVerificationCode`
- `PasswordResetToken`
- `UsernameNamespaceGuard`
- `Person`
- `PersonCombineReceipt`
- `PersonPartitionReceipt`
- `PersonHistoryCorrectionReceipt`
- `PersonParticipationTransferReceipt`
- `StudentProfileOwnership`
- `TutorProfileOwnership`
- `RetiredHistoryOwnership`
- `HistoryRowOwnership`
- `SchoolDeparture`
- `SchoolDepartureEvent`

## Academic profiles & historical record claims

11 models — confirmed grade/graduation state, historical academic corrections,
legacy participant record linking and consolidation pointers.

- `AcademicProfile`
- `AcademicConfirmation`
- `HistoricalAcademicRecord`
- `HistoricalAcademicCorrection`
- `TuteeHistoryInvitation`
- `TuteeHistoryInvitationAttempt`
- `HistoricalRecordInvitation`
- `HistoricalRecordInvitationAttempt`
- `HistoricalRecordClaimReceipt`
- `ParticipantConsolidation`
- `QualificationTransferGrant`

## Program configuration, terms, calendar & catalogues

15 models — active/historical terms, scheduled refreshes, feature flags,
school/program calendars, subject catalogue, time slots and rooms.

- `Term`
- `ScheduledProgramRefresh`
- `NextRecruitmentPreparation`
- `ProgramFeature`
- `ProgramSettings`
- `SchoolCalendarDay`
- `ProgramCalendarDay`
- `ProgramCalendarPolicyRevision`
- `SubjectLevel`
- `CourseGroup`
- `Subject`
- `TimeSlot`
- `Room`
- `RoomAllowedSlot`
- `RoomUnavailability`

## Tutors, qualifications & recruitment

12 models — tutor roster, availability, subject qualifications/willingness,
membership requests, tutor applications and interview panels.

- `Tutor`
- `TutorAvailability`
- `TutorSubjectWillingness`
- `TutorQualification`
- `QualificationGrant`
- `TutorStatusRequest`
- `TutorApplication`
- `ApplicationIdentityOriginal`
- `ApplicationIdentityCorrection`
- `ApplicationSubjectIntent`
- `InterviewAssignment`
- `InterviewVote`

## Tutees, signups, surveys & intake protection

25 models — student roster, signup intake/surveys, continuation records,
validity/appeal reviews, quarter blocks, rate-limit quotas and CAPTCHA proofs.

- `Tutee`
- `TuteeAvailability`
- `TuteeRemovalRequest`
- `StudentSettings`
- `StudentActionConfirmation`
- `StudentSignup`
- `StudentSurvey`
- `StudentSignupRevision`
- `StudentSignupIntent`
- `StudentSignupAppeal`
- `StudentSignupNotice`
- `StudentRequestReview`
- `TuteeRequestInvalidity`
- `RequestInvalidityAppeal`
- `LegacySignupDecline`
- `StudentQuarterBlock`
- `StudentContinuationReceipt`
- `StudentContinuationAssignment`
- `StudentContinuationPairing`
- `StudentRequestExecutionAssignment`
- `PublicApplicationRateLimit`
- `SignupQuota`
- `SignupLease`
- `CaptchaProof`
- `CaptchaGrant`

## Pairings, dated session planning & execution

25 models — recurring pairings/groups, recorded attendance sessions, dated
session plans, participant/offer/response negotiation, calendar tokens and
scheduling maintenance queues.

- `PairingCreationRequest`
- `Pairing`
- `PairingGroup`
- `PairingTutee`
- `PairingExecutionSuccessor`
- `Session`
- `SessionTutee`
- `SessionTuteeExcuse`
- `SessionPlan`
- `SessionPlanContinuationMember`
- `SessionPlanAssignment`
- `SessionPlanCohort`
- `SessionPlanParticipant`
- `SessionPlanExecution`
- `SessionParticipantExecution`
- `SessionResponseExecution`
- `SessionPlanningSuggestion`
- `SessionPlanningRequest`
- `SessionPlanningOffer`
- `SessionPlanningResponse`
- `SessionPlanningReceipt`
- `SessionNotice`
- `SessionCalendarToken`
- `SchedulingMaintenanceState`
- `SchedulingDirtyEvent`

## Crew patrols, tutor meetings & discipline / support

12 models — patrol crew lifecycle, room headcount observations, attendance
flags, tutor meetings, disciplinary cards and student feedback/appeals.

- `CrewApplication`
- `CrewSignupVerification`
- `CrewStatusRequest`
- `Patrol`
- `PatrolCreditWindow`
- `PatrolObservation`
- `SessionFlag`
- `TutorMeeting`
- `MeetingAttendance`
- `DisciplinaryCard`
- `StudentFeedback`
- `StudentAppeal`

## Service hours & school reports

5 models — manual service-hour adjustments, scheduled individual school reports
and retired read-only monthly overview snapshots.

- `ServiceHourAdjustment`
- `SchoolHoursSchedule`
- `SchoolHoursReport`
- `MonthlyHoursSchedule`
- `MonthlyHoursReport`

## Communications, notifications & announcements

11 models — in-app notifications, delivery preferences, transactional email
outbox/audit records, broadcast announcements and supervised direct messages.

- `Notification`
- `NotificationPreference`
- `EmailDelivery`
- `Announcement`
- `AnnouncementAck`
- `DirectMessage`
- `MessageBatch`
- `MessagePermission`
- `MessageRestriction`
- `MessageTutorAssignment`
- `MessageModeration`

## Policies, website content & localization

16 models — policy revisions/acceptances, editable landing page blocks and
custom subpages, supported languages, message overrides and translation drafts.

- `PolicyFile`
- `PolicyDocument`
- `PolicyArchive`
- `PolicyAcceptance`
- `HomeContent`
- `NewsPost`
- `NewsTranslation`
- `HomeImage`
- `LandingSection`
- `LandingSectionTranslation`
- `PageLayout`
- `CustomPage`
- `Language`
- `MessageOverride`
- `TranslationIntentReceipt`
- `TranslationDraft`

## Governance, audit, archives & causal recovery

15 models — immutable audit logs, management approval proposals, archive
import/export provenance and causal admission recovery ledger tables.

- `AuditLog`
- `ApprovalRequest`
- `ImportedRecordProvenance`
- `ArchiveProvenanceReceipt`
- `RecoveryAction`
- `RecoveryCheckpoint`
- `RecoveryDeliveryEffect`
- `RecoveryDeliveryCancellation`
- `RecoveryDeliveryCoverage`
- `RecoveryWorkflowDraft`
- `RecoveryEvent`
- `RecoveryTrackedEntity`
- `RecoveryFence`
- `RecoveryChange`
- `RecoveryReceipt`

[Technical reference](README.md) · [Documentation home](../README.md).

import { APPROVAL_OPERATIONS } from "~/lib/approval-policy";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import type { api } from "~/trpc/react";

export type ApprovalTrpcUtils = ReturnType<typeof api.useUtils>;

export type RefetchApprovalQueue = () => Promise<
  { error?: Error | { message: string } | null } | undefined
>;

export function collectApprovalRefreshReads({
  utils,
  refetchQueue,
  operations,
}: {
  utils: ApprovalTrpcUtils;
  refetchQueue: RefetchApprovalQueue;
  operations: Iterable<string>;
}) {
  const reads: (() => Promise<unknown>)[] = [
    async () => {
      const result = await refetchQueue();
      if (result?.error) {
        throw result.error instanceof Error
          ? result.error
          : new Error(result.error.message);
      }
    },
  ];
  const seen = new Set<InvalidationTarget>();
  const add = (target?: InvalidationTarget) => {
    if (!target?.invalidate || seen.has(target)) return;
    seen.add(target);
    reads.push(() => invalidateAndReport(target));
  };
  add(utils.admin?.navQueueCounts);
  add(utils.admin?.activitySummary);
  add(utils.admin?.auditLog);
  add(utils.admin?.auditLogPage);
  add(utils.notification);
  // An applied/rejected/cancelled proposal changes domain caches and task counts
  // across inactive tabs as well as the current approval queue.
  for (const operation of operations) {
    const entity = APPROVAL_OPERATIONS[operation];
    if (entity === "TutorApplication") {
      add(utils.tutor?.myInterviews);
      add(utils.interviewManagement?.options);
      add(utils.personalSchedule?.interviews);
      add(utils.admin?.tutorApplications);
      add(utils.admin?.tutors);
      add(utils.admin?.assignmentMatchingContext);
      add(utils.admin?.registrationCodes);
      add(utils.admin?.adjustments);
      add(utils.admin?.periodSummary);
    } else if (entity === "Room" || entity === "RoomUnavailability") {
      add(utils.admin?.rooms);
      add(utils.admin?.patrolOrder);
      add(utils.admin?.pairings);
      add(utils.tutor?.rooms);
      add(utils.tutor?.schedule);
      add(utils.sessionPlanning?.agenda);
    } else if (entity === "Tutor" || entity === "TutorStatusRequest") {
      add(utils.admin?.tutors);
      add(utils.admin?.tutorRequests);
      add(utils.admin?.tutees);
      add(utils.admin?.pairings);
      add(utils.admin?.accounts);
      add(utils.admin?.assignmentWorkloads);
      add(utils.admin?.assignmentMatchingContext);
      add(utils.admin?.pendingSignupCount);
      add(utils.admin?.subjectEligibility);
      add(utils.subjectAvailability);
      add(utils.qualificationApplication?.mine);
      add(utils.interviewManagement?.options);
      add(utils.tutorDetails);
      add(utils.studentWorkflow);
      add(utils.student?.me);
      add(utils.tutor?.me);
      add(utils.tutor?.myStatusRequest);
      add(utils.tutor?.myPairings);
      add(utils.tutor?.workloadPreference);
    } else if (
      entity === "Tutee" ||
      entity === "StudentSurvey" ||
      entity === "TuteeRemovalRequest" ||
      entity === "StudentRequestReview" ||
      entity === "StudentSignupAppeal"
    ) {
      add(utils.admin?.tutees);
      add(utils.admin?.tuteeStats);
      add(utils.admin?.tuteeRemovalRequests);
      add(utils.admin?.pendingSignupCount);
      add(utils.admin?.pairings);
      add(utils.admin?.accounts);
      add(utils.admin?.assignmentWorkloads);
      add(utils.admin?.assignmentMatchingContext);
      add(utils.tuteeHistory);
      add(utils.studentWorkflow);
      add(utils.student?.me);
      add(utils.tutor?.myPairings);
      add(utils.tutor?.workloadPreference);
    } else if (entity === "Pairing" || entity === "PairingGroup") {
      add(utils.admin?.pairings);
      add(utils.admin?.assignmentWorkloads);
      add(utils.admin?.assignmentMatchingContext);
      add(utils.tutor?.myPairings);
      add(utils.tutor?.schedule);
      add(utils.tutor?.workloadPreference);
      add(utils.student?.me);
      add(utils.studentWorkflow);
      add(utils.pairingGroups);
      add(utils.sessionPlanning?.agenda);
    } else if (entity === "TutorMeeting" || entity === "MeetingAttendance") {
      add(utils.admin?.meetings);
      add(utils.admin?.meetingPeriods);
      add(utils.admin?.periodSummary);
      add(utils.tutor?.myMeetings);
      add(utils.tutor?.meetingRecords);
      add(utils.tutor?.meetingPeriods);
      add(utils.personalSchedule?.meetings);
      add(utils.personalSchedule?.meetingDetail);
    } else if (entity === "ServiceHourAdjustment") {
      add(utils.admin?.adjustments);
      add(utils.admin?.periodSummary);
      add(utils.tutor?.myMonthlyTotal);
      add(utils.schoolHours);
      add(utils.monthlyHours);
    } else if (entity === "Announcement") {
      add(utils.admin?.announcements);
      add(utils.tutor?.myAnnouncements);
    } else if (entity === "TimeSlot") {
      add(utils.admin?.timeSlots);
      add(utils.admin?.rooms);
      add(utils.admin?.pairings);
      add(utils.admin?.assignmentWorkloads);
      add(utils.admin?.assignmentMatchingContext);
      add(utils.tutor?.myPairings);
      add(utils.tutor?.schedule);
      add(utils.tutor?.workloadPreference);
      add(utils.student?.me);
      add(utils.studentWorkflow?.mine);
      add(utils.pairingGroups?.mine);
      add(utils.sessionPlanning?.agenda);
    } else if (
      entity === "Subject" ||
      entity === "SubjectLevel" ||
      entity === "CourseGroup"
    ) {
      add(utils.admin?.subjects);
      add(utils.admin?.courseGroups);
      add(utils.admin?.subjectLevels);
      add(utils.admin?.subjectEligibility);
      add(utils.admin?.assignmentMatchingContext);
      add(utils.subjectAvailability);
    } else if (entity === "PolicyDocument") {
      add(utils.admin?.policies);
      add(utils.admin?.policyArchives);
      add(utils.student?.policy);
      add(utils.studentWorkflow?.policyStatus);
    } else if (entity === "DisciplinaryCard" || entity === "StudentAppeal") {
      add(utils.admin?.disciplinaryCards);
      add(utils.admin?.tutees);
      add(utils.admin?.tuteeStats);
      add(utils.admin?.tuteeRemovalRequests);
      add(utils.student?.appeals);
      add(utils.student?.me);
      add(utils.tutor?.myTuteeDiscipline);
    } else if (
      entity === "User" ||
      entity === "CrewStatusRequest" ||
      entity === "CrewApplication"
    ) {
      add(utils.admin?.accounts);
      add(utils.admin?.tutors);
      add(utils.admin?.assignmentMatchingContext);
      add(utils.admin?.tutees);
      add(utils.admin?.appeals);
      add(utils.admin?.crewRoster);
      add(utils.admin?.crewRequests);
      add(utils.admin?.crewApplications);
      add(utils.admin?.crewSummary);
      add(utils.admin?.crewIssuedCodes);
      add(utils.admin?.registrationCodes);
      add(utils.account?.me);
      add(utils.messaging?.permission);
      add(utils.messaging?.userPermission);
    } else if (
      entity === "ProgramSettings" ||
      entity === "Term" ||
      entity === "ProgramFeature" ||
      entity === "NextRecruitmentPreparation"
    ) {
      add(utils.program);
      add(utils.admin?.terms);
      add(utils.admin?.currentPeriod);
      add(utils.admin?.refreshSchedule);
    } else if (entity === "ScheduledProgramRefresh") {
      add(utils.admin?.refreshSchedule);
      add(utils.admin?.currentPeriod);
      add(utils.program?.nextRecruitment);
    } else if (entity === "ProgramCalendarDay") {
      add(utils.program);
      add(utils.sessionPlanning);
      add(utils.tutor?.schedule);
    } else if (entity === "SchoolCalendarDay") {
      add(utils.student?.calendar);
      add(utils.program?.schoolCalendar);
      add(utils.sessionPlanning);
      add(utils.student?.me);
    } else if (entity === "SchoolHoursSchedule") {
      add(utils.schoolHours);
      add(utils.monthlyHours);
      add(utils.admin?.periodSummary);
    } else if (entity === "Session") {
      add(utils.admin?.sessions);
      add(utils.admin?.sessionFlags);
      add(utils.admin?.periodSummary);
      add(utils.admin?.disciplinaryCards);
      add(utils.corrections);
      add(utils.tutor?.mySessions);
      add(utils.tutor?.myMonthlyTotal);
      add(utils.student?.me);
      add(utils.schoolHours);
      add(utils.monthlyHours);
    } else if (entity === "Patrol") {
      add(utils.corrections);
      add(utils.admin?.sessionFlags);
      add(utils.admin?.crewRoster);
      add(utils.admin?.crewSummary);
      add(utils.tutor?.myCrew);
    } else if (entity === "SessionFlag") {
      add(utils.admin?.sessionFlags);
      add(utils.admin?.sessions);
      add(utils.admin?.adjustments);
      add(utils.admin?.periodSummary);
      add(utils.tutor?.myMonthlyTotal);
      add(utils.schoolHours);
      add(utils.monthlyHours);
    } else if (entity === "RegistrationCode") {
      add(utils.admin?.registrationCodes);
      add(utils.admin?.tutorApplications);
      add(utils.admin?.crewApplications);
      add(utils.admin?.crewIssuedCodes);
    } else if (entity === "Language") {
      add(utils.i18n);
      add(utils.localization);
    } else if (entity === "MessagePermission" || entity === "DirectMessage") {
      add(utils.messaging);
    } else if (entity === "HistoricalAcademicRecord") {
      add(utils.historicalAcademics);
      add(utils.admin?.accounts);
      add(utils.admin?.tutees);
      add(utils.admin?.tutors);
      add(utils.tuteeHistory);
    } else if (entity === "AccountAppeal") {
      add(utils.admin?.appeals);
      add(utils.admin?.accounts);
    } else if (
      entity === "HomeContent" ||
      entity === "NewsPost" ||
      entity === "LandingSection" ||
      entity === "CustomPage" ||
      entity === "HomeImage" ||
      entity === "PageLayout"
    ) {
      add(utils.home);
    } else if (entity === "MessageOverride") {
      add(utils.localization);
      add(utils.translationReview);
    } else if (entity === "TranslationDraft") {
      add(utils.translationReview);
      add(utils.localization);
      add(utils.home);
    } else if (entity === "StudentSettings") {
      add(utils.student?.feedbackSettings);
      add(utils.student?.feedbackList);
      add(utils.student?.feedbackListPage);
    } else if (
      entity === "RecoveryAction" ||
      entity === "RecoveryCheckpoint"
    ) {
      add(utils.recovery);
      add(utils.admin?.tutorApplications);
      add(utils.admin?.tutors);
      add(utils.admin?.assignmentMatchingContext);
      add(utils.admin?.tutees);
      add(utils.admin?.pairings);
      add(utils.admin?.accounts);
      add(utils.admin?.registrationCodes);
    } else if (entity === "AuditLog") {
      add(utils.admin?.auditFilterOptions);
    }
  }
  return reads;
}

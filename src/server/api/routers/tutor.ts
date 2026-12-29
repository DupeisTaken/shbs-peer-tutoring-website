import { datedRoomScheduleInput } from "~/lib/dated-room-schedule";
import { datedRoomSchedule } from "~/server/tutors/dated-room-schedule";
import {
  activeTutorProcedure,
  createTRPCRouter,
  protectedProcedure,
  tutorProcedure,
} from "~/server/api/trpc";
import {
  changePasswordInput,
  requestPasswordChangeCodeInput,
} from "~/server/auth/password-change";
import { meetingPeriodInput } from "~/server/meeting-periods";
import { workloadPreferenceInput } from "~/server/tutor-workload";
import {
  checkAttendanceWarnings,
  checkAttendanceWarningsInput,
  submitAttendance,
  submitAttendanceInput,
} from "~/server/tutors/attendance-submission";
import {
  myTuteeDiscipline,
  myTuteeRemovalRequests,
  recallTuteeRemoval,
  recallTuteeRemovalInput,
  requestTuteeRemoval,
  requestTuteeRemovalInput,
} from "~/server/tutors/discipline";
import {
  castInterviewVote,
  castInterviewVoteInput,
  decideInterview,
  decideInterviewInput,
  myInterviews,
  setInterviewTime,
  setInterviewTimeInput,
} from "~/server/tutors/interview-actions";
import {
  cancelMeetingExcuse,
  cancelMeetingExcuseInput,
  excuseMeeting,
  excuseMeetingInput,
  meetingPeriods,
  meetingRecords,
  myMeetings,
} from "~/server/tutors/meetings";
import {
  acknowledgeAnnouncement,
  acknowledgeAnnouncementInput,
  activateAccount,
  activateAccountInput,
  changePassword,
  me,
  myAnnouncements,
  myCrew,
  myMonthlyTotal,
  myProfile,
  mySessions,
  mySessionsInput,
  myStatusRequest,
  recallStatusRequest,
  recallStatusRequestInput,
  requestOptOut,
  requestPasswordChangeCode,
  requestReentry,
  statusRequestReasonInput,
  updateProfile,
  updateProfileInput,
} from "~/server/tutors/profile";
import {
  myAvailability,
  myPairings,
  rooms,
  schedule,
  setAvailability,
  setAvailabilityInput,
  setPairingSlot,
  setPairingSlotInput,
  setWorkloadPreference,
  workloadPreference,
} from "~/server/tutors/scheduling";

export { shouldTriggerAttendanceReview } from "~/server/tutors/attendance-submission";
export { projectTutorInterviewPrivacy } from "~/server/tutors/interview-actions";

export const tutorRouter = createTRPCRouter({
  workloadPreference: tutorProcedure.query(({ ctx }) =>
    workloadPreference(
      ctx.db,
      ctx.session.tutorId,
      ctx.portalAccess.canParticipate,
    ),
  ),

  setWorkloadPreference: activeTutorProcedure
    .input(workloadPreferenceInput)
    .mutation(({ ctx, input }) =>
      setWorkloadPreference(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input,
      ),
    ),

  myPairings: tutorProcedure.query(({ ctx }) =>
    myPairings(ctx.db, ctx.session.tutorId),
  ),

  myTuteeDiscipline: tutorProcedure.query(({ ctx }) =>
    myTuteeDiscipline(
      ctx.db,
      ctx.session.tutorId,
      ctx.portalAccess.canParticipate,
    ),
  ),

  rooms: tutorProcedure.query(({ ctx }) => rooms(ctx.db)),

  myCrew: tutorProcedure.query(({ ctx }) => myCrew(ctx.db, ctx.session.user.id)),

  mySessions: tutorProcedure
    .input(mySessionsInput)
    .query(({ ctx, input }) =>
      mySessions(ctx.db, ctx.session.tutorId, input),
    ),

  myMonthlyTotal: tutorProcedure.query(({ ctx }) =>
    myMonthlyTotal(ctx.db, ctx.session.tutorId),
  ),

  checkAttendanceWarnings: activeTutorProcedure
    .input(checkAttendanceWarningsInput)
    .query(({ ctx, input }) =>
      checkAttendanceWarnings(ctx.db, ctx.session, input),
    ),

  submitAttendance: activeTutorProcedure
    .input(submitAttendanceInput)
    .mutation(({ ctx, input }) =>
      submitAttendance(ctx.db, ctx.session, input),
    ),

  myAvailability: tutorProcedure.query(({ ctx }) =>
    myAvailability(ctx.db, ctx.session.tutorId),
  ),

  setAvailability: activeTutorProcedure
    .input(setAvailabilityInput)
    .mutation(({ ctx, input }) =>
      setAvailability(ctx.db, ctx.session.user.id, ctx.session.tutorId, input),
    ),

  me: tutorProcedure.query(({ ctx }) => me(ctx.db, ctx.session.tutorId)),

  myProfile: tutorProcedure.query(({ ctx }) =>
    myProfile(ctx.db, ctx.session.user.id, ctx.session.tutorId),
  ),

  updateProfile: tutorProcedure
    .input(updateProfileInput)
    .mutation(({ ctx, input }) =>
      updateProfile(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input,
        ctx.portalAccess.departed,
      ),
    ),

  requestPasswordChangeCode: tutorProcedure
    .input(requestPasswordChangeCodeInput)
    .mutation(({ ctx, input }) =>
      requestPasswordChangeCode(ctx.db, ctx.session.user.id, input),
    ),

  changePassword: tutorProcedure
    .input(changePasswordInput)
    .mutation(({ ctx, input }) =>
      changePassword(ctx.db, ctx.session.user.id, input),
    ),

  myAnnouncements: tutorProcedure.query(({ ctx }) =>
    myAnnouncements(
      ctx.db,
      ctx.session.user.id,
      ctx.session.tutorId,
      ctx.portalAccess.canParticipate,
    ),
  ),

  acknowledgeAnnouncement: activeTutorProcedure
    .input(acknowledgeAnnouncementInput)
    .mutation(({ ctx, input }) =>
      acknowledgeAnnouncement(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input,
      ),
    ),

  setPairingSlot: activeTutorProcedure
    .input(setPairingSlotInput)
    .mutation(({ ctx, input }) =>
      setPairingSlot(ctx.db, ctx.session.user.id, ctx.session.tutorId, input),
    ),

  schedule: activeTutorProcedure.query(({ ctx }) =>
    schedule(ctx.db, ctx.session.tutorId),
  ),

  datedRoomSchedule: activeTutorProcedure
    .input(datedRoomScheduleInput)
    .query(({ ctx, input }) =>
      datedRoomSchedule(ctx.db, ctx.session.tutorId, input),
    ),

  myInterviews: tutorProcedure.query(({ ctx }) =>
    myInterviews(ctx.db, ctx.session, ctx.portalAccess.canParticipate),
  ),

  setInterviewTime: activeTutorProcedure
    .input(setInterviewTimeInput)
    .mutation(({ ctx, input }) =>
      setInterviewTime(ctx.db, ctx.session.user.id, ctx.session.tutorId, input),
    ),

  castInterviewVote: activeTutorProcedure
    .input(castInterviewVoteInput)
    .mutation(({ ctx, input }) =>
      castInterviewVote(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input,
      ),
    ),

  // Intentionally uses `protectedProcedure` (not `activeTutorProcedure`) so the
  // handler can enforce chair/management/approval-replay checks directly.
  decideInterview: protectedProcedure
    .input(decideInterviewInput)
    .mutation(({ ctx, input }) => decideInterview(ctx.db, ctx.session, input)),

  myStatusRequest: tutorProcedure.query(({ ctx }) =>
    myStatusRequest(ctx.db, ctx.session.tutorId),
  ),

  requestOptOut: activeTutorProcedure
    .input(statusRequestReasonInput)
    .mutation(({ ctx, input }) =>
      requestOptOut(ctx.db, ctx.session.tutorId, input, ctx.session.user.id),
    ),

  requestReentry: tutorProcedure
    .input(statusRequestReasonInput)
    .mutation(({ ctx, input }) =>
      requestReentry(ctx.db, ctx.session.tutorId, input, ctx.session.user.id),
    ),

  recallStatusRequest: tutorProcedure
    .input(recallStatusRequestInput)
    .mutation(({ ctx, input }) =>
      recallStatusRequest(
        ctx.db,
        ctx.session.tutorId,
        input,
        ctx.session.user.id,
      ),
    ),

  myTuteeRemovalRequests: tutorProcedure.query(({ ctx }) =>
    myTuteeRemovalRequests(ctx.db, ctx.session.tutorId),
  ),

  requestTuteeRemoval: activeTutorProcedure
    .input(requestTuteeRemovalInput)
    .mutation(({ ctx, input }) =>
      requestTuteeRemoval(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input,
      ),
    ),

  recallTuteeRemoval: activeTutorProcedure
    .input(recallTuteeRemovalInput)
    .mutation(({ ctx, input }) =>
      recallTuteeRemoval(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input,
      ),
    ),

  activateAccount: tutorProcedure
    .input(activateAccountInput)
    .mutation(({ ctx, input }) =>
      activateAccount(ctx.db, ctx.session.user.id, ctx.session.tutorId, input),
    ),

  meetingPeriods: tutorProcedure.query(({ ctx }) =>
    meetingPeriods(
      ctx.db,
      ctx.session.tutorId,
      ctx.portalAccess.canParticipate,
    ),
  ),

  meetingRecords: tutorProcedure
    .input(meetingPeriodInput)
    .query(({ ctx, input }) =>
      meetingRecords(
        ctx.db,
        ctx.session.tutorId,
        ctx.portalAccess.canParticipate,
        input,
      ),
    ),

  myMeetings: tutorProcedure.query(({ ctx }) =>
    myMeetings(ctx.db, ctx.session.tutorId, ctx.portalAccess.canParticipate),
  ),

  excuseMeeting: activeTutorProcedure
    .input(excuseMeetingInput)
    .mutation(({ ctx, input }) =>
      excuseMeeting(ctx.db, ctx.session.user.id, ctx.session.tutorId, input),
    ),

  cancelMeetingExcuse: activeTutorProcedure
    .input(cancelMeetingExcuseInput)
    .mutation(({ ctx, input }) =>
      cancelMeetingExcuse(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input,
      ),
    ),
});

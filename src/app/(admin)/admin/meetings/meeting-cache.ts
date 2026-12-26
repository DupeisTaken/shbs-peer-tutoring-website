import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

export type MeetingCacheUtils = {
  admin: {
    meetings: InvalidationTarget;
    meetingPeriods: InvalidationTarget;
    periodSummary?: InvalidationTarget;
  };
  tutor?: {
    myMeetings?: InvalidationTarget;
    meetingRecords?: InvalidationTarget;
    meetingPeriods?: InvalidationTarget;
  };
  personalSchedule?: {
    meetings?: InvalidationTarget;
    meetingDetail?: InvalidationTarget;
  };
};

const invalidateIfPresent = (target?: InvalidationTarget) =>
  target && typeof target.invalidate === "function"
    ? invalidateAndReport(target)
    : Promise.resolve();

const plainIfPresent = (target?: InvalidationTarget) =>
  target && typeof target.invalidate === "function"
    ? [() => target.invalidate()]
    : [];

/** Ordinary invalidation for meeting creation. */
export function invalidateAfterMeetingCreate(utils: MeetingCacheUtils) {
  return settleRefreshes([
    () => utils.admin.meetings.invalidate(),
    () => utils.admin.meetingPeriods.invalidate(),
    ...plainIfPresent(utils.admin.periodSummary),
    ...plainIfPresent(utils.tutor?.myMeetings),
    ...plainIfPresent(utils.tutor?.meetingRecords),
    ...plainIfPresent(utils.tutor?.meetingPeriods),
    ...plainIfPresent(utils.personalSchedule?.meetings),
    ...plainIfPresent(utils.personalSchedule?.meetingDetail),
  ]);
}

/** Error-reporting invalidation for meeting deletion across meeting and period views. */
export function invalidateMeetingAndPeriods(utils: MeetingCacheUtils) {
  return settleRefreshes([
    () => invalidateAndReport(utils.admin.meetings),
    () => invalidateAndReport(utils.admin.meetingPeriods),
    () => invalidateIfPresent(utils.admin.periodSummary),
    () => invalidateIfPresent(utils.tutor?.myMeetings),
    () => invalidateIfPresent(utils.tutor?.meetingRecords),
    () => invalidateIfPresent(utils.tutor?.meetingPeriods),
    () => invalidateIfPresent(utils.personalSchedule?.meetings),
    () => invalidateIfPresent(utils.personalSchedule?.meetingDetail),
  ]);
}

/** Error-reporting invalidation for meeting attendance updates. */
export function invalidateMeetingAttendance(utils: MeetingCacheUtils) {
  return settleRefreshes([
    () => invalidateAndReport(utils.admin.meetings),
    () => invalidateIfPresent(utils.admin.periodSummary),
    () => invalidateIfPresent(utils.tutor?.myMeetings),
    () => invalidateIfPresent(utils.tutor?.meetingRecords),
    () => invalidateIfPresent(utils.personalSchedule?.meetings),
    () => invalidateIfPresent(utils.personalSchedule?.meetingDetail),
  ]);
}

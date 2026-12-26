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

/** Error-reporting invalidation for meeting creation across meeting and period views. */
export function invalidateAfterMeetingCreate(utils: MeetingCacheUtils) {
  return invalidateMeetingAndPeriods(utils);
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

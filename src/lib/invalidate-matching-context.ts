import {
  invalidateAndReport,
  type InvalidationTarget,
} from "./invalidate-refresh";

type MatchingContextTarget = Partial<InvalidationTarget> & {
  cancel?: (input?: undefined) => Promise<void>;
};

/** Tutor subject willingness, tutor weekly availability, and active subject/time-slot
 * catalog writes can leave staff assignment advice (`QualifiedTutorSelect`) stale on
 * a shared client. Optional chaining keeps partial test mocks and non-admin callers
 * safe while still cancelling stale reads and invalidating any mounted or cached staff
 * matching context. */
export async function invalidateAssignmentMatchingContext(
  utils: {
    admin?: { assignmentMatchingContext?: MatchingContextTarget };
  },
  reportErrors = false,
): Promise<void> {
  const target = utils.admin?.assignmentMatchingContext;
  if (!target || typeof target.invalidate !== "function") return;
  if (typeof target.cancel === "function") {
    await target.cancel();
  }
  if (reportErrors) {
    await invalidateAndReport(target as InvalidationTarget);
  } else {
    await target.invalidate();
  }
}

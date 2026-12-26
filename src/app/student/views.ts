import { tuteeViews, type TuteeView } from "~/lib/student-views";

export { tuteeViews, type TuteeView } from "~/lib/student-views";
/** Unrecognized links fall back to the overview; no URL value becomes an API input. */
export function resolveTuteeView(
  value: string | string[] | undefined | null,
): TuteeView {
  return tuteeViews.find((view) => view === value) ?? "dashboard";
}

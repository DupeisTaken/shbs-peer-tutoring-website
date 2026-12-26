import type { RecruitmentWindow } from "./recruitment";
import type { PublicSignupView } from "./public-signup-transition";

/**
 * Resolves which recruitment window fields `RecruitmentNotice` should render
 * alongside `SignupTransitionNotice` so an opening card and a preview notice do
 * not duplicate the same opening timestamp or preview link.
 */
export function resolveRecruitmentNoticeWindow<T extends RecruitmentWindow>({
  signupView,
  recruitment,
  verified = true,
}: {
  signupView: Pick<PublicSignupView, "next" | "state"> | null | undefined;
  recruitment: T | undefined;
  verified?: boolean;
}): T | undefined {
  if (signupView?.next) return undefined;
  if (signupView?.state === "currentScheduled" && verified && recruitment) {
    return {
      ...recruitment,
      opensAt: null,
      previewUrl: null,
    };
  }
  return recruitment;
}

import {
  DEMO_ACCOUNTS,
  accountForAudience,
  type CaptureCalloutSpec,
  type DemoAccountKey,
  type PreCaptureStep,
  type StepCaptureOverride,
} from "./help-capture/recipes/types";
import { PUBLIC_ACCOUNT_STEP_CAPTURE_OVERRIDES } from "./help-capture/recipes/public-account";
import { STUDENT_STEP_CAPTURE_OVERRIDES } from "./help-capture/recipes/student";
import { TUTOR_STEP_CAPTURE_OVERRIDES } from "./help-capture/recipes/tutor";
import { MANAGEMENT_STEP_CAPTURE_OVERRIDES } from "./help-capture/recipes/management";

export {
  DEMO_ACCOUNTS,
  accountForAudience,
  type CaptureCalloutSpec,
  type DemoAccountKey,
  type PreCaptureStep,
  type StepCaptureOverride,
};

/**
 * Merge recipe override slices while rejecting duplicate step keys before any
 * entry can silently overwrite an earlier slice.
 */
export function mergeCaptureOverrides(
  slices: ReadonlyArray<Readonly<Record<string, StepCaptureOverride>>>,
): Record<string, StepCaptureOverride> {
  const merged: Record<string, StepCaptureOverride> = {};
  for (const slice of slices) {
    for (const [key, override] of Object.entries(slice)) {
      if (Object.hasOwn(merged, key)) {
        throw new Error(`Duplicate help capture recipe key: ${key}`);
      }
      merged[key] = override;
    }
  }
  return merged;
}

/**
 * Reviewed, locale-independent capture overrides for every screenshot step in
 * the Help catalogue. Selectors use IDs, ARIA roles, hrefs, data attributes,
 * and structural positions so EN and ZH captures align identically.
 */
export const STEP_CAPTURE_OVERRIDES: Record<string, StepCaptureOverride> =
  mergeCaptureOverrides([
    PUBLIC_ACCOUNT_STEP_CAPTURE_OVERRIDES,
    STUDENT_STEP_CAPTURE_OVERRIDES,
    TUTOR_STEP_CAPTURE_OVERRIDES,
    MANAGEMENT_STEP_CAPTURE_OVERRIDES,
  ]);

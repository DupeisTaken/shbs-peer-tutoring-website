"use client";

import { useTranslations } from "next-intl";
import { ChoiceButton } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { FieldError } from "~/app/_components/ui/form-validation";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { AvailabilitySlotPicker } from "~/app/_components/availability-slot-picker";
import { AvailabilitySummary } from "~/app/_components/availability-summary";
import type { FieldState } from "~/lib/signup-fields";

type SlotItem = {
  id: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  label: string | null;
};

export function SignupAvailabilitySection({
  availabilityState,
  slots,
  accountSlots,
  hasAccountAvailability,
  useAccountAvailability,
  effectiveCustomSlotIds,
  visibleRemovedSlotCount,
  requiredSlotCount,
  attempted,
  availabilityInvalid,
  availabilityErrorText,
  onUseAccountAvailability,
  onChooseCustomAvailability,
  onToggleSlot,
}: {
  availabilityState: FieldState | undefined;
  slots: readonly SlotItem[];
  accountSlots: readonly SlotItem[];
  hasAccountAvailability: boolean;
  useAccountAvailability: boolean;
  effectiveCustomSlotIds: readonly string[];
  visibleRemovedSlotCount: number;
  requiredSlotCount: number;
  attempted: boolean;
  availabilityInvalid: boolean;
  availabilityErrorText: string;
  onUseAccountAvailability: () => void;
  onChooseCustomAvailability: () => void;
  onToggleSlot: (id: string) => void;
}) {
  const t = useTranslations();

  return (
    <div className="border-t border-slate-200/75 pt-7">
      <fieldset
        id="tutee-signup-availability"
        aria-describedby={
          attempted && availabilityInvalid
            ? "signup-availability-error"
            : undefined
        }
        className="min-w-0 scroll-mt-24 space-y-3 focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
      >
        <legend
          tabIndex={-1}
          className="section-title focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
        >
          {t("signupFields.labels.availability")}
          <FieldRequirement state={availabilityState} />
        </legend>
        {visibleRemovedSlotCount > 0 && (
          <InlineNotice tone="warning" announcement="status">
            {t("public.signup.help.removedUnavailableSlots", {
              count: visibleRemovedSlotCount,
            })}
          </InlineNotice>
        )}
        {availabilityState === "required" &&
          slots.length > 0 &&
          requiredSlotCount > 1 && (
            <p className="muted text-xs">
              {t("public.signup.help.multiSubjectAvailability", {
                count: requiredSlotCount,
              })}
            </p>
          )}
        {slots.length === 0 ? (
          <p className="muted mt-1">{t("public.signup.noSlots")}</p>
        ) : (
          <>
            {hasAccountAvailability && (
              <div className="space-y-2">
                <div
                  role="group"
                  aria-label={t(
                    "public.signedInSignup.availabilityChoiceLabel",
                  )}
                  className="flex flex-wrap gap-2"
                >
                  <ChoiceButton
                    selected={useAccountAvailability}
                    onClick={onUseAccountAvailability}
                  >
                    {t("public.signedInSignup.useAccountAvailability")}
                  </ChoiceButton>
                  <ChoiceButton
                    selected={!useAccountAvailability}
                    onClick={onChooseCustomAvailability}
                  >
                    {t("public.signedInSignup.chooseDifferentTimes")}
                  </ChoiceButton>
                </div>
                <p className="muted text-xs">
                  {t(
                    useAccountAvailability
                      ? "public.signedInSignup.useAccountAvailabilityHelp"
                      : "public.signedInSignup.chooseDifferentTimesHelp",
                  )}
                </p>
              </div>
            )}
            {useAccountAvailability ? (
              <div
                data-invalid={
                  attempted && availabilityInvalid ? "true" : undefined
                }
                className={`mt-2 space-y-2 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4 ${
                  attempted && availabilityInvalid
                    ? "field-group-invalid"
                    : "field-group-surface"
                }`}
              >
                <AvailabilitySummary
                  slots={accountSlots}
                  density="relaxed"
                  showLabels
                />
                <FieldError id="signup-availability-error">
                  {attempted && availabilityInvalid
                    ? availabilityErrorText
                    : null}
                </FieldError>
              </div>
            ) : (
              <div className="mt-2 space-y-1.5">
                <AvailabilitySlotPicker
                  slots={slots}
                  selectedIds={effectiveCustomSlotIds}
                  onToggle={onToggleSlot}
                  invalid={attempted && availabilityInvalid}
                />
                <FieldError id="signup-availability-error">
                  {attempted && availabilityInvalid
                    ? availabilityErrorText
                    : null}
                </FieldError>
              </div>
            )}
          </>
        )}
      </fieldset>
    </div>
  );
}

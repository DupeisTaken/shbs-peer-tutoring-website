"use client";

import {
  type ComponentPropsWithoutRef,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";
import { FieldRequirement } from "./field-requirement";
import { preservesLegacyName, type PersonNameDraft } from "~/lib/person-name";
import { isLatinPrimaryName } from "~/lib/profile-policy";
import {
  DEFAULT_NAME_FIELDS,
  hasVisibleNameFields,
  type NameFieldStates,
  type NameAccountType,
} from "~/lib/name-field-policy";
import { api } from "~/trpc/react";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { Button } from "./ui/button";
import { FieldError } from "./ui/form-validation";

const NAME_FIELD_KEYS = [
  "firstName",
  "lastName",
  "preferredName",
  "alternativeNames",
] as const;

const REQUIRED_NAME_ERROR_KEY: Record<
  keyof PersonNameDraft,
  "enterFirstName" | "enterLastName" | "enterPreferredName" | "enterAlternativeNames"
> = {
  firstName: "enterFirstName",
  lastName: "enterLastName",
  preferredName: "enterPreferredName",
  alternativeNames: "enterAlternativeNames",
};

/** Synchronous client-side check matching PersonNameFields's own required & Latin rules. */
export function hasPersonNameErrors(
  value: PersonNameDraft,
  states: NameFieldStates = DEFAULT_NAME_FIELDS,
  options?: {
    originalValue?: PersonNameDraft;
    legacyName?: string | null;
    requireLastName?: boolean;
    preserveLegacyRequiredFields?: boolean;
    showHidden?: boolean;
  },
): boolean {
  const preserved = preservesLegacyName(
    value,
    options?.originalValue,
    options?.legacyName,
  );
  return NAME_FIELD_KEYS.some((key) => {
    if (states[key] === "hidden" && !options?.showHidden) return false;
    const required =
      !(
        preserved &&
        (key === "firstName" ||
          (options?.preserveLegacyRequiredFields &&
            key !== "alternativeNames"))
      ) &&
      (states[key] === "required" ||
        (key === "lastName" && Boolean(options?.requireLastName)));
    if (required && !value[key].trim()) return true;
    const invalidLatin =
      key !== "alternativeNames" &&
      !!value[key].trim() &&
      value[key].trim() !== options?.originalValue?.[key].trim() &&
      !isLatinPrimaryName(value[key]);
    return invalidLatin;
  });
}

/** Sync native custom validity via effect so React 19 never detaches/reattaches inline refs on every render. */
function NameFieldInput({
  customValidity,
  ...props
}: ComponentPropsWithoutRef<"input"> & { customValidity: string }) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.setCustomValidity(customValidity);
  }, [customValidity]);
  return <input ref={inputRef} {...props} />;
}

/** One accessible layout for intake and profile editing; legacy names are shown without guessing a split. */
export function PersonNameFields({
  value,
  onChange,
  legacyName,
  originalValue,
  requireLastName = false,
  states = DEFAULT_NAME_FIELDS,
  showHidden = false,
  preserveLegacyRequiredFields = false,
  disabled = false,
  readOnly = false,
  showValidation = false,
}: {
  value: PersonNameDraft;
  onChange: (value: PersonNameDraft) => void;
  legacyName?: string | null;
  originalValue?: PersonNameDraft;
  requireLastName?: boolean;
  states?: NameFieldStates;
  /** Authorized staff edit retained originals, even when the participant field is hidden. */
  showHidden?: boolean;
  /** Audited application corrections may retain all unsplit Latin originals;
   * promotion readiness is checked separately. Other editors keep their policy. */
  preserveLegacyRequiredFields?: boolean;
  disabled?: boolean;
  /** Keep configured fields visible and marked required/optional while locking account-prefilled values. */
  readOnly?: boolean;
  /** Reveal missing-required and Latin-format highlights immediately after a submit attempt. */
  showValidation?: boolean;
}) {
  const t = useTranslations("personName");
  const policyText = useTranslations("profilePolicy");
  const validationText = useTranslations("formValidation");
  const [touched, setTouched] = useState<
    Partial<Record<keyof PersonNameDraft, boolean>>
  >({});
  const id = useId();
  const preserved = preservesLegacyName(value, originalValue, legacyName);
  return (
    <div className="grid min-w-0 gap-4 sm:grid-cols-2">
      {legacyName &&
        !readOnly &&
        !value.firstName &&
        (showHidden ||
          (["firstName", "lastName", "preferredName"] as const).every(
            (key) => states[key] !== "hidden",
          )) && (
          <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900 sm:col-span-2">
            {t(preserved ? "legacyPreserved" : "legacy", { name: legacyName })}
          </p>
        )}
      {NAME_FIELD_KEYS.map((key) => {
        if (states[key] === "hidden" && !showHidden) return null;
        const required =
          !(preserved && (key === "firstName" ||
            (preserveLegacyRequiredFields && key !== "alternativeNames"))) &&
          (states[key] === "required" ||
            (key === "lastName" && requireLastName));
        const missingRequired = !readOnly && required && !value[key].trim();
        const invalidLatin =
          !readOnly &&
          key !== "alternativeNames" &&
          !!value[key].trim() &&
          value[key].trim() !== originalValue?.[key].trim() &&
          !isLatinPrimaryName(value[key]);
        const showLatinError =
          (Boolean(touched[key]) || showValidation) && invalidLatin;
        const showRequiredError = showValidation && missingRequired;
        const errorMessage = showRequiredError
          ? validationText(REQUIRED_NAME_ERROR_KEY[key])
          : showLatinError
            ? policyText("latinRequired")
            : null;
        return (
          <div
            key={key}
            className={
              key === "firstName" || key === "lastName"
                ? "min-w-0"
                : "min-w-0 sm:col-span-2"
            }
          >
            <label className="label" htmlFor={`${id}-${key}`}>
              {t(key)}
              <FieldRequirement
                state={
                  states[key] === "hidden"
                    ? "hidden"
                    : required
                      ? "required"
                      : "optional"
                }
              />
            </label>
            <NameFieldInput
              customValidity={invalidLatin ? policyText("latinRequired") : ""}
              id={`${id}-${key}`}
              name={key}
              className="input min-h-11 w-full lg:min-h-10"
              value={value[key]}
              disabled={disabled}
              readOnly={readOnly}
              required={required}
              maxLength={key === "alternativeNames" ? 200 : 100}
              autoComplete={
                key === "firstName"
                  ? "given-name"
                  : key === "lastName"
                    ? "family-name"
                    : key === "preferredName"
                      ? "nickname"
                      : "off"
              }
              aria-invalid={errorMessage ? true : undefined}
              aria-describedby={`${id}-${key}-help${errorMessage ? ` ${id}-${key}-error` : ""}`}
              onBlur={() =>
                setTouched((previous) => ({ ...previous, [key]: true }))
              }
              onChange={(event) =>
                onChange({ ...value, [key]: event.target.value })
              }
            />
            <FieldError id={`${id}-${key}-error`}>{errorMessage}</FieldError>
            <p className="muted mt-1 text-xs" id={`${id}-${key}-help`}>
              {t(`${key}Help`)}
              {states[key] === "hidden" && showHidden && (
                <> {t("hiddenRetained")}</>
              )}
            </p>
          </div>
        );
      })}
    </div>
  );
}

/** Unknown policy stays non-editable; cached visibility is retained through read recovery. */
export function useNameFieldPresentation() {
  const [ready, setReady] = useState(false);
  const [states, setStates] = useState<NameFieldStates>();
  const observe = useCallback((available: boolean, known?: NameFieldStates) => {
    setReady(available);
    if (known)
      setStates((previous) =>
        JSON.stringify(previous) === JSON.stringify(known) ? previous : known,
      );
  }, []);
  return {
    ready,
    states,
    hasFields: !!states && hasVisibleNameFields(states),
    hasLatinFields: !!states && hasVisibleNameFields(states, true),
    observe,
  };
}

/** Intake chooses its registration type; a shared profile resolves its current owner's role on the server. */
export function ConfiguredPersonNameFields({
  accountType,
  profileTarget,
  management = false,
  onPolicyAvailabilityChange,
  ...props
}: Omit<
  React.ComponentProps<typeof PersonNameFields>,
  "states" | "showHidden" | "requireLastName"
> & {
  accountType?: NameAccountType;
  profileTarget?: { userId?: string; tutorId?: string; tuteeId?: string };
  management?: boolean;
  onPolicyAvailabilityChange?: (
    available: boolean,
    states?: NameFieldStates,
  ) => void;
}) {
  const t = useTranslations("nameFields");
  const intake = api.program.nameFieldPolicy.useQuery(undefined, {
    enabled: !!accountType,
  });
  const profile = api.program.nameFieldsForProfile.useQuery(
    profileTarget ?? {},
    { enabled: !accountType },
  );
  const states = accountType
    ? intake.data?.policies[accountType]
    : profile.data?.states;
  const error = accountType ? intake.error : profile.error;
  const available = !!states && !error;
  useEffect(() => {
    onPolicyAvailabilityChange?.(available, states);
  }, [available, states, onPolicyAvailabilityChange]);
  const refresh = () => (accountType ? intake.refetch() : profile.refetch());
  return (
    <div className="space-y-3">
      {error && (
        <StatePanel
          kind="error"
          title={t("loadFailed")}
          action={
            <Button onClick={() => void refresh()}>{t("refresh")}</Button>
          }
        />
      )}
      {states &&
        !accountType &&
        !management &&
        !hasVisibleNameFields(states) && (
          <InlineNotice>{t("hiddenProfileHelp")}</InlineNotice>
        )}
      {states ? (
        <PersonNameFields
          {...props}
          states={states}
          showHidden={management}
          disabled={!available || props.disabled}
        />
      ) : (
        !error && <StatePanel kind="loading" title={t("loading")} />
      )}
    </div>
  );
}

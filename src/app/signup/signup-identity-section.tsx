"use client";

import { useRef, type Ref, type SetStateAction } from "react";
import { useTranslations } from "next-intl";
import { ChoiceButton } from "~/app/_components/ui/button";
import { WarningIcon } from "~/app/_components/icons";
import { FormSection, InlineNotice } from "~/app/_components/ui/patterns";
import { FieldError } from "~/app/_components/ui/form-validation";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  type useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { OfferedGradeSelect } from "~/app/_components/profile-policy";
import {
  SignedInPrefilledNameFields,
  SignedInSignupNotice,
} from "~/app/_components/signed-in-signup-notice";
import { ContactMethodIcon } from "~/app/_components/contact-method-icon";
import type { PersonNameDraft } from "~/lib/person-name";
import type { FieldSettings } from "~/lib/signup-fields";
import {
  applyConfiguredContactMethod,
  detectConfiguredContactMethod,
  type BuiltinContactMethodId,
  type ResolvedContactMethod,
} from "~/lib/signup-contact-config";
import { SignupEmailField } from "./signup-email-field";

type SignedInStudentAccount = {
  name: string;
  firstName?: string | null;
  lastName?: string | null;
  preferredName?: string | null;
  alternativeNames?: string | null;
  legacyName?: string | null;
  email: string;
  role: string;
};

export function SignupIdentitySection({
  isSignedInReady,
  signedInAccount,
  submitting,
  working,
  readOnly,
  attempted,
  fields,
  offeredGrades,
  names,
  onNamesChange,
  observeNamePolicy,
  gradeLevel,
  onGradeLevelChange,
  gradeInvalid,
  email,
  onEmailChange,
  emailInputRef,
  emailInvalid,
  phone,
  onPhoneChange,
  phoneInvalid,
  phoneNeededByContact,
  phoneSamplePlaceholder,
  preferredContact,
  onPreferredContactChange,
  preferredContactInvalid,
  preferredContactNeedsNumberInline,
  contactMethodOptions,
  builtinContactLabels,
  selectedContactMethod,
  selectedContactOption,
  defaultContactSamplePlaceholder,
  onOtherContactSelectedChange,
  onMarkDraftEntered,
}: {
  isSignedInReady: boolean;
  signedInAccount: SignedInStudentAccount | null;
  submitting: boolean;
  working: boolean;
  readOnly: boolean;
  attempted: boolean;
  fields: FieldSettings;
  offeredGrades: number[];
  names: PersonNameDraft;
  onNamesChange: (next: PersonNameDraft) => void;
  observeNamePolicy: ReturnType<typeof useNameFieldPresentation>["observe"];
  gradeLevel: string;
  onGradeLevelChange: (next: string) => void;
  gradeInvalid: boolean;
  email: string;
  onEmailChange: (next: string) => void;
  emailInputRef?: Ref<HTMLInputElement>;
  emailInvalid: boolean;
  phone: string;
  onPhoneChange: (next: string) => void;
  phoneInvalid: boolean;
  phoneNeededByContact: boolean;
  phoneSamplePlaceholder: string;
  preferredContact: string;
  onPreferredContactChange: (next: SetStateAction<string>) => void;
  preferredContactInvalid: boolean;
  preferredContactNeedsNumberInline: boolean;
  contactMethodOptions: readonly ResolvedContactMethod[];
  builtinContactLabels: Record<BuiltinContactMethodId, string>;
  selectedContactMethod: string | null;
  selectedContactOption: ResolvedContactMethod | null;
  defaultContactSamplePlaceholder: string;
  onOtherContactSelectedChange: (selected: boolean) => void;
  onMarkDraftEntered: () => void;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const preferredContactRef = useRef<HTMLInputElement>(null);

  return (
    <FormSection
      id="tutee-signup-identity"
      title={t("signupSections.identityTitle")}
    >
      {isSignedInReady && signedInAccount && (
        <>
          <SignedInSignupNotice
            name={signedInAccount.name}
            email={signedInAccount.email}
            returnTo="/tutee-signup"
            disabled={submitting || working}
          />
          {signedInAccount.role === "VIEWER" && (
            <InlineNotice tone="info" announcement="status">
              {t("public.signedInSignup.viewerToTuteeNote")}
            </InlineNotice>
          )}
        </>
      )}
      <div className="space-y-4">
        {isSignedInReady && signedInAccount ? (
          <SignedInPrefilledNameFields
            accountType="STUDENT"
            account={signedInAccount}
          />
        ) : (
          <PersonNameFields
            onPolicyAvailabilityChange={observeNamePolicy}
            accountType="STUDENT"
            value={names}
            onChange={onNamesChange}
            showValidation={attempted}
          />
        )}
        <div
          className={
            fields.gradeLevel !== "hidden"
              ? "grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] [&_.label]:min-h-11 [&_.label]:content-center lg:[&_.label]:min-h-0"
              : "min-w-0"
          }
        >
          {fields.gradeLevel !== "hidden" && (
            <div className="min-w-0">
              <label className="block space-y-1">
                <span className="label">
                  {t("public.signup.fields.gradeLevel")}
                  <FieldRequirement state={fields.gradeLevel} />
                </span>
                <OfferedGradeSelect
                  required={fields.gradeLevel === "required"}
                  invalid={attempted && gradeInvalid}
                  describedBy={
                    attempted && gradeInvalid ? "signup-grade-error" : undefined
                  }
                  value={gradeLevel}
                  onChange={onGradeLevelChange}
                  offeredGrades={offeredGrades}
                />
              </label>
              <FieldError id="signup-grade-error">
                {attempted && gradeInvalid
                  ? validationText("selectGrade")
                  : null}
              </FieldError>
            </div>
          )}
          <SignupEmailField
            value={
              isSignedInReady && signedInAccount ? signedInAccount.email : email
            }
            onChange={onEmailChange}
            disabled={readOnly}
            readOnly={isSignedInReady}
            inputRef={emailInputRef}
            invalid={!isSignedInReady && attempted && emailInvalid}
            errorMessage={
              !isSignedInReady && attempted && emailInvalid
                ? validationText("enterValidEmail")
                : undefined
            }
          />
        </div>
      </div>

      {/* Flush reach-methods group keeps every form input on one vertical rail. */}
      {(fields.preferredContact !== "hidden" || fields.phone !== "hidden") && (
        <div className="space-y-4">
          {fields.preferredContact !== "hidden" && (
            <div className="space-y-1.5">
              <p id="signup-contact-methods-label" className="label">
                {t("public.signup.contactMethodLabel")}
                <FieldRequirement state="optional" />
              </p>
              <div
                role="group"
                aria-labelledby="signup-contact-methods-label"
                className="grid grid-cols-2 gap-2 sm:grid-cols-4"
              >
                {contactMethodOptions.map((option) => (
                  <ChoiceButton
                    key={option.id}
                    size="standard"
                    selected={selectedContactMethod === option.id}
                    className="aria-pressed:ring-focus-ring/25 aria-pressed:hover:border-focus-ring aria-pressed:hover:bg-accent-50 aria-pressed:hover:text-accent-800 w-full gap-2 px-3 py-2 text-sm transition-colors hover:border-slate-400 hover:bg-slate-50 hover:text-slate-900 aria-pressed:ring-1 motion-reduce:transition-none"
                    onClick={() => {
                      onMarkDraftEntered();
                      onOtherContactSelectedChange(option.isOther);
                      onPreferredContactChange((current) =>
                        applyConfiguredContactMethod(
                          current,
                          option,
                          contactMethodOptions,
                        ),
                      );
                      if (option.isOther) {
                        preferredContactRef.current?.focus();
                      }
                    }}
                  >
                    <ContactMethodIcon
                      method={option.id}
                      requiresPhone={option.requiresPhone}
                      className="h-[15px] w-[15px] shrink-0"
                    />
                    <span className="min-w-0 leading-snug break-words">
                      {option.label}
                    </span>
                  </ChoiceButton>
                ))}
              </div>
            </div>
          )}

          {fields.phone !== "hidden" && (
            <div className="min-w-0">
              <label className="block space-y-1">
                <span className="label">
                  {t("public.signup.fields.phone")}
                  <FieldRequirement
                    state={phoneNeededByContact ? "required" : fields.phone}
                  />
                </span>
                <input
                  type="tel"
                  autoComplete="tel"
                  maxLength={40}
                  className="input min-h-11 tabular-nums lg:min-h-10"
                  placeholder={phoneSamplePlaceholder}
                  required={fields.phone === "required" || phoneNeededByContact}
                  aria-invalid={attempted && phoneInvalid ? true : undefined}
                  aria-describedby={
                    attempted && phoneInvalid
                      ? phoneNeededByContact
                        ? "signup-phone-error"
                        : "signup-phone-help signup-phone-error"
                      : "signup-phone-help"
                  }
                  value={phone}
                  onChange={(e) => onPhoneChange(e.target.value)}
                />
              </label>
              {!(attempted && phoneInvalid && phoneNeededByContact) && (
                <span
                  id="signup-phone-help"
                  className={
                    phoneNeededByContact
                      ? "mt-1.5 flex items-start gap-1.5 border-l-2 border-amber-500 pl-2.5 text-xs font-medium text-amber-900"
                      : "muted mt-1.5 block text-xs"
                  }
                >
                  {phoneNeededByContact && (
                    <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                  )}
                  <span className="min-w-0">
                    {t(
                      phoneNeededByContact
                        ? "public.signup.help.phoneNeededForContact"
                        : "public.signup.help.phone",
                    )}
                  </span>
                </span>
              )}
              <FieldError id="signup-phone-error">
                {attempted && phoneInvalid
                  ? validationText(
                      phoneNeededByContact
                        ? "enterPhoneForContact"
                        : "requiredField",
                    )
                  : null}
              </FieldError>
            </div>
          )}

          {fields.preferredContact !== "hidden" && (
            <div className="min-w-0">
              <label className="block space-y-1">
                <span className="label">
                  {t("signupFields.labels.preferredContact")}
                  <FieldRequirement state={fields.preferredContact} />
                </span>
                <input
                  ref={preferredContactRef}
                  className="input min-h-11 lg:min-h-10"
                  maxLength={200}
                  value={preferredContact}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (next.trim()) {
                      const detected = detectConfiguredContactMethod(
                        next,
                        contactMethodOptions,
                        builtinContactLabels,
                      );
                      if (detected && detected !== "other") {
                        onOtherContactSelectedChange(false);
                      }
                    }
                    onPreferredContactChange(next);
                  }}
                  placeholder={
                    selectedContactOption &&
                    selectedContactOption.sample.length > 0
                      ? selectedContactOption.sample
                      : defaultContactSamplePlaceholder
                  }
                  required={fields.preferredContact === "required"}
                  aria-invalid={
                    attempted && preferredContactInvalid ? true : undefined
                  }
                  aria-describedby={
                    attempted && preferredContactInvalid
                      ? preferredContactNeedsNumberInline
                        ? "signup-preferred-contact-error"
                        : "signup-preferred-contact-help signup-preferred-contact-error"
                      : "signup-preferred-contact-help"
                  }
                />
              </label>
              {!(
                attempted &&
                preferredContactInvalid &&
                preferredContactNeedsNumberInline
              ) && (
                <span
                  id="signup-preferred-contact-help"
                  className={
                    preferredContactNeedsNumberInline
                      ? "mt-1.5 flex items-start gap-1.5 border-l-2 border-amber-500 pl-2.5 text-xs font-medium text-amber-900"
                      : "muted mt-1.5 block text-xs"
                  }
                >
                  {preferredContactNeedsNumberInline && (
                    <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                  )}
                  <span className="min-w-0">
                    {preferredContactNeedsNumberInline
                      ? validationText("includePhoneInContact")
                      : t("public.signup.help.preferredContact")}
                  </span>
                </span>
              )}
              <FieldError id="signup-preferred-contact-error">
                {attempted && preferredContactInvalid
                  ? validationText(
                      preferredContactNeedsNumberInline
                        ? "includePhoneInContact"
                        : "requiredField",
                    )
                  : null}
              </FieldError>
            </div>
          )}
        </div>
      )}
    </FormSection>
  );
}

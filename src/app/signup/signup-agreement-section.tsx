"use client";

import { useTranslations } from "next-intl";
import { FormSection } from "~/app/_components/ui/patterns";
import { FieldError } from "~/app/_components/ui/form-validation";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { PolicyAgreement } from "~/app/_components/policy-agreement";
import type { FieldState } from "~/lib/signup-fields";

export function SignupAgreementSection({
  appTitle,
  policyData,
  agreed,
  agreedInvalid,
  onAgreedChange,
  signatureState,
  signatureName,
  onSignatureNameChange,
  signatureInvalid,
  attempted,
}: {
  appTitle: string;
  policyData:
    | { title: string; body: string; revision: string; locale?: string }
    | null
    | undefined;
  agreed: boolean;
  agreedInvalid: boolean;
  onAgreedChange: (agreed: boolean) => void;
  signatureState: FieldState | undefined;
  signatureName: string;
  onSignatureNameChange: (value: string) => void;
  signatureInvalid: boolean;
  attempted: boolean;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");

  return (
    <div className="border-t border-slate-200/75 pt-7">
      <FormSection
        id="tutee-signup-agreement"
        title={t("signupSections.agreementTitle")}
      >
        <PolicyAgreement
          key={policyData?.revision}
          messageKey="public.signup.agree"
          appTitle={appTitle}
          policy={policyData}
          checked={agreed}
          invalid={attempted && agreedInvalid}
          errorMessage={
            attempted && agreedInvalid
              ? validationText("agreePolicy")
              : undefined
          }
          onChange={onAgreedChange}
        />
        {signatureState !== "hidden" && (
          <div>
            <label className="block space-y-1">
              <span className="label">
                {t("signupFields.labels.signatureName")}
                <FieldRequirement state={signatureState} />
              </span>
              <input
                className="input min-h-11 lg:min-h-10"
                value={signatureName}
                onChange={(e) => onSignatureNameChange(e.target.value)}
                placeholder={t("public.signup.placeholders.signature")}
                required={signatureState === "required"}
                aria-invalid={
                  attempted && signatureInvalid ? true : undefined
                }
                aria-describedby={
                  attempted && signatureInvalid
                    ? "signup-signature-error"
                    : undefined
                }
              />
            </label>
            <FieldError id="signup-signature-error">
              {attempted && signatureInvalid
                ? validationText("enterSignature")
                : null}
            </FieldError>
          </div>
        )}
      </FormSection>
    </div>
  );
}

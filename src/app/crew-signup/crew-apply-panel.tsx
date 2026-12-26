"use client";

import type { RefObject } from "react";
import { useTranslations } from "next-intl";
import { Button } from "~/app/_components/ui/button";
import { FormActions, FormSection } from "~/app/_components/ui/patterns";
import { FieldError } from "~/app/_components/ui/form-validation";
import { FormPositionBar } from "~/app/_components/ui/form-position-bar";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  type useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { FieldRequirement } from "~/app/_components/field-requirement";
import {
  ProfilePolicyHint,
  OfferedGradeSelect,
} from "~/app/_components/profile-policy";
import type { PersonNameDraft } from "~/lib/person-name";

export type CrewSignupMode = "new" | "existing";

export function CrewApplyPanel({
  mode,
  onModeChange,
  formRef,
  busy,
  policyBlocked,
  detailsAttempted,
  names,
  onNamesChange,
  observeNamePolicy,
  hasLatinFields,
  email,
  onEmailChange,
  emailInvalid,
  grade,
  onGradeChange,
  gradeInvalid,
  offeredGrades,
  contact,
  onContactChange,
  message,
  onMessageChange,
  onSubmit,
}: {
  mode: CrewSignupMode;
  onModeChange: (nextMode: CrewSignupMode) => void;
  formRef: RefObject<HTMLFormElement | null>;
  busy: boolean;
  policyBlocked: boolean;
  detailsAttempted: boolean;
  names: PersonNameDraft;
  onNamesChange: (next: PersonNameDraft) => void;
  observeNamePolicy: ReturnType<typeof useNameFieldPresentation>["observe"];
  hasLatinFields: boolean;
  email: string;
  onEmailChange: (value: string) => void;
  emailInvalid: boolean;
  grade: string;
  onGradeChange: (value: string) => void;
  gradeInvalid: boolean;
  offeredGrades: number[];
  contact: string;
  onContactChange: (value: string) => void;
  message: string;
  onMessageChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const t = useTranslations("public.crewSignup");
  const shared = useTranslations();
  const validationText = useTranslations("formValidation");

  return (
    <fieldset disabled={busy} className="min-w-0">
      <SectionTabs<CrewSignupMode>
        label={t("modeLabel")}
        value={mode}
        onChange={onModeChange}
        items={[
          { value: "new", label: t("newApplication") },
          { value: "existing", label: t("checkApplication") },
        ]}
      >
        <form
          ref={formRef}
          noValidate
          className="relative space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {mode === "existing" && <p className="muted">{t("lookupHint")}</p>}
          {mode === "new" && (
            <FormPositionBar
              formRef={formRef}
              marginOffsetClass="me-13"
              sections={[
                {
                  id: "crew-signup-identity",
                  label: shared("signupSections.identityTitle"),
                },
                {
                  id: "crew-signup-application",
                  label: shared("signupSections.applicationTitle"),
                },
              ]}
            />
          )}
          <FormSection
            id="crew-signup-identity"
            title={shared("signupSections.identityTitle")}
            busy={busy}
          >
            {mode === "new" && (
              <>
                <PersonNameFields
                  onPolicyAvailabilityChange={observeNamePolicy}
                  accountType="CREW"
                  value={names}
                  onChange={onNamesChange}
                  showValidation={detailsAttempted}
                />
                {hasLatinFields && <ProfilePolicyHint />}
              </>
            )}
            <div>
              <label className="label" htmlFor="crew-email">
                {t("fields.email")}
                <FieldRequirement state="required" />
              </label>
              <input
                id="crew-email"
                type="email"
                autoComplete="email"
                spellCheck={false}
                required
                maxLength={254}
                aria-invalid={
                  detailsAttempted && emailInvalid ? true : undefined
                }
                aria-describedby={
                  detailsAttempted && emailInvalid
                    ? "crew-email-error"
                    : undefined
                }
                value={email}
                onChange={(event) => onEmailChange(event.target.value)}
                className="input w-full"
              />
              <FieldError id="crew-email-error">
                {detailsAttempted && emailInvalid
                  ? validationText("enterValidEmail")
                  : null}
              </FieldError>
            </div>
            {mode === "new" && (
              <>
                <div>
                  <label className="label" htmlFor="crew-grade">
                    {t("fields.grade")}
                    <FieldRequirement state="optional" />
                  </label>
                  <OfferedGradeSelect
                    id="crew-grade"
                    invalid={detailsAttempted && gradeInvalid}
                    describedBy={
                      detailsAttempted && gradeInvalid
                        ? "crew-grade-error"
                        : undefined
                    }
                    value={grade}
                    onChange={onGradeChange}
                    offeredGrades={offeredGrades}
                  />
                  <FieldError id="crew-grade-error">
                    {detailsAttempted && gradeInvalid
                      ? validationText("selectGrade")
                      : null}
                  </FieldError>
                </div>
                <div>
                  <label className="label" htmlFor="crew-contact">
                    {t("fields.contact")}
                    <FieldRequirement state="optional" />
                  </label>
                  <input
                    id="crew-contact"
                    value={contact}
                    maxLength={200}
                    onChange={(event) => onContactChange(event.target.value)}
                    className="input w-full"
                  />
                </div>
              </>
            )}
          </FormSection>
          {mode === "new" && (
            <FormSection
              id="crew-signup-application"
              title={shared("signupSections.applicationTitle")}
              busy={busy}
            >
              <div>
                <label className="label" htmlFor="crew-message">
                  {t("fields.message")}
                  <FieldRequirement state="optional" />
                </label>
                <textarea
                  id="crew-message"
                  rows={3}
                  value={message}
                  maxLength={1000}
                  onChange={(event) => onMessageChange(event.target.value)}
                  className="textarea w-full"
                />
              </div>
            </FormSection>
          )}
          <FormActions>
            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={policyBlocked || busy}
            >
              {busy
                ? t("submitting")
                : mode === "new"
                  ? t("submit")
                  : t("sendCode")}
            </Button>
          </FormActions>
        </form>
      </SectionTabs>
    </fieldset>
  );
}

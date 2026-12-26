"use client";

import { useTranslations } from "next-intl";
import { FormSection, InlineNotice } from "~/app/_components/ui/patterns";
import { FieldError } from "~/app/_components/ui/form-validation";
import { FieldRequirement } from "~/app/_components/field-requirement";
import type { FieldSettings } from "~/lib/signup-fields";

export function SignupSubjectsSection({
  courses,
  fields,
  firstChoiceId,
  onFirstChoiceChange,
  secondChoiceId,
  onSecondChoiceChange,
  attempted,
  firstChoiceInvalid,
  secondChoiceInvalid,
  removedSubjectCount,
}: {
  courses: readonly { id: string; name: string }[];
  fields: FieldSettings;
  firstChoiceId: string;
  onFirstChoiceChange: (next: string) => void;
  secondChoiceId: string;
  onSecondChoiceChange: (next: string) => void;
  attempted: boolean;
  firstChoiceInvalid: boolean;
  secondChoiceInvalid: boolean;
  removedSubjectCount: number;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");

  return (
    <div className="border-t border-slate-200/75 pt-7">
      <FormSection
        id="tutee-signup-subjects"
        title={t("signupSections.subjectsTitle")}
      >
        {removedSubjectCount > 0 && (
          <InlineNotice tone="warning" announcement="status">
            {t("public.signup.help.removedUnavailableSubjects", {
              count: removedSubjectCount,
            })}
          </InlineNotice>
        )}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="min-w-0">
            <label className="block space-y-1">
              <span className="label">
                {t("public.signup.fields.firstChoice")}
                <FieldRequirement state="required" />
              </span>
              <select
                className="select min-h-11 lg:min-h-10"
                value={firstChoiceId}
                aria-invalid={
                  attempted && firstChoiceInvalid ? true : undefined
                }
                aria-describedby={
                  attempted && firstChoiceInvalid
                    ? "signup-first-choice-error"
                    : undefined
                }
                onChange={(e) => onFirstChoiceChange(e.target.value)}
                required
              >
                <option value="">
                  {t("public.signup.placeholders.selectCourse")}
                </option>
                {courses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <FieldError id="signup-first-choice-error">
              {attempted && firstChoiceInvalid
                ? validationText("selectSubject")
                : null}
            </FieldError>
          </div>
          {fields.secondSubject !== "hidden" && (
            <div className="min-w-0">
              <label className="block space-y-1">
                <span className="label">
                  {t("signupFields.labels.secondSubject")}
                  <FieldRequirement state={fields.secondSubject} />
                </span>
                <select
                  className="select min-h-11 lg:min-h-10"
                  required={fields.secondSubject === "required"}
                  aria-invalid={
                    attempted && secondChoiceInvalid ? true : undefined
                  }
                  aria-describedby={
                    attempted && secondChoiceInvalid
                      ? "signup-second-choice-error"
                      : undefined
                  }
                  value={secondChoiceId}
                  onChange={(e) => onSecondChoiceChange(e.target.value)}
                >
                  <option value="">{t("public.signup.options.none")}</option>
                  {courses
                    .filter((c) => c.id !== firstChoiceId)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </label>
              <FieldError id="signup-second-choice-error">
                {attempted && secondChoiceInvalid
                  ? validationText("selectSubject")
                  : null}
              </FieldError>
            </div>
          )}
        </div>
      </FormSection>
    </div>
  );
}

"use client";

import { useTranslations } from "next-intl";
import { FormSection, InlineNotice } from "~/app/_components/ui/patterns";
import { FieldError } from "~/app/_components/ui/form-validation";
import { FieldRequirement } from "~/app/_components/field-requirement";
import {
  fieldMissing,
  subjectFieldKey,
  normalizeTutorSubject,
  missingTutorSubject,
  changeTutorSubjectRow,
  type FieldSettings,
} from "~/lib/signup-fields";

export type CourseRow = {
  subjectId: string;
  taken: boolean | undefined;
  grade: string;
  hasApScore: boolean | undefined;
  apScore: string;
  selfStudied: boolean | undefined;
  selfStudyNote: string;
};

export const emptyRow: CourseRow = {
  subjectId: "",
  taken: undefined,
  grade: "",
  hasApScore: undefined,
  apScore: "",
  selfStudied: undefined,
  selfStudyNote: "",
};

export type TutorCourseOption = {
  id: string;
  name: string;
  level?: { name: string; apScored: boolean } | null;
};

export function TutorSubjectPicker({
  rows,
  courses,
  fields,
  chosen,
  readOnly,
  attempted,
  removedSubjectCount,
  onSelectSubject,
  onPatchRow,
}: {
  rows: readonly CourseRow[];
  courses: readonly TutorCourseOption[];
  fields: FieldSettings;
  chosen: readonly string[];
  readOnly: boolean;
  attempted: boolean;
  removedSubjectCount: number;
  onSelectSubject: (index: number, subjectId: string) => void;
  onPatchRow: (index: number, patch: Partial<CourseRow>) => void;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");

  return (
    <FormSection
      id="tutor-signup-subjects"
      title={t("signupSections.subjectsTitle")}
    >
      <div>
        {removedSubjectCount > 0 && (
          <div className="mb-3">
            <InlineNotice tone="warning" announcement="status">
              {t("public.signup.help.removedUnavailableSubjects", {
                count: removedSubjectCount,
              })}
            </InlineNotice>
          </div>
        )}
        <p className="muted mb-2">{t("public.tutorSignup.coursesHelp")}</p>
        <div className="space-y-3">
          {rows.map((row, i) => {
            if (fields[subjectFieldKey(i)] === "hidden") return null;
            const usedElsewhere = rows
              .filter(
                (_, idx) =>
                  idx !== i && fields[subjectFieldKey(idx)] !== "hidden",
              )
              .map((r) => r.subjectId);
            const selected = courses.find((c) => c.id === row.subjectId);
            // Preview includes conditional AP questions without requiring a subject selection.
            const isAp = readOnly || (selected?.level?.apScored ?? false);
            const subjectMissing =
              fieldMissing(fields, subjectFieldKey(i), row.subjectId) ||
              (i === 0 && chosen.length === 0);
            const subjectDuplicated =
              Boolean(row.subjectId) && usedElsewhere.includes(row.subjectId);
            const rowMissingFields = row.subjectId
              ? new Set(
                  missingTutorSubject(
                    normalizeTutorSubject(row, fields, isAp),
                    fields,
                    isAp,
                  ),
                )
              : new Set<string>();
            const rowHasError =
              attempted &&
              (subjectMissing ||
                subjectDuplicated ||
                rowMissingFields.size > 0);
            return (
              <fieldset
                key={i}
                className={`min-w-0 space-y-3 rounded-lg border p-3 transition-colors ${
                  rowHasError
                    ? "border-red-400 bg-red-50/30"
                    : "border-slate-200"
                }`}
              >
                <legend className="sr-only">
                  {selected
                    ? `${t(`signupFields.labels.${subjectFieldKey(i)}`)} — ${selected.name}`
                    : t(`signupFields.labels.${subjectFieldKey(i)}`)}
                </legend>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-end gap-2">
                    <label className="min-w-0 flex-1 space-y-1">
                      <span className="label">
                        {t(`signupFields.labels.${subjectFieldKey(i)}`)}
                        <FieldRequirement state={fields[subjectFieldKey(i)]} />
                      </span>
                      <select
                        className="select min-h-11 w-full max-w-full min-w-0 lg:min-h-10"
                        aria-invalid={
                          attempted && (subjectMissing || subjectDuplicated)
                            ? true
                            : undefined
                        }
                        aria-describedby={
                          [
                            selected ? `tutor-subject-${i}` : null,
                            attempted && (subjectMissing || subjectDuplicated)
                              ? `tutor-subject-${i}-error`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" ") || undefined
                        }
                        required={fields[subjectFieldKey(i)] === "required"}
                        value={row.subjectId}
                        onChange={(e) => onSelectSubject(i, e.target.value)}
                      >
                        <option value="">
                          {t("public.tutorSignup.placeholders.selectCourse")}
                        </option>
                        {courses
                          .filter(
                            (c) =>
                              c.id === row.subjectId ||
                              !usedElsewhere.includes(c.id),
                          )
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                              {c.level ? ` (${c.level.name})` : ""}
                            </option>
                          ))}
                      </select>
                    </label>
                    {selected?.level && (
                      <span className="badge-slate mb-2">
                        {selected.level.name}
                      </span>
                    )}
                  </div>
                  <FieldError id={`tutor-subject-${i}-error`}>
                    {attempted && subjectDuplicated
                      ? validationText("duplicateSubject")
                      : attempted && subjectMissing
                        ? validationText("selectSubject")
                        : null}
                  </FieldError>
                  {/* Native selects cannot wrap a long selected label; keep the complete name readable. */}
                  {selected && (
                    <p
                      id={`tutor-subject-${i}`}
                      className="muted w-full min-w-0 text-xs break-words"
                    >
                      {selected.name}
                    </p>
                  )}
                </div>

                {/* Required flags ask for an answer, never require a positive qualification. */}
                {(readOnly || row.subjectId) && (
                  <div className="flex flex-wrap items-start gap-3">
                    {(["taken", "hasApScore", "selfStudied"] as const).map(
                      (key) => {
                        if (
                          fields[key] === "hidden" ||
                          (key === "hasApScore" && !isAp)
                        )
                          return null;
                        const qualMissing =
                          attempted && rowMissingFields.has(key);
                        if (fields[key] === "required") {
                          return (
                            <div key={key} className="min-w-0">
                              <label className="flex min-h-11 flex-wrap items-center gap-2 text-sm">
                                <span>
                                  {t(`public.tutorSignup.qual.${key}`)}
                                  <FieldRequirement state={fields[key]} />
                                </span>
                                <select
                                  className="select min-h-11 lg:min-h-10"
                                  required
                                  aria-label={t(
                                    `public.tutorSignup.qual.${key}`,
                                  )}
                                  aria-invalid={qualMissing ? true : undefined}
                                  aria-describedby={
                                    qualMissing
                                      ? `tutor-subject-${i}-${key}-error`
                                      : undefined
                                  }
                                  value={
                                    row[key] == null ? "" : String(row[key])
                                  }
                                  onChange={(e) =>
                                    onPatchRow(i, {
                                      [key]:
                                        e.target.value === ""
                                          ? undefined
                                          : e.target.value === "true",
                                    })
                                  }
                                >
                                  <option value="">
                                    {t("signupFields.answer")}
                                  </option>
                                  <option value="true">
                                    {t("signupFields.yes")}
                                  </option>
                                  <option value="false">
                                    {t("signupFields.no")}
                                  </option>
                                </select>
                              </label>
                              <FieldError
                                id={`tutor-subject-${i}-${key}-error`}
                              >
                                {qualMissing
                                  ? validationText("selectOption")
                                  : null}
                              </FieldError>
                            </div>
                          );
                        }
                        return (
                          <label
                            key={key}
                            className="flex min-h-11 flex-wrap items-center gap-2 text-sm"
                          >
                            <span>
                              {t(`public.tutorSignup.qual.${key}`)}
                              <FieldRequirement state={fields[key]} />
                            </span>
                            <input
                              type="checkbox"
                              checked={row[key] ?? false}
                              onChange={(e) =>
                                onPatchRow(i, { [key]: e.target.checked })
                              }
                            />
                          </label>
                        );
                      },
                    )}
                  </div>
                )}

                {/* Detail boxes — each appears only when its tick is set. */}
                {(readOnly || row.subjectId) &&
                  fields.taken !== "hidden" &&
                  fields.grade !== "hidden" &&
                  (readOnly || row.taken) && (
                    <div>
                      <label className="block space-y-1">
                        <span className="label">
                          {t("public.tutorSignup.fields.grade")}
                          <FieldRequirement state={fields.grade} />
                        </span>
                        <input
                          className="input min-h-11 w-full lg:min-h-10"
                          required={fields.grade === "required"}
                          aria-invalid={
                            attempted && rowMissingFields.has("grade")
                              ? true
                              : undefined
                          }
                          aria-describedby={
                            attempted && rowMissingFields.has("grade")
                              ? `tutor-subject-${i}-grade-error`
                              : undefined
                          }
                          value={row.grade}
                          onChange={(e) =>
                            onPatchRow(i, { grade: e.target.value })
                          }
                          placeholder={t(
                            "public.tutorSignup.placeholders.grade",
                          )}
                        />
                      </label>
                      <FieldError id={`tutor-subject-${i}-grade-error`}>
                        {attempted && rowMissingFields.has("grade")
                          ? validationText("requiredField")
                          : null}
                      </FieldError>
                    </div>
                  )}

                {(readOnly || row.subjectId) &&
                  isAp &&
                  fields.hasApScore !== "hidden" &&
                  fields.apScore !== "hidden" &&
                  (readOnly || row.hasApScore) && (
                    <div>
                      <label className="block space-y-1">
                        <span className="label">
                          {t("public.tutorSignup.fields.apScore")}
                          <FieldRequirement state={fields.apScore} />
                        </span>
                        <input
                          className="input min-h-11 w-full lg:min-h-10"
                          required={fields.apScore === "required"}
                          aria-invalid={
                            attempted && rowMissingFields.has("apScore")
                              ? true
                              : undefined
                          }
                          aria-describedby={
                            attempted && rowMissingFields.has("apScore")
                              ? `tutor-subject-${i}-ap-error`
                              : undefined
                          }
                          value={row.apScore}
                          onChange={(e) =>
                            onPatchRow(i, { apScore: e.target.value })
                          }
                          placeholder={t(
                            "public.tutorSignup.placeholders.apScore",
                          )}
                        />
                      </label>
                      <FieldError id={`tutor-subject-${i}-ap-error`}>
                        {attempted && rowMissingFields.has("apScore")
                          ? validationText("requiredField")
                          : null}
                      </FieldError>
                    </div>
                  )}

                {(readOnly || row.subjectId) &&
                  fields.selfStudied !== "hidden" &&
                  fields.selfStudyNote !== "hidden" &&
                  (readOnly || row.selfStudied) && (
                    <div>
                      <label className="block space-y-1">
                        <span className="label">
                          {t("public.tutorSignup.fields.selfStudyNote")}
                          <FieldRequirement state={fields.selfStudyNote} />
                        </span>
                        <textarea
                          className="textarea w-full"
                          rows={2}
                          required={fields.selfStudyNote === "required"}
                          aria-invalid={
                            attempted && rowMissingFields.has("selfStudyNote")
                              ? true
                              : undefined
                          }
                          aria-describedby={
                            attempted && rowMissingFields.has("selfStudyNote")
                              ? `tutor-subject-${i}-selfstudy-error`
                              : undefined
                          }
                          value={row.selfStudyNote}
                          onChange={(e) =>
                            onPatchRow(i, { selfStudyNote: e.target.value })
                          }
                          placeholder={t(
                            "public.tutorSignup.placeholders.selfStudyNote",
                          )}
                        />
                      </label>
                      <FieldError id={`tutor-subject-${i}-selfstudy-error`}>
                        {attempted && rowMissingFields.has("selfStudyNote")
                          ? validationText("requiredField")
                          : null}
                      </FieldError>
                    </div>
                  )}
              </fieldset>
            );
          })}
        </div>
      </div>
    </FormSection>
  );
}

export function clearRetiredTutorSubjectRows(
  rows: readonly CourseRow[],
  activeCourseIds: ReadonlySet<string>,
  fields: FieldSettings,
): { rows: CourseRow[]; retiredCount: number } {
  let retiredCount = 0;
  const nextRows = rows.map((row, idx) => {
    if (
      fields[subjectFieldKey(idx)] !== "hidden" &&
      row.subjectId &&
      !activeCourseIds.has(row.subjectId)
    ) {
      retiredCount += 1;
      return changeTutorSubjectRow(row, "", emptyRow);
    }
    return row;
  });
  return { rows: nextRows, retiredCount };
}

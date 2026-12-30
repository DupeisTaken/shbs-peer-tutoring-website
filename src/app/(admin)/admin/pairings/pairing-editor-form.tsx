"use client";

import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { QualifiedTutorSelect } from "~/app/_components/qualified-tutor-select";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { isAssignableTutor } from "~/lib/assignment-qualification";
import {
  buildPersonSearchTerms,
  matchesNormalizedSearchTerms,
  normalizeSearchText,
} from "~/lib/person-search";
import { formatWeekday, minToHm } from "~/lib/time";
import {
  formatPersonName,
  type AdminRoom,
  type AdminSubject,
  type AdminTimeSlot,
  type AdminTutee,
  type AdminTutor,
  type PairingForm,
  type PairingRow,
  type PersonLike,
} from "./pairing-helpers";

const EMPTY_TUTEE_ROWS: readonly AdminTutee[] = [];

export type PairingEditorFormProps = {
  editing: boolean;
  locked: boolean;
  readBlocked: boolean;
  form: PairingForm;
  setField: <K extends keyof PairingForm>(key: K, value: PairingForm[K]) => void;
  roomOnly: boolean;
  retainsAssignment: boolean;
  selectedSubject: AdminSubject | undefined;
  originalPairing: PairingRow | undefined;
  groupSubjectsText: string | undefined;
  subjects: readonly AdminSubject[];
  tutors: readonly AdminTutor[];
  rooms: readonly AdminRoom[];
  activeSlots: readonly AdminTimeSlot[];
  tutees: readonly AdminTutee[];
  createReason: string;
  onCreateReasonChange: (value: string) => void;
  error: string | undefined;
  validationResetSeq: number;
  onSubmit: () => void;
};

// Creation and row editing share the same fields, validation and confirmation ticket flow.
export function PairingEditorForm({
  editing,
  locked,
  readBlocked,
  form,
  setField,
  roomOnly,
  retainsAssignment,
  selectedSubject,
  originalPairing,
  groupSubjectsText,
  subjects,
  tutors,
  rooms,
  activeSlots,
  tutees,
  createReason,
  onCreateReasonChange,
  error,
  validationResetSeq,
  onSubmit,
}: PairingEditorFormProps) {
  const t = useTranslations();
  const a = useTranslations("roomAllocation");
  const locale = useLocale();
  const unnamed = t("participantNames.unnamed");
  const personName = useCallback(
    (person: PersonLike | undefined, missingId?: string) =>
      formatPersonName(person, unnamed, missingId),
    [unnamed],
  );
  const editorFieldIds = useId();
  const {
    containerRef: editorValidationRef,
    attempted: editorAttempted,
    markAttempted: markEditorAttempted,
    resetValidation: resetEditorValidation,
  } = useFormValidation<HTMLFieldSetElement>();

  useEffect(() => {
    if (validationResetSeq > 0) resetEditorValidation();
  }, [validationResetSeq, resetEditorValidation]);

  const assignableTutors = useMemo(
    () => tutors.filter(isAssignableTutor),
    [tutors],
  );
  const handleTuteeIdsChange = useCallback(
    (nextIds: string[]) => setField("tuteeIds", nextIds),
    [setField],
  );

  const subjectMissing = !retainsAssignment && !form.subject;
  const subjectInactive =
    !retainsAssignment &&
    form.subject !== "" &&
    (!selectedSubject?.active || selectedSubject.level?.active === false);
  const tutorMissing = !form.tutorId;
  const timeSlotMissing =
    (!roomOnly || form.roomMode === "LEGACY") && !form.timeSlotId;
  const fixedRoomMissing = form.roomMode === "FIXED" && !form.roomId;
  const createReasonMissing = !editing && !createReason.trim();
  const hasOrdinaryValidationErrors =
    subjectMissing ||
    tutorMissing ||
    timeSlotMissing ||
    fixedRoomMissing ||
    createReasonMissing;
  const safetyGateDisabled =
    readBlocked ||
    locked ||
    subjectInactive ||
    (form.originalRoomMode === "FIXED" &&
      form.roomMode === "AUTO" &&
      !form.releaseRoomToAuto);
  const subjectErrorId = `${editorFieldIds}-subject-err`;
  const tutorErrorId = `${editorFieldIds}-tutor-err`;
  const roomErrorId = `${editorFieldIds}-room-err`;
  const slotErrorId = `${editorFieldIds}-slot-err`;
  const reasonErrorId = `${editorFieldIds}-reason-err`;

  return (
    <fieldset
      ref={editorValidationRef}
      disabled={locked}
      className={editing ? "min-w-0 space-y-3" : "card min-w-0 p-5"}
    >
      {!editing && (
        <h2 className="section-title">{t("admin.pairings.newPairing")}</h2>
      )}

      <p className="muted mt-1">{t("admin.pairings.slotHelp")}</p>
      {originalPairing && groupSubjectsText && (
        <InlineNotice>
          {a("groupScope", { subjects: groupSubjectsText })}
        </InlineNotice>
      )}
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <Select
            label={t("admin.pairings.subject")}
            value={form.subject}
            invalid={editorAttempted && subjectMissing}
            errorId={
              editorAttempted && subjectMissing ? subjectErrorId : undefined
            }
            onChange={(value) => setField("subject", value)}
            options={[
              { value: "", label: "—" },
              ...(!selectedSubject && form.subject
                ? [{ value: form.subject, label: form.subject }]
                : []),
              ...subjects
                .filter(
                  (subject) =>
                    (subject.active && subject.level?.active !== false) ||
                    subject.name === form.subject,
                )
                .map((subject) => ({
                  value: subject.name,
                  label: subject.name,
                })),
            ]}
          />
          <FieldError id={subjectErrorId}>
            {editorAttempted && subjectMissing
              ? t("formValidation.selectOption")
              : null}
          </FieldError>
        </div>
        <div>
          <QualifiedTutorSelect
            label={t("admin.pairings.tutor")}
            value={form.tutorId}
            subjectId={selectedSubject?.id ?? ""}
            disabled={locked}
            invalid={editorAttempted && tutorMissing}
            errorId={editorAttempted && tutorMissing ? tutorErrorId : undefined}
            onChange={(value) => setField("tutorId", value)}
            tutors={assignableTutors}
            retainedTutor={originalPairing?.tutor}
          />
          <FieldError id={tutorErrorId}>
            {editorAttempted && tutorMissing
              ? t("formValidation.selectOption")
              : null}
          </FieldError>
        </div>
        <Select
          label={a("modeLabel")}
          value={form.roomMode}
          onChange={(v) => {
            setField("roomMode", v as PairingForm["roomMode"]);
            setField("releaseRoomToAuto", false);
          }}
          options={[
            ...(form.roomMode === "LEGACY"
              ? [{ value: "LEGACY", label: a("mode.LEGACY") }]
              : []),
            ...["AUTO", "FIXED", "NONE"].map((value) => ({
              value,
              label: a(`mode.${value}`),
            })),
          ]}
        />
        {form.roomMode === "FIXED" && (
          <div>
            <Select
              label={a("room")}
              value={form.roomId}
              invalid={editorAttempted && fixedRoomMissing}
              errorId={
                editorAttempted && fixedRoomMissing ? roomErrorId : undefined
              }
              onChange={(v) => setField("roomId", v)}
              options={[
                { value: "", label: "—" },
                ...rooms.map((r) => ({
                  value: r.id,
                  label: r.name,
                })),
              ]}
            />
            <FieldError id={roomErrorId}>
              {editorAttempted && fixedRoomMissing
                ? t("formValidation.selectOption")
                : null}
            </FieldError>
          </div>
        )}
        <div>
          <Select
            label={t("admin.pairings.timeSlot")}
            value={form.timeSlotId}
            invalid={editorAttempted && timeSlotMissing}
            errorId={
              editorAttempted && timeSlotMissing ? slotErrorId : undefined
            }
            onChange={(v) => setField("timeSlotId", v)}
            options={[
              {
                value: "",
                label: editing
                  ? t("scheduling.noLinkedSlot")
                  : t("admin.pairings.selectSlot"),
              },
              ...activeSlots.map((s) => ({
                value: s.id,
                label: `${s.label} · ${formatWeekday(s.dayOfWeek, locale)} ${minToHm(s.startMin)}–${minToHm(s.endMin)}`,
              })),
            ]}
          />
          <FieldError id={slotErrorId}>
            {editorAttempted && timeSlotMissing
              ? t("formValidation.selectOption")
              : null}
          </FieldError>
        </div>
      </div>

      <p className="muted mt-3">{a("modeHelp")}</p>
      {form.originalRoomMode === "FIXED" && form.roomMode === "AUTO" && (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
          <p>{a("releaseHelp")}</p>
          <label className="mt-2 flex min-h-11 items-center gap-2">
            <input
              type="checkbox"
              checked={form.releaseRoomToAuto}
              onChange={(e) => setField("releaseRoomToAuto", e.target.checked)}
            />
            {a("release")}
          </label>
        </div>
      )}
      <PairingTuteePicker
        tutees={tutees.length ? tutees : EMPTY_TUTEE_ROWS}
        originalPairing={originalPairing}
        selectedIds={form.tuteeIds}
        onChange={handleTuteeIdsChange}
        personName={personName}
      />

      {!editing && (
        <div className="mt-3">
          <label className="block space-y-1">
            <span className="label">
              {t("actionReview.reasonLabel")}
              <FieldRequirement state="required" />
            </span>
            <textarea
              name="reason"
              required
              maxLength={1000}
              rows={3}
              placeholder={t("actionReview.reasonPlaceholder")}
              value={createReason}
              aria-invalid={
                editorAttempted && createReasonMissing ? true : undefined
              }
              aria-describedby={
                editorAttempted && createReasonMissing
                  ? reasonErrorId
                  : undefined
              }
              onChange={(event) => onCreateReasonChange(event.target.value)}
              className="input min-h-24 w-full"
            />
          </label>
          <FieldError id={reasonErrorId}>
            {editorAttempted && createReasonMissing
              ? t("formValidation.enterReason")
              : null}
          </FieldError>
        </div>
      )}

      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => {
            if (safetyGateDisabled) return;
            if (hasOrdinaryValidationErrors) {
              markEditorAttempted();
              return;
            }
            resetEditorValidation();
            onSubmit();
          }}
          disabled={safetyGateDisabled}
          className="btn-primary min-h-11 lg:min-h-10"
        >
          {editing
            ? t("admin.pairings.saveChanges")
            : t("admin.pairings.createPairing")}
        </button>

        {error && (
          <span role="alert" className="text-sm text-red-600">
            {error}
          </span>
        )}
      </div>
    </fieldset>
  );
}

const PairingTuteePicker = memo(function PairingTuteePicker({
  tutees,
  originalPairing,
  selectedIds,
  onChange,
  personName,
}: {
  tutees: readonly AdminTutee[];
  originalPairing: PairingRow | undefined;
  selectedIds: readonly string[];
  onChange: (nextIds: string[]) => void;
  personName: (person: PersonLike | undefined, missingId?: string) => string;
}) {
  const t = useTranslations();
  const [tuteeSearch, setTuteeSearch] = useState("");
  const deferredSearch = useDeferredValue(tuteeSearch);
  const indexedTutees = useMemo(
    () =>
      tutees.map((person) => ({
        person,
        terms: buildPersonSearchTerms(person),
      })),
    [tutees],
  );
  const tuteesById = useMemo(
    () => new Map(tutees.map((row) => [row.id, row])),
    [tutees],
  );
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleTutees = useMemo(() => {
    const needle = normalizeSearchText(deferredSearch);
    if (!needle) return tutees;
    return indexedTutees
      .filter((entry) => matchesNormalizedSearchTerms(entry.terms, needle))
      .map((entry) => entry.person);
  }, [tutees, indexedTutees, deferredSearch]);

  return (
    <fieldset className="mt-3">
      <legend className="label">{t("admin.pairings.tutees")}</legend>
      <label className="mt-2 block">
        <span className="label">{t("admin.pairings.searchTutees")}</span>
        <input
          type="search"
          className="input w-full"
          value={tuteeSearch}
          onChange={(event) => setTuteeSearch(event.target.value)}
        />
      </label>
      <p className="muted mt-2 text-sm" role="status">
        {t("admin.pairings.selectedTutees", { count: selectedIds.length })}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {selectedIds.map((id) => {
          const person =
            tuteesById.get(id) ??
            originalPairing?.tutees.find((row) => row.tuteeId === id)?.tutee;
          return (
            <Button
              key={id}
              size="compact"
              aria-label={t("admin.pairings.removeSelected", {
                name: personName(person, id),
              })}
              onClick={() =>
                onChange(selectedIds.filter((selected) => selected !== id))
              }
            >
              {personName(person, id)} ×
            </Button>
          );
        })}
      </div>
      {/* Filtering changes visibility, never selection. Keep long names readable in a bounded list. */}
      <PairingTuteeChecklist
        visibleTutees={visibleTutees}
        selectedIds={selectedIds}
        selectedIdSet={selectedIdSet}
        personName={personName}
        onChange={onChange}
      />
    </fieldset>
  );
});

const PairingTuteeChecklist = memo(function PairingTuteeChecklist({
  visibleTutees,
  selectedIds,
  selectedIdSet,
  personName,
  onChange,
}: {
  visibleTutees: readonly AdminTutee[];
  selectedIds: readonly string[];
  selectedIdSet: ReadonlySet<string>;
  personName: (person: PersonLike | undefined, missingId?: string) => string;
  onChange: (nextIds: string[]) => void;
}) {
  return (
    <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-slate-200 p-2">
      {visibleTutees.map((person) => (
        <label
          key={person.id}
          className="flex min-h-11 items-center gap-3 rounded px-2 py-2 text-sm [overflow-wrap:anywhere]"
        >
          <input
            type="checkbox"
            checked={selectedIdSet.has(person.id)}
            onChange={(e) =>
              onChange(
                e.target.checked
                  ? [...selectedIds, person.id]
                  : selectedIds.filter((id) => id !== person.id),
              )
            }
          />
          {personName(person)}
        </label>
      ))}
    </div>
  );
});

export function PairingSaveNotices({
  completed,
  refreshFailed,
  hasReadError,
  working,
  onRefresh,
}: {
  completed: { outcome?: string; queued?: string } | null;
  refreshFailed: boolean;
  hasReadError: boolean;
  working: boolean;
  onRefresh: () => void;
}) {
  const a = useTranslations("roomAllocation");
  return (
    <div className="space-y-3">
      {completed && (
        <InlineNotice
          tone={
            completed.queued || completed.outcome === "UNAVAILABLE"
              ? "warning"
              : "success"
          }
          announcement="status"
        >
          {completed.queued ? (
            <>
              {a("queued")}{" "}
              <Link
                className="link"
                href={`/admin/approvals?request=${encodeURIComponent(completed.queued)}`}
              >
                {a("review")}
              </Link>
            </>
          ) : (
            a(`outcome.${completed.outcome ?? "UNASSIGNED"}`)
          )}
        </InlineNotice>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={working} onClick={onRefresh}>
              {a("retryRefresh")}
            </Button>
          }
        >
          {completed ? a("savedRefreshFailed") : a("readFailed")}
        </InlineNotice>
      )}
      {hasReadError && !refreshFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={working} onClick={onRefresh}>
              {a("retryRefresh")}
            </Button>
          }
        >
          {a("readFailed")}
        </InlineNotice>
      )}
    </div>
  );
}

function Select({
  label,
  value,
  onChange,
  options,
  invalid = false,
  errorId,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  invalid?: boolean;
  errorId?: string;
}) {
  return (
    <label className="space-y-1 text-sm">
      <span className="label">{label}</span>
      <select
        aria-label={label}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={errorId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="select min-h-11 lg:min-h-10"
      >
        {!options.some((o) => o.value === "") && <option value="">—</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

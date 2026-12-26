"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { QualifiedTutorSelect } from "~/app/_components/qualified-tutor-select";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { isAssignableTutor } from "~/lib/assignment-qualification";
import { matchesPersonSearch } from "~/lib/person-search";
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
  tuteeSearch: string;
  onTuteeSearchChange: (value: string) => void;
  createReason: string;
  onCreateReasonChange: (value: string) => void;
  error: string | undefined;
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
  tuteeSearch,
  onTuteeSearchChange,
  createReason,
  onCreateReasonChange,
  error,
  onSubmit,
}: PairingEditorFormProps) {
  const t = useTranslations();
  const a = useTranslations("roomAllocation");
  const locale = useLocale();
  const personName = (person: PersonLike | undefined, missingId?: string) =>
    formatPersonName(person, t("participantNames.unnamed"), missingId);

  return (
    <fieldset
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
        <Select
          label={t("admin.pairings.subject")}
          value={form.subject}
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
        <QualifiedTutorSelect
          label={t("admin.pairings.tutor")}
          value={form.tutorId}
          subjectId={selectedSubject?.id ?? ""}
          onChange={(value) => setField("tutorId", value)}
          tutors={tutors.filter(isAssignableTutor)}
          retainedTutor={originalPairing?.tutor}
        />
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
          <Select
            label={a("room")}
            value={form.roomId}
            onChange={(v) => setField("roomId", v)}
            options={[
              { value: "", label: "—" },
              ...rooms.map((r) => ({
                value: r.id,
                label: r.name,
              })),
            ]}
          />
        )}
        <Select
          label={t("admin.pairings.timeSlot")}
          value={form.timeSlotId}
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
      <fieldset className="mt-3">
        <legend className="label">{t("admin.pairings.tutees")}</legend>
        <label className="mt-2 block">
          <span className="label">{t("admin.pairings.searchTutees")}</span>
          <input
            type="search"
            className="input w-full"
            value={tuteeSearch}
            onChange={(event) => onTuteeSearchChange(event.target.value)}
          />
        </label>
        <p className="muted mt-2 text-sm" role="status">
          {t("admin.pairings.selectedTutees", { count: form.tuteeIds.length })}
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {form.tuteeIds.map((id) => {
            const person =
              tutees.find((row) => row.id === id) ??
              originalPairing?.tutees.find((row) => row.tuteeId === id)?.tutee;
            return (
              <Button
                key={id}
                size="compact"
                aria-label={t("admin.pairings.removeSelected", {
                  name: personName(person, id),
                })}
                onClick={() =>
                  setField(
                    "tuteeIds",
                    form.tuteeIds.filter((selected) => selected !== id),
                  )
                }
              >
                {personName(person, id)} ×
              </Button>
            );
          })}
        </div>
        {/* Filtering changes visibility, never selection. Keep long names readable in a bounded list. */}
        <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-slate-200 p-2">
          {tutees
            .filter((person) => matchesPersonSearch(person, tuteeSearch))
            .map((student) => (
              <label
                key={student.id}
                className="flex min-h-11 items-center gap-3 rounded px-2 py-2 text-sm [overflow-wrap:anywhere]"
              >
                <input
                  type="checkbox"
                  checked={form.tuteeIds.includes(student.id)}
                  onChange={(e) =>
                    setField(
                      "tuteeIds",
                      e.target.checked
                        ? [...form.tuteeIds, student.id]
                        : form.tuteeIds.filter((id) => id !== student.id),
                    )
                  }
                />
                {personName(student)}
              </label>
            ))}
        </div>
      </fieldset>

      {!editing && (
        <label className="mt-3 block space-y-1">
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
            onChange={(event) => onCreateReasonChange(event.target.value)}
            className="input min-h-24 w-full"
          />
        </label>
      )}

      <div className="mt-4 flex items-center gap-3">
        <button
          onClick={onSubmit}
          disabled={
            readBlocked ||
            !form.tutorId ||
            (!editing && !createReason.trim()) ||
            (!retainsAssignment &&
              (!selectedSubject?.active ||
                selectedSubject.level?.active === false)) ||
            ((!roomOnly || form.roomMode === "LEGACY") && !form.timeSlotId) ||
            (form.roomMode === "FIXED" && !form.roomId) ||
            (form.originalRoomMode === "FIXED" &&
              form.roomMode === "AUTO" &&
              !form.releaseRoomToAuto) ||
            locked
          }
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
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <label className="space-y-1 text-sm">
      <span className="label">{label}</span>
      <select
        aria-label={label}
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

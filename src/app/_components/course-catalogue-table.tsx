"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { SummaryTable, TableActions, TableDetails } from "./ui/summary-table";
import {
  useSessionPageScroll,
  useSessionViewState,
} from "./session-view-state";
import { viewEnum, viewSearch } from "~/lib/session-view-state";
import { useSafeLocale } from "./use-safe-locale";

type Subject = {
  id: string;
  name: string;
  levelId: string | null;
  active: boolean;
};
type Level = { id: string; name: string };
export type ExpectedSubject = {
  id: string;
  levelId: string | null;
  active: boolean;
};
type Batch = {
  ids: string[];
  expectedSubjects: ExpectedSubject[];
  active?: boolean;
  levelId?: string | null;
};

/** Filters are a view only. Keep selections visible in the summary, and intersect
 * them with current rows at submission so a batch never touches hidden courses. */
export function CourseCatalogueTable({
  subjects,
  levels,
  readOnly,
  pending,
  onApply,
  viewReady = true,
  viewEnabled = true,
  ownsPageScroll = false,
  reloadVersion = 0,
}: {
  subjects: Subject[];
  levels: Level[];
  readOnly: boolean;
  pending: boolean;
  onApply: (input: Batch) => Promise<unknown>;
  /** Parent query readiness is separate from an empty, successfully loaded catalogue. */
  viewReady?: boolean;
  viewEnabled?: boolean;
  ownsPageScroll?: boolean;
  /** Increment only after an explicit parent reload succeeds to refresh pinned selection baselines. */
  reloadVersion?: number;
}) {
  const t = useTranslations("courseCatalogue");
  const table = useTranslations("tablePatterns");
  const validationText = useTranslations("formValidation");
  const locale = useSafeLocale();
  const {
    formRef: batchFormRef,
    attempted: batchAttempted,
    markAttempted: markBatchAttempted,
    resetValidation: resetBatchValidation,
  } = useFormValidation<HTMLFormElement>();
  const [search, setSearch] = useSessionViewState({
    id: "course-catalogue.search.v1",
    initialState: "",
    parse: viewSearch,
    enabled: viewEnabled,
  });
  const [level, setLevel] = useSessionViewState({
    id: "course-catalogue.level.v1",
    initialState: "all",
    parse: viewEnum(["all", "none", ...levels.map((item) => item.id)]),
    enabled: viewEnabled,
    restoreReady: viewReady,
  });
  const [status, setStatus] = useSessionViewState({
    id: "course-catalogue.status.v1",
    initialState: "all",
    parse: viewEnum(["all", "active", "inactive"]),
    enabled: viewEnabled,
  });
  useSessionPageScroll({
    id: "subjects",
    scope: JSON.stringify([search, level, status]),
    ready: viewReady,
    enabled: ownsPageScroll && viewEnabled,
  });
  // Pin each selected subject's baseline { id, levelId, active } at selection time so
  // background refetches cannot silently replace the CAS token before explicit reload.
  const [selected, setSelected] = useState<Map<string, ExpectedSubject>>(
    () => new Map(),
  );
  const [syncedReloadVersion, setSyncedReloadVersion] = useState(reloadVersion);
  if (reloadVersion !== syncedReloadVersion) {
    setSyncedReloadVersion(reloadVersion);
    if (selected.size > 0) {
      const byId = new Map(subjects.map((subject) => [subject.id, subject]));
      const next = new Map<string, ExpectedSubject>();
      for (const id of selected.keys()) {
        const latest = byId.get(id);
        if (latest) {
          next.set(id, {
            id: latest.id,
            levelId: latest.levelId,
            active: latest.active,
          });
        }
      }
      setSelected(next);
    }
  }
  const [batchStatus, setBatchStatus] = useState("keep");
  const [batchLevel, setBatchLevel] = useState("keep");
  const batchNoChangeInvalid =
    batchAttempted &&
    batchLevel === "keep" &&
    batchStatus === "keep";
  const bcp47Locale = locale.replaceAll("_", "-");
  const lower = (text: string) => {
    try {
      return text.toLocaleLowerCase(bcp47Locale);
    } catch {
      return text.toLowerCase();
    }
  };
  const query = lower(search.trim());
  const visible = subjects.filter(
    (subject) =>
      lower(subject.name).includes(query) &&
      (level === "all" ||
        (level === "none"
          ? subject.levelId === null
          : subject.levelId === level)) &&
      (status === "all" || subject.active === (status === "active")),
  );
  const selectedIds = subjects
    .filter((s) => selected.has(s.id))
    .map((s) => s.id);
  const visibleSelectedSubjects = visible.filter((s) => selected.has(s.id));
  const visibleSelected = visibleSelectedSubjects.map((s) => s.id);
  const allVisibleSelected =
    visible.length > 0 && visibleSelected.length === visible.length;
  const filtered = !!search || level !== "all" || status !== "all";
  const resetFilters = () => {
    setSearch("");
    setLevel("all");
    setStatus("all");
  };
  const control = "min-h-11 w-full lg:min-h-10";
  return (
    <section
      className="card space-y-4 p-4 sm:p-5"
      aria-labelledby="catalogue-heading"
    >
      <div>
        <h2 id="catalogue-heading" className="section-title">
          {t("title")}
        </h2>
        <p className="muted mt-1 text-sm">{t("help")}</p>
      </div>
      <div className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(12rem,2fr)_1fr_1fr_auto]">
        <label className="min-w-0">
          <span className="label">{t("search")}</span>
          <input
            type="search"
            className={`input ${control}`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <label className="min-w-0">
          <span className="label">{t("level")}</span>
          <select
            className={`select ${control}`}
            aria-label={t("level")}
            value={level}
            onChange={(e) => setLevel(e.target.value)}
          >
            <option value="all">{t("allLevels")}</option>
            <option value="none">{t("noLevel")}</option>
            {levels.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0">
          <span className="label">{t("status")}</span>
          <select
            className={`select ${control}`}
            aria-label={t("status")}
            value={status}
            onChange={(e) => setStatus(e.target.value as typeof status)}
          >
            <option value="all">{t("allStatuses")}</option>
            <option value="active">{t("active")}</option>
            <option value="inactive">{t("inactive")}</option>
          </select>
        </label>
        <button
          type="button"
          className="btn-secondary min-h-11 lg:min-h-10"
          disabled={!filtered}
          onClick={resetFilters}
        >
          {t("clearFilters")}
        </button>
      </div>
      {viewReady && (
        <p role="status" className="text-sm text-slate-600">
          {t("count", { count: visible.length, total: subjects.length })}
        </p>
      )}
      {!readOnly && (
        <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <label className="flex min-h-11 items-center gap-2 lg:min-h-10">
              <input
                type="checkbox"
                checked={allVisibleSelected}
                ref={(node) => {
                  if (node)
                    node.indeterminate =
                      visibleSelected.length > 0 && !allVisibleSelected;
                }}
                disabled={!visible.length || pending}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setSelected((current) => {
                    const next = new Map(current);
                    for (const s of visible) {
                      if (checked) {
                        if (!next.has(s.id)) {
                          next.set(s.id, {
                            id: s.id,
                            levelId: s.levelId,
                            active: s.active,
                          });
                        }
                      } else {
                        next.delete(s.id);
                      }
                    }
                    return next;
                  });
                }}
              />
              {t("selectAll")}
            </label>
            <span className="text-sm" aria-live="polite">
              {t("selected", {
                count: selectedIds.length,
                hidden: selectedIds.length - visibleSelected.length,
              })}
            </span>
            <button
              type="button"
              className="btn-secondary min-h-11 lg:min-h-10"
              disabled={!selectedIds.length || pending}
              onClick={() => setSelected(new Map())}
            >
              {t("clearSelection")}
            </button>
          </div>
          {selectedIds.length > 0 && (
            <form
              ref={batchFormRef}
              noValidate
              className="grid items-start gap-3 sm:grid-cols-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (pending || !visibleSelectedSubjects.length) return;
                if (batchStatus === "keep" && batchLevel === "keep") {
                  markBatchAttempted();
                  return;
                }
                resetBatchValidation();
                const ids = visibleSelectedSubjects.map((s) => s.id);
                const expectedSubjects = visibleSelectedSubjects.map(
                  (s) =>
                    selected.get(s.id) ?? {
                      id: s.id,
                      levelId: s.levelId,
                      active: s.active,
                    },
                );
                try {
                  await onApply({
                    ids,
                    expectedSubjects,
                    ...(batchStatus !== "keep"
                      ? { active: batchStatus === "active" }
                      : {}),
                    ...(batchLevel !== "keep"
                      ? { levelId: batchLevel === "none" ? null : batchLevel }
                      : {}),
                  });
                  setSelected((current) => {
                    const next = new Map(current);
                    for (const id of ids) next.delete(id);
                    return next;
                  });
                } catch {
                  /* The page displays mutation errors; retain selections for retry. */
                }
              }}
            >
              <label className="min-w-0">
                <span className="label">{t("batchLevel")}</span>
                <select
                  className={`select ${control}`}
                  aria-label={t("batchLevel")}
                  aria-invalid={batchNoChangeInvalid || undefined}
                  aria-describedby={
                    batchNoChangeInvalid ? "batch-action-error" : undefined
                  }
                  value={batchLevel}
                  disabled={pending}
                  onChange={(e) => setBatchLevel(e.target.value)}
                >
                  <option value="keep">{t("keep")}</option>
                  <option value="none">{t("noLevel")}</option>
                  {levels.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="min-w-0">
                <span className="label">{t("batchStatus")}</span>
                <select
                  className={`select ${control}`}
                  aria-label={t("batchStatus")}
                  aria-invalid={batchNoChangeInvalid || undefined}
                  aria-describedby={
                    batchNoChangeInvalid ? "batch-action-error" : undefined
                  }
                  value={batchStatus}
                  disabled={pending}
                  onChange={(e) => setBatchStatus(e.target.value)}
                >
                  <option value="keep">{t("keep")}</option>
                  <option value="active">{t("active")}</option>
                  <option value="inactive">{t("inactive")}</option>
                </select>
              </label>
              <button
                type="submit"
                className="btn-primary mt-6 min-h-11 lg:min-h-10"
                disabled={pending || !visibleSelected.length}
              >
                {t("apply", { count: visibleSelected.length })}
              </button>
              {batchNoChangeInvalid && (
                <div className="sm:col-span-3">
                  <FieldError id="batch-action-error">
                    {validationText("selectOption")}
                  </FieldError>
                </div>
              )}
              <p className="muted text-sm sm:col-span-3">{t("batchHelp")}</p>
            </form>
          )}
        </div>
      )}
      {/* Bulk selection leads the row; detail/editor entries keep their trailing column. */}
      <SummaryTable sortable label={t("title")}>
        <thead>
          <tr>
            {!readOnly && (
              <th scope="col" data-sortable={false}>
                <span className="sr-only">{t("selectAll")}</span>
              </th>
            )}
            <th scope="col">{t("name")}</th>
            <th scope="col">{t("level")}</th>
            <th scope="col">{t("status")}</th>
            <th scope="col" className="table-actions-heading">
              {table("actions")}
            </th>
          </tr>
        </thead>
        <tbody>
          {visible.map((subject) => (
            <tr key={subject.id}>
              {!readOnly && (
                <td>
                  <label className="inline-flex min-h-11 min-w-11 items-center justify-center lg:min-h-8">
                    <input
                      type="checkbox"
                      aria-label={t("select", { name: subject.name })}
                      checked={selected.has(subject.id)}
                      disabled={pending}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelected((current) => {
                          const next = new Map(current);
                          if (checked) {
                            next.set(subject.id, {
                              id: subject.id,
                              levelId: subject.levelId,
                              active: subject.active,
                            });
                          } else {
                            next.delete(subject.id);
                          }
                          return next;
                        });
                      }}
                    />
                  </label>
                </td>
              )}
              <td className="font-medium">{subject.name}</td>
              <td>
                {levels.find((level) => level.id === subject.levelId)?.name ??
                  t("noLevel")}
              </td>
              <td>
                <span className="badge-slate">
                  {t(subject.active ? "active" : "inactive")}
                </span>
              </td>
              <TableActions>
                <TableDetails title={subject.name}>
                  <dl className="space-y-3">
                    <div>
                      <dt className="label">{t("name")}</dt>
                      <dd>{subject.name}</dd>
                    </div>
                    <div>
                      <dt className="label">{t("level")}</dt>
                      <dd>
                        {levels.find((level) => level.id === subject.levelId)
                          ?.name ?? t("noLevel")}
                      </dd>
                    </div>
                    <div>
                      <dt className="label">{t("status")}</dt>
                      <dd>{t(subject.active ? "active" : "inactive")}</dd>
                    </div>
                  </dl>
                  <p className="muted">{t("help")}</p>
                </TableDetails>
              </TableActions>
            </tr>
          ))}
        </tbody>
      </SummaryTable>
      {viewReady && !visible.length && (
        <div className="py-6 text-center">
          <p className="font-medium">
            {t(subjects.length ? "noMatches" : "empty")}
          </p>
          {subjects.length > 0 && (
            <p className="muted mt-1 text-sm">{t("emptyHelp")}</p>
          )}
        </div>
      )}
    </section>
  );
}

"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import {
  FormSection,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import { PublicFormRoute } from "~/app/_components/public-form-page";
import {
  isNotificationCategory,
  notificationCategories,
  notificationCategoryGroups,
  type NotificationCategory,
} from "~/lib/notification-categories";

type Category = NotificationCategory | "info" | "review" | "reminder";
type CategoryState = {
  category: NotificationCategory;
  enabled: boolean;
  locked: boolean;
  linked: boolean;
};
type LoadedState = {
  status: "ready" | "already-unsubscribed" | "locked";
  category: Category;
  categories: CategoryState[];
  requiredRemaining?: boolean;
};
type State =
  | { status: "loading" | "error" | "invalid" }
  | LoadedState
  | {
      status: "unsubscribed";
      scope: "selected" | "all";
      category: Category;
      unsubscribedCategories: NotificationCategory[];
      requiredRemaining?: boolean;
    };

function readCategoryStates(value: unknown): CategoryState[] | null {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > notificationCategories.length
  )
    return null;
  const seen = new Set<NotificationCategory>();
  const rows: CategoryState[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    if (
      !isNotificationCategory(row.category) ||
      seen.has(row.category) ||
      typeof row.enabled !== "boolean" ||
      typeof row.locked !== "boolean" ||
      typeof row.linked !== "boolean"
    )
      return null;
    seen.add(row.category);
    rows.push({
      category: row.category,
      enabled: row.enabled,
      locked: row.locked,
      linked: row.linked,
    });
  }
  return rows;
}

function readResult(value: unknown): { status: "invalid" } | LoadedState | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  if (data.status === "invalid") return { status: "invalid" };
  if (
    (data.status === "ready" ||
      data.status === "already-unsubscribed" ||
      data.status === "locked") &&
    (isNotificationCategory(data.category) ||
      data.category === "info" ||
      data.category === "review" ||
      data.category === "reminder")
  ) {
    const categories = readCategoryStates(data.categories);
    if (!categories) return null;
    return {
      status: data.status,
      category: data.category,
      categories,
      requiredRemaining:
        data.status === "locked" ||
        data.requiredRemaining === true ||
        categories.some((item) => item.locked),
    };
  }
  return null;
}

function defaultSelection(categories: readonly CategoryState[]): Set<NotificationCategory> {
  return new Set(
    categories
      .filter((item) => item.linked && item.enabled && !item.locked)
      .map((item) => item.category),
  );
}

/** A new capability owns a new draft. A late request from an old URL must never
 * change the next account's screen or submit its previous category selection. */
export function UnsubscribeForm({ token }: { token?: string }) {
  return <UnsubscribeDraft key={token ?? "missing"} token={token} />;
}

function UnsubscribeDraft({ token }: { token?: string }) {
  const t = useTranslations("unsubscribe");
  const validationText = useTranslations("formValidation");
  const id = useId();
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const [state, setState] = useState<State>({
    status: token ? "loading" : "invalid",
  });
  const [selected, setSelected] = useState<Set<NotificationCategory>>(
    () => new Set(),
  );
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const write = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    // Link scanners and page loads only inspect the capability. Preference writes
    // belong exclusively to the explicit, guarded form submission below.
    void (async () => {
      try {
        const response = await fetch(
          `/api/email/unsubscribe?token=${encodeURIComponent(token)}`,
          {
            cache: "no-store",
            credentials: "omit",
            referrerPolicy: "no-referrer",
            signal: controller.signal,
          },
        );
        const result = readResult(await response.json());
        if (!result || (!response.ok && result.status !== "invalid"))
          throw new Error("Unavailable");
        if (!controller.signal.aborted) {
          setState(result);
          if (result.status !== "invalid") {
            setSelected(defaultSelection(result.categories));
          }
        }
      } catch {
        if (!controller.signal.aborted) setState({ status: "error" });
      }
    })();
    return () => controller.abort();
  }, [token, attempt]);

  useEffect(() => () => write.current?.abort(), []);

  if (state.status === "loading")
    return <StatePanel kind="loading" title={t("loading")} />;
  if (state.status === "error")
    return (
      <StatePanel
        kind="error"
        title={t("loadErrorTitle")}
        action={
          <Button
            onClick={() => {
              setState({ status: "loading" });
              setAttempt((value) => value + 1);
            }}
          >
            {t("retry")}
          </Button>
        }
      >
        {t("loadErrorHelp")}
      </StatePanel>
    );
  if (state.status === "invalid")
    return (
      <StatePanel kind="empty" title={t("invalidTitle")}>
        {t("invalidHelp")}
      </StatePanel>
    );
  if (state.status === "unsubscribed") {
    const singleCategory =
      state.scope === "selected" && state.unsubscribedCategories.length === 1
        ? state.unsubscribedCategories[0]!
        : null;
    const multipleCategories =
      state.scope === "selected" && state.unsubscribedCategories.length > 1
        ? state.unsubscribedCategories
        : null;
    return (
      <div className="space-y-6">
        <div role="status" className="space-y-3">
          <div
            aria-hidden="true"
            className="flex h-12 w-12 items-center justify-center rounded-full bg-blue-50 text-[#0D59E6]"
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path
                d="m5 12 4 4L19 6"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            {t("successTitle")}
          </h2>
          <p className="text-sm leading-6 text-slate-600">
            {state.scope === "all"
              ? t(state.requiredRemaining ? "successRequired" : "successAll")
              : singleCategory
                ? t(
                    state.requiredRemaining
                      ? "successCategoryRequired"
                      : "successCategory",
                    { category: t(singleCategory) },
                  )
                : t(
                    state.requiredRemaining
                      ? "successSelectedRequired"
                      : "successSelected",
                    { count: state.unsubscribedCategories.length },
                  )}
          </p>
          {multipleCategories && (
            <div className="space-y-2 pt-1">
              <p className="text-xs font-medium text-slate-600">
                {t("stoppedListLabel")}
              </p>
              <ul className="flex flex-wrap gap-2">
                {multipleCategories.map((category) => (
                  <li key={category} className="badge-slate">
                    {t(category)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <SafetyNote />
        <PublicFormRoute href="/" label={t("home")} />
      </div>
    );
  }

  // All non-form states returned above; keep narrowing explicit for future states.
  if (
    state.status !== "ready" &&
    state.status !== "already-unsubscribed" &&
    state.status !== "locked"
  )
    return null;

  const loadedState = state;
  const byCategory = new Map(
    loadedState.categories.map((item) => [item.category, item]),
  );
  const activeUnlocked = loadedState.categories.filter(
    (item) => item.enabled && !item.locked,
  );
  const selectedList = notificationCategories.filter(
    (category) =>
      selected.has(category) &&
      activeUnlocked.some((item) => item.category === category),
  );
  const allActiveSelected =
    activeUnlocked.length > 0 && selectedList.length === activeUnlocked.length;
  const submitAllScope =
    allActiveSelected &&
    (activeUnlocked.length > 1 ||
      loadedState.status === "locked" ||
      loadedState.status === "already-unsubscribed");
  const allLocked = loadedState.categories.every((item) => item.locked);
  const allUnlockedOff = activeUnlocked.length === 0;
  const selectionInvalid =
    !allLocked && !allUnlockedOff && attempted && selectedList.length === 0;

  async function submit() {
    if (!token || write.current) return;
    if (selectedList.length === 0) {
      markAttempted();
      return;
    }
    // The ref excludes duplicate submissions in the same event turn, before the
    // fieldset's pending state has rendered. Rejection preserves the chosen categories.
    const controller = new AbortController();
    write.current = controller;
    setPending(true);
    setSaveError(false);
    const body = submitAllScope
      ? { token, scope: "all" as const }
      : { token, scope: "selected" as const, categories: selectedList };
    try {
      const response = await fetch("/api/email/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      const result: unknown = await response.json();
      if (controller.signal.aborted) return;
      const data =
        result && typeof result === "object"
          ? (result as Record<string, unknown>)
          : null;
      const status = data?.status ?? null;
      if (status === "invalid") {
        setState({ status: "invalid" });
      } else if (response.ok && status === "locked") {
        const refreshed =
          readCategoryStates(data?.categories) ??
          loadedState.categories.map((item) =>
            selected.has(item.category)
              ? { ...item, locked: true, enabled: true }
              : item,
          );
        setState({
          status: "locked",
          category: loadedState.category,
          categories: refreshed,
          requiredRemaining: true,
        });
        setSelected((current) => {
          const next = new Set(current);
          for (const item of refreshed) {
            if (item.locked || !item.enabled) next.delete(item.category);
          }
          return next;
        });
      } else if (response.ok && status === "unsubscribed") {
        const unsubscribedCategories = Array.isArray(
          data?.unsubscribedCategories,
        )
          ? data.unsubscribedCategories.filter(isNotificationCategory)
          : selectedList;
        setState({
          status: "unsubscribed",
          scope: submitAllScope ? "all" : "selected",
          category: loadedState.category,
          unsubscribedCategories:
            unsubscribedCategories.length > 0
              ? unsubscribedCategories
              : selectedList,
          requiredRemaining:
            data?.requiredRemaining === true || loadedState.requiredRemaining,
        });
      } else {
        throw new Error("Unavailable");
      }
    } catch {
      if (!controller.signal.aborted) setSaveError(true);
    } finally {
      if (!controller.signal.aborted) {
        write.current = null;
        setPending(false);
      }
    }
  }

  const toggleCategory = (category: NotificationCategory) => {
    setSaveError(false);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });
  };

  const setGroupSelection = (
    groupActive: readonly CategoryState[],
    select: boolean,
  ) => {
    setSaveError(false);
    setSelected((current) => {
      const next = new Set(current);
      for (const item of groupActive) {
        if (select) next.add(item.category);
        else next.delete(item.category);
      }
      return next;
    });
  };

  const categoryGroupsView = (
    <div className="space-y-4">
      {notificationCategoryGroups.map((group) => {
        const groupItems = group.categories
          .map((category) => byCategory.get(category))
          .filter((item): item is CategoryState => item !== undefined);
        if (groupItems.length === 0) return null;
        const groupHeadingId = `${id}-group-${group.id}`;
        const groupTitle = t(`groups.${group.id}.title`);

        return (
          <section
            key={group.id}
            aria-labelledby={groupHeadingId}
            className="overflow-hidden rounded-xl border border-slate-200 bg-white"
          >
            <div className="border-b border-slate-100 bg-slate-50/80 px-4 py-3">
              <h3
                id={groupHeadingId}
                className="text-sm font-semibold text-slate-900"
              >
                {groupTitle}
              </h3>
              <p className="mt-0.5 text-xs text-slate-600">
                {t(`groups.${group.id}.description`)}
              </p>
            </div>

            <div className="divide-y divide-slate-100">
              {groupItems.map((item) => {
                const selectable = item.enabled && !item.locked;
                const checked = selectable && selected.has(item.category);
                const helpId = `${id}-${item.category}-help`;
                const statusId = `${id}-${item.category}-status`;
                return (
                  <label
                    key={item.category}
                    title={item.locked ? t("statusRequired") : undefined}
                    className={`flex min-h-11 items-start gap-3 px-4 py-3.5 transition-colors ${
                      selectable
                        ? checked
                          ? "bg-accent-50/60 cursor-pointer"
                          : "cursor-pointer bg-white hover:bg-slate-50/70"
                        : "cursor-not-allowed bg-slate-50/40"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={item.locked ? true : checked}
                      disabled={pending || !selectable}
                      onChange={() => toggleCategory(item.category)}
                      className={`${item.locked ? "checkbox-required" : "accent-accent-700"} mt-0.5 h-4 w-4 shrink-0`}
                      aria-describedby={
                        selectionInvalid
                          ? `${statusId} ${helpId} unsubscribe-selection-error`
                          : `${statusId} ${helpId}`
                      }
                    />
                    <span className="min-w-0 flex-1 break-words">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-slate-900">
                          {t(item.category)}
                        </span>
                        {item.linked && (
                          <span className="badge bg-accent-100 text-accent-800">
                            {t("thisEmail")}
                          </span>
                        )}
                        {item.locked || item.enabled ? (
                          <span id={statusId} className="sr-only">
                            {t(item.locked ? "statusRequired" : "statusOn")}
                          </span>
                        ) : (
                          <span id={statusId} className="badge-slate">
                            {t("statusOff")}
                          </span>
                        )}
                      </span>
                      <span
                        id={helpId}
                        className="mt-1 block text-sm leading-6 text-slate-600"
                      >
                        {t(`${item.category}Help`)}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );

  if (allLocked || allUnlockedOff) {
    return (
      <div className="space-y-6">
        <InlineNotice
          tone={allLocked ? "warning" : "success"}
          announcement="status"
          title={t(allLocked ? "allLockedTitle" : "allOffTitle")}
        >
          {t(allLocked ? "allLockedHelp" : "allOffHelp")}
        </InlineNotice>
        {!allLocked && loadedState.requiredRemaining && (
          <InlineNotice tone="info">{t("requiredHelp")}</InlineNotice>
        )}
        {categoryGroupsView}
        <SafetyNote />
        <PublicFormRoute href="/" label={t("home")} />
      </div>
    );
  }

  const already = loadedState.status === "already-unsubscribed";
  const locked = loadedState.status === "locked";
  const submitLabel = pending
    ? t("saving")
    : selectedList.length === 0
      ? t("confirmEmpty")
      : submitAllScope
        ? t("confirmAll")
        : selectedList.length === 1
          ? t("confirmCategory")
          : t("confirmSelected", { count: selectedList.length });

  return (
    <form
      ref={containerRef}
      noValidate
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {already && (
        <InlineNotice tone="success" announcement="status">
          {t("already", { category: t(loadedState.category) })}
        </InlineNotice>
      )}
      {locked && (
        <InlineNotice tone="warning" announcement="status">
          {t("locked", { category: t(loadedState.category) })}
        </InlineNotice>
      )}
      {!locked && loadedState.requiredRemaining && (
        <InlineNotice tone="info">{t("requiredHelp")}</InlineNotice>
      )}
      <FormSection
        title={t("choiceTitle")}
        description={t("choiceHelp")}
        busy={pending}
        actions={
          <Button
            type="submit"
            variant="primary"
            disabled={pending}
            className="w-full"
          >
            {submitLabel}
          </Button>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-3">
          <p className="text-sm font-medium text-slate-700">
            {t("selectedSummary", {
              selected: selectedList.length,
              total: activeUnlocked.length,
            })}
          </p>
          <Button
            size="compact"
            disabled={pending}
            className="text-xs sm:min-w-[8.75rem] lg:min-h-8"
            onClick={() => setGroupSelection(activeUnlocked, !allActiveSelected)}
          >
            {t(allActiveSelected ? "clearSelection" : "selectAll")}
          </Button>
        </div>
        <div
          data-invalid={selectionInvalid ? "true" : undefined}
          className={
            selectionInvalid ? "field-group-invalid space-y-3" : undefined
          }
        >
          <FieldError id="unsubscribe-selection-error">
            {selectionInvalid ? validationText("selectCategory") : null}
          </FieldError>
          {categoryGroupsView}
        </div>
        <p className="text-sm leading-6 text-slate-600">{t("accountWide")}</p>
        <SafetyNote />
        {saveError && (
          <InlineNotice tone="error" announcement="alert">
            {t("saveError")}
          </InlineNotice>
        )}
      </FormSection>
    </form>
  );
}

function SafetyNote() {
  const t = useTranslations("unsubscribe");
  return (
    <div className="border-l-2 border-[#0D59E6] pl-4 text-sm leading-6 text-slate-600">
      <p className="font-semibold text-slate-900">{t("securityTitle")}</p>
      <p>{t("securityHelp")}</p>
    </div>
  );
}

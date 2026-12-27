"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { invalidateAssignmentMatchingContext } from "~/lib/invalidate-matching-context";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { toLocaleLowerCaseSafe } from "~/lib/locale-collator";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { useDialogPending } from "~/app/_components/ui/modal";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import styles from "./subject-willingness.module.css";
import {
  useSessionAccessDenied,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { viewSearch } from "~/lib/session-view-state";

export type SubjectWillingnessSummary = {
  qualified: number;
  willing: number;
  unwilling: number;
  unknown: number;
};

/** Keep subject intent discoverable beside qualifications, independent of timetable slots. */
export function SubjectWillingness({
  summary = null,
}: {
  summary?: SubjectWillingnessSummary | null;
} = {}) {
  const t = useTranslations("subjectAvailability");
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    // Run after the modal is unmounted and the page is no longer inert, even in background tabs.
    if (!open && restoreFocus.current) {
      trigger.current?.focus();
      restoreFocus.current = false;
    }
  }, [open]);
  const close = () => {
    restoreFocus.current = true;
    setOpen(false);
  };
  return (
    <section className={`card p-4 sm:p-5 ${styles.entrance}`}>
      <div className="min-w-0 flex-1">
        <h2 className="section-title">{t("myTitle")}</h2>
        <p className="muted mt-1 max-w-xl text-sm leading-relaxed">
          {t("myHelp")}
        </p>
        {summary && (
          <p className="mt-2 text-xs font-medium text-slate-700 tabular-nums">
            {t("summaryLine", {
              qualified: summary.qualified,
              willing: summary.willing,
              unwilling: summary.unwilling,
              unknown: summary.unknown,
            })}
          </p>
        )}
      </div>
      <button
        ref={trigger}
        type="button"
        className="btn-secondary min-h-11 shrink-0 gap-3 whitespace-normal lg:min-h-10"
        onClick={() => setOpen(true)}
      >
        {t("editMine")}
        <span aria-hidden="true">↗</span>
      </button>
      {open && (
        <ProfileDialog title={t("myTitle")} onClose={close} size="wide">
          <WillingnessEditor />
        </ProfileDialog>
      )}
    </section>
  );
}

/** Mounted on demand. Confirmed server values stay visible until each immediate save succeeds. */
function WillingnessEditor() {
  const t = useTranslations("subjectAvailability");
  const workflow = useTranslations("workflows");
  const recovery = useTranslations("participantRecovery");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const localizeError = (err: ClientErrorLike) =>
    localizeAccountErrorOrFallback(
      err?.message,
      locale,
      formatClientError(err, (key) =>
        errorRecovery(key.replace(/^errorRecovery\./, "")),
      ),
    );
  const [deniedState, setDeniedState] = useState(false);
  const query = api.subjectAvailability.mySubjects.useQuery(undefined, {
    enabled: !deniedState,
  });
  const utils = api.useUtils();
  const denied = useSessionAccessDenied({
    ...query,
    denialKey: "subject-willingness-mine",
    queryKey: trpcQueryKey(api.subjectAvailability.mySubjects, [
      "subjectAvailability",
      "mySubjects",
    ]),
  });
  if (deniedState !== denied) setDeniedState(denied);
  const [search, setSearch] = useSessionViewState({
    id: "qualified-subject-search-v1",
    initialState: "",
    parse: viewSearch,
    enabled: !denied,
  });
  // A click owns one write until settlement, including the render before isPending updates.
  const submitting = useRef(false);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const lastClickedChoiceRef = useRef<{
    subjectId: string;
    willing: boolean;
  } | null>(null);
  const focusMovedAwayRef = useRef(false);
  const wasBusyRef = useRef(false);
  const [savedSeq, setSavedSeq] = useState(0);
  const save = api.subjectAvailability.setMine.useMutation({
    onSettled: () => {
      submitting.current = false;
    },
    onSuccess: async () => {
      setSavedSeq((value) => value + 1);
      await Promise.all([
        utils.subjectAvailability.mySubjects.invalidate(),
        utils.subjectAvailability.mine.invalidate(),
        utils.subjectAvailability.options.invalidate(),
        utils.tutorDetails.invalidate(),
        invalidateAssignmentMatchingContext(utils),
      ]);
    },
  });
  // Register only this mutation, even through query loading/error returns. Inherited
  // dialog work disables controls but must never be registered back as our own write.
  const busy = useDialogPending(save.isPending);
  useEffect(() => {
    if (!busy) return;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target !== document.body &&
        !target.matches("dialog")
      ) {
        const clicked = lastClickedChoiceRef.current;
        const clickedButton = clicked
          ? buttonRefs.current.get(`${clicked.subjectId}:${clicked.willing}`)
          : null;
        if (target !== clickedButton) {
          focusMovedAwayRef.current = true;
        }
      }
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [busy]);
  useEffect(() => {
    const previouslyBusy = wasBusyRef.current;
    wasBusyRef.current = busy;
    if (previouslyBusy && !busy) {
      const clicked = lastClickedChoiceRef.current;
      const movedAway = focusMovedAwayRef.current;
      lastClickedChoiceRef.current = null;
      focusMovedAwayRef.current = false;
      if (clicked && !movedAway) {
        const active = document.activeElement;
        const focusLostToBackdrop =
          !active ||
          active === document.body ||
          active.tagName === "DIALOG";
        const btn = buttonRefs.current.get(
          `${clicked.subjectId}:${clicked.willing}`,
        );
        if (focusLostToBackdrop && btn && btn.isConnected && !btn.disabled) {
          btn.focus();
        }
      }
    }
  }, [busy]);
  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={recovery("accessDenied")}
        action={
          <Button
            size="compact"
            disabled={busy || query.isFetching}
            onClick={() => void query.refetch()}
          >
            {t("retry")}
          </Button>
        }
      >
        {recovery("accessDeniedHelp")}
      </StatePanel>
    );
  if (query.error)
    return (
      <div role="alert">
        <p>{localizeError(query.error)}</p>
        <button
          type="button"
          className="btn-secondary mt-3 min-h-11 lg:min-h-10"
          disabled={busy}
          onClick={() => void query.refetch()}
        >
          {t("retry")}
        </button>
      </div>
    );
  if (!query.data) return <p role="status">{workflow("loading")}</p>;
  const needle = toLocaleLowerCaseSafe(search.trim(), locale);
  // Also exclude unqualified entries from any previously cached catalogue response.
  const rows = query.data.rows.filter(
    (row) =>
      row.qualified &&
      [row.name, row.group?.name ?? "", row.level?.name ?? ""].some((value) =>
        toLocaleLowerCaseSafe(value, locale).includes(needle),
      ),
  );
  return (
    <div className={styles.editor}>
      <div className={styles.intro}>
        <div>
          <p className={styles.eyebrow}>{t("qualifiedOnly")}</p>
          <p className={styles.description}>{t("choiceHelp")}</p>
        </div>
        <label className={styles.search}>
          <span className="sr-only">{t("searchMine")}</span>
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="m16 16 4 4" />
          </svg>
          <input
            className="input min-h-11 w-full lg:min-h-10"
            placeholder={t("searchMine")}
            value={search}
            disabled={busy}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
      </div>
      {!query.data.canEdit && (
        <p className={styles.description}>{t("readOnly")}</p>
      )}
      {save.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => save.reset?.()}
        >
          {localizeError(save.error)}
        </StatusToast>
      )}
      {save.isSuccess && !save.isPending && !save.error && (
        <StatusToast
          key={`willingness-saved-${savedSeq}`}
          tone="success"
          announcement="status"
          onDismiss={() => save.reset?.()}
        >
          {workflow("saved")}
        </StatusToast>
      )}
      <div className={styles.list}>
        {rows.map((row) => (
          <article key={row.id} aria-label={row.name} className={styles.row}>
            <div className="min-w-0">
              <h3 className={styles.subjectName}>{row.name}</h3>
              <p className={styles.metadata}>
                {row.group?.name ?? t("ungrouped")}
                {row.level ? ` · ${row.level.name}` : ""}
              </p>
              {row.willing === null && (
                <span className={styles.unrecorded}>{t("notRecorded")}</span>
              )}
              {!row.active && (
                <span className="badge-slate mt-2 ml-2">
                  {t("inactiveSubject")}
                </span>
              )}
            </div>
            <div
              role="group"
              aria-label={t("willingnessFor", { subject: row.name })}
              className={styles.choices}
            >
              {/* Unknown intent selects neither button. A repeated choice never clears a saved answer. */}
              {[true, false].map((willing) => (
                <button
                  key={String(willing)}
                  ref={(node) => {
                    const key = `${row.id}:${willing}`;
                    if (node) buttonRefs.current.set(key, node);
                    else buttonRefs.current.delete(key);
                  }}
                  type="button"
                  aria-pressed={row.willing === willing}
                  className={styles.choice}
                  disabled={
                    !query.data.canEdit || busy || (willing && !row.active)
                  }
                  onClick={() => {
                    if (
                      busy ||
                      submitting.current ||
                      !query.data?.canEdit ||
                      (willing && !row.active) ||
                      row.willing === willing
                    )
                      return;
                    submitting.current = true;
                    lastClickedChoiceRef.current = {
                      subjectId: row.id,
                      willing,
                    };
                    focusMovedAwayRef.current = false;
                    save.mutate({ subjectId: row.id, willing });
                  }}
                >
                  <span className={styles.indicator} aria-hidden="true">
                    {row.willing === willing && (
                      <svg
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path d="m4 8 2.5 2.5L12 5" />
                      </svg>
                    )}
                  </span>
                  <span className={styles.choiceLabel}>
                    {t(willing ? "willingChoice" : "unwillingChoice")}
                  </span>
                </button>
              ))}
            </div>
          </article>
        ))}
        {rows.length === 0 && (
          <p className="muted">
            {t(
              query.data.rows.some((row) => row.qualified)
                ? "noMatchingSubjects"
                : "noQualifiedSubjects",
            )}
          </p>
        )}
      </div>
      <div className={styles.footer}>
        <p>{t("scheduleSeparate")}</p>
        {/* A permanent status slot prevents rows moving when a save starts or completes. */}
        <p
          role={
            save.isSuccess && !save.isPending && !save.error
              ? undefined
              : "status"
          }
          className={styles.saveStatus}
        >
          {save.isPending
            ? t("saving")
            : save.error
              ? ""
              : query.data.canEdit
                ? t("savesAutomatically")
                : ""}
        </p>
      </div>
    </div>
  );
}

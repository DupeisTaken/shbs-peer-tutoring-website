"use client";

import {
  FormActions,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { useFormatter, useTranslations } from "next-intl";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { useQueryClient } from "@tanstack/react-query";
import { useUnsavedChangesGuard } from "~/app/_components/use-unsaved-changes-guard";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { getQueryKey } from "@trpc/react-query";

import { api } from "~/trpc/react";
import { Markdown } from "~/app/_components/markdown";
import { DisclosureIcon } from "~/app/_components/icons";
import { useReadOnly } from "~/app/_components/read-only";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useActionReview } from "~/app/_components/ui/action-review";
import { localeDirection } from "~/i18n/config";
import { localizeClientError } from "~/lib/account-error-message";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import type { PolicySlug } from "~/lib/policy-evidence";

function isPolicySlug(slug: string): slug is PolicySlug {
  return slug === "tutee-policy" || slug === "tutor-policy";
}

type PolicyDoc = {
  id: string;
  slug: string;
  locale: string;
  title: string;
  body: string;
  version: string | null;
  updatedAt: Date;
  updatedBy: { name: string | null; email: string } | null;
};

type ArchiveDoc = {
  id: string;
  slug: string;
  locale: string;
  title: string;
  body: string;
  version: string | null;
  archivedByName: string | null;
  archivedAt: Date;
};

/** Editor for one (slug, locale) policy version. `doc` is undefined when that translation
 *  doesn't exist yet — saving creates it. */
function PolicyVersionEditor({
  slug,
  locale,
  doc,
  initialDoc,
  readOnly,
  onSaved,
  onReload,
  onBusyChange,
}: {
  slug: string;
  locale: string;
  doc: PolicyDoc | undefined;
  initialDoc?: PolicyDoc | undefined;
  readOnly: boolean;
  onSaved: () => Promise<unknown>;
  onReload: () => Promise<PolicyDoc[]>;
  onBusyChange: (locale: string, pending: boolean) => void;
}) {
  const programFormat = useFormatter();
  const t = useTranslations();
  const uiLocale = useSafeLocale();
  const editableSlug = isPolicySlug(slug) ? slug : null;
  const effectiveReadOnly = readOnly || !editableSlug;
  const seedDoc = initialDoc ?? doc;
  const [title, setTitle] = useState(seedDoc?.title ?? "");
  const [version, setVersion] = useState(seedDoc?.version ?? "");
  const [body, setBody] = useState(seedDoc?.body ?? "");
  // The original baseline and expected version belong to this locale. Unrelated
  // refetches cannot silently overwrite what this draft is saved against.
  const [baseline, setBaseline] = useState(() => ({
    title: seedDoc?.title ?? "",
    version: seedDoc?.version ?? "",
    body: seedDoc?.body ?? "",
  }));
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState<Date | null>(() =>
    seedDoc ? new Date(seedDoc.updatedAt) : null,
  );
  const fieldId = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const admitted = useRef(false);
  const refreshInFlight = useRef(false);
  const reloadInFlight = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const identity = api.account.me.useQuery();
  const refreshSaved = async () => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      await onSaved();
      setRefreshFailed(false);
      admitted.current = false;
    } catch {
      // This write already succeeded. Recovery reads only; never offer Save again
      // while the matching policy/archive views still need synchronization.
      setRefreshFailed(true);
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  };
  const upsert = api.admin.upsertPolicy.useMutation({
    onSuccess: async (result, input) => {
      const saved = {
        title: input.title,
        version: input.version ?? "",
        body: input.body,
      };
      setTitle(saved.title);
      setVersion(saved.version);
      setBody(saved.body);
      setBaseline(saved);
      if (result?.updatedAt) {
        setExpectedUpdatedAt(new Date(result.updatedAt));
      }
      setReloadError(null);
      resetValidation();
      await refreshSaved();
    },
    onError: () => {
      admitted.current = false;
    },
  });
  const pending = upsert.isPending || refreshing || reloading;
  useEffect(() => {
    onBusyChange(locale, pending || refreshFailed);
    return () => onBusyChange(locale, false);
  }, [locale, pending, refreshFailed, onBusyChange]);

  const reloadCurrent = async () => {
    if (pending || admitted.current || reloadInFlight.current) return;
    reloadInFlight.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      const latestDocs = await onReload();
      const latest = latestDocs.find(
        (entry) => entry.slug === slug && entry.locale === locale,
      );
      const next = {
        title: latest?.title ?? "",
        version: latest?.version ?? "",
        body: latest?.body ?? "",
      };
      setTitle(next.title);
      setVersion(next.version);
      setBody(next.body);
      setBaseline(next);
      setExpectedUpdatedAt(latest ? new Date(latest.updatedAt) : null);
      resetValidation();
      upsert.reset();
    } catch (error) {
      const clientError: ClientErrorLike =
        typeof error === "string"
          ? { message: error }
          : typeof error === "object" && error !== null
            ? error
            : undefined;
      setReloadError(
        localizeClientError(
          clientError,
          uiLocale,
          formatClientError(clientError, (key) => t(key)),
        ),
      );
    } finally {
      reloadInFlight.current = false;
      setReloading(false);
    }
  };

  const dirty =
    title !== baseline.title ||
    version !== baseline.version ||
    body !== baseline.body;
  useUnsavedChangesGuard(dirty && !effectiveReadOnly);
  const titleInvalid = attempted && !title.trim();
  const bodyInvalid = attempted && !body.trim();
  const titleErrorId = `${fieldId}-title-error`;
  const bodyErrorId = `${fieldId}-body-error`;
  const queuedId = queuedApprovalId(upsert.error);
  const saveConflict =
    upsert.error?.data?.code === "CONFLICT" && !queuedId;

  return (
    <div className="space-y-3">
      <form
        ref={formRef}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (
            admitted.current ||
            effectiveReadOnly ||
            !editableSlug ||
            !dirty ||
            pending ||
            refreshFailed
          )
            return;
          if (!title.trim() || !body.trim()) {
            markAttempted();
            return;
          }
          resetValidation();
          admitted.current = true;
          upsert.mutate({
            slug: editableSlug,
            locale,
            title: title.trim(),
            version: version.trim() || null,
            body,
            expectedUpdatedAt,
          });
        }}
      >
        <fieldset
          disabled={effectiveReadOnly || pending || refreshFailed}
          aria-busy={pending}
          className="min-w-0 space-y-3"
        >
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1 basis-64">
              <label className="block" htmlFor={`${fieldId}-title`}>
                <span className="label">
                  {t("admin.policies.editor.titleLabel")}
                </span>
                <input
                  id={`${fieldId}-title`}
                  lang={locale}
                  dir={localeDirection(locale)}
                  className="input w-full text-lg font-semibold"
                  aria-invalid={titleInvalid || undefined}
                  aria-describedby={titleInvalid ? titleErrorId : undefined}
                  value={title}
                  readOnly={effectiveReadOnly}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t("admin.policies.editor.titlePlaceholder")}
                />
              </label>
              <FieldError id={titleErrorId}>
                {titleInvalid ? t("formValidation.titleRequired") : null}
              </FieldError>
            </div>
            <label
              className="max-w-full min-w-0"
              htmlFor={`${fieldId}-version`}
            >
              <span className="label">
                {t("admin.policies.editor.versionLabel")}
              </span>
              <input
                id={`${fieldId}-version`}
                className="input field-auto-bounded [--field-min-width:10rem]"
                value={version}
                readOnly={effectiveReadOnly}
                onChange={(e) => setVersion(e.target.value)}
                placeholder={t("admin.policies.editor.versionPlaceholder")}
              />
            </label>
          </div>
          <p className="muted text-xs">
            {t("admin.policies.editor.slugLabel")} <code>{slug}</code> ·{" "}
            <code>{locale}</code>
            {doc ? (
              <>
                {" "}
                {t("admin.policies.editor.lastEdited", {
                  date: programFormat.dateTime(new Date(doc.updatedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
                {doc.updatedBy
                  ? " " +
                    t("admin.policies.editor.editedBy", {
                      who: doc.updatedBy.name ?? doc.updatedBy.email,
                    })
                  : ""}
              </>
            ) : (
              <> · {t("admin.policies.editor.notTranslated")}</>
            )}
          </p>
          <div>
            <label className="block" htmlFor={`${fieldId}-body`}>
              <span className="label">
                {t("admin.policies.editor.bodyLabel")}
              </span>
              <textarea
                id={`${fieldId}-body`}
                lang={locale}
                dir={localeDirection(locale)}
                className="textarea w-full font-mono text-base lg:text-xs"
                rows={18}
                aria-invalid={bodyInvalid || undefined}
                aria-describedby={bodyInvalid ? bodyErrorId : undefined}
                value={body}
                readOnly={effectiveReadOnly}
                onChange={(e) => setBody(e.target.value)}
                placeholder={t("admin.policies.editor.bodyPlaceholder")}
              />
            </label>
            <FieldError id={bodyErrorId}>
              {bodyInvalid ? t("formValidation.requiredField") : null}
            </FieldError>
          </div>
          {!effectiveReadOnly && (
            <FormActions>
              <button
                type="submit"
                className="btn-primary btn-sm"
                disabled={!dirty || pending || refreshFailed}
              >
                {upsert.isPending
                  ? t("admin.policies.editor.saving")
                  : identity.data?.role === "COORDINATOR"
                    ? t("approvals.requestAdmin")
                    : t("admin.policies.editor.save")}
              </button>
              {dirty && (
                <span className="muted text-sm">
                  {t("admin.policies.editor.unsaved")}
                </span>
              )}
              {upsert.isSuccess && !dirty && !refreshing && !refreshFailed && (
                <StatusToast
                  tone="success"
                  announcement="status"
                  onDismiss={() => upsert.reset?.()}
                >
                  {t("admin.policies.editor.saved")}
                </StatusToast>
              )}
              {upsert.error && !queuedId && !saveConflict && (
                <StatusToast
                  tone="error"
                  announcement="alert"
                  onDismiss={() => upsert.reset?.()}
                >
                  {localizeClientError(
                    upsert.error,
                    uiLocale,
                    formatClientError(upsert.error, (key) => t(key)),
                  )}
                </StatusToast>
              )}
            </FormActions>
          )}
        </fieldset>
      </form>
      {queuedId && <QueuedApprovalNotice approvalId={queuedId} />}
      {!effectiveReadOnly && saveConflict && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button disabled={pending} onClick={() => void reloadCurrent()}>
              {t("academics.reload")}
            </Button>
          }
        >
          {t("errorRecovery.conflict")}
        </InlineNotice>
      )}
      {!effectiveReadOnly && reloadError && (
        <p role="alert" className="text-sm text-red-600">
          {reloadError}
        </p>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button disabled={refreshing} onClick={() => void refreshSaved()}>
              {t("admin.policies.editor.retryRefresh")}
            </Button>
          }
        >
          {t("admin.policies.editor.refreshFailed")}
        </InlineNotice>
      )}
    </div>
  );
}

/** A read-only modal rendering an archived version's body. */
function ArchiveModal({
  doc,
  onClose,
}: {
  doc: ArchiveDoc;
  onClose: () => void;
}) {
  return (
    <ProfileDialog
      title={`${doc.title}${doc.version ? ` · ${doc.version}` : ""}`}
      onClose={onClose}
    >
      {/* Read the explicitly selected archive, even when its locale differs
            from the interface. CurrentPolicyDialog's fallback does not apply. */}
      <div
        lang={doc.locale}
        className="text-sm leading-relaxed [overflow-wrap:anywhere] text-slate-700"
      >
        <Markdown>{doc.body}</Markdown>
      </div>
    </ProfileDialog>
  );
}

/** Collapsible list of a policy version's earlier (archived) copies for one locale. */
function VersionHistory({ archives }: { archives: ArchiveDoc[] }) {
  const programFormat = useFormatter();
  const t = useTranslations();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [viewing, setViewing] = useState<ArchiveDoc | null>(null);

  return (
    <div className="border-t border-slate-100 pt-3">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-600 lg:min-h-8"
      >
        <DisclosureIcon open={open} />
        {t("admin.policies.history")} ({archives.length})
      </button>
      {open && (
        <div id={panelId}>
          {archives.length === 0 ? (
            <p className="muted mt-2 text-sm">
              {t("admin.policies.historyEmpty")}
            </p>
          ) : (
            <ul className="mt-2 divide-y divide-slate-100">
              {archives.map((a) => (
                <li
                  key={a.id}
                  className="flex items-center justify-between gap-3 py-1.5 text-sm"
                >
                  <span className="muted">
                    {t("admin.policies.archivedOn", {
                      date: programFormat.dateTime(new Date(a.archivedAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                      }),
                    })}
                    {a.version ? ` · ${a.version}` : ""}
                    {a.archivedByName ? ` · ${a.archivedByName}` : ""}
                  </span>
                  <button
                    type="button"
                    className="link inline-flex min-h-11 shrink-0 items-center text-xs lg:min-h-8"
                    onClick={() => setViewing(a)}
                  >
                    {t("admin.policies.viewArchived")}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {viewing && (
        <ArchiveModal doc={viewing} onClose={() => setViewing(null)} />
      )}
    </div>
  );
}

type LangInfo = { code: string; label: string };

/** Default policy language — always present; the fallback shown when a language isn't translated. */
const DEFAULT_LOCALE = "en";

/**
 * One policy (slug). Only languages that have actually been added are selectable; the rest are
 * added on demand via the "Add language" picker (which opens a blank draft for that language).
 * Languages follow the order set on /localization (admins reorder there). The default language
 * can't be removed — it's the fallback for untranslated languages.
 */
function PolicyCard({
  slug,
  byLocale,
  archivesByLocale,
  languages,
  readOnly,
  onSaved,
  onReload,
  archivesReady,
  rememberedLocale,
  onRememberLocale,
}: {
  slug: string;
  byLocale: Map<string, PolicyDoc>;
  archivesByLocale: Map<string, ArchiveDoc[]>;
  languages: LangInfo[];
  readOnly: boolean;
  onSaved: () => Promise<unknown>;
  onReload: () => Promise<PolicyDoc[]>;
  archivesReady: boolean;
  rememberedLocale?: string;
  onRememberLocale: (locale: string) => void;
}) {
  const t = useTranslations();
  const uiLocale = useSafeLocale();
  const editableSlug = isPolicySlug(slug) ? slug : null;
  const review = useActionReview();
  const [deleteRefreshFailed, setDeleteRefreshFailed] = useState(false);
  const [deleteRefreshing, setDeleteRefreshing] = useState(false);
  const [deleteReloading, setDeleteReloading] = useState(false);
  const [deleteReloadError, setDeleteReloadError] = useState<string | null>(
    null,
  );
  const [deleteConflictLocale, setDeleteConflictLocale] = useState<
    string | null
  >(null);
  const [syncedDocs, setSyncedDocs] = useState<
    Record<string, { revision: number; doc: PolicyDoc | undefined }>
  >({});
  const refreshDeleted = async () => {
    setDeleteRefreshing(true);
    try {
      await onSaved();
      setDeleteRefreshFailed(false);
    } catch {
      // Removing a locale is also an accepted write; retry its reads, not Delete.
      setDeleteRefreshFailed(true);
    } finally {
      setDeleteRefreshing(false);
    }
  };
  const del = api.admin.deletePolicyLocale.useMutation();
  const currentDocFor = (locale: string): PolicyDoc | undefined => {
    const fromQuery = byLocale.get(locale);
    const synced = syncedDocs[locale];
    if (!synced) return fromQuery;
    if (!synced.doc) return fromQuery;
    if (!fromQuery) return synced.doc;
    return new Date(fromQuery.updatedAt).getTime() >=
      new Date(synced.doc.updatedAt).getTime()
      ? fromQuery
      : synced.doc;
  };
  const clearSyncedLocale = (locale: string) => {
    setSyncedDocs((previous) => {
      if (!Object.hasOwn(previous, locale)) return previous;
      const next = { ...previous };
      delete next[locale];
      return next;
    });
  };
  const reloadAfterDeleteConflict = async () => {
    if (deleteReloading || deleteRefreshing || del.isPending) return;
    const targetLocale = deleteConflictLocale ?? effectiveActive;
    setDeleteReloading(true);
    setDeleteReloadError(null);
    try {
      const latestDocs = await onReload();
      const latest = latestDocs.find(
        (entry) => entry.slug === slug && entry.locale === targetLocale,
      );
      if (latest) {
        // Remount only the conflicted locale editor with the freshly fetched snapshot
        // so sibling locale drafts stay untouched while stale expectedUpdatedAt clears.
        setSyncedDocs((previous) => ({
          ...previous,
          [targetLocale]: {
            revision: (previous[targetLocale]?.revision ?? 0) + 1,
            doc: latest,
          },
        }));
      } else {
        clearSyncedLocale(targetLocale);
        setVisited((previous) =>
          previous.filter((entry) => entry !== targetLocale),
        );
        setActive((current) =>
          current === targetLocale ? DEFAULT_LOCALE : current,
        );
      }
      setDeleteConflictLocale(null);
      del.reset();
    } catch (error) {
      const clientError: ClientErrorLike =
        typeof error === "string"
          ? { message: error }
          : typeof error === "object" && error !== null
            ? error
            : undefined;
      setDeleteReloadError(
        localizeClientError(
          clientError,
          uiLocale,
          formatClientError(clientError, (key) => t(key)),
        ),
      );
    } finally {
      setDeleteReloading(false);
    }
  };

  const codes = languages.map((l) => l.code);
  const labelFor = (code: string) =>
    languages.find((l) => l.code === code)?.label ?? code;

  // Languages this policy already has, in the configured order; any stranded ones (a doc for a
  // language no longer listed) are kept at the end so they stay editable.
  const existing = [
    DEFAULT_LOCALE,
    ...codes.filter((c) => c !== DEFAULT_LOCALE && byLocale.has(c)),
    ...[...byLocale.keys()].filter(
      (c) => c !== DEFAULT_LOCALE && !codes.includes(c),
    ),
  ];
  // Languages the editor has opened a blank draft for (not yet saved).
  const [drafts, setDrafts] = useState<string[]>([]);
  const available = [
    ...existing,
    ...drafts.filter((d) => !existing.includes(d)),
  ];
  const notAdded = codes.filter((c) => !available.includes(c));

  const preferredLocale =
    rememberedLocale ??
    (byLocale.has(uiLocale)
      ? uiLocale
      : byLocale.has(DEFAULT_LOCALE)
        ? DEFAULT_LOCALE
        : (existing.find((locale) => byLocale.has(locale)) ?? DEFAULT_LOCALE));

  const [active, setActive] = useState<string>(() => preferredLocale);
  const [previousRememberedLocale, setPreviousRememberedLocale] =
    useState(rememberedLocale);
  if (previousRememberedLocale !== rememberedLocale) {
    setPreviousRememberedLocale(rememberedLocale);
    // A changed/restored navigation scope selects only its own remembered locale.
    setActive(preferredLocale);
  }
  const [visited, setVisited] = useState<string[]>([]);
  const [busyLocales, setBusyLocales] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onBusyChange = useCallback((locale: string, pending: boolean) => {
    setBusyLocales((previous) => {
      if (previous.has(locale) === pending) return previous;
      const next = new Set(previous);
      if (pending) next.add(locale);
      else next.delete(locale);
      return next;
    });
  }, []);
  const changeLocale = (locale: string) => {
    if (locale !== active && deleteConflictLocale !== null) {
      setDeleteConflictLocale(null);
      setDeleteReloadError(null);
      del.reset();
    }
    setVisited((previous) => [...new Set([...previous, active, locale])]);
    setActive(locale);
    // A newly added language owns an unsaved form; do not reopen it on return.
    if (existing.includes(locale)) onRememberLocale(locale);
  };
  const effectiveActive = available.includes(active) ? active : DEFAULT_LOCALE;
  const heading =
    byLocale.get(effectiveActive)?.title ??
    byLocale.get(uiLocale)?.title ??
    byLocale.get(DEFAULT_LOCALE)?.title ??
    byLocale.values().next().value?.title ??
    (slug === "tutee-policy"
      ? t("admin.policies.studentTitle")
      : slug === "tutor-policy"
        ? t("admin.policies.tutorTitle")
        : slug);
  const isDraft = !byLocale.has(effectiveActive);
  const deleteConflict =
    deleteConflictLocale === effectiveActive &&
    del.error?.data?.code === "CONFLICT" &&
    !del.error.data.approvalId;

  return (
    <section className="card space-y-3 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="section-title">{heading}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm">
            <span className="muted">{t("admin.policies.languageLabel")}</span>
            <select
              value={effectiveActive}
              onChange={(e) => changeLocale(e.target.value)}
              className="select field-auto min-w-32"
            >
              {available.map((l) => (
                <option
                  key={l}
                  value={l}
                  lang={l !== DEFAULT_LOCALE ? l : undefined}
                  translate={l !== DEFAULT_LOCALE ? "no" : undefined}
                >
                  {labelFor(l)}
                  {l === DEFAULT_LOCALE
                    ? ` (${t("admin.policies.defaultBadge")})`
                    : ""}
                </option>
              ))}
            </select>
          </label>
          {!readOnly && notAdded.length > 0 && (
            <select
              value=""
              aria-label={t("admin.policies.addLanguage")}
              onChange={(e) => {
                const l = e.target.value;
                if (!l) return;
                setDrafts((d) => [...d, l]);
                changeLocale(l);
              }}
              className="select field-auto min-w-40"
            >
              <option value="">{t("admin.policies.addLanguage")}</option>
              {notAdded.map((l) => (
                <option key={l} value={l} lang={l} translate="no">
                  {labelFor(l)}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>
      {/* Keep opened locale owners mounted, including mutation callbacks. Hidden
          drafts remain independent; an explicit discard/removal releases them. */}
      {available
        .filter(
          (locale) => locale === effectiveActive || visited.includes(locale),
        )
        .map((locale) => {
          const synced = syncedDocs[locale];
          const displayDoc = currentDocFor(locale);
          return (
            <div key={locale} hidden={locale !== effectiveActive}>
              <PolicyVersionEditor
                key={`${locale}:${synced?.revision ?? 0}`}
                slug={slug}
                locale={locale}
                doc={displayDoc}
                initialDoc={synced ? synced.doc : displayDoc}
                readOnly={
                  readOnly ||
                  deleteRefreshFailed ||
                  deleteRefreshing ||
                  deleteReloading ||
                  del.isPending
                }
                onSaved={onSaved}
                onReload={onReload}
                onBusyChange={onBusyChange}
              />
            </div>
          );
        })}
      {!readOnly && editableSlug && effectiveActive !== DEFAULT_LOCALE && (
        <div>
          {isDraft ? (
            <button
              type="button"
              className="link inline-flex min-h-11 items-center text-xs lg:min-h-8"
              disabled={busyLocales.has(effectiveActive)}
              onClick={() => {
                setDrafts((d) => d.filter((x) => x !== effectiveActive));
                setVisited((previous) =>
                  previous.filter((locale) => locale !== effectiveActive),
                );
                setActive(DEFAULT_LOCALE);
              }}
            >
              {t("admin.policies.discardLanguage")}
            </button>
          ) : (
            <button
              type="button"
              className="link-danger inline-flex min-h-11 items-center text-xs lg:min-h-8"
              disabled={
                del.isPending ||
                review.busy ||
                review.blocked(`${slug}:${effectiveActive}`) ||
                deleteRefreshing ||
                deleteRefreshFailed ||
                deleteReloading ||
                busyLocales.has(effectiveActive)
              }
              onClick={() => {
                const locale = effectiveActive;
                const targetDoc = currentDocFor(locale);
                if (
                  !targetDoc ||
                  busyLocales.has(locale) ||
                  del.isPending ||
                  review.busy ||
                  review.blocked(`${slug}:${locale}`) ||
                  deleteRefreshing ||
                  deleteRefreshFailed ||
                  deleteReloading
                )
                  return;
                const capturedUpdatedAt = new Date(targetDoc.updatedAt);
                review.open({
                  key: `${slug}:${locale}`,
                  title: t("admin.policies.confirmRemoveLanguage", {
                    lang: labelFor(locale),
                  }),
                  description: t("admin.policies.confirmRemoveLanguage", {
                    lang: labelFor(locale),
                  }),
                  confirmLabel: t("common.delete"),
                  confirmVariant: "danger",
                  commit: async () => {
                    try {
                      const result = await del.mutateAsync({
                        slug: editableSlug,
                        locale,
                        expectedUpdatedAt: capturedUpdatedAt,
                      });
                      clearSyncedLocale(locale);
                      setDeleteConflictLocale(null);
                      setDeleteReloadError(null);
                      setVisited((previous) =>
                        previous.filter((entry) => entry !== locale),
                      );
                      setActive(DEFAULT_LOCALE);
                      return result;
                    } catch (error) {
                      const data = (
                        error as {
                          data?: { code?: string; approvalId?: string };
                        } | null
                      )?.data;
                      if (data?.code === "CONFLICT" && !data.approvalId) {
                        setDeleteConflictLocale(locale);
                      }
                      throw error;
                    }
                  },
                  refresh: refreshDeleted,
                  approvalId: queuedApprovalId,
                  repeatAfterRefresh: true,
                });
              }}
            >
              {t("admin.policies.removeLanguage")}
            </button>
          )}
        </div>
      )}
      {archivesReady && (
        <VersionHistory
          archives={archivesByLocale.get(effectiveActive) ?? []}
        />
      )}
      {deleteConflict && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              disabled={deleteReloading || deleteRefreshing || del.isPending}
              onClick={() => void reloadAfterDeleteConflict()}
            >
              {t("admin.policies.editor.retryRefresh")}
            </Button>
          }
        >
          {t("errorRecovery.conflict")}
        </InlineNotice>
      )}
      {deleteReloadError && (
        <p role="alert" className="text-sm text-red-600">
          {deleteReloadError}
        </p>
      )}
      {deleteRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              disabled={deleteRefreshing}
              onClick={() => void refreshDeleted()}
            >
              {t("admin.policies.editor.retryRefresh")}
            </Button>
          }
        >
          {t("managementRecovery.refreshFailed", { section: heading })}
        </InlineNotice>
      )}
      {queuedApprovalId(del.error) && (
        <QueuedApprovalNotice approvalId={queuedApprovalId(del.error)} />
      )}
      {review.dialog}
    </section>
  );
}

export default function PoliciesPage() {
  const t = useTranslations();
  const viewerReadOnly = useReadOnly();
  const identity = api.account.me.useQuery();
  const readOnly =
    viewerReadOnly ||
    !!identity.error ||
    !["HEAD", "ADMIN", "COORDINATOR"].includes(identity.data?.role ?? "");
  // A temporary identity read failure disables editing without deleting already
  // opened seed-free form owners. A definitive access denial still hides them.
  const canSeedPolicies =
    !viewerReadOnly &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(identity.data?.role ?? "");
  const queryClient = useQueryClient();
  const [denied, setDenied] = useState({ policies: false, archives: false });
  const utils = api.useUtils();
  const policies = api.admin.policies.useQuery(undefined, {
    enabled: !denied.policies,
  });
  const archives = api.admin.policyArchives.useQuery(undefined, {
    enabled: !denied.archives,
  });
  const languages = api.i18n.languages.useQuery();
  // This route survives revoked private children. An accepted write whose read
  // fails must still have a read-only recovery path after those children unmount.
  const refreshGeneration = useRef(0);
  const [recovery, setRecovery] = useState({
    required: false,
    orphaned: false,
    pending: false,
    denied: false,
    accessEpoch: 0,
  });
  const invalidate = async () => {
    const generation = ++refreshGeneration.current;
    const ownerEpoch = recovery.accessEpoch;
    setRecovery((current) => ({
      ...current,
      pending: true,
      required: true,
      orphaned:
        current.orphaned ||
        current.denied ||
        current.accessEpoch !== ownerEpoch,
    }));
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.admin.policies),
        () => invalidateAndReport(utils.admin.policyArchives),
      ]);
      if (generation === refreshGeneration.current) {
        // Invalidating disabled/removed queries can complete without a read.
        // Only explicit refetch recovery can release an orphaned accepted write.
        setRecovery((current) => ({ ...current, required: current.orphaned }));
      }
    } catch (error) {
      if (generation === refreshGeneration.current) {
        setRecovery((current) => ({ ...current, required: true }));
      }
      throw error;
    } finally {
      if (generation === refreshGeneration.current) {
        setRecovery((current) => ({ ...current, pending: false }));
      }
    }
  };
  const recoverOrphanedWrite = async () => {
    if (recovery.pending) return;
    const generation = ++refreshGeneration.current;
    setRecovery((current) => ({ ...current, pending: true }));
    try {
      const results = await settleRefreshes([
        () =>
          identity
            .refetch({ throwOnError: true })
            .then((result) => !result.error && result.data !== undefined),
        () =>
          policies
            .refetch({ throwOnError: true })
            .then((result) => !result.error && result.data !== undefined),
        () =>
          archives
            .refetch({ throwOnError: true })
            .then((result) => !result.error && result.data !== undefined),
      ]);
      if (results.some((success) => !success)) {
        throw new Error(
          "Policy recovery requires successful identity and policy reads.",
        );
      }
      if (generation === refreshGeneration.current) {
        setRecovery((current) => ({
          ...current,
          required: false,
          orphaned: false,
        }));
      }
    } catch {
      // Keep the accepted-write latch; this action never repeats a mutation.
    } finally {
      if (generation === refreshGeneration.current) {
        setRecovery((current) => ({ ...current, pending: false }));
      }
    }
  };
  const reloadPolicies = async (): Promise<PolicyDoc[]> => {
    const latest = await refreshAndRead(
      utils.admin.policies,
      undefined,
      [() => utils.admin.policyArchives.invalidate()],
      {
        queryClient,
        queryKey: resolveTrpcQueryKey(api.admin.policies, undefined),
      },
    );
    return latest;
  };
  const accessState = (query: {
    error: unknown;
    isSuccess?: boolean;
    isFetching?: boolean;
    data: unknown;
  }) => ({
    error: query.error,
    isSuccess: query.isSuccess ?? (!query.error && query.data !== undefined),
    isFetching: query.isFetching,
  });
  const identityAccess = accessState(identity);
  const policyDenied = useSessionAccessDenied(
    identityAccess,
    accessState(policies),
  );
  const archiveDenied = useSessionAccessDenied(
    identityAccess,
    accessState(archives),
  );
  if (recovery.denied !== policyDenied) {
    setRecovery({
      ...recovery,
      denied: policyDenied,
      accessEpoch: recovery.accessEpoch + (policyDenied ? 1 : 0),
      orphaned:
        recovery.orphaned ||
        (policyDenied && (recovery.required || recovery.pending)),
    });
  }
  if (denied.policies !== policyDenied || denied.archives !== archiveDenied) {
    setDenied({ policies: policyDenied, archives: archiveDenied });
  }
  useEffect(() => {
    if (policyDenied) {
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.policies, undefined, "query"),
        exact: true,
      });
    }
  }, [policyDenied, queryClient]);
  useEffect(() => {
    if (archiveDenied) {
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.policyArchives, undefined, "query"),
        exact: true,
      });
    }
  }, [archiveDenied, queryClient]);

  // A seed-free installation still needs editors for both required policies. Wait for
  // the query before mounting them so a blank draft cannot hide subsequently loaded text.
  const groups = useMemo(() => {
    const m = new Map<string, Map<string, PolicyDoc>>();
    if (!policies.data || policyDenied) return m;
    if (canSeedPolicies) {
      m.set("tutee-policy", new Map());
      m.set("tutor-policy", new Map());
    }
    for (const doc of policies.data ?? []) {
      const inner = m.get(doc.slug) ?? new Map<string, PolicyDoc>();
      inner.set(doc.locale, doc);
      m.set(doc.slug, inner);
    }
    return m;
  }, [policies.data, canSeedPolicies, policyDenied]);

  // Group archives into slug -> (locale -> [archives newest-first]).
  const archiveGroups = useMemo(() => {
    const m = new Map<string, Map<string, ArchiveDoc[]>>();
    for (const a of archives.data ?? []) {
      const inner = m.get(a.slug) ?? new Map<string, ArchiveDoc[]>();
      const list = inner.get(a.locale) ?? [];
      list.push(a);
      inner.set(a.locale, list);
      m.set(a.slug, inner);
    }
    return m;
  }, [archives.data]);

  const [rememberedLocales, setRememberedLocales] = useSessionViewState<
    Record<string, string>
  >({
    id: "policies.locales.v1",
    initialState: {},
    enabled: !policyDenied,
    restoreReady: policies.data !== undefined && languages.data !== undefined,
    parse: (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const result: Record<string, string> = {};
      for (const [slug, candidate] of Object.entries(value).slice(-20)) {
        const locale: unknown = candidate;
        const policy = groups.get(slug);
        if (
          policy &&
          typeof locale === "string" &&
          (locale === DEFAULT_LOCALE || policy.has(locale))
        )
          result[slug] = locale;
      }
      return result;
    },
  });
  useSessionPageScroll({
    id: "policies",
    scope: JSON.stringify(rememberedLocales),
    ready:
      policies.data !== undefined &&
      archives.data !== undefined &&
      languages.data !== undefined,
    enabled: !policyDenied && !archiveDenied,
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">{t("admin.policies.title")}</h1>
        <p className="muted mt-1">{t("admin.policies.subtitle")}</p>
      </div>

      {recovery.required && recovery.orphaned && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              disabled={recovery.pending}
              onClick={() => void recoverOrphanedWrite()}
            >
              {t("admin.policies.editor.retryRefresh")}
            </Button>
          }
        >
          {t("managementRecovery.refreshFailed", {
            section: t("admin.policies.title"),
          })}
        </InlineNotice>
      )}
      {policyDenied ? (
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", {
            section: t("admin.policies.title"),
          })}
          action={
            <Button
              disabled={policies.isFetching}
              onClick={() => void policies.refetch()}
            >
              {t("managementRecovery.retry", {
                section: t("admin.policies.title"),
              })}
            </Button>
          }
        />
      ) : (
        <QueryFeedback
          hasData={policies.data !== undefined}
          loading={policies.data === undefined}
          error={!!policies.error}
          retrying={policies.isFetching}
          loadingTitle={t("managementRecovery.loading", {
            section: t("admin.policies.title"),
          })}
          errorTitle={t(
            policies.data === undefined
              ? "managementRecovery.loadFailed"
              : "managementRecovery.refreshFailed",
            { section: t("admin.policies.title") },
          )}
          retryLabel={t("managementRecovery.retry", {
            section: t("admin.policies.title"),
          })}
          onRetry={() => void policies.refetch()}
        />
      )}
      {!policyDenied && groups.size > 0 && (
        <>
          {archiveDenied ? (
            <StatePanel
              kind="denied"
              title={t("managementRecovery.denied", {
                section: t("admin.policies.history"),
              })}
              action={
                <Button
                  disabled={archives.isFetching}
                  onClick={() => void archives.refetch()}
                >
                  {t("managementRecovery.retry", {
                    section: t("admin.policies.history"),
                  })}
                </Button>
              }
            />
          ) : (
            <QueryFeedback
              hasData={archives.data !== undefined}
              loading={archives.data === undefined}
              error={!!archives.error}
              retrying={archives.isFetching}
              loadingTitle={t("managementRecovery.loading", {
                section: t("admin.policies.history"),
              })}
              errorTitle={t(
                archives.data === undefined
                  ? "managementRecovery.loadFailed"
                  : "managementRecovery.refreshFailed",
                { section: t("admin.policies.history") },
              )}
              retryLabel={t("managementRecovery.retry", {
                section: t("admin.policies.history"),
              })}
              onRetry={() => void archives.refetch()}
            />
          )}
          <QueryFeedback
            hasData={languages.data !== undefined}
            loading={languages.data === undefined}
            error={!!languages.error}
            retrying={languages.isFetching}
            loadingTitle={t("managementRecovery.loading", {
              section: t("localization.languagesHeading"),
            })}
            errorTitle={t(
              languages.data === undefined
                ? "managementRecovery.loadFailed"
                : "managementRecovery.refreshFailed",
              { section: t("localization.languagesHeading") },
            )}
            retryLabel={t("managementRecovery.retry", {
              section: t("localization.languagesHeading"),
            })}
            onRetry={() => void languages.refetch()}
          />
        </>
      )}
      {[...groups.entries()].map(([slug, byLocale]) => (
        <PolicyCard
          key={`${identity.data?.id ?? "unknown"}:${slug}`}
          slug={slug}
          byLocale={byLocale}
          archivesByLocale={archiveGroups.get(slug) ?? new Map()}
          languages={languages.data ?? []}
          readOnly={readOnly || recovery.orphaned}
          onSaved={invalidate}
          onReload={reloadPolicies}
          archivesReady={archives.data !== undefined && !archiveDenied}
          rememberedLocale={rememberedLocales[slug]}
          onRememberLocale={(locale) =>
            setRememberedLocales((previous) => ({
              ...previous,
              [slug]: locale,
            }))
          }
        />
      ))}
      {groups.size === 0 &&
        policies.data !== undefined &&
        !policies.error &&
        !policyDenied && <p className="muted">{t("admin.policies.empty")}</p>}
    </div>
  );
}

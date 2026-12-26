"use client";

import { useId } from "react";
import dynamic from "next/dynamic";
import { useLocale, useTranslations } from "next-intl";
import { NativeDialog, useDialogBusy } from "./ui/modal";
import { ScrollCueContainer } from "./ui/scroll-cue-container";
import {
  DynamicChunkBoundary,
  DynamicLoadingStatus,
} from "./ui/dynamic-boundary";

const createMarkdown = () =>
  dynamic(() => import("./markdown").then((module) => module.Markdown), {
    loading: (props) => <DynamicLoadingStatus {...props} />,
  });
const InitialMarkdown = createMarkdown();

/** Read-only policy viewer: native modality traps focus and keeps the page inert. */
export function CurrentPolicyDialog({
  documents,
  loading,
  error,
  onRetry,
  onClose,
}: {
  documents?: {
    locale: string;
    title: string;
    body: string;
    version?: string | null;
  }[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const busy = useDialogBusy();
  const titleId = useId();
  const document =
    documents?.find((doc) => doc.locale === locale && doc.body.trim()) ??
    documents?.find((doc) => doc.locale === "en" && doc.body.trim()) ??
    documents?.find((doc) => doc.body.trim());

  // Hide cached content while refreshing or on failure rather than label it latest.
  const ready = !loading && !error && document;
  return (
    <NativeDialog
      labelledBy={titleId}
      onClose={onClose}
      closeOnBackdrop
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-950/60 open:flex open:flex-col"
    >
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 px-5 py-3">
        <div className="min-w-0 self-center">
          <h2 id={titleId} className="text-xl font-bold break-words">
            {ready ? document.title : t("workflows.policy")}
          </h2>
          {ready && document.version && (
            <span className="badge-slate mt-2">{document.version}</span>
          )}
        </div>
        <button
          type="button"
          data-dialog-autofocus
          onClick={onClose}
          disabled={busy}
          aria-label={t("public.policy.close")}
          className="btn-secondary min-h-11 min-w-11 shrink-0"
        >
          ✕
        </button>
      </header>
      <ScrollCueContainer
        fadeSize="md"
        railEndClassName="end-1"
        className="min-h-0 flex-1"
        syncKey={`${loading}:${error}:${ready ? document.body.length : 0}`}
        viewportProps={{
          role: "region",
          "aria-labelledby": titleId,
          "aria-busy": loading,
          tabIndex: 0,
        }}
        scrollClassName="focus-visible:ring-focus-ring px-5 py-4 text-sm leading-relaxed focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2"
      >
        {loading ? (
          <p role="status">{t("workflows.loading")}</p>
        ) : !ready ? (
          <div>
            <p role="alert">{t("workflow.policyLoadError")}</p>
          </div>
        ) : (
          <DynamicChunkBoundary
            initialLoader={InitialMarkdown}
            createLoader={createMarkdown}
            render={(LoadedMarkdown) => (
              <LoadedMarkdown>{document.body}</LoadedMarkdown>
            )}
          />
        )}
      </ScrollCueContainer>
      {/* Refresh is a read-only action and remains reachable beside the reader,
          independently of its content scroll position or recovery state. */}
      <footer className="flex shrink-0 justify-end border-t border-slate-200 px-5 py-3">
        <button
          type="button"
          className="btn-secondary min-h-11 lg:min-h-10"
          onClick={onRetry}
          disabled={busy || loading}
        >
          {t("workflow.policyRefresh")}
        </button>
      </footer>
    </NativeDialog>
  );
}

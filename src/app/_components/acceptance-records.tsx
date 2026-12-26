"use client";
import { useState } from "react";
import dynamic from "next/dynamic";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { localizedSnapshot } from "~/lib/policy-evidence";
import {
  DynamicChunkBoundary,
  DynamicLoadingStatus,
} from "./ui/dynamic-boundary";

const createMarkdown = () =>
  dynamic(() => import("./markdown").then((module) => module.Markdown), {
    loading: (props) => <DynamicLoadingStatus {...props} />,
  });
const InitialMarkdown = createMarkdown();

type AcceptanceRow =
  RouterOutputs["student"]["acceptanceRecords"]["rows"][number];
type SnapshotDocument = AcceptanceRow["documents"][number];

function AcceptanceDocumentDetails({
  document,
  defaultOpen,
}: {
  document: SnapshotDocument;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="mt-3"
    >
      <summary className="min-h-11 cursor-pointer py-2 font-medium lg:min-h-8 lg:py-1">
        {document.title} · {document.locale}
        {document.version ? ` · ${document.version}` : ""}
      </summary>
      {open && (
        <div
          className="mt-3 max-h-80 overflow-y-auto rounded-lg bg-slate-50 p-3 [overflow-wrap:anywhere]"
          tabIndex={0}
        >
          <DynamicChunkBoundary
            initialLoader={InitialMarkdown}
            createLoader={createMarkdown}
            render={(LoadedMarkdown) => (
              <LoadedMarkdown>{document.body}</LoadedMarkdown>
            )}
          />
        </div>
      )}
    </details>
  );
}

function AcceptanceRecordRow({
  row,
  locale,
}: {
  row: AcceptanceRow;
  locale: string;
}) {
  const format = useFormatter();
  const t = useTranslations("policyHistory");
  const [open, setOpen] = useState(false);
  const doc = localizedSnapshot(row.documents, locale);
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="rounded-lg border border-slate-200 p-3 text-sm"
    >
      <summary className="min-h-11 cursor-pointer space-y-1 [overflow-wrap:anywhere] lg:min-h-8">
        <span className="font-medium">
          {doc?.title ??
            t(row.slug === "tutor-policy" ? "tutorPolicy" : "studentPolicy")}
          {doc?.version ? ` · ${doc.version}` : ""}
        </span>
        <span className="mt-1 block text-slate-600">
          {t("acceptedAt", {
            date: format.dateTime(row.acceptedAt, {
              dateStyle: "medium",
              timeStyle: "short",
            }),
          })}
        </span>
        <span className="mt-1 block text-xs text-slate-500">{t("expand")}</span>
      </summary>
      {open && (
        <>
          <p className="mt-3 [overflow-wrap:anywhere]">
            {t("signature", { name: row.signature })}
          </p>
          {row.documents.length === 0 ? (
            <p className="muted mt-3">{t("unavailable")}</p>
          ) : (
            row.documents.map((document) => (
              <AcceptanceDocumentDetails
                key={`${document.locale}:${doc?.locale ?? ""}`}
                document={document}
                defaultOpen={document.locale === doc?.locale}
              />
            ))
          )}
        </>
      )}
    </details>
  );
}

/** Mounted only inside the selected user's dialog. The user key resets pagination
 * and the API scopes every history page; current text never replaces past evidence. */
export function AcceptanceRecords({ userId }: { userId: string }) {
  const format = useFormatter();
  const locale = useLocale();
  const t = useTranslations("policyHistory");
  const [page, setPage] = useState(0);
  const query = api.student.acceptanceRecords.useQuery({ userId, page });
  return (
    <section className="space-y-4 border-t border-slate-200 pt-5">
      <h3 className="font-semibold">{t("title")}</h3>
      {query.isLoading && <p role="status">{t("loading")}</p>}
      {query.error && (
        <div role="alert">
          <p>{query.error.message}</p>
          <button
            className="btn-secondary mt-2"
            onClick={() => void query.refetch()}
          >
            {t("retry")}
          </button>
        </div>
      )}
      {query.data?.current.map((policy) => {
        const doc = localizedSnapshot(policy.documents, locale);
        return (
          <div key={policy.slug} className="rounded-lg bg-slate-50 p-3 text-sm">
            <p className="font-medium">
              {doc?.title ??
                t(
                  policy.slug === "tutor-policy"
                    ? "tutorPolicy"
                    : "studentPolicy",
                )}
              {doc?.version ? ` · ${doc.version}` : ""}
            </p>
            <p>
              {t(
                !policy.published
                  ? "unpublished"
                  : policy.acceptedAt
                    ? "currentAccepted"
                    : "pending",
              )}
            </p>
            {policy.acceptedAt && (
              <p className="muted">
                {format.dateTime(policy.acceptedAt, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </p>
            )}
          </div>
        );
      })}
      {query.data?.rows.length === 0 && (
        <p className="muted text-sm">{t("empty")}</p>
      )}
      {query.data?.rows.map((row) => (
        <AcceptanceRecordRow key={row.id} row={row} locale={locale} />
      ))}
      {query.data && (page > 0 || query.data.more) && (
        <div className="flex justify-between gap-3">
          <button
            className="btn-secondary btn-sm"
            disabled={page === 0}
            onClick={() => setPage((p) => p - 1)}
          >
            {t("previous")}
          </button>
          <button
            className="btn-secondary btn-sm"
            disabled={!query.data.more}
            onClick={() => setPage((p) => p + 1)}
          >
            {t("next")}
          </button>
        </div>
      )}
    </section>
  );
}

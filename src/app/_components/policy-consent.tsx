"use client";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { localeDirection } from "~/i18n/config";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { Markdown } from "./markdown";
import { api } from "~/trpc/react";
import { TimedActionDialog } from "./timed-action-dialog";
import { CurrentPolicyDialog } from "./current-policy-dialog";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { useSessionAccessDenied } from "./session-view-state";

function isAccessDeniedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("data" in error))
    return false;
  const data = error.data;
  return (
    typeof data === "object" &&
    data !== null &&
    "code" in data &&
    (data.code === "FORBIDDEN" || data.code === "UNAUTHORIZED")
  );
}

/** The server verifies the revision again on acceptance and on participation mutations. */
export function PolicyConsent({
  slug,
  children,
}: {
  slug: "tutor-policy" | "tutee-policy";
  children?: React.ReactNode;
}) {
  const t = useTranslations("workflows");
  const recovery = useTranslations("workflow");
  const participantRecovery = useTranslations("participantRecovery");
  const planning = useTranslations("sessionPlanning");
  const validationText = useTranslations("formValidation");
  const locale = useLocale();
  const headingId = useId();
  const errorId = useId();
  const signatureErrorId = useId();
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const queryClient = useContext(QueryClientContext);
  const [accessDenied, setAccessDenied] = useState(false);
  const [signature, setSignature] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [viewing, setViewing] = useState(false);
  const [acceptedRevision, setAcceptedRevision] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [retryingRefresh, setRetryingRefresh] = useState(false);
  const retryingRefreshRef = useRef(false);
  const retryingReadRef = useRef(false);
  const submitting = useRef(false);
  const retrySavedRefreshRef = useRef<
    (savedRevision?: string) => Promise<void>
  >(async () => undefined);
  const query = api.student.policy.useQuery(
    { slug },
    { enabled: !accessDenied },
  );
  const [acceptedToast, setAcceptedToast] = useState(false);
  const save = api.student.acceptPolicy.useMutation({
    onSuccess: async (_result, variables) => {
      setAcceptedRevision(variables.revision);
      setAcceptedToast(true);
      setConfirming(false);
      submitting.current = false;
      await retrySavedRefreshRef.current(variables.revision);
    },
    onError: () => {
      submitting.current = false;
    },
    onSettled: () => {
      submitting.current = false;
    },
  });
  const denied = useSessionAccessDenied(
    {
      ...query,
      isSuccess: Boolean(query.isSuccess) && !!query.data,
      queryKey: trpcQueryKey(api.student.policy, ["student", "policy"], {
        slug,
      }),
      denialKey: `policy-consent:${slug}`,
    },
    {
      error: save.error,
      isSuccess: !save.error,
      isFetching: Boolean(save.isPending) || retryingRefresh,
    },
  );
  // Reconcile authority before committing children so eviction cannot trigger
  // an immediate auto-refetch loop and denial stays latched until explicit Retry.
  if (accessDenied !== denied) setAccessDenied(denied);
  const evictDeniedCaches = useCallback(() => {
    if (!queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.student.policy, ["student", "policy"]),
      exact: false,
    });
  }, [queryClient]);
  useEffect(() => {
    if (!denied) return;
    evictDeniedCaches();
  }, [denied, evictDeniedCaches]);
  const readUnavailable =
    denied || !!query.error || (query.isSuccess && !query.data);
  const retrySavedRefresh = async (savedRevision?: string) => {
    if (retryingRefreshRef.current) return;
    retryingRefreshRef.current = true;
    setRetryingRefresh(true);
    const targetRevision = savedRevision ?? acceptedRevision;
    const trackPostSaveRefresh = targetRevision !== null;
    try {
      const result = await query.refetch({
        throwOnError: true,
        cancelRefetch: true,
      });
      const ok =
        !!result &&
        !result.isError &&
        !result.error &&
        result.isSuccess !== false &&
        result.data != null;
      if (!ok) {
        if (denied) evictDeniedCaches();
        if (trackPostSaveRefresh) setRefreshFailed(true);
        return;
      }
      if (save.error) save.reset?.();
      if (trackPostSaveRefresh) {
        if (
          result.data?.accepted ||
          result.data?.revision !== targetRevision
        ) {
          setAcceptedRevision(null);
          setRefreshFailed(false);
        } else {
          setRefreshFailed(true);
        }
      } else {
        setRefreshFailed(false);
      }
    } catch (err) {
      if (denied || isAccessDeniedError(err)) evictDeniedCaches();
      if (trackPostSaveRefresh) setRefreshFailed(true);
    } finally {
      retryingRefreshRef.current = false;
      setRetryingRefresh(false);
    }
  };
  useLayoutEffect(() => {
    retrySavedRefreshRef.current = retrySavedRefresh;
  });
  const retryRead = () => {
    if (retryingReadRef.current || query.isFetching) return;
    retryingReadRef.current = true;
    try {
      const pending: unknown = query.refetch();
      if (
        typeof pending === "object" &&
        pending !== null &&
        "then" in pending &&
        typeof (pending as PromiseLike<unknown>).then === "function"
      ) {
        return Promise.resolve(pending)
          .catch(() => {
            /* Query error state owns the failure notice. */
          })
          .finally(() => {
            retryingReadRef.current = false;
          });
      }
      retryingReadRef.current = false;
    } catch {
      retryingReadRef.current = false;
      /* Query error state owns the failure notice. */
    }
  };
  const activeDocument = query.data
    ? (query.data.documents.find((d) => d.locale === locale && d.body.trim()) ??
      query.data.documents.find((d) => d.locale === "en" && d.body.trim()) ??
      query.data.documents.find((d) => d.body.trim()))
    : undefined;
  // A lost read, missing data, or missing document retires this review intent.
  // Dialog cleanup releases its ticket; read-only Refresh must not reopen it.
  if ((readUnavailable || !query.data || !activeDocument) && confirming)
    setConfirming(false);
  // Clear post-save tracking once an authoritative read either confirms
  // acceptance or supersedes the saved revision with a newer publication.
  const acceptanceResolved =
    !readUnavailable &&
    query.data != null &&
    (query.data.accepted ||
      (acceptedRevision !== null && query.data.revision !== acceptedRevision));
  if (denied && viewing) setViewing(false);
  if (denied && signature) setSignature("");
  if ((denied || acceptanceResolved) && acceptedRevision !== null)
    setAcceptedRevision(null);
  if ((denied || acceptanceResolved) && refreshFailed)
    setRefreshFailed(false);
  // Keep the reader open if a refresh finds a newly published, unaccepted revision.
  // Closing it reveals the ordinary consent flow; reading never records acceptance.
  const reader =
    viewing && !denied ? (
      <CurrentPolicyDialog
        documents={query.data?.documents}
        loading={query.isFetching}
        error={readUnavailable}
        onRetry={() => void retryRead()}
        onClose={() => setViewing(false)}
      />
    ) : null;
  const deniedError = isAccessDeniedError(query.error)
    ? query.error
    : isAccessDeniedError(save.error)
      ? save.error
      : null;
  const panelErrorSource = denied ? deniedError : query.error;
  const panelErrorDetail = panelErrorSource?.message
    ? localizeAccountErrorOrFallback(panelErrorSource.message, locale, "") ||
      null
    : null;
  // Recovery only reads policy state. The signature remains owned above this
  // branch; unavailable evidence still cannot expose acceptance-gated children.
  if (readUnavailable && !viewing)
    return (
      <StatePanel
        kind={denied ? "denied" : "error"}
        title={
          denied ? participantRecovery("accessDenied") : recovery("policyLoadError")
        }
        action={
          <Button
            disabled={query.isFetching || retryingRefresh}
            onClick={() => void retrySavedRefresh()}
          >
            {recovery("policyRefresh")}
          </Button>
        }
      >
        {acceptedRevision && !denied ? (
          <p>{planning("savedRefreshFailed")}</p>
        ) : (
          panelErrorDetail
        )}
      </StatePanel>
    );
  if (query.data?.accepted || viewing)
    return (
      <>
        {acceptedToast && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={() => setAcceptedToast(false)}
          >
            {t("accepted")}
          </StatusToast>
        )}
        {!readUnavailable &&
          query.data?.accepted &&
          (children ?? (
            <p className="text-green-800">
              {/* A new rich-text key avoids legacy plain-text translation overrides. */}
              {t.rich("acceptedWithPolicy", {
                policy: (chunks) => (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    className="inline-flex min-h-11 items-center rounded-sm font-medium underline decoration-green-800/50 underline-offset-4 hover:decoration-green-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green-800 lg:min-h-0"
                    onClick={() => {
                      setViewing(true);
                      void retryRead();
                    }}
                  >
                    {chunks}
                  </button>
                ),
              })}
            </p>
          ))}
        {reader}
      </>
    );
  if (!query.data) return <StatePanel kind="loading" title={t("loading")} />;
  const document = activeDocument;
  if (!document)
    return (
      <StatePanel
        kind="error"
        title={recovery("policyLoadError")}
        action={
          <Button
            disabled={query.isFetching}
            onClick={() => void retryRead()}
          >
            {recovery("policyRefresh")}
          </Button>
        }
      />
    );
  const alreadyAccepted = acceptedRevision === query.data.revision;
  const trimmedSignature = signature.trim();
  const saveErrorMessage = save.error
    ? localizeAccountErrorOrFallback(
        save.error.message,
        locale,
        recovery("actionFailed"),
      )
    : undefined;
  return (
    <section className="card space-y-4 p-4 sm:p-5">
      {confirming && (
        <TimedActionDialog
          action="POLICY"
          target={query.data.revision}
          title={t("policy")}
          message={t("policyHelp")}
          busy={save.isPending}
          error={saveErrorMessage}
          errorLocalized
          onCancel={() => {
            save.reset?.();
            setConfirming(false);
          }}
          onConfirm={(ticket) => {
            if (submitting.current || save.isPending || alreadyAccepted) return;
            submitting.current = true;
            return Promise.resolve(
              save.mutateAsync({
                slug,
                revision: query.data.revision,
                signature: trimmedSignature,
                ticket,
              }),
            ).finally(() => {
              submitting.current = false;
            });
          }}
        >
          <div
            lang={document.locale}
            dir={localeDirection(document.locale)}
          >
            <Markdown>{document.body}</Markdown>
          </div>
        </TimedActionDialog>
      )}
      <h2 id={headingId} className="section-title">
        {t("policy")}
      </h2>
      <p className="muted">{t("policyHelp")}</p>
      {alreadyAccepted && refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={query.isFetching || retryingRefresh}
              onClick={() => void retrySavedRefresh()}
            >
              {recovery("retryRefresh")}
            </Button>
          }
        >
          {planning("savedRefreshFailed")}
        </InlineNotice>
      )}
      <article
        role="region"
        aria-labelledby={headingId}
        lang={document.locale}
        dir={localeDirection(document.locale)}
        tabIndex={0}
        className="prose focus-visible:ring-accent-500 max-h-96 overflow-auto rounded-lg border border-slate-200 p-4 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2"
      >
        <Markdown>{document.body}</Markdown>
      </article>
      <form
        ref={containerRef}
        noValidate
        aria-busy={save.isPending || retryingRefresh}
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (submitting.current || save.isPending || alreadyAccepted) return;
          if (!trimmedSignature) {
            markAttempted();
            return;
          }
          if (slug === "tutee-policy") {
            save.reset?.();
            setConfirming(true);
          } else {
            submitting.current = true;
            save.mutate({
              slug,
              revision: query.data.revision,
              signature: trimmedSignature,
            });
          }
        }}
      >
        <div>
          <label className="block">
            <span className="label">{t("signature")}</span>
            <input
              className="input w-full"
              required
              maxLength={120}
              value={signature}
              disabled={save.isPending || alreadyAccepted}
              aria-invalid={
                Boolean(save.error && !confirming) ||
                (attempted && !trimmedSignature) ||
                undefined
              }
              aria-describedby={
                [
                  save.error && !confirming ? errorId : null,
                  attempted && !trimmedSignature ? signatureErrorId : null,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              onChange={(e) => {
                setSignature(e.target.value);
                if (save.error) save.reset?.();
              }}
            />
          </label>
          <FieldError id={signatureErrorId}>
            {attempted && !trimmedSignature
              ? validationText("enterSignature")
              : null}
          </FieldError>
        </div>
        <Button
          type="submit"
          variant="primary"
          disabled={save.isPending || alreadyAccepted}
        >
          {t("accept")}
        </Button>
        {save.error && !confirming && (
          <StatusToast
            id={errorId}
            tone="error"
            announcement="alert"
            onDismiss={() => save.reset?.()}
          >
            {saveErrorMessage}
          </StatusToast>
        )}
      </form>
    </section>
  );
}

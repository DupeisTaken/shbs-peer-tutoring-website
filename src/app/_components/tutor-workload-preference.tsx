"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { Button } from "./ui/button";
import { useDialogPending } from "./ui/modal";
import { FormSection, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueryFeedback } from "./ui/query-feedback";
import { WorkloadPreferenceChoices } from "./workload-preference-choices";

type Snapshot = NonNullable<RouterOutputs["tutor"]["workloadPreference"]>;
/** This form owns only its preference draft/version. Failed writes and background
 * reads never replace it; accepted saves recover reads without replaying a write. */
export function TutorWorkloadPreference({
  embedded = false,
  summaryOnly = false,
  onPendingChange,
}: {
  embedded?: boolean;
  summaryOnly?: boolean;
  onPendingChange?: (pending: boolean) => void;
}) {
  const t = useTranslations("tutorWorkload");
  const [denied, setDenied] = useState(false);
  const query = api.tutor.workloadPreference.useQuery(undefined, {
    staleTime: 0,
    enabled: !denied,
  });
  const utils = api.useUtils();
  const client = useQueryClient();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [committed, setCommitted] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const admission = useRef(false);
  const deniedNow =
    query.error?.data?.code === "FORBIDDEN" ||
    query.error?.data?.code === "UNAUTHORIZED";
  function adopt(data: Snapshot) {
    setSnapshot(data);
    setDraft(data.preferredMaximum);
    setDirty(false);
  }
  if (deniedNow && !denied) setDenied(true);
  useEffect(() => {
    if (deniedNow) {
      client.removeQueries({
        queryKey: getQueryKey(api.tutor.workloadPreference, undefined, "query"),
      });
    }
  }, [client, deniedNow]);
  // Adopt only an eligible new snapshot before rendering its controls. Dirty
  // active drafts retain their version; inactivity authoritatively resets them.
  if (
    query.data &&
    query.data !== snapshot &&
    !denied &&
    !deniedNow &&
    !committed &&
    !refreshing &&
    (query.data.status !== "ACTIVE" || !snapshot || !dirty)
  )
    adopt(query.data);
  async function refresh(preserveDeniedDraft = false) {
    if (admission.current || refreshing) return;
    admission.current = true;
    setRefreshing(true);
    try {
      const data = await utils.tutor.workloadPreference.fetch(undefined, {
        staleTime: 0,
      });
      if (!data) throw new Error("No tutor preference response");
      if (
        preserveDeniedDraft &&
        dirty &&
        !committed &&
        snapshot &&
        data.status === "ACTIVE"
      ) {
        // Recovery establishes fresh authority, but it does not consent to
        // replacing an active draft or adopting a newer mutation version.
        setSnapshot({ ...snapshot, canEdit: data.canEdit });
      } else adopt(data);
      setDenied(false);
      setCommitted(false);
      setRefreshFailed(false);
      mutation.reset();
    } catch {
      setRefreshFailed(true);
    } finally {
      admission.current = false;
      setRefreshing(false);
    }
  }
  const mutation = api.tutor.setWorkloadPreference.useMutation({
    onError: (error) => {
      if (
        error.data?.code !== "FORBIDDEN" &&
        error.data?.code !== "UNAUTHORIZED"
      )
        return;
      // A fresh write denial is authoritative too: conceal cached preferences
      // until an explicit read establishes access again, without retrying the write.
      setDenied(true);
      client.removeQueries({
        queryKey: getQueryKey(api.tutor.workloadPreference, undefined, "query"),
      });
    },
    onSuccess: async () => {
      setCommitted(true);
      setSaved(true);
      // Release only write admission before the independent authoritative read.
      admission.current = false;
      await refresh();
    },
    onSettled: () => {
      admission.current = false;
    },
  });
  const live = query.data ?? snapshot;
  const ownPending = mutation.isPending || refreshing;
  useDialogPending(ownPending);
  useLayoutEffect(() => {
    onPendingChange?.(ownPending);
    return () => onPendingChange?.(false);
  }, [onPendingChange, ownPending]);
  const blocked =
    denied ||
    deniedNow ||
    !live?.canEdit ||
    !!query.error ||
    committed ||
    refreshing ||
    mutation.isPending;
  if (denied || deniedNow)
    return (
      <section
        className={embedded ? "mt-5 border-t border-slate-200 pt-5" : "card p-5"}
      >
        <StatePanel
          kind="denied"
          title={t("denied")}
          action={
            <Button onClick={() => void refresh(true)} disabled={refreshing}>
              {t("retry")}
            </Button>
          }
        />
      </section>
    );
  return (
    <section
      className={
        embedded ? "mt-5 space-y-3 border-t border-slate-200 pt-5" : "space-y-3"
      }
    >
      <QueryFeedback
        hasData={!!snapshot}
        loading={!snapshot && !query.error}
        error={!!query.error}
        retrying={query.isFetching}
        loadingTitle={t("loading")}
        errorTitle={t("loadFailed")}
        retryLabel={t("retry")}
        onRetry={() => void query.refetch()}
      />
      {snapshot && (
        <>
          <p className="text-sm text-slate-700">
            {query.error || query.isFetching
              ? t("stale", { count: snapshot.count })
              : t("current", { count: live!.count })}{" "}
            ·{" "}
            {live!.preferredMaximum === null
              ? t("unset")
              : t("savedPreference", { count: live!.preferredMaximum })}
          </p>
          {live!.status !== "ACTIVE" ? (
            <InlineNotice tone="info" announcement="status">
              {t("inactive")}
            </InlineNotice>
          ) : (
            !live!.canEdit && (
              <InlineNotice tone="info">{t("readOnly")}</InlineNotice>
            )
          )}
          {!summaryOnly && (
            <form
              aria-label={t("preference")}
              onSubmit={(event) => {
                event.preventDefault();
                if (blocked || admission.current || draft === null) return;
                admission.current = true;
                setSaved(false);
                mutation.mutate({
                  preferredMaximum: draft,
                  expectedVersion: snapshot.version,
                });
              }}
            >
              <FormSection
                title={t("preference")}
                busy={mutation.isPending || refreshing}
                disabled={blocked}
                actions={
                  <>
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={blocked || !dirty || draft === null}
                    >
                      {t(mutation.isPending ? "saving" : "save")}
                    </Button>
                    <Button
                      disabled={blocked || !dirty}
                      onClick={() => {
                        setDraft(snapshot.preferredMaximum);
                        setDirty(false);
                        mutation.reset();
                      }}
                    >
                      {t("cancel")}
                    </Button>
                  </>
                }
              >
                <WorkloadPreferenceChoices
                  value={draft}
                  disabled={blocked}
                  onChange={(value) => {
                    setDraft(value);
                    setDirty(true);
                    setSaved(false);
                    mutation.reset();
                  }}
                />
              </FormSection>
            </form>
          )}
          {saved && (
            <StatusToast
              tone="success"
              announcement="status"
              onDismiss={() => setSaved(false)}
            >
              {t("saved")}
            </StatusToast>
          )}
          {mutation.error && mutation.error.data?.code === "CONFLICT" && (
            <InlineNotice
              tone="error"
              announcement="alert"
              action={
                <Button
                  disabled={refreshing || mutation.isPending}
                  onClick={() => void refresh()}
                >
                  {t("reload")}
                </Button>
              }
            >
              {t("conflict")}
            </InlineNotice>
          )}
          {mutation.error && mutation.error.data?.code !== "CONFLICT" && (
            <StatusToast
              tone="error"
              announcement="alert"
              onDismiss={() => mutation.reset?.()}
            >
              {t("saveFailed")}
            </StatusToast>
          )}
          {dirty && live!.version !== snapshot.version && !mutation.error && (
            <InlineNotice
              tone="warning"
              action={
                <Button
                  disabled={refreshing || mutation.isPending}
                  onClick={() => void refresh()}
                >
                  {t("reload")}
                </Button>
              }
            >
              {t("conflict")}
            </InlineNotice>
          )}
          {refreshFailed && (
            <InlineNotice
              tone="error"
              announcement="alert"
              action={
                <Button
                  disabled={refreshing || mutation.isPending}
                  onClick={() => void refresh()}
                >
                  {t("retry")}
                </Button>
              }
            >
              {t(committed ? "refreshFailed" : "reloadFailed")}
            </InlineNotice>
          )}
        </>
      )}
    </section>
  );
}

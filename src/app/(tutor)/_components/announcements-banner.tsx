"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { Button } from "~/app/_components/ui/button";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { formatClientError } from "~/lib/client-error-message";

/**
 * Team announcements share one prominent area. Pinned posts stay visible regardless
 * of earlier acknowledgements; dismissed ordinary posts collapse into a disclosure
 * below active announcements so tutors can still revisit them.
 */
export function AnnouncementsBanner() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);
  const [deniedState, setDeniedState] = useState(false);
  const dismissing = useRef(false);
  const announcements = api.tutor.myAnnouncements.useQuery(undefined, {
    enabled: !deniedState,
  });
  const denied = useSessionAccessDenied({
    ...announcements,
    denialKey: "tutor-announcements",
    queryKey: trpcQueryKey(api.tutor.myAnnouncements, [
      "tutor",
      "myAnnouncements",
    ]),
  });
  if (deniedState !== denied) setDeniedState(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcQueryKey(api.tutor.myAnnouncements, [
        "tutor",
        "myAnnouncements",
      ]),
    });
  }, [denied, queryClient]);
  const ack = api.tutor.acknowledgeAnnouncement.useMutation({
    onSuccess: () => utils.tutor.myAnnouncements.invalidate(),
    onSettled: () => {
      dismissing.current = false;
    },
  });
  useEffect(() => {
    if (ack.error) dismissing.current = false;
  }, [ack.error]);

  if (denied) {
    return (
      <section aria-label={t("tutor.announcements.label")}>
        <StatePanel
          kind="denied"
          title={t("participantRecovery.accessDenied")}
          action={
            <Button
              size="compact"
              disabled={announcements.isFetching}
              onClick={() => void announcements.refetch()}
            >
              {t("tutor.tasks.retry")}
            </Button>
          }
        >
          {t("participantRecovery.accessDeniedHelp")}
        </StatePanel>
      </section>
    );
  }

  const list = announcements.data ?? [];
  // Preserve the server's pinned-first order, including previously dismissed pins.
  const visible = list.filter((a) => a.pinned || !a.acked);
  // Dismissed ordinary posts stay accessible in newest-first server order.
  const dismissed = list.filter((a) => !a.pinned && a.acked);

  if (
    visible.length === 0 &&
    dismissed.length === 0 &&
    !announcements.error &&
    !ack.error &&
    !announcements.isLoading
  )
    return null;

  return (
    <section className="space-y-3" aria-label={t("tutor.announcements.label")}>
      {announcements.isLoading && (
        <p role="status" className="sr-only">
          {t("tutor.tasks.loading")}
        </p>
      )}
      {announcements.error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              size="compact"
              onClick={() => void announcements.refetch()}
            >
              {t("tutor.tasks.retry")}
            </Button>
          }
        >
          {t("tutor.tasks.loadError")}
        </InlineNotice>
      )}
      {ack.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => ack.reset?.()}
        >
          {formatClientError(ack.error, t)}
        </StatusToast>
      )}
      {visible.map((a) => (
        <InlineNotice
          key={a.id}
          tone="accent"
          action={
            !a.pinned ? (
              <Button
                size="compact"
                disabled={ack.isPending}
                onClick={() => {
                  if (dismissing.current || ack.isPending) return;
                  dismissing.current = true;
                  ack.mutate({ announcementId: a.id });
                }}
              >
                {t("common.dismiss")}
              </Button>
            ) : undefined
          }
        >
          <p className="text-accent-900 font-semibold">
            {a.pinned && (
              <>
                <span aria-hidden="true">📌 </span>
                <span className="sr-only">
                  {t("tutor.announcements.pinned")}{" "}
                </span>
              </>
            )}
            📣 {a.title}
          </p>
          <p className="text-accent-800 mt-1 text-sm whitespace-pre-line">
            {a.body}
          </p>
          <p className="text-accent-700 mt-1 text-xs">
            {programFormat.dateTime(new Date(a.createdAt), {
              dateStyle: "medium",
            })}
          </p>
        </InlineNotice>
      ))}
      {dismissed.length > 0 && (
        <div className="rounded-lg bg-white">
          <DisclosureSection
            title={t("tutor.announcements.dismissedTitle", {
              count: dismissed.length,
            })}
            lifetime="lazy"
          >
            <div className="space-y-3">
              {dismissed.map((a) => (
                <InlineNotice key={a.id} tone="info">
                  <p className="font-semibold text-slate-900">📣 {a.title}</p>
                  <p className="mt-1 text-sm whitespace-pre-line text-slate-700">
                    {a.body}
                  </p>
                  <p className="mt-1 text-xs text-slate-600">
                    {programFormat.dateTime(new Date(a.createdAt), {
                      dateStyle: "medium",
                    })}
                  </p>
                </InlineNotice>
              ))}
            </div>
          </DisclosureSection>
        </div>
      )}
    </section>
  );
}

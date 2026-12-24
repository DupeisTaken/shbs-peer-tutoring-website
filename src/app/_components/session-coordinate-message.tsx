"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { api } from "~/trpc/react";
import { MessageInbox } from "./message-inbox";
import { ProfileDialog } from "./profile-dialog";
import { Button } from "./ui/button";
import { StatePanel } from "./ui/patterns";

/** Opening reads scoped contacts and checks cohort history when no live contacts remain.
 * A retained owner preserves its draft on Close. */
export function SessionCoordinateMessage({
  cohortId,
  label,
}: {
  cohortId: string;
  label?: string;
}) {
  const t = useTranslations("sessionPlanning");
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const title = label ?? t("message");
  return (
    <>
      <Button
        size="compact"
        onClick={() => {
          setMounted(true);
          setOpen(true);
        }}
      >
        {title}
      </Button>
      {mounted && (
        <ScopedComposer
          key={cohortId}
          cohortId={cohortId}
          title={title}
          open={open}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ScopedComposer({
  cohortId,
  title,
  open,
  onClose,
}: {
  cohortId: string;
  title: string;
  open: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("sessionPlanning");
  const queryClient = useContext(QueryClientContext);
  const [inboxMounted, setInboxMounted] = useState(false);
  const [probeDenied, setProbeDenied] = useState(false);
  const [retryingProbe, setRetryingProbe] = useState(false);
  const retryAdmissionRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [prevOpen, setPrevOpen] = useState(open);
  const [revalidating, setRevalidating] = useState(false);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open && !inboxMounted && !probeDenied) {
      setRevalidating(true);
    } else if (!open && revalidating) {
      setRevalidating(false);
    }
  }
  const contacts = api.messaging.recipients.useQuery(
    { sessionCohortId: cohortId },
    { enabled: open && !inboxMounted && !probeDenied },
  );
  const contactsDenied =
    contacts.error?.data?.code === "FORBIDDEN" ||
    contacts.error?.data?.code === "UNAUTHORIZED";
  const hasContacts = Boolean(contacts.data && contacts.data.people.length > 0);
  // When no live recipients remain (e.g., departed/restricted peers or an ended cohort),
  // check for historical cohort messages so participants can still read their thread.
  // Hold the history probe while reopening is revalidating contacts so we do not issue
  // a redundant history read when live contacts have since become available.
  const checkHistory = Boolean(
    open &&
      !inboxMounted &&
      !probeDenied &&
      !contactsDenied &&
      !revalidating &&
      contacts.data?.people.length === 0,
  );
  const historyInput = { page: 0, sessionCohortId: cohortId };
  const history = api.messaging.inboxPage.useQuery(historyInput, {
    enabled: checkHistory,
  });
  const historyDenied =
    !hasContacts &&
    (history.error?.data?.code === "FORBIDDEN" ||
      history.error?.data?.code === "UNAUTHORIZED");
  if ((contactsDenied || historyDenied) && !probeDenied) {
    setProbeDenied(true);
  }
  const denied = probeDenied || contactsDenied || historyDenied;
  if ((denied || inboxMounted) && revalidating) {
    setRevalidating(false);
  }
  const contactsRefetchRef = useRef(contacts.refetch);
  const historyRefetchRef = useRef(history.refetch);
  useEffect(() => {
    contactsRefetchRef.current = contacts.refetch;
    historyRefetchRef.current = history.refetch;
  }, [contacts.refetch, history.refetch]);
  useEffect(() => {
    // Revalidate pre-inbox probe queries when reopening a previously closed dialog.
    // Re-check cohort history only if the refreshed contacts read succeeds and is still empty.
    if (!revalidating || !open || inboxMounted || denied) return;
    let cancelled = false;
    void contactsRefetchRef
      .current({ cancelRefetch: false })
      .then((result) => {
        if (cancelled) return;
        if (!result.error && result.data?.people.length === 0) {
          void historyRefetchRef.current({ cancelRefetch: false });
        }
      })
      .finally(() => {
        if (!cancelled) setRevalidating(false);
      });
    return () => {
      cancelled = true;
    };
  }, [revalidating, open, inboxMounted, denied]);
  if (denied) {
    if (inboxMounted) setInboxMounted(false);
    return open ? (
      <ProfileDialog title={title} onClose={onClose}>
        <StatePanel
          kind="denied"
          title={t("messageUnavailable")}
          action={
            <Button
              disabled={retryingProbe}
              onClick={() => {
                if (retryAdmissionRef.current || retryingProbe) return;
                retryAdmissionRef.current = true;
                setRetryingProbe(true);
                const hadHistoryError = !!history.error;
                void (async () => {
                  try {
                    const contactsRes = await contacts.refetch({
                      cancelRefetch: false,
                    });
                    if (!mountedRef.current || contactsRes.error) return;
                    if (
                      hadHistoryError ||
                      contactsRes.data?.people.length === 0
                    ) {
                      // Evict a previously denied inboxPage entry before rechecking so
                      // neither a stale FORBIDDEN error nor a retained read-receipt
                      // denialOrder trips MessageInbox's denial latch on handoff.
                      if (hadHistoryError) {
                        queryClient?.removeQueries({
                          queryKey: trpcQueryKey(
                            api.messaging.inboxPage,
                            ["messaging", "inboxPage"],
                            historyInput,
                          ),
                          exact: true,
                        });
                      }
                      const historyRes = await history.refetch({
                        cancelRefetch: false,
                      });
                      if (!mountedRef.current || historyRes.error) return;
                    }
                    if (mountedRef.current) setProbeDenied(false);
                  } finally {
                    retryAdmissionRef.current = false;
                    if (mountedRef.current) setRetryingProbe(false);
                  }
                })();
              }}
            >
              {t("retry")}
            </Button>
          }
        />
      </ProfileDialog>
    ) : null;
  }
  const hasHistory = Boolean(history.data && history.data.rows.length > 0);
  if ((hasContacts || hasHistory) && !inboxMounted) {
    setInboxMounted(true);
  }
  if (inboxMounted || hasContacts || hasHistory) {
    return (
      <MessageInbox
        viewScope={`session:${cohortId}`}
        sessionCohortId={cohortId}
        initialRecipients={contacts.data?.people ?? []}
        dialog={{ open, title, onClose }}
      />
    );
  }
  if (!contacts.data)
    return open ? (
      <ProfileDialog title={title} onClose={onClose}>
        <StatePanel
          kind={contacts.error ? "error" : "loading"}
          title={t(contacts.error ? "loadFailed" : "load")}
          action={
            contacts.error ? (
              <Button onClick={() => void contacts.refetch()}>
                {t("retry")}
              </Button>
            ) : undefined
          }
        />
      </ProfileDialog>
    ) : null;
  if (!history.data)
    return open ? (
      <ProfileDialog title={title} onClose={onClose}>
        <StatePanel
          kind={history.error ? "error" : "loading"}
          title={t(history.error ? "loadFailed" : "load")}
          action={
            history.error ? (
              <Button onClick={() => void history.refetch()}>
                {t("retry")}
              </Button>
            ) : undefined
          }
        />
      </ProfileDialog>
    ) : null;
  return open ? (
    <ProfileDialog title={title} onClose={onClose}>
      <StatePanel kind="empty" title={t("messageUnavailable")} />
    </ProfileDialog>
  ) : null;
}

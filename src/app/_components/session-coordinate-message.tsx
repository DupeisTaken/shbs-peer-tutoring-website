"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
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
  const [inboxMounted, setInboxMounted] = useState(false);
  const contacts = api.messaging.recipients.useQuery({
    sessionCohortId: cohortId,
  });
  const contactsDenied =
    contacts.error?.data?.code === "FORBIDDEN" ||
    contacts.error?.data?.code === "UNAUTHORIZED";
  // When no live recipients remain (e.g., departed/restricted peers or an ended cohort),
  // check for historical cohort messages so participants can still read their thread.
  const checkHistory = Boolean(
    !inboxMounted && contacts.data?.people.length === 0,
  );
  const history = api.messaging.inboxPage.useQuery(
    { page: 0, sessionCohortId: cohortId },
    { enabled: checkHistory },
  );
  const historyDenied =
    history.error?.data?.code === "FORBIDDEN" ||
    history.error?.data?.code === "UNAUTHORIZED";
  const denied = contactsDenied || historyDenied;
  if (denied) {
    if (inboxMounted) setInboxMounted(false);
    return open ? (
      <ProfileDialog title={title} onClose={onClose}>
        <StatePanel
          kind="denied"
          title={t("messageUnavailable")}
          action={
            <Button
              onClick={() => {
                if (contactsDenied) void contacts.refetch();
                if (historyDenied) void history.refetch();
              }}
            >
              {t("retry")}
            </Button>
          }
        />
      </ProfileDialog>
    ) : null;
  }
  const hasContacts = Boolean(contacts.data && contacts.data.people.length > 0);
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

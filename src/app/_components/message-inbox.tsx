"use client";
import { useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import type { MessageGroup } from "~/lib/messaging";
import { localizeClientError } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { trpcProcedureKey } from "~/lib/trpc-query-key";
import { useSafeLocale } from "./use-safe-locale";
import { Button } from "./ui/button";
import { useFormValidation } from "./ui/form-validation";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { focusVisibleContext } from "./focus-visible-context";
import { ProfileDialog } from "./profile-dialog";
import { reconcileReadInInboxCache } from "./message-inbox/cache-helpers";
import { InboxListSection } from "./message-inbox/inbox-list-section";
import { MessageComposerForm } from "./message-inbox/message-composer-form";
import type {
  Contact,
  InboxRow,
  MessageDraft,
  MessageInboxDialogProps,
  PendingReadFocus,
  ReplyTarget,
} from "./message-inbox/types";
import { useMessageInboxData } from "./message-inbox/use-message-inbox-data";

export function MessageInbox({
  viewScope = "",
  sessionCohortId,
  initialRecipients = [],
  dialog,
}: {
  viewScope?: string;
  sessionCohortId?: string;
  initialRecipients?: Contact[];
  dialog?: MessageInboxDialogProps;
}) {
  const m = useTranslations("messaging");
  const locale = useSafeLocale();
  const recovery = useTranslations("participantRecovery");
  const errorRecovery = useTranslations("errorRecovery");
  const formatError = (err: ClientErrorLike) =>
    localizeClientError(
      err,
      locale,
      formatClientError(err, (key) =>
        errorRecovery(key.replace(/^errorRecovery\./, "")),
      ),
    );
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const queryClient = useContext(QueryClientContext);

  const {
    setView,
    page,
    contactPage,
    search,
    unreadOnly,
    showBody,
    accessDenied,
    concealScope,
    recoveringScope,
    recoverScope,
    contacts,
    permission,
    inbox,
    isMessageHidden,
    sendRefreshFailed,
    refreshingSent,
    refreshAfterSend,
  } = useMessageInboxData({
    queryClient,
    viewScope,
    sessionCohortId,
    dialog,
  });

  // Store selected identities independently of the current search/page result.
  const [selected, setSelected] = useState<Contact[]>(initialRecipients);
  const [body, setBody] = useState("");
  const [clientKey, setClientKey] = useState(() => crypto.randomUUID());
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const replyTo = replyTarget?.contact ?? null;
  const [pendingReadKeys, setPendingReadKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const readAdmitted = useRef(new Set<string>());
  const previousDraft = useRef<MessageDraft | null>(null);
  const sendAdmission = useRef(false);
  const replyDrafts = useRef(new Map<string, MessageDraft>());
  const replyOpener = useRef<HTMLButtonElement | null>(null);
  const bodyField = useRef<HTMLTextAreaElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
  const composerContext = useRef<HTMLDivElement>(null);
  const inboxHeadingRef = useRef<HTMLHeadingElement>(null);
  const messageHeadingRefs = useRef(new Map<string, HTMLHeadingElement>());
  const pendingReadFocus = useRef<PendingReadFocus | null>(null);
  const appliedReadFocusTarget = useRef<HTMLElement | null>(null);
  const lastHandledReadFocusRequest = useRef(0);
  const requestedFocus = useRef<HTMLElement | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const [readFocusRequest, setReadFocusRequest] = useState(0);
  const cohortScopeKey = sessionCohortId ?? "global";

  const setPage = (nextPage: number) => {
    pendingReadFocus.current = null;
    appliedReadFocusTarget.current = null;
    setView((current) => ({ ...current, page: nextPage }));
  };
  const setContactPage = (nextContactPage: number) =>
    setView((current) => ({ ...current, contactPage: nextContactPage }));
  const setUnreadOnly = (nextUnreadOnly: boolean) => {
    pendingReadFocus.current = null;
    appliedReadFocusTarget.current = null;
    setView((current) =>
      current.unreadOnly === nextUnreadOnly
        ? current
        : { ...current, unreadOnly: nextUnreadOnly, page: 0 },
    );
  };

  useEffect(() => {
    // Wait for the composer to expand/collapse before measuring the target.
    const opener = requestedFocus.current;
    const usable =
      opener?.isConnected &&
      !opener.matches(':disabled, [aria-disabled="true"]') &&
      !opener.closest("[hidden], [inert]");
    if (focusRequest)
      focusVisibleContext(
        usable ? opener : bodyField.current,
        usable ? null : composerContext.current,
      );
  }, [focusRequest]);

  function restoreDraft(draft: MessageDraft | null) {
    setBody(draft?.body ?? "");
    setSelected(draft?.selected ?? []);
    setClientKey(draft?.clientKey ?? crypto.randomUUID());
  }

  const send = api.messaging.send.useMutation({
    onSuccess: async () => {
      if (replyTo) replyDrafts.current.delete(replyTo.id);
      // A reply is a separate payload. Sending it must not erase a general draft.
      restoreDraft(replyTo ? previousDraft.current : null);
      setReplyTarget(null);
      previousDraft.current = null;
      try {
        await refreshAfterSend();
      } finally {
        sendAdmission.current = false;
      }
    },
    onError: () => {
      sendAdmission.current = false;
    },
    onSettled: () => {
      sendAdmission.current = false;
    },
  });

  const read = api.messaging.markRead.useMutation({
    onSuccess: async (_data, variables) => {
      try {
        const inboxPageKey = trpcProcedureKey(api.messaging.inboxPage, [
          "messaging",
          "inboxPage",
        ]);
        const inboxKey = trpcProcedureKey(api.messaging.inbox, [
          "messaging",
          "inbox",
        ]);
        await queryClient?.cancelQueries({ queryKey: inboxPageKey });
        await queryClient?.cancelQueries({ queryKey: inboxKey });
        if (queryClient && variables?.id) {
          reconcileReadInInboxCache(queryClient, variables.id, new Date());
        }
        await queryClient?.invalidateQueries({
          queryKey: inboxPageKey,
          refetchType: "none",
        });
        await queryClient?.invalidateQueries({
          queryKey: inboxKey,
          refetchType: "none",
        });
        await inbox.refetch();
      } finally {
        if (variables?.id) {
          const readKey = `${cohortScopeKey}:${variables.id}`;
          readAdmitted.current.delete(readKey);
          setPendingReadKeys((current) => {
            if (!current.has(readKey)) return current;
            const next = new Set(current);
            next.delete(readKey);
            return next;
          });
        }
      }
    },
    onError: (_err, variables) => {
      if (variables?.id) {
        const readKey = `${cohortScopeKey}:${variables.id}`;
        readAdmitted.current.delete(readKey);
        setPendingReadKeys((current) => {
          if (!current.has(readKey)) return current;
          const next = new Set(current);
          next.delete(readKey);
          return next;
        });
      }
    },
  });

  function changeSelection(next: Contact[]) {
    setSelected(next);
    setClientKey(crypto.randomUUID());
    send.reset();
  }

  function removeSelectedChip(contactId: string) {
    const idx = selected.findIndex((s) => s.id === contactId);
    const next = selected.filter((s) => s.id !== contactId);
    changeSelection(next);
    requestAnimationFrame(() => {
      const nextTarget = next[idx] ?? next[idx - 1];
      if (nextTarget) {
        chipRefs.current.get(nextTarget.id)?.focus();
      } else {
        searchInputRef.current?.focus();
      }
    });
  }

  const permissionReady =
    !!permission.data &&
    !permission.error &&
    !permission.data.restricted &&
    !concealScope &&
    !recoveringScope;

  const inboxRows = inbox.data?.rows;
  const replySourceMessage =
    !accessDenied && !concealScope && !inbox.error && replyTarget
      ? inboxRows?.find((msg) => msg.id === replyTarget.messageId)
      : undefined;
  const replyExcerpt =
    replySourceMessage &&
    !isMessageHidden(replySourceMessage) &&
    typeof replySourceMessage.body === "string"
      ? replySourceMessage.body.trim()
      : "";

  function beginReply(
    contact: Contact,
    messageId: string,
    opener: HTMLButtonElement,
  ) {
    if (send.isPending || !permissionReady) return;
    const current = { selected, body, clientKey };
    // Preserve payload and retry key independently for every recipient. Never
    // silently redirect an existing general message to the clicked sender.
    if (replyTo) replyDrafts.current.set(replyTo.id, current);
    else previousDraft.current = current;
    restoreDraft(
      replyDrafts.current.get(contact.id) ?? {
        selected: [contact],
        body: "",
        clientKey: crypto.randomUUID(),
      },
    );
    pendingReadFocus.current = null;
    appliedReadFocusTarget.current = null;
    setReplyTarget({ contact, messageId });
    replyOpener.current = opener;
    requestedFocus.current = null;
    send.reset();
    setFocusRequest((request) => request + 1);
  }

  function cancelReply() {
    if (send.isPending || !replyTo) return;
    pendingReadFocus.current = null;
    appliedReadFocusTarget.current = null;
    replyDrafts.current.set(replyTo.id, { selected, body, clientKey });
    restoreDraft(previousDraft.current);
    previousDraft.current = null;
    setReplyTarget(null);
    send.reset();
    requestedFocus.current = replyOpener.current;
    setFocusRequest((request) => request + 1);
  }

  function handleMarkRead(msg: InboxRow, index: number, readKey: string) {
    if (readAdmitted.current.has(readKey)) return;
    const rows = inbox.data?.rows ?? [];
    pendingReadFocus.current = {
      markedId: msg.id,
      nextId: rows[index + 1]?.id ?? null,
      prevId: rows[index - 1]?.id ?? null,
    };
    appliedReadFocusTarget.current = null;
    readAdmitted.current.add(readKey);
    setPendingReadKeys((current) => new Set(current).add(readKey));
    setReadFocusRequest((request) => request + 1);
    read.mutate({ id: msg.id });
  }

  useEffect(() => {
    if (concealScope || !pendingReadFocus.current) return;
    const isNewRequest =
      readFocusRequest !== lastHandledReadFocusRequest.current;
    const applied = appliedReadFocusTarget.current;
    const appliedDetached =
      !!applied &&
      !applied.isConnected &&
      (document.activeElement === null ||
        document.activeElement === document.body);
    if (isNewRequest || appliedDetached) {
      lastHandledReadFocusRequest.current = readFocusRequest;
      const { markedId, nextId, prevId } = pendingReadFocus.current;
      const usableHeading = (id: string | null) => {
        if (!id) return null;
        const heading = messageHeadingRefs.current.get(id);
        return heading?.isConnected ? heading : null;
      };
      const firstRemainingId =
        inboxRows?.find((row) => !unreadOnly || row.id !== markedId)?.id ??
        null;
      const target =
        usableHeading(nextId) ??
        usableHeading(prevId) ??
        (!unreadOnly ? usableHeading(markedId) : null) ??
        usableHeading(firstRemainingId) ??
        (inboxHeadingRef.current?.isConnected
          ? inboxHeadingRef.current
          : null);
      if (target) {
        appliedReadFocusTarget.current = target;
        focusVisibleContext(target);
      }
    }
    if (pendingReadKeys.size === 0 && !read.isPending && !inbox.isFetching) {
      pendingReadFocus.current = null;
      appliedReadFocusTarget.current = null;
    }
  }, [
    concealScope,
    inbox.isFetching,
    inboxRows,
    pendingReadKeys.size,
    read.isPending,
    readFocusRequest,
    unreadOnly,
  ]);

  const statusToasts = (
    <>
      {send.isSuccess && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => send.reset?.()}
        >
          {m("sentCount", { count: send.data.count })}
        </StatusToast>
      )}
      {send.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => send.reset?.()}
        >
          {formatError(send.error)}
        </StatusToast>
      )}
      {read.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => read.reset?.()}
        >
          {formatError(read.error)}
        </StatusToast>
      )}
    </>
  );

  // The dialog receives only this owner's write, so pending sends block dismissal.
  const content = !showBody ? null : concealScope ? (
    <StatePanel
      kind="denied"
      title={recovery("accessDenied")}
      action={
        <Button disabled={recoveringScope} onClick={() => void recoverScope()}>
          {recovery("retry")}
        </Button>
      }
    >
      <p>{recovery("accessDeniedHelp")}</p>
    </StatePanel>
  ) : (
    <div className="space-y-5">
      <InlineNotice>
        <p className="font-semibold">{m("privacyTitle")}</p>
        <p className="mt-1">{m("disclosure")}</p>
        <details className="mt-2 text-xs">
          <summary className="min-h-11 cursor-pointer py-3.5 font-medium hover:underline lg:min-h-0 lg:py-0">
            {m("privacyDetails")}
          </summary>
          <p className="mt-1">{m("legacyHelp")}</p>
        </details>
      </InlineNotice>
      {/* Real inbox-first DOM order aligns keyboard traversal with mobile reading order without CSS order-2. */}
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <InboxListSection
          inboxHeadingRef={inboxHeadingRef}
          messageHeadingRefs={messageHeadingRefs}
          unreadOnly={unreadOnly}
          setUnreadOnly={setUnreadOnly}
          onJumpToComposer={() => {
            const target =
              replyTo || searchInputRef.current?.disabled
                ? bodyField.current
                : searchInputRef.current;
            focusVisibleContext(target, containerRef.current);
          }}
          isLoading={inbox.isLoading}
          error={inbox.error}
          data={inbox.data}
          onRetryInbox={() => void inbox.refetch()}
          cohortScopeKey={cohortScopeKey}
          pendingReadKeys={pendingReadKeys}
          isMessageHidden={isMessageHidden}
          sendPending={send.isPending}
          permissionReady={permissionReady}
          readPending={read.isPending}
          onBeginReply={beginReply}
          onMarkRead={handleMarkRead}
          page={page}
          setPage={setPage}
          formatError={formatError}
        />
        <MessageComposerForm
          containerRef={containerRef}
          searchInputRef={searchInputRef}
          chipRefs={chipRefs}
          composerContext={composerContext}
          bodyField={bodyField}
          sessionCohortId={sessionCohortId}
          attempted={attempted}
          sendPending={send.isPending}
          permissionData={permission.data}
          permissionError={permission.error}
          permissionReady={permissionReady}
          onRetryPermission={() => void permission.refetch()}
          replyTarget={replyTarget}
          replyTo={replyTo}
          replyExcerpt={replyExcerpt}
          search={search}
          onSearchChange={(nextSearch) =>
            setView((current) => ({
              ...current,
              search: nextSearch,
              contactPage: 0,
            }))
          }
          selected={selected}
          onChangeSelection={changeSelection}
          onRemoveSelectedChip={removeSelectedChip}
          contactsFetching={contacts.isFetching}
          contactsData={contacts.data}
          contactsError={contacts.error}
          onRetryContacts={() => void contacts.refetch()}
          contactPage={contactPage}
          setContactPage={setContactPage}
          body={body}
          onBodyChange={(nextBody) => {
            setBody(nextBody);
            setClientKey(crypto.randomUUID());
            send.reset();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            if (
              send.isPending ||
              sendAdmission.current ||
              !permissionReady ||
              permission.data?.restricted
            )
              return;
            if (!selected.length || !body.trim()) {
              markAttempted();
              return;
            }
            sendAdmission.current = true;
            resetValidation();
            send.mutate({
              recipientIds: selected.map((c) => c.id),
              body,
              clientKey,
              disclosureVersion: 1,
              sessionCohortId,
            });
          }}
          onCancelReply={cancelReply}
          sendRefreshFailed={sendRefreshFailed}
          refreshingSent={refreshingSent}
          onRefreshAfterSend={() => void refreshAfterSend()}
          formatError={formatError}
        />
      </div>
    </div>
  );

  return (
    <>
      {statusToasts}
      {dialog ? (
        dialog.open ? (
          <ProfileDialog
            size="wide"
            title={dialog.title}
            pending={send.isPending}
            onClose={() => {
              if (!sendAdmission.current && !send.isPending) dialog.onClose();
            }}
          >
            {content}
          </ProfileDialog>
        ) : null
      ) : (
        content
      )}
    </>
  );
}

export function MessageGroupChoices({
  value,
  onChange,
  disabled,
}: {
  value: string[];
  onChange: (groups: MessageGroup[]) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("messaging");
  const groups: MessageGroup[] = [
    "MANAGEMENT",
    "CURRENT_TUTORS",
    "PAST_TUTORS",
    "SAME_GROUP",
    "ALL_USERS",
  ];
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="label">{t("allowedGroups")}</legend>
      {groups.map((g) => (
        <label
          key={g}
          className="flex min-h-11 items-start gap-2 text-sm lg:min-h-10"
        >
          <input
            type="checkbox"
            className="mt-1"
            checked={value.includes(g)}
            onChange={() =>
              onChange(
                (value.includes(g)
                  ? value.filter((v) => v !== g)
                  : [...value, g]) as MessageGroup[],
              )
            }
          />
          <span>{t(`groups.${g}`)}</span>
        </label>
      ))}
    </fieldset>
  );
}

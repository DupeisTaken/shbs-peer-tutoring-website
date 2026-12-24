"use client";
import { useContext, useEffect, useRef, useState, type SetStateAction } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { MAX_MESSAGE_RECIPIENTS, type MessageGroup } from "~/lib/messaging";
import { localizeAccountError } from "~/lib/account-error-message";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { useSafeLocale } from "./use-safe-locale";
import { Pager } from "./student-portal";
import { Button } from "./ui/button";
import {
  FieldError,
  useFormValidation,
} from "./ui/form-validation";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { focusVisibleContext } from "./focus-visible-context";
import { ProfileDialog } from "./profile-dialog";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "./session-view-state";
import { viewPage, viewSearch } from "~/lib/session-view-state";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { useIdlePollInterval } from "./use-idle-poll";

type Contact = {
  id: string;
  name: string | null;
  username: string | null;
  role: string;
};
type MessageDraft = { selected: Contact[]; body: string; clientKey: string };
type InboxView = { page: number; contactPage: number; search: string };
const INITIAL_INBOX_VIEW: InboxView = { page: 0, contactPage: 0, search: "" };
function parseInboxView(value: unknown): InboxView | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("page" in value) ||
    !("contactPage" in value) ||
    !("search" in value)
  )
    return;
  const page = viewPage(value.page),
    contactPage = viewPage(value.contactPage),
    search = viewSearch(value.search);
  return page === undefined || contactPage === undefined || search === undefined
    ? undefined
    : { page, contactPage, search };
}
export function MessageInbox({
  viewScope = "",
  sessionCohortId,
  initialRecipients = [],
  dialog,
}: {
  viewScope?: string;
  sessionCohortId?: string;
  initialRecipients?: Contact[];
  dialog?: { open: boolean; title: string; onClose: () => void };
}) {
  const format = useFormatter();
  const t = useTranslations("workflows");
  const m = useTranslations("messaging");
  const locale = useSafeLocale();
  const planning = useTranslations("sessionPlanning");
  const recovery = useTranslations("participantRecovery");
  const roleLabel = useTranslations("admin.users.roles");
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const queryClient = useContext(QueryClientContext);
  const [accessLost, setAccessLost] = useState(false);
  const [recoveringScope, setRecoveringScope] = useState(false);
  const [sendRefreshFailed, setSendRefreshFailed] = useState(false);
  const [refreshingSent, setRefreshingSent] = useState(false);
  const scopeRecoveryAdmission = useRef(false);
  // Only standalone views persist list/search choices in sessionStorage; dialog
  // composers keep transient local list/search state without writing private
  // search terms to storage. Recipients, body, reply drafts and send keys keep
  // their private mounted lifetime.
  const [persistedView, setPersistedView] = useSessionViewState<InboxView>({
    id: "message-lists-v1",
    scope: viewScope,
    initialState: INITIAL_INBOX_VIEW,
    parse: parseInboxView,
    enabled: !accessLost && !dialog,
  });
  const [dialogView, setDialogView] = useState<InboxView>(INITIAL_INBOX_VIEW);
  const view = dialog
    ? accessLost
      ? INITIAL_INBOX_VIEW
      : dialogView
    : persistedView;
  const setView = (next: SetStateAction<InboxView>) => {
    if (dialog) {
      if (accessLost) return;
      setDialogView((current) => {
        const proposed = typeof next === "function" ? next(current) : next;
        return parseInboxView(proposed) ?? current;
      });
      return;
    }
    setPersistedView(next);
  };
  const { page, contactPage, search } = view;
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 150);
    return () => clearTimeout(timer);
  }, [search]);
  const effectiveSearch = search === "" ? "" : debouncedSearch;
  const setPage = (page: number) =>
    setView((current) => ({ ...current, page }));
  const setContactPage = (contactPage: number) =>
    setView((current) => ({ ...current, contactPage }));
  // Store selected identities independently of the current search/page result.
  const [selected, setSelected] = useState<Contact[]>(initialRecipients);
  const [body, setBody] = useState("");
  const [clientKey, setClientKey] = useState(() => crypto.randomUUID());
  const [replyTo, setReplyTo] = useState<Contact | null>(null);
  const previousDraft = useRef<MessageDraft | null>(null);
  const sendAdmission = useRef(false);
  const replyDrafts = useRef(new Map<string, MessageDraft>());
  const replyOpener = useRef<HTMLButtonElement | null>(null);
  const bodyField = useRef<HTMLTextAreaElement>(null);
  const composerContext = useRef<HTMLDivElement>(null);
  const requestedFocus = useRef<HTMLElement | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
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
  // Keep the private draft owner mounted while its optional dialog is closed,
  // but suspend polling, resume callbacks and unnecessary reads until reopened.
  const showBody = !dialog || dialog.open;
  const queriesEnabled = showBody && !accessLost;
  const contactsInput = {
    search: effectiveSearch,
    page: contactPage,
    sessionCohortId,
  };
  const inboxInput = { page, sessionCohortId };
  const contacts = api.messaging.recipients.useQuery(contactsInput, {
    enabled: queriesEnabled,
  });
  const permission = api.messaging.permission.useQuery(undefined, {
    enabled: queriesEnabled,
  });
  const contactsRefetchRef = useRef<
    ((options?: { cancelRefetch?: boolean }) => Promise<unknown>) | null
  >(null);
  const permissionRefetchRef = useRef<
    ((options?: { cancelRefetch?: boolean }) => Promise<unknown>) | null
  >(null);
  const inboxRefetchRef = useRef<
    ((options?: { cancelRefetch?: boolean }) => Promise<unknown>) | null
  >(null);
  const queriesEnabledRef = useRef(queriesEnabled);
  const inboxPollInterval = useIdlePollInterval({
    enabled: queriesEnabled,
    activeIntervalMs: 60_000,
    onResume: () => {
      if (!queriesEnabledRef.current) return;
      void inboxRefetchRef.current?.({ cancelRefetch: false });
    },
  });
  const inbox = api.messaging.inboxPage.useQuery(inboxInput, {
    enabled: queriesEnabled,
    refetchInterval: inboxPollInterval,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    queriesEnabledRef.current = queriesEnabled;
    contactsRefetchRef.current = contacts.refetch;
    permissionRefetchRef.current = permission.refetch;
    inboxRefetchRef.current = inbox.refetch;
  }, [queriesEnabled, contacts.refetch, permission.refetch, inbox.refetch]);
  const accessDenied = useSessionAccessDenied(
    {
      ...contacts,
      denialKey: "messaging-recipients",
      queryKey: trpcQueryKey(
        api.messaging.recipients,
        ["messaging", "recipients"],
        contactsInput,
      ),
    },
    {
      ...inbox,
      denialKey: "messaging-inbox",
      queryKey: trpcQueryKey(
        api.messaging.inboxPage,
        ["messaging", "inboxPage"],
        inboxInput,
      ),
    },
    {
      ...permission,
      denialKey: "messaging-permission",
      queryKey: trpcQueryKey(api.messaging.permission, [
        "messaging",
        "permission",
      ]),
    },
  );
  // Cached private content is concealed before commit. Only the explicit complete
  // read recovery below releases this latch; cached sibling success cannot do so.
  if (accessDenied && !accessLost) {
    setAccessLost(true);
    setSendRefreshFailed(false);
    if (dialog) setDialogView(INITIAL_INBOX_VIEW);
  }
  const concealScope = accessDenied || accessLost;
  const wasVisibleRef = useRef(showBody);
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = showBody;
    // Revalidate suspended dialog reads on reopen without cancelling an already
    // admitted stale refetch or bypassing an active access-denial latch.
    if (!wasVisible && showBody && !concealScope) {
      void contactsRefetchRef.current?.({ cancelRefetch: false });
      void permissionRefetchRef.current?.({ cancelRefetch: false });
      void inboxRefetchRef.current?.({ cancelRefetch: false });
    }
  }, [showBody, concealScope]);
  useEffect(() => {
    if (!concealScope) return;
    queryClient?.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.recipients, [
        "messaging",
        "recipients",
      ]),
    });
    queryClient?.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.inboxPage, [
        "messaging",
        "inboxPage",
      ]),
    });
    queryClient?.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.permission, [
        "messaging",
        "permission",
      ]),
    });
  }, [concealScope, queryClient]);
  async function recoverScope() {
    if (scopeRecoveryAdmission.current) return;
    scopeRecoveryAdmission.current = true;
    setRecoveringScope(true);
    try {
      // Cached sibling success is not fresh authority. Refetch every owned private
      // read; restricted cohort participants still recover out of accessDenied so
      // they see the explicit restricted notice instead of looping in denial.
      await settleRefreshes([
        async () => {
          const result = await contacts.refetch({ throwOnError: true });
          if (!result.data) throw new Error("Missing scoped contacts");
        },
        async () => {
          const result = await inbox.refetch({ throwOnError: true });
          if (!result.data) throw new Error("Missing scoped messages");
        },
        async () => {
          const result = await permission.refetch({ throwOnError: true });
          if (!result.data) throw new Error("Messaging unavailable");
        },
      ]);
      setAccessLost(false);
    } catch {
      setAccessLost(true);
    } finally {
      scopeRecoveryAdmission.current = false;
      setRecoveringScope(false);
    }
  }
  useSessionPageScroll({
    id: "message-inbox-v1",
    scope: `${viewScope}:${page}:${contactPage}:${effectiveSearch}`,
    ready: !!contacts.data && !!inbox.data,
    enabled: !dialog && !concealScope,
  });
  const refreshAfterSend = async () => {
    setRefreshingSent(true);
    try {
      const result = await inbox.refetch({ throwOnError: true });
      if (result.error || !result.data) throw new Error("Inbox refresh failed");
      setSendRefreshFailed(false);
    } catch {
      setSendRefreshFailed(true);
    } finally {
      setRefreshingSent(false);
    }
  };
  const send = api.messaging.send.useMutation({
    onSuccess: async () => {
      if (replyTo) replyDrafts.current.delete(replyTo.id);
      // A reply is a separate payload. Sending it must not erase a general draft.
      restoreDraft(replyTo ? previousDraft.current : null);
      setReplyTo(null);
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
    onSuccess: () => inbox.refetch(),
  });
  function changeSelection(next: Contact[]) {
    setSelected(next);
    setClientKey(crypto.randomUUID());
    send.reset();
  }
  const permissionReady =
    !!permission.data &&
    !permission.error &&
    !permission.data.restricted &&
    !concealScope &&
    !recoveringScope;
  function restoreDraft(draft: MessageDraft | null) {
    setBody(draft?.body ?? "");
    setSelected(draft?.selected ?? []);
    setClientKey(draft?.clientKey ?? crypto.randomUUID());
  }
  function beginReply(contact: Contact, opener: HTMLButtonElement) {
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
    setReplyTo(contact);
    replyOpener.current = opener;
    requestedFocus.current = null;
    send.reset();
    setFocusRequest((request) => request + 1);
  }
  function cancelReply() {
    if (send.isPending || !replyTo) return;
    replyDrafts.current.set(replyTo.id, { selected, body, clientKey });
    restoreDraft(previousDraft.current);
    previousDraft.current = null;
    setReplyTo(null);
    send.reset();
    requestedFocus.current = replyOpener.current;
    setFocusRequest((request) => request + 1);
  }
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
          {localizeAccountError(send.error.message, locale)}
        </StatusToast>
      )}
      {read.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => read.reset?.()}
        >
          {localizeAccountError(read.error.message, locale)}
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
          <summary className="cursor-pointer font-medium hover:underline">
            {m("privacyDetails")}
          </summary>
          <p className="mt-1">{m("legacyHelp")}</p>
        </details>
      </InlineNotice>
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <form
          ref={containerRef}
          noValidate
          aria-label={t("send")}
          aria-busy={send.isPending}
          className="card min-w-0 space-y-4 p-5"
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
        >
          <h2 className="section-title">{t("send")}</h2>
          <p id="allowed-contacts" className="muted text-sm">
            {sessionCohortId ? planning("messageHelp") : m("allowedHelp")}
          </p>
          {!sessionCohortId && permission.data && (
            <p className="text-sm">
              {m("allowed", {
                groups:
                  permission.data.groups
                    .map((g) => m(`groups.${g}`))
                    .join(" · ") || m("none"),
              })}
            </p>
          )}
          {!permission.data && !permission.error && (
            <StatePanel kind="loading" title={m("loading")} />
          )}
          {permission.error && (
            <StatePanel
              kind={
                permission.error.data?.code === "FORBIDDEN" ? "denied" : "error"
              }
              title={localizeAccountError(permission.error.message, locale)}
              action={
                <Button onClick={() => void permission.refetch()}>
                  {m("retry")}
                </Button>
              }
            />
          )}
          {permission.data?.restricted && (
            <StatePanel kind="denied" title={m("restricted")} />
          )}
          <fieldset
            hidden={!!replyTo}
            disabled={send.isPending || !permissionReady || !!replyTo}
            className="min-w-0 space-y-3"
            onKeyDown={(e) => {
              // Enter while exploring recipients must not implicitly send a drafted batch.
              if (e.key === "Enter" && e.target instanceof HTMLInputElement)
                e.preventDefault();
            }}
          >
            <legend className="label">{m("recipients")}</legend>
            <label className="block">
              <span className="label">{t("search")}</span>
              <input
                className="input w-full"
                value={search}
                maxLength={100}
                aria-describedby="allowed-contacts"
                onChange={(e) => {
                  const search = e.target.value;
                  setView((current) => ({
                    ...current,
                    search,
                    contactPage: 0,
                  }));
                }}
              />
            </label>
            <p className="text-sm font-medium" role="status">
              {m("selectedCount", {
                count: selected.length,
                max: MAX_MESSAGE_RECIPIENTS,
              })}
            </p>
            {selected.length > 0 && (
              <ul
                aria-label={m("selectedRecipients")}
                className="flex flex-wrap gap-2"
              >
                {selected.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      className="control-compact border-accent-200 bg-accent-50 rounded-full border text-sm text-slate-900"
                      aria-label={m("remove", {
                        name: `${c.name ?? c.username ?? c.id} (@${c.username ?? c.id})`,
                      })}
                      onClick={() =>
                        changeSelection(selected.filter((s) => s.id !== c.id))
                      }
                    >
                      {c.name ?? c.username}{" "}
                      <span className="text-xs">@{c.username ?? c.id}</span> ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div
              data-invalid={
                attempted && !selected.length ? "true" : undefined
              }
              className={`max-h-64 space-y-1 overflow-y-auto rounded-lg border p-2 transition-colors ${
                attempted && !selected.length
                  ? "border-red-300 bg-red-50/25"
                  : "border-slate-200"
              }`}
              role="group"
              aria-label={m("results")}
            >
              {contacts.isFetching && (
                <p role="status" className="muted p-2 text-sm">
                  {m("loading")}
                </p>
              )}
              {!contacts.isFetching && contacts.data?.people.length === 0 && (
                <p role="status" className="muted p-2 text-sm">
                  {m("noMatches")}
                </p>
              )}
              {contacts.data?.people.map((c) => {
                const checked = selected.some((s) => s.id === c.id);
                return (
                  <label
                    key={c.id}
                    className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md p-2 hover:bg-slate-50"
                  >
                    <input
                      type="checkbox"
                      className="mt-1 size-4"
                      checked={checked}
                      disabled={
                        !checked && selected.length >= MAX_MESSAGE_RECIPIENTS
                      }
                      onChange={() =>
                        changeSelection(
                          checked
                            ? selected.filter((s) => s.id !== c.id)
                            : [...selected, c],
                        )
                      }
                    />
                    <span className="min-w-0 text-sm break-words">
                      <span className="font-medium">
                        {c.name ?? c.username}
                      </span>{" "}
                      <span className="muted block">
                        {c.username ? `@${c.username}` : c.id} ·{" "}
                        {roleLabel(c.role)}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
            {contacts.error && (
              <div role="alert" className="space-y-2">
                <p>{localizeAccountError(contacts.error.message, locale)}</p>
                <Button size="compact" onClick={() => void contacts.refetch()}>
                  {m("retry")}
                </Button>
              </div>
            )}
            <Pager
              label={m("recipients")}
              page={contactPage}
              setPage={setContactPage}
              more={!!contacts.data?.more}
            />
          </fieldset>
          <div ref={composerContext} className="space-y-3">
            {replyTo && (
              <InlineNotice>
                <p id="reply-context" className="font-semibold break-words">
                  {m("replyContext", {
                    name: `${replyTo.name ?? replyTo.username ?? replyTo.id}${replyTo.username ? ` (@${replyTo.username})` : ""}`,
                  })}
                </p>
                <p className="mt-1">{m("replyDraftHelp")}</p>
              </InlineNotice>
            )}
            <div>
              <label className="block">
                <span className="label">{t("body")}</span>
                <textarea
                  ref={bodyField}
                  aria-invalid={attempted && !body.trim() ? true : undefined}
                  aria-describedby={
                    [
                      replyTo ? "reply-context" : null,
                      attempted && !body.trim() ? "message-body-error" : null,
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  className="input min-h-36 w-full"
                  required
                  maxLength={4000}
                  disabled={send.isPending}
                  value={body}
                  onChange={(e) => {
                    setBody(e.target.value);
                    setClientKey(crypto.randomUUID());
                    send.reset();
                  }}
                />
              </label>
              <FieldError id="message-body-error">
                {attempted && !body.trim()
                  ? validationText("enterMessage")
                  : null}
              </FieldError>
            </div>
          </div>
          <FormActions>
            <Button
              type="submit"
              variant="primary"
              disabled={
                send.isPending ||
                !permissionReady ||
                permission.data?.restricted
              }
            >
              {send.isPending ? m("sending") : t("send")}
            </Button>
            {replyTo && (
              <Button disabled={send.isPending} onClick={cancelReply}>
                {m("cancelReply")}
              </Button>
            )}
          </FormActions>
          {sendRefreshFailed && (
            <InlineNotice
              tone="warning"
              announcement="alert"
              action={
                <Button
                  size="compact"
                  disabled={refreshingSent}
                  onClick={() => void refreshAfterSend()}
                >
                  {m("retry")}
                </Button>
              }
            >
              {planning("savedRefreshFailed")}
            </InlineNotice>
          )}
        </form>
        <section className="min-w-0 space-y-4" aria-label={m("inbox")}>
          <h2 className="section-title">{m("inbox")}</h2>
          {inbox.isLoading && (
            <StatePanel kind="loading" title={m("loading")} />
          )}
          {inbox.error && (
            <StatePanel
              kind="error"
              title={localizeAccountError(inbox.error.message, locale)}
              action={
                <Button size="compact" onClick={() => void inbox.refetch()}>
                  {m("retry")}
                </Button>
              }
            />
          )}
          {inbox.data?.rows.length === 0 && (
            <p className="card muted p-6">{t("empty")}</p>
          )}
          {inbox.data?.rows.map((msg) => (
            <article
              className={`card min-w-0 p-5 ${msg.incoming && !msg.readAt ? "border-l-accent-500 border-l-4" : ""}`}
              key={msg.id}
            >
              <div className="flex flex-wrap justify-between gap-2">
                <p className="font-semibold break-words">
                  {msg.sender} → {msg.recipient}
                </p>
                <time className="muted text-xs">
                  {format.dateTime(msg.createdAt, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </time>
              </div>
              {!msg.supervisable && (
                <p className="muted mt-2 text-xs">{m("legacy")}</p>
              )}
              <p className="my-4 break-words whitespace-pre-wrap">
                {msg.hiddenAt ? m("hiddenMessage") : msg.body}
              </p>
              <div className="flex flex-wrap gap-3">
                {msg.incoming && (
                  <Button
                    size="compact"
                    disabled={
                      !msg.canReply || !msg.replyRecipient || send.isPending || !permissionReady
                    }
                    onClick={(event) => {
                      if (!msg.replyRecipient) return;
                      beginReply(
                        msg.replyRecipient,
                        event.currentTarget,
                      );
                    }}
                  >
                    {t("reply")}
                  </Button>
                )}
                {msg.incoming && !msg.readAt && (
                  <Button
                    size="compact"
                    disabled={read.isPending}
                    onClick={() => read.mutate({ id: msg.id })}
                  >
                    {t("read")}
                  </Button>
                )}
              </div>
              {msg.incoming && !msg.canReply && (
                <p className="muted mt-2 text-xs">{m("replyUnavailable")}</p>
              )}
            </article>
          ))}
          <Pager
            label={m("inbox")}
            page={page}
            setPage={setPage}
            more={!!inbox.data?.more}
          />
        </section>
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

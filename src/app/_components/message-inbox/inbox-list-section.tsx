import type { RefObject } from "react";
import { useFormatter, useTranslations } from "next-intl";
import type { ClientErrorLike } from "~/lib/client-error-message";
import { Pager } from "../ui/pager";
import { Button, ChoiceButton } from "../ui/button";
import { StatePanel } from "../ui/patterns";
import type { Contact, InboxPageData, InboxRow } from "./types";

export function InboxListSection({
  inboxHeadingRef,
  messageHeadingRefs,
  unreadOnly,
  setUnreadOnly,
  onJumpToComposer,
  isLoading,
  error,
  data,
  onRetryInbox,
  cohortScopeKey,
  pendingReadKeys,
  isMessageHidden,
  sendPending,
  permissionReady,
  readPending,
  onBeginReply,
  onMarkRead,
  page,
  setPage,
  formatError,
}: {
  inboxHeadingRef: RefObject<HTMLHeadingElement | null>;
  messageHeadingRefs: RefObject<Map<string, HTMLHeadingElement>>;
  unreadOnly: boolean;
  setUnreadOnly: (nextUnreadOnly: boolean) => void;
  onJumpToComposer: () => void;
  isLoading: boolean;
  error: ClientErrorLike;
  data: InboxPageData | undefined;
  onRetryInbox: () => void;
  cohortScopeKey: string;
  pendingReadKeys: ReadonlySet<string>;
  isMessageHidden: (msg: InboxRow) => boolean;
  sendPending: boolean;
  permissionReady: boolean;
  readPending: boolean;
  onBeginReply: (
    contact: Contact,
    messageId: string,
    opener: HTMLButtonElement,
  ) => void;
  onMarkRead: (msg: InboxRow, index: number, readKey: string) => void;
  page: number;
  setPage: (page: number) => void;
  formatError: (err: ClientErrorLike) => string;
}) {
  const format = useFormatter();
  const t = useTranslations("workflows");
  const m = useTranslations("messaging");

  return (
    <section className="min-w-0 space-y-4" aria-label={m("inbox")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          ref={inboxHeadingRef}
          tabIndex={-1}
          className="section-title focus-visible:ring-accent-500 rounded-sm focus:outline-none focus-visible:ring-2"
        >
          {m("inbox")}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={m("filterLabel")}
            className="flex items-center gap-1.5"
          >
            <ChoiceButton
              size="compact"
              selected={!unreadOnly}
              onClick={() => setUnreadOnly(false)}
            >
              {m("filterAll")}
            </ChoiceButton>
            <ChoiceButton
              size="compact"
              selected={unreadOnly}
              onClick={() => setUnreadOnly(true)}
            >
              {m("filterUnread")}
            </ChoiceButton>
          </div>
          <Button
            size="compact"
            className="xl:hidden"
            onClick={onJumpToComposer}
          >
            {m("newMessageJump")}
          </Button>
        </div>
      </div>
      {isLoading && (
        <div className="space-y-3">
          <p role="status" className="muted text-sm">
            {m("loading")}
          </p>
          <div className="space-y-2" aria-hidden="true">
            <div className="h-24 animate-pulse rounded-xl bg-slate-100 motion-reduce:animate-none" />
            <div className="h-24 animate-pulse rounded-xl bg-slate-100 motion-reduce:animate-none" />
          </div>
        </div>
      )}
      {error && (
        <StatePanel
          kind="error"
          title={formatError(error)}
          action={
            <Button size="compact" onClick={onRetryInbox}>
              {m("retry")}
            </Button>
          }
        />
      )}
      {!isLoading && data?.rows.length === 0 && (
        <p className="card muted p-6">
          {unreadOnly ? m("emptyUnread") : t("empty")}
        </p>
      )}
      {data?.rows.map((msg, index) => {
        const readKey = `${cohortScopeKey}:${msg.id}`;
        const isUnread =
          msg.incoming && !msg.readAt && !pendingReadKeys.has(readKey);
        return (
          <article
            className={`card min-w-0 p-5 ${isUnread ? "border-l-accent-500 border-l-4" : ""}`}
            key={msg.id}
          >
            <div className="flex flex-wrap justify-between gap-2">
              <h3
                ref={(node) => {
                  if (node) messageHeadingRefs.current.set(msg.id, node);
                  else messageHeadingRefs.current.delete(msg.id);
                }}
                tabIndex={-1}
                className="focus-visible:ring-accent-500 rounded-sm font-semibold break-words focus:outline-none focus-visible:ring-2"
              >
                {msg.sender} → {msg.recipient}
              </h3>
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
              {isMessageHidden(msg) ? m("hiddenMessage") : msg.body}
            </p>
            <div className="flex flex-wrap gap-3">
              {msg.incoming && (
                <Button
                  size="compact"
                  disabled={
                    !msg.canReply ||
                    !msg.replyRecipient ||
                    sendPending ||
                    !permissionReady
                  }
                  onClick={(event) => {
                    if (!msg.replyRecipient) return;
                    onBeginReply(
                      msg.replyRecipient,
                      msg.id,
                      event.currentTarget,
                    );
                  }}
                >
                  {t("reply")}
                </Button>
              )}
              {isUnread && (
                <Button
                  size="compact"
                  disabled={readPending}
                  onClick={() => onMarkRead(msg, index, readKey)}
                >
                  {t("read")}
                </Button>
              )}
            </div>
            {msg.incoming && !msg.canReply && (
              <p className="muted mt-2 text-xs">{m("replyUnavailable")}</p>
            )}
          </article>
        );
      })}
      <Pager
        label={m("inbox")}
        page={page}
        setPage={setPage}
        more={!!data?.more}
        disabled={isLoading}
      />
    </section>
  );
}

import type { FormEvent, RefObject } from "react";
import { useTranslations } from "next-intl";
import { MAX_MESSAGE_RECIPIENTS } from "~/lib/messaging";
import type { ClientErrorLike } from "~/lib/client-error-message";
import { Pager } from "../ui/pager";
import { Button } from "../ui/button";
import { FieldError } from "../ui/form-validation";
import { FormActions, InlineNotice, StatePanel } from "../ui/patterns";
import type {
  Contact,
  ContactsData,
  PermissionData,
  ReplyTarget,
} from "./types";

export function MessageComposerForm({
  containerRef,
  searchInputRef,
  chipRefs,
  composerContext,
  bodyField,
  sessionCohortId,
  attempted,
  sendPending,
  permissionData,
  permissionError,
  permissionReady,
  onRetryPermission,
  replyTarget,
  replyTo,
  replyExcerpt,
  search,
  onSearchChange,
  selected,
  onChangeSelection,
  onRemoveSelectedChip,
  contactsFetching,
  contactsData,
  contactsError,
  onRetryContacts,
  contactPage,
  setContactPage,
  body,
  onBodyChange,
  onSubmit,
  onCancelReply,
  sendRefreshFailed,
  refreshingSent,
  onRefreshAfterSend,
  formatError,
}: {
  containerRef: RefObject<HTMLFormElement | null>;
  searchInputRef: RefObject<HTMLInputElement | null>;
  chipRefs: RefObject<Map<string, HTMLButtonElement>>;
  composerContext: RefObject<HTMLDivElement | null>;
  bodyField: RefObject<HTMLTextAreaElement | null>;
  sessionCohortId?: string;
  attempted: boolean;
  sendPending: boolean;
  permissionData: PermissionData | undefined;
  permissionError: ClientErrorLike;
  permissionReady: boolean;
  onRetryPermission: () => void;
  replyTarget: ReplyTarget | null;
  replyTo: Contact | null;
  replyExcerpt: string;
  search: string;
  onSearchChange: (search: string) => void;
  selected: Contact[];
  onChangeSelection: (next: Contact[]) => void;
  onRemoveSelectedChip: (contactId: string) => void;
  contactsFetching: boolean;
  contactsData: ContactsData | undefined;
  contactsError: ClientErrorLike;
  onRetryContacts: () => void;
  contactPage: number;
  setContactPage: (contactPage: number) => void;
  body: string;
  onBodyChange: (nextBody: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancelReply: () => void;
  sendRefreshFailed: boolean;
  refreshingSent: boolean;
  onRefreshAfterSend: () => void;
  formatError: (err: ClientErrorLike) => string;
}) {
  const t = useTranslations("workflows");
  const m = useTranslations("messaging");
  const planning = useTranslations("sessionPlanning");
  const roleLabel = useTranslations("admin.users.roles");
  const validationText = useTranslations("formValidation");

  return (
    <form
      ref={containerRef}
      noValidate
      aria-label={t("send")}
      aria-busy={sendPending}
      className="card min-w-0 space-y-4 p-5"
      onSubmit={onSubmit}
    >
      <h2 className="section-title">{t("send")}</h2>
      <p id="allowed-contacts" className="muted text-sm">
        {sessionCohortId ? planning("messageHelp") : m("allowedHelp")}
      </p>
      {!sessionCohortId && permissionData && (
        <p className="text-sm">
          {m("allowed", {
            groups:
              permissionData.groups
                .map((g) => m(`groups.${g}`))
                .join(" · ") || m("none"),
          })}
        </p>
      )}
      {!permissionData && !permissionError && (
        <StatePanel kind="loading" title={m("loading")} />
      )}
      {permissionError && (
        <StatePanel
          kind={
            permissionError.data?.code === "FORBIDDEN" ? "denied" : "error"
          }
          title={formatError(permissionError)}
          action={<Button onClick={onRetryPermission}>{m("retry")}</Button>}
        />
      )}
      {permissionData?.restricted && (
        <StatePanel kind="denied" title={m("restricted")} />
      )}
      <fieldset
        hidden={!!replyTo}
        disabled={sendPending || !permissionReady || !!replyTo}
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
            ref={searchInputRef}
            className="input w-full"
            value={search}
            maxLength={100}
            aria-invalid={attempted && !selected.length ? true : undefined}
            aria-describedby={
              attempted && !selected.length
                ? "allowed-contacts message-recipients-error"
                : "allowed-contacts"
            }
            onChange={(e) => onSearchChange(e.target.value)}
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
                  ref={(node) => {
                    if (node) chipRefs.current.set(c.id, node);
                    else chipRefs.current.delete(c.id);
                  }}
                  type="button"
                  className="control-compact border-accent-200 bg-accent-50 focus-visible:ring-accent-500 rounded-full border text-sm text-slate-900 focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-hidden"
                  aria-label={m("remove", {
                    name: `${c.name ?? c.username ?? c.id} (@${c.username ?? c.id})`,
                  })}
                  onClick={() => onRemoveSelectedChip(c.id)}
                >
                  {c.name ?? c.username}{" "}
                  <span translate="no" className="text-xs">
                    @{c.username ?? c.id}
                  </span>{" "}
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        <div
          data-invalid={attempted && !selected.length ? "true" : undefined}
          aria-invalid={attempted && !selected.length ? true : undefined}
          aria-describedby={
            attempted && !selected.length
              ? "message-recipients-error"
              : undefined
          }
          className={`max-h-64 space-y-1 overflow-y-auto rounded-lg border p-2 transition-colors ${
            attempted && !selected.length
              ? "border-red-300 bg-red-50/25"
              : "border-slate-200"
          }`}
          role="group"
          aria-label={m("results")}
        >
          {contactsFetching && (
            <p role="status" className="muted p-2 text-sm">
              {m("loading")}
            </p>
          )}
          {!contactsFetching && contactsData?.people.length === 0 && (
            <p role="status" className="muted p-2 text-sm">
              {m("noMatches")}
            </p>
          )}
          {contactsData?.people.map((c) => {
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
                    onChangeSelection(
                      checked
                        ? selected.filter((s) => s.id !== c.id)
                        : [...selected, c],
                    )
                  }
                />
                <span className="min-w-0 text-sm break-words">
                  <span className="font-medium">{c.name ?? c.username}</span>{" "}
                  <span className="muted block">
                    <span translate="no">
                      {c.username ? `@${c.username}` : c.id}
                    </span>{" "}
                    · {roleLabel(c.role)}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        <FieldError id="message-recipients-error">
          {attempted && !selected.length
            ? validationText("selectRecipient")
            : null}
        </FieldError>
        {contactsError && (
          <div role="alert" className="space-y-2">
            <p>{formatError(contactsError)}</p>
            <Button size="compact" onClick={onRetryContacts}>
              {m("retry")}
            </Button>
          </div>
        )}
        <Pager
          label={m("recipients")}
          page={contactPage}
          setPage={setContactPage}
          more={!!contactsData?.more}
        />
      </fieldset>
      <div ref={composerContext} className="space-y-3">
        {replyTarget && replyTo && (
          <InlineNotice>
            <p id="reply-context" className="font-semibold break-words">
              {m("replyContext", {
                name: `${replyTo.name ?? replyTo.username ?? replyTo.id}${replyTo.username ? ` (@${replyTo.username})` : ""}`,
              })}
            </p>
            {replyExcerpt && (
              <p
                data-reply-message-id={replyTarget.messageId}
                className="mt-1 line-clamp-2 text-xs text-slate-600"
              >
                <span className="sr-only">{m("replyExcerptLabel")} </span>
                {replyExcerpt}
              </p>
            )}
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
              disabled={sendPending}
              value={body}
              onChange={(e) => onBodyChange(e.target.value)}
            />
          </label>
          <FieldError id="message-body-error">
            {attempted && !body.trim() ? validationText("enterMessage") : null}
          </FieldError>
        </div>
      </div>
      <FormActions>
        <Button
          type="submit"
          variant="primary"
          disabled={
            sendPending || !permissionReady || permissionData?.restricted
          }
        >
          {sendPending ? m("sending") : t("send")}
        </Button>
        {replyTo && (
          <Button disabled={sendPending} onClick={onCancelReply}>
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
              onClick={onRefreshAfterSend}
            >
              {m("retry")}
            </Button>
          }
        >
          {planning("savedRefreshFailed")}
        </InlineNotice>
      )}
    </form>
  );
}

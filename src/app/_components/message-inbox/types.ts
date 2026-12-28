import { viewPage, viewSearch } from "~/lib/session-view-state";
import type { RouterOutputs } from "~/trpc/react";

export type Contact = {
  id: string;
  name: string | null;
  username: string | null;
  role: string;
};

export type MessageDraft = {
  selected: Contact[];
  body: string;
  clientKey: string;
};

export type ReplyTarget = {
  contact: Contact;
  messageId: string;
};

export type InboxView = {
  page: number;
  contactPage: number;
  search: string;
  unreadOnly: boolean;
};

export type PendingReadFocus = {
  markedId: string;
  nextId: string | null;
  prevId: string | null;
};

export type MessageInboxDialogProps = {
  open: boolean;
  title: string;
  onClose: () => void;
};

export type InboxPageData = RouterOutputs["messaging"]["inboxPage"];
export type InboxRow = InboxPageData["rows"][number];
export type ContactsData = RouterOutputs["messaging"]["recipients"];
export type PermissionData = RouterOutputs["messaging"]["permission"];

export const INITIAL_INBOX_VIEW: InboxView = {
  page: 0,
  contactPage: 0,
  search: "",
  unreadOnly: false,
};

export function parseInboxView(value: unknown): InboxView | undefined {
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
  const unreadOnly =
    "unreadOnly" in value
      ? typeof value.unreadOnly === "boolean"
        ? value.unreadOnly
        : undefined
      : false;
  return page === undefined ||
    contactPage === undefined ||
    search === undefined ||
    unreadOnly === undefined
    ? undefined
    : { page, contactPage, search, unreadOnly };
}

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { installSessionReadReceipts } from "~/lib/session-read-receipts";
import { createTestQueryClient } from "~/test/query-client";
import { MessageInbox } from "./message-inbox";
import { SessionViewProvider } from "./session-view-state";
vi.mock("./profile-dialog", () => ({
  ProfileDialog: ({
    children,
    pending,
    onClose,
  }: {
    children: React.ReactNode;
    pending: boolean;
    onClose: () => void;
  }) => (
    <div role="dialog">
      {children}
      <button disabled={pending} onClick={onClose}>
        Close messages
      </button>
    </div>
  ),
}));

const mocks = vi.hoisted(() => ({
  useRealQuery: false,
  realPermission:
    vi.fn<
      () => Promise<{ groups: string[]; source: string; restricted: boolean }>
    >(),
  realRecipients:
    vi.fn<
      (input: {
        search?: string;
        page?: number;
        sessionCohortId?: string;
      }) => Promise<{ people: unknown[]; more: boolean }>
    >(),
  realInboxPage:
    vi.fn<
      (input: {
        page: number;
        sessionCohortId?: string;
        unreadOnly?: boolean;
      }) => Promise<{ rows: unknown[]; more: boolean }>
    >(),
  realMarkRead: vi.fn<(input: { id: string }) => Promise<unknown>>(),
  send: vi.fn(),
  reset: vi.fn(),
  refetch: vi.fn(),
  contactsRefetch:
    vi.fn<(...args: unknown[]) => Promise<{ data: { people: unknown[] } }>>(),
  inboxRefetch:
    vi.fn<
      (
        ...args: unknown[]
      ) => Promise<{ data?: { rows: unknown[]; more: boolean }; error?: unknown }>
    >(),
  inboxOptions: vi.fn(),
  permissionRefetch:
    vi.fn<(...args: unknown[]) => Promise<{ data: { restricted: boolean } }>>(),
  contactsCode: undefined as string | undefined,
  inboxCode: undefined as string | undefined,
  inboxMore: false,
  error: false,
  loading: false,
  more: false,
  permission: "ready",
  replies: false,
  canReply: true,
  emptyContacts: false,
  unread: false,
  sending: false,
  markRead: vi.fn(),
  onSent: undefined as undefined | (() => Promise<void>),
}));
vi.mock("~/trpc/react", async () => {
  const { useContext } = await import("react");
  const {
    QueryClient,
    QueryClientContext,
    useMutation,
    useQuery,
  } = await import("@tanstack/react-query");
  const fallbackClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false, gcTime: Infinity },
    },
  });
  return {
    api: {
      messaging: {
        permission: {
          useQuery: (_input?: unknown, options?: { enabled?: boolean }) => {
            const client = useContext(QueryClientContext);
            const live = useQuery(
              {
                queryKey: [["messaging", "permission"], { type: "query" }],
                queryFn: () => mocks.realPermission(),
                enabled: mocks.useRealQuery ? (options?.enabled ?? true) : false,
              },
              client ?? fallbackClient,
            );
            if (mocks.useRealQuery) return live;
            const error =
              mocks.permission === "forbidden"
                ? {
                    message: "Scoped permission denied",
                    data: { code: "FORBIDDEN" },
                  }
                : mocks.permission === "error"
                  ? { message: "Permission unavailable" }
                  : null;
            const data =
              mocks.permission === "loading"
                ? undefined
                : {
                    groups: ["MANAGEMENT"],
                    source: "DEFAULT",
                    restricted: mocks.permission === "denied",
                  };
            return {
              error,
              isSuccess: !error && !!data,
              isFetching: mocks.permission === "loading",
              refetch: (...args: unknown[]) => {
                mocks.refetch(...args);
                return mocks.permissionRefetch(...args);
              },
              data,
            };
          },
        },
        recipients: {
          useQuery: (
            input: { search: string; page: number; sessionCohortId?: string },
            options?: { enabled?: boolean },
          ) => {
            const client = useContext(QueryClientContext);
            const live = useQuery(
              {
                queryKey: [
                  ["messaging", "recipients"],
                  { input, type: "query" },
                ],
                queryFn: () => mocks.realRecipients(input),
                enabled: mocks.useRealQuery ? (options?.enabled ?? true) : false,
              },
              client ?? fallbackClient,
            );
            if (mocks.useRealQuery) return live;
            const { search, page } = input;
            const error = mocks.contactsCode
              ? {
                  message: "Scoped contact access denied",
                  data: { code: mocks.contactsCode },
                }
              : mocks.error
                ? { message: "Contact fetch failed" }
                : null;
            return {
              data: {
                people: (mocks.emptyContacts
                  ? []
                  : page
                    ? [
                        {
                          id: "4",
                          name: "Second Page",
                          username: "second",
                          role: "HEAD",
                        },
                      ]
                    : [
                        {
                          id: "1",
                          name: "Alex",
                          username: "alex-one",
                          role: "STUDENT",
                        },
                        {
                          id: "2",
                          name: "Alex",
                          username: "alex-two",
                          role: "HEAD",
                        },
                        { id: "3", name: "Pat", username: "pat", role: "CREW" },
                      ]
                ).filter((c) =>
                  `${c.name} ${c.username}`
                    .toLowerCase()
                    .includes(search.toLowerCase()),
                ),
                more: mocks.more,
              },
              error,
              isSuccess: !error,
              isFetching: mocks.loading,
              refetch: (...args: unknown[]) => {
                mocks.refetch(...args);
                return mocks.contactsRefetch(...args);
              },
            };
          },
        },
        inboxPage: {
          useQuery: (
            input: {
              page: number;
              sessionCohortId?: string;
              unreadOnly?: boolean;
            },
            options?: {
              enabled?: boolean;
              refetchInterval?: number | false;
              refetchIntervalInBackground?: boolean;
            },
          ) => {
            mocks.inboxOptions(options);
            const client = useContext(QueryClientContext);
            const live = useQuery(
              {
                queryKey: [
                  ["messaging", "inboxPage"],
                  { input, type: "query" },
                ],
                queryFn: () => mocks.realInboxPage(input),
                enabled: mocks.useRealQuery ? (options?.enabled ?? true) : false,
                refetchInterval: mocks.useRealQuery
                  ? options?.refetchInterval
                  : false,
                refetchIntervalInBackground:
                  options?.refetchIntervalInBackground,
              },
              client ?? fallbackClient,
            );
            if (mocks.useRealQuery) return live;
            const error = mocks.inboxCode
              ? {
                  message: "Scoped message access denied",
                  data: { code: mocks.inboxCode },
                }
              : null;
            return {
              error,
              isSuccess: !error,
              isFetching: false,
              data: {
                rows: mocks.replies
                  ? ["1", "2"].map((id) => ({
                      id: `message-${id}`,
                      senderId: id,
                      replyRecipientId: mocks.canReply ? id : null,
                      replyRecipient: mocks.canReply
                        ? {
                            id,
                            name: `Sender ${id}`,
                            username: `sender-${id}`,
                            role: "HEAD",
                          }
                        : null,
                      sender: `Sender ${id}`,
                      senderUsername: `sender-${id}`,
                      senderRole: "HEAD",
                      recipient: "You",
                      createdAt: new Date("2026-09-01T03:00:00Z"),
                      incoming: true,
                      canReply: mocks.canReply,
                      readAt: mocks.unread ? null : new Date(),
                      body: `Incoming message ${id}`,
                    }))
                  : [],
                more: mocks.inboxMore,
              },
              refetch: (...args: unknown[]) => {
                mocks.refetch(...args);
                return mocks.inboxRefetch(...args);
              },
            };
          },
        },
        send: {
          useMutation: (options: {
            onSuccess: () => Promise<void>;
            onError?: () => void;
          }) => {
            mocks.onSent = options.onSuccess;
            return {
              // These draft tests model a rejected transport; explicit onSent calls model acceptance.
              mutate: (input: unknown) => {
                mocks.send(input);
                options.onError?.();
              },
              reset: mocks.reset,
              isPending: mocks.sending,
            };
          },
        },
        markRead: {
          useMutation: (options?: {
            onSuccess?: (
              data: unknown,
              variables: { id: string },
            ) => Promise<void> | void;
            onError?: (err: unknown, variables: { id: string }) => void;
          }) => {
            const client = useContext(QueryClientContext);
            const live = useMutation(
              {
                mutationFn: (variables: { id: string }) =>
                  mocks.realMarkRead(variables),
                onSuccess: async (data, variables) => {
                  await options?.onSuccess?.(data, variables);
                },
                onError: (err, variables) => {
                  options?.onError?.(err, variables);
                },
              },
              client ?? fallbackClient,
            );
            if (mocks.useRealQuery) return live;
            return { mutate: mocks.markRead };
          },
        },
      },
    },
  };
});
beforeEach(() => {
  window.sessionStorage.clear();
  vi.clearAllMocks();
  mocks.useRealQuery = false;
  mocks.realPermission.mockReset().mockResolvedValue({
    groups: ["MANAGEMENT"],
    source: "DEFAULT",
    restricted: false,
  });
  mocks.realRecipients
    .mockReset()
    .mockResolvedValue({ people: [], more: false });
  mocks.realInboxPage.mockReset().mockResolvedValue({ rows: [], more: false });
  mocks.realMarkRead.mockReset().mockResolvedValue({ ok: true });
  mocks.contactsCode = undefined;
  mocks.inboxCode = undefined;
  mocks.contactsRefetch.mockReset().mockResolvedValue({ data: { people: [] } });
  mocks.inboxRefetch
    .mockReset()
    .mockResolvedValue({ data: { rows: [], more: false } });
  mocks.inboxMore = false;
  mocks.permissionRefetch
    .mockReset()
    .mockResolvedValue({ data: { restricted: false } });
  mocks.error = false;
  mocks.loading = false;
  mocks.more = false;
  mocks.permission = "ready";
  mocks.replies = false;
  mocks.canReply = true;
  mocks.emptyContacts = false;
  mocks.unread = false;
  mocks.sending = false;
  mocks.markRead.mockReset();
  vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
function ui(locale: "en" | "zh" = "en") {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
      timeZone="Asia/Shanghai"
    >
      <MessageInbox />
    </NextIntlClientProvider>
  );
}
function show(locale: "en" | "zh" = "en") {
  return render(ui(locale));
}
function scopedUI(locale: "en" | "zh" = "en") {
  const messages = locale === "en" ? en : zh;
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <MessageInbox
        sessionCohortId="synthetic-cohort"
        initialRecipients={[
          { id: "1", name: "Alex", username: "alex-one", role: "STUDENT" },
        ]}
        dialog={{
          open: true,
          title: messages.sessionPlanning.message,
          onClose: vi.fn(),
        }}
      />
    </NextIntlClientProvider>
  );
}
it.each(["en", "zh"] as const)(
  "explains scoped coordination without the generic permission-group summary in %s",
  (locale) => {
    const messages = locale === "en" ? en : zh;
    const genericContacts = messages.messaging.allowed.replace(
      "{groups}",
      messages.messaging.groups.MANAGEMENT,
    );
    const view = render(scopedUI(locale));
    expect(screen.getByText(messages.sessionPlanning.messageHelp)).toBeTruthy();
    expect(screen.queryByText(messages.messaging.allowedHelp)).toBeNull();
    expect(screen.queryByText(genericContacts)).toBeNull();
    expect(mocks.send).not.toHaveBeenCalled();
    view.unmount();
    show(locale);
    expect(screen.getByText(messages.messaging.allowedHelp)).toBeTruthy();
    expect(screen.getByText(genericContacts)).toBeTruthy();
    expect(screen.queryByText(messages.sessionPlanning.messageHelp)).toBeNull();
  },
);
it.each(["contacts", "inbox", "permission"] as const)(
  "conceals all scoped private content after %s denial until every explicit fresh read settles",
  async (source) => {
    mocks.replies = true;
    const view = render(scopedUI());
    fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
      target: { value: "Private retained coordination draft" },
    });
    expect(screen.getByText("Incoming message 1")).toBeTruthy();
    if (source === "contacts") mocks.contactsCode = "FORBIDDEN";
    if (source === "inbox") mocks.inboxCode = "UNAUTHORIZED";
    if (source === "permission") mocks.permission = "forbidden";
    view.rerender(scopedUI());
    expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();
    expect(
      screen.queryByRole("textbox", { name: en.workflows.body }),
    ).toBeNull();
    expect(screen.queryByText("Incoming message 1")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remove Alex (@alex-one)" }),
    ).toBeNull();
    // Ordinary errors and untouched cached siblings never restore authorization.
    mocks.contactsCode = undefined;
    mocks.inboxCode = undefined;
    mocks.permission = "ready";
    mocks.error = true;
    view.rerender(scopedUI());
    let finishInbox!: (result: {
      data: { rows: unknown[]; more: boolean };
    }) => void;
    mocks.inboxRefetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInbox = resolve;
        }),
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: en.participantRecovery.retry }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: en.participantRecovery.retry }),
      );
    });
    expect(mocks.contactsRefetch).toHaveBeenCalledOnce();
    expect(mocks.inboxRefetch).toHaveBeenCalledOnce();
    expect(mocks.permissionRefetch).toHaveBeenCalledOnce();
    expect(screen.queryByText("Incoming message 1")).toBeNull();
    mocks.error = false;
    view.rerender(scopedUI());
    expect(
      screen.queryByRole("textbox", { name: en.workflows.body }),
    ).toBeNull();
    await act(async () => finishInbox({ data: { rows: [], more: false } }));
    expect(
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: en.workflows.body,
      }).value,
    ).toBe("Private retained coordination draft");
    expect(screen.getByText("Incoming message 1")).toBeTruthy();
    expect(mocks.send).not.toHaveBeenCalled();
  },
);
it.each(["contacts", "inbox", "permission"] as const)(
  "conceals ordinary cached messages after %s denial and restores drafts only after complete recovery",
  async (source) => {
    mocks.replies = true;
    const view = show();
    fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
      target: { value: "Private draft awaiting recovery" },
    });
    if (source === "contacts") mocks.contactsCode = "FORBIDDEN";
    if (source === "inbox") mocks.inboxCode = "UNAUTHORIZED";
    if (source === "permission") mocks.permission = "forbidden";
    view.rerender(ui());
    expect(screen.queryByText("Incoming message 1")).toBeNull();
    expect(screen.queryByRole("textbox", { name: en.workflows.body })).toBeNull();
    mocks.contactsCode = undefined;
    mocks.inboxCode = undefined;
    mocks.permission = "ready";
    mocks.error = true;
    view.rerender(ui());
    expect(screen.queryByText("Incoming message 1")).toBeNull();
    mocks.error = false;
    await act(async () => fireEvent.click(screen.getByRole("button", {
      name: en.participantRecovery.retry,
    })));
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    }).value).toBe("Private draft awaiting recovery");
    expect(mocks.contactsRefetch).toHaveBeenCalledOnce();
    expect(mocks.inboxRefetch).toHaveBeenCalledOnce();
    expect(mocks.permissionRefetch).toHaveBeenCalledOnce();
    expect(mocks.send).not.toHaveBeenCalled();
  },
);
it("holds scoped concealment when a fresh permission read fails and retries every source without sending", async () => {
  mocks.contactsCode = "FORBIDDEN";
  const view = render(scopedUI());
  mocks.contactsCode = undefined;
  view.rerender(scopedUI());
  mocks.permissionRefetch.mockRejectedValueOnce(
    new Error("Synthetic permission refresh failure"),
  );
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: en.participantRecovery.retry }),
    ),
  );
  expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: en.workflows.body })).toBeNull();
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: en.participantRecovery.retry }),
    ),
  );
  expect(mocks.contactsRefetch).toHaveBeenCalledTimes(2);
  expect(mocks.inboxRefetch).toHaveBeenCalledTimes(2);
  expect(mocks.permissionRefetch).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("textbox", { name: en.workflows.body })).toBeTruthy();
  expect(mocks.send).not.toHaveBeenCalled();
});

it("recovers ordinary historical mail when fresh permission allows reads but restricts sending", async () => {
  mocks.replies = true;
  mocks.inboxCode = "UNAUTHORIZED";
  const view = show();
  expect(screen.queryByText("Incoming message 1")).toBeNull();
  mocks.inboxCode = undefined;
  mocks.permission = "denied";
  mocks.permissionRefetch.mockResolvedValue({ data: { restricted: true } });
  view.rerender(ui());
  await act(async () => fireEvent.click(screen.getByRole("button", {
    name: en.participantRecovery.retry,
  })));
  expect(screen.getByText("Incoming message 1")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", {
    name: en.workflows.send,
  }).disabled).toBe(true);
  expect(mocks.send).not.toHaveBeenCalled();
});
it("retains a scoped message draft while closing its dialog and blocks pending dismissal", () => {
  const onClose = vi.fn();
  const scoped = (open: boolean) => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <MessageInbox
        sessionCohortId="synthetic-cohort"
        initialRecipients={[
          { id: "1", name: "Alex", username: "alex-one", role: "STUDENT" },
        ]}
        dialog={{ open, title: en.sessionPlanning.message, onClose }}
      />
    </NextIntlClientProvider>
  );
  const view = render(scoped(true));
  expect(mocks.send).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "Coordinate a synthetic time" },
  });
  view.rerender(scoped(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(scoped(true));
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    }).value,
  ).toBe("Coordinate a synthetic time");
  mocks.sending = true;
  view.rerender(scoped(true));
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Close messages" })
      .disabled,
  ).toBe(true);
  expect(mocks.send).not.toHaveBeenCalled();
});
it("remembers only list filters across a route remount and discards private composer drafts", () => {
  const wrapped = () => (
    <SessionViewProvider
      identity="synthetic-tutee"
      pathname="/student"
      verified
    >
      {ui()}
    </SessionViewProvider>
  );
  const first = render(wrapped());
  fireEvent.click(screen.getByRole("checkbox", { name: /Alex @alex-one/ }));
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "Private unsent message" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.search }), {
    target: { value: "Pat" },
  });
  const persisted = JSON.stringify(window.sessionStorage);
  expect(persisted).toContain("Pat");
  expect(persisted).not.toContain("Private unsent message");
  expect(persisted).not.toContain("clientKey");
  expect(persisted).not.toContain("selected");
  first.unmount();
  render(wrapped());
  expect(
    screen.getByRole<HTMLInputElement>("textbox", { name: en.workflows.search })
      .value,
  ).toBe("Pat");
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    }).value,
  ).toBe("");
  expect(
    screen.queryByRole("button", { name: "Remove Alex (@alex-one)" }),
  ).toBeNull();
});
it.each([
  { locale: "en" as const, messages: en },
  { locale: "zh" as const, messages: zh },
])(
  "localizes disclosure and disambiguates recipient identities in $locale",
  ({ locale, messages }) => {
    show(locale);
    expect(
      screen.getByRole("button", { name: messages.workflows.send }),
    ).toBeTruthy();
    expect(screen.getByText(messages.messaging.disclosure)).toBeTruthy();
    expect(
      screen.getByRole("checkbox", {
        name: `Alex @alex-one · ${messages.admin.users.roles.STUDENT}`,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("checkbox", {
        name: `Alex @alex-two · ${messages.admin.users.roles.HEAD}`,
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  },
);
it("retains selections across searches, exposes removal, and sends private batches with disclosure", () => {
  show();
  fireEvent.click(screen.getByRole("checkbox", { name: /Alex @alex-one/ }));
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.search }), {
    target: { value: "Pat" },
  });
  fireEvent.click(screen.getByRole("checkbox", { name: /Pat @pat/ }));
  expect(
    screen.getByRole("button", { name: "Remove Alex (@alex-one)" }),
  ).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "Hello separately" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.workflows.send }));
  expect(mocks.send).toHaveBeenCalledWith(
    expect.objectContaining({
      recipientIds: ["1", "3"],
      body: "Hello separately",
      disclosureVersion: 1,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Remove Alex (@alex-one)" }),
  );
  expect(
    screen.queryByRole("button", { name: "Remove Alex (@alex-one)" }),
  ).toBeNull();
});
it("keeps the idempotency key for a retry and rotates it only for payload changes", () => {
  show();
  fireEvent.click(screen.getByRole("checkbox", { name: /Pat @pat/ }));
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "First body" },
  });
  const button = screen.getByRole("button", { name: en.workflows.send });
  fireEvent.click(button);
  fireEvent.click(button);
  const first = mocks.send.mock.calls[0]?.[0] as { clientKey: string };
  const retry = mocks.send.mock.calls[1]?.[0] as { clientKey: string };
  expect(retry.clientKey).toBe(first.clientKey);
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "Changed body" },
  });
  fireEvent.click(button);
  expect(
    (mocks.send.mock.calls[2]?.[0] as { clientKey: string }).clientKey,
  ).not.toBe(first.clientKey);
});
it("does not implicitly send while a keyboard user searches or explores recipient checkboxes", () => {
  show();
  const checkbox = screen.getByRole("checkbox", { name: /Pat @pat/ });
  fireEvent.click(checkbox);
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "Draft ready to send" },
  });
  expect(
    fireEvent.keyDown(
      screen.getByRole("textbox", { name: en.workflows.search }),
      { key: "Enter" },
    ),
  ).toBe(false);
  expect(fireEvent.keyDown(checkbox, { key: "Enter" })).toBe(false);
  expect(mocks.send).not.toHaveBeenCalled();
});
it("paginates recipients while retaining selections and resets paging for a new search", async () => {
  mocks.more = true;
  show();
  fireEvent.click(screen.getByRole("checkbox", { name: /Pat @pat/ }));
  const recipients = screen.getByRole("navigation", {
    name: en.messaging.recipients,
  });
  fireEvent.click(
    within(recipients).getByRole("button", { name: en.workflows.next }),
  );
  expect(screen.getByRole("checkbox", { name: /Second Page/ })).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Remove Pat (@pat)" }),
  ).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.search }), {
    target: { value: "Alex" },
  });
  await waitFor(() =>
    expect(
      document.querySelectorAll('input[type="checkbox"]').length,
    ).toBe(2),
  );
  expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  expect(within(recipients).getByRole("status").textContent).toContain("1");
});

it("uses the selected accent for recipients and a neutral supervision notice", () => {
  mocks.replies = true;
  mocks.unread = true;
  show();
  fireEvent.click(screen.getByRole("checkbox", { name: /Pat @pat/ }));
  expect(
    screen.getByRole("button", { name: "Remove Pat (@pat)" }).className,
  ).toContain("bg-accent-50");
  expect(
    screen.getByText(en.messaging.disclosure).closest(".bg-blue-50"),
  ).toBeNull();
  expect(screen.getAllByRole("navigation")).toHaveLength(2);
  expect(
    screen.getByText("Incoming message 1").closest("article")?.className,
  ).toContain("border-l-accent-500");
});
it("provides explicit loading, error retry and no-match states", async () => {
  mocks.loading = true;
  mocks.error = true;
  show();
  expect(screen.getByText(en.messaging.loading)).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain(
    "Contact fetch failed",
  );
  fireEvent.click(screen.getByRole("button", { name: en.messaging.retry }));
  expect(mocks.refetch).toHaveBeenCalled();
  cleanup();
  mocks.loading = false;
  mocks.error = false;
  show();
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.search }), {
    target: { value: "Nobody" },
  });
  expect(await screen.findByText(en.messaging.noMatches)).toBeTruthy();
});

// General messages and replies are separate in-memory payloads, including retry keys.
it.each(["en", "zh"] as const)(
  "reveals reply context, restores drafts and returns focus in %s",
  (locale) => {
    mocks.replies = true;
    show(locale);
    const copy = locale === "en" ? en : zh;
    const body = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: copy.workflows.body,
    });
    fireEvent.click(screen.getByRole("checkbox", { name: /Pat @pat/ }));
    fireEvent.change(body, { target: { value: "Unsent general message" } });
    fireEvent.click(screen.getByRole("button", { name: copy.workflows.send }));
    const original = mocks.send.mock.calls[0]?.[0] as { clientKey: string };
    const [first, second] = screen.getAllByRole("button", {
      name: copy.workflows.reply,
    });
    fireEvent.click(first!);
    expect(body.value).toBe("");
    expect(document.activeElement).toBe(body);
    expect(screen.getByText(/Sender 1 \(@sender-1\)/)).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.change(body, { target: { value: "First reply" } });
    fireEvent.click(screen.getByRole("button", { name: copy.workflows.send }));
    const reply = mocks.send.mock.calls[1]?.[0] as { clientKey: string };
    fireEvent.click(second!);
    expect(body.value).toBe("");
    fireEvent.change(body, { target: { value: "Second reply" } });
    fireEvent.click(first!);
    expect(body.value).toBe("First reply");
    fireEvent.click(screen.getByRole("button", { name: copy.workflows.send }));
    expect(mocks.send.mock.calls[2]?.[0]).toMatchObject({
      body: "First reply",
      recipientIds: ["1"],
      clientKey: reply.clientKey,
    });
    fireEvent.click(
      screen.getByRole("button", { name: copy.messaging.cancelReply }),
    );
    expect(document.activeElement).toBe(first);
    expect(body.value).toBe("Unsent general message");
    fireEvent.click(screen.getByRole("button", { name: copy.workflows.send }));
    expect(mocks.send.mock.calls[3]?.[0]).toMatchObject({
      body: "Unsent general message",
      recipientIds: ["3"],
      clientKey: original.clientKey,
    });
  },
);
it.each(["loading", "error", "denied"])(
  "blocks sending/reply when permission is %s while retaining drafts",
  (permission) => {
    mocks.replies = true;
    const view = show();
    const body = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    });
    fireEvent.change(body, { target: { value: "Keep my draft" } });
    mocks.permission = permission;
    view.rerender(ui());
    expect(body.value).toBe("Keep my draft");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: en.workflows.send })
        .disabled,
    ).toBe(true);
    for (const reply of screen.getAllByRole<HTMLButtonElement>("button", {
      name: en.workflows.reply,
    }))
      expect(reply.disabled).toBe(true);
    if (permission === "error") {
      fireEvent.click(screen.getByRole("button", { name: en.messaging.retry }));
      expect(mocks.refetch).toHaveBeenCalledOnce();
    }
    expect(mocks.send).not.toHaveBeenCalled();
  },
);
it("locks reply transitions while the payload is being sent", () => {
  mocks.replies = true;
  const view = show();
  fireEvent.click(
    screen.getAllByRole("button", { name: en.workflows.reply })[0]!,
  );
  mocks.sending = true;
  view.rerender(ui());
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.messaging.cancelReply,
    }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    }).disabled,
  ).toBe(true);
});

it("restores the general draft after a successful reply and clears only that reply", async () => {
  mocks.replies = true;
  show();
  const body = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.workflows.body,
  });
  fireEvent.change(body, { target: { value: "General draft" } });
  const replies = screen.getAllByRole("button", { name: en.workflows.reply });
  fireEvent.click(replies[1]!);
  fireEvent.change(body, { target: { value: "Other reply" } });
  fireEvent.click(replies[0]!);
  fireEvent.change(body, { target: { value: "Delivered reply" } });
  await act(async () => {
    await mocks.onSent?.();
  });
  expect(body.value).toBe("General draft");
  expect(
    screen.queryByRole("button", { name: en.messaging.cancelReply }),
  ).toBeNull();
  fireEvent.click(replies[0]!);
  expect(body.value).toBe("");
  fireEvent.click(replies[1]!);
  expect(body.value).toBe("Other reply");
});

it("falls back to the restored composer when permission revokes the reply opener", () => {
  mocks.replies = true;
  const view = show();
  const body = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.workflows.body,
  });
  fireEvent.change(body, { target: { value: "General draft" } });
  fireEvent.click(
    screen.getAllByRole("button", { name: en.workflows.reply })[0]!,
  );
  mocks.permission = "denied";
  view.rerender(ui());
  fireEvent.click(
    screen.getByRole("button", { name: en.messaging.cancelReply }),
  );
  expect(body.value).toBe("General draft");
  expect(document.activeElement).toBe(body);
});

it("uses inboxPage more lookahead for pagination and pauses polling while denied", () => {
  mocks.replies = true;
  mocks.inboxMore = true;
  const view = show();
  const inboxNav = screen.getByRole("navigation", { name: en.messaging.inbox });
  expect(
    within(inboxNav).getByRole<HTMLButtonElement>("button", {
      name: en.workflows.next,
    }).disabled,
  ).toBe(false);
  expect(mocks.inboxOptions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      enabled: true,
      refetchInterval: 60000,
      refetchIntervalInBackground: false,
    }),
  );

  mocks.inboxMore = false;
  view.rerender(ui());
  expect(
    within(inboxNav).getByRole<HTMLButtonElement>("button", {
      name: en.workflows.next,
    }).disabled,
  ).toBe(true);

  mocks.inboxCode = "FORBIDDEN";
  view.rerender(ui());
  expect(mocks.inboxOptions).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: false, refetchInterval: false }),
  );
});

it("recovers a restricted cohort participant out of accessDenied into the restricted state", async () => {
  mocks.inboxCode = "UNAUTHORIZED";
  const view = render(scopedUI());
  expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();

  mocks.inboxCode = undefined;
  mocks.permission = "denied";
  mocks.permissionRefetch.mockResolvedValue({ data: { restricted: true } });
  view.rerender(scopedUI());
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.participantRecovery.retry }),
    );
  });
  expect(screen.queryByText(en.participantRecovery.accessDenied)).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: en.workflows.send })
      .disabled,
  ).toBe(true);
});

it("surfaces post-send inbox refresh failure with a retry button that never re-sends", async () => {
  mocks.replies = true;
  show();
  mocks.inboxRefetch.mockRejectedValueOnce(new Error("Inbox refresh timeout"));
  await act(async () => {
    await mocks.onSent?.();
  });
  expect(
    screen.getByText(en.sessionPlanning.savedRefreshFailed),
  ).toBeTruthy();
  expect(mocks.send).not.toHaveBeenCalled();

  mocks.inboxRefetch.mockResolvedValueOnce({
    data: { rows: [], more: false },
  });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.retry }),
    );
  });
  expect(
    screen.queryByText(en.sessionPlanning.savedRefreshFailed),
  ).toBeNull();
  expect(mocks.send).not.toHaveBeenCalled();
});

it("keeps historical cohort messages readable and markable as read when no live recipients or replies remain", () => {
  mocks.emptyContacts = true;
  mocks.replies = true;
  mocks.canReply = false;
  mocks.unread = true;
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <MessageInbox
        sessionCohortId="ended-cohort"
        initialRecipients={[]}
        dialog={{
          open: true,
          title: en.sessionPlanning.message,
          onClose: vi.fn(),
        }}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText("Incoming message 1")).toBeTruthy();
  expect(screen.getAllByText(en.messaging.replyUnavailable)).toHaveLength(2);
  for (const replyButton of screen.getAllByRole<HTMLButtonElement>("button", {
    name: en.workflows.reply,
  })) {
    expect(replyButton.disabled).toBe(true);
  }
  fireEvent.click(
    screen.getAllByRole("button", { name: en.workflows.read })[0]!,
  );
  expect(mocks.markRead).toHaveBeenCalledWith({ id: "message-1" });
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "Follow-up after cohort ended" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.workflows.send }));
  expect(mocks.send).not.toHaveBeenCalled();
});

it("allows typing, clearing, and paginating contacts and inbox inside a scoped dialog without persisting to sessionStorage (#1494)", async () => {
  mocks.more = true;
  mocks.inboxMore = true;
  mocks.replies = true;

  render(
    <SessionViewProvider
      identity="synthetic-tutor"
      pathname="/dashboard"
      verified
    >
      {scopedUI()}
    </SessionViewProvider>,
  );

  const searchInput = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.workflows.search,
  });
  const bodyInput = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.workflows.body,
  });
  fireEvent.change(bodyInput, {
    target: { value: "Keep this cohort message body" },
  });

  // Typing filters contacts and keeps recipients + body intact.
  fireEvent.change(searchInput, { target: { value: "xyz" } });
  expect(searchInput.value).toBe("xyz");
  expect(await screen.findByText(en.messaging.noMatches)).toBeTruthy();
  expect(bodyInput.value).toBe("Keep this cohort message body");
  expect(
    screen.getByRole("button", { name: "Remove Alex (@alex-one)" }),
  ).toBeTruthy();

  // Clearing restores the contact list.
  fireEvent.change(searchInput, { target: { value: "" } });
  expect(searchInput.value).toBe("");
  expect(await screen.findByRole("checkbox", { name: /Pat @pat/ })).toBeTruthy();

  // Advancing recipient pagination works inside the dialog.
  const recipientsNav = screen.getByRole("navigation", {
    name: en.messaging.recipients,
  });
  fireEvent.click(
    within(recipientsNav).getByRole("button", { name: en.workflows.next }),
  );
  expect(
    await screen.findByRole("checkbox", { name: /Second Page/ }),
  ).toBeTruthy();
  expect(within(recipientsNav).getByRole("status").textContent).toContain("2");

  // Advancing inbox pagination works inside the dialog.
  const inboxNav = screen.getByRole("navigation", { name: en.messaging.inbox });
  fireEvent.click(
    within(inboxNav).getByRole("button", { name: en.workflows.next }),
  );
  expect(within(inboxNav).getByRole("status").textContent).toContain("2");

  // None of the dialog-local search or pagination choices are persisted to sessionStorage.
  expect(window.sessionStorage.length).toBe(0);
  expect(bodyInput.value).toBe("Keep this cohort message body");
  expect(
    screen.getByRole("button", { name: "Remove Alex (@alex-one)" }),
  ).toBeTruthy();
});

it("suspends queries, polling, and resume callbacks while a scoped dialog is closed, then revalidates on reopen while retaining draft and retry key (#1482)", async () => {
  vi.useFakeTimers();
  try {
    const { resetUserActivityForTest } = await import("./use-idle-poll");
    resetUserActivityForTest(Date.now());
    const onClose = vi.fn();
    const scoped = (open: boolean) => (
      <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
        <MessageInbox
          sessionCohortId="cohort-poll-test"
          initialRecipients={[
            { id: "1", name: "Alex", username: "alex-one", role: "STUDENT" },
          ]}
          dialog={{ open, title: en.sessionPlanning.message, onClose }}
        />
      </NextIntlClientProvider>
    );

    const view = render(scoped(true));
    expect(mocks.inboxOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        refetchInterval: 60000,
        refetchIntervalInBackground: false,
      }),
    );

    // Draft a message and attempt a failed send to pin a clientKey.
    fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
      target: { value: "Retained draft across close" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.workflows.send }));
    const firstKey = (mocks.send.mock.calls[0]?.[0] as { clientKey: string })
      .clientKey;

    // Close dialog: polling and queries must suspend immediately.
    mocks.inboxRefetch.mockClear();
    mocks.contactsRefetch.mockClear();
    mocks.permissionRefetch.mockClear();
    view.rerender(scoped(false));
    expect(mocks.inboxOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: false,
        refetchInterval: false,
      }),
    );

    // Go idle and resume while closed -> zero resume refetches!
    act(() => {
      vi.advanceTimersByTime(180_000);
    });
    act(() => {
      resetUserActivityForTest(Date.now());
    });
    expect(mocks.inboxRefetch).not.toHaveBeenCalled();

    // Reopen dialog -> revalidates contacts, permission, and inbox while retaining draft and clientKey.
    view.rerender(scoped(true));
    expect(mocks.inboxOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        refetchInterval: 60000,
      }),
    );
    expect(mocks.contactsRefetch).toHaveBeenCalledTimes(1);
    expect(mocks.permissionRefetch).toHaveBeenCalledTimes(1);
    expect(mocks.inboxRefetch).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: en.workflows.body,
      }).value,
    ).toBe("Retained draft across close");

    fireEvent.click(screen.getByRole("button", { name: en.workflows.send }));
    const retryKey = (mocks.send.mock.calls[1]?.[0] as { clientKey: string })
      .clientKey;
    expect(retryKey).toBe(firstKey);
  } finally {
    vi.useRealTimers();
  }
});

it("does not bypass a latched access denial or auto-refetch when a denied scoped dialog closes and reopens (#1482)", () => {
  const onClose = vi.fn();
  const scoped = (open: boolean) => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <MessageInbox
        sessionCohortId="cohort-denied-reopen"
        initialRecipients={[
          { id: "1", name: "Alex", username: "alex-one", role: "STUDENT" },
        ]}
        dialog={{ open, title: en.sessionPlanning.message, onClose }}
      />
    </NextIntlClientProvider>
  );

  const view = render(scoped(true));
  mocks.inboxCode = "FORBIDDEN";
  view.rerender(scoped(true));
  expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();

  mocks.inboxCode = undefined;
  mocks.contactsRefetch.mockClear();
  mocks.permissionRefetch.mockClear();
  mocks.inboxRefetch.mockClear();

  view.rerender(scoped(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(scoped(true));
  expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();
  expect(mocks.contactsRefetch).not.toHaveBeenCalled();
  expect(mocks.permissionRefetch).not.toHaveBeenCalled();
  expect(mocks.inboxRefetch).not.toHaveBeenCalled();
});

it("renders inbox before composer in DOM order, binds reply excerpt to exact messageId without appending to payload, and shows recipient FieldError", () => {
  mocks.replies = true;
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <MessageInbox />
    </NextIntlClientProvider>,
  );

  // Inbox section precedes composer form in real DOM order.
  const inboxSection = screen.getByRole("region", { name: en.messaging.inbox });
  const composerForm = screen.getByRole("form", { name: en.workflows.send });
  expect(
    inboxSection.compareDocumentPosition(composerForm) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();

  // Submitting with empty recipients reveals FieldError wired via aria-describedby.
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "Hello without recipient" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.workflows.send }));
  expect(mocks.send).not.toHaveBeenCalled();
  const recipientsGroup = screen.getByRole("group", {
    name: en.messaging.results,
  });
  expect(recipientsGroup.getAttribute("aria-describedby")).toBe(
    "message-recipients-error",
  );
  expect(document.getElementById("message-recipients-error")?.textContent).toBeTruthy();

  // Reply binds transient 2-line excerpt to exact messageId without appending it to sent body.
  const replyButtons = screen.getAllByRole("button", { name: en.workflows.reply });
  fireEvent.click(replyButtons[0]!);
  const excerptEl = document.querySelector("[data-reply-message-id]");
  expect(excerptEl?.textContent).toContain("Incoming message");
  fireEvent.change(screen.getByRole("textbox", { name: en.workflows.body }), {
    target: { value: "Direct reply body" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.workflows.send }));
  expect(mocks.send).toHaveBeenCalledWith(
    expect.objectContaining({
      body: "Direct reply body",
    }),
  );
});

it("derives reply excerpt live and removes it immediately when moderation hides the message while preserving the user's reply draft (real QueryClient)", async () => {
  mocks.useRealQuery = true;
  const client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  installSessionReadReceipts(client);

  let moderated = false;
  const baseMessage = {
    id: "msg-mod-1",
    senderId: "1",
    replyRecipientId: "1",
    replyRecipient: {
      id: "1",
      name: "Sender 1",
      username: "sender-1",
      role: "HEAD",
    },
    sender: "Sender 1",
    senderUsername: "sender-1",
    senderRole: "HEAD",
    recipient: "You",
    createdAt: new Date("2026-09-01T03:00:00Z"),
    incoming: true,
    canReply: true,
    supervisable: true,
    readAt: new Date("2026-09-01T04:00:00Z"),
  };
  mocks.realInboxPage.mockImplementation(async () => ({
    rows: [
      {
        ...baseMessage,
        hiddenAt: moderated ? new Date("2026-09-02T00:00:00Z") : null,
        body: moderated ? null : "Original sensitive message text",
      },
    ],
    more: false,
  }));

  const rendered = render(
    <QueryClientProvider client={client}>{ui()}</QueryClientProvider>,
  );
  try {
    expect(
      await screen.findByText("Original sensitive message text"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: en.workflows.reply }));
    const excerptBefore = document.querySelector(
      '[data-reply-message-id="msg-mod-1"]',
    );
    expect(excerptBefore?.textContent).toContain(
      "Original sensitive message text",
    );

    const bodyInput = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    });
    fireEvent.change(bodyInput, {
      target: { value: "My independently authored reply draft" },
    });

    // Moderator hides the message (body becomes null, hiddenAt is set).
    moderated = true;
    await act(async () => {
      await client.refetchQueries({ queryKey: [["messaging", "inboxPage"]] });
    });

    await waitFor(() => {
      expect(
        document.querySelector('[data-reply-message-id="msg-mod-1"]'),
      ).toBeNull();
    });
    expect(
      screen.queryByText(/Original sensitive message text/),
    ).toBeNull();
    expect(screen.getByText(en.messaging.hiddenMessage)).toBeTruthy();
    expect(bodyInput.value).toBe("My independently authored reply draft");
    expect(screen.getByText(/Sender 1 \(@sender-1\)/)).toBeTruthy();

    // Access denial conceals the composer and recovery never resurrects the hidden excerpt.
    mocks.realInboxPage.mockRejectedValueOnce(
      Object.assign(new Error("Scoped access denied"), {
        data: { code: "FORBIDDEN" },
      }),
    );
    await act(async () => {
      await client.refetchQueries({ queryKey: [["messaging", "inboxPage"]] });
    });
    expect(
      await screen.findByText(en.participantRecovery.accessDenied),
    ).toBeTruthy();
    expect(screen.queryByText(/Original sensitive message text/)).toBeNull();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: en.participantRecovery.retry }),
      );
    });
    const recoveredBody = await screen.findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: en.workflows.body },
    );
    expect(recoveredBody.value).toBe("My independently authored reply draft");
    expect(
      document.querySelector('[data-reply-message-id="msg-mod-1"]'),
    ).toBeNull();
    expect(screen.queryByText(/Original sensitive message text/)).toBeNull();
  } finally {
    rendered.unmount();
    client.clear();
  }
});

it("invalidates All/Unread inbox caches, reconciles emptied unread pagination, and preserves deterministic focus after markRead (real QueryClient)", async () => {
  mocks.useRealQuery = true;
  const client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  installSessionReadReceipts(client);

  const makeRow = (id: string, num: number, readAt: Date | null) => ({
    id,
    senderId: String(num),
    replyRecipientId: String(num),
    replyRecipient: {
      id: String(num),
      name: `Sender ${num}`,
      username: `sender-${num}`,
      role: "HEAD",
    },
    sender: `Sender ${num}`,
    senderUsername: `sender-${num}`,
    senderRole: "HEAD",
    recipient: "You",
    createdAt: new Date(`2026-09-0${num}T03:00:00Z`),
    incoming: true,
    canReply: true,
    supervisable: true,
    hiddenAt: null,
    readAt,
    body: `Unread body ${num}`,
  });

  const store = [
    makeRow("msg-1", 1, null),
    makeRow("msg-2", 2, null),
    makeRow("msg-3", 3, null),
    makeRow("msg-4", 4, null),
  ];

  mocks.realInboxPage.mockImplementation(async ({ page, unreadOnly }) => {
    const filtered = unreadOnly ? store.filter((m) => !m.readAt) : store;
    const pageSize = 2;
    const start = page * pageSize;
    return {
      rows: filtered.slice(start, start + pageSize),
      more: start + pageSize < filtered.length,
    };
  });
  mocks.realMarkRead.mockImplementation(async ({ id }) => {
    const target = store.find((m) => m.id === id);
    if (target) target.readAt = new Date("2026-09-10T00:00:00Z");
    return { ok: true };
  });

  const rendered = render(
    <QueryClientProvider client={client}>{ui()}</QueryClientProvider>,
  );
  try {
    // 1. Prime the "All" cache on page 0.
    expect(await screen.findByText("Unread body 1")).toBeTruthy();
    expect(screen.getByText("Unread body 2")).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: en.workflows.read }),
    ).toHaveLength(2);

    // 2. Switch to "Unread" and mark msg-1 as read via focused button.
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterUnread }),
    );
    expect(await screen.findByText("Unread body 1")).toBeTruthy();
    const firstMarkRead = screen.getAllByRole("button", {
      name: en.workflows.read,
    })[0]!;
    firstMarkRead.focus();
    expect(document.activeElement).toBe(firstMarkRead);

    fireEvent.click(firstMarkRead);

    // Focus moves deterministically to the next message heading immediately when the button vanishes.
    const secondHeading = screen.getByRole("heading", {
      name: "Sender 2 → You",
    });
    expect(document.activeElement).toBe(secondHeading);
    expect(document.activeElement).not.toBe(document.body);

    // After markRead settles and Unread refetches, msg-1 disappears and focus stays on Sender 2 heading.
    await waitFor(() => {
      expect(screen.queryByText("Unread body 1")).toBeNull();
    });
    expect(screen.getByText("Unread body 2")).toBeTruthy();
    expect(screen.getByText("Unread body 3")).toBeTruthy();
    expect(document.activeElement).toBe(secondHeading);

    // 3. Switch back to "All": invalidated cache refetches fresh data instead of serving stale unread msg-1.
    const callsBeforeAll = mocks.realInboxPage.mock.calls.length;
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterAll }),
    );
    await waitFor(() => {
      expect(mocks.realInboxPage.mock.calls.length).toBeGreaterThan(
        callsBeforeAll,
      );
      expect(screen.getByText("Unread body 1")).toBeTruthy();
      expect(
        screen.getAllByRole("button", { name: en.workflows.read }),
      ).toHaveLength(1);
    });

    // 4. Switch to Unread (which still has 3 unread across 2 pages), navigate to page 2, and mark its only item read.
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterUnread }),
    );
    await waitFor(() => {
      expect(screen.getByText("Unread body 2")).toBeTruthy();
      expect(screen.getByText("Unread body 3")).toBeTruthy();
    });
    const inboxNav = screen.getByRole("navigation", {
      name: en.messaging.inbox,
    });
    fireEvent.click(
      within(inboxNav).getByRole("button", { name: en.workflows.next }),
    );
    expect(await screen.findByText("Unread body 4")).toBeTruthy();
    expect(within(inboxNav).getByRole("status").textContent).toContain("2");

    const lastPageMarkRead = screen.getByRole("button", {
      name: en.workflows.read,
    });
    lastPageMarkRead.focus();
    fireEvent.click(lastPageMarkRead);

    // No sibling message remains on page 2 -> focus moves to the Inbox heading (never document.body).
    const inboxHeading = screen.getByRole("heading", {
      name: en.messaging.inbox,
    });
    expect(document.activeElement).toBe(inboxHeading);
    expect(document.activeElement).not.toBe(document.body);

    // Emptied unread page 2 automatically reconciles back to page 1 and loads remaining unread items.
    await waitFor(() => {
      expect(within(inboxNav).getByRole("status").textContent).toContain("1");
      expect(screen.getByText("Unread body 2")).toBeTruthy();
      expect(screen.getByText("Unread body 3")).toBeTruthy();
    });
    expect(document.activeElement).not.toBe(document.body);
  } finally {
    rendered.unmount();
    client.clear();
  }
});

it("redacts moderated messages across cached All/Unread/inbox queries and prevents body or reply excerpt reappearance within staleTime (real QueryClient)", async () => {
  mocks.useRealQuery = true;
  const client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  installSessionReadReceipts(client);

  let moderated = false;
  const hiddenTimestamp = new Date("2026-09-02T00:00:00Z");
  const makeMsg = (
    id: string,
    num: number,
    body: string | null,
    hiddenAt: Date | null,
    readAt: Date | null,
  ) => ({
    id,
    senderId: String(num),
    replyRecipientId: String(num),
    replyRecipient: {
      id: String(num),
      name: `Sender ${num}`,
      username: `sender-${num}`,
      role: "HEAD",
    },
    sender: `Sender ${num}`,
    senderUsername: `sender-${num}`,
    senderRole: "HEAD",
    recipient: "You",
    createdAt: new Date(`2026-09-0${num}T03:00:00Z`),
    incoming: true,
    canReply: true,
    supervisable: true,
    hiddenAt,
    readAt,
    body,
  });

  const untouchedRow = makeMsg(
    "msg-keep-2",
    2,
    "Visible sibling message",
    null,
    new Date("2026-09-01T05:00:00Z"),
  );
  const inboxArrayKey = [
    ["messaging", "inbox"],
    { input: { page: 0 }, type: "query" },
  ];
  client.setQueryData(inboxArrayKey, [
    makeMsg("msg-mod-cross", 1, "Original moderated secret", null, null),
    untouchedRow,
  ]);

  let deferredStaleAll:
    | ((value: { rows: unknown[]; more: boolean }) => void)
    | null = null;
  let holdNextAll = false;

  mocks.realInboxPage.mockImplementation(async ({ unreadOnly }) => {
    const firstRow = makeMsg(
      "msg-mod-cross",
      1,
      moderated ? null : "Original moderated secret",
      moderated ? hiddenTimestamp : null,
      null,
    );
    if (!unreadOnly && holdNextAll) {
      holdNextAll = false;
      return new Promise((resolve) => {
        deferredStaleAll = resolve;
      });
    }
    return {
      rows: unreadOnly ? [firstRow] : [firstRow, untouchedRow],
      more: false,
    };
  });

  const rendered = render(
    <QueryClientProvider client={client}>{ui()}</QueryClientProvider>,
  );
  try {
    // 1. Load All with an unread message and begin replying.
    expect(await screen.findByText("Original moderated secret")).toBeTruthy();
    expect(screen.getByText("Visible sibling message")).toBeTruthy();

    fireEvent.click(
      screen.getAllByRole("button", { name: en.workflows.reply })[0]!,
    );
    expect(
      document.querySelector('[data-reply-message-id="msg-mod-cross"]')
        ?.textContent,
    ).toContain("Original moderated secret");
    const bodyInput = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    });
    fireEvent.change(bodyInput, {
      target: { value: "My independently authored reply draft" },
    });

    // Also start an older in-flight All fetch before moderation so we verify
    // observing a hidden row cancels stale sibling reads too.
    holdNextAll = true;
    act(() => {
      void client.refetchQueries({
        queryKey: [
          ["messaging", "inboxPage"],
          { input: { page: 0, sessionCohortId: undefined }, type: "query" },
        ],
      });
    });
    await waitFor(() => expect(deferredStaleAll).not.toBeNull());

    // 2. Moderation hides the message on the server.
    moderated = true;

    // 3. Switch to Unread and receive the hidden row (hiddenAt != null, body: null).
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterUnread }),
    );
    expect(await screen.findByText(en.messaging.hiddenMessage)).toBeTruthy();
    expect(screen.queryByText(/Original moderated secret/)).toBeNull();
    expect(
      document.querySelector('[data-reply-message-id="msg-mod-cross"]'),
    ).toBeNull();
    expect(bodyInput.value).toBe("My independently authored reply draft");

    // Resolving the older pre-moderation All fetch must not restore the hidden body.
    await act(async () => {
      deferredStaleAll?.({
        rows: [
          makeMsg("msg-mod-cross", 1, "Original moderated secret", null, null),
          untouchedRow,
        ],
        more: false,
      });
      await Promise.resolve();
    });

    // Both cached All inboxPage and cached messaging.inbox entries are redacted,
    // while unrelated rows preserve referential stability.
    const cachedAll = client.getQueryData<{
      rows: Array<{ id: string; body: string | null; hiddenAt: Date | null }>;
    }>([
      ["messaging", "inboxPage"],
      { input: { page: 0, sessionCohortId: undefined }, type: "query" },
    ]);
    expect(cachedAll?.rows[0]?.body).toBeNull();
    expect(cachedAll?.rows[0]?.hiddenAt).toEqual(hiddenTimestamp);
    expect(cachedAll?.rows[1]).toBe(untouchedRow);

    const cachedLegacyInbox =
      client.getQueryData<
        Array<{ id: string; body: string | null; hiddenAt: Date | null }>
      >(inboxArrayKey);
    expect(cachedLegacyInbox?.[0]?.body).toBeNull();
    expect(cachedLegacyInbox?.[0]?.hiddenAt).toEqual(hiddenTimestamp);
    expect(cachedLegacyInbox?.[1]).toBe(untouchedRow);

    // 4. Return to All within the 30s staleTime window (no refetch):
    // neither the message card nor the reply excerpt may reappear.
    const callsBeforeReturningToAll = mocks.realInboxPage.mock.calls.length;
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterAll }),
    );
    expect(await screen.findByText("Visible sibling message")).toBeTruthy();
    expect(mocks.realInboxPage.mock.calls.length).toBe(
      callsBeforeReturningToAll,
    );
    expect(screen.getByText(en.messaging.hiddenMessage)).toBeTruthy();
    expect(screen.queryByText(/Original moderated secret/)).toBeNull();
    expect(
      document.querySelector('[data-reply-message-id="msg-mod-cross"]'),
    ).toBeNull();
    expect(bodyInput.value).toBe("My independently authored reply draft");
    expect(screen.getByText(/Sender 1 \(@sender-1\)/)).toBeTruthy();
  } finally {
    rendered.unmount();
    client.clear();
  }
});

it("cancels earlier in-flight All reads on markRead and post-send refresh so late stale responses cannot restore unread or pre-send state (real QueryClient)", async () => {
  mocks.useRealQuery = true;
  const client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  installSessionReadReceipts(client);

  const makeRow = (id: string, num: number, readAt: Date | null) => ({
    id,
    senderId: String(num),
    replyRecipientId: String(num),
    replyRecipient: {
      id: String(num),
      name: `Sender ${num}`,
      username: `sender-${num}`,
      role: "HEAD",
    },
    sender: `Sender ${num}`,
    senderUsername: `sender-${num}`,
    senderRole: "HEAD",
    recipient: "You",
    createdAt: new Date(`2026-09-0${num}T03:00:00Z`),
    incoming: true,
    canReply: true,
    supervisable: true,
    hiddenAt: null,
    readAt,
    body: `Message body ${num}`,
  });

  const store = [makeRow("msg-race-1", 1, null)];
  let deferredAllRead:
    | ((value: { rows: unknown[]; more: boolean }) => void)
    | null = null;
  let holdAll = true;

  mocks.realInboxPage.mockImplementation(async ({ unreadOnly }) => {
    const snapshot = (unreadOnly ? store.filter((m) => !m.readAt) : store).map(
      (row) => ({ ...row }),
    );
    if (!unreadOnly && holdAll) {
      holdAll = false;
      return new Promise((resolve) => {
        deferredAllRead = resolve;
      });
    }
    return { rows: snapshot, more: false };
  });
  mocks.realMarkRead.mockImplementation(async ({ id }) => {
    const target = store.find((m) => m.id === id);
    if (target) target.readAt = new Date("2026-09-10T00:00:00Z");
    return { ok: true };
  });

  const allKey = [
    ["messaging", "inboxPage"],
    { input: { page: 0, sessionCohortId: undefined }, type: "query" },
  ];

  const rendered = render(
    <QueryClientProvider client={client}>{ui()}</QueryClientProvider>,
  );
  try {
    // 1. Initial All query starts and stays in-flight.
    await waitFor(() => expect(deferredAllRead).not.toBeNull());

    // 2. Switch to Unread while All is still in-flight, and mark msg-race-1 read.
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterUnread }),
    );
    expect(await screen.findByText("Message body 1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: en.workflows.read }));
    await waitFor(() => {
      expect(screen.queryByText("Message body 1")).toBeNull();
    });

    // 3. The earlier in-flight All query now resolves with stale readAt: null.
    await act(async () => {
      deferredAllRead?.({
        rows: [makeRow("msg-race-1", 1, null)],
        more: false,
      });
      await Promise.resolve();
    });

    // Stale All response must NOT have written readAt: null into the cache.
    const cachedAllAfterLateResolve = client.getQueryData<{
      rows: Array<{ id: string; readAt: Date | null }>;
    }>(allKey);
    expect(
      cachedAllAfterLateResolve?.rows.some((r) => r.readAt === null) ?? false,
    ).toBe(false);

    // 4. Returning to All fetches fresh server state where msg-race-1 is read.
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterAll }),
    );
    expect(await screen.findByText("Message body 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: en.workflows.read })).toBeNull();
    expect(
      screen.getByText("Message body 1").closest("article")?.className,
    ).not.toContain("border-l-accent-500");

    // 5. Also verify post-send refresh cancels an earlier in-flight inactive All read.
    deferredAllRead = null;
    holdAll = true;
    act(() => {
      void client.refetchQueries({ queryKey: allKey, exact: true });
    });
    await waitFor(() => expect(deferredAllRead).not.toBeNull());

    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterUnread }),
    );
    await waitFor(() =>
      expect(screen.getByText(en.messaging.emptyUnread)).toBeTruthy(),
    );

    store.unshift(makeRow("msg-sent-2", 2, new Date("2026-09-11T00:00:00Z")));
    await act(async () => {
      await mocks.onSent?.();
    });

    // Late pre-send All response resolves without msg-sent-2; must be ignored.
    await act(async () => {
      deferredAllRead?.({
        rows: [makeRow("msg-race-1", 1, new Date("2026-09-10T00:00:00Z"))],
        more: false,
      });
      await Promise.resolve();
    });

    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterAll }),
    );
    expect(await screen.findByText("Message body 2")).toBeTruthy();
    expect(screen.getByText("Message body 1")).toBeTruthy();
  } finally {
    rendered.unmount();
    client.clear();
  }
});

it("immediately hides moderated body and reply excerpt on active All when an inactive Unread query resolves moderated while preserving the reply draft (real QueryClient)", async () => {
  mocks.useRealQuery = true;
  const client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  installSessionReadReceipts(client);

  const hiddenTimestamp = new Date("2026-09-02T00:00:00Z");
  const makeMsg = (
    id: string,
    num: number,
    body: string | null,
    hiddenAt: Date | null,
    readAt: Date | null,
  ) => ({
    id,
    senderId: String(num),
    replyRecipientId: String(num),
    replyRecipient: {
      id: String(num),
      name: `Sender ${num}`,
      username: `sender-${num}`,
      role: "HEAD",
    },
    sender: `Sender ${num}`,
    senderUsername: `sender-${num}`,
    senderRole: "HEAD",
    recipient: "You",
    createdAt: new Date(`2026-09-0${num}T03:00:00Z`),
    incoming: true,
    canReply: true,
    supervisable: true,
    hiddenAt,
    readAt,
    body,
  });

  const untouchedRow = makeMsg(
    "msg-p1-keep",
    2,
    "Visible sibling in All",
    null,
    new Date("2026-09-01T05:00:00Z"),
  );

  let resolveUnread:
    | ((value: { rows: unknown[]; more: boolean }) => void)
    | null = null;

  mocks.realInboxPage.mockImplementation(async ({ unreadOnly }) => {
    if (unreadOnly) {
      return new Promise((resolve) => {
        resolveUnread = resolve;
      });
    }
    return {
      rows: [
        makeMsg("msg-p1-mod", 1, "Sensitive original body", null, null),
        untouchedRow,
      ],
      more: false,
    };
  });

  const rendered = render(
    <QueryClientProvider client={client}>{ui()}</QueryClientProvider>,
  );
  try {
    // 1. Load All and begin replying to msg-p1-mod.
    expect(await screen.findByText("Sensitive original body")).toBeTruthy();
    expect(screen.getByText("Visible sibling in All")).toBeTruthy();

    fireEvent.click(
      screen.getAllByRole("button", { name: en.workflows.reply })[0]!,
    );
    expect(
      document.querySelector('[data-reply-message-id="msg-p1-mod"]')
        ?.textContent,
    ).toContain("Sensitive original body");

    const bodyInput = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    });
    fireEvent.change(bodyInput, {
      target: { value: "My in-progress reply draft" },
    });

    // 2. Switch to Unread (stays pending), then return to All BEFORE Unread resolves.
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterUnread }),
    );
    await waitFor(() => expect(resolveUnread).not.toBeNull());

    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterAll }),
    );
    const inboxSection = screen.getByRole("region", {
      name: en.messaging.inbox,
    });
    expect(
      await within(inboxSection).findByText("Sensitive original body"),
    ).toBeTruthy();
    expect(
      document.querySelector('[data-reply-message-id="msg-p1-mod"]')
        ?.textContent,
    ).toContain("Sensitive original body");

    // 3. Inactive Unread now resolves with the moderated row (body: null, hiddenAt set).
    await act(async () => {
      resolveUnread?.({
        rows: [makeMsg("msg-p1-mod", 1, null, hiddenTimestamp, null)],
        more: false,
      });
      await Promise.resolve();
    });

    // Active All must immediately conceal both the message body and reply excerpt
    // while keeping the user's reply draft and unrelated sibling row intact.
    await waitFor(() => {
      expect(screen.queryByText(/Sensitive original body/)).toBeNull();
    });
    expect(screen.getByText(en.messaging.hiddenMessage)).toBeTruthy();
    expect(screen.getByText("Visible sibling in All")).toBeTruthy();
    expect(
      document.querySelector('[data-reply-message-id="msg-p1-mod"]'),
    ).toBeNull();
    expect(bodyInput.value).toBe("My in-progress reply draft");
    expect(screen.getByText(/Sender 1 \(@sender-1\)/)).toBeTruthy();

    const cachedAll = client.getQueryData<{
      rows: Array<{ id: string; body: string | null; hiddenAt: Date | null }>;
    }>([
      ["messaging", "inboxPage"],
      { input: { page: 0, sessionCohortId: undefined }, type: "query" },
    ]);
    expect(cachedAll?.rows[0]?.body).toBeNull();
    expect(cachedAll?.rows[0]?.hiddenAt).toEqual(hiddenTimestamp);
    expect(cachedAll?.rows[1]).toBe(untouchedRow);
  } finally {
    rendered.unmount();
    client.clear();
  }
});

it("displays restored messages after a fresh authorized fetch while still blocking late pre-moderation responses (real QueryClient)", async () => {
  mocks.useRealQuery = true;
  const client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  installSessionReadReceipts(client);

  const hiddenTimestamp = new Date("2026-09-02T00:00:00Z");
  const makeMsg = (
    body: string | null,
    hiddenAt: Date | null,
    readAt: Date | null = null,
  ) => ({
    id: "msg-restore-1",
    senderId: "1",
    replyRecipientId: "1",
    replyRecipient: {
      id: "1",
      name: "Sender 1",
      username: "sender-1",
      role: "HEAD",
    },
    sender: "Sender 1",
    senderUsername: "sender-1",
    senderRole: "HEAD",
    recipient: "You",
    createdAt: new Date("2026-09-01T03:00:00Z"),
    incoming: true,
    canReply: true,
    supervisable: true,
    hiddenAt,
    readAt,
    body,
  });

  let serverState: "initial" | "hidden" | "restored" | "rehidden" = "initial";
  let holdNextAll = false;
  let resolvePreModerationAll:
    | ((value: { rows: unknown[]; more: boolean }) => void)
    | null = null;

  mocks.realInboxPage.mockImplementation(async ({ unreadOnly }) => {
    if (!unreadOnly && holdNextAll) {
      holdNextAll = false;
      return new Promise((resolve) => {
        resolvePreModerationAll = resolve;
      });
    }
    if (serverState === "hidden" || serverState === "rehidden") {
      return {
        rows: [makeMsg(null, hiddenTimestamp)],
        more: false,
      };
    }
    if (serverState === "restored") {
      return {
        rows: [makeMsg("Restored body", null)],
        more: false,
      };
    }
    return {
      rows: [makeMsg("Original body", null)],
      more: false,
    };
  });

  const allKey = [
    ["messaging", "inboxPage"],
    { input: { page: 0, sessionCohortId: undefined }, type: "query" },
  ];

  const rendered = render(
    <QueryClientProvider client={client}>{ui()}</QueryClientProvider>,
  );
  try {
    // 1. Initial load in All and begin replying.
    expect(await screen.findByText("Original body")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.workflows.reply }));
    expect(
      document.querySelector('[data-reply-message-id="msg-restore-1"]')
        ?.textContent,
    ).toContain("Original body");

    // Start a pre-moderation All refetch that will resolve late.
    holdNextAll = true;
    act(() => {
      void client.refetchQueries({ queryKey: allKey, exact: true });
    });
    await waitFor(() => expect(resolvePreModerationAll).not.toBeNull());

    // 2. Moderator hides the message; Unread observes it hidden.
    serverState = "hidden";
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterUnread }),
    );
    expect(await screen.findByText(en.messaging.hiddenMessage)).toBeTruthy();
    expect(screen.queryByText(/Original body/)).toBeNull();
    expect(
      document.querySelector('[data-reply-message-id="msg-restore-1"]'),
    ).toBeNull();

    // 3. Late pre-moderation All fetch AND a stale manual cache write must NOT resurrect it.
    await act(async () => {
      resolvePreModerationAll?.({
        rows: [makeMsg("Original body", null)],
        more: false,
      });
      await Promise.resolve();
    });
    act(() => {
      client.setQueryData(allKey, {
        rows: [makeMsg("Original body", null)],
        more: false,
      });
    });
    expect(
      client.getQueryData<{
        rows: Array<{ id: string; body: string | null; hiddenAt: Date | null }>;
      }>(allKey)?.rows[0]?.body,
    ).toBeNull();

    // 4. Moderator restores the message; a fresh authorized fetch displays the restored body.
    serverState = "restored";
    await act(async () => {
      await client.refetchQueries({
        queryKey: [
          ["messaging", "inboxPage"],
          {
            input: { page: 0, sessionCohortId: undefined, unreadOnly: true },
            type: "query",
          },
        ],
        exact: true,
      });
    });

    const inboxSection = screen.getByRole("region", {
      name: en.messaging.inbox,
    });
    expect(
      await within(inboxSection).findByText("Restored body"),
    ).toBeTruthy();
    expect(screen.queryByText(en.messaging.hiddenMessage)).toBeNull();
    expect(
      document.querySelector('[data-reply-message-id="msg-restore-1"]')
        ?.textContent,
    ).toContain("Restored body");

    // Switching back to All (sibling previously redacted) refetches and also displays Restored body.
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.filterAll }),
    );
    expect(
      await within(inboxSection).findByText("Restored body"),
    ).toBeTruthy();
    expect(screen.queryByText(en.messaging.hiddenMessage)).toBeNull();

    // 5. Subsequent fresh re-moderation hides it cleanly again.
    serverState = "rehidden";
    await act(async () => {
      await client.refetchQueries({ queryKey: allKey, exact: true });
    });
    expect(await screen.findByText(en.messaging.hiddenMessage)).toBeTruthy();
    expect(screen.queryByText(/Restored body/)).toBeNull();
  } finally {
    rendered.unmount();
    client.clear();
  }
});

it("gives the privacy details disclosure summary a 44px mobile touch target while keeping desktop compact", () => {
  show("en");
  const summary = screen.getByText(en.messaging.privacyDetails);
  expect(summary.tagName).toBe("SUMMARY");
  expect(summary.className).toContain("min-h-11");
  expect(summary.className).toContain("lg:min-h-0");
});

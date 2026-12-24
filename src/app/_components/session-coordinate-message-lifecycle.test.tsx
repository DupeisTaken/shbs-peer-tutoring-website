/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { installSessionReadReceipts } from "~/lib/session-read-receipts";
import { createTestQueryClient } from "~/test/query-client";
import { MessageInbox } from "./message-inbox";
import { SessionCoordinateMessage } from "./session-coordinate-message";
import { SessionViewProvider } from "./session-view-state";
import { resetUserActivityForTest } from "./use-idle-poll";

vi.mock("./profile-dialog", () => ({
  ProfileDialog: ({
    title,
    children,
    pending,
    onClose,
  }: {
    title: string;
    children: React.ReactNode;
    pending?: boolean;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={title}>
      <h2>{title}</h2>
      {children}
      <button type="button" disabled={pending} onClick={onClose}>
        Close dialog
      </button>
    </div>
  ),
}));

type Contact = {
  id: string;
  name: string | null;
  username: string | null;
  role: string;
};

const remote = vi.hoisted(() => ({
  recipients: vi.fn<
    (input: {
      search?: string;
      page?: number;
      sessionCohortId?: string;
    }) => Promise<{ people: Contact[]; more: boolean }>
  >(),
  inboxPage: vi.fn<
    (input: {
      page: number;
      sessionCohortId?: string;
    }) => Promise<{ rows: unknown[]; more: boolean }>
  >(),
  permission: vi.fn<
    () => Promise<{ groups: string[]; source: string; restricted: boolean }>
  >(),
  send: vi.fn<(input: unknown) => Promise<{ count: number }>>(),
}));

vi.mock("~/trpc/react", async () => {
  const { useMutation, useQuery } = await import("@tanstack/react-query");
  return {
    api: {
      messaging: {
        recipients: {
          useQuery: (
            input: { search?: string; page?: number; sessionCohortId?: string },
            options?: { enabled?: boolean },
          ) =>
            useQuery({
              queryKey: [["messaging", "recipients"], { input, type: "query" }],
              queryFn: () => remote.recipients(input),
              enabled: options?.enabled ?? true,
            }),
        },
        permission: {
          useQuery: (
            _input: undefined,
            options?: { enabled?: boolean },
          ) =>
            useQuery({
              queryKey: [["messaging", "permission"], { type: "query" }],
              queryFn: () => remote.permission(),
              enabled: options?.enabled ?? true,
            }),
        },
        inboxPage: {
          useQuery: (
            input: { page: number; sessionCohortId?: string },
            options?: {
              enabled?: boolean;
              refetchInterval?: number | false;
              refetchIntervalInBackground?: boolean;
            },
          ) =>
            useQuery({
              queryKey: [["messaging", "inboxPage"], { input, type: "query" }],
              queryFn: () => remote.inboxPage(input),
              enabled: options?.enabled ?? true,
              refetchInterval: options?.refetchInterval,
              refetchIntervalInBackground: options?.refetchIntervalInBackground,
            }),
        },
        send: {
          useMutation: (options?: {
            onSuccess?: () => Promise<void> | void;
            onError?: () => void;
            onSettled?: () => void;
          }) =>
            useMutation({
              mutationFn: (input: unknown) => remote.send(input),
              onSuccess: async () => {
                await options?.onSuccess?.();
              },
              onError: () => {
                options?.onError?.();
              },
              onSettled: () => {
                options?.onSettled?.();
              },
            }),
        },
        markRead: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
      },
    },
  };
});

let client: QueryClient;

async function flushAsync(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-15T12:00:00Z"));
  resetUserActivityForTest(Date.now());
  window.sessionStorage.clear();
  client = createTestQueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  remote.recipients.mockReset().mockImplementation(async (input) => {
    const page = input.page ?? 0;
    const search = (input.search ?? "").toLowerCase();
    const cohort = input.sessionCohortId ?? "standalone";
    const all: Contact[] =
      page === 0
        ? [
            {
              id: `${cohort}-1`,
              name: `Alpha ${cohort}`,
              username: `alpha-${cohort}`,
              role: "STUDENT",
            },
            {
              id: `${cohort}-2`,
              name: `Beta ${cohort}`,
              username: `beta-${cohort}`,
              role: "TUTOR",
            },
          ]
        : [
            {
              id: `${cohort}-page-${page}`,
              name: `Page ${page + 1} ${cohort}`,
              username: `page${page + 1}-${cohort}`,
              role: "HEAD",
            },
          ];
    return {
      people: all.filter((c) =>
        `${c.name} ${c.username}`.toLowerCase().includes(search),
      ),
      more: page < 2,
    };
  });
  remote.permission.mockReset().mockResolvedValue({
    groups: ["MANAGEMENT"],
    source: "DEFAULT",
    restricted: false,
  });
  remote.inboxPage.mockReset().mockImplementation(async (input) => ({
    rows: [
      {
        id: `msg-${input.sessionCohortId ?? "standalone"}-p${input.page}`,
        sender: "Sender",
        recipient: "You",
        createdAt: new Date("2026-11-15T10:00:00Z"),
        supervisable: true,
        hiddenAt: null,
        body: `Message page ${input.page + 1} for ${input.sessionCohortId ?? "standalone"}`,
        incoming: false,
        canReply: false,
        replyRecipient: null,
        readAt: null,
      },
    ],
    more: input.page < 2,
  }));
  remote.send.mockReset().mockRejectedValue(new Error("Synthetic send retry"));
});

afterEach(() => {
  cleanup();
  client.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("stops 60s polling and idle resume for multiple closed cohorts while standalone /messages keeps polling, and revalidates only the reopened cohort (#1482, #1494)", async () => {
  render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <SessionViewProvider
          identity="synthetic-tutor"
          pathname="/dashboard"
          verified
        >
          <SessionCoordinateMessage
            cohortId="cohort-alpha"
            label="Message Alpha"
          />
          <SessionCoordinateMessage
            cohortId="cohort-beta"
            label="Message Beta"
          />
          <section aria-label="Standalone messages">
            <MessageInbox />
          </section>
        </SessionViewProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  await flushAsync();

  // Open cohort Alpha, draft a message, search & paginate locally, then close.
  fireEvent.click(screen.getByRole("button", { name: "Message Alpha" }));
  await flushAsync();
  const alphaDialog = screen.getByRole("dialog", { name: "Message Alpha" });
  const alphaSearch = within(alphaDialog).getByRole<HTMLInputElement>(
    "textbox",
    { name: en.workflows.search },
  );
  const alphaBody = within(alphaDialog).getByRole<HTMLTextAreaElement>(
    "textbox",
    { name: en.workflows.body },
  );
  fireEvent.change(alphaBody, { target: { value: "Alpha private draft" } });
  fireEvent.change(alphaSearch, { target: { value: "xyz" } });
  expect(alphaSearch.value).toBe("xyz");
  await act(async () => {
    vi.advanceTimersByTime(200);
  });
  await flushAsync();
  expect(within(alphaDialog).getByText(en.messaging.noMatches)).toBeTruthy();

  // Clear search and advance through multiple pages (1 -> 2 -> 3) in the dialog.
  fireEvent.change(alphaSearch, { target: { value: "" } });
  await flushAsync();
  const alphaRecipientsNav = within(alphaDialog).getByRole("navigation", {
    name: en.messaging.recipients,
  });
  fireEvent.click(
    within(alphaRecipientsNav).getByRole("button", { name: en.workflows.next }),
  );
  await flushAsync();
  expect(within(alphaRecipientsNav).getByRole("status").textContent).toContain(
    "2",
  );
  fireEvent.click(
    within(alphaRecipientsNav).getByRole("button", { name: en.workflows.next }),
  );
  await flushAsync();
  expect(within(alphaRecipientsNav).getByRole("status").textContent).toContain(
    "3",
  );

  const alphaInboxNav = within(alphaDialog).getByRole("navigation", {
    name: en.messaging.inbox,
  });
  fireEvent.click(
    within(alphaInboxNav).getByRole("button", { name: en.workflows.next }),
  );
  await flushAsync();
  expect(
    within(alphaDialog).getByText("Message page 2 for cohort-alpha"),
  ).toBeTruthy();
  fireEvent.click(
    within(alphaInboxNav).getByRole("button", { name: en.workflows.next }),
  );
  await flushAsync();
  expect(
    within(alphaDialog).getByText("Message page 3 for cohort-alpha"),
  ).toBeTruthy();
  expect(within(alphaInboxNav).getByRole("status").textContent).toContain("3");
  expect(alphaBody.value).toBe("Alpha private draft");
  expect(
    within(alphaDialog).getByRole("button", {
      name: /Remove Alpha cohort-alpha/,
    }),
  ).toBeTruthy();
  expect(window.sessionStorage.length).toBe(0);

  // Pin clientKey via a rejected send attempt, then close Alpha.
  fireEvent.click(
    within(alphaDialog).getByRole("button", { name: en.workflows.send }),
  );
  await flushAsync();
  const alphaFirstKey = (
    remote.send.mock.calls[0]?.[0] as { clientKey: string }
  ).clientKey;
  fireEvent.click(
    within(alphaDialog).getByRole("button", { name: "Close dialog" }),
  );
  await flushAsync();

  // Reopen Alpha within staleTime (5s < 30s) -> still revalidates once while keeping draft.
  remote.inboxPage.mockClear();
  remote.recipients.mockClear();
  remote.permission.mockClear();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  fireEvent.click(screen.getByRole("button", { name: "Message Alpha" }));
  await flushAsync();
  expect(
    remote.inboxPage.mock.calls.filter(
      ([input]) => input.sessionCohortId === "cohort-alpha",
    ),
  ).toHaveLength(1);
  expect(
    remote.recipients.mock.calls.filter(
      ([input]) => input.sessionCohortId === "cohort-alpha",
    ),
  ).toHaveLength(1);
  expect(remote.permission).toHaveBeenCalledTimes(1);
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "Message Alpha" })).getByRole(
      "button",
      { name: "Close dialog" },
    ),
  );
  await flushAsync();

  // Standalone /messages also supports typing, clearing, and advancing multiple result pages
  // while keeping selected recipients and body intact and persisting list state.
  const standalone = screen.getByRole("region", { name: "Standalone messages" });
  const standaloneSearch = within(standalone).getByRole<HTMLInputElement>(
    "textbox",
    { name: en.workflows.search },
  );
  const standaloneBody = within(standalone).getByRole<HTMLTextAreaElement>(
    "textbox",
    { name: en.workflows.body },
  );
  fireEvent.click(
    within(standalone).getByRole("checkbox", { name: /Alpha standalone/ }),
  );
  fireEvent.change(standaloneBody, { target: { value: "Standalone draft" } });
  fireEvent.change(standaloneSearch, { target: { value: "xyz" } });
  expect(standaloneSearch.value).toBe("xyz");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  await flushAsync();
  expect(within(standalone).getByText(en.messaging.noMatches)).toBeTruthy();
  fireEvent.change(standaloneSearch, { target: { value: "" } });
  await flushAsync();
  const standaloneRecipientsNav = within(standalone).getByRole("navigation", {
    name: en.messaging.recipients,
  });
  fireEvent.click(
    within(standaloneRecipientsNav).getByRole("button", {
      name: en.workflows.next,
    }),
  );
  await flushAsync();
  fireEvent.click(
    within(standaloneRecipientsNav).getByRole("button", {
      name: en.workflows.next,
    }),
  );
  await flushAsync();
  expect(
    within(standaloneRecipientsNav).getByRole("status").textContent,
  ).toContain("3");
  const standaloneInboxNav = within(standalone).getByRole("navigation", {
    name: en.messaging.inbox,
  });
  fireEvent.click(
    within(standaloneInboxNav).getByRole("button", { name: en.workflows.next }),
  );
  await flushAsync();
  fireEvent.click(
    within(standaloneInboxNav).getByRole("button", { name: en.workflows.next }),
  );
  await flushAsync();
  expect(
    within(standalone).getByText("Message page 3 for standalone"),
  ).toBeTruthy();
  expect(standaloneBody.value).toBe("Standalone draft");
  expect(
    within(standalone).getByRole("button", { name: /Remove Alpha standalone/ }),
  ).toBeTruthy();
  expect(window.sessionStorage.length).toBeGreaterThan(0);

  // Open cohort Beta, then close Beta as well.
  fireEvent.click(screen.getByRole("button", { name: "Message Beta" }));
  await flushAsync();
  const betaDialog = screen.getByRole("dialog", { name: "Message Beta" });
  fireEvent.click(
    within(betaDialog).getByRole("button", { name: "Close dialog" }),
  );
  await flushAsync();

  // Clear call counts and stay active in the foreground for > 1 minute.
  remote.inboxPage.mockClear();
  remote.recipients.mockClear();
  remote.permission.mockClear();

  await act(async () => {
    resetUserActivityForTest(Date.now());
    vi.advanceTimersByTime(65_000);
  });
  await flushAsync();

  // Standalone /messages polls at 60s; BOTH closed cohorts stay completely silent.
  const polledCohorts = remote.inboxPage.mock.calls.map(
    ([input]) => input.sessionCohortId,
  );
  expect(polledCohorts).toContain(undefined);
  expect(polledCohorts).not.toContain("cohort-alpha");
  expect(polledCohorts).not.toContain("cohort-beta");
  expect(remote.recipients).not.toHaveBeenCalled();

  // Advance past the 2-minute idle threshold so standalone polling pauses too.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(125_000);
  });
  await flushAsync();

  // While idle, advancing another 3 minutes triggers zero polls for standalone OR closed cohorts.
  remote.inboxPage.mockClear();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(180_000);
  });
  await flushAsync();
  expect(remote.inboxPage).not.toHaveBeenCalled();

  await act(async () => {
    resetUserActivityForTest(Date.now());
  });
  await flushAsync();

  const resumedCohorts = remote.inboxPage.mock.calls.map(
    ([input]) => input.sessionCohortId,
  );
  expect(resumedCohorts).toContain(undefined);
  expect(resumedCohorts).not.toContain("cohort-alpha");
  expect(resumedCohorts).not.toContain("cohort-beta");

  // Reopen Alpha -> revalidates Alpha once (not Beta) and retains draft + clientKey.
  remote.inboxPage.mockClear();
  remote.recipients.mockClear();
  remote.permission.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Message Alpha" }));
  await flushAsync();

  expect(
    remote.inboxPage.mock.calls.filter(
      ([input]) => input.sessionCohortId === "cohort-alpha",
    ),
  ).toHaveLength(1);
  expect(
    remote.inboxPage.mock.calls.filter(
      ([input]) => input.sessionCohortId === "cohort-beta",
    ),
  ).toHaveLength(0);
  expect(
    remote.recipients.mock.calls.filter(
      ([input]) => input.sessionCohortId === "cohort-alpha",
    ),
  ).toHaveLength(1);
  expect(remote.permission).toHaveBeenCalledTimes(1);

  const reopenedAlpha = screen.getByRole("dialog", { name: "Message Alpha" });
  expect(
    within(reopenedAlpha).getByRole<HTMLTextAreaElement>("textbox", {
      name: en.workflows.body,
    }).value,
  ).toBe("Alpha private draft");
  fireEvent.click(
    within(reopenedAlpha).getByRole("button", { name: en.workflows.send }),
  );
  await flushAsync();
  const alphaRetryKey = (
    remote.send.mock.calls[1]?.[0] as { clientKey: string }
  ).clientKey;
  expect(alphaRetryKey).toBe(alphaFirstKey);
});

it.each(["live-contacts", "history-rows"] as const)(
  "recovers cleanly into real MessageInbox with installed read receipts after history FORBIDDEN retry (%s) (#1482, #1483)",
  async (recoveryMode) => {
    vi.useRealTimers();
    installSessionReadReceipts(client);
    const forbidden = Object.assign(new Error("Forbidden"), {
      data: { code: "FORBIDDEN" },
    });
    remote.recipients.mockResolvedValueOnce({ people: [], more: false });
    remote.inboxPage.mockRejectedValueOnce(forbidden);

    render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
          <SessionCoordinateMessage
            cohortId={`cohort-recover-${recoveryMode}`}
            label="Recover Cohort"
          />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );

    // Open -> contacts empty, history FORBIDDEN -> denied panel shown.
    fireEvent.click(screen.getByRole("button", { name: "Recover Cohort" }));
    const deniedDialog = await screen.findByRole("dialog", {
      name: "Recover Cohort",
    });
    expect(
      await within(deniedDialog).findByText(
        en.sessionPlanning.messageUnavailable,
      ),
    ).toBeTruthy();

    // Close and reopen -> stays denied with zero automatic refetches.
    const callsBeforeClose = {
      recipients: remote.recipients.mock.calls.length,
      inboxPage: remote.inboxPage.mock.calls.length,
    };
    fireEvent.click(
      within(deniedDialog).getByRole("button", { name: "Close dialog" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Recover Cohort" }));
    expect(
      await within(
        screen.getByRole("dialog", { name: "Recover Cohort" }),
      ).findByText(en.sessionPlanning.messageUnavailable),
    ).toBeTruthy();
    expect(remote.recipients).toHaveBeenCalledTimes(callsBeforeClose.recipients);
    expect(remote.inboxPage).toHaveBeenCalledTimes(callsBeforeClose.inboxPage);

    // Retry recovers into real MessageInbox without tripping useSessionAccessDenied.
    if (recoveryMode === "live-contacts") {
      remote.recipients.mockResolvedValue({
        people: [
          {
            id: "peer-1",
            name: "Recovered Live Peer",
            username: "live-peer",
            role: "TUTOR",
          },
        ],
        more: false,
      });
      remote.inboxPage.mockResolvedValue({ rows: [], more: false });
    } else {
      remote.recipients.mockResolvedValue({ people: [], more: false });
      remote.inboxPage.mockResolvedValue({
        rows: [
          {
            id: "hist-1",
            sender: "Former Peer",
            recipient: "You",
            createdAt: new Date("2026-11-15T10:00:00Z"),
            supervisable: true,
            hiddenAt: null,
            body: "Recovered cohort history message",
            incoming: true,
            canReply: false,
            replyRecipient: null,
            readAt: new Date("2026-11-15T10:05:00Z"),
          },
        ],
        more: false,
      });
    }

    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Recover Cohort" })).getByRole(
        "button",
        { name: en.sessionPlanning.retry },
      ),
    );

    expect(
      await screen.findByRole("textbox", {
        name: en.workflows.body,
      }),
    ).toBeTruthy();
    const recoveredDialog = screen.getByRole("dialog", {
      name: "Recover Cohort",
    });
    expect(
      within(recoveredDialog).queryByText(en.participantRecovery.accessDenied),
    ).toBeNull();
    if (recoveryMode === "live-contacts") {
      expect(
        within(recoveredDialog).getByRole("button", {
          name: /Remove Recovered Live Peer/,
        }),
      ).toBeTruthy();
    } else {
      expect(
        within(recoveredDialog).getByText("Recovered cohort history message"),
      ).toBeTruthy();
    }
  },
);

/** @vitest-environment jsdom */
import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { createTestQueryClient } from "~/test/query-client";
import { SessionCoordinateMessage } from "./session-coordinate-message";

type Contact = {
  id: string;
  name: string | null;
  username: string | null;
  role: string;
};

type InboxProps = {
  viewScope?: string;
  sessionCohortId?: string;
  initialRecipients?: Contact[];
  dialog?: { open: boolean; title: string; onClose: () => void };
};

const state = vi.hoisted(() => ({
  client: null as QueryClient | null,
  recipients: vi.fn<(input: { sessionCohortId: string }) => Promise<{ people: Contact[] }>>(),
  inboxPage: vi.fn<
    (input: { page: number; sessionCohortId: string }) => Promise<{ rows: unknown[]; more: boolean }>
  >(),
  send: vi.fn<(payload: { cohortId?: string; body: string }) => Promise<void>>(),
  lastInboxProps: null as InboxProps | null,
}));

vi.mock("~/trpc/react", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    api: {
      messaging: {
        recipients: {
          useQuery: (
            input: { sessionCohortId: string },
            options?: { enabled?: boolean },
          ) =>
            useQuery({
              queryKey: [["messaging", "recipients"], input],
              queryFn: () => state.recipients(input),
              enabled: options?.enabled ?? true,
            }),
        },
        inboxPage: {
          useQuery: (
            input: { page: number; sessionCohortId: string },
            options?: { enabled?: boolean },
          ) =>
            useQuery({
              queryKey: [["messaging", "inboxPage"], { input, type: "query" }],
              queryFn: () => state.inboxPage(input),
              enabled: options?.enabled ?? true,
            }),
        },
      },
    },
  };
});

vi.mock("./message-inbox", () => ({
  MessageInbox: (props: InboxProps) => {
    state.lastInboxProps = props;
    const [body, setBody] = useState("");
    const [sending, setSending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [sent, setSent] = useState(false);
    if (!props.dialog?.open) return null;
    const send = async () => {
      if (!body.trim() || sending) return;
      setSending(true);
      setError(null);
      try {
        await state.send({ cohortId: props.sessionCohortId, body: body.trim() });
        setBody("");
        setSent(true);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Send failed");
      } finally {
        setSending(false);
      }
    };
    return (
      <dialog open aria-label={props.dialog.title}>
        <h2>{props.dialog.title}</h2>
        <ul>
          {(props.initialRecipients ?? []).map((person) => (
            <li key={person.id}>{person.name ?? person.username ?? person.id}</li>
          ))}
        </ul>
        <label>
          Message body
          <textarea
            aria-label="Message body"
            disabled={sending}
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        {sent && <p role="status">Message sent</p>}
        <button
          type="button"
          disabled={sending || !body.trim()}
          onClick={() => void send()}
        >
          Send
        </button>
        <button
          type="button"
          disabled={sending}
          onClick={props.dialog.onClose}
        >
          Cancel
        </button>
      </dialog>
    );
  },
}));

const defer = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

function mount(cohortId = "cohort-1", label?: string, staleTime = 0) {
  state.client = createTestQueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={state.client}>
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <SessionCoordinateMessage cohortId={cohortId} label={label} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.lastInboxProps = null;
  state.recipients.mockReset().mockResolvedValue({
    people: [
      { id: "u-1", name: "Sam Tutor", username: "sam", role: "TUTOR" },
    ],
  });
  state.inboxPage.mockReset().mockResolvedValue({ rows: [], more: false });
  state.send.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  state.client?.clear();
});

it("does not read contacts until opened, shows loading state, and opens the scoped composer", async () => {
  const pending = defer<{ people: Contact[] }>();
  state.recipients.mockReturnValueOnce(pending.promise);

  mount("cohort-42");
  expect(state.recipients).not.toHaveBeenCalled();

  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(state.recipients).toHaveBeenCalledWith({
    sessionCohortId: "cohort-42",
  });
  expect(screen.getByText(en.sessionPlanning.load)).toBeTruthy();

  await act(async () => {
    pending.resolve({
      people: [
        { id: "u-1", name: "Sam Tutor", username: "sam", role: "TUTOR" },
      ],
    });
  });

  expect(await screen.findByText("Sam Tutor")).toBeTruthy();
  const dialog = screen.getByRole("dialog", {
    name: en.sessionPlanning.message,
  });
  expect(within(dialog).getByText("Sam Tutor")).toBeTruthy();
  expect(state.lastInboxProps?.viewScope).toBe("session:cohort-42");
  expect(state.lastInboxProps?.sessionCohortId).toBe("cohort-42");
});

it("preserves draft across cancel/reopen, disables controls while sending, and handles send errors and success", async () => {
  mount("cohort-7", "Coordinate with tutor");
  fireEvent.click(
    screen.getByRole("button", { name: "Coordinate with tutor" }),
  );

  const sendBtn = await screen.findByRole<HTMLButtonElement>("button", {
    name: "Send",
  });
  const dialog = screen.getByRole("dialog", {
    name: "Coordinate with tutor",
  });
  expect(sendBtn.disabled).toBe(true);

  fireEvent.change(within(dialog).getByLabelText("Message body"), {
    target: { value: "Can we meet 10 minutes earlier?" },
  });
  expect(sendBtn.disabled).toBe(false);

  // Cancel closes the dialog while retaining the mounted composer draft.
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(
    screen.getByRole("button", { name: "Coordinate with tutor" }),
  );
  const reopened = await screen.findByRole("dialog", {
    name: "Coordinate with tutor",
  });
  expect(
    within(reopened).getByLabelText<HTMLTextAreaElement>("Message body").value,
  ).toBe("Can we meet 10 minutes earlier?");

  // Failed send surfaces error and keeps draft.
  state.send.mockRejectedValueOnce(new Error("Delivery unavailable"));
  fireEvent.click(within(reopened).getByRole("button", { name: "Send" }));
  expect(await within(reopened).findByRole("alert")).toBeTruthy();
  expect(
    within(reopened).getByLabelText<HTMLTextAreaElement>("Message body").value,
  ).toBe("Can we meet 10 minutes earlier?");

  // Pending send disables inputs and buttons until completion.
  const inflight = defer<void>();
  state.send.mockReturnValueOnce(inflight.promise);
  fireEvent.click(within(reopened).getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(
      within(reopened).getByRole<HTMLButtonElement>("button", {
        name: "Send",
      }).disabled,
    ).toBe(true),
  );
  expect(
    within(reopened).getByRole<HTMLButtonElement>("button", {
      name: "Cancel",
    }).disabled,
  ).toBe(true);

  await act(async () => {
    inflight.resolve(undefined);
  });
  expect(await within(reopened).findByRole("status")).toBeTruthy();
  expect(state.send).toHaveBeenLastCalledWith({
    cohortId: "cohort-7",
    body: "Can we meet 10 minutes earlier?",
  });
});

it("shows error recovery with retry, access-denied notice, and empty-recipient state", async () => {
  // Transient read error -> retry succeeds.
  state.recipients.mockRejectedValueOnce(new Error("Network down"));
  const first = mount("cohort-err");
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(await screen.findByText(en.sessionPlanning.loadFailed)).toBeTruthy();

  state.recipients.mockResolvedValueOnce({
    people: [{ id: "u-2", name: "Alex", username: "alex", role: "TUTEE" }],
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.retry }),
  );
  expect(await screen.findByText("Alex")).toBeTruthy();
  first.unmount();

  // Access denied (FORBIDDEN) renders unavailable panel with retry.
  state.recipients.mockRejectedValueOnce(
    Object.assign(new Error("Forbidden"), { data: { code: "FORBIDDEN" } }),
  );
  const second = mount("cohort-denied");
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(
    await screen.findByText(en.sessionPlanning.messageUnavailable),
  ).toBeTruthy();
  second.unmount();

  // Empty recipient list with no historical cohort messages renders unavailable empty state without retry button.
  state.recipients.mockResolvedValueOnce({ people: [] });
  state.inboxPage.mockResolvedValueOnce({ rows: [], more: false });
  mount("cohort-empty");
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(
    await screen.findByText(en.sessionPlanning.messageUnavailable),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.sessionPlanning.retry }),
  ).toBeNull();
});

it("opens the scoped inbox for historical cohort threads when no live recipients remain", async () => {
  state.recipients.mockResolvedValueOnce({ people: [] });
  state.inboxPage.mockResolvedValueOnce({
    rows: [{ id: "m-hist", body: "Earlier coordination message" }],
    more: false,
  });
  mount("cohort-ended");
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );

  expect(await screen.findByLabelText("Message body")).toBeTruthy();
  const dialog = screen.getByRole("dialog", {
    name: en.sessionPlanning.message,
  });
  expect(dialog).toBeTruthy();
  expect(state.inboxPage).toHaveBeenCalledWith({
    page: 0,
    sessionCohortId: "cohort-ended",
  });
  expect(state.lastInboxProps?.sessionCohortId).toBe("cohort-ended");
  expect(state.lastInboxProps?.initialRecipients).toEqual([]);
});

it("handles transient error and forbidden responses on cohort history fallback", async () => {
  state.recipients.mockResolvedValueOnce({ people: [] });
  state.inboxPage.mockRejectedValueOnce(new Error("Temporary outage"));
  const first = mount("cohort-hist-err");
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(await screen.findByText(en.sessionPlanning.loadFailed)).toBeTruthy();

  state.inboxPage.mockResolvedValueOnce({
    rows: [{ id: "m-hist", body: "Recovered history" }],
    more: false,
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.retry }),
  );
  expect(await screen.findByLabelText("Message body")).toBeTruthy();
  expect(
    screen.getByRole("dialog", { name: en.sessionPlanning.message }),
  ).toBeTruthy();
  first.unmount();

  state.recipients.mockResolvedValueOnce({ people: [] });
  state.inboxPage.mockRejectedValueOnce(
    Object.assign(new Error("Forbidden"), { data: { code: "FORBIDDEN" } }),
  );
  mount("cohort-hist-denied");
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(
    await screen.findByText(en.sessionPlanning.messageUnavailable),
  ).toBeTruthy();
});

it("suspends pre-inbox probe reads while closed and revalidates on reopen (#1482)", async () => {
  state.recipients.mockResolvedValueOnce({ people: [] });
  state.inboxPage.mockResolvedValueOnce({ rows: [], more: false });
  mount("cohort-empty-reopen");

  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(
    await screen.findByText(en.sessionPlanning.messageUnavailable),
  ).toBeTruthy();
  expect(state.recipients).toHaveBeenCalledTimes(1);
  expect(state.inboxPage).toHaveBeenCalledTimes(1);

  // Close the dialog before inboxMounted becomes true.
  fireEvent.click(
    screen.getByRole("button", { name: en.accountProfile.close }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();

  // Reopen -> revalidates contacts and transitions into the composer when contacts now exist,
  // without issuing a redundant cohort history read.
  state.recipients.mockResolvedValueOnce({
    people: [{ id: "u-9", name: "Reopened Contact", username: "reopen", role: "TUTOR" }],
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(await screen.findByText("Reopened Contact")).toBeTruthy();
  expect(state.recipients).toHaveBeenCalledTimes(2);
  expect(state.inboxPage).toHaveBeenCalledTimes(1);
});

it.each(["contacts", "history"] as const)(
  "keeps %s denial latched across close and reopen without automatic refetches until Retry (#1482)",
  async (source) => {
    const forbidden = Object.assign(new Error("Forbidden"), {
      data: { code: "FORBIDDEN" },
    });
    if (source === "contacts") {
      state.recipients.mockRejectedValueOnce(forbidden);
    } else {
      state.recipients.mockResolvedValueOnce({ people: [] });
      state.inboxPage.mockRejectedValueOnce(forbidden);
    }
    mount(`cohort-denied-${source}`);

    fireEvent.click(
      screen.getByRole("button", { name: en.sessionPlanning.message }),
    );
    expect(
      await screen.findByText(en.sessionPlanning.messageUnavailable),
    ).toBeTruthy();
    const callsBeforeClose = {
      recipients: state.recipients.mock.calls.length,
      inboxPage: state.inboxPage.mock.calls.length,
    };

    // Close and reopen: denial stays latched with zero automatic refetches.
    fireEvent.click(
      screen.getByRole("button", { name: en.accountProfile.close }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: en.sessionPlanning.message }),
    );
    expect(
      await screen.findByText(en.sessionPlanning.messageUnavailable),
    ).toBeTruthy();
    expect(state.recipients).toHaveBeenCalledTimes(callsBeforeClose.recipients);
    expect(state.inboxPage).toHaveBeenCalledTimes(callsBeforeClose.inboxPage);

    // Explicit Retry revalidates and recovers once authorized.
    state.recipients.mockResolvedValueOnce({
      people: [{ id: "u-ok", name: "Recovered Peer", username: "ok", role: "TUTOR" }],
    });
    if (source === "history") {
      state.inboxPage.mockResolvedValueOnce({ rows: [], more: false });
    }
    fireEvent.click(
      screen.getByRole("button", { name: en.sessionPlanning.retry }),
    );
    expect(await screen.findByText("Recovered Peer")).toBeTruthy();
  },
);

it("clears reopen revalidating state when reopen returns FORBIDDEN so subsequent Retry does not double-fetch (#1482)", async () => {
  state.recipients.mockResolvedValueOnce({ people: [] });
  state.inboxPage.mockResolvedValueOnce({ rows: [], more: false });
  mount("cohort-reopen-denied", undefined, 30_000);

  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(
    await screen.findByText(en.sessionPlanning.messageUnavailable),
  ).toBeTruthy();

  // Close, then reopen while contacts returns FORBIDDEN.
  fireEvent.click(
    screen.getByRole("button", { name: en.accountProfile.close }),
  );
  state.recipients.mockRejectedValueOnce(
    Object.assign(new Error("Forbidden"), { data: { code: "FORBIDDEN" } }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.message }),
  );
  expect(
    await screen.findByRole("button", { name: en.sessionPlanning.retry }),
  ).toBeTruthy();

  // Retry succeeds with empty contacts + empty history -> exactly one contacts + one history fetch, no extra reopen refetch.
  state.recipients.mockClear().mockResolvedValue({ people: [] });
  state.inboxPage.mockClear().mockResolvedValue({ rows: [], more: false });
  fireEvent.click(
    screen.getByRole("button", { name: en.sessionPlanning.retry }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: en.sessionPlanning.retry }),
    ).toBeNull(),
  );
  // Flush passive effects so any stale reopen effect or observer option sync would run.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(state.recipients).toHaveBeenCalledTimes(1);
  expect(state.inboxPage).toHaveBeenCalledTimes(1);
});

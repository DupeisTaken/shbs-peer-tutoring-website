/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  act,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { ProgramEmailSettings } from "./program-email-settings";
import type { RouterOutputs } from "~/trpc/react";

type ChannelState = "READY" | "UNAVAILABLE" | "UNCONFIGURED" | "LOCAL";
const mock = vi.hoisted(() => ({
  settings: undefined as
    undefined | RouterOutputs["program"]["emailNotificationSettings"],
  settingsError: null as (Error & { data?: { code: string } }) | null,
  status: undefined as
    | undefined
    | {
        channels: {
          category: "SECURITY" | "PROGRAM";
          state: ChannelState;
          checkedAt: Date;
        }[];
        retrying: number;
        failed: number;
        uncertain: number;
      },
  statusError: null as Error | null,
  uncertainList: undefined as
    | undefined
    | {
        total: number;
        items: {
          id: string;
          category: string;
          preferenceTopic: string | null;
          event: string;
          recipient: string;
          status: string;
          createdAt: Date;
          attemptStartedAt: Date | null;
        }[];
      },
  uncertainError: null as Error | null,
  uncertainFetching: false,
  fetching: false,
  pending: false,
  saveError: null as { message: string; data?: { approvalId?: string } } | null,
  refetch: vi.fn(),
  uncertainRefetch: vi.fn(),
  uncertainQuery: vi.fn(),
  ackUncertain: vi.fn(),
  settingsRefetch: vi.fn(),
  mutate: vi.fn(),
  binding: vi.fn(),
  query: vi.fn(),
  resend: vi.fn(),
}));
vi.mock("./program-notification-locks", () => ({
  ProgramNotificationLocks: () => null,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      program: { emailNotificationSettings: { invalidate: vi.fn() } },
      account: { emailSettings: { invalidate: vi.fn() } },
    }),
    program: {
      resendStuckEmails: {
        useMutation: () => ({ mutateAsync: mock.resend, isPending: false }),
      },
      uncertainEmailDeliveries: {
        useQuery: (...args: unknown[]) => {
          mock.uncertainQuery(...args);
          return {
            data: mock.uncertainList,
            error: mock.uncertainError,
            isFetching: mock.uncertainFetching,
            refetch: mock.uncertainRefetch,
          };
        },
      },
      acknowledgeUncertainEmails: {
        useMutation: () => ({
          mutateAsync: mock.ackUncertain,
          isPending: false,
        }),
      },
      emailNotificationSettings: {
        useQuery: () => ({
          data: mock.settings,
          error: mock.settingsError,
          isFetching: false,
          refetch: mock.settingsRefetch,
        }),
      },
      emailDeliveryStatus: {
        useQuery: (...args: unknown[]) => {
          mock.query(...args);
          return {
            data: mock.status,
            error: mock.statusError,
            isFetching: mock.fetching,
            refetch: mock.refetch,
          };
        },
      },
      setEmailNotifications: {
        useMutation: () => ({
          mutate: mock.mutate,
          isPending: mock.pending,
          error: mock.saveError,
        }),
      },
      setSecondaryEmailBinding: {
        useMutation: () => ({ mutate: mock.binding, isPending: mock.pending }),
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mock.settings = {
    enabled: false,
    secondaryEmailBindingEnabled: true,
    canEdit: true,
    canApply: true,
    deliveryAvailable: true,
    failed: 0,
  };
  mock.settingsError = null;
  mock.status = {
    channels: [
      {
        category: "SECURITY",
        state: "READY",
        checkedAt: new Date("2026-10-09T03:00:00Z"),
      },
      {
        category: "PROGRAM",
        state: "READY",
        checkedAt: new Date("2026-10-09T03:00:00Z"),
      },
    ],
    retrying: 0,
    failed: 0,
    uncertain: 0,
  };
  mock.statusError = null;
  mock.uncertainList = {
    total: 2,
    items: [
      {
        id: "delivery-1",
        category: "info",
        preferenceTopic: "announcements",
        event: "announcement_published",
        recipient: "alice@example.test",
        status: "UNCERTAIN",
        createdAt: new Date("2026-12-30T15:55:17Z"),
        attemptStartedAt: new Date("2026-12-30T15:55:18Z"),
      },
      {
        id: "delivery-2",
        category: "info",
        preferenceTopic: null,
        event: "announcement_published",
        recipient: "bob@example.test",
        status: "UNCERTAIN_RECOVERY",
        createdAt: new Date("2026-12-30T15:55:17Z"),
        attemptStartedAt: new Date("2026-12-30T15:55:19Z"),
      },
    ],
  };
  mock.uncertainError = null;
  mock.uncertainFetching = false;
  mock.fetching = false;
  mock.pending = false;
  mock.saveError = null;
  mock.refetch.mockImplementation(() =>
    Promise.resolve({ isSuccess: true, data: mock.status }),
  );
  mock.uncertainRefetch.mockImplementation(() =>
    Promise.resolve({ isSuccess: true, data: mock.uncertainList }),
  );
  mock.resend.mockResolvedValue({ queued: 1 });
  mock.ackUncertain.mockResolvedValue({ reviewed: 2 });
});
afterEach(cleanup);
function content(chinese = false, deliveryQuota?: ReactNode) {
  return (
    <NextIntlClientProvider
      locale={chinese ? "zh" : "en"}
      messages={chinese ? zh : en}
      timeZone="Asia/Shanghai"
    >
      <input aria-label="Other program draft" defaultValue="Unchanged draft" />
      <ProgramEmailSettings deliveryQuota={deliveryQuota} />
    </NextIntlClientProvider>
  );
}

it("shows the quota on Delivery settings and removes it after access is denied", () => {
  const tree = content(false, <h3>Email Quota</h3>);
  const quota = () => screen.queryByRole("heading", { name: "Email Quota" });
  const view = render(tree);
  expect(
    screen.getByRole("heading", { name: en.programEmail.deliveryTitle })
      .compareDocumentPosition(screen.getByRole("heading", { name: "Email Quota" })),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  fireEvent.click(
    screen.getByRole("tab", { name: en.notificationLocks.requiredTab }),
  );
  expect(quota()).toBeNull();
  fireEvent.click(
    screen.getByRole("tab", { name: en.notificationLocks.deliveryTab }),
  );
  expect(quota()).toBeTruthy();

  mock.settingsError = Object.assign(new Error("Access denied"), {
    data: { code: "FORBIDDEN" },
  });
  view.rerender(content(false, <h3>Email Quota</h3>));
  expect(screen.queryByText("Email Quota")).toBeNull();
});

// Coordinator proposal authority keeps diagnostics and settings requests available,
// but never grants the immediate Admin/Head-only resend action.
it.each([false, true])(
  "retains diagnostics and a Coordinator's pending setting request without resend (Chinese=%s)",
  (chinese) => {
    mock.settings!.canApply = false;
    mock.status!.failed = 1;
    mock.saveError = {
      message: "Approval queued",
      data: { approvalId: "email-request" },
    };
    render(content(chinese));
    const messages = chinese ? zh : en;
    expect(screen.getByText(messages.approvals.queuedBody)).toBeTruthy();
    expect(
      screen.getByText(messages.programEmail.channel.SECURITY),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: messages.programEmail.resendStuck,
      }),
    ).toBeNull();
    expect(screen.getByText(messages.approvals.sensitiveHelp)).toBeTruthy();
    expect(screen.queryByText(messages.programEmail.resendHelp)).toBeNull();
    expect(
      screen.getByRole("checkbox", {
        name: messages.approvals.requestChange.replace(
          "{setting}",
          messages.programEmail.enable,
        ),
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("checkbox", {
        name: messages.approvals.requestChange.replace(
          "{setting}",
          messages.programEmail.bindingEnable,
        ),
      }),
    ).toBeTruthy();
    expect(screen.queryByText("Approval queued")).toBeNull();
    expect(screen.queryByText(messages.programEmail.saved)).toBeNull();
    expect(
      screen.getByRole<HTMLInputElement>("textbox", {
        name: "Other program draft",
      }).value,
    ).toBe("Unchanged draft");
    expect(mock.resend).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "warns for a broken security sender even when optional mail is disabled (Chinese=%s)",
  (chinese) => {
    mock.status!.channels[0]!.state = "UNAVAILABLE";
    render(content(chinese));
    const messages = (chinese ? zh : en).programEmail;
    expect(screen.getByText(messages.transport.UNAVAILABLE)).toBeTruthy();
    expect(screen.getByText(messages.channel.SECURITY)).toBeTruthy();
    expect(screen.getByText(messages.deliveryHelp)).toBeTruthy();
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: messages.enable })
        .checked,
    ).toBe(false);
  },
);

it.each(["UNCONFIGURED", "LOCAL"] as const)(
  "distinguishes %s from a successful SMTP check",
  (state) => {
    mock.status!.channels.forEach((channel) => {
      channel.state = state;
    });
    render(content());
    expect(screen.getAllByText(en.programEmail.transport[state])).toHaveLength(
      2,
    );
    expect(screen.queryByText(en.programEmail.transport.READY)).toBeNull();
  },
);

it("shows retrying and exhausted deliveries separately even when SMTP authentication passes", () => {
  mock.status!.retrying = 3;
  mock.status!.failed = 2;
  render(content());
  expect(
    screen.getByText(en.programEmail.retrying.replace("{count}", "3")),
  ).toBeTruthy();
  expect(
    screen.getByText(en.programEmail.failed.replace("{count}", "2")),
  ).toBeTruthy();
  expect(screen.getAllByText(en.programEmail.transport.READY)).toHaveLength(2);
});

it.each([false, true])(
  "shows uncertain outcomes separately and does not enable replay (Chinese=%s)",
  (chinese) => {
    mock.status!.uncertain = 2;
    render(content(chinese));
    const copy = chinese ? zh.programEmail : en.programEmail;
    const expected = chinese
      ? "有 2 封邮件的投递结果需要核查。这些邮件可能已发送，不会自动重试。"
      : "Email delivery outcomes needing review: 2. These emails may already have been sent and will not be retried automatically.";
    expect(screen.getByText(expected)).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: copy.resendStuck })
        .disabled,
    ).toBe(true);
    expect(mock.resend).not.toHaveBeenCalled();
  },
);

it("loads diagnostics with bounded foreground polling and no automatic retry storm", () => {
  mock.status = undefined;
  mock.fetching = true;
  render(content());
  expect(screen.getByRole("status").textContent).toContain(
    en.programEmail.checking,
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.programEmail.checking,
    }).disabled,
  ).toBe(true);
  expect(mock.query).toHaveBeenCalledWith(
    undefined,
    expect.objectContaining({
      refetchIntervalInBackground: false,
      retry: false,
    }),
  );
  const queryOpts = mock.query.mock.calls.at(-1)?.[1] as {
    refetchInterval: (query: {
      state: { data?: { retrying?: number } };
    }) => number | false;
  };
  expect(typeof queryOpts.refetchInterval).toBe("function");
  expect(queryOpts.refetchInterval({ state: { data: { retrying: 0 } } })).toBe(
    false,
  );
  expect(queryOpts.refetchInterval({ state: { data: { retrying: 2 } } })).toBe(
    60_000,
  );
});

it.each([false, true])(
  "initial diagnostic failure is unknown and recoverable (Chinese=%s)",
  async (chinese) => {
    mock.status = undefined;
    mock.statusError = new Error("private transport detail");
    render(content(chinese));
    const messages = (chinese ? zh : en).programEmail;
    expect(screen.getByRole("alert").textContent).toBe(messages.statusFailed);
    expect(screen.queryByText(messages.checking)).toBeNull();
    expect(screen.queryByText("private transport detail")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: messages.refreshStatus }),
    );
    expect(mock.refetch).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", {
          name: messages.refreshStatus,
        }).disabled,
      ).toBe(false),
    );
    expect(screen.getByRole("alert").textContent).toBe(messages.statusFailed);
  },
);

it("keeps cached results and unrelated drafts visible during failure, then recovers without a write", async () => {
  const view = render(content());
  fireEvent.change(screen.getByLabelText("Other program draft"), {
    target: { value: "Keep edited draft" },
  });
  mock.statusError = new Error("network unavailable");
  view.rerender(content());
  expect(screen.getByRole("alert").textContent).toBe(
    en.programEmail.statusStale,
  );
  expect(screen.getAllByText(en.programEmail.transport.READY)).toHaveLength(2);
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.refreshStatus }),
  );
  await act(async () => {
    await Promise.resolve();
  });
  mock.statusError = null;
  view.rerender(content());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(
    "Keep edited draft",
  );
  expect(mock.mutate).not.toHaveBeenCalled();
  expect(mock.binding).not.toHaveBeenCalled();
});

it("admits one refresh before React disables its button", async () => {
  let resolve!: (value: object) => void;
  let pendingRead!: Promise<object>;
  mock.refetch.mockImplementation(() => {
    pendingRead = new Promise((done) => {
      resolve = done;
    });
    return pendingRead;
  });
  render(content());
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: en.programEmail.refreshStatus,
  });
  act(() => {
    // Both native clicks arrive before React commits the disabled button.
    button.click();
    expect(button.disabled).toBe(false);
    button.click();
  });
  expect(mock.refetch).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
  await act(async () => {
    resolve({ isSuccess: true, data: mock.status });
    await pendingRead;
  });
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(mock.refetch).toHaveBeenCalledTimes(2);
  expect(button.disabled).toBe(true);
  await act(async () => {
    resolve({ isSuccess: true, data: mock.status });
    await pendingRead;
  });
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe(en.programEmail.refreshStatus);
});

it("removes resend after a Coordinator permission refresh while retaining proposals and diagnostics", async () => {
  mock.status!.failed = 1;
  const view = render(content());
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.programEmail.resendStuck,
    }).disabled,
  ).toBe(false);
  mock.settings!.canApply = false;
  view.rerender(content());
  expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  expect(
    screen.getByText(en.programEmail.failed.replace("{count}", "1")),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.programEmail.resendStuck }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.refreshStatus }),
  );
  expect(mock.refetch).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.programEmail.refreshStatus,
      }).disabled,
    ).toBe(false),
  );
  expect(mock.mutate).not.toHaveBeenCalled();
  expect(mock.binding).not.toHaveBeenCalled();
  expect(mock.resend).not.toHaveBeenCalled();
});

it("does not mount diagnostics before an authorized settings result and recovers settings errors", () => {
  mock.settings = undefined;
  mock.settingsError = new Error("FORBIDDEN");
  render(content());
  expect(mock.query).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain(
    en.programEmail.settingsFailed,
  );
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.retrySettings }),
  );
  expect(mock.settingsRefetch).toHaveBeenCalledOnce();
});

it("preserves toggle payloads and freezes cached controls after a failed settings read", () => {
  const view = render(content());
  fireEvent.click(
    screen.getByRole("checkbox", { name: en.programEmail.enable }),
  );
  expect(mock.mutate).toHaveBeenCalledWith({
    enabled: true,
    expectedEnabled: false,
  });
  fireEvent.click(
    screen.getByRole("checkbox", { name: en.programEmail.bindingEnable }),
  );
  expect(mock.binding).toHaveBeenCalledWith({
    enabled: false,
    expectedEnabled: true,
  });
  mock.settingsError = new Error("stale settings");
  view.rerender(content());
  for (const control of screen.getAllByRole<HTMLInputElement>("checkbox"))
    expect(control.disabled).toBe(true);
  expect(
    within(screen.getByRole("alert")).getByRole("button", {
      name: en.programEmail.retrySettings,
    }),
  ).toBeTruthy();
});

it.each([false, true])(
  "queues an explicit Admin/Head batch and reports queued, not delivered (Chinese=%s)",
  async (chinese) => {
    mock.status!.failed = 4;
    mock.resend.mockResolvedValue({ queued: 4 });
    render(content(chinese));
    const messages = (chinese ? zh : en).programEmail;
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Preserve this draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: messages.resendStuck }));
    await waitFor(() =>
      expect(
        screen.getByText(messages.resendQueued.replace("{count}", "4")),
      ).toBeTruthy(),
    );
    expect(mock.resend).toHaveBeenCalledExactlyOnceWith();
    expect(mock.refetch).toHaveBeenCalledOnce();
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(
      "Preserve this draft",
    );
    expect(mock.mutate).not.toHaveBeenCalled();
    expect(mock.binding).not.toHaveBeenCalled();
  },
);

it("holds admission through the write and status synchronization", async () => {
  mock.status!.failed = 2;
  let finishWrite!: (value: { queued: number }) => void;
  let finishRead!: (value: object) => void;
  mock.resend.mockReturnValue(
    new Promise((resolve) => {
      finishWrite = resolve;
    }),
  );
  mock.refetch.mockReturnValue(
    new Promise((resolve) => {
      finishRead = resolve;
    }),
  );
  render(content());
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: en.programEmail.resendStuck,
  });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(mock.resend).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
  await act(async () => {
    finishWrite({ queued: 2 });
  });
  expect(button.disabled).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.programEmail.refreshStatus,
    }).disabled,
  ).toBe(true);
  await act(async () => {
    finishRead({ isSuccess: true, data: mock.status });
  });
  expect(button.disabled).toBe(false);
  expect(mock.resend).toHaveBeenCalledOnce();
});

it.each(["result", "throw"])(
  "keeps accepted batch locked after %s read failure; recovery never replays it",
  async (failure) => {
    mock.status!.failed = 1;
    if (failure === "throw")
      mock.refetch.mockRejectedValueOnce(new Error("network failed"));
    else
      mock.refetch.mockResolvedValueOnce({
        isSuccess: false,
        data: mock.status,
        error: new Error("network failed"),
      });
    render(content());
    fireEvent.click(
      screen.getByRole("button", { name: en.programEmail.resendStuck }),
    );
    await waitFor(() =>
      expect(
        screen.getByText(en.programEmail.resendRefreshFailed),
      ).toBeTruthy(),
    );
    expect(
      screen.getByText(en.programEmail.resendQueued.replace("{count}", "1")),
    ).toBeTruthy();
    expect(screen.queryByText(en.programEmail.resendFailed)).toBeNull();
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.programEmail.resendStuck,
      }).disabled,
    ).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: en.programEmail.resendStuck }),
    );
    expect(mock.resend).toHaveBeenCalledOnce();
    fireEvent.click(
      screen.getByRole("button", { name: en.programEmail.refreshStatus }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText(en.programEmail.resendRefreshFailed),
      ).toBeNull(),
    );
    expect(mock.resend).toHaveBeenCalledOnce();
    expect(mock.refetch).toHaveBeenCalledTimes(2);
    // Another batch is deliberate and possible only after the successful read.
    fireEvent.click(
      screen.getByRole("button", { name: en.programEmail.resendStuck }),
    );
    await waitFor(() => expect(mock.resend).toHaveBeenCalledTimes(2));
  },
);

it("reports zero eligible emails without claiming a send", async () => {
  mock.status!.retrying = 2;
  mock.resend.mockResolvedValue({ queued: 0 });
  render(content());
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.resendStuck }),
  );
  await waitFor(() =>
    expect(screen.getByText(en.programEmail.resendNone)).toBeTruthy(),
  );
  expect(mock.refetch).toHaveBeenCalledOnce();
});

it("allows retry after a rejected write without treating it as accepted", async () => {
  mock.status!.failed = 1;
  mock.resend.mockRejectedValueOnce(new Error("internal database detail"));
  render(content());
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.resendStuck }),
  );
  await waitFor(() =>
    expect(screen.getByText(en.programEmail.resendFailed)).toBeTruthy(),
  );
  expect(mock.refetch).not.toHaveBeenCalled();
  expect(screen.queryByText("internal database detail")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.resendStuck }),
  );
  await waitFor(() =>
    expect(
      screen.getByText(en.programEmail.resendQueued.replace("{count}", "1")),
    ).toBeTruthy(),
  );
  expect(mock.resend).toHaveBeenCalledTimes(2);
});

it("hides resend for read-only staff and disables it without trustworthy queue/settings data", () => {
  mock.settings!.canEdit = false;
  mock.settings!.canApply = false;
  const view = render(content());
  expect(
    screen.queryByRole("button", { name: en.programEmail.resendStuck }),
  ).toBeNull();
  mock.settings!.canEdit = true;
  mock.settings!.canApply = true;
  view.rerender(content());
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.programEmail.resendStuck,
    }).disabled,
  ).toBe(true);
  mock.status!.failed = 1;
  mock.settingsError = new Error("settings read failed");
  view.rerender(content());
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.programEmail.resendStuck,
    }).disabled,
  ).toBe(true);
  mock.settingsError = null;
  mock.statusError = new Error("status read failed");
  view.rerender(content());
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.resendStuck }),
  );
  expect(mock.resend).not.toHaveBeenCalled();
});

it.each([
  { chinese: false, enabled: true },
  { chinese: false, enabled: false },
  { chinese: true, enabled: true },
  { chinese: true, enabled: false },
])(
  "keeps the secondary-email binding badge on one line alongside wrapping text (Chinese=$chinese, enabled=$enabled, #842)",
  ({ chinese, enabled }) => {
    mock.settings!.secondaryEmailBindingEnabled = enabled;
    render(content(chinese));
    const copy = chinese ? zh.programEmail : en.programEmail;
    const heading = screen.getByRole("heading", { name: copy.bindingTitle });
    const textCol = heading.parentElement!;
    expect(textCol.className).toContain("min-w-0");
    expect(textCol.className).toContain("flex-1");
    const headerRow = textCol.parentElement!;
    const badge = within(headerRow).getByText(enabled ? copy.on : copy.off);
    expect(badge.className).toContain("shrink-0");
    expect(badge.className).toContain("whitespace-nowrap");
    expect(badge.className).toContain(enabled ? "badge-green" : "badge-slate");
  },
);

it("replaces the active Communication overview preview with the individual school report disclosure", () => {
  render(content());
  expect(screen.getByText(en.schoolHours.emailPreview)).toBeTruthy();
  expect(screen.queryByText(en.monthlyHours.emailPreviewsTitle)).toBeNull();
  expect(mock.mutate).not.toHaveBeenCalled();
  expect(mock.binding).not.toHaveBeenCalled();
});

it.each([false, true])(
  "lets Admin/Head inspect uncertain outcomes and acknowledge them without replaying SMTP (Chinese=%s)",
  async (chinese) => {
    mock.status!.uncertain = 2;
    render(content(chinese));
    const copy = (chinese ? zh : en).programEmail;
    // Lazy: list query stays unmounted until Admin/Head opens the review dialog.
    expect(mock.uncertainQuery).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: copy.reviewUncertain }));
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByRole("heading", { name: copy.uncertainReviewTitle }),
    ).toBeTruthy();
    expect(
      within(dialog).getByText(
        copy.uncertainReviewRecipient.replace("{recipient}", "alice@example.test"),
      ),
    ).toBeTruthy();
    expect(
      within(dialog).getByText(
        copy.uncertainReviewRecipient.replace("{recipient}", "bob@example.test"),
      ),
    ).toBeTruthy();

    // Mark a single row reviewed while another remains: keeps dialog open.
    mock.ackUncertain.mockResolvedValueOnce({ reviewed: 1 });
    mock.uncertainRefetch.mockResolvedValueOnce({
      isSuccess: true,
      data: { total: 1, items: [mock.uncertainList!.items[1]!] },
    });
    const rowButtons = within(dialog).getAllByRole("button", {
      name: copy.markReviewed,
    });
    fireEvent.click(rowButtons[0]!);
    await waitFor(() =>
      expect(mock.ackUncertain).toHaveBeenCalledExactlyOnceWith({
        ids: ["delivery-1"],
      }),
    );
    expect(mock.refetch).toHaveBeenCalledOnce();
    expect(mock.uncertainRefetch).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(
      screen.getByText(copy.uncertainReviewedCount.replace("{count}", "1")),
    ).toBeTruthy();

    // Mark all shown reviewed: closes dialog automatically when total drops to 0.
    mock.ackUncertain.mockResolvedValueOnce({ reviewed: 2 });
    mock.uncertainRefetch.mockResolvedValueOnce({
      isSuccess: true,
      data: { total: 0, items: [] },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: copy.markAllReviewed }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mock.ackUncertain).toHaveBeenLastCalledWith({
      ids: ["delivery-1", "delivery-2"],
    });
    expect(mock.resend).not.toHaveBeenCalled();
  },
);

it("hides uncertain-outcome review from Coordinators and conceals an open dialog on role downgrade", () => {
  mock.status!.uncertain = 2;
  const view = render(content(false));
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.reviewUncertain }),
  );
  expect(screen.getByRole("dialog")).toBeTruthy();

  mock.settings!.canApply = false;
  view.rerender(content(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.queryByRole("button", { name: en.programEmail.reviewUncertain }),
  ).toBeNull();
  expect(
    screen.getByText(en.programEmail.uncertain.replace("{count}", "2")),
  ).toBeTruthy();
});

it("keeps accepted review acknowledgement locked on refresh failure and recovers via read-only refresh", async () => {
  mock.status!.uncertain = 2;
  mock.ackUncertain.mockResolvedValueOnce({ reviewed: 2 });
  mock.uncertainRefetch.mockResolvedValueOnce({
    isSuccess: false,
    data: undefined,
    error: new Error("refresh failed"),
  });
  render(content(false));
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.reviewUncertain }),
  );
  const dialog = screen.getByRole("dialog");
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.programEmail.markAllReviewed,
    }),
  );
  await waitFor(() =>
    expect(
      within(dialog).getByText(en.programEmail.uncertainReviewRefreshFailed),
    ).toBeTruthy(),
  );
  expect(
    within(dialog).getByRole<HTMLButtonElement>("button", {
      name: en.programEmail.markAllReviewed,
    }).disabled,
  ).toBe(true);
  expect(mock.ackUncertain).toHaveBeenCalledOnce();

  // Recovery runs read-only refresh without replaying the mutation.
  mock.uncertainRefetch.mockResolvedValueOnce({
    isSuccess: true,
    data: { total: 0, items: [] },
  });
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.programEmail.uncertainReviewRefresh,
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mock.ackUncertain).toHaveBeenCalledOnce();
});

it("allows retry after a failed review acknowledgement without firing a refresh", async () => {
  mock.status!.uncertain = 2;
  mock.ackUncertain.mockRejectedValueOnce(new Error("transient failure"));
  render(content(false));
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.reviewUncertain }),
  );
  const dialog = screen.getByRole("dialog");
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.programEmail.markAllReviewed,
    }),
  );
  await waitFor(() =>
    expect(
      screen.getByText(en.programEmail.uncertainReviewAckFailed),
    ).toBeTruthy(),
  );
  expect(mock.uncertainRefetch).not.toHaveBeenCalled();
  expect(mock.refetch).not.toHaveBeenCalled();

  mock.ackUncertain.mockResolvedValueOnce({ reviewed: 2 });
  mock.uncertainRefetch.mockResolvedValueOnce({
    isSuccess: true,
    data: { total: 0, items: [] },
  });
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.programEmail.markAllReviewed,
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mock.ackUncertain).toHaveBeenCalledTimes(2);
});

it("admits only one acknowledgement per same-tick double click, handles reviewed=0, and shows bounded-list notice", async () => {
  mock.status!.uncertain = 120;
  mock.uncertainList = {
    total: 120,
    items: mock.uncertainList!.items,
  };
  let finishAck!: (value: { reviewed: number }) => void;
  mock.ackUncertain.mockImplementationOnce(
    () =>
      new Promise<{ reviewed: number }>((resolve) => {
        finishAck = resolve;
      }),
  );
  render(content(false));
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.reviewUncertain }),
  );
  const dialog = screen.getByRole("dialog");
  expect(
    within(dialog).getByText(
      en.programEmail.uncertainReviewShowingLatest
        .replace("{shown}", "2")
        .replace("{total}", "120"),
    ),
  ).toBeTruthy();

  const rowButton = within(dialog).getAllByRole<HTMLButtonElement>("button", {
    name: en.programEmail.markReviewed,
  })[0]!;
  // Row button is linked to its row metadata via aria-describedby.
  expect(rowButton.getAttribute("aria-describedby")).toBeTruthy();

  act(() => {
    rowButton.click();
    rowButton.click();
  });
  expect(mock.ackUncertain).toHaveBeenCalledOnce();
  expect(rowButton.disabled).toBe(true);

  mock.uncertainRefetch.mockResolvedValueOnce({
    isSuccess: true,
    data: { total: 118, items: [mock.uncertainList.items[1]!] },
  });
  await act(async () => {
    finishAck({ reviewed: 0 });
  });
  await waitFor(() =>
    expect(screen.getByText(en.programEmail.uncertainReviewedNone)).toBeTruthy(),
  );
});

it("conceals cached recipients immediately when review acknowledgement or read returns FORBIDDEN", async () => {
  mock.status!.uncertain = 2;
  mock.ackUncertain.mockRejectedValueOnce(
    Object.assign(new Error("Forbidden"), { data: { code: "FORBIDDEN" } }),
  );
  render(content(false));
  fireEvent.click(
    screen.getByRole("button", { name: en.programEmail.reviewUncertain }),
  );
  const dialog = screen.getByRole("dialog");
  expect(
    within(dialog).getByText(
      en.programEmail.uncertainReviewRecipient.replace(
        "{recipient}",
        "alice@example.test",
      ),
    ),
  ).toBeTruthy();

  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.programEmail.markAllReviewed,
    }),
  );
  await waitFor(() =>
    expect(
      within(dialog).getByText(
        en.managementRecovery.denied.replace(
          "{section}",
          en.programEmail.uncertainReviewTitle,
        ),
      ),
    ).toBeTruthy(),
  );
  expect(within(dialog).queryByText(/alice@example\.test/)).toBeNull();
  expect(within(dialog).queryByText(/bob@example\.test/)).toBeNull();
  expect(
    within(dialog).queryByRole("button", {
      name: en.programEmail.markAllReviewed,
    }),
  ).toBeNull();
  expect(mock.settingsRefetch).toHaveBeenCalledOnce();
});

it("returns focus to Refresh status when clearing the last uncertain item removes the Review outcomes opener", async () => {
  mock.status!.uncertain = 2;
  const view = render(content(false));
  const opener = screen.getByRole("button", {
    name: en.programEmail.reviewUncertain,
  });
  opener.focus();
  fireEvent.click(opener);
  const dialog = screen.getByRole("dialog");

  mock.ackUncertain.mockResolvedValueOnce({ reviewed: 2 });
  mock.refetch.mockImplementationOnce(async () => {
    mock.status = { ...mock.status!, uncertain: 0 };
    view.rerender(content(false));
    return { isSuccess: true, data: mock.status };
  });
  mock.uncertainRefetch.mockResolvedValueOnce({
    isSuccess: true,
    data: { total: 0, items: [] },
  });

  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.programEmail.markAllReviewed,
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(
    screen.queryByRole("button", { name: en.programEmail.reviewUncertain }),
  ).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: en.programEmail.refreshStatus }),
  );
});

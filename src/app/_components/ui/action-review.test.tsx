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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";
import { useActionReview, type ReviewedAction } from "./action-review";
import { queuedApprovalId } from "~/lib/approval-outcome";

const commit = vi.fn<(reason?: string) => Promise<unknown>>();
const refresh = vi.fn<() => Promise<unknown>>();
let revokeCurrent: () => void;
function Example({
  repeat = false,
  primary = false,
  successMessage,
  delayMs,
  reason,
}: {
  repeat?: boolean;
  primary?: boolean;
  successMessage?: string;
  delayMs?: number;
  reason?: ReviewedAction["reason"];
}) {
  const review = useActionReview();
  useEffect(() => {
    revokeCurrent = review.revoke;
  }, [review.revoke]);
  return (
    <>
      <button
        disabled={review.blocked("record-1")}
        onClick={() =>
          review.open({
            key: "record-1",
            title: "Delete record?",
            description: "The record will be permanently removed.",
            confirmLabel: "Delete record",
            confirmVariant: primary ? "primary" : undefined,
            confirmDelayMs: delayMs,
            successMessage,
            reason,
            renderResult: primary
              ? (result) =>
                  typeof result === "string" ? <p>{result}</p> : null
              : undefined,
            details: <p>Exact record name</p>,
            commit,
            refresh,
            approvalId: queuedApprovalId,
            repeatAfterRefresh: repeat,
          })
        }
      >
        Review record
      </button>
      <button
        disabled={review.blocked("record-2")}
        onClick={() =>
          review.open({
            key: "record-2",
            title: "Second review",
            description: "Another authorized record",
            confirmLabel: "Apply second",
            details: <p>Second record evidence</p>,
            commit,
            refresh,
          })
        }
      >
        Review second record
      </button>
      {review.dialog}
    </>
  );
}
const show = (locale = "en", repeat = false) =>
  render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="UTC"
      messages={locale === "zh" ? zh : en}
    >
      <Example repeat={repeat} />
    </NextIntlClientProvider>,
  );
const open = () => {
  const button = screen.getByRole("button", { name: "Review record" });
  button.focus();
  fireEvent.click(button);
  return button;
};
beforeEach(() => {
  vi.resetAllMocks();
  commit.mockResolvedValue(undefined);
  refresh.mockResolvedValue(undefined);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("makes an opted-in review deliberate, keeps Cancel immediate, and resets each opening", async () => {
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <Example delayMs={3_000} />
    </NextIntlClientProvider>,
  );
  open();
  let confirm = screen.getByRole<HTMLButtonElement>("button", {
    name: "Confirm in 3s",
  });
  expect(confirm.disabled).toBe(true);
  expect(confirm.className).toContain("btn-danger");
  expect(
    document.getElementById(confirm.getAttribute("aria-describedby")!)
      ?.textContent,
  ).toBe("Confirm in 3s");
  // Disabled presentation is not the admission boundary.
  confirm.disabled = false;
  fireEvent.click(confirm);
  expect(commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: en.actionReview.cancel }));
  now = 3_100;
  open();
  confirm = screen.getByRole<HTMLButtonElement>("button", {
    name: "Confirm in 3s",
  });
  expect(confirm.disabled).toBe(true);
  now = 6_099;
  fireEvent.focus(window);
  expect(screen.getByRole("timer").textContent).toBe("Confirm in 1s");
  expect(screen.getByRole("timer").getAttribute("aria-live")).toBe("off");
  expect(screen.getByRole("status").textContent).toBe("Confirm in 3s");
  expect(confirm.disabled).toBe(true);
  // Resume sampling elapsed monotonic time after a throttled background callback.
  now = 6_100;
  fireEvent(document, new Event("visibilitychange"));
  expect(confirm.disabled).toBe(false);
  expect(confirm.textContent).toBe("Delete record");
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe(en.workflow.confirm);
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await screen.findByText(en.actionReview.applied);
  expect(commit).toHaveBeenCalledOnce();
});

it("describes a submitted request separately from its eventual effect and preserves read recovery", async () => {
  refresh.mockRejectedValueOnce(new Error("Read failed"));
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <Example successMessage="Request submitted; membership remains active." />
    </NextIntlClientProvider>,
  );
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await screen.findByText(en.actionReview.refreshFailed);
  expect(
    screen.queryByText("Request submitted; membership remains active."),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: en.actionReview.retry }));
  await screen.findByText("Request submitted; membership remains active.");
  expect(screen.queryByText(en.actionReview.applied)).toBeNull();
  expect(commit).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("revokes unsubmitted evidence and allows a fresh authorized review without a write", () => {
  show();
  open();
  act(() => revokeCurrent());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("Exact record name")).toBeNull();
  expect(commit).not.toHaveBeenCalled();
  open();
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(commit).not.toHaveBeenCalled();
});

it("conceals an admitted write but keeps every new review blocked until it settles", async () => {
  let settle!: () => void;
  commit.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
  );
  show("en", true);
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  act(() => revokeCurrent());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Review second record",
    }).disabled,
  ).toBe(true);
  await act(async () => {
    settle();
  });
  expect(commit).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  // The revoked generation's successful refresh must not release a reversible key.
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Review record" })
      .disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Review second record",
    }).disabled,
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Review second record" }));
  expect(screen.getByRole("dialog").textContent).toContain(
    "Second record evidence",
  );
});

it("keeps an accepted key blocked when authority is revoked after failed refresh", async () => {
  refresh.mockRejectedValueOnce(new Error("Read failed"));
  show("en", true);
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await screen.findByText(en.actionReview.refreshFailed);
  act(() => revokeCurrent());
  expect(screen.queryByText("Exact record name")).toBeNull();
  expect(screen.queryByText(en.actionReview.refreshFailed)).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Review record" })
      .disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Review second record" }));
  expect(screen.getByRole("dialog").textContent).toContain(
    "Second record evidence",
  );
  expect(commit).toHaveBeenCalledOnce();
});

it("does not let a revoked pending refresh release its accepted key or restore old evidence", async () => {
  let settle!: () => void;
  refresh.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
  );
  show("en", true);
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  act(() => revokeCurrent());
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Review second record",
    }).disabled,
  ).toBe(true);
  await act(async () => {
    settle();
  });
  expect(screen.queryByText("Exact record name")).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Review record" })
      .disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Review second record" }));
  expect(screen.getByRole("dialog").textContent).toContain(
    "Second record evidence",
  );
});

it.each(["en", "zh"])(
  "reviews exact consequences and cancels without writes in %s",
  (locale) => {
    show(locale);
    const opener = open();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Exact record name")).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: locale === "zh" ? "取消" : "Cancel",
      }),
    );
    expect(commit).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
  },
);

it("Escape cancels without writes and Tab stays in the review", () => {
  show();
  const opener = open();
  const dialog = screen.getByRole("dialog");
  const confirm = screen.getByRole("button", { name: "Delete record" });
  confirm.focus();
  fireEvent.keyDown(confirm, { key: "Tab" });
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Cancel" }),
  );
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(commit).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(opener);
});

it("admits one same-turn mutation and prevents repeated Escape until it settles", async () => {
  let settle!: () => void;
  commit.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
  );
  show();
  open();
  const confirm = screen.getByRole("button", { name: "Delete record" });
  const cancel = screen.getByRole("button", { name: "Cancel" });
  act(() => {
    confirm.click();
    cancel.click();
    confirm.click();
  });
  expect(commit).toHaveBeenCalledTimes(1);
  const dialog = screen.getByRole("dialog");
  for (let index = 0; index < 3; index++) {
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
  }
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(dialog.getAttribute("aria-busy")).toBe("true");
  await act(async () => {
    settle();
  });
  expect(screen.getByRole("status").textContent).toBe(en.actionReview.applied);
  expect(screen.queryByRole("button", { name: "Delete record" })).toBeNull();
});

it("keeps the exact failed review and permits retry after a rejected mutation", async () => {
  commit.mockRejectedValueOnce(new Error("Synthetic conflict"));
  show();
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toBe("Synthetic conflict");
  expect(refresh).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(commit).toHaveBeenCalledTimes(2);
});

it("reports approval as queued and never refreshes or replays it", async () => {
  commit.mockRejectedValue(
    Object.assign(new Error("Queued"), { data: { approvalId: "request-1" } }),
  );
  show();
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await screen.findByRole("status");
  expect(screen.getByRole("status").textContent).toContain(
    en.actionReview.queued,
  );
  expect(screen.getByRole("status").className).toContain("amber");
  expect(refresh).not.toHaveBeenCalled();
  expect(
    screen
      .getByRole("link", { name: en.approvals.viewRequest })
      .getAttribute("href"),
  ).toBe("/admin/approvals?request=request-1");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Review record" })
      .disabled,
  ).toBe(true);
});

it("keeps accepted writes locked through refresh and provides read-only recovery after Close", async () => {
  let fail!: (error: Error) => void;
  refresh.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
  );
  show();
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("true");
  await act(async () => {
    fail(new Error("Offline"));
  });
  expect(screen.getByRole("alert").textContent).toContain(
    en.actionReview.refreshFailed,
  );
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      en.actionReview.applied,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: en.actionReview.close }));
  expect(screen.queryByRole("status")).toBeNull();
  expect(commit).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("opens a fresh reversible review after closing and recovering an accepted write", async () => {
  refresh.mockRejectedValueOnce(new Error("Read failed"));
  show("en", true);
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await screen.findByText(en.actionReview.refreshFailed);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Review record" })
        .disabled,
    ).toBe(false),
  );
  open();
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await waitFor(() => expect(commit).toHaveBeenCalledTimes(2));
  await screen.findByText(en.actionReview.applied);
});

it("preserves a queued approval key when access is revoked and later restored", async () => {
  commit.mockRejectedValue(
    Object.assign(new Error("Queued"), { data: { approvalId: "request-1" } }),
  );
  show();
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await screen.findByRole("status");
  act(() => revokeCurrent());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Review record" })
      .disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Review second record" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(commit).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
});

it("keeps a feature result through failed read recovery with a primary confirmation", async () => {
  commit.mockResolvedValue("2 rooms assigned; 1 still needs attention");
  refresh.mockRejectedValueOnce(new Error("Offline"));
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <Example primary />
    </NextIntlClientProvider>,
  );
  open();
  const confirm = screen.getByRole("button", { name: "Delete record" });
  expect(confirm.className).toContain("btn-primary");
  fireEvent.click(confirm);
  await screen.findByText(en.actionReview.refreshFailed);
  expect(
    screen.getByText("2 rooms assigned; 1 still needs attention"),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: en.actionReview.retry }));
  await screen.findByText(en.actionReview.applied);
  expect(
    screen.getByText("2 rooms assigned; 1 still needs attention"),
  ).toBeTruthy();
  expect(commit).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("wraps destructive reviews in the amber warning surface while keeping primary reviews neutral", () => {
  const view = show();
  open();
  const destructive = screen.getByRole("dialog");
  expect(destructive.getAttribute("data-tone")).toBe("warning");
  expect(destructive.className).toContain("warning-surface");
  view.unmount();

  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <Example primary />
    </NextIntlClientProvider>,
  );
  open();
  const primaryDialog = screen.getByRole("dialog");
  expect(primaryDialog.getAttribute("data-tone")).toBeNull();
  expect(primaryDialog.className).not.toContain("warning-surface");
});

it("localizes known server errors in the default fallback alert for non-English locales", async () => {
  commit.mockRejectedValueOnce(
    new Error(
      "This interview has already been decided. Reload its current outcome.",
    ),
  );
  show("zh");
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("此面试已作出决定。请重新加载查看当前结果。");
});

it("falls back to localized actionReview.failed for unmapped Offline errors in zh", async () => {
  commit.mockRejectedValueOnce(new Error("Offline"));
  show("zh");
  open();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(zh.actionReview.failed);
  expect(screen.queryByText("Offline")).toBeNull();
});

it("downgrades closed-modal refreshFailed notice and updates alertActive when suppressErrorAlert is true", async () => {
  refresh.mockRejectedValueOnce(new Error("Offline"));
  const alertStates: boolean[] = [];
  function SuppressedExample({
    suppressErrorAlert,
  }: {
    suppressErrorAlert: boolean;
  }) {
    const review = useActionReview({ suppressErrorAlert });
    useEffect(() => {
      alertStates.push(review.alertActive);
    }, [review.alertActive]);
    return (
      <>
        <button
          onClick={() =>
            review.open({
              key: "record-1",
              title: "Delete record?",
              description: "The record will be permanently removed.",
              confirmLabel: "Delete record",
              commit,
              refresh,
            })
          }
        >
          Review record
        </button>
        {review.dialog}
      </>
    );
  }

  const renderView = (suppressErrorAlert: boolean) => (
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <SuppressedExample suppressErrorAlert={suppressErrorAlert} />
    </NextIntlClientProvider>
  );

  const view = render(renderView(true));
  expect(alertStates.at(-1)).toBe(false);

  // While open, modal still owns alertActive and emits role="alert" on refreshFailed even if suppressErrorAlert is true.
  open();
  expect(alertStates.at(-1)).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  await screen.findByText(en.actionReview.refreshFailed);
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(alertStates.at(-1)).toBe(true);

  // Closing the modal while suppressErrorAlert=true downgrades to passive warning (no role="alert") and alertActive=false.
  fireEvent.click(screen.getByRole("button", { name: en.actionReview.close }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
  const closedNotice = screen.getByText(en.actionReview.refreshFailed);
  expect(closedNotice.closest('[role="alert"]')).toBeNull();
  expect(closedNotice.closest(".bg-amber-50")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: en.actionReview.retry }),
  ).toBeTruthy();
  expect(alertStates.at(-1)).toBe(false);

  // Clearing suppressErrorAlert promotes the closed-modal notice back to role="alert" and alertActive=true.
  view.rerender(renderView(false));
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toContain(
    en.actionReview.refreshFailed,
  );
  expect(alertStates.at(-1)).toBe(true);

  // Retrying succeeds -> passive success status and alertActive=false.
  fireEvent.click(screen.getByRole("button", { name: en.actionReview.retry }));
  await screen.findByText(en.actionReview.applied);
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
  expect(alertStates.at(-1)).toBe(false);
});

it("enforces required and minimum-length reason prompts, passes trimmed reason to commit, and hides after acceptance", async () => {
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <Example
        reason={{
          label: en.actionReview.reasonLabel,
          placeholder: en.actionReview.reasonPlaceholder,
          required: true,
          minLength: 5,
        }}
      />
    </NextIntlClientProvider>,
  );
  open();
  const dialog = screen.getByRole("dialog");
  const textarea = within(dialog).getByRole<HTMLTextAreaElement>("textbox");
  const confirm = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: "Delete record",
  });
  expect(confirm.disabled).toBe(true);
  // Bypassing DOM disabled state must not bypass the admission guard.
  confirm.disabled = false;
  fireEvent.click(confirm);
  expect(commit).not.toHaveBeenCalled();
  // Restore DOM disabled state since React skips re-setting unchanged true -> true.
  confirm.disabled = true;

  // Whitespace-only and too-short reasons remain blocked.
  fireEvent.change(textarea, { target: { value: "   " } });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(textarea, { target: { value: "  hey " } });
  expect(confirm.disabled).toBe(true);
  confirm.disabled = false;
  fireEvent.click(confirm);
  expect(commit).not.toHaveBeenCalled();
  confirm.disabled = true;

  // Valid reason enables confirmation and passes the trimmed value.
  fireEvent.change(textarea, { target: { value: "  Verified override reason  " } });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await screen.findByText(en.actionReview.applied);
  expect(commit).toHaveBeenCalledExactlyOnceWith("Verified override reason");
  expect(within(dialog).queryByRole("textbox")).toBeNull();
});

it("allows submitting an empty optional reason as undefined", async () => {
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <Example
        reason={{
          label: en.actionReview.reasonLabel,
          required: false,
          minLength: 4,
        }}
      />
    </NextIntlClientProvider>,
  );
  open();
  const dialog = screen.getByRole("dialog");
  const textarea = within(dialog).getByRole<HTMLTextAreaElement>("textbox");
  const confirm = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: "Delete record",
  });
  expect(confirm.disabled).toBe(false);
  // Non-empty text below minLength still blocks submission.
  fireEvent.change(textarea, { target: { value: "ab" } });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(textarea, { target: { value: "   " } });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await screen.findByText(en.actionReview.applied);
  expect(commit).toHaveBeenCalledExactlyOnceWith(undefined);
});

it("displays minLength hint and inline FieldError instead of silently disabling confirm, and fires onCancel on dismiss (#1220)", () => {
  const onCancel = vi.fn();
  function CancelExample() {
    const review = useActionReview();
    return (
      <>
        <button
          onClick={() =>
            review.open({
              key: "cancel-hint-test",
              title: "Confirm action",
              description: "Test description",
              confirmLabel: "Apply",
              reason: {
                label: en.actionReview.reasonLabel,
                required: true,
                minLength: 5,
              },
              commit,
              refresh,
              onCancel,
            })
          }
        >
          Open
        </button>
        {review.dialog}
      </>
    );
  }
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <CancelExample />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  const dialog = screen.getByRole("dialog");
  // Min-length hint is visible before the user types.
  expect(
    within(dialog).getByText(
      en.formValidation.minCharacters.replace("{min}", "5"),
    ),
  ).toBeTruthy();
  const textarea = within(dialog).getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(textarea, { target: { value: "abc" } });
  expect(textarea.getAttribute("aria-invalid")).toBe("true");
  expect(
    within(dialog).getByText(
      en.formValidation.minCharacters.replace("{min}", "5"),
    ),
  ).toBeTruthy();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.cancel }),
  );
  expect(onCancel).toHaveBeenCalledOnce();
});

it("supports per-error allowRetry predicates to keep transient errors retryable while blocking fatal failures", async () => {
  const onCancel = vi.fn();
  commit
    .mockRejectedValueOnce(new Error("Temporary network timeout"))
    .mockRejectedValueOnce(
      Object.assign(new Error("Stale version"), {
        data: { code: "CONFLICT" },
      }),
    )
    .mockResolvedValueOnce(undefined);
  function PredicateExample() {
    const review = useActionReview();
    return (
      <>
        <button
          disabled={review.blocked("predicate-retry")}
          onClick={() =>
            review.open({
              key: "predicate-retry",
              title: "Confirm action",
              description: "Test description",
              confirmLabel: "Apply",
              allowRetry: (error) =>
                (error as { data?: { code?: string } } | null)?.data?.code !==
                "CONFLICT",
              onCancel,
              commit,
              refresh,
            })
          }
        >
          Open
        </button>
        {review.dialog}
      </>
    );
  }
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <PredicateExample />
    </NextIntlClientProvider>,
  );
  const opener = screen.getByRole<HTMLButtonElement>("button", {
    name: "Open",
  });
  fireEvent.click(opener);
  const dialog = screen.getByRole("dialog");

  fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
  await within(dialog).findByRole("alert");
  expect(within(dialog).getByRole("alert").textContent).toBe(
    "Temporary network timeout",
  );
  // Transient failure remains retryable.
  const retryButton = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: "Apply",
  });
  expect(retryButton.disabled).toBe(false);

  fireEvent.click(retryButton);
  await waitFor(() =>
    expect(within(dialog).getByRole("alert").textContent).toBe("Stale version"),
  );
  // Authoritative CONFLICT removes retry while keeping Cancel available.
  expect(within(dialog).queryByRole("button", { name: "Apply" })).toBeNull();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.cancel }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onCancel).toHaveBeenCalledOnce();
  expect(opener.disabled).toBe(false);
  expect(commit).toHaveBeenCalledTimes(2);
  expect(refresh).not.toHaveBeenCalled();

  // Reopening the same review key resets retryBlocked and allows a fresh commit.
  fireEvent.click(opener);
  const reopened = screen.getByRole("dialog");
  fireEvent.click(within(reopened).getByRole("button", { name: "Apply" }));
  await within(reopened).findByText(en.actionReview.applied);
  expect(commit).toHaveBeenCalledTimes(3);
  expect(refresh).toHaveBeenCalledOnce();
});

it("keeps open and blocked referentially stable across unrelated parent renders while updating blocked on busy/blockedKeys transitions", async () => {
  const seenOpen: unknown[] = [];
  const seenBlocked: unknown[] = [];
  let finishCommit!: () => void;
  const commit = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishCommit = resolve;
      }),
  );
  const refresh = vi.fn(async () => undefined);

  function Probe({ draft }: { draft: string }) {
    const review = useActionReview();
    seenOpen.push(review.open);
    seenBlocked.push(review.blocked);
    return (
      <div>
        <span data-testid="draft">{draft}</span>
        <button
          type="button"
          disabled={review.blocked("row-1")}
          onClick={() =>
            review.open({
              key: "row-1",
              title: "Confirm action",
              description: "Proceed",
              confirmLabel: "Apply",
              commit,
              refresh,
            })
          }
        >
          Trigger
        </button>
        {review.dialog}
      </div>
    );
  }

  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <Probe draft="a" />
    </NextIntlClientProvider>,
  );
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <Probe draft="ab" />
    </NextIntlClientProvider>,
  );
  expect(seenOpen).toHaveLength(2);
  expect(seenOpen[1]).toBe(seenOpen[0]);
  expect(seenBlocked[1]).toBe(seenBlocked[0]);

  fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
  const beforeCommitBlocked = seenBlocked[seenBlocked.length - 1];
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Trigger" })
        .disabled,
    ).toBe(true),
  );
  expect(seenBlocked[seenBlocked.length - 1]).not.toBe(beforeCommitBlocked);
  expect(seenOpen[seenOpen.length - 1]).toBe(seenOpen[0]);

  await act(async () => {
    finishCommit();
  });
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
});

/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { TRPCClientError } from "@trpc/client";
import { NotificationViewport, SaveNotifications } from "./save-notifications";
import { ApprovalNotice } from "./approval-notice";
import { StatusToast } from "./ui/top-toast";
import {
  COMPONENT_OWNED_ERROR_META,
  createQueryClient,
  isAdminSaveMutation,
  NON_PREFIX_ADMIN_SAVE_OPERATIONS,
} from "~/trpc/query-client";
import { APPROVAL_OPERATIONS } from "~/lib/approval-policy";
import { TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE } from "~/lib/tutor-promotion";
import { TRANSLATION_PAGE_MISSING } from "~/lib/translation-review-errors";
import { PUBLISHED_SESSION_DECLINE_MESSAGE } from "~/lib/legacy-signup-decline-error";
import { PATROL_CHANGED_MESSAGE } from "~/lib/patrol-correction-error";
import { STALE_RECORD_MESSAGE } from "~/lib/stale-record-error";
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <NextIntlClientProvider locale="en" messages={messages}>
    {children}
  </NextIntlClientProvider>
);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "localizes deleted translation-page recovery in the %s global notice",
  (locale, catalog) => {
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    act(() => {
      window.dispatchEvent(
        new CustomEvent("admin-save-result", {
          detail: { kind: "error", message: TRANSLATION_PAGE_MISSING },
        }),
      );
    });
    expect(screen.getByRole("alert").textContent).toContain(
      catalog.translationEditor.pageTarget.missingRecovery,
    );
    expect(screen.getByRole("alert").textContent).not.toContain(
      TRANSLATION_PAGE_MISSING,
    );
  },
);

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "localizes known stale patrol correction refusals in the %s global notice",
  (locale, catalog) => {
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    act(() => {
      window.dispatchEvent(
        new CustomEvent("admin-save-result", {
          detail: { kind: "error", message: PATROL_CHANGED_MESSAGE },
        }),
      );
    });
    expect(screen.getByRole("alert").querySelector("p")?.textContent).toBe(
      catalog.corrections.patrolChanged,
    );
  },
);

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "uses generic %s stale-record guidance for another operation's global notice",
  async (locale, catalog) => {
    const previousHref = window.location.href;
    window.history.replaceState(null, "", "/admin/applications");
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    const client = createQueryClient();
    const save = vi.fn(() => Promise.reject(new Error(STALE_RECORD_MESSAGE)));
    try {
      const mutation = client.getMutationCache().build(client, {
        mutationKey: [["admin", "setApplicationStatus"]],
        mutationFn: save,
      });
      await act(async () => {
        await expect(mutation.execute(undefined)).rejects.toThrow(
          STALE_RECORD_MESSAGE,
        );
      });
      expect(screen.getByRole("alert").querySelector("p")?.textContent).toBe(
        catalog.saveErrors.staleRecord,
      );
      expect(save).toHaveBeenCalledOnce();
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      client.clear();
      window.history.replaceState(null, "", previousHref);
    }
  },
);

it.each([
  ["en", messages, "PROFILE_LATIN_NAME_REQUIRED", "latinRequired"],
  ["en", messages, "PROFILE_LATIN_LEGAL_NAME_REQUIRED", "latinLegalRequired"],
  ["zh", zh, "PROFILE_LATIN_LEGAL_NAME_REQUIRED", "latinLegalRequired"],
] as const)(
  "translates name-policy notification case %#",
  (locale, catalog, code, key) => {
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    act(() => {
      window.dispatchEvent(
        new CustomEvent("admin-save-result", {
          detail: { kind: "error", message: code },
        }),
      );
    });
    expect(screen.getByRole("alert").textContent).toContain(
      catalog.profilePolicy[key],
    );
    expect(screen.getByRole("alert").textContent).not.toContain(code);
  },
);

it("retains failed saves across later successes and deduplicates repeated errors", () => {
  vi.useFakeTimers();
  render(<SaveNotifications />, { wrapper });
  act(() => {
    for (let i = 0; i < 2; i++)
      window.dispatchEvent(
        new CustomEvent("admin-save-result", {
          detail: { kind: "error", message: "Name could not be saved" },
        }),
      );
    window.dispatchEvent(
      new CustomEvent("admin-save-result", { detail: { kind: "success" } }),
    );
  });
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("status").textContent).toContain("Changes saved");
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(
    "Name could not be saved",
  );
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "explains revoked tutor access in %s for direct application status failures",
  async (locale, catalog) => {
    window.history.replaceState(null, "", "/admin/applications");
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    const client = createQueryClient();
    const mutation = client.getMutationCache().build(client, {
      mutationKey: [["admin", "setApplicationStatus"]],
      mutationFn: () =>
        Promise.reject(new Error(TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE)),
    });
    await act(async () => {
      await expect(mutation.execute(undefined)).rejects.toThrow(
        TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE,
      );
    });
    expect(screen.getByRole("alert").textContent).toContain(
      catalog.interviewApproval.tutoringAccessRevoked,
    );
    expect(screen.queryByRole("status")).toBeNull();
    client.clear();
  },
);

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "translates historical correction failures in %s global notices",
  (locale, catalog) => {
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    const codes = [
      "HISTORICAL_STALE",
      "HISTORICAL_OWNERSHIP_CONFLICT",
      "HISTORICAL_PREVIEW_REQUIRED",
      "HISTORICAL_EDITOR_REQUIRED",
    ] as const;
    act(() => {
      for (const message of codes)
        window.dispatchEvent(
          new CustomEvent("admin-save-result", {
            detail: { kind: "error", message },
          }),
        );
    });
    const notices = screen
      .getAllByRole("alert")
      .map((item) => item.textContent)
      .join(" ");
    for (const code of codes) {
      expect(notices).toContain(catalog.historicalAcademics[code]);
      expect(notices).not.toContain(code);
    }
  },
);

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "explains a declined-signup publication refusal in %s through the mutation-cache notice",
  async (locale, catalog) => {
    const previousHref = window.location.href;
    window.history.replaceState(null, "", "/admin/requests");
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    const client = createQueryClient();
    try {
      const mutation = client.getMutationCache().build(client, {
        mutationKey: [["admin", "declineSignup"]],
        mutationFn: () =>
          Promise.reject(new Error(PUBLISHED_SESSION_DECLINE_MESSAGE)),
      });
      await act(async () => {
        await expect(mutation.execute(undefined)).rejects.toThrow(
          PUBLISHED_SESSION_DECLINE_MESSAGE,
        );
      });
      expect(screen.getByRole("alert").textContent).toContain(
        catalog.legacySignupDecline.publishedSessionRecords,
      );
      if (locale === "zh")
        expect(screen.getByRole("alert").textContent).not.toContain(
          PUBLISHED_SESSION_DECLINE_MESSAGE,
        );
      expect(screen.queryByRole("status")).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: catalog.saveNotifications.dismiss }),
      );
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      client.clear();
      window.history.replaceState(null, "", previousHref);
    }
  },
);

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "deduplicates the known %s refusal, pauses on hover, and auto-dismisses when done",
  (locale, catalog) => {
    vi.useFakeTimers();
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    act(() => {
      for (let attempt = 0; attempt < 2; attempt++)
        window.dispatchEvent(
          new CustomEvent("admin-save-result", {
            detail: {
              kind: "error",
              message: PUBLISHED_SESSION_DECLINE_MESSAGE,
            },
          }),
        );
    });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(
      catalog.legacySignupDecline.publishedSessionRecords,
    );
    // Hovering pauses auto-dismiss so users can finish reading.
    fireEvent.mouseEnter(alert);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByRole("alert")).toBe(alert);
    fireEvent.mouseLeave(alert);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

it("keeps unknown errors descriptive in en and falls back to localized generic recovery in zh", () => {
  const errors = [
    "Version conflict: source 42 changed",
    "Cannot delete a tutee with published dated-session records. Set them inactive and preserve the session history instead.",
  ];
  const enView = render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <SaveNotifications />
    </NextIntlClientProvider>,
  );
  act(() => {
    for (const message of errors)
      window.dispatchEvent(
        new CustomEvent("admin-save-result", {
          detail: { kind: "error", message },
        }),
      );
  });
  const enAlerts = screen.getAllByRole("alert");
  expect(enAlerts).toHaveLength(errors.length);
  errors.forEach((message, index) => {
    expect(enAlerts[index]?.querySelector("p")?.textContent).toBe(message);
  });
  enView.unmount();

  render(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <SaveNotifications />
    </NextIntlClientProvider>,
  );
  act(() => {
    for (const message of errors)
      window.dispatchEvent(
        new CustomEvent("admin-save-result", {
          detail: { kind: "error", message },
        }),
      );
  });
  const zhAlerts = screen.getAllByRole("alert");
  expect(zhAlerts).toHaveLength(errors.length);
  zhAlerts.forEach((alert, index) => {
    const body = alert.querySelector("p")?.textContent;
    expect(body).toBe(zh.errorRecovery.generic);
    expect(body).not.toContain(errors[index]!);
  });
});

it("keeps a queued approval and a later direct save in the same non-overlapping viewport", () => {
  render(
    <NotificationViewport>
      <ApprovalNotice canReadManagement />
      <SaveNotifications />
    </NotificationViewport>,
    { wrapper },
  );
  act(() => {
    window.dispatchEvent(
      new CustomEvent("approval-queued", { detail: "proposal-2" }),
    );
    window.dispatchEvent(
      new CustomEvent("admin-save-result", { detail: { kind: "success" } }),
    );
  });
  const notices = screen.getAllByRole("status");
  expect(notices).toHaveLength(2);
  expect(notices[0]?.parentElement).toBe(notices[1]?.parentElement);
  expect(
    screen.getByRole("link", { name: "View Request" }).getAttribute("href"),
  ).toContain("proposal-2");
});

it("gates ApprovalNotice /admin/approvals link conservatively when capability is unknown or false without suppressing approval-queued", () => {
  const unknownView = render(
    <NotificationViewport>
      <ApprovalNotice />
    </NotificationViewport>,
    { wrapper },
  );
  act(() => {
    window.dispatchEvent(
      new CustomEvent("approval-queued", { detail: "req/special id" }),
    );
  });
  expect(screen.getByRole("status").textContent).toContain(
    messages.approvals.queued,
  );
  expect(screen.queryByRole("link", { name: "View Request" })).toBeNull();
  unknownView.unmount();

  const readerView = render(
    <NotificationViewport>
      <ApprovalNotice canReadManagement />
    </NotificationViewport>,
    { wrapper },
  );
  act(() => {
    window.dispatchEvent(
      new CustomEvent("approval-queued", { detail: "req/special id" }),
    );
  });
  expect(
    screen.getByRole("link", { name: "View Request" }).getAttribute("href"),
  ).toBe("/admin/approvals?request=req%2Fspecial%20id");
  readerView.unmount();
});

it("suppresses global admin error toasts for non-save and component-owned mutations while still dispatching approval-queued globally", async () => {
  const previousHref = window.location.href;
  window.history.replaceState(null, "", "/admin/requests");
  const onQueued = vi.fn();
  window.addEventListener("approval-queued", onQueued);
  render(
    <NotificationViewport>
      <SaveNotifications />
    </NotificationViewport>,
    { wrapper },
  );
  const client = createQueryClient();
  try {
    // Non-save preparation / read-like mutations on /admin must NOT emit "Could not save changes".
    for (const key of [
      [["studentWorkflow", "prepareAction"]],
      [["assignment", "prepare"]],
      [["notification", "markRead"]],
      [["recordTransfer", "preview"]],
      [["historicalAcademics", "preview"]],
      [["account", "requestEmailChange"]],
    ]) {
      const m = client.getMutationCache().build(client, {
        mutationKey: key,
        mutationFn: () => Promise.reject(new Error("Transient check error")),
      });
      await act(async () => {
        await expect(m.execute(undefined)).rejects.toThrow("Transient check error");
      });
    }
    expect(screen.queryByRole("alert")).toBeNull();

    // Explicit component-owned error meta suppresses duplicate global error toast.
    const owned = client.getMutationCache().build(client, {
      mutationKey: [["admin", "updateRoom"]],
      meta: COMPONENT_OWNED_ERROR_META,
      mutationFn: () => Promise.reject(new Error("Component handles this")),
    });
    await act(async () => {
      await expect(owned.execute(undefined)).rejects.toThrow(
        "Component handles this",
      );
    });
    expect(screen.queryByRole("alert")).toBeNull();

    // approval-queued STILL fires globally even on component-owned / non-prefix mutations.
    const queuedError = TRPCClientError.from({
      error: {
        message: "Queued for approval",
        code: -32001,
        data: { code: "CONFLICT", approvalId: "approval-77" },
      },
    });
    const queuedMutation = client.getMutationCache().build(client, {
      mutationKey: [["studentWorkflow", "assign"]],
      meta: COMPONENT_OWNED_ERROR_META,
      mutationFn: () => Promise.reject(queuedError),
    });
    await act(async () => {
      await expect(queuedMutation.execute(undefined)).rejects.toThrow();
    });
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect((onQueued.mock.calls[0]![0] as CustomEvent<string>).detail).toBe(
      "approval-77",
    );
  } finally {
    window.removeEventListener("approval-queued", onQueued);
    client.clear();
    window.history.replaceState(null, "", previousHref);
  }
});

it("suppresses redundant generic SaveNotifications error only for matching failures in both arrival orders while preserving unrelated failures, timers, and focus", () => {
  vi.useFakeTimers();

  // Order 1: component error mounts first, then BOTH a duplicate global error and an unrelated global error arrive immediately.
  const firstOrder = render(
    <>
      <StatusToast tone="error">Specific save error.</StatusToast>
      <NotificationViewport>
        <SaveNotifications />
      </NotificationViewport>
    </>,
    { wrapper },
  );
  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: { kind: "error", message: "Specific save error." },
      }),
    );
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: { kind: "error", message: "Unrelated room save failed." },
      }),
    );
  });
  const firstOrderAlerts = screen.getAllByRole("alert");
  expect(firstOrderAlerts).toHaveLength(2);
  expect(firstOrderAlerts[0]?.textContent).toContain("Specific save error.");
  expect(firstOrderAlerts[1]?.textContent).toContain(
    "Unrelated room save failed.",
  );
  firstOrder.unmount();

  // Order 2: global error arrives first (with active focus and elapsed timer),
  // then an unrelated component error mounts -> global error, timer, and focus survive;
  // then a matching component error mounts -> only the matching global duplicate is cleared.
  const renderOrder2 = (opts: {
    showUnrelated?: boolean;
    showMatching?: boolean;
  }) => (
    <>
      {opts.showUnrelated && (
        <StatusToast tone="error">Different component error.</StatusToast>
      )}
      {opts.showMatching && (
        <StatusToast tone="error">
          You don&apos;t have permission to do this.
        </StatusToast>
      )}
      <NotificationViewport>
        <SaveNotifications />
      </NotificationViewport>
    </>
  );
  const secondOrder = render(renderOrder2({}), { wrapper });
  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: { kind: "error", message: "Unrelated global failure." },
      }),
    );
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: { kind: "error", message: "FORBIDDEN" },
      }),
    );
  });
  const initialAlerts = screen.getAllByRole("alert");
  expect(initialAlerts).toHaveLength(2);
  const unrelatedGlobalAlert = initialAlerts[0]!;
  const unrelatedDismiss = unrelatedGlobalAlert.querySelector<HTMLButtonElement>(
    "button",
  )!;
  // Let 3000ms elapse first (leaving ~3500ms on the 6500ms timer), then focus to pause.
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  act(() => {
    unrelatedDismiss.focus();
    fireEvent.focus(unrelatedDismiss);
  });
  expect(document.activeElement).toBe(unrelatedDismiss);

  // Mount an unrelated component StatusToast -> must NOT erase either global error or move focus.
  secondOrder.rerender(renderOrder2({ showUnrelated: true }));
  expect(screen.getAllByRole("alert")).toHaveLength(3);
  expect(screen.getByText("Unrelated global failure.")).toBeTruthy();
  expect(document.activeElement).toBe(unrelatedDismiss);

  // Mount a component StatusToast matching the localized FORBIDDEN error -> clears ONLY the duplicate FORBIDDEN global alert.
  secondOrder.rerender(
    renderOrder2({ showUnrelated: true, showMatching: true }),
  );
  const alertsAfterMatch = screen.getAllByRole("alert");
  expect(alertsAfterMatch).toHaveLength(3);
  expect(
    alertsAfterMatch.filter((el) =>
      el.textContent?.includes("You don't have permission to do this."),
    ),
  ).toHaveLength(1);
  expect(screen.getByText("Unrelated global failure.")).toBeTruthy();
  expect(document.activeElement).toBe(unrelatedDismiss);

  // Blur the unrelated global alert -> its remaining timer (~3500ms + 200ms) finishes on schedule without being reset.
  act(() => {
    fireEvent.blur(unrelatedDismiss, { relatedTarget: document.body });
  });
  act(() => {
    vi.advanceTimersByTime(3800);
  });
  expect(screen.queryByText("Unrelated global failure.")).toBeNull();
  secondOrder.unmount();
});

it("deduplicates by explicit errorKey without collapsing unrelated unknown zh errors that share the generic fallback", () => {
  const renderZh = (showAlpha: boolean) => (
    <NextIntlClientProvider locale="zh" messages={zh}>
      {showAlpha && (
        <StatusToast tone="error" errorKey="save-alpha">
          {zh.errorRecovery.generic}
        </StatusToast>
      )}
      <NotificationViewport>
        <SaveNotifications />
      </NotificationViewport>
    </NextIntlClientProvider>
  );
  const view = render(renderZh(false));
  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: {
          kind: "error",
          message: "Raw backend error alpha",
          errorKey: "save-alpha",
        },
      }),
    );
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: {
          kind: "error",
          message: "Raw backend error beta",
          errorKey: "save-beta",
        },
      }),
    );
  });
  expect(screen.getAllByRole("alert")).toHaveLength(2);

  // Mounting a component toast matching only save-alpha clears alpha while keeping beta intact.
  view.rerender(renderZh(true));
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  view.unmount();
});

it("preserves two failures with identical localized copy and different explicit keys across both arrival orders and mutation-cache errors", async () => {
  const networkCopy = messages.errorRecovery.network;

  // 1. Two global errors with identical text and distinct explicit keys both survive.
  const twoGlobals = render(
    <NotificationViewport>
      <SaveNotifications />
    </NotificationViewport>,
    { wrapper },
  );
  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: {
          kind: "error",
          message: "Failed to fetch",
          errorKey: "save-A",
        },
      }),
    );
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: {
          kind: "error",
          message: "Failed to fetch",
          errorKey: "save-B",
        },
      }),
    );
  });
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  twoGlobals.unmount();

  // 2. Arrival order A: global error (save-A) arrives first, then component toast (save-B) mounts with identical localized text.
  const renderOrderA = (showComponent: boolean) => (
    <>
      {showComponent && (
        <StatusToast tone="error" errorKey="save-B">
          {networkCopy}
        </StatusToast>
      )}
      <NotificationViewport>
        <SaveNotifications />
      </NotificationViewport>
    </>
  );
  const orderA = render(renderOrderA(false), { wrapper });
  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: {
          kind: "error",
          message: "Failed to fetch",
          errorKey: "save-A",
        },
      }),
    );
  });
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  orderA.rerender(renderOrderA(true));
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  orderA.unmount();

  // 3. Arrival order B: component toast (save-B) mounts first, then global error (save-A) arrives with identical localized text.
  const orderB = render(
    <>
      <StatusToast tone="error" errorKey="save-B">
        {networkCopy}
      </StatusToast>
      <NotificationViewport>
        <SaveNotifications />
      </NotificationViewport>
    </>,
    { wrapper },
  );
  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: {
          kind: "error",
          message: "Failed to fetch",
          errorKey: "save-A",
        },
      }),
    );
  });
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  orderB.unmount();

  // 4. End-to-end through createQueryClient(): distinct failing admin mutations with identical "Failed to fetch" text get distinct errorKeys and survive independently.
  const previousHref = window.location.href;
  window.history.replaceState(null, "", "/admin/rooms");
  const client = createQueryClient();
  const cacheView = render(
    <>
      <StatusToast tone="error" errorKey="component-op">
        {networkCopy}
      </StatusToast>
      <NotificationViewport>
        <SaveNotifications />
      </NotificationViewport>
    </>,
    { wrapper },
  );
  try {
    const first = client.getMutationCache().build(client, {
      mutationKey: [["admin", "updateRoom"]],
      mutationFn: () => Promise.reject(new Error("Failed to fetch")),
    });
    const second = client.getMutationCache().build(client, {
      mutationKey: [["admin", "updateTimeSlot"]],
      mutationFn: () => Promise.reject(new Error("Failed to fetch")),
    });
    const explicitDuplicate = client.getMutationCache().build(client, {
      mutationKey: [["admin", "updateRoom"]],
      meta: { errorKey: "component-op" },
      mutationFn: () => Promise.reject(new Error("Failed to fetch")),
    });
    await act(async () => {
      await expect(first.execute(undefined)).rejects.toThrow("Failed to fetch");
      await expect(second.execute(undefined)).rejects.toThrow("Failed to fetch");
      await expect(explicitDuplicate.execute(undefined)).rejects.toThrow(
        "Failed to fetch",
      );
    });
    // component-op + first + second = 3 distinct alerts; explicitDuplicate matched component-op and was deduplicated.
    expect(screen.getAllByRole("alert")).toHaveLength(3);
  } finally {
    cacheView.unmount();
    client.clear();
    window.history.replaceState(null, "", previousHref);
  }
});
it("waits for the server result before announcing success", async () => {
  window.history.replaceState(null, "", "/admin/time-slots");
  render(<SaveNotifications />, { wrapper });
  const client = createQueryClient();
  let complete!: () => void;
  const mutation = client.getMutationCache().build(client, {
    mutationKey: [["admin", "updateTimeSlot"]],
    mutationFn: () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = mutation.execute(undefined);
    await Promise.resolve();
  });
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => {
    complete();
    await pending;
  });
  expect(screen.getByRole("status").textContent).toContain("Changes saved");
  client.clear();
});
it("auto-dismisses errors after reading time and clears success when approval is queued", () => {
  vi.useFakeTimers();
  render(<SaveNotifications />, { wrapper });
  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: { kind: "error", message: "Server unavailable" },
      }),
    );
  });
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  expect(screen.getByRole("alert").textContent).toContain("Server unavailable");
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(screen.queryByRole("alert")).toBeNull();
  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", { detail: { kind: "success" } }),
    );
    window.dispatchEvent(
      new CustomEvent("approval-queued", { detail: "request-1" }),
    );
  });
  expect(screen.queryByRole("status")).toBeNull();
});
it("excludes preparation tickets and includes program and editor writes", () => {
  expect(isAdminSaveMutation([["studentWorkflow", "prepareAction"]])).toBe(
    false,
  );
  expect(isAdminSaveMutation([["program", "setSettings"]])).toBe(true);
  expect(isAdminSaveMutation([["admin", "updateTutor"]])).toBe(true);
  expect(isAdminSaveMutation([["notification", "markRead"]])).toBe(false);
  // Parity guard: every approval-governed operation outside admin/program/approval/account
  // must stay listed in NON_PREFIX_ADMIN_SAVE_OPERATIONS without importing approval-policy.ts.
  const expectedNonPrefix = Object.keys(APPROVAL_OPERATIONS)
    .filter((op) => !/^(admin|program|approval|account)\./.test(op))
    .sort();
  expect([...NON_PREFIX_ADMIN_SAVE_OPERATIONS].sort()).toEqual(
    expectedNonPrefix,
  );
});

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "localizes admin domain error codes and raw tRPC codes in %s global save notices",
  (locale, catalog) => {
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    const cases: ReadonlyArray<[string, string]> = [
      ["ACADEMIC_CONFIRMATION_REQUIRED", catalog.academics.confirmationRequired],
      ["ACADEMIC_SHARED_EDITOR_REQUIRED", catalog.academics.useSharedEditor],
      ["APPLICATION_IDENTITY_NO_CHANGE", catalog.applicationIdentity.errors.APPLICATION_IDENTITY_NO_CHANGE],
      ["NEXT_RECRUITMENT_CLOSING_CONFLICT", catalog.nextRecruitment.errors.NEXT_RECRUITMENT_CLOSING_CONFLICT],
      ["SCHEDULED_REFRESH_TIME_INVALID", catalog.scheduledRefresh.errors.SCHEDULED_REFRESH_TIME_INVALID],
      ["CAPTCHA_CONFIG", catalog.captcha.notReady],
      ["CAPTCHA_CHANGED", catalog.captcha.changed],
      ["HISTORY_STALE", catalog.tuteeHistory.HISTORY_STALE],
      ["FORBIDDEN", locale === "zh" ? "你没有权限执行此操作。" : "You don't have permission to do this."],
      ["TOO_MANY_REQUESTS", locale === "zh" ? "短时间内请求过多，请稍后再试。" : "Too many requests in a short time. Wait a moment and try again."],
      ["signal is aborted without reason", catalog.errorRecovery.network],
      ["Failed to fetch", catalog.errorRecovery.network],
    ];
    act(() => {
      for (const [code] of cases) {
        window.dispatchEvent(
          new CustomEvent("admin-save-result", {
            detail: { kind: "error", message: code },
          }),
        );
      }
    });
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(cases.length);
    cases.forEach(([code, expected], index) => {
      const body = alerts[index]?.querySelector("p")?.textContent;
      expect(body).toBe(expected);
      expect(body).not.toContain(code);
    });
  },
);

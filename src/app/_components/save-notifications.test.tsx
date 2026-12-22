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
import { NotificationViewport, SaveNotifications } from "./save-notifications";
import { ApprovalNotice } from "./approval-notice";
import {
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

it.each([
  ["en", messages],
  ["zh", zh],
] as const)(
  "keeps unknown and roster-deletion %s notices raw",
  (locale, catalog) => {
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <SaveNotifications />
      </NextIntlClientProvider>,
    );
    const errors = [
      "Version conflict: source 42 changed",
      "Cannot delete a tutee with published dated-session records. Set them inactive and preserve the session history instead.",
    ];
    act(() => {
      for (const message of errors)
        window.dispatchEvent(
          new CustomEvent("admin-save-result", {
            detail: { kind: "error", message },
          }),
        );
    });
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(errors.length);
    errors.forEach((message, index) => {
      expect(alerts[index]?.querySelector("p")?.textContent).toBe(message);
    });
  },
);

it("keeps a queued approval and a later direct save in the same non-overlapping viewport", () => {
  render(
    <NotificationViewport>
      <ApprovalNotice />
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

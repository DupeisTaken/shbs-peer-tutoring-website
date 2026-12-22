/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import en from "../../../../../messages/en.json";
import zh from "../../../../../messages/zh.json";
import CardsPage from "./page";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { createTestQueryClient } from "~/test/query-client";

const state = vi.hoisted(() => {
  const options: {
    onSuccess?: () => Promise<void>;
    onSettled?: () => void;
  } = {};
  return {
    pending: false,
    queryError: null as null | { message: string },
    error: null as null | {
      message: string;
      data?: { approvalId?: string; code?: string };
    },
    reviewed: false,
    version: new Date("2026-09-01"),
    mutate: vi.fn(),
    mutateImpl: undefined as
      | undefined
      | ((input: unknown) => Promise<unknown>),
    invalidate: vi.fn(),
    invalidateTutees: vi.fn(),
    invalidateTuteeStats: vi.fn(),
    invalidateTuteeRemovalRequests: vi.fn(),
    invalidateNavQueueCounts: vi.fn(),
    invalidateActivitySummary: vi.fn(),
    reset: vi.fn(),
    fetch: vi.fn(),
    options,
  };
});
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        disciplinaryCards: { invalidate: state.invalidate, fetch: state.fetch },
        tutees: { invalidate: state.invalidateTutees },
        tuteeStats: { invalidate: state.invalidateTuteeStats },
        tuteeRemovalRequests: { invalidate: state.invalidateTuteeRemovalRequests },
        navQueueCounts: { invalidate: state.invalidateNavQueueCounts },
        activitySummary: { invalidate: state.invalidateActivitySummary },
      },
    }),
    admin: {
      disciplinaryCards: {
        useQuery: () => ({
          error: state.queryError,
          data: [
            {
              id: "card",
              color: "YELLOW",
              source: "TUTOR",
              reason: "Observed reason",
              reviewStatus: state.reviewed ? "VALID" : "PENDING",
              reviewNote: null,
              createdAt: new Date("2026-09-01"),
              updatedAt: state.version,
              tutee: { id: "student", englishName: "Student Name" },
              issuedByTutor: null,
              session: null,
            },
          ],
        }),
      },
      reviewCard: {
        useMutation: (options?: typeof state.options) => {
          state.options = options ?? {};
          return {
            isPending: state.pending,
            error: state.error,
            mutate: state.mutate,
            mutateAsync: async (input: unknown) => {
              state.mutate(input);
              if (state.mutateImpl) return state.mutateImpl(input);
              if (state.error) {
                throw Object.assign(new Error(state.error.message), state.error);
              }
              return {};
            },
            reset: state.reset,
          };
        },
      },
    },
  },
}));

let queryClient: QueryClient;
let clockNow = 0;

function finishReviewDelay() {
  clockNow += INTERVENTION_REVIEW_DELAY_MS;
  fireEvent.focus(window);
}

async function confirmCardAction(
  messages: typeof en,
  actionLabel: string,
  options?: { closeAfter?: boolean },
) {
  const confirmDialog = screen.getByRole("dialog", {
    name: messages.admin.interventions.confirmCardDecisionTitle,
  });
  finishReviewDelay();
  await act(async () => {
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: actionLabel }),
    );
  });
  if (options?.closeAfter) {
    const close = within(confirmDialog).queryByRole("button", {
      name: messages.actionReview.close,
    });
    if (close) fireEvent.click(close);
    else {
      const cancel = within(confirmDialog).queryByRole("button", {
        name: messages.actionReview.cancel,
      });
      if (cancel) fireEvent.click(cancel);
    }
  }
}

beforeEach(() => {
  clockNow = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clockNow);
  queryClient = createTestQueryClient();
  vi.clearAllMocks();
  state.pending = false;
  state.queryError = null;
  state.error = null;
  state.reviewed = false;
  state.version = new Date("2026-09-01");
  state.mutateImpl = undefined;
  state.invalidate.mockResolvedValue(undefined);
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});
const page = (locale: "en" | "zh" = "en", readOnly = false) => (
  <QueryClientProvider client={queryClient}>
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
      timeZone="Asia/Shanghai"
    >
      <ReadOnlyProvider value={readOnly}>
        <CardsPage />
      </ReadOnlyProvider>
    </NextIntlClientProvider>
  </QueryClientProvider>
);

it.each(["en", "zh"] as const)(
  "retains the %s review through pending, failure and queued approval",
  async (locale) => {
    const messages = locale === "en" ? en : zh;
    let rejectFirst!: (reason: unknown) => void;
    state.mutateImpl = () =>
      new Promise((_resolve, reject) => {
        rejectFirst = reject;
      });
    const view = render(page(locale));
    const opener = screen.getByRole("button", {
      name: `${messages.tablePatterns.edit}: Student Name · ${messages.admin.cards.pendingReview}`,
    });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog");
    const note = within(dialog).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(note, { target: { value: "Keep this review draft" } });
    const valid = within(dialog).getByRole("button", {
      name: messages.admin.cards.valid,
    });
    fireEvent.click(valid);
    const confirmDialog = screen.getByRole("dialog", {
      name: messages.admin.interventions.confirmCardDecisionTitle,
    });
    finishReviewDelay();
    const confirmValid = within(confirmDialog).getByRole("button", {
      name: messages.admin.cards.valid,
    });
    fireEvent.click(confirmValid);
    fireEvent.click(confirmValid);
    expect(state.mutate).toHaveBeenCalledTimes(1);
    expect(state.mutate).toHaveBeenLastCalledWith({
      id: "card",
      reviewStatus: "VALID",
      reviewNote: "Keep this review draft",
      expectedUpdatedAt: state.version,
    });
    state.pending = true;
    view.rerender(page(locale));
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    expect(note.disabled).toBe(true);
    expect(
      within(dialog)
        .getByRole<HTMLButtonElement>("button", {
          name: messages.tablePatterns.close,
        })
        .matches(":disabled"),
    ).toBe(true);
    for (let i = 0; i < 3; i++) {
      expect(fireEvent.keyDown(confirmDialog, { key: "Escape" })).toBe(false);
      fireEvent(confirmDialog, new Event("cancel", { cancelable: true }));
    }
    expect(
      screen.getByRole("dialog", {
        name: messages.admin.interventions.confirmCardDecisionTitle,
      }),
    ).toBe(confirmDialog);
    state.pending = false;
    state.mutateImpl = undefined;
    await act(async () => {
      rejectFirst(new Error("Review failed"));
    });
    view.rerender(page(locale));
    expect(note.value).toBe("Keep this review draft");
    expect(within(confirmDialog).getByRole("alert").textContent).toBe(
      locale === "en" ? "Review failed" : messages.actionReview.failed,
    );
    state.error = { message: "queued", data: { approvalId: "request" } };
    await act(async () => {
      fireEvent.click(confirmValid);
    });
    expect(state.mutate).toHaveBeenCalledTimes(2);
    view.rerender(page(locale));
    expect(
      within(confirmDialog).getByText(messages.actionReview.queued),
    ).toBeTruthy();
    expect(within(confirmDialog).queryByRole("alert")).toBeNull();
    expect(note.value).toBe("Keep this review draft");
    expect(state.reviewed).toBe(false);
    expect(state.invalidate).not.toHaveBeenCalled();
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: messages.actionReview.close,
      }),
    );
    expect(dialog.getAttribute("aria-busy")).toBe("false");
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: messages.tablePatterns.close,
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  },
);

it("applies a successful review only after the write and refresh complete", async () => {
  const view = render(page());
  fireEvent.click(screen.getByRole("button", { name: /^Edit:/ }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Valid",
    }),
  );
  await confirmCardAction(en, "Valid", { closeAfter: true });
  expect(state.invalidate).toHaveBeenCalledOnce();
  state.reviewed = true;
  view.rerender(page());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps the review version until an explicit successful reload", async () => {
  const view = render(page());
  fireEvent.click(screen.getByRole("button", { name: /^Edit:/ }));
  const detailDialog = screen.getByRole("dialog");
  const original = state.version;
  state.version = new Date("2026-09-02");
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  view.rerender(page());
  fireEvent.click(
    within(detailDialog).getByRole("button", {
      name: "Valid",
    }),
  );
  await confirmCardAction(en, "Valid", { closeAfter: true });
  expect(state.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({ expectedUpdatedAt: original }),
  );
  state.fetch.mockRejectedValueOnce(new Error("Reload failed"));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(state.reset).not.toHaveBeenCalled();
  expect(screen.getByText("Reload failed")).toBeTruthy();
  state.fetch.mockResolvedValue([
    { id: "card", updatedAt: state.version, reviewNote: "Reloaded note" },
  ]);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(
    within(detailDialog).getByRole<HTMLInputElement>("textbox").value,
  ).toBe("Reloaded note");
  state.error = null;
  fireEvent.click(
    within(detailDialog).getByRole("button", {
      name: "Valid",
    }),
  );
  await confirmCardAction(en, "Valid");
  expect(state.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({ expectedUpdatedAt: state.version }),
  );
});

it("reloads the server version while the normal query cache is still fresh", async () => {
  const client = createTestQueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  });
  const queryKey = ["disciplinaryCards"];
  const latestVersion = new Date("2026-09-02");
  client.setQueryData(queryKey, [
    { id: "card", updatedAt: state.version, reviewNote: "Cached note" },
  ]);
  const queryFn = vi.fn(async () => [
    { id: "card", updatedAt: latestVersion, reviewNote: "Server note" },
  ]);
  queryFn.mockRejectedValueOnce(new Error("Fresh read failed"));
  state.fetch.mockImplementation((_input, options: { staleTime?: number }) =>
    client.fetchQuery({ queryKey, queryFn, ...options }),
  );
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  try {
    render(page());
    fireEvent.click(screen.getByRole("button", { name: /^Edit:/ }));
    const detailDialog = screen.getByRole("dialog");
    fireEvent.change(within(detailDialog).getByRole("textbox"), {
      target: { value: "Retained draft" },
    });
    await act(async () => {
      fireEvent.click(
        within(detailDialog).getByRole("button", { name: en.academics.reload }),
      );
    });
    expect(queryFn).toHaveBeenCalledOnce();
    expect(screen.getByText("Fresh read failed")).toBeTruthy();
    expect(
      within(detailDialog).getByRole<HTMLInputElement>("textbox").value,
    ).toBe("Retained draft");
    expect(state.reset).not.toHaveBeenCalled();
    fireEvent.click(within(detailDialog).getByRole("button", { name: "Valid" }));
    await confirmCardAction(en, "Valid", { closeAfter: true });
    expect(state.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedUpdatedAt: state.version }),
    );
    await act(async () => {
      fireEvent.click(
        within(detailDialog).getByRole("button", { name: en.academics.reload }),
      );
    });
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(
      within(detailDialog).getByRole<HTMLInputElement>("textbox").value,
    ).toBe("Server note");
    state.error = null;
    fireEvent.click(within(detailDialog).getByRole("button", { name: "Valid" }));
    await confirmCardAction(en, "Valid");
    expect(state.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedUpdatedAt: latestVersion }),
    );
  } finally {
    client.clear();
    state.fetch.mockReset();
  }
});

it("keeps Viewer details read only", () => {
  render(page("en", true));
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.tablePatterns.details}: Student Name · ${en.admin.cards.pendingReview}`,
    }),
  );
  expect(within(screen.getByRole("dialog")).queryByRole("textbox")).toBeNull();
  expect(
    within(screen.getByRole("dialog")).queryByRole("button", {
      name: "Valid",
    }),
  ).toBeNull();
  expect(state.mutate).not.toHaveBeenCalled();
});

it("does not let an explicit reload read reset a concurrent review write", async () => {
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  let release!: (rows: unknown[]) => void;
  state.fetch.mockReturnValue(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  render(page());
  fireEvent.click(screen.getByRole("button", { name: /^Edit:/ }));
  const dialog = screen.getByRole("dialog");
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.academics.reload }),
  );
  expect(within(dialog).getByRole<HTMLInputElement>("textbox").disabled).toBe(
    true,
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Valid" }));
  expect(state.mutate).not.toHaveBeenCalled();
  // A cancellable read must not register as a pending write or latch dismissal.
  expect(dialog.getAttribute("aria-busy")).toBe("false");
  expect(
    within(dialog)
      .getByRole<HTMLButtonElement>("button", { name: en.tablePatterns.close })
      .matches(":disabled"),
  ).toBe(false);
  await act(async () => {
    release([
      { id: "card", updatedAt: state.version, reviewNote: "Read complete" },
    ]);
  });
  expect(within(dialog).getByRole<HTMLInputElement>("textbox").disabled).toBe(
    false,
  );
  state.error = null;
  fireEvent.click(within(dialog).getByRole("button", { name: "Valid" }));
  await confirmCardAction(en, "Valid");
  expect(state.mutate).toHaveBeenCalledOnce();
});

it("retains the actual table-detail discipline draft and original version after a failed write", async () => {
  const inline = () => page();
  let rejectWrite!: (reason: unknown) => void;
  state.mutateImpl = () =>
    new Promise((_resolve, reject) => {
      rejectWrite = reject;
    });
  const view = render(inline());
  fireEvent.click(screen.getByRole("button", { name: /^Edit:/ }));
  const detailDialog = screen.getByRole("dialog");
  const note = within(detailDialog).getByRole<HTMLInputElement>("textbox");
  fireEvent.change(note, { target: { value: "Inline review draft" } });
  const originalVersion = state.version;
  fireEvent.click(
    within(detailDialog).getByRole("button", { name: en.admin.cards.valid }),
  );
  const confirmDialog = screen.getByRole("dialog", {
    name: en.admin.interventions.confirmCardDecisionTitle,
  });
  finishReviewDelay();
  fireEvent.click(
    within(confirmDialog).getByRole("button", { name: en.admin.cards.valid }),
  );
  state.pending = true;
  view.rerender(inline());
  expect(detailDialog.getAttribute("aria-busy")).toBe("true");
  expect(note.disabled).toBe(true);
  state.pending = false;
  state.version = new Date("2026-09-02");
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  state.mutateImpl = undefined;
  await act(async () => {
    rejectWrite(Object.assign(new Error("Conflict"), state.error));
  });
  view.rerender(inline());
  expect(note.value).toBe("Inline review draft");
  await act(async () => {
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: en.admin.cards.valid }),
    );
  });
  expect(state.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      reviewNote: "Inline review draft",
      expectedUpdatedAt: originalVersion,
    }),
  );
});

it("invalidates tutee, removal-request, nav-badge, and activity caches after reviewCard (#1117)", async () => {
  state.invalidateTutees.mockResolvedValue(undefined);
  state.invalidateTuteeStats.mockResolvedValue(undefined);
  state.invalidateTuteeRemovalRequests.mockResolvedValue(undefined);
  state.invalidateNavQueueCounts.mockResolvedValue(undefined);
  state.invalidateActivitySummary.mockResolvedValue(undefined);
  render(page());
  fireEvent.click(screen.getByRole("button", { name: /^Edit:/ }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Valid" }),
  );
  await confirmCardAction(en, "Valid", { closeAfter: true });
  expect(state.invalidate).toHaveBeenCalledTimes(1);
  expect(state.invalidateTutees).toHaveBeenCalledTimes(1);
  expect(state.invalidateTuteeStats).toHaveBeenCalledTimes(1);
  expect(state.invalidateTuteeRemovalRequests).toHaveBeenCalledTimes(1);
  expect(state.invalidateNavQueueCounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateActivitySummary).toHaveBeenCalledTimes(1);
});

it.each(["en", "zh"] as const)(
  "renders localized accessible card indicators and DisciplineSlots standing in %s (#1054)",
  (locale) => {
    const messages = locale === "en" ? en : zh;
    state.reviewed = true;
    const { container } = render(page(locale));

    const expectedSummary =
      locale === "en"
        ? "Discipline standing: 0 red, 1 yellow (1 of 6 slots)"
        : "纪律状态：0 张红牌，1 张黄牌（已满 1/6 格）";
    expect(screen.getByRole("img", { name: expectedSummary })).toBeTruthy();
    expect(
      screen.getAllByText(messages.disciplineIndicators.yellowCard).length,
    ).toBeGreaterThan(0);

    // Every rendered emoji symbol is marked aria-hidden="true".
    const emojiSpans = [
      ...container.querySelectorAll<HTMLElement>("span"),
    ].filter((el) => el.textContent === "🟨" || el.textContent === "🟥");
    expect(emojiSpans.length).toBeGreaterThan(0);
    for (const span of emojiSpans) {
      expect(span.getAttribute("aria-hidden")).toBe("true");
    }
  },
);

it("rejects instead of reporting Applied when readBlocked activates during PendingCard ActionReview delay (#1220)", async () => {
  const view = render(page("en"));
  fireEvent.click(screen.getByRole("button", { name: /^Edit:/ }));
  const detailDialog = screen.getByRole("dialog");
  fireEvent.click(
    within(detailDialog).getByRole("button", { name: en.admin.cards.valid }),
  );
  const confirmDialog = screen.getByRole("dialog", {
    name: en.admin.interventions.confirmCardDecisionTitle,
  });
  // Simulate a background read error occurring while the 3s delay elapses.
  state.queryError = { message: "Background read failed" };
  view.rerender(page("en"));
  finishReviewDelay();
  await act(async () => {
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: en.admin.cards.valid }),
    );
  });
  expect(state.mutate).not.toHaveBeenCalled();
  expect(within(confirmDialog).queryByText(en.actionReview.applied)).toBeNull();
  expect(within(confirmDialog).getByRole("alert").textContent).toBe(
    en.actionReview.failed,
  );
  state.queryError = null;
});

it("suppresses duplicate card error banner while ActionReview alert is active (#1220)", async () => {
  state.mutateImpl = async () => {
    throw new Error("Server refused review");
  };
  const view = render(page("en"));
  fireEvent.click(screen.getByRole("button", { name: /^Edit:/ }));
  const detailDialog = screen.getByRole("dialog");
  fireEvent.click(
    within(detailDialog).getByRole("button", { name: en.admin.cards.valid }),
  );
  const confirmDialog = screen.getByRole("dialog", {
    name: en.admin.interventions.confirmCardDecisionTitle,
  });
  finishReviewDelay();
  state.error = { message: "Server refused review" };
  await act(async () => {
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: en.admin.cards.valid }),
    );
  });
  view.rerender(page("en"));
  // Only the open ActionReview modal should render the alert (no duplicate alert on the card behind it).
  expect(screen.getAllByRole("alert")).toHaveLength(1);
});

it("localizes review mutation errors and reload errors in zh", async () => {
  state.error = {
    message: "This changed since you loaded it — refresh and try again.",
    data: { code: "CONFLICT" },
  };
  state.fetch.mockRejectedValueOnce(
    Object.assign(new Error("FORBIDDEN"), { data: { code: "FORBIDDEN" } }),
  );
  render(page("zh"));
  fireEvent.click(
    screen.getByRole("button", { name: new RegExp(`^${zh.tablePatterns.edit}:`) }),
  );
  const alerts = () => screen.getAllByRole("alert").map((el) => el.textContent);
  expect(alerts()).toContain("内容自加载以来已变更，请刷新后重试。");
  expect(alerts().join(" ")).not.toContain("This changed since you loaded it");

  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: zh.academics.reload }),
    );
  });
  expect(alerts()).toContain("你没有权限执行此操作。");
  expect(alerts().join(" ")).not.toContain("FORBIDDEN");
});

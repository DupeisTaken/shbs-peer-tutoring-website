/** @vitest-environment jsdom */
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
import zh from "../../../messages/zh.json";
import { createTestQueryClient } from "~/test/query-client";
import { TutorMembershipSection } from "./tutor-membership-section";

type TutorMe = {
  id: string;
  englishName: string;
  status: "ACTIVE" | "OPTED_OUT" | "GRADUATED" | "ARCHIVED" | "PENDING";
  optOutCooldownDays?: number;
};

type StatusRequest = {
  id: string;
  kind: "OPT_OUT" | "REENTRY";
  eligibleAt: Date | null;
  cooldownActive?: boolean;
};

type InvalidateFilter = {
  predicate?: (query: {
    state: { errorUpdateCount: number; error: unknown };
  }) => boolean;
};

const state = vi.hoisted(() => ({
  client: null as QueryClient | null,
  me: vi.fn<() => Promise<TutorMe>>(),
  statusReq: vi.fn<() => Promise<StatusRequest | null>>(),
  requestOptOut:
    vi.fn<(input: { reason?: string }) => Promise<StatusRequest>>(),
  requestReentry:
    vi.fn<(input: Record<string, never>) => Promise<{ ok: boolean }>>(),
  recallStatusRequest:
    vi.fn<(input: { requestId: string }) => Promise<{ ok: boolean }>>(),
}));

vi.mock("~/trpc/react", async () => {
  const { useMutation, useQuery } = await import("@tanstack/react-query");
  const invalidate = (
    key: readonly string[],
    filters?: InvalidateFilter,
    options?: { throwOnError?: boolean },
  ) => {
    const predicate = filters?.predicate;
    return state.client!.invalidateQueries(
      {
        queryKey: [key],
        predicate: predicate ? (query) => predicate(query) : undefined,
      },
      options,
    );
  };
  return {
    api: {
      useUtils: () => ({
        tutor: {
          me: {
            invalidate: (
              _input?: undefined,
              filters?: InvalidateFilter,
              options?: { throwOnError?: boolean },
            ) => invalidate(["tutor", "me"], filters, options),
          },
          myStatusRequest: {
            invalidate: (
              _input?: undefined,
              filters?: InvalidateFilter,
              options?: { throwOnError?: boolean },
            ) => invalidate(["tutor", "myStatusRequest"], filters, options),
          },
        },
      }),
      tutor: {
        me: {
          useQuery: (_input: unknown, options?: { enabled?: boolean }) =>
            useQuery({
              queryKey: [["tutor", "me"], { type: "query" }],
              queryFn: () => state.me(),
              ...options,
            }),
        },
        myStatusRequest: {
          useQuery: (_input: unknown, options?: { enabled?: boolean }) =>
            useQuery({
              queryKey: [["tutor", "myStatusRequest"], { type: "query" }],
              queryFn: () => state.statusReq(),
              ...options,
            }),
        },
        requestOptOut: {
          useMutation: (options?: object) =>
            useMutation({
              mutationFn: (input: { reason?: string }) =>
                state.requestOptOut(input),
              ...options,
            }),
        },
        requestReentry: {
          useMutation: (options?: object) =>
            useMutation({
              mutationFn: (input: Record<string, never>) =>
                state.requestReentry(input),
              ...options,
            }),
        },
        recallStatusRequest: {
          useMutation: (options?: object) =>
            useMutation({
              mutationFn: (input: { requestId: string }) =>
                state.recallStatusRequest(input),
              ...options,
            }),
        },
      },
    },
  };
});

let now = 1_000;

function advanceClock(ms: number) {
  now += ms;
  act(() => {
    fireEvent.focus(window);
  });
}

function mount(hidden = false, locale: "en" | "zh" = "en") {
  state.client = createTestQueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={state.client}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === "zh" ? zh : en}
        timeZone="UTC"
      >
        <TutorMembershipSection hidden={hidden} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  state.me.mockReset().mockResolvedValue({
    id: "tutor-1",
    englishName: "Alex Chen",
    status: "ACTIVE",
  });
  state.statusReq.mockReset().mockResolvedValue(null);
  state.requestOptOut.mockReset().mockResolvedValue({
    id: "req-1",
    kind: "OPT_OUT",
    eligibleAt: new Date("2026-10-18T12:00:00Z"),
  });
  state.requestReentry.mockReset().mockResolvedValue({ ok: true });
  state.recallStatusRequest.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  state.client?.clear();
  vi.restoreAllMocks();
});

it("opens a named opt-out review with a 3-second countdown and shows the 7-day eligibility receipt", async () => {
  mount();
  const reasonBox = await screen.findByLabelText<HTMLTextAreaElement>(
    en.tutor.settings.optOutReasonLabel,
  );
  fireEvent.change(reasonBox, {
    target: { value: "  Preparing for exams  " },
  });

  fireEvent.click(
    screen.getByRole("button", { name: en.tutor.settings.optOutBtn }),
  );

  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("data-tone")).toBe("warning");
  expect(within(dialog).getByText("Alex Chen")).toBeTruthy();
  expect(within(dialog).getByText("Preparing for exams")).toBeTruthy();

  const confirmBtn = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: "Confirm in 3s",
  });
  expect(confirmBtn.disabled).toBe(true);
  expect(within(dialog).getByRole("timer")).toBeTruthy();

  advanceClock(2_999);
  expect(confirmBtn.disabled).toBe(true);
  expect(confirmBtn.textContent).toBe("Confirm in 1s");

  advanceClock(1);
  expect(confirmBtn.disabled).toBe(false);
  expect(confirmBtn.textContent).toBe(en.tutor.settings.optOutBtn);

  const pendingRequest: StatusRequest = {
    id: "req-1",
    kind: "OPT_OUT",
    eligibleAt: new Date("2026-10-18T12:00:00Z"),
  };
  state.requestOptOut.mockResolvedValueOnce(pendingRequest);
  state.statusReq.mockResolvedValue(pendingRequest);

  fireEvent.click(confirmBtn);

  await waitFor(() =>
    expect(state.requestOptOut).toHaveBeenCalledWith({
      reason: "Preparing for exams",
    }),
  );
  expect(
    await within(dialog).findByText(en.tutor.settings.optOutSubmitted),
  ).toBeTruthy();
  expect(
    within(dialog).getByText(
      /Opt-out requested\. An admin can approve it after Oct 18, 2026\./,
    ),
  ).toBeTruthy();

  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.close }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    await screen.findByRole("button", { name: en.tutor.settings.recall }),
  ).toBeTruthy();
});

it("retains the opt-out reason draft and displays an error when the write fails", async () => {
  state.requestOptOut.mockRejectedValueOnce(
    new Error("Transient write failure"),
  );
  mount();
  const reasonBox = await screen.findByLabelText<HTMLTextAreaElement>(
    en.tutor.settings.optOutReasonLabel,
  );
  fireEvent.change(reasonBox, { target: { value: "Heavy workload" } });

  fireEvent.click(
    screen.getByRole("button", { name: en.tutor.settings.optOutBtn }),
  );
  const dialog = screen.getByRole("dialog");
  advanceClock(3_000);

  fireEvent.click(
    within(dialog).getByRole("button", { name: en.tutor.settings.optOutBtn }),
  );

  expect(await within(dialog).findByRole("alert")).toBeTruthy();
  expect(state.requestOptOut).toHaveBeenCalledTimes(1);

  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.cancel }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(reasonBox.value).toBe("Heavy workload");

  // Retry remains possible after a failed write.
  state.requestOptOut.mockResolvedValueOnce({
    id: "req-2",
    kind: "OPT_OUT",
    eligibleAt: null,
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.tutor.settings.optOutBtn }),
  );
  const retryDialog = screen.getByRole("dialog");
  advanceClock(3_000);
  fireEvent.click(
    within(retryDialog).getByRole("button", {
      name: en.tutor.settings.optOutBtn,
    }),
  );
  expect(
    await within(retryDialog).findByText(en.tutor.settings.optOutPendingNoDate),
  ).toBeTruthy();
  expect(state.requestOptOut).toHaveBeenCalledTimes(2);
});

it("recovers a failed post-write refresh via read-only retry without replaying the opt-out write", async () => {
  const pendingRequest: StatusRequest = {
    id: "req-3",
    kind: "OPT_OUT",
    eligibleAt: new Date("2026-10-25T12:00:00Z"),
  };
  mount();
  await screen.findByRole("button", { name: en.tutor.settings.optOutBtn });

  fireEvent.click(
    screen.getByRole("button", { name: en.tutor.settings.optOutBtn }),
  );
  const dialog = screen.getByRole("dialog");
  advanceClock(3_000);

  state.requestOptOut.mockResolvedValueOnce(pendingRequest);
  state.statusReq.mockRejectedValueOnce(new Error("Read timeout"));

  fireEvent.click(
    within(dialog).getByRole("button", { name: en.tutor.settings.optOutBtn }),
  );

  expect(
    await within(dialog).findByText(en.actionReview.refreshFailed),
  ).toBeTruthy();
  expect(
    within(dialog).getByText(
      /Opt-out requested\. An admin can approve it after Oct 25, 2026\./,
    ),
  ).toBeTruthy();
  expect(state.requestOptOut).toHaveBeenCalledTimes(1);

  // Closing the dialog preserves read-only recovery outside the panel and blocks duplicate opens.
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.close }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  const refreshBtn = await screen.findByRole("button", {
    name: en.actionReview.retry,
  });
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.tutor.settings.optOutBtn,
    }).disabled,
  ).toBe(true);

  state.statusReq.mockResolvedValue(pendingRequest);
  fireEvent.click(refreshBtn);

  expect(
    await screen.findByRole("button", { name: en.tutor.settings.recall }),
  ).toBeTruthy();
  expect(state.requestOptOut).toHaveBeenCalledTimes(1);
});

it("supports recalling a pending request, requesting reentry when opted out, and read-only notes for graduated tutors", async () => {
  state.statusReq.mockResolvedValueOnce({
    id: "req-open",
    kind: "OPT_OUT",
    eligibleAt: new Date("2026-10-20T12:00:00Z"),
  });
  const first = mount();
  const recallBtn = await screen.findByRole("button", {
    name: en.tutor.settings.recall,
  });
  state.statusReq.mockResolvedValue(null);
  fireEvent.click(recallBtn);
  await waitFor(() =>
    expect(state.recallStatusRequest).toHaveBeenCalledWith({
      requestId: "req-open",
    }),
  );
  first.unmount();

  state.me.mockResolvedValue({
    id: "tutor-2",
    englishName: "Blair Lin",
    status: "OPTED_OUT",
  });
  state.statusReq.mockResolvedValue(null);
  state.requestReentry.mockRejectedValueOnce(
    new Error("ACADEMIC_CONFIRMATION_REQUIRED"),
  );
  const second = mount();
  const reentryBtn = await screen.findByRole("button", {
    name: en.tutor.settings.reentryBtn,
  });
  fireEvent.click(reentryBtn);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(state.requestReentry).toHaveBeenCalledTimes(1);
  second.unmount();

  state.me.mockResolvedValue({
    id: "tutor-3",
    englishName: "Casey Wu",
    status: "GRADUATED",
  });
  state.statusReq.mockResolvedValue(null);
  mount();
  expect(
    await screen.findByText(/This is read-only access/),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.tutor.settings.optOutBtn }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: en.tutor.settings.reentryBtn }),
  ).toBeNull();
});

it("evicts caches and revokes an open review on access denial, then recovers on retry", async () => {
  mount();
  await screen.findByRole("button", { name: en.tutor.settings.optOutBtn });

  fireEvent.click(
    screen.getByRole("button", { name: en.tutor.settings.optOutBtn }),
  );
  expect(screen.getByRole("dialog")).toBeTruthy();

  state.me.mockRejectedValue(
    Object.assign(new Error("Forbidden"), { data: { code: "FORBIDDEN" } }),
  );
  await act(async () => {
    await state.client!.invalidateQueries({ queryKey: [["tutor", "me"]] });
  });

  expect(
    await screen.findByText(en.participantRecovery.accessDenied),
  ).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    state.client!.getQueryData([["tutor", "me"], { type: "query" }]),
  ).toBeUndefined();

  state.me.mockResolvedValue({
    id: "tutor-1",
    englishName: "Alex Chen",
    status: "ACTIVE",
  });
  state.statusReq.mockResolvedValue(null);
  fireEvent.click(
    screen.getByRole("button", { name: en.participantRecovery.retry }),
  );
  expect(
    await screen.findByRole("button", { name: en.tutor.settings.optOutBtn }),
  ).toBeTruthy();
});

it.each([
  ["en", 1, /1-day cooldown/, /one-week|one week/i],
  ["en", 2, /2-day cooldown/, /one-week|one week/i],
  ["en", 7, /7-day cooldown/, /one-week|one week/i],
  ["en", 0, /right away/, /cooldown|one-week|one week/i],
  ["zh", 1, /1 天冷静期/, /一周/],
  ["zh", 2, /2 天冷静期/, /一周/],
  ["zh", 7, /7 天冷静期/, /一周/],
  ["zh", 0, /立即审核/, /冷静期|一周/],
] as const)(
  "reflects configured optOutCooldownDays=%i in %s help and timed review, and keeps stamped eligibleAt on existing requests (#1500)",
  async (locale, cooldownDays, expectedPattern, forbiddenPattern) => {
    const copy = locale === "zh" ? zh : en;
    state.me.mockResolvedValue({
      id: "tutor-1",
      englishName: "Alex Chen",
      status: "ACTIVE",
      optOutCooldownDays: cooldownDays,
    });
    const first = mount(false, locale);
    const reasonBox = await screen.findByLabelText<HTMLTextAreaElement>(
      copy.tutor.settings.optOutReasonLabel,
    );
    const helpText =
      document.getElementById(reasonBox.getAttribute("aria-describedby")!)
        ?.textContent ?? "";
    expect(helpText).toMatch(expectedPattern);
    expect(helpText).not.toMatch(forbiddenPattern);

    fireEvent.click(
      screen.getByRole("button", { name: copy.tutor.settings.optOutBtn }),
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(expectedPattern);
    expect(dialog.textContent).not.toMatch(forbiddenPattern);

    advanceClock(3_000);
    const stamped = new Date("2026-12-25T12:00:00Z");
    const cooldownActive = cooldownDays > 0;
    state.requestOptOut.mockResolvedValueOnce({
      id: "req-48h",
      kind: "OPT_OUT",
      eligibleAt: stamped,
      cooldownActive,
    });
    state.statusReq.mockResolvedValue({
      id: "req-48h",
      kind: "OPT_OUT",
      eligibleAt: stamped,
      cooldownActive,
    });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: copy.tutor.settings.optOutBtn,
      }),
    );
    expect(
      await within(dialog).findByText(copy.tutor.settings.optOutSubmitted),
    ).toBeTruthy();
    if (cooldownActive) {
      expect(dialog.textContent).toMatch(/Dec 25, 2026|2026年12月25日/);
    } else {
      expect(dialog.textContent).toContain(copy.tutor.settings.optOutPendingNoDate);
      expect(dialog.textContent).not.toMatch(/Dec 25, 2026|2026年12月25日/);
    }
    first.unmount();

    // Even if ProgramSettings.optOutCooldownDays changes later, an existing request uses its own stamped eligibility.
    state.me.mockResolvedValue({
      id: "tutor-1",
      englishName: "Alex Chen",
      status: "ACTIVE",
      optOutCooldownDays: 14,
    });
    mount(false, locale);
    expect(
      await screen.findByRole("button", { name: copy.tutor.settings.recall }),
    ).toBeTruthy();
    if (cooldownActive) {
      expect(document.body.textContent).toMatch(/Dec 25, 2026|2026年12月25日/);
    } else {
      expect(document.body.textContent).toContain(
        copy.tutor.settings.optOutPendingNoDate,
      );
    }
    expect(document.body.textContent).not.toContain("14");
  },
);

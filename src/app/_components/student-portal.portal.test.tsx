/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { createTestQueryClient } from "~/test/query-client";

const mocks = vi.hoisted(() => ({
  meInput: [] as Array<{ page?: number; cardsPage?: number; appealsPage?: number }>,
  meData: null as null | {
    serverNow?: string;
    schedule: unknown[];
    sessions: Array<{
      session: {
        id: string;
        date: Date;
        pairing: { subject: string };
      };
      status: string;
      feedback: { rating: number; body: string } | null;
    }>;
    sessionsMore: boolean;
    cards: Array<{
      id: string;
      color: "YELLOW" | "RED";
      reviewStatus: "PENDING" | "VALID" | "INVALID";
      reason: string;
      deadline: Date;
      hasExistingAppeal: boolean;
    }>;
    cardsMore: boolean;
    appeals: Array<{
      id: string;
      body: string;
      state: "PENDING" | "RESOLVED";
      decision: string | null;
    }>;
    appealsMore: boolean;
  },
  invalidateMe: vi.fn(),
  feedbackMutate: vi.fn(),
  feedbackOptions: null as null | {
    onSuccess?: () => unknown;
    onSettled?: () => void;
  },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      student: {
        me: { invalidate: mocks.invalidateMe },
      },
    }),
    student: {
      me: {
        useQuery: (input: { page?: number; cardsPage?: number; appealsPage?: number }) => {
          mocks.meInput.push(input);
          return {
            data: mocks.meData,
            error: null,
            isSuccess: mocks.meData !== null,
            isFetching: false,
            refetch: vi.fn(),
          };
        },
      },
      feedbackSettings: {
        useQuery: () => ({
          data: true,
          error: null,
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
      appeal: {
        useMutation: () => ({
          mutate: vi.fn(),
          isPending: false,
          error: null,
          reset: vi.fn(),
        }),
      },
      feedback: {
        useMutation: (opts: typeof mocks.feedbackOptions) => {
          mocks.feedbackOptions = opts;
          return {
            mutate: (payload: unknown) => {
              mocks.feedbackMutate(payload);
            },
            isPending: false,
            isSuccess: false,
            error: null,
            reset: vi.fn(),
          };
        },
      },
    },
  },
}));

vi.mock("./session-agenda", () => ({
  SessionAgenda: () => <div data-testid="session-agenda" />,
}));
vi.mock("./program-calendar", () => ({
  ProgramCalendarNotice: () => null,
}));
vi.mock("./school-calendar-notice", () => ({
  SchoolCalendarNotice: () => null,
}));
vi.mock("./room-allocation-status", () => ({
  RoomAllocationStatus: () => null,
}));

import { StudentPortal } from "./student-portal";

function makeSession(i: number, feedback: { rating: number; body: string } | null = null) {
  return {
    session: {
      id: `sess-${i}`,
      date: new Date("2026-10-10T00:00:00Z"),
      pairing: { subject: `Subject ${i}` },
    },
    status: "PRESENT",
    feedback,
  };
}

function makeCard(i: number) {
  return {
    id: `card-${i}`,
    color: "YELLOW" as const,
    reviewStatus: "VALID" as const,
    reason: `Card reason ${i}`,
    deadline: new Date("2099-01-01T00:00:00Z"),
    hasExistingAppeal: false,
  };
}

function makeAppeal(i: number) {
  return {
    id: `appeal-${i}`,
    body: `Appeal body ${i}`,
    state: "PENDING" as const,
    decision: null,
  };
}

describe("StudentPortal pagination, feedback invalidation, and appeal bounds (#1122)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    mocks.meInput = [];
    mocks.feedbackOptions = null;
    mocks.invalidateMe.mockResolvedValue(undefined);
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    });
  });

  afterEach(cleanup);

  it.each([
    ["en", en],
    ["zh", zh],
  ] as const)(
    "uses exact server *More flags with independent labeled pagers for sessions, cards, and appeals (%s)",
    (locale, catalog) => {
      // Exact-20 items with *More: false -> Next must stay DISABLED!
      mocks.meData = {
        schedule: [],
        sessions: Array.from({ length: 20 }, (_, i) => makeSession(i)),
        sessionsMore: false,
        cards: Array.from({ length: 20 }, (_, i) => makeCard(i)),
        cardsMore: true,
        appeals: Array.from({ length: 20 }, (_, i) => makeAppeal(i)),
        appealsMore: false,
      };
      const queryClient = createTestQueryClient();
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <NextIntlClientProvider locale={locale} timeZone="UTC" messages={catalog}>
            <StudentPortal view="all" viewScope={`scope-${locale}`} />
          </NextIntlClientProvider>
        </QueryClientProvider>,
      );

      const sessionsNav = screen.getByRole("navigation", {
        name: catalog.workflows.attendance,
      });
      const cardsNav = screen.getByRole("navigation", {
        name: catalog.workflows.cards,
      });
      const appealsNav = screen.getByRole("navigation", {
        name: catalog.workflows.appeals,
      });

      expect(
        within(sessionsNav).getByRole<HTMLButtonElement>("button", {
          name: catalog.workflows.next,
        }).disabled,
      ).toBe(true);
      expect(
        within(cardsNav).getByRole<HTMLButtonElement>("button", {
          name: catalog.workflows.next,
        }).disabled,
      ).toBe(false);
      expect(
        within(appealsNav).getByRole<HTMLButtonElement>("button", {
          name: catalog.workflows.next,
        }).disabled,
      ).toBe(true);

      // Advancing cardsPage updates ONLY cardsPage while leaving page and appealsPage at 0.
      fireEvent.click(
        within(cardsNav).getByRole("button", { name: catalog.workflows.next }),
      );
      expect(mocks.meInput.at(-1)).toEqual({
        page: 0,
        cardsPage: 1,
        appealsPage: 0,
      });

      // Enable sessionsMore and appealsMore -> advancing each updates only its own cursor.
      mocks.meData = {
        ...mocks.meData,
        sessionsMore: true,
        appealsMore: true,
      };
      rerender(
        <QueryClientProvider client={queryClient}>
          <NextIntlClientProvider locale={locale} timeZone="UTC" messages={catalog}>
            <StudentPortal view="all" viewScope={`scope-${locale}`} />
          </NextIntlClientProvider>
        </QueryClientProvider>,
      );
      fireEvent.click(
        within(appealsNav).getByRole("button", { name: catalog.workflows.next }),
      );
      expect(mocks.meInput.at(-1)).toEqual({
        page: 0,
        cardsPage: 1,
        appealsPage: 1,
      });
    },
  );

  it("invalidates utils.student.me on FeedbackForm success, syncs refreshed values, and enforces maxLength=2000 on card appeals", async () => {
    mocks.meData = {
      schedule: [],
      sessions: [makeSession(1, { rating: 3, body: "Initial feedback" })],
      sessionsMore: false,
      cards: [makeCard(1)],
      cardsMore: false,
      appeals: [],
      appealsMore: false,
    };
    const queryClient = createTestQueryClient();
    const ui = () => (
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
          <StudentPortal view="all" viewScope="feedback-test" />
        </NextIntlClientProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(ui());

    // Submit feedback -> triggers onSuccess -> invalidates utils.student.me!
    const bodyInput = screen.getByLabelText<HTMLTextAreaElement>(en.workflows.body);
    fireEvent.change(bodyInput, { target: { value: "Updated feedback" } });
    fireEvent.click(screen.getByRole("button", { name: en.workflows.save }));
    expect(mocks.feedbackMutate).toHaveBeenCalledWith({
      sessionId: "sess-1",
      rating: 3,
      body: "Updated feedback",
    });

    await act(async () => {
      await mocks.feedbackOptions?.onSuccess?.();
      mocks.feedbackOptions?.onSettled?.();
    });
    expect(mocks.invalidateMe).toHaveBeenCalledTimes(1);

    // After invalidation completes with refreshed initial data, clean form reflects server state.
    mocks.meData = {
      ...mocks.meData,
      sessions: [makeSession(1, { rating: 5, body: "Saved on server" })],
    };
    rerender(ui());
    expect(screen.getByLabelText<HTMLTextAreaElement>(en.workflows.body).value).toBe(
      "Saved on server",
    );

    // Open card appeal modal -> textarea enforces maxLength=2000.
    fireEvent.click(screen.getByRole("button", { name: en.workflows.appeal }));
    const dialog = screen.getByRole("dialog");
    const appealTextarea = within(dialog).getByRole<HTMLTextAreaElement>("textbox");
    expect(appealTextarea.maxLength).toBe(2000);
  });

  it("hides appeal deadlines on INVALID and already-appealed cards, shows elapsed copy, and gates appealability via serverNow (#1006)", () => {
    vi.useFakeTimers();
    let monotonic = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const serverNow = new Date("2026-10-01T08:00:00.000Z");
    // Skew browser wall clock 30 days ahead of serverNow.
    vi.setSystemTime(new Date("2026-11-01T08:00:00.000Z"));

    mocks.meData = {
      serverNow: serverNow.toISOString(),
      schedule: [],
      sessions: [],
      sessionsMore: false,
      cards: [
        {
          id: "card-invalid",
          color: "YELLOW",
          reviewStatus: "INVALID",
          reason: "Voided card",
          deadline: new Date("2026-09-01T00:00:00.000Z"),
          hasExistingAppeal: false,
        },
        {
          id: "card-appealed",
          color: "YELLOW",
          reviewStatus: "VALID",
          reason: "Already appealed card",
          deadline: new Date("2026-09-02T00:00:00.000Z"),
          hasExistingAppeal: true,
        },
        {
          id: "card-expired",
          color: "RED",
          reviewStatus: "VALID",
          reason: "Expired window card",
          deadline: new Date("2026-09-25T15:59:59.000Z"),
          hasExistingAppeal: false,
        },
        {
          id: "card-active",
          color: "YELLOW",
          reviewStatus: "PENDING",
          reason: "Active in-window card",
          deadline: new Date(serverNow.getTime() + 5_000),
          hasExistingAppeal: false,
        },
      ],
      cardsMore: false,
      appeals: [],
      appealsMore: false,
    };

    const queryClient = createTestQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
          <StudentPortal view="support" viewScope="deadline-test" />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );

    const invalidCard = screen.getByText("Voided card").parentElement!;
    expect(invalidCard.textContent).not.toContain(en.workflows.deadline);
    expect(within(invalidCard).queryByRole("button", { name: en.workflows.appeal })).toBeNull();

    const appealedCard = screen.getByText("Already appealed card").parentElement!;
    expect(appealedCard.textContent).not.toContain(en.workflows.deadline);
    expect(
      within(appealedCard).getByRole<HTMLButtonElement>("button", {
        name: en.workflows.appeal,
      }).disabled,
    ).toBe(true);

    const expiredCard = screen.getByText("Expired window card").parentElement!;
    expect(expiredCard.textContent).toContain("Appeal deadline passed");
    expect(
      within(expiredCard).getByRole<HTMLButtonElement>("button", {
        name: en.workflows.appeal,
      }).disabled,
    ).toBe(true);

    // Skewed browser clock must NOT disable an appeal that is still open per serverNow.
    const activeCard = screen.getByText("Active in-window card").parentElement!;
    expect(activeCard.textContent).toContain(`${en.workflows.deadline}:`);
    expect(
      within(activeCard).getByRole<HTMLButtonElement>("button", {
        name: en.workflows.appeal,
      }).disabled,
    ).toBe(false);

    // Exact inclusive boundary: at deadline (5_000 ms), Appeal is still enabled; +1 ms disables and flips copy.
    monotonic += 5_000;
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(
      within(activeCard).getByRole<HTMLButtonElement>("button", {
        name: en.workflows.appeal,
      }).disabled,
    ).toBe(false);

    // Open the appeal modal right before expiry, then advance +1 ms -> modal Submit disables and shows notice.
    fireEvent.click(
      within(activeCard).getByRole("button", { name: en.workflows.appeal }),
    );
    const modal = screen.getByRole("dialog");
    expect(
      within(modal).getByRole<HTMLButtonElement>("button", {
        name: en.workflows.submit,
      }).disabled,
    ).toBe(false);

    monotonic += 1;
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(
      within(modal).getByRole<HTMLButtonElement>("button", {
        name: en.workflows.submit,
      }).disabled,
    ).toBe(true);
    expect(modal.textContent).toContain("Appeal deadline passed");
    expect(activeCard.textContent).toContain("Appeal deadline passed");
    expect(
      within(activeCard).getByRole<HTMLButtonElement>("button", {
        name: en.workflows.appeal,
      }).disabled,
    ).toBe(true);

    vi.useRealTimers();
    vi.restoreAllMocks();
  });
});

/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import type { SetPeriodEndDateInput } from "~/lib/period-end-date";
import { ProgramWriteAdmissionProvider } from "./program-write-admission";
import { ProgramTermEndDateSettings } from "./program-term-end-date-settings";
import { NotificationViewport } from "./ui/top-toast";

type SaveResult = {
  termId: string;
  endDate: string | null;
  staleRequestsClosed: number;
  futureScheduledAfterEndDate: number;
};

type SettingsState = {
  canEdit: boolean;
  canApply: boolean;
  termId: string;
  periodName: string;
  schoolYear: string;
  quarter: string;
  quarterSystemEnabled: boolean;
  startDate: string | null;
  endDate: string | null;
  timeZone: string;
  scheduledRefreshExecuteAt: Date | null;
  scheduledRefreshDate: string | null;
};

const state = vi.hoisted(() => {
  const data: SettingsState = {
    canEdit: true,
    canApply: true,
    termId: "term-q1",
    periodName: "26-27 Q1",
    schoolYear: "26-27",
    quarter: "Q1",
    quarterSystemEnabled: true,
    startDate: "2026-09-01",
    endDate: "2027-01-10",
    timeZone: "Asia/Shanghai",
    scheduledRefreshExecuteAt: null,
    scheduledRefreshDate: null,
  };
  return {
    data,
  queryError: null as { message: string; data?: { code?: string } } | null,
  isFetching: false,
  mutationPending: false,
  mutationError: null as {
    message: string;
    data?: { code?: string; approvalId?: string };
  } | null,
  mutationReset: vi.fn(),
  mutate: vi.fn(),
  onSuccess: undefined as
    | ((result: SaveResult) => Promise<void> | void)
    | undefined,
  refetch: vi.fn().mockResolvedValue({ isSuccess: true }),
  invalidateEndDate: vi.fn().mockResolvedValue(undefined),
  invalidateCurrentPeriod: vi.fn().mockResolvedValue(undefined),
  invalidateAgenda: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      program: {
        periodEndDateSettings: { invalidate: state.invalidateEndDate },
      },
      admin: {
        currentPeriod: { invalidate: state.invalidateCurrentPeriod },
      },
      sessionPlanning: {
        agenda: { invalidate: state.invalidateAgenda },
      },
    }),
    program: {
      periodEndDateSettings: {
        useQuery: () => ({
          data: state.data,
          error: state.queryError,
          isSuccess: state.queryError === null,
          isFetching: state.isFetching,
          refetch: state.refetch,
        }),
      },
      setPeriodEndDate: {
        useMutation: (opts?: {
          onSuccess?: (result: SaveResult) => Promise<void> | void;
        }) => {
          state.onSuccess = opts?.onSuccess;
          return {
            mutate: (input: SetPeriodEndDateInput) => {
              state.mutate(input);
            },
            isPending: state.mutationPending,
            error: state.mutationError,
            reset: state.mutationReset,
          };
        },
      },
    },
  },
}));

function renderSettings(locale: "en" | "zh" = "en", withViewport = false) {
  const messages = locale === "zh" ? zh : en;
  return render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      {withViewport && <NotificationViewport />}
      <ProgramWriteAdmissionProvider allowed>
        <ProgramTermEndDateSettings />
      </ProgramWriteAdmissionProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  state.data = {
    canEdit: true,
    canApply: true,
    termId: "term-q1",
    periodName: "26-27 Q1",
    schoolYear: "26-27",
    quarter: "Q1",
    quarterSystemEnabled: true,
    startDate: "2026-09-01",
    endDate: "2027-01-10",
    timeZone: "Asia/Shanghai",
    scheduledRefreshExecuteAt: null,
    scheduledRefreshDate: null,
  };
  state.queryError = null;
  state.isFetching = false;
  state.mutationPending = false;
  state.mutationError = null;
  state.mutate.mockReset();
  state.mutationReset.mockReset();
  state.refetch.mockClear();
  state.invalidateEndDate.mockClear();
  state.invalidateCurrentPeriod.mockClear();
  state.invalidateAgenda.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("ProgramTermEndDateSettings", () => {
  it("renders the active quarter end date independently and submits exact CAS fields", async () => {
    renderSettings("en", true);

    expect(screen.getByText(en.programEndDate.title)).toBeTruthy();
    expect(screen.getByText("Ends 2027-01-10")).toBeTruthy();

    const dateInput = screen.getByLabelText<HTMLInputElement>(
      en.programEndDate.dateLabel,
    );
    expect(dateInput.value).toBe("2027-01-10");
    expect(dateInput.min).toBe("2026-09-01");

    fireEvent.change(dateInput, { target: { value: "2027-01-24" } });
    fireEvent.click(
      screen.getByRole("button", { name: en.programEndDate.save }),
    );

    expect(state.mutate).toHaveBeenCalledWith({
      expectedTermId: "term-q1",
      expectedEndDate: "2027-01-10",
      endDate: "2027-01-24",
    });

    await act(async () => {
      await state.onSuccess?.({
        termId: "term-q1",
        endDate: "2027-01-24",
        staleRequestsClosed: 2,
        futureScheduledAfterEndDate: 1,
      });
    });

    expect(state.invalidateEndDate).toHaveBeenCalled();
    expect(state.invalidateCurrentPeriod).toHaveBeenCalled();
    expect(state.invalidateAgenda).toHaveBeenCalled();
    expect(screen.getByText("Ends 2027-01-24")).toBeTruthy();
    expect(
      screen.getByText(/1 previously published session\(s\) are still scheduled/),
    ).toBeTruthy();

    // Dismissing the transient success toast must keep the persistent warning visible.
    const dismissBtn = screen.getByRole("button", {
      name: "Dismiss notification",
    });
    fireEvent.click(dismissBtn);
    expect(
      screen.getByText(/1 previously published session\(s\) are still scheduled/),
    ).toBeTruthy();
  });

  it("blocks dates earlier than the period start date with inline validation", () => {
    renderSettings("en");

    const dateInput = screen.getByLabelText(en.programEndDate.dateLabel);
    fireEvent.change(dateInput, { target: { value: "2026-08-15" } });
    fireEvent.click(
      screen.getByRole("button", { name: en.programEndDate.save }),
    );

    expect(state.mutate).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        "End date must be on or after the period start date (2026-09-01).",
      ),
    ).toBeTruthy();
  });

  it("supports clearing the end date and displays semester labels when Quarter System is off", () => {
    state.data.quarterSystemEnabled = false;
    state.data.periodName = "26-27 S1";
    renderSettings("en");

    expect(screen.getByText(en.programEndDate.semesterTitle)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: en.programEndDate.clear }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.programEndDate.save }),
    );

    expect(state.mutate).toHaveBeenCalledWith({
      expectedTermId: "term-q1",
      expectedEndDate: "2027-01-10",
      endDate: null,
    });
  });

  it("shows Coordinator proposal mode, scheduled refresh independence note, and CONFLICT reload", async () => {
    state.data.canApply = false;
    state.data.scheduledRefreshExecuteAt = new Date("2027-01-30T08:00:00Z");
    state.data.scheduledRefreshDate = "2027-01-30";
    state.mutationError = {
      message: "The quarter end date changed. Reload before saving.",
      data: { code: "CONFLICT" },
    };

    renderSettings("en");

    expect(screen.getByText(en.approvals.sensitiveHelp)).toBeTruthy();
    expect(
      screen.getByText(/That refresh and this end date work independently/),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.approvals.requestAdmin }),
    ).toBeTruthy();

    const reloadBtn = screen.getByRole("button", {
      name: en.profilePolicy.reload,
    });
    await act(async () => {
      fireEvent.click(reloadBtn);
    });
    expect(state.refetch).toHaveBeenCalled();
  });

  it("renders QueuedApprovalNotice when a Coordinator proposal is queued", () => {
    state.data.canApply = false;
    state.mutationError = {
      message: "Approval required.",
      data: { code: "PRECONDITION_FAILED", approvalId: "apr-end-date-1" },
    };

    renderSettings("en");
    expect(screen.getByText(en.approvals.queuedBody)).toBeTruthy();
  });
});

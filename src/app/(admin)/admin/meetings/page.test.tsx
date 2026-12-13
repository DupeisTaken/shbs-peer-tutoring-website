/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../../../messages/en.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import MeetingsPage from "./page";
import { SessionViewProvider } from "~/app/_components/session-view-state";
import { viewStateKey } from "~/lib/session-view-state";
import * as programTime from "~/lib/program-time";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";

const state = vi.hoisted(() => ({
  quarters: true,
  history: false,
  outside: false,
  periodsRead: vi.fn<(input: { period: string }) => void>(),
  save: vi.fn(),
  readError: null as null | { message: string; data?: { code?: string } },
  readRefetch: vi.fn(),
  reset: vi.fn(),
  pending: false,
  error: null as null | { message: string; data: { approvalId: string } },
  attendances: [] as {
    tutorId: string;
    status: string;
    excusedAt: Date | null;
    reason: string | null;
    tutor: { englishName: string };
  }[],
  extraTutors: [] as {
    id: string;
    englishName: string;
    status: string;
    user?: { createdAt?: Date | string | null } | null;
  }[],
  terms: [
    {
      id: "term-q4",
      schoolYear: "25-26",
      quarter: "Q4",
      name: "25-26 Q4",
      active: false,
      startDate: new Date("2026-04-01T00:00:00Z"),
      endDate: new Date("2026-06-30T00:00:00Z"),
      createdAt: new Date("2026-04-01T00:00:00Z"),
    },
    {
      id: "term-q1",
      schoolYear: "26-27",
      quarter: "Q1",
      name: "26-27 Q1",
      active: true,
      startDate: new Date("2026-09-01T00:00:00Z"),
      endDate: new Date("2026-11-30T00:00:00Z"),
      createdAt: new Date("2026-09-01T00:00:00Z"),
    },
  ],
  createMeeting: vi.fn(),
  deleteMeeting: vi.fn(),
  longName: "AlexandraMontgomeryWellingtonSyntheticTutor",
  refresh: vi.fn<() => Promise<void>>(),
  invalidateMeetingPeriods: vi.fn<() => Promise<void>>(),
  invalidatePeriodSummary: vi.fn<() => Promise<void>>(),
  invalidateMyMeetings: vi.fn<() => Promise<void>>(),
  invalidateMeetingRecords: vi.fn<() => Promise<void>>(),
  invalidateTutorMeetingPeriods: vi.fn<() => Promise<void>>(),
  invalidatePersonalMeetings: vi.fn<() => Promise<void>>(),
  invalidatePersonalMeetingDetail: vi.fn<() => Promise<void>>(),
  completion: undefined as undefined | (() => Promise<void>),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        meetings: { invalidate: state.refresh },
        meetingPeriods: { invalidate: state.invalidateMeetingPeriods },
        periodSummary: { invalidate: state.invalidatePeriodSummary },
      },
      tutor: {
        myMeetings: { invalidate: state.invalidateMyMeetings },
        meetingRecords: { invalidate: state.invalidateMeetingRecords },
        meetingPeriods: { invalidate: state.invalidateTutorMeetingPeriods },
      },
      personalSchedule: {
        meetings: { invalidate: state.invalidatePersonalMeetings },
        meetingDetail: { invalidate: state.invalidatePersonalMeetingDetail },
      },
    }),
    admin: {
      meetingPeriods: {
        useQuery: () => ({
          data: {
            quarters: state.quarters,
            current: state.quarters
              ? { key: "26-27:Q1", label: "2026–27 Q1" }
              : { key: "26-27:S1", label: "2026–27 S1" },
            outsideUpcoming: state.outside ? 1 : 0,
            history: state.history
              ? [{ key: "25-26:Q4", label: "2025–26 Q4", count: 2 }]
              : [],
            terms: state.terms,
          },
        }),
      },
      meetings: {
        useQuery: (input: { period: string }) => {
          state.periodsRead(input);
          return {
            error: state.readError,
            isSuccess: !state.readError,
            isFetching: false,
            refetch: state.readRefetch,
            data: [
              {
                id: "meeting",
                title:
                  input.period === "26-27:Q1"
                    ? "Synthetic briefing"
                    : "Historical briefing",
                date: new Date("2026-09-29T04:00:00Z"),
                attendances: state.attendances,
              },
              {
                id: "other",
                title: "Other briefing",
                date: new Date("2026-10-02T04:00:00Z"),
                attendances: [],
              },
            ],
          };
        },
      },
      tutors: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          refetch: vi.fn(),
          data: [
            { id: "active", englishName: state.longName, status: "ACTIVE" },
            { id: "past", englishName: "Past Tutor", status: "ARCHIVED" },
            {
              id: "recorded-past",
              englishName: "Recorded Graduate",
              status: "GRADUATED",
            },
            ...state.extraTutors,
          ],
        }),
      },
      createMeeting: {
        useMutation: (options?: {
          onSuccess?: (created?: { title?: string }) => Promise<void> | void;
        }) => ({
          mutate: (input: { title?: string }) => {
            state.createMeeting(input);
            void options?.onSuccess?.({ title: input.title });
          },
        }),
      },
      deleteMeeting: {
        useMutation: () => ({
          mutate: state.deleteMeeting,
          mutateAsync: async (input: unknown) => {
            state.deleteMeeting(input);
            return { ok: true };
          },
        }),
      },
      recordMeetingAttendance: {
        useMutation: (options?: { onSuccess?: () => Promise<void> }) => ({
          mutate: (input: unknown) => {
            state.save(input);
            state.completion = options?.onSuccess;
          },
          mutateAsync: async (input: unknown) => {
            state.save(input);
            if (state.error)
              throw Object.assign(new Error(state.error.message), state.error);
            await options?.onSuccess?.();
            return undefined;
          },
          reset: state.reset,
          isPending: state.pending,
          error: state.error,
        }),
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  state.quarters = true;
  state.history = false;
  state.outside = false;
  sessionStorage.clear();
  state.readError = null;
  state.attendances = [];
  state.extraTutors = [];
  state.pending = false;
  state.error = null;
  state.refresh.mockResolvedValue(undefined);
  for (const spy of [
    state.invalidateMeetingPeriods,
    state.invalidatePeriodSummary,
    state.invalidateMyMeetings,
    state.invalidateMeetingRecords,
    state.invalidateTutorMeetingPeriods,
    state.invalidatePersonalMeetings,
    state.invalidatePersonalMeetingDetail,
  ]) {
    spy.mockResolvedValue(undefined);
  }
  state.completion = undefined;
});

it("loads history on demand and retains its attendance draft across quarter collapse", async () => {
  state.history = true;
  mount();
  expect(
    state.periodsRead.mock.calls.every(
      ([input]) => input.period === "26-27:Q1",
    ),
  ).toBe(true);
  const toggle = async (summary: HTMLElement, open: boolean) => {
    const details = summary.closest("details")!;
    await act(async () => {
      details.open = open;
      fireEvent(details, new Event("toggle"));
    });
  };
  fireEvent.click(
    screen.getByRole("button", { name: messages.meetingPeriods.history }),
  );
  expect(
    screen.queryByRole("button", { name: /^Historical briefing/ }),
  ).toBeNull();
  const quarter = screen.getByText("2025–26 Q4 · 2 meetings");
  await toggle(quarter, true);
  const region = quarter.closest("details")!;
  fireEvent.click(
    within(region).getByRole("button", { name: /^Historical briefing/ }),
  );
  const choose = () =>
    within(region).getByRole("group", {
      name: `Attendance for ${state.longName}`,
    });
  fireEvent.click(
    within(choose()).getByRole("button", {
      name: messages.admin.meetings.status.unexcusedAbsent,
    }),
  );
  await toggle(quarter, false);
  await toggle(quarter, true);
  expect(
    within(choose())
      .getByRole("button", {
        name: messages.admin.meetings.status.unexcusedAbsent,
      })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(state.save).not.toHaveBeenCalled();
  expect(
    within(region).queryByLabelText(messages.admin.meetings.titlePlaceholder),
  ).toBeNull();
});

it("keeps the supplemental upcoming overview read-only while its owning history remains editable", async () => {
  state.history = true;
  state.outside = true;
  mount();
  const outside = screen.getByRole("region", {
    name: messages.meetingPeriods.outside,
  });
  expect(
    within(outside).queryByRole("button", {
      name: messages.admin.meetings.delete,
    }),
  ).toBeNull();
  fireEvent.click(
    within(outside).getByRole("button", { name: /^Historical briefing/ }),
  );
  expect(
    within(outside).queryByRole("button", {
      name: messages.admin.meetings.saveAttendance,
    }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.meetingPeriods.history }),
  );
  const details = screen
    .getByText("2025–26 Q4 · 2 meetings")
    .closest("details")!;
  await act(async () => {
    details.open = true;
    fireEvent(details, new Event("toggle"));
  });
  fireEvent.click(
    within(details).getByRole("button", { name: /^Historical briefing/ }),
  );
  expect(
    within(details).getByRole("button", {
      name: messages.admin.meetings.saveAttendance,
    }),
  ).toBeTruthy();
  expect(state.save).not.toHaveBeenCalled();
});
afterEach(cleanup);
function mount(readOnly = false) {
  render(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <ReadOnlyProvider value={readOnly}>
        <MeetingsPage />
      </ReadOnlyProvider>
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: /^Synthetic briefing ·/ }),
  );
}

it("keeps long-name choices reachable with mobile touch targets and persists the selected status", () => {
  mount();
  const group = screen.getByRole("group", {
    name: `Attendance for ${state.longName}`,
  });
  const row = group.parentElement!;
  // DOM checks guard responsive intent; running-browser dimensions are verified separately.
  expect(row.classList.contains("min-w-0")).toBe(true);
  expect(row.classList.contains("flex-col")).toBe(true);
  expect(group.classList.contains("flex-wrap")).toBe(true);
  for (const button of within(group).getAllByRole("button")) {
    expect(button.classList.contains("control-compact")).toBe(true);
    expect(button.classList.contains("whitespace-nowrap")).toBe(false);
  }
  const absent = within(group).getByRole("button", {
    name: "Unexcused Absent",
  });
  fireEvent.click(absent);
  expect(absent.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.meetings.saveAttendance,
    }),
  );
  expect(state.save).toHaveBeenCalledWith({
    meetingId: "meeting",
    entries: [{ tutorId: "active", status: "UNEXCUSED_ABSENT" }],
  });
  expect(screen.queryByText("Past Tutor")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show past tutors" }));
  expect(screen.getByText("Past Tutor")).toBeTruthy();
});

it("retains separate attendance drafts when selecting another meeting or collapsing", () => {
  mount();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.meetings.status.present,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: /^Other briefing ·/ }));
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.meetings.status.unexcusedAbsent,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: /^Synthetic briefing ·/ }),
  );
  expect(
    screen
      .getByRole("button", { name: messages.admin.meetings.status.present })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.click(
    screen.getByRole("button", { name: /^Synthetic briefing ·/ }),
  );
  expect(
    screen.queryByRole("button", {
      name: messages.admin.meetings.saveAttendance,
    }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: /^Synthetic briefing ·/ }),
  );
  expect(
    screen
      .getByRole("button", { name: messages.admin.meetings.status.present })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: /^Other briefing ·/ }));
  expect(
    screen
      .getByRole("button", {
        name: messages.admin.meetings.status.unexcusedAbsent,
      })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(state.save).not.toHaveBeenCalled();
});

it("retains accepted attendance after failed synchronization and retries reads only", async () => {
  state.refresh.mockRejectedValue(new Error("Refresh failed"));
  mount();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.meetings.status.present,
    }),
  );
  const save = screen.getByRole("button", {
    name: messages.admin.meetings.saveAttendance,
  });
  fireEvent.click(save);
  fireEvent.click(save);
  expect(state.save).toHaveBeenCalledOnce();
  await act(async () => {
    await state.completion?.();
  });
  fireEvent.click(screen.getByRole("button", { name: /^Other briefing ·/ }));
  fireEvent.click(
    screen.getByRole("button", { name: /^Synthetic briefing ·/ }),
  );
  expect(save.matches(":disabled")).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain(
    "Attendance was saved",
  );
  state.refresh.mockResolvedValue(undefined);
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.uiPatterns.retry }),
    );
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(state.save).toHaveBeenCalledOnce();
});

it("retains a failed-sync attendance controller through regrouping and blocks reload during recovery", async () => {
  state.refresh.mockRejectedValue(new Error("Refresh failed"));
  const view = render(sessionMeetingPage());
  fireEvent.click(screen.getByRole("button", { name: /^Synthetic briefing ·/ }));
  const present = screen.getByRole("button", { name: messages.admin.meetings.status.present });
  fireEvent.click(present);
  fireEvent.click(screen.getByRole("button", { name: messages.admin.meetings.saveAttendance }));
  await act(async () => { await state.completion?.(); });
  state.quarters = false;
  view.rerender(sessionMeetingPage());
  expect(screen.getByRole("button", { name: messages.admin.meetings.status.present })).toBe(present);
  expect(present.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("alert").textContent).toContain("Attendance was saved");
  expect(screen.queryByLabelText(messages.admin.meetings.titlePlaceholder)).toBeNull();
  let finishRefresh: (() => void) | undefined;
  state.refresh.mockImplementation(() => new Promise<void>((resolve) => { finishRefresh = resolve; }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: messages.uiPatterns.retry }));
  });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: messages.meetingPeriods.reload }).disabled).toBe(true);
  await act(async () => { finishRefresh?.(); });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: messages.meetingPeriods.reload }).disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(state.save).toHaveBeenCalledOnce();
});

it("keeps the responsive attendance choices read-only for viewers", () => {
  mount(true);
  const group = screen.getByRole("group", {
    name: `Attendance for ${state.longName}`,
  });
  for (const button of within(group).getAllByRole<HTMLButtonElement>("button"))
    expect(button.disabled).toBe(true);
  expect(
    screen.queryByRole("button", {
      name: messages.admin.meetings.saveAttendance,
    }),
  ).toBeNull();
});

it("retains past tutors with attendance while hiding only unrecorded past tutors", () => {
  state.attendances = [
    {
      tutorId: "recorded-past",
      status: "PRESENT",
      excusedAt: null,
      reason: null,
      tutor: { englishName: "Recorded Graduate" },
    },
  ];
  mount();
  const editor = screen.getByRole("button", {
    name: messages.pastTutors.show,
  }).parentElement!;
  expect(within(editor).getByText("Recorded Graduate")).toBeTruthy();
  expect(within(editor).queryByText("Past Tutor")).toBeNull();
  expect(
    within(editor).queryByRole("group", { name: /Recorded Graduate/ }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.pastTutors.show }),
  );
  expect(within(editor).getByText("Past Tutor")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: messages.pastTutors.hide }),
  );
  expect(within(editor).getByText("Recorded Graduate")).toBeTruthy();
  expect(within(editor).queryByText("Past Tutor")).toBeNull();
  expect(state.save).not.toHaveBeenCalled();
});

it("keeps an unsaved active-tutor choice through past-tutor reveal and hide", () => {
  mount();
  const group = screen.getByRole("group", {
    name: `Attendance for ${state.longName}`,
  });
  const present = within(group).getByRole("button", {
    name: messages.admin.meetings.status.present,
  });
  fireEvent.click(present);
  fireEvent.click(
    screen.getByRole("button", { name: messages.pastTutors.show }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.pastTutors.hide }),
  );
  expect(
    screen.getByRole("group", { name: `Attendance for ${state.longName}` }),
  ).toBe(group);
  expect(present.getAttribute("aria-pressed")).toBe("true");
  expect(state.save).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.meetings.saveAttendance,
    }),
  );
  expect(state.save).toHaveBeenCalledWith({
    meetingId: "meeting",
    entries: [{ tutorId: "active", status: "PRESENT" }],
  });
});

it("keeps all past tutors in the summary independently of the editor visibility toggle", () => {
  mount();
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.summary.show }),
  );
  const summary = screen.getByRole("region", {
    name: messages.admin.meetings.summary.show,
  });
  expect(within(summary).getByText("Past Tutor")).toBeTruthy();
  expect(within(summary).getByText("Recorded Graduate")).toBeTruthy();
  const editor = screen.getByRole("button", {
    name: messages.pastTutors.show,
  }).parentElement!;
  expect(within(editor).queryByText("Past Tutor")).toBeNull();
});

it.each(["stats", "summary"] as const)(
  "opens the %s tutor reader on demand with header Close and retained attendance evidence",
  (entryPoint) => {
    const reason =
      "Recorded medical appointment; retain this historical reason";
    state.attendances = [
      {
        tutorId: "recorded-past",
        status: "EXCUSED_ABSENT",
        excusedAt: new Date("2026-09-28T04:00:00Z"),
        reason,
        tutor: { englishName: "Recorded Graduate" },
      },
    ];
    render(sessionMeetingPage());
    if (entryPoint === "summary") {
      fireEvent.click(
        screen.getByRole("button", {
          name: messages.admin.meetings.summary.show,
        }),
      );
    }
    const table = screen.getByRole("table", {
      name:
        entryPoint === "stats"
          ? messages.admin.meetings.stats.title
          : messages.admin.meetings.summary.show,
    });
    const row = within(table).getByText("Recorded Graduate").closest("tr")!;
    expect(within(row).getByText(messages.admin.summary.inactive)).toBeTruthy();
    // Zero totals and missing evidence keep their meaning after the presentation migration.
    const tdCells = [...row.querySelectorAll("td")];
    if (entryPoint === "stats") {
      expect(tdCells.slice(1, 4).map((cell) => cell.textContent)).toEqual([
        "0",
        "1",
        "0",
      ]);
    } else {
      expect(
        tdCells
          .slice(0, 2)
          .map(
            (cell) =>
              cell.querySelector('[aria-hidden="true"]')?.textContent ?? "",
          ),
      ).toEqual(["EA", "·"]);
      expect(
        tdCells
          .slice(0, 2)
          .map((cell) => cell.querySelector(".sr-only")?.textContent ?? ""),
      ).toEqual([
        messages.admin.meetings.status.excusedAbsent,
        messages.auditEventDetails.notRecorded,
      ]);
    }
    expect(screen.queryByText(reason, { exact: false })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    const trigger = within(row).getByRole("button", {
      name: `${messages.tablePatterns.details}: Recorded Graduate`,
    });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Recorded Graduate" });
    const close = within(dialog).getByRole("button", {
      name: messages.accountProfile.close,
    });
    // The same header owns the title and the first focused Close control.
    expect(
      within(close.parentElement!).getByRole("heading", {
        name: "Recorded Graduate",
      }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(close);
    const recorded = within(dialog)
      .getByRole("heading", {
        name: "Synthetic briefing",
      })
      .closest("li")!;
    expect(
      within(recorded).getByText(messages.admin.meetings.status.excusedAbsent),
    ).toBeTruthy();
    expect(within(recorded).getByText(reason, { exact: false })).toBeTruthy();
    const missing = within(dialog)
      .getByRole("heading", {
        name: "Other briefing",
      })
      .closest("li")!;
    expect(within(missing).getByText("—")).toBeTruthy();
    expect(
      within(missing).queryByText(
        messages.admin.meetings.status.unexcusedAbsent,
      ),
    ).toBeNull();
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(reason, { exact: false })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(
      within(
        screen.getByRole("dialog", { name: "Recorded Graduate" }),
      ).getByText(reason, { exact: false }),
    ).toBeTruthy();
    expect(state.save).not.toHaveBeenCalled();
  },
);

it("keeps an unrecorded past tutor available in summary details without inventing absence evidence", () => {
  render(sessionMeetingPage());
  expect(screen.getByText(messages.admin.meetings.stats.empty)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.meetings.summary.show,
    }),
  );
  const summary = screen.getByRole("table", {
    name: messages.admin.meetings.summary.show,
  });
  const row = within(summary).getByText("Past Tutor").closest("tr")!;
  expect(
    within(row).getAllByTitle(messages.auditEventDetails.notRecorded),
  ).toHaveLength(2);
  expect(
    within(row).getAllByText(messages.auditEventDetails.notRecorded),
  ).toHaveLength(2);
  fireEvent.click(
    within(row).getByRole("button", {
      name: `${messages.tablePatterns.details}: Past Tutor`,
    }),
  );
  const dialog = screen.getByRole("dialog", { name: "Past Tutor" });
  expect(within(dialog).getAllByText("—")).toHaveLength(2);
  expect(
    within(dialog).queryByText(messages.admin.meetings.status.unexcusedAbsent),
  ).toBeNull();
  fireEvent.click(
    within(dialog).getByRole("button", { name: messages.accountProfile.close }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(state.save).not.toHaveBeenCalled();
});

it("identifies a recorded attendance correction and keeps queued changes out of saved state", async () => {
  let clockNow = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clockNow);
  try {
    state.attendances = [
      {
        tutorId: "active",
        status: "PRESENT",
        excusedAt: null,
        reason: null,
        tutor: { englishName: state.longName },
      },
    ];
    state.error = { message: "Queued", data: { approvalId: "request-1" } };
    mount();
    fireEvent.click(
      within(
        screen.getByRole("group", { name: new RegExp(state.longName) }),
      ).getByRole("button", {
        name: messages.admin.meetings.status.unexcusedAbsent,
      }),
    );
    expect(
      screen.getByText(messages.admin.interventions.staffMeetingOverrideWarning),
    ).toBeTruthy();
    expect(screen.getByText(messages.approvals.reversalHelp)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.admin.meetings.correctAttendance,
      }),
    );
    const dialog = screen.getByRole("dialog");
    expect(state.save).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "Verified late arrival" },
    });
    clockNow += INTERVENTION_REVIEW_DELAY_MS;
    fireEvent.focus(window);
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", {
          name: messages.admin.meetings.correctAttendance,
        }),
      );
    });
    expect(state.save).toHaveBeenCalledWith({
      meetingId: "meeting",
      entries: [{ tutorId: "active", status: "UNEXCUSED_ABSENT" }],
      reason: "Verified late arrival",
    });
    expect(
      within(dialog).getByText(messages.actionReview.queued),
    ).toBeTruthy();
    expect(screen.queryByText(messages.admin.meetings.saved)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});

const sessionMeetingPage = () => (
  <NextIntlClientProvider
    locale="en"
    messages={messages}
    timeZone="Asia/Shanghai"
  >
    <SessionViewProvider identity="head" pathname="/admin/meetings" verified>
      <ReadOnlyProvider value={false}>
        <MeetingsPage />
      </ReadOnlyProvider>
    </SessionViewProvider>
  </NextIntlClientProvider>
);
it("restores summary and visibility but starts meeting fields and attendance editors fresh", () => {
  const view = render(sessionMeetingPage());
  fireEvent.click(
    screen.getByRole("button", { name: /^Synthetic briefing ·/ }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.summary.show }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.pastTutors.show }),
  );
  fireEvent.change(
    screen.getByLabelText(messages.admin.meetings.titlePlaceholder),
    { target: { value: "unsaved meeting" } },
  );
  view.unmount();
  render(sessionMeetingPage());
  expect(
    screen.getByRole("button", { name: messages.admin.meetings.summary.hide }),
  ).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLInputElement>(
      messages.admin.meetings.titlePlaceholder,
    ).value,
  ).toBe("");
  expect(
    screen.queryByRole("group", { name: `Attendance for ${state.longName}` }),
  ).toBeNull();
  expect(
    JSON.parse(
      sessionStorage.getItem(
        viewStateKey(
          "head",
          "/admin/meetings",
          "meeting-panels-v1",
          "26-27:Q1",
        ),
      )!,
    ),
  ).toEqual({ showPast: true, showSummary: true });
  fireEvent.click(
    screen.getByRole("button", { name: /^Synthetic briefing ·/ }),
  );
  expect(
    screen.getByRole("button", { name: messages.pastTutors.hide }),
  ).toBeTruthy();
  expect(JSON.stringify(sessionStorage)).not.toContain("unsaved meeting");
  expect(state.save).not.toHaveBeenCalled();
});
it("clears meeting view choices and conceals cached attendance through failed read recovery", () => {
  const view = render(sessionMeetingPage());
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.summary.show }),
  );
  state.readError = { message: "Denied", data: { code: "FORBIDDEN" } };
  view.rerender(sessionMeetingPage());
  expect(
    screen.queryByRole("button", { name: /^Synthetic briefing ·/ }),
  ).toBeNull();
  expect(
    sessionStorage.getItem(
      viewStateKey("head", "/admin/meetings", "meeting-panels-v1", "26-27:Q1"),
    ),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.uiPatterns.retry }),
  );
  expect(state.readRefetch).toHaveBeenCalledOnce();
  state.readError = { message: "Network failure" };
  view.rerender(sessionMeetingPage());
  expect(
    screen.queryByRole("button", { name: /^Synthetic briefing ·/ }),
  ).toBeNull();
  state.readError = null;
  view.rerender(sessionMeetingPage());
  expect(
    screen.getByRole("button", { name: messages.admin.meetings.summary.show }),
  ).toBeTruthy();
  expect(state.save).not.toHaveBeenCalled();
});

it("omits unchanged read-only self-excused tutors when saving attendance for another tutor", () => {
  state.extraTutors = [
    { id: "excused-active", englishName: "Excused Active Tutor", status: "ACTIVE" },
  ];
  state.attendances = [
    {
      tutorId: "excused-active",
      status: "EXCUSED_ABSENT",
      excusedAt: new Date("2026-09-28T04:00:00Z"),
      reason: "Medical appointment",
      tutor: { englishName: "Excused Active Tutor" },
    },
  ];
  render(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <ReadOnlyProvider value={false}>
        <MeetingsPage />
      </ReadOnlyProvider>
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: /^Synthetic briefing ·/ }),
  );
  const group = screen.getByRole("group", {
    name: `Attendance for ${state.longName}`,
  });
  fireEvent.click(
    within(group).getByRole("button", {
      name: messages.admin.meetings.status.present,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.saveAttendance }),
  );
  expect(state.save).toHaveBeenCalledWith({
    meetingId: "meeting",
    entries: [{ tutorId: "active", status: "PRESENT" }],
  });
});

it("previews the auto-sorted quarter from the top-level Add Meeting form when the date changes", () => {
  render(sessionMeetingPage());
  const dateInput = screen.getByLabelText<HTMLInputElement>(
    messages.uiPatterns.meetingDate,
  );
  fireEvent.change(dateInput, { target: { value: "2026-05-15" } });
  expect(screen.getByText("Sorted into 2025–26 Q4")).toBeTruthy();

  fireEvent.change(dateInput, { target: { value: "2026-10-10" } });
  expect(screen.getByText("Sorted into 2026–27 Q1")).toBeTruthy();

  fireEvent.change(
    screen.getByLabelText(messages.admin.meetings.titlePlaceholder),
    { target: { value: "Q1 Check-in" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.create }),
  );
  expect(state.createMeeting).toHaveBeenCalledOnce();
  const payload = state.createMeeting.mock.calls[0]?.[0] as
    | { title: string; date: Date }
    | undefined;
  expect(payload?.title).toBe("Q1 Check-in");
  expect(payload?.date).toBeInstanceOf(Date);
});

it("auto-marks tutors without an account at the meeting date as read-only Exempt and persists EXEMPT on save", () => {
  state.extraTutors = [
    {
      id: "no-account",
      englishName: "No Account Tutor",
      status: "ACTIVE",
      user: null,
    },
    {
      id: "joined-later",
      englishName: "Joined Later Tutor",
      status: "ACTIVE",
      user: { createdAt: new Date("2026-10-15T00:00:00Z") },
    },
    {
      id: "recorded-no-account",
      englishName: "Recorded No Account",
      status: "ACTIVE",
      user: null,
    },
  ];
  state.attendances = [
    {
      tutorId: "recorded-no-account",
      status: "PRESENT",
      excusedAt: null,
      reason: null,
      tutor: { englishName: "Recorded No Account" },
    },
  ];
  mount();

  // Both accountless-at-meeting tutors are read-only Exempt (no Present/UA choice group).
  expect(
    screen.queryByRole("group", { name: "Attendance for No Account Tutor" }),
  ).toBeNull();
  expect(
    screen.queryByRole("group", { name: "Attendance for Joined Later Tutor" }),
  ).toBeNull();
  // Recorded attendance takes precedence over automatic exemption.
  expect(
    screen.getByRole("group", { name: "Attendance for Recorded No Account" }),
  ).toBeTruthy();
  expect(
    screen.getAllByText(messages.admin.meetings.exemptNoAccount),
  ).toHaveLength(2);

  // Mark all unmarked Present only marks eligible active tutors (not auto-exempt ones).
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.markAllPresent }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.saveAttendance }),
  );
  expect(state.save).toHaveBeenCalledWith({
    meetingId: "meeting",
    entries: [
      { tutorId: "active", status: "PRESENT" },
      { tutorId: "no-account", status: "EXEMPT" },
      { tutorId: "joined-later", status: "EXEMPT" },
      { tutorId: "recorded-no-account", status: "PRESENT" },
    ],
  });

  // Attendance Matrix also displays X for tutors without accounts at the meeting date.
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.summary.show }),
  );
  const matrix = screen.getByRole("table", {
    name: messages.admin.meetings.summary.show,
  });
  const noAccountRow = within(matrix).getByText("No Account Tutor").closest("tr")!;
  expect(within(noAccountRow).getAllByText("X")).toHaveLength(2);
});

it("renders complete P/EA/UA/X legends, accessible sr-only expanded status labels, and localized invalid-date fallback (#1089)", () => {
  state.extraTutors = [
    {
      id: "t-1",
      englishName: "Alice Tutor",
      status: "ACTIVE",
      user: { createdAt: new Date("2025-01-01T00:00:00Z") },
    },
    {
      id: "t-2",
      englishName: "Bob Tutor",
      status: "ACTIVE",
      user: { createdAt: new Date("2025-01-01T00:00:00Z") },
    },
    {
      id: "t-3",
      englishName: "Cara Tutor",
      status: "ACTIVE",
      user: { createdAt: new Date("2025-01-01T00:00:00Z") },
    },
    {
      id: "t-4",
      englishName: "Dan Tutor",
      status: "ACTIVE",
      user: { createdAt: new Date("2025-01-01T00:00:00Z") },
    },
  ];
  state.attendances = [
    {
      tutorId: "t-1",
      status: "PRESENT",
      excusedAt: null,
      reason: null,
      tutor: { englishName: "Alice Tutor" },
    },
    {
      tutorId: "t-2",
      status: "EXCUSED_ABSENT",
      excusedAt: null,
      reason: null,
      tutor: { englishName: "Bob Tutor" },
    },
    {
      tutorId: "t-3",
      status: "UNEXCUSED_ABSENT",
      excusedAt: null,
      reason: null,
      tutor: { englishName: "Cara Tutor" },
    },
    {
      tutorId: "t-4",
      status: "EXEMPT",
      excusedAt: null,
      reason: null,
      tutor: { englishName: "Dan Tutor" },
    },
  ];

  render(sessionMeetingPage());

  // Both Meetings list and TutorMeetingStats cards include complete P/EA/UA/X legends.
  const listCard = screen
    .getByRole("heading", { name: messages.admin.meetings.listTitle })
    .closest<HTMLElement>(".card")!;
  const statsCard = screen
    .getByRole("heading", { name: messages.admin.meetings.stats.title })
    .closest<HTMLElement>(".card")!;
  expect(listCard.textContent).toContain(`X: ${messages.admin.meetings.status.exempt}`);
  expect(statsCard.textContent).toContain(`X: ${messages.admin.meetings.status.exempt}`);
  // Sortable TutorMeetingStats column headers expose expanded accessible names.
  expect(
    within(statsCard).getByRole("columnheader", {
      name: messages.admin.meetings.status.unexcusedAbsent,
    }),
  ).toBeTruthy();

  // Meetings list badges expose aria-hidden visual codes + sr-only expanded status text.
  expect(
    screen.getByText(
      messages.admin.meetings.countStatus
        .replace("{count}", "1")
        .replace("{status}", messages.admin.meetings.status.present),
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      messages.admin.meetings.countStatus
        .replace("{count}", "1")
        .replace("{status}", messages.admin.meetings.status.excusedAbsent),
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      messages.admin.meetings.countStatus
        .replace("{count}", "1")
        .replace("{status}", messages.admin.meetings.status.unexcusedAbsent),
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      messages.admin.meetings.countStatus
        .replace("{count}", "1")
        .replace("{status}", messages.admin.meetings.status.exempt),
    ),
  ).toBeTruthy();

  // Non-Error date parse throw falls back to localized workflows.invalidDate (never hardcoded "Invalid date").
  const titleInput = screen.getByLabelText(
    messages.admin.meetings.titlePlaceholder,
  );
  const dateInput = screen.getByLabelText(messages.uiPatterns.meetingDate);
  fireEvent.change(titleInput, { target: { value: "Bad Date Meeting" } });
  fireEvent.change(dateInput, { target: { value: "2026-10-01" } });
  const parseSpy = vi
    .spyOn(programTime, "parseProgramDateTime")
    .mockImplementationOnce(() => {
      throw Object.create(null) as Error;
    });
  try {
    fireEvent.submit(titleInput.closest("form")!);
    expect(screen.getByRole("alert").textContent).toBe(
      messages.workflows.invalidDate,
    );
  } finally {
    parseSpy.mockRestore();
  }
});

it("reconciles live server EXCUSED_ABSENT updates in AttendanceEditor without clobbering unrelated drafts (#1088)", async () => {
  state.extraTutors = [
    { id: "tutor-b", englishName: "Tutor Bravo", status: "ACTIVE" },
  ];
  const view = render(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <ReadOnlyProvider value={false}>
        <MeetingsPage />
      </ReadOnlyProvider>
    </NextIntlClientProvider>,
  );

  // Admin opens the meeting and edits both tutors before Tutor Bravo self-excuses on the server.
  fireEvent.click(screen.getByRole("button", { name: /^Synthetic briefing/ }));
  const activeGroup = screen.getByRole("group", {
    name: `Attendance for ${state.longName}`,
  });
  const bravoGroup = screen.getByRole("group", {
    name: "Attendance for Tutor Bravo",
  });
  fireEvent.click(
    within(activeGroup).getByRole("button", {
      name: messages.admin.meetings.status.present,
    }),
  );
  fireEvent.click(
    within(bravoGroup).getByRole("button", {
      name: messages.admin.meetings.status.unexcusedAbsent,
    }),
  );

  // Server refetch arrives with Tutor Bravo now EXCUSED_ABSENT.
  state.attendances = [
    {
      tutorId: "tutor-b",
      status: "EXCUSED_ABSENT",
      excusedAt: new Date("2026-09-29T03:00:00Z"),
      reason: "Sick",
      tutor: { englishName: "Tutor Bravo" },
    },
  ];
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <ReadOnlyProvider value={false}>
        <MeetingsPage />
      </ReadOnlyProvider>
    </NextIntlClientProvider>,
  );

  // Tutor Bravo is now read-only EXCUSED_ABSENT (no editable choice group),
  // no override warning triggers, and the other tutor's unsaved Present draft survives.
  expect(
    screen.queryByRole("group", { name: "Attendance for Tutor Bravo" }),
  ).toBeNull();
  expect(
    screen.queryByText(messages.admin.interventions.staffMeetingOverrideWarning),
  ).toBeNull();
  expect(
    within(
      screen.getByRole("group", { name: `Attendance for ${state.longName}` }),
    )
      .getByRole("button", { name: messages.admin.meetings.status.present })
      .getAttribute("aria-pressed"),
  ).toBe("true");

  // Saving excludes the self-excused tutor and invalidates cross-view caches.
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.saveAttendance }),
  );
  expect(state.save).toHaveBeenCalledWith({
    meetingId: "meeting",
    entries: [{ tutorId: "active", status: "PRESENT" }],
  });
  await act(async () => {
    await state.completion?.();
  });
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.invalidatePeriodSummary).toHaveBeenCalledTimes(1);
  expect(state.invalidateMyMeetings).toHaveBeenCalledTimes(1);
  expect(state.invalidatePersonalMeetings).toHaveBeenCalledTimes(1);
});

it("invalidates tutor.myMeetings, personalSchedule.meetings, and admin.periodSummary on createMeeting (#1088)", async () => {
  mount();
  fireEvent.change(
    screen.getByLabelText(messages.admin.meetings.titlePlaceholder),
    { target: { value: "October All-Hands" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.meetings.create }),
  );
  expect(state.createMeeting).toHaveBeenCalledOnce();
  expect(state.invalidatePeriodSummary).toHaveBeenCalledTimes(1);
  expect(state.invalidateMyMeetings).toHaveBeenCalledTimes(1);
  expect(state.invalidatePersonalMeetings).toHaveBeenCalledTimes(1);
});

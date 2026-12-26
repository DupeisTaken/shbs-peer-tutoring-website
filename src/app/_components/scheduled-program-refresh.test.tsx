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
import { NextIntlClientProvider } from "next-intl";
import type { ComponentProps } from "react";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { ProgramRefresh, UnifiedProgramRefreshEditor } from "./program-refresh";
import type { NextRecruitmentSettingsData } from "./next-recruitment-settings";

type Props = ComponentProps<typeof UnifiedProgramRefreshEditor>;
type Schedule = NonNullable<Props["data"]["schedule"]>;
const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  cancel: vi.fn(),
  refreshNow: vi.fn(),
  scheduleFetch: vi.fn(),
  nextFetch: vi.fn(),
  currentFetch: vi.fn(),
  cancelRead: vi.fn(),
  approvalFetch: vi.fn(),
  scheduleQuery: vi.fn(),
  nextQuery: vi.fn(),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        refreshSchedule: {
          fetch: mocks.scheduleFetch,
          cancel: mocks.cancelRead,
        },
        currentPeriod: { fetch: mocks.currentFetch, cancel: mocks.cancelRead },
      },
      program: {
        nextRecruitment: { fetch: mocks.nextFetch, cancel: mocks.cancelRead },
      },
      approval: {
        list: { fetch: mocks.approvalFetch, cancel: mocks.cancelRead },
      },
    }),
    admin: {
      refreshSchedule: { useQuery: mocks.scheduleQuery },
      scheduleRefresh: { useMutation: () => ({ mutateAsync: mocks.save }) },
      cancelRefresh: { useMutation: () => ({ mutateAsync: mocks.cancel }) },
      refresh: { useMutation: () => ({ mutateAsync: mocks.refreshNow }) },
    },
    program: { nextRecruitment: { useQuery: mocks.nextQuery } },
  },
}));

const target = {
  sourceTermId: "source",
  sourceSchoolYear: "26-27",
  sourceQuarter: "Q1",
  destinationSchoolYear: "26-27",
  destinationQuarter: "Q2",
  semesterMode: false,
  modeRevision: 1,
} as const;
const period = {
  termId: "source",
  schoolYear: "26-27",
  quarter: "Q1",
  name: "26-27 Q1",
  next: {
    name: "26-27 Q2",
    crossesSemester: false,
    crossesYear: false,
    graduates: false,
    semester: "S1",
  },
} as Props["period"];
function next(): NextRecruitmentSettingsData {
  return {
    target,
    currentName: "26-27 Q1",
    nextName: "26-27 Q2",
    timeZone: "Asia/Shanghai",
    preparations: { tutor: null, tutee: null },
    canEdit: true,
    canApply: true,
    refreshEvidence: {
      target,
      timeZone: "Asia/Shanghai",
      preparations: { tutor: null, tutee: null },
      destination: null,
    },
  };
}
function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: "schedule",
    version: 1,
    state: "SCHEDULED",
    executeAt: new Date("2026-11-01T01:00:00Z"),
    timeZone: "Asia/Shanghai",
    ...target,
    blockedReason: null,
    completedAt: null,
    attempts: 0,
    ...overrides,
  };
}
const data = (row: Schedule | null = null): Props["data"] => ({
  schedule: row,
  activeSourceTermId: "source",
  serverNow: new Date("2026-10-30T01:00:00Z"),
  canEdit: true,
  canApply: true,
});
function tree(overrides: Partial<Props> = {}, locale: "en" | "zh" = "en") {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
      timeZone="Asia/Shanghai"
    >
      <UnifiedProgramRefreshEditor
        period={period}
        canEdit
        canApply
        data={data()}
        next={next()}
        readFailed={false}
        retry={<button>Retry read</button>}
        {...overrides}
      />
    </NextIntlClientProvider>
  );
}
function open(locale: "en" | "zh" = "en") {
  const copy = locale === "en" ? en : zh;
  const text = copy.scheduledRefresh;
  fireEvent.change(screen.getByLabelText(text.timeLabel), {
    target: { value: "2026-11-01T09:00" },
  });
  fireEvent.change(screen.getByLabelText(copy.admin.program.confirmLabel), {
    target: { value: "REFRESH" },
  });
  const button = screen.getByRole("button", { name: text.review });
  button.focus();
  fireEvent.click(button);
  return { dialog: screen.getByRole("dialog"), button };
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.save.mockResolvedValue(schedule());
  mocks.cancel.mockResolvedValue(schedule({ version: 2, state: "CANCELLED" }));
  mocks.scheduleFetch.mockResolvedValue(data(schedule()));
  mocks.nextFetch.mockResolvedValue(next());
  mocks.currentFetch.mockResolvedValue(period);
  mocks.cancelRead.mockResolvedValue(undefined);
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
afterEach(cleanup);

it("retains the completed prior-source receipt after polling observes the new active period", async () => {
  let current = data(schedule());
  let historical = current;
  mocks.scheduleQuery.mockImplementation((input?: { id?: string }) => ({
    data: input?.id ? historical : current,
    error: null,
    refetch: vi.fn(),
    isFetching: false,
  }));
  mocks.nextQuery.mockReturnValue({
    data: next(),
    error: null,
    refetch: vi.fn(),
    isFetching: false,
  });
  const renderPage = () => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <ProgramRefresh period={period} canEdit canApply />
    </NextIntlClientProvider>
  );
  const view = render(renderPage());
  // While the active schedule matches watchedId, the secondary receipt query stays
  // disabled so it never duplicates the primary schedule poll.
  await waitFor(() =>
    expect(mocks.scheduleQuery).toHaveBeenCalledWith(
      { id: "schedule" },
      expect.objectContaining({ enabled: false }),
    ),
  );
  current = { ...data(), activeSourceTermId: "destination" };
  historical = {
    ...data(
      schedule({
        state: "COMPLETED",
        version: 2,
        completedAt: new Date("2026-11-01T01:00:15Z"),
      }),
    ),
    activeSourceTermId: "destination",
  };
  view.rerender(renderPage());
  expect(mocks.scheduleQuery).toHaveBeenCalledWith(
    { id: "schedule" },
    expect.objectContaining({ enabled: true }),
  );
  expect(screen.getByText(en.scheduledRefresh.states.COMPLETED)).toBeTruthy();
  expect(screen.getByText(en.scheduledRefresh.none)).toBeTruthy();
  expect(screen.getByText(en.scheduledRefresh.changed)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.scheduledRefresh.edit,
    }).disabled,
  ).toBe(true);
  // Only explicit successful reload adopts Q2 and offers a new schedule. The
  // completed Q1 receipt remains status evidence, never Q2's edit/version source.
  const preparation = next();
  preparation.target = { ...preparation.target, sourceTermId: "destination" };
  mocks.scheduleFetch.mockResolvedValue(current);
  mocks.nextFetch.mockResolvedValue(preparation);
  mocks.currentFetch.mockResolvedValue({
    ...period,
    termId: "destination",
    quarter: "Q2",
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.scheduledRefresh.reload }),
  );
  await waitFor(() =>
    expect(
      screen.getByLabelText<HTMLInputElement>(en.scheduledRefresh.timeLabel)
        .value,
    ).toBe(""),
  );
  expect(screen.getByText(en.scheduledRefresh.states.COMPLETED)).toBeTruthy();
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();
});

it("promptly refetches an active schedule when next-period recruitment evidence changes", () => {
  const scheduleRefetch = vi.fn();
  let currentNext = next();
  mocks.scheduleQuery.mockImplementation(() => ({
    data: data(schedule()),
    error: null,
    refetch: scheduleRefetch,
    isFetching: false,
  }));
  mocks.nextQuery.mockImplementation(() => ({
    data: currentNext,
    error: null,
    refetch: vi.fn(),
    isFetching: false,
  }));
  const renderPage = () => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <ProgramRefresh period={period} canEdit canApply />
    </NextIntlClientProvider>
  );
  const view = render(renderPage());
  expect(scheduleRefetch).not.toHaveBeenCalled();
  currentNext = next();
  currentNext.refreshEvidence.timeZone = "UTC";
  view.rerender(renderPage());
  expect(scheduleRefetch).toHaveBeenCalledTimes(1);
});

it("recovers polled schedule reads after denial without refetching unchanged recruitment evidence", () => {
  const deniedError = { data: { code: "FORBIDDEN" } };
  const nextRead = {
    data: next(),
    error: null,
    isSuccess: true,
    isFetching: false,
    dataUpdatedAt: 1,
    errorUpdatedAt: 0,
    refetch: vi.fn(),
  };
  const currentRead = {
    data: data(schedule()),
    error: null as typeof deniedError | { message: string } | null,
    isSuccess: true,
    isFetching: false,
    dataUpdatedAt: 1,
    errorUpdatedAt: 0,
    refetch: vi.fn(),
  };
  const receiptRead = { ...currentRead };
  mocks.nextQuery.mockReturnValue(nextRead);
  mocks.scheduleQuery.mockImplementation((input?: { id?: string }) =>
    input?.id ? { ...receiptRead } : { ...currentRead },
  );
  const page = () => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <ProgramRefresh period={period} canEdit canApply />
    </NextIntlClientProvider>
  );
  const view = render(page());
  expect(
    screen.getByText(en.scheduledRefresh.states.SCHEDULED, {
      selector: "span",
    }),
  ).toBeTruthy();
  Object.assign(currentRead, {
    error: deniedError,
    isSuccess: false,
    errorUpdatedAt: 2,
  });
  Object.assign(receiptRead, {
    error: deniedError,
    isSuccess: false,
    errorUpdatedAt: 2,
  });
  view.rerender(page());
  expect(screen.queryByText(en.scheduledRefresh.states.SCHEDULED)).toBeNull();
  Object.assign(currentRead, {
    error: null,
    isSuccess: true,
    dataUpdatedAt: 3,
  });
  Object.assign(receiptRead, {
    error: { message: "Offline" },
    isSuccess: false,
    errorUpdatedAt: 3,
  });
  view.rerender(page());
  expect(screen.queryByText(en.scheduledRefresh.states.SCHEDULED)).toBeNull();
  Object.assign(receiptRead, {
    error: null,
    isSuccess: true,
    dataUpdatedAt: 4,
  });
  view.rerender(page());
  expect(
    screen.getByText(en.scheduledRefresh.states.SCHEDULED, {
      selector: "span",
    }),
  ).toBeTruthy();
  expect(nextRead.refetch).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();
});

it("clearly denotes scheduled readiness, due/retrying states, blocked reasons and staged feature conditions", () => {
  const withStaged = next();
  withStaged.refreshEvidence.stagedFeatures = [
    { key: "MEETINGS", enabled: true, pendingEnabled: false, revision: 1 },
  ];
  const view = render(
    tree({ data: data(schedule()), next: withStaged }),
  );
  // Only the header badge renders "Scheduled"; overview omits a duplicate heading.
  expect(screen.getAllByText(en.scheduledRefresh.states.SCHEDULED)).toHaveLength(
    1,
  );
  expect(screen.getByText(en.scheduledRefresh.statusReadyHelp)).toBeTruthy();
  expect(
    screen.getByText(
      `${en.admin.program.features.name.MEETINGS}: ${en.admin.program.features.off}`,
    ),
  ).toBeTruthy();

  // Due state (scheduled time reached)
  view.rerender(
    tree({
      data: {
        ...data(schedule({ executeAt: new Date("2026-10-30T00:59:00Z") })),
      },
      next: withStaged,
    }),
  );
  expect(screen.getByText(en.scheduledRefresh.dueBadge)).toBeTruthy();
  expect(screen.getByText(en.scheduledRefresh.statusDue)).toBeTruthy();

  // Retrying state after transient failure
  view.rerender(
    tree({
      data: data(schedule({ attempts: 2 })),
      next: withStaged,
    }),
  );
  expect(
    screen.getByText(
      en.scheduledRefresh.retryingBadge.replace("{attempts}", "2"),
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      en.scheduledRefresh.statusRetrying.replace("{attempts}", "2"),
    ),
  ).toBeTruthy();

  // Blocked state due to Head change (freshly loaded snapshot exposes Review & reschedule)
  view.unmount();
  render(
    tree({
      data: data(
        schedule({
          state: "BLOCKED",
          blockedReason: "SCHEDULED_REFRESH_HEAD_CHANGED",
        }),
      ),
      next: withStaged,
    }),
  );
  expect(
    screen.getByText(
      `${en.scheduledRefresh.statusPaused} — ${en.scheduledRefresh.states.BLOCKED}`,
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(en.scheduledRefresh.errors.SCHEDULED_REFRESH_HEAD_CHANGED),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: en.scheduledRefresh.reschedule }),
  ).toBeTruthy();
});

it("shows the prepared tutee opening bound inline and blocks scheduling after it", () => {
  const prepared = next();
  const opensAt = new Date("2026-11-01T01:00:00Z"); // 2026-11-01 09:00 Asia/Shanghai
  prepared.preparations.tutee = {
    target,
    version: 1,
    opensAt,
    timeZone: "Asia/Shanghai",
    matchesTarget: true,
  };
  prepared.refreshEvidence.preparations.tutee = {
    target,
    version: 1,
    opensAt,
    timeZone: "Asia/Shanghai",
  };
  render(tree({ next: prepared }));
  const timeInput = screen.getByLabelText<HTMLInputElement>(
    en.scheduledRefresh.timeLabel,
  );
  fireEvent.change(timeInput, {
    target: { value: "2026-11-01T10:00" },
  });
  fireEvent.change(screen.getByLabelText(en.admin.program.confirmLabel), {
    target: { value: "REFRESH" },
  });
  expect(
    screen.getByText(en.scheduledRefresh.errors.SCHEDULED_REFRESH_AFTER_OPENING),
  ).toBeTruthy();
  const reviewButton = screen.getByRole<HTMLButtonElement>("button", {
    name: en.scheduledRefresh.review,
  });
  expect(reviewButton.disabled).toBe(false);
  fireEvent.click(reviewButton);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(timeInput.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(timeInput);
  expect(
    screen.getByText(en.scheduledRefresh.errors.SCHEDULED_REFRESH_AFTER_OPENING),
  ).toBeTruthy();
  expect(mocks.save).not.toHaveBeenCalled();

  // Updating time to on or before the prepared tutee opening clears the warning.
  fireEvent.change(timeInput, {
    target: { value: "2026-11-01T09:00" },
  });
  expect(
    screen.queryByText(
      en.scheduledRefresh.errors.SCHEDULED_REFRESH_AFTER_OPENING,
    ),
  ).toBeNull();
  expect(timeInput.getAttribute("aria-invalid")).toBeNull();
  expect(reviewButton.disabled).toBe(false);
  fireEvent.click(reviewButton);
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(mocks.save).not.toHaveBeenCalled();
});

it.each(["en", "zh"] as const)(
  "bounds scheduled refresh against an earlier prepared tutor opening in %s (#1008)",
  (locale) => {
    const copy = locale === "en" ? en : zh;
    const prepared = next();
    const tutorOpensAt = new Date("2026-11-01T01:00:00Z"); // 2026-11-01 09:00 Asia/Shanghai
    const laterTuteeOpensAt = new Date("2026-11-02T01:00:00Z"); // 2026-11-02 09:00 Asia/Shanghai
    prepared.preparations.tutor = {
      target,
      version: 1,
      opensAt: tutorOpensAt,
      timeZone: "Asia/Shanghai",
      matchesTarget: true,
    };
    prepared.preparations.tutee = {
      target,
      version: 1,
      opensAt: laterTuteeOpensAt,
      timeZone: "Asia/Shanghai",
      matchesTarget: true,
    };
    prepared.refreshEvidence.preparations.tutor = {
      target,
      version: 1,
      opensAt: tutorOpensAt,
      timeZone: "Asia/Shanghai",
    };
    prepared.refreshEvidence.preparations.tutee = {
      target,
      version: 1,
      opensAt: laterTuteeOpensAt,
      timeZone: "Asia/Shanghai",
    };
    render(tree({ next: prepared }, locale));
    // Inline opening-bound helper must show the earlier tutor opening, not the later tutee opening.
    const timeInput = screen.getByLabelText(copy.scheduledRefresh.timeLabel);
    const describedBy = timeInput.getAttribute("aria-describedby") ?? "";
    const boundId = describedBy
      .split(/\s+/)
      .find((value) => value.endsWith("-opening-bound"));
    expect(boundId).toBeTruthy();
    const boundText = document.getElementById(boundId!)?.textContent ?? "";
    expect(boundText).toContain(locale === "en" ? "Nov 1, 2026" : "2026年11月1日");
    expect(boundText).not.toContain(
      locale === "en" ? "Nov 2, 2026" : "2026年11月2日",
    );
    // Choosing 10:00 (after 09:00 tutor opening, before next-day tutee opening) must block.
    fireEvent.change(timeInput, {
      target: { value: "2026-11-01T10:00" },
    });
    fireEvent.change(
      screen.getByLabelText(copy.admin.program.confirmLabel),
      { target: { value: "REFRESH" } },
    );
    expect(
      screen.getByText(
        copy.scheduledRefresh.errors.SCHEDULED_REFRESH_AFTER_OPENING,
      ),
    ).toBeTruthy();
    const reviewButton = screen.getByRole<HTMLButtonElement>("button", {
      name: copy.scheduledRefresh.review,
    });
    expect(reviewButton.disabled).toBe(false);
    fireEvent.click(reviewButton);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(timeInput.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(timeInput);
    expect(
      screen.getByText(
        copy.scheduledRefresh.errors.SCHEDULED_REFRESH_AFTER_OPENING,
      ),
    ).toBeTruthy();
    expect(mocks.save).not.toHaveBeenCalled();

    // Moving refresh time to 09:00 (on the earliest tutor opening) clears the warning.
    fireEvent.change(timeInput, {
      target: { value: "2026-11-01T09:00" },
    });
    expect(
      screen.queryByText(
        copy.scheduledRefresh.errors.SCHEDULED_REFRESH_AFTER_OPENING,
      ),
    ).toBeNull();
    expect(timeInput.getAttribute("aria-invalid")).toBeNull();
    expect(reviewButton.disabled).toBe(false);
    fireEvent.click(reviewButton);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(mocks.save).not.toHaveBeenCalled();
  },
);

it.each(["en", "zh"] as const)(
  "reviews date, target, timezone and consequences in %s without writing before confirmation",
  async (locale) => {
    render(tree({}, locale));
    const text = (locale === "en" ? en : zh).scheduledRefresh;
    const { dialog } = open(locale);
    expect(within(dialog).getByText("26-27 Q2")).toBeTruthy();
    expect(within(dialog).getByText("Asia/Shanghai")).toBeTruthy();
    expect(within(dialog).getByText(text.catchUp)).toBeTruthy();
    expect(mocks.save).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: text.save }));
    await waitFor(() =>
      expect(mocks.save).toHaveBeenCalledWith({
        confirm: "REFRESH",
        expectedTermId: "source",
        expectedPreparation: next().refreshEvidence,
        executeAt: new Date("2026-11-01T01:00:00Z"),
        expectedScheduleVersion: 0,
      }),
    );
    await within(dialog).findByText(text.saved);
  },
);

it("cancels review without a write and restores its exact opener", () => {
  render(tree());
  const { dialog, button } = open();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.cancel }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(button);
  expect(mocks.save).not.toHaveBeenCalled();
});

it("retains the draft through background changes and prevents stale review submission", async () => {
  const view = render(tree());
  const { dialog } = open();
  const changed = next();
  changed.refreshEvidence.timeZone = "UTC";
  view.rerender(tree({ next: changed }));
  expect(
    screen.getByLabelText<HTMLInputElement>(en.scheduledRefresh.timeLabel)
      .value,
  ).toBe("2026-11-01T09:00");
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.scheduledRefresh.save }),
  );
  await within(dialog).findByText(
    en.scheduledRefresh.errors.SCHEDULED_REFRESH_CHANGED,
  );
  expect(mocks.save).not.toHaveBeenCalled();
});

it("keeps a rejected-write draft and prevents writes after a failed latest read", async () => {
  mocks.save.mockRejectedValueOnce(new Error("SCHEDULED_REFRESH_CHANGED"));
  const view = render(tree());
  const { dialog } = open();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.scheduledRefresh.save }),
  );
  await within(dialog).findByText(
    en.scheduledRefresh.errors.SCHEDULED_REFRESH_CHANGED,
  );
  expect(
    screen.getByLabelText<HTMLInputElement>(en.scheduledRefresh.timeLabel)
      .value,
  ).toBe("2026-11-01T09:00");
  view.rerender(tree({ readFailed: true }));
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: en.scheduledRefresh.save }),
    );
  });
  expect(
    within(dialog).getByRole<HTMLButtonElement>("button", {
      name: en.scheduledRefresh.save,
    }).disabled,
  ).toBe(false);
  expect(
    within(dialog).getByText(
      en.scheduledRefresh.errors.SCHEDULED_REFRESH_CHANGED,
    ),
  ).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLInputElement>(en.scheduledRefresh.timeLabel)
      .value,
  ).toBe("2026-11-01T09:00");
  expect(mocks.save).toHaveBeenCalledTimes(1);
});

it("recovers an accepted write using reads only after closing its failed-sync dialog", async () => {
  mocks.scheduleFetch.mockRejectedValueOnce(new Error("unavailable"));
  render(tree());
  const { dialog } = open();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.scheduledRefresh.save }),
  );
  await within(dialog).findByText(en.actionReview.refreshFailed);
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.close }),
  );
  fireEvent.click(screen.getByRole("button", { name: en.actionReview.retry }));
  await screen.findByText(en.scheduledRefresh.saved);
  expect(mocks.save).toHaveBeenCalledTimes(1);
  expect(mocks.scheduleFetch).toHaveBeenCalledWith(
    { id: "schedule" },
    { staleTime: 0 },
  );
});

it("admits only one pending mutation and blocks review dismissal", async () => {
  let resolve!: (value: Schedule) => void;
  mocks.save.mockReturnValue(
    new Promise<Schedule>((done) => {
      resolve = done;
    }),
  );
  render(tree());
  const { dialog } = open();
  const button = within(dialog).getByRole("button", {
    name: en.scheduledRefresh.save,
  });
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(mocks.save).toHaveBeenCalledTimes(1);
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(screen.getByRole("dialog")).toBe(dialog);
  await act(async () => resolve(schedule()));
});

it("shows an Admin proposal as pending and keeps its draft until approval is terminal", async () => {
  mocks.save.mockRejectedValue({ data: { approvalId: "proposal" } });
  mocks.approvalFetch.mockResolvedValue({
    rows: [{ id: "proposal", state: "PENDING" }],
  });
  render(tree({ canApply: false, data: { ...data(), canApply: false } }));
  const { dialog } = open();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.approvals.requestHead }),
  );
  await within(dialog).findByText(en.actionReview.queued);
  expect(mocks.scheduleFetch).not.toHaveBeenCalled();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.close }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.scheduledRefresh.checkApproval }),
  );
  await waitFor(() => expect(mocks.approvalFetch).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.scheduledRefresh.checkApproval,
      }).disabled,
    ).toBe(false),
  );
  expect(
    screen.getByLabelText<HTMLInputElement>(en.scheduledRefresh.timeLabel)
      .value,
  ).toBe("2026-11-01T09:00");
  expect(mocks.scheduleFetch).not.toHaveBeenCalled();
  mocks.approvalFetch.mockResolvedValue({
    rows: [{ id: "proposal", state: "REJECTED" }],
  });
  mocks.scheduleFetch.mockResolvedValue(data());
  fireEvent.click(
    screen.getByRole("button", { name: en.scheduledRefresh.checkApproval }),
  );
  await waitFor(() =>
    expect(screen.queryByText(en.scheduledRefresh.pendingApproval)).toBeNull(),
  );
  expect(mocks.save).toHaveBeenCalledTimes(1);
});

it("cancels the exact schedule version even when preparation evidence has drifted", async () => {
  const value = data(schedule());
  const view = render(tree({ data: value }));
  const changed = next();
  changed.refreshEvidence.timeZone = "UTC";
  view.rerender(tree({ data: value, next: changed }));
  fireEvent.click(
    screen.getByRole("button", { name: en.scheduledRefresh.cancelSchedule }),
  );
  const dialog = screen.getByRole("dialog");
  expect(
    within(dialog).getByText(en.scheduledRefresh.cancelEffect),
  ).toBeTruthy();
  mocks.scheduleFetch.mockResolvedValue(
    data(schedule({ version: 2, state: "CANCELLED" })),
  );
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.scheduledRefresh.cancelSchedule,
    }),
  );
  await waitFor(() =>
    expect(mocks.cancel).toHaveBeenCalledWith({
      id: "schedule",
      expectedVersion: 1,
    }),
  );
  expect(mocks.save).not.toHaveBeenCalled();
});

it("revokes private review when edit permission is lost", () => {
  const view = render(tree());
  open();
  view.rerender(tree({ canEdit: false }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByLabelText(en.scheduledRefresh.timeLabel)).toBeNull();
  expect(mocks.save).not.toHaveBeenCalled();
});

it("rejects a past program time without opening a review", () => {
  render(tree());
  fireEvent.change(screen.getByLabelText(en.scheduledRefresh.timeLabel), {
    target: { value: "2026-10-01T09:00" },
  });
  fireEvent.change(screen.getByLabelText(en.admin.program.confirmLabel), {
    target: { value: "REFRESH" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.scheduledRefresh.review }),
  );
  expect(
    screen.getByText(en.scheduledRefresh.errors.SCHEDULED_REFRESH_TIME_INVALID),
  ).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.save).not.toHaveBeenCalled();
});

it("rejects a repeated daylight-saving hour in the program timezone", () => {
  const value = next();
  value.timeZone = "America/New_York";
  value.refreshEvidence.timeZone = value.timeZone;
  render(tree({ next: value }));
  fireEvent.change(screen.getByLabelText(en.scheduledRefresh.timeLabel), {
    target: { value: "2026-11-01T01:30" },
  });
  fireEvent.change(screen.getByLabelText(en.admin.program.confirmLabel), {
    target: { value: "REFRESH" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.scheduledRefresh.review }),
  );
  expect(
    screen.getByText(en.scheduledRefresh.errors.SCHEDULED_REFRESH_TIME_INVALID),
  ).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.save).not.toHaveBeenCalled();
});

it("reschedules the captured version without changing the existing schedule before confirmation", async () => {
  render(tree({ data: data(schedule({ version: 4 })) }));
  fireEvent.click(
    screen.getByRole("button", { name: en.scheduledRefresh.edit }),
  );
  const { dialog } = open();
  expect(mocks.save).not.toHaveBeenCalled();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.scheduledRefresh.save }),
  );
  await waitFor(() =>
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ expectedScheduleVersion: 4 }),
    ),
  );
});

it("recovers a schedule that completed before its confirmation read without resubmission", async () => {
  const current = { ...period, termId: "destination", quarter: "Q2" as const };
  const preparation = next();
  preparation.target = { ...preparation.target, sourceTermId: "destination" };
  const activated = vi.fn();
  mocks.scheduleFetch.mockImplementation((input?: { id?: string }) =>
    Promise.resolve(
      input?.id
        ? data(schedule({ version: 2, state: "COMPLETED" }))
        : { ...data(), activeSourceTermId: "destination" },
    ),
  );
  mocks.nextFetch.mockResolvedValue(preparation);
  mocks.currentFetch.mockResolvedValue(current);
  render(tree({ onActivated: activated }));
  const { dialog } = open();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.scheduledRefresh.save }),
  );
  await waitFor(() => expect(activated).toHaveBeenCalledWith(current));
  expect(mocks.save).toHaveBeenCalledTimes(1);
});

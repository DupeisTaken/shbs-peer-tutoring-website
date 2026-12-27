// @vitest-environment jsdom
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
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ScheduleView } from "~/lib/schedule-overview";
import type { RouterOutputs } from "~/trpc/react";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { attendanceOccurrence } from "~/app/(tutor)/_components/attendance-test-data";
import {
  SessionAgenda,
  SessionResponseDeadline,
  type SessionOverview,
} from "./session-agenda";
import {
  PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
  SESSION_REFRESH_BOUNDARY_ERROR,
} from "~/lib/session-planning";
import { CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR } from "~/lib/policy-evidence";
import { localizeAccountError } from "~/lib/account-error-message";

type Agenda = RouterOutputs["sessionPlanning"]["agenda"];
type ExcuseSummary = RouterOutputs["sessionPlanning"]["tuteeExcuseSummary"];
const state = vi.hoisted(() => ({
  data: undefined as Agenda | undefined,
  error: null as null | { data?: { code: string } },
  isFetching: false,
  historyCohorts: [] as Agenda["cohorts"],
  historyError: null as null | { data: { code: string } },
  historyRetry: vi.fn(),
  agendaQuery: vi.fn(),
  refetch: vi.fn(),
  excuseSummaryData: undefined as ExcuseSummary | undefined,
  excuseSummaryError: null as null | { message?: string },
  excuseSummaryRefetch: vi.fn(),
  invalidateExcuseSummary: vi.fn(),
  propose: vi.fn(),
  proposeCancellation: vi.fn(),
  applyNewSchedule: vi.fn(),
  suggest: vi.fn(),
  respond: vi.fn(),
  split: vi.fn(),
  formalize: vi.fn(),
  retryNotice: vi.fn(),
  refreshSchedule: vi.fn(),
  excuseTuteeSession: vi.fn(),
  cancelTuteeSessionExcuse: vi.fn(),
  reviewTuteeSessionExcuse: vi.fn(),
  previewLocation: vi.fn(),
  invalidatePairings: vi.fn(),
  invalidateGroups: vi.fn(),
  invalidateSchedule: vi.fn(),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      sessionPlanning: {
        previewLocation: { fetch: state.previewLocation },
        tuteeExcuseSummary: { invalidate: state.invalidateExcuseSummary },
      },
      tutor: {
        myPairings: { invalidate: state.invalidatePairings },
        schedule: { invalidate: state.invalidateSchedule },
      },
      pairingGroups: {
        mine: { invalidate: state.invalidateGroups },
      },
    }),
    sessionPlanning: {
      history: {
        useInfiniteQuery: () => ({
          data: { pages: [{ cohorts: state.historyCohorts, nextCursor: null }] },
          isFetching: false,
          isLoading: false,
          isSuccess: !state.historyError,
          error: state.historyError,
          refetch: state.historyRetry,
        }),
      },
      agenda: {
        useQuery: (input: unknown, options: unknown) => {
          state.agendaQuery(input, options);
          return {
            data: state.data,
            error: state.error,
            isSuccess: !state.error,
            isFetching: state.isFetching,
            refetch: state.refetch,
          };
        },
      },
      propose: { useMutation: () => ({ mutateAsync: state.propose }) },
      proposeCancellation: { useMutation: () => ({ mutateAsync: state.proposeCancellation }) },
      applyNewSchedule: { useMutation: () => ({ mutateAsync: state.applyNewSchedule }) },
      suggest: { useMutation: () => ({ mutateAsync: state.suggest }) },
      respond: { useMutation: () => ({ mutateAsync: state.respond }) },
      requestSplit: { useMutation: () => ({ mutateAsync: state.split }) },
      formalizeSplit: { useMutation: () => ({ mutateAsync: state.formalize }) },
      retryNotice: { useMutation: () => ({ mutateAsync: state.retryNotice }) },
      refreshSchedule: { useMutation: () => ({ mutateAsync: state.refreshSchedule }) },
      excuseTuteeSession: {
        useMutation: () => ({ mutateAsync: state.excuseTuteeSession }),
      },
      tuteeExcuseSummary: {
        useQuery: () => ({
          data: state.excuseSummaryData,
          error: state.excuseSummaryError,
          isLoading: !state.excuseSummaryData && !state.excuseSummaryError,
          isFetching: false,
          refetch: state.excuseSummaryRefetch,
        }),
      },
      cancelTuteeSessionExcuse: {
        useMutation: () => ({ mutateAsync: state.cancelTuteeSessionExcuse }),
      },
      reviewTuteeSessionExcuse: {
        useMutation: () => ({ mutateAsync: state.reviewTuteeSessionExcuse }),
      },
    },
  },
}));
vi.mock("./session-coordinate-message", () => ({
  SessionCoordinateMessage: () => <button>Message to coordinate</button>,
}));
vi.mock("./session-calendar-subscription", () => ({
  SessionCalendarSubscription: () => <button>Calendar subscription</button>,
}));
vi.mock("./profile-dialog", () => ({
  ProfileDialog: ({
    title,
    children,
    onClose,
    pending,
  }: {
    title: string;
    children: ReactNode;
    onClose: () => void;
    pending: boolean;
  }) => (
    <div role="dialog" aria-label={title}>
      <button disabled={pending} onClick={onClose}>
        Close editor
      </button>
      {children}
    </div>
  ),
}));
vi.mock("./ui/modal", () => ({
  Modal: ({
    title,
    children,
    footer,
  }: {
    title: string;
    children: ReactNode;
    footer: ReactNode;
  }) => (
    <div role="dialog" aria-label={title}>
      {children}
      {footer}
    </div>
  ),
}));
vi.mock("~/app/(tutor)/_components/attendance-form", () => ({
  AttendanceForm: ({
    occurrence,
    open,
    onClose,
    onSaved,
    onReady,
    portalTarget,
  }: {
    occurrence: { id: string };
    open: boolean;
    onClose: () => void;
    onSaved?: () => void;
    onReady?: () => void;
    portalTarget?: Element | null;
  }) => {
    useEffect(() => {
      onReady?.();
    }, [onReady]);
    if (!open) return null;
    const content = (
      <>
        <p>{occurrence.id}</p>
        <button onClick={() => onSaved?.()}>Save attendance mock</button>
        <button onClick={onClose}>Close attendance</button>
      </>
    );
    if (portalTarget !== undefined) {
      return portalTarget ? createPortal(content, portalTarget) : null;
    }
    return <div role="dialog">{content}</div>;
  },
}));

const messages = en.sessionPlanning;

it.each([
  ["en", en],
  ["zh", zh],
] as const)(
  "describes missing attendance without assigning the tutee a recording duty (%s)",
  (locale, catalog) => {
    render(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={catalog}
      >
        <SessionAgenda role="tutee" />
      </NextIntlClientProvider>,
    );
    const card = screen.getByRole("article");
    expect(card.className).toContain("border-l-slate-300");
    expect(
      within(card).getByText(catalog.agendaEvents.awaitingAttendance),
    ).toBeTruthy();
    expect(
      within(card).queryByText(catalog.agendaEvents.needsAction),
    ).toBeNull();
    expect(
      within(card).queryByText(catalog.agendaEvents.attendanceNeeded),
    ).toBeNull();
    expect(
      within(card).queryByRole("button", {
        name: catalog.sessionPlanning.record,
      }),
    ).toBeNull();
  },
);
const sample = (): Agenda => ({
  timeZone: "Asia/Shanghai",
  windowStart: "2026-10-26",
  windowEnd: "2026-11-08",
  canTutorWrite: true,
  rooms: [{ id: "room", name: "A101" }],
  schoolCalendarDays: [],
  tutoringPauses: [],
  cohorts: [{ ...attendanceOccurrence, tutees: attendanceOccurrence.tutees.map((person) => ({ ...person })) }],
  requests: [],
  suggestions: [],
  notices: [],
  weeklyPublication: {
    unavailable: 0,
    normalized: 0,
    preparedThrough: "2026-11-08",
  },
});
beforeEach(() => {
  state.previewLocation
    .mockReset()
    .mockImplementation(async (input: { online: boolean }) => ({
      roomId: input.online ? null : "allocated",
      roomName: input.online ? null : "B202",
      online: input.online,
    }));
  state.data = sample();
  state.error = null;
  state.isFetching = false;
  state.historyCohorts = [];
  state.historyError = null;
  state.historyRetry.mockReset();
  state.agendaQuery.mockReset();
  for (const fn of [
    state.propose,
    state.proposeCancellation,
    state.suggest,
    state.respond,
    state.split,
    state.formalize,
    state.retryNotice,
    state.refreshSchedule,
    state.excuseTuteeSession,
    state.cancelTuteeSessionExcuse,
    state.reviewTuteeSessionExcuse,
  ])
    fn.mockReset().mockResolvedValue({ id: "saved" });
  state.invalidatePairings.mockReset().mockResolvedValue(undefined);
  state.invalidateGroups.mockReset().mockResolvedValue(undefined);
  state.invalidateSchedule.mockReset().mockResolvedValue(undefined);
  state.invalidateExcuseSummary.mockReset().mockResolvedValue(undefined);
  state.excuseSummaryRefetch
    .mockReset()
    .mockResolvedValue({ data: state.excuseSummaryData });
  state.refetch.mockReset().mockResolvedValue({ data: state.data });
});
afterEach(cleanup);
function show(role: "tutor" | "tutee" = "tutor", locale: "en" | "zh" = "en") {
  return render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Shanghai"
      messages={locale === "en" ? en : zh}
    >
      <SessionAgenda role={role} />
    </NextIntlClientProvider>,
  );
}
it.each(["tutor", "tutee"] as const)("requests recurring slot metadata only for the tutor picker (%s)", (role) => {
  show(role);
  expect(state.agendaQuery).toHaveBeenLastCalledWith(
    role === "tutor"
      ? {
          role,
          includeRecurringSchedule: true,
          compactNotices: true,
          activeCalendarOnly: true,
        }
      : { role, compactNotices: true, activeCalendarOnly: true },
    { refetchInterval: false },
  );
});
function futureExtra() {
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  state.data!.cohorts = [
    {
      ...attendanceOccurrence,
      tutees: attendanceOccurrence.tutees.map((person) => ({ ...person })),
      kind: "EXTRA",
      date: "2099-01-03",
      startsAt: new Date("2099-01-03T07:00:00Z"),
      endsAt: new Date("2099-01-03T07:45:00Z"),
      needsAttendance: false,
      canRecordAttendance: false,
    },
  ];
  return state.data!.cohorts[0]!;
}

function cancellationRequest(): Agenda["requests"][number] {
  const cohort = state.data!.cohorts[0]!;
  const learner = cohort.tutees[0]!;
  const response = {
    id: "cancellation-response",
    actorKey: `tutee:${learner.id}`,
    name: learner.name,
    state: "PENDING" as const,
    deadline: null,
    deliveredAt: null,
    acceptedBy: null,
    isMe: true,
  };
  return {
    id: "cancellation-request",
    version: 4,
    planId: cohort.planId,
    cohortId: cohort.id,
    kind: "CANCEL",
    scope: "ONE",
    status: "PENDING",
    stage: 1,
    participantIds: [learner.id],
    currentOffer: {
      id: "cancellation-offer",
      date: cohort.date,
      startMin: cohort.startMin,
      endMin: cohort.endMin,
      roomId: cohort.roomId,
      online: cohort.online,
      startsAt: cohort.startsAt,
      endsAt: cohort.endsAt,
      cutoffAt: cohort.startsAt,
      schoolClosed: false,
      requiresExplicitAcceptance: false,
      responses: [response],
      myResponse: response,
      canReject: true,
      canRequestSplit: false,
    },
  };
}

it.each(["en", "zh"] as const)(
  "reviews cancellation of the selected extra-session tutee without allocating a room (%s)",
  async (locale) => {
    const cohort = futureExtra();
    cohort.rescheduled = true;
    cohort.tutees.push({ id: "other-tutee", name: "Another Tutee", excuse: null });
    show("tutor", locale);
    const text = locale === "en" ? en.sessionPlanning : zh.sessionPlanning;
    fireEvent.click(screen.getByRole("button", { name: text.cancelExtra }));
    let dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(text.cancellationPendingHelp)).toBeTruthy();
    expect(dialog.queryByLabelText(text.date)).toBeNull();
    expect(dialog.queryByLabelText(text.location)).toBeNull();
    fireEvent.click(dialog.getByRole("checkbox", { name: text.includeAll }));
    fireEvent.change(dialog.getByLabelText(text.learner), {
      target: { value: "other-tutee" },
    });
    fireEvent.click(dialog.getByRole("button", { name: text.review }));
    expect(dialog.getByText(/Another Tutee/)).toBeTruthy();
    expect(dialog.queryByText(/Remaining Learner/)).toBeNull();
    expect(dialog.getByText(new RegExp(text.sessionToCancel))).toBeTruthy();
    expect(dialog.getByText(text.cancellationReviewHelp)).toBeTruthy();
    expect(state.previewLocation).not.toHaveBeenCalled();
    expect(state.proposeCancellation).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Close editor" }));
    expect(state.proposeCancellation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: text.cancelExtra }));
    dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("checkbox", { name: text.includeAll }));
    fireEvent.change(dialog.getByLabelText(text.learner), {
      target: { value: "other-tutee" },
    });
    fireEvent.click(dialog.getByRole("button", { name: text.review }));
    await act(async () =>
      fireEvent.click(
        dialog.getByRole("button", { name: text.sendCancellation }),
      ),
    );
    expect(state.proposeCancellation).toHaveBeenCalledWith(
      expect.objectContaining({
        cohortId: cohort.id,
        expectedVersion: cohort.version,
        scope: "ONE",
        tuteeId: "other-tutee",
      }),
    );
    expect(state.proposeCancellation.mock.calls[0]?.[0]).toHaveProperty(
      "clientKey",
      expect.any(String),
    );
    expect(state.propose).not.toHaveBeenCalled();
    expect(screen.getByText(text.cancellationRequested)).toBeTruthy();
  },
);

it.each(["regular", "started", "permission", "pending", "tutee"] as const)(
  "guards cancellation admission for %s",
  (scenario) => {
    const cohort = futureExtra();
    if (scenario === "regular") cohort.kind = "REGULAR";
    if (scenario === "started")
      cohort.startsAt = new Date("2000-01-01T07:00:00Z");
    if (scenario === "permission") state.data!.canTutorWrite = false;
    if (scenario === "pending") state.data!.requests = [cancellationRequest()];
    show(scenario === "tutee" ? "tutee" : "tutor");
    const button = screen.queryByRole<HTMLButtonElement>("button", {
      name: messages.cancelExtra,
    });
    if (scenario === "started" || scenario === "pending")
      expect(button?.disabled).toBe(true);
    else expect(button).toBeNull();
    expect(state.proposeCancellation).not.toHaveBeenCalled();
  },
);

it("keeps a rejected cancellation draft, admits one pending submit and recovers accepted writes with reads only", async () => {
  const cohort = futureExtra();
  cohort.tutees.push({ id: "other-tutee", name: "Another Tutee", excuse: null });
  show();
  fireEvent.click(screen.getByRole("button", { name: messages.cancelExtra }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: messages.review }));
  state.proposeCancellation.mockRejectedValueOnce(
    new Error("Synthetic stale commitment"),
  );
  await act(async () =>
    fireEvent.click(
      dialog.getByRole("button", { name: messages.sendCancellation }),
    ),
  );
  expect(dialog.getByText("Synthetic stale commitment")).toBeTruthy();
  expect(dialog.getByText(/Remaining Learner, Another Tutee/)).toBeTruthy();
  let finish!: (value: { id: string }) => void;
  state.proposeCancellation.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const send = dialog.getByRole("button", { name: messages.sendCancellation });
  act(() => {
    fireEvent.click(send);
    fireEvent.click(send);
  });
  expect(state.proposeCancellation).toHaveBeenCalledTimes(2);
  expect(
    dialog.getByRole<HTMLButtonElement>("button", { name: "Close editor" })
      .disabled,
  ).toBe(true);
  state.refetch.mockRejectedValueOnce(new Error("Synthetic refresh failure"));
  await act(async () => finish({ id: "accepted-cancellation" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByText(messages.cancellationRequestedRefreshFailed),
  ).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.cancelExtra,
    }).disabled,
  ).toBe(true);
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: messages.retry })),
  );
  expect(state.proposeCancellation).toHaveBeenCalledTimes(2);
  expect(screen.getByText(messages.cancellationRequested)).toBeTruthy();
  expect(state.proposeCancellation.mock.calls[1]?.[0]).toMatchObject({
    scope: "ALL",
    tuteeId: undefined,
  });
});

it.each(["en", "zh"] as const)("explains a newly imposed refresh cutoff without discarding the reviewed draft (%s)", async (locale) => {
  futureExtra();
  const text = (locale === "en" ? en : zh).sessionPlanning;
  state.proposeCancellation.mockRejectedValueOnce(new Error(SESSION_REFRESH_BOUNDARY_ERROR));
  show("tutor", locale);
  fireEvent.click(screen.getByRole("button", { name: text.cancelExtra }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: text.review }));
  await act(async () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: text.sendCancellation })));
  expect(screen.getAllByText(text.refreshBoundary).length).toBeGreaterThan(0);
  expect(screen.queryByText(SESSION_REFRESH_BOUNDARY_ERROR)).toBeNull();
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(state.proposeCancellation).toHaveBeenCalledTimes(1);
});

it("blocks a retained cancellation review when current tutor write access is revoked", () => {
  futureExtra();
  const view = show();
  fireEvent.click(screen.getByRole("button", { name: messages.cancelExtra }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.review,
    }),
  );
  state.data!.canTutorWrite = false;
  view.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  expect(
    within(screen.getByRole("dialog")).getByRole<HTMLButtonElement>("button", {
      name: messages.sendCancellation,
    }).disabled,
  ).toBe(true);
  expect(state.proposeCancellation).not.toHaveBeenCalled();
});

it("offers authoritative future extra cancellation in All while keeping it outside Upcoming", () => {
  futureExtra();
  state.data!.windowStart = "2026-10-26";
  state.data!.windowEnd = "2026-11-08";
  const onViewChange = vi.fn();
  const view = render(<NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
    <SessionAgenda role="tutor" view="upcoming" onViewChange={onViewChange} />
  </NextIntlClientProvider>);
  expect(screen.queryByRole("button", { name: messages.cancelExtra })).toBeNull();
  view.rerender(<NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
    <SessionAgenda role="tutor" view="all" onViewChange={onViewChange} />
  </NextIntlClientProvider>);
  const cancel = screen.getByRole<HTMLButtonElement>("button", { name: messages.cancelExtra });
  expect(cancel.disabled).toBe(false);
  fireEvent.click(cancel);
  expect(screen.getByRole("dialog", { name: messages.cancelExtra })).toBeTruthy();
  expect(state.proposeCancellation).not.toHaveBeenCalled();
});

it.each(["en", "zh"] as const)(
  "reviews acceptance and rejection of cancellation without alternatives or splitting (%s)",
  async (locale) => {
    const cohort = futureExtra();
    state.data!.requests = [cancellationRequest()];
    show("tutee", locale);
    const text = locale === "en" ? en.sessionPlanning : zh.sessionPlanning;
    expect(screen.getByText(text.cancellationRequest)).toBeTruthy();
    expect(screen.getByText(text.cancellationPendingHelp)).toBeTruthy();
    expect(screen.queryByRole("button", { name: text.alternative })).toBeNull();
    expect(
      screen.queryByRole("button", { name: text.requestSeparate }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: text.acceptCancellation }),
    );
    expect(state.respond).not.toHaveBeenCalled();
    let dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(new RegExp(cohort.tutees[0]!.name))).toBeTruthy();
    expect(dialog.getByText(text.cancellationReviewHelp)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: text.cancel }));
    expect(state.respond).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: text.declineCancellation }),
    );
    dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(text.declineCancellationHelp)).toBeTruthy();
    await act(async () =>
      fireEvent.click(
        dialog.getByRole("button", { name: text.declineCancellation }),
      ),
    );
    expect(state.respond).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "cancellation-request",
        offerId: "cancellation-offer",
        expectedVersion: 4,
        decision: "REJECT",
      }),
    );
    expect(state.respond.mock.calls[0]?.[0]).toHaveProperty(
      "clientKey",
      expect.any(String),
    );
    expect(state.split).not.toHaveBeenCalled();
  },
);

it.each(["en", "zh"] as const)(
  "requires explicit cancellation agreement on a paused date (%s)",
  (locale) => {
    const cohort = futureExtra();
    state.data!.tutoringPauses = [
      {
        date: cohort.date,
        endDate: cohort.date,
        active: true,
        schedulingEffect: "PAUSE_REGULAR",
      },
    ];
    const text = locale === "en" ? en.sessionPlanning : zh.sessionPlanning;
    show("tutor", locale);
    fireEvent.click(screen.getByRole("button", { name: text.cancelExtra }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: text.review,
      }),
    );
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(text.cancellationExplicitHelp)).toBeTruthy();
    expect(dialog.queryByText(text.cancellationAgreementHelp)).toBeNull();
    expect(state.proposeCancellation).not.toHaveBeenCalled();
  },
);

it("names captured cancellation participants after account combination and accepts the exact offer", async () => {
  const cohort = futureExtra();
  const request = cancellationRequest();
  state.data!.requests = [request];
  // Request actor evidence retains the original ID while execution ownership moves.
  cohort.tutees[0]!.id = "combined-account-tutee";
  show("tutee");
  fireEvent.click(
    screen.getByRole("button", { name: messages.acceptCancellation }),
  );
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(/Remaining Learner/)).toBeTruthy();
  await act(async () =>
    fireEvent.click(
      dialog.getByRole("button", { name: messages.acceptCancellation }),
    ),
  );
  expect(state.respond).toHaveBeenCalledWith(
    expect.objectContaining({
      requestId: request.id,
      offerId: request.currentOffer!.id,
      expectedVersion: request.version,
      decision: "ACCEPT",
    }),
  );
  expect(state.respond.mock.calls[0]?.[0]).toHaveProperty(
    "clientKey",
    expect.any(String),
  );
});
it("interleaves authorized interview and meeting starts without inventing tutoring intervals", () => {
  const events = [
    {
      id: "meeting:later",
      startsAt: new Date("2026-10-26T08:00:00Z"),
      content: <article>Later meeting</article>,
    },
    {
      id: "interview:earlier",
      startsAt: new Date("2026-10-26T06:00:00Z"),
      content: <article>Earlier interview</article>,
    },
    {
      id: "meeting:outside",
      startsAt: new Date("2026-11-10T08:00:00Z"),
      content: <article>Outside window</article>,
    },
  ];
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" supplementalEvents={events} />
    </NextIntlClientProvider>,
  );
  const cards = screen.getAllByRole("article");
  expect(cards.map((card) => card.textContent)).toEqual([
    "Earlier interview",
    expect.stringContaining("Mathematics"),
    "Later meeting",
  ]);
  fireEvent.click(screen.getByRole("tab", { name: messages.needsAttendance }));
  expect(screen.queryByText("Earlier interview")).toBeNull();
  expect(screen.getAllByRole("article")).toHaveLength(1);
});
it.each([false, true])(
  "keeps independent appointments when tutoring has no usable read (denied=%s)",
  (denied) => {
    state.data = denied ? sample() : undefined;
    state.error = {
      data: { code: denied ? "FORBIDDEN" : "INTERNAL_SERVER_ERROR" },
    };
    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <SessionAgenda
          role="tutor"
          supplementalEvents={[
            {
              id: "interview:own",
              startsAt: new Date("2026-10-26T06:00:00Z"),
              content: <article>Authorized interview</article>,
            },
          ]}
        />
      </NextIntlClientProvider>,
    );
    expect(screen.getByText("Authorized interview")).toBeTruthy();
    expect(screen.queryByText("Mathematics + Physics")).toBeNull();
  },
);
it("does not add tutor appointment types to the tutee agenda", () => {
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda
        role="tutee"
        supplementalEvents={[
          {
            id: "interview:own",
            startsAt: new Date("2026-10-26T06:00:00Z"),
            content: <article>Private interview</article>,
          },
        ]}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText("Private interview")).toBeNull();
});
it("places coordination before formal controls and opens attendance only from the exact cohort", async () => {
  show();
  const card = screen.getByRole("article");
  const buttons = within(card).getAllByRole("button");
  expect(buttons[0]?.textContent).toBe("Message to coordinate");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: messages.record }));
  expect((await screen.findByRole("dialog")).textContent).toContain(
    "cohort-synthetic",
  );
  fireEvent.click(screen.getByRole("button", { name: "Close attendance" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});
it.each(["en", "zh"] as const)(
  "gives an unavailable empty-subject cohort a meaningful localized heading in %s",
  (locale) => {
    state.data!.cohorts = [
      {
        ...attendanceOccurrence,
        subjects: [],
        unavailable: true,
        needsAttendance: false,
        canRecordAttendance: false,
      },
    ];
    show("tutor", locale);
    const copy = locale === "en" ? en : zh;
    expect(
      screen.getByRole("heading", {
        level: 3,
        name: copy.sessionPlanning.scheduleUnavailable,
      }),
    ).toBeTruthy();
    for (const heading of screen.getAllByRole("heading"))
      expect(heading.textContent?.trim()).not.toBe("");
  },
);
it.each(["tutor", "tutee"] as const)(
  "does not present a stale program-wide preparation count as %s work",
  (role) => {
    // Older cached responses can still contain the removed global diagnostic.
    Object.assign(state.data!.weeklyPublication, { unavailable: 4 });
    state.data!.cohorts = [{ ...attendanceOccurrence, unavailable: true }];
    show(role);
    expect(screen.queryByText(/weekly arrangement\(s\) need review/)).toBeNull();
    expect(screen.getByText(en.sessionPlanning.scheduleUnavailableHelp)).toBeTruthy();
  },
);
it("keeps the final Sunday and older incomplete attendance reachable", () => {
  state.data!.cohorts = [
    attendanceOccurrence,
    { ...attendanceOccurrence, id: "last-sunday", date: "2026-11-08" },
    {
      ...attendanceOccurrence,
      id: "older",
      date: "2026-10-19",
      subjects: ["Older subject"],
    },
  ];
  show();
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(screen.getByText("Older subject")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: messages.needsAttendance }));
  expect(screen.getByText("Older subject")).toBeTruthy();
});
it("stops historical response prompts on a split request while retaining evidence and formalization", () => {
  const response = {
    id: "delivered-response",
    actorKey: "tutee:delivered",
    name: "Delivered Learner",
    state: "PENDING" as const,
    deadline: new Date("2099-01-02T07:00:00Z"),
    deliveredAt: new Date("2099-01-01T07:00:00Z"),
    acceptedBy: null,
    isMe: false,
  };
  const request: Agenda["requests"][number] = {
    id: "split-request",
    version: 4,
    planId: "plan-synthetic",
    cohortId: "cohort-synthetic",
    kind: "RESCHEDULE",
    scope: "ALL",
    status: "PENDING",
    stage: 1,
    participantIds: ["delivered", "undelivered"],
    currentOffer: {
      id: "split-offer",
      date: "2099-01-04",
      startMin: 900,
      endMin: 945,
      roomId: null,
      online: true,
      startsAt: new Date("2099-01-04T07:00:00Z"),
      endsAt: new Date("2099-01-04T07:45:00Z"),
      cutoffAt: new Date("2099-01-03T07:00:00Z"),
      schoolClosed: false,
      requiresExplicitAcceptance: false,
      responses: [
        response,
        {
          ...response,
          id: "undelivered-response",
          actorKey: "tutee:undelivered",
          name: "Undelivered Learner",
          deadline: null,
          deliveredAt: null,
        },
      ],
      myResponse: null,
      canReject: false,
      canRequestSplit: false,
    },
  };
  state.data!.requests = [request];
  const ui = () => (
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>
  );
  const view = render(ui());
  const deadline = screen.getByText(/^Respond by /);
  const remaining = screen.getByText(/ h \d+ min remaining$/);
  const delivery = screen.getByText(messages.deliveryPending);
  // Suspending a request retains its response evidence and original deadlines.
  state.data!.requests = [{ ...request, status: "SPLIT_REQUESTED" }];
  view.rerender(ui());
  expect(deadline.isConnected).toBe(false);
  expect(remaining.isConnected).toBe(false);
  expect(delivery.isConnected).toBe(false);
  expect(screen.queryByText(messages.checking)).toBeNull();
  expect(screen.getByText(/Delivered Learner/)).toBeTruthy();
  expect(screen.getByText(/Undelivered Learner/)).toBeTruthy();
  expect(screen.getByText(messages.splitHelp)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.formalizeSplit,
    }).disabled,
  ).toBe(false);
  expect(state.respond).not.toHaveBeenCalled();
  expect(state.formalize).not.toHaveBeenCalled();
});
it.each(["en", "zh"] as const)(
  "gives %s learners suggestions without tutor proposal or attendance actions",
  (locale) => {
    state.data!.canTutorWrite = false;
    state.data!.cohorts = [
      {
        ...attendanceOccurrence,
        startsAt: new Date("2099-01-01T07:00:00Z"),
        endsAt: new Date("2099-01-01T07:45:00Z"),
        canRecordAttendance: false,
      },
    ];
    show("tutee", locale);
    const text = locale === "en" ? en.sessionPlanning : zh.sessionPlanning;
    expect(screen.getByRole("button", { name: text.suggest })).toBeTruthy();
    expect(screen.queryByRole("button", { name: text.reschedule })).toBeNull();
    expect(screen.queryByRole("button", { name: text.record })).toBeNull();
  },
);
it("reviews scope and clocks before sending an extra, then preserves saved read recovery", async () => {
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  show();
  fireEvent.click(screen.getByRole("button", { name: messages.addExtra }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Remaining Learner")).toBeTruthy();
  fireEvent.change(within(dialog).getByLabelText(messages.end), {
    target: { value: "17:00" },
  });
  expect(
    within(dialog).getByLabelText<HTMLInputElement>(messages.start).value,
  ).toBe("16:15");
  await act(async () =>
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.review }),
    ),
  );
  expect(within(dialog).getByText(/B202/)).toBeTruthy();
  expect(state.propose).not.toHaveBeenCalled();
  state.refetch.mockRejectedValueOnce(new Error("Synthetic read failure"));
  await act(async () =>
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.sendProposal }),
    ),
  );
  expect(state.propose).toHaveBeenCalledOnce();
  expect(state.propose.mock.calls[0]?.[0]).toMatchObject({
    cohortId: "cohort-synthetic",
    expectedVersion: 7,
    kind: "EXTRA",
    startMin: 975,
    roomId: "allocated",
  });
  expect(screen.getByText(messages.savedRefreshFailed)).toBeTruthy();
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: messages.retry })),
  );
  expect(state.propose).toHaveBeenCalledOnce();
});
it("conceals retained personal data after authoritative access loss", () => {
  const view = show();
  state.error = { data: { code: "FORBIDDEN" } };
  view.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText("Remaining Learner")).toBeNull();
  expect(screen.getByText(messages.denied)).toBeTruthy();
});

it("reviews only the selected learner and never sends when allocation fails", async () => {
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.data!.cohorts[0]!.tutees.push({ id: "second", name: "Second Learner", excuse: null });
  show();
  fireEvent.click(screen.getByRole("button", { name: messages.addExtra }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox", { name: messages.includeAll }));
  fireEvent.change(dialog.getByLabelText(messages.learner), {
    target: { value: "second" },
  });
  state.previewLocation.mockRejectedValueOnce(
    new Error("Synthetic room shortage"),
  );
  await act(async () =>
    fireEvent.click(dialog.getByRole("button", { name: messages.review })),
  );
  expect(dialog.getByText(messages.allocationFailed)).toBeTruthy();
  expect(
    dialog.queryByRole("button", { name: messages.sendProposal }),
  ).toBeNull();
  expect(state.propose).not.toHaveBeenCalled();
  fireEvent.change(dialog.getByLabelText(messages.location), {
    target: { value: "online" },
  });
  await act(async () =>
    fireEvent.click(dialog.getByRole("button", { name: messages.review })),
  );
  expect(state.previewLocation).toHaveBeenLastCalledWith(
    expect.objectContaining({ scope: "ONE", tuteeId: "second", online: true }),
    { staleTime: 0 },
  );
  await act(async () =>
    fireEvent.click(
      dialog.getByRole("button", { name: messages.sendProposal }),
    ),
  );
  expect(state.propose).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: "ONE",
      tuteeId: "second",
      online: true,
      roomId: null,
    }),
  );
});

it("admits one allocation preview while repeated Review clicks are pending", async () => {
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  let finish!: (value: {
    roomId: string;
    roomName: string;
    online: boolean;
  }) => void;
  state.previewLocation.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  show();
  fireEvent.click(screen.getByRole("button", { name: messages.addExtra }));
  const button = screen.getByRole("button", { name: messages.review });
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(state.previewLocation).toHaveBeenCalledOnce();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Close editor" })
      .disabled,
  ).toBe(true);
  await act(async () =>
    finish({ roomId: "allocated", roomName: "B202", online: false }),
  );
  expect(screen.getByText(/B202/)).toBeTruthy();
});
it("requires explicit resume or discard when switching exact attendance contexts", async () => {
  state.data!.cohorts.push({
    ...attendanceOccurrence,
    id: "second-cohort",
    subjects: ["Second subject"],
  });
  show();
  fireEvent.click(screen.getAllByRole("button", { name: messages.record })[0]!);
  fireEvent.click(await screen.findByRole("button", { name: "Close attendance" }));
  fireEvent.click(screen.getAllByRole("button", { name: messages.record })[1]!);
  expect(screen.getByRole("dialog").textContent).toContain(messages.switchHelp);
  fireEvent.click(screen.getByRole("button", { name: messages.resume }));
  expect(screen.getByRole("dialog").textContent).toContain("cohort-synthetic");
  fireEvent.click(screen.getByRole("button", { name: "Close attendance" }));
  fireEvent.click(screen.getAllByRole("button", { name: messages.record })[1]!);
  fireEvent.click(screen.getByRole("button", { name: messages.discard }));
  expect(screen.getByRole("dialog").textContent).toContain("second-cohort");
});
it("preserves the captured draft subjects in the dialog title when reopening an unfinished attendance draft after an agenda refresh", async () => {
  const view = show();
  fireEvent.click(screen.getByRole("button", { name: messages.record }));
  const initialTitle = messages.attendanceTitle.replace(
    "{subjects}",
    attendanceOccurrence.subjects.join(" + "),
  );
  expect(
    (await screen.findByRole("dialog")).getAttribute("aria-label"),
  ).toBe(initialTitle);
  fireEvent.click(
    await screen.findByRole("button", { name: "Close attendance" }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();

  // Background refresh updates the cohort's subjects while the draft stays closed.
  state.data = {
    ...state.data!,
    cohorts: [
      {
        ...attendanceOccurrence,
        subjects: ["Refreshed Subject"],
      },
    ],
  };
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={en}
    >
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: messages.record }));
  expect(screen.getByRole("dialog").getAttribute("aria-label")).toBe(
    initialTitle,
  );
});
it("keeps explicitly agreed closed-day sessions visible and warns in a new-time editor", () => {
  state.data!.cohorts = [
    {
      ...attendanceOccurrence,
      kind: "EXTRA",
      startsAt: new Date("2099-01-01T07:00:00Z"),
      rescheduled: true,
      schoolClosed: true,
    },
  ];
  state.data!.schoolCalendarDays = [
    {
      date: attendanceOccurrence.date,
      isSchoolDay: false,
      timetableWeekday: null,
      active: true,
    },
  ];
  show();
  expect(screen.getByText(messages.schoolClosed)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: messages.addExtra }));
  expect(
    within(screen.getByRole("dialog")).getByText(messages.schoolClosedProposal),
  ).toBeTruthy();
});
it("offers separate rescheduling after an ALL rejection budget is spent, with a named review", async () => {
  const response = {
    id: "response",
    actorKey: "tutee:remaining",
    name: "Remaining Learner",
    state: "PENDING" as const,
    deadline: new Date("2099-01-02T07:00:00Z"),
    deliveredAt: new Date("2099-01-01T07:00:00Z"),
    acceptedBy: null,
    isMe: true,
  };
  state.data!.requests = [
    {
      id: "request",
      version: 3,
      planId: "plan-synthetic",
      cohortId: "cohort-synthetic",
      kind: "RESCHEDULE",
      scope: "ALL",
      status: "PENDING",
      stage: 1,
      participantIds: ["remaining"],
      currentOffer: {
        id: "offer",
        date: "2099-01-04",
        startMin: 900,
        endMin: 945,
        roomId: null,
        online: true,
        startsAt: new Date("2099-01-04T07:00:00Z"),
        endsAt: new Date("2099-01-04T07:45:00Z"),
        cutoffAt: new Date("2099-01-03T07:00:00Z"),
        schoolClosed: false,
        requiresExplicitAcceptance: false,
        responses: [response],
        myResponse: response,
        canReject: false,
        canRequestSplit: true,
      },
    },
  ];
  show();
  expect(
    screen.queryByRole("button", { name: messages.alternative }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.requestSeparate }),
  );
  expect(state.split).not.toHaveBeenCalled();
  await act(async () =>
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.requestSeparate,
      }),
    ),
  );
  expect(state.split).toHaveBeenCalledOnce();
  expect(state.split.mock.calls[0]?.[0]).toMatchObject({
    requestId: "request",
    expectedVersion: 3,
  });
});

it.each([
  ["en", true],
  ["en", false],
  ["zh", true],
  ["zh", false],
] as const)("reviews the exact explicit-only offer location and cutoff before accepting (%s, online=%s)", async (locale, online) => {
  const text = locale === "en" ? en.sessionPlanning : zh.sessionPlanning;
  const source = state.data!.cohorts[0]!;
  const learner = source.tutees[0]!;
  const cutoffAt = new Date("2099-01-03T07:00:00Z");
  const response = {
    id: "exact-location-response", actorKey: `tutee:${learner.id}`, name: learner.name,
    state: "PENDING" as const, deadline: null, deliveredAt: null, acceptedBy: null, isMe: true,
  };
  const request: Agenda["requests"][number] = {
    id: "exact-location-request", version: 7, planId: source.planId, cohortId: source.id,
    kind: "RESCHEDULE", scope: "ONE", status: "PENDING", stage: 1, participantIds: [learner.id],
    currentOffer: {
      id: "captured-location-offer", date: "2099-01-04", startMin: 950, endMin: 995,
      roomId: online ? null : "offer-room", online,
      startsAt: new Date("2099-01-04T07:50:00Z"), endsAt: new Date("2099-01-04T08:35:00Z"),
      cutoffAt, schoolClosed: false, requiresExplicitAcceptance: true,
      responses: [response], myResponse: response, canReject: true, canRequestSplit: false,
    },
  };
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  state.data!.rooms.push({ id: "offer-room", name: "B202" });
  state.data!.cohorts = [{ ...source, date: "2099-01-03", startsAt: cutoffAt,
    endsAt: new Date("2099-01-03T07:45:00Z"), roomId: "room", roomName: "A101",
    canRecordAttendance: false, needsAttendance: false }];
  state.data!.tutoringPauses = [{ date: "2099-01-04", endDate: "2099-01-04", active: true, schedulingEffect: "PAUSE_REGULAR" }];
  state.data!.requests = [request];
  const view = show("tutee", locale);
  const accept = screen.getByRole("button", { name: text.accept });
  const card = accept.closest("article")!;
  const expectedLocation = `${text.location}: ${online ? text.online : "B202"}`;
  const formattedCutoff = new Intl.DateTimeFormat(locale, {
    timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short",
  }).format(cutoffAt);
  const exactRequirement = text.explicitBy.replace("{deadline}", formattedCutoff);
  function verifyTerms(container: HTMLElement) {
    expect(within(container).getByText(expectedLocation)).toBeTruthy();
    const requirement = within(container).getByText(text.requiresExplicit).closest("p")!;
    expect(requirement.textContent).toContain(exactRequirement);
    expect(within(container).queryByText(text.deliveryPending)).toBeNull();
    expect(container.textContent).not.toMatch(/short.notice|临近开始|24.?hour|24\s*小时/i);
  }
  verifyTerms(card);
  expect(state.respond).not.toHaveBeenCalled();
  fireEvent.click(accept);
  const dialog = screen.getByRole("dialog", { name: text.accept });
  verifyTerms(dialog);
  expect(state.respond).not.toHaveBeenCalled();
  // A live read can change while the user reviews. Confirmation must submit
  // exactly the disclosed offer/version, never silently retarget that decision.
  state.data = { ...state.data!, requests: [{ ...request, version: 8,
    currentOffer: { ...request.currentOffer!, id: "replacement-location-offer", online: !online,
      roomId: online ? "room" : null, cutoffAt: new Date("2099-01-05T07:00:00Z") } }] };
  view.rerender(<NextIntlClientProvider locale={locale} timeZone="Asia/Shanghai" messages={locale === "en" ? en : zh}>
    <SessionAgenda role="tutee" />
  </NextIntlClientProvider>);
  verifyTerms(dialog);
  expect(state.respond).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: text.accept })));
  expect(state.respond).toHaveBeenCalledOnce();
  expect(state.respond.mock.calls[0]?.[0]).toMatchObject({
    requestId: request.id, expectedVersion: 7, offerId: "captured-location-offer", decision: "ACCEPT",
  });
});

function pendingPhysicalConsent(roomAvailable: boolean) {
  const source = state.data!.cohorts[0]!;
  const learner = source.tutees[0]!;
  const cutoffAt = new Date("2099-01-03T07:00:00Z");
  const response = { id: "physical-response", actorKey: `tutee:${learner.id}`, name: learner.name,
    state: "PENDING" as const, deadline: null, deliveredAt: null, acceptedBy: null, isMe: true };
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  state.data!.cohorts = [{ ...source, date: "2099-01-03", startsAt: cutoffAt,
    endsAt: new Date("2099-01-03T07:45:00Z"), roomId: "room", roomName: "A101",
    canRecordAttendance: false, needsAttendance: false }];
  if (roomAvailable) state.data!.rooms.push({ id: "requested-room", name: "B202" });
  state.data!.requests = [{
    id: "physical-request", version: 2, planId: source.planId, cohortId: source.id,
    kind: "RESCHEDULE", scope: "ONE", status: "PENDING", stage: 3, participantIds: [learner.id],
    currentOffer: {
      id: "physical-offer", date: "2099-01-04", startMin: 950, endMin: 995,
      roomId: "requested-room", online: false,
      startsAt: new Date("2099-01-04T07:50:00Z"), endsAt: new Date("2099-01-04T08:35:00Z"),
      cutoffAt, schoolClosed: false, requiresExplicitAcceptance: true,
      responses: [response], myResponse: response, canReject: true, canRequestSplit: false,
    },
  }];
}

it.each(["en", "zh"] as const)("keeps unknown physical room visible without relabelling it Online and still permits non-binding acceptance (%s)", (locale) => {
  const text = locale === "en" ? en.sessionPlanning : zh.sessionPlanning;
  pendingPhysicalConsent(false);
  show("tutee", locale);
  const accept = screen.getByRole<HTMLButtonElement>("button", { name: text.accept });
  const card = accept.closest("article")!;
  expect(within(card).getByText(`${text.location}: ${text.locationUnavailable}`)).toBeTruthy();
  expect(within(card).queryByText(`${text.location}: ${text.online}`)).toBeNull();
  expect(within(card).queryByText(`${text.location}: ${text.noRoom}`)).toBeNull();
  expect(within(card).queryByText(`${text.location}: A101`)).toBeNull();
  expect(accept.disabled).toBe(false);
  fireEvent.click(accept);
  expect(within(screen.getByRole("dialog", { name: text.accept })).getByText(`${text.location}: ${text.locationUnavailable}`)).toBeTruthy();
});

it.each(["en", "zh"] as const)("permits non-binding confirmation if the captured physical room disappears during acceptance review (%s)", async (locale) => {
  const text = locale === "en" ? en.sessionPlanning : zh.sessionPlanning;
  pendingPhysicalConsent(true);
  const view = show("tutee", locale);
  fireEvent.click(screen.getByRole("button", { name: text.accept }));
  const dialog = screen.getByRole("dialog", { name: text.accept });
  expect(within(dialog).getByText(`${text.location}: B202`)).toBeTruthy();
  expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: text.accept }).disabled).toBe(false);
  state.data = { ...state.data!, rooms: state.data!.rooms.filter((room) => room.id !== "requested-room") };
  view.rerender(<NextIntlClientProvider locale={locale} timeZone="Asia/Shanghai" messages={locale === "en" ? en : zh}>
    <SessionAgenda role="tutee" />
  </NextIntlClientProvider>);
  expect(within(dialog).getByText(`${text.location}: ${text.locationUnavailable}`)).toBeTruthy();
  expect(within(dialog).queryByText(`${text.location}: ${text.online}`)).toBeNull();
  expect(within(dialog).queryByText(`${text.location}: ${text.noRoom}`)).toBeNull();
  const confirm = within(dialog).getByRole<HTMLButtonElement>("button", { name: text.accept });
  expect(confirm.disabled).toBe(false);
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect(state.respond).toHaveBeenCalledWith(
    expect.objectContaining({
      requestId: "physical-request",
      offerId: "physical-offer",
      decision: "ACCEPT",
    }),
  );
});

it("prompts when no physical classroom is free and still allows submitting without a bound room", async () => {
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.previewLocation.mockResolvedValueOnce({
    roomId: null,
    roomName: null,
    online: false,
    roomUnavailable: true,
    oddTime: false,
  });
  show();
  fireEvent.click(screen.getByRole("button", { name: messages.reschedule }));
  const dialog = within(screen.getByRole("dialog"));
  await act(async () => {
    fireEvent.click(dialog.getByRole("button", { name: messages.review }));
  });
  expect(dialog.getByText(messages.roomUnavailablePrompt)).toBeTruthy();
  expect(dialog.getByText(`${messages.location}: ${messages.noRoom}`)).toBeTruthy();
  await act(async () => {
    fireEvent.click(dialog.getByRole("button", { name: messages.sendProposal }));
  });
  expect(state.propose).toHaveBeenCalledWith(
    expect.objectContaining({ roomId: null, online: false }),
  );
});

it("prompts for explicit intent confirmation when scheduling at an odd time such as 01:00", async () => {
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.previewLocation.mockResolvedValueOnce({
    roomId: "allocated",
    roomName: "B202",
    online: false,
    roomUnavailable: false,
    oddTime: true,
  });
  show();
  fireEvent.click(screen.getByRole("button", { name: messages.reschedule }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(messages.start), {
    target: { value: "01:00" },
  });
  expect(dialog.getByText(/01:00–01:45/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(dialog.getByRole("button", { name: messages.review }));
  });
  const send = dialog.getByRole<HTMLButtonElement>("button", {
    name: messages.sendProposal,
  });
  expect(send.disabled).toBe(true);
  fireEvent.click(dialog.getByRole("checkbox", { name: /01:00–01:45/ }));
  expect(send.disabled).toBe(false);
  await act(async () => {
    fireEvent.click(send);
  });
  expect(state.propose).toHaveBeenCalledWith(
    expect.objectContaining({ startMin: 60 }),
  );
});

it.each(["en", "zh"] as const)(
  "keeps a SENT action-required outage visible with exact original/proposed context in %s and no retroactive action",
  (locale) => {
    const originalStartsAt = "2026-10-29T07:00:00.000Z";
    const startsAt = "2026-10-30T08:00:00.000Z";
    state.data!.notices = [
      {
        id: "missed-deadline",
        requestId: "expired-request",
        event: "deadline_missed",
        status: "SENT",
        lastError: null,
        acceptedAt: new Date("2026-10-30T10:00:00Z"),
        createdAt: new Date("2026-10-30T09:00:00Z"),
        actionRequired: true,
        context: {
          subjectLabel: "Synthetic Physics",
          timeZone: "Asia/Shanghai",
          originalStartsAt,
          startsAt,
          endsAt: "2026-10-30T08:45:00.000Z",
          outcomeReason: "MISSED_AUTOMATIC_RESPONSE_WINDOW",
        },
      },
    ];
    show("tutor", locale);
    const text = locale === "en" ? en.sessionPlanning : zh.sessionPlanning;
    const warning = screen.getByRole("alert");
    expect(within(warning).getByText(text.deadlineMissedTitle)).toBeTruthy();
    expect(within(warning).getByText(text.deadlineMissedHelp)).toBeTruthy();
    expect(within(warning).getByText("Synthetic Physics")).toBeTruthy();
    for (const value of [originalStartsAt, startsAt])
      expect(
        warning.querySelector(`time[datetime="${value}"]`)?.textContent,
      ).toBe(
        new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: "Asia/Shanghai",
        }).format(new Date(value)),
      );
    expect(within(warning).queryByRole("button")).toBeNull();
    expect(
      screen.queryByRole("button", { name: text.retryDelivery }),
    ).toBeNull();
    expect(state.respond).not.toHaveBeenCalled();
    expect(state.propose).not.toHaveBeenCalled();
  },
);
it("keeps the outage outcome separate from failed essential delivery and its transport-only retry", () => {
  state.data!.notices = [
    {
      id: "failed-outage-notice",
      requestId: "expired-request",
      event: "deadline_missed",
      status: "FAILED",
      lastError: "Synthetic mail failure",
      acceptedAt: null,
      createdAt: new Date("2026-10-30T09:00:00Z"),
      actionRequired: true,
      context: { outcomeReason: "MISSED_AUTOMATIC_RESPONSE_WINDOW" },
    },
  ];
  show();
  expect(screen.getByText(messages.deadlineMissedHelp)).toBeTruthy();
  expect(screen.getByText(messages.noticeFailed)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: messages.retryDelivery }),
  ).toBeTruthy();
  expect(state.respond).not.toHaveBeenCalled();
});
it("distinguishes undelivered, explicit short-notice and elapsed response windows", () => {
  const now = new Date("2026-10-29T08:00:00Z");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      {children}
    </NextIntlClientProvider>
  );
  const view = render(
    <SessionResponseDeadline deadline={null} deliveredAt={null} now={now} />,
    { wrapper },
  );
  expect(screen.getByText(messages.deliveryPending)).toBeTruthy();
  view.rerender(
    <SessionResponseDeadline
      deadline={null}
      deliveredAt={now}
      cutoffAt={new Date("2026-10-29T09:00:00Z")}
      now={now}
    />,
  );
  expect(screen.queryByText(messages.deliveryPending)).toBeNull();
  view.rerender(
    <SessionResponseDeadline deadline={now} deliveredAt={now} now={now} />,
  );
  expect(screen.getByText(messages.checking)).toBeTruthy();
  expect(state.respond).not.toHaveBeenCalled();
});

function UnifiedAgenda({ role = "tutor" }: { role?: "tutor" | "tutee" }) {
  const [view, setView] = useState<ScheduleView>("upcoming");
  return (
    <SessionAgenda
      role={role}
      view={view}
      onViewChange={setView}
      renderOverview={(overview) => (
        <section aria-label="Overview test">
          <button disabled={!overview.canAddExtra} onClick={overview.openExtra}>
            Global extra
          </button>
          {overview.items.map((item) => (
            <div key={item.id}>
              {item.title}
              {item.action}
            </div>
          ))}
        </section>
      )}
    />
  );
}
it("keeps ended missing attendance in Upcoming and its overview, preserving a draft across filters", async () => {
  state.data!.cohorts = [
    {
      ...attendanceOccurrence,
      date: "2026-10-19",
      startsAt: new Date("2026-10-19T07:00:00Z"),
      endsAt: new Date("2026-10-19T07:45:00Z"),
      needsAttendance: true,
    },
    {
      ...attendanceOccurrence,
      id: "recorded",
      subjects: ["Already recorded"],
      status: "RECORDED",
      needsAttendance: false,
      canRecordAttendance: false,
    },
  ];
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );
  expect(
    screen
      .getByRole("button", { name: en.unifiedSchedule.filter.upcoming })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(screen.queryByText("Already recorded")).toBeNull();
  const overdue = document.getElementById("session-cohort-synthetic")!;
  expect(overdue.className).toContain("border-l-yellow-400");
  expect(
    within(overdue).getByText(en.agendaEvents.needsAction).className,
  ).toContain("bg-yellow-100");
  expect(
    within(overdue).getByText(en.agendaEvents.attendanceNeeded),
  ).toBeTruthy();
  expect(within(overdue).queryByText(en.agendaEvents.completed)).toBeNull();
  fireEvent.click(
    within(screen.getByRole("region", { name: "Overview test" })).getByRole(
      "button",
      { name: messages.record },
    ),
  );
  const draft = await screen.findByRole("dialog");
  fireEvent.click(
    screen.getByRole("button", { name: en.unifiedSchedule.filter.history }),
  );
  expect(screen.getByRole("dialog")).toBe(draft);
  expect(screen.getByText("Already recorded")).toBeTruthy();
  expect(document.getElementById("session-recorded")!.className).toContain(
    "border-l-green-400",
  );
  expect(
    within(document.getElementById("session-recorded")!).getByText(
      en.agendaEvents.completed,
    ),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: en.unifiedSchedule.filter.all }),
  );
  expect(screen.getByRole("dialog")).toBe(draft);
  expect(document.querySelectorAll("#session-cohort-synthetic")).toHaveLength(
    1,
  );
});
it.each([
  ["en", en, "Thu"],
  ["zh", zh, "周四"],
] as const)("extra picker shows the recurring slot and preserves the selected dated source in %s", async (locale, catalog, weekday) => {
  const future = {
    ...attendanceOccurrence,
    id: "future-source",
    version: 9,
    subjects: ["Future pairing"],
    date: "2099-01-01",
    startMin: 1020,
    endMin: 1065,
    startsAt: new Date("2099-01-01T09:00:00Z"),
    endsAt: new Date("2099-01-01T09:45:00Z"),
    rescheduled: true,
    recurringSchedule: { scheduleConfirmed: true, dayOfWeek: 4, startMin: 950, endMin: 995 },
    needsAttendance: false,
    canRecordAttendance: false,
  };
  state.data!.cohorts.push(future, {
    ...future,
    id: "later-source",
    version: 12,
    date: "2099-01-08",
    startsAt: new Date("2099-01-08T09:00:00Z"),
    endsAt: new Date("2099-01-08T09:45:00Z"),
  });
  render(
    <NextIntlClientProvider locale={locale} timeZone="Asia/Shanghai" messages={catalog}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Global extra" }));
  const picker = screen.getByRole("dialog");
  expect(
    within(picker).getAllByRole("button", {
      name: catalog.unifiedSchedule.chooseSession,
    }),
  ).toHaveLength(2);
  // Dated moves and mapped school days must not become the weekly slot label.
  expect(within(picker).getAllByText(`${weekday} 15:50–16:35`)).toHaveLength(2);
  expect(picker.textContent).not.toContain("2099");
  expect(picker.textContent).not.toContain("17:00");
  fireEvent.click(
    within(picker).getAllByRole("button", {
      name: catalog.unifiedSchedule.chooseSession,
    })[0]!,
  );
  expect(screen.getByRole("dialog").textContent).toContain("Future pairing");
  expect(state.propose).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(catalog.sessionPlanning.date), { target: { value: "2099-01-15" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: catalog.sessionPlanning.review }));
  });
  expect(state.previewLocation).toHaveBeenCalledWith(expect.objectContaining({
    cohortId: "future-source", expectedVersion: 9, date: "2099-01-15", kind: "EXTRA",
  }), { staleTime: 0 });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: catalog.sessionPlanning.sendProposal }));
  });
  expect(state.propose).toHaveBeenCalledWith(expect.objectContaining({
    cohortId: "future-source", expectedVersion: 9, date: "2099-01-15", kind: "EXTRA",
  }));
});

it("does not invent a recurring slot when the pairing schedule is unavailable", () => {
  futureExtra();
  state.data!.cohorts[0]!.recurringSchedule = null;
  render(<NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}><UnifiedAgenda /></NextIntlClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Global extra" }));
  const picker = screen.getByRole("dialog");
  expect(within(picker).getByText(messages.scheduleUnavailable)).toBeTruthy();
  expect(picker.textContent).not.toContain("2099");
});

it("a denied history read conceals tutoring caches while keeping independent filters and pagination", () => {
  state.historyError = { data: { code: "FORBIDDEN" } };
  const onViewChange = vi.fn();
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda
        role="tutor"
        view="history"
        onViewChange={onViewChange}
        supplementalEvents={[
          {
            id: "meeting-independent",
            startsAt: new Date(),
            content: <article>Independent meeting</article>,
          },
        ]}
        pagination={<button>More independent events</button>}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText("Remaining Learner")).toBeNull();
  expect(screen.getByText("Independent meeting")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "More independent events" }),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: en.unifiedSchedule.filter.all }),
  );
  expect(onViewChange).toHaveBeenCalledWith("all");
  fireEvent.click(screen.getByRole("button", { name: messages.retry }));
  expect(state.historyRetry).toHaveBeenCalledOnce();
});

it.each([
  ["en", en, "Jan 1, 2099 · Thu 15:00–15:45"],
  ["zh", zh, "2099年1月1日 · 周四 15:00–15:45"],
] as const)("hides a paused card while keeping its source available for an extra exception in %s", (locale, catalog, expectedSlot) => {
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  state.data!.tutoringPauses = [{ date: "2099-01-01", endDate: "2099-01-14", schedulingEffect: "PAUSE_REGULAR", active: true }];
  state.data!.cohorts = [{ ...attendanceOccurrence, date: "2099-01-01", status: "CANCELLED", tutoringPaused: true,
    canArrangeException: true, pausedTutees: attendanceOccurrence.tutees, tutees: [], needsAttendance: false, canRecordAttendance: false,
    startsAt: new Date("2099-01-01T07:00:00Z"), endsAt: new Date("2099-01-01T07:45:00Z") }];
  render(<NextIntlClientProvider locale={locale} timeZone="Asia/Shanghai" messages={catalog}><UnifiedAgenda /></NextIntlClientProvider>);
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.queryByRole("button", { name: catalog.sessionPlanning.record })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Global extra" }));
  const picker = screen.getByRole("dialog");
  expect(within(picker).getByText(expectedSlot)).toBeTruthy();
  fireEvent.click(within(picker).getByRole("button", { name: catalog.sessionPlanning.arrangeException }));
  expect(screen.getByRole("dialog").textContent).toContain(catalog.sessionPlanning.tutoringPauseProposal);
  expect(state.propose).not.toHaveBeenCalled();
});

it.each([
  ["en", en, "Tue 17:10–17:55", "Nov 24, 2026 · Tue 17:10–17:55", "Nov 28, 2026 · Sat 17:10–17:55"],
  ["zh", zh, "周二 17:10–17:55", "2026年11月24日 · 周二 17:10–17:55", "2026年11月28日 · 周六 17:10–17:55"],
] as const)(
  "shows the detailed date before the weekday only on arrange-exception rows in %s",
  (locale, catalog, recurringSlot, pausedRegularSlot, pausedMappedSlot) => {
    const recurringSchedule = {
      scheduleConfirmed: true,
      dayOfWeek: 2,
      startMin: 1030,
      endMin: 1075,
    };
    state.data!.cohorts = [
      {
        ...attendanceOccurrence,
        id: "normal-extra-source",
        subjects: ["AP Chemistry"],
        date: "2099-12-01",
        startMin: 1030,
        endMin: 1075,
        startsAt: new Date("2099-12-01T09:10:00Z"),
        endsAt: new Date("2099-12-01T09:55:00Z"),
        recurringSchedule,
        needsAttendance: false,
        canRecordAttendance: false,
      },
      {
        ...attendanceOccurrence,
        id: "paused-regular-source",
        subjects: ["AP Chemistry"],
        date: "2026-11-24",
        startMin: 1030,
        endMin: 1075,
        startsAt: new Date("2099-11-24T09:10:00Z"),
        endsAt: new Date("2099-11-24T09:55:00Z"),
        status: "CANCELLED",
        tutoringPaused: true,
        canArrangeException: true,
        pausedTutees: [{ id: "carys", name: "Carys yu" }],
        tutees: [],
        recurringSchedule,
        needsAttendance: false,
        canRecordAttendance: false,
      },
      {
        ...attendanceOccurrence,
        id: "paused-mapped-source",
        subjects: ["AP Chemistry"],
        date: "2026-11-28",
        startMin: 1030,
        endMin: 1075,
        startsAt: new Date("2099-11-28T09:10:00Z"),
        endsAt: new Date("2099-11-28T09:55:00Z"),
        status: "CANCELLED",
        tutoringPaused: true,
        canArrangeException: true,
        pausedTutees: [{ id: "carys", name: "Carys yu" }],
        tutees: [],
        recurringSchedule,
        needsAttendance: false,
        canRecordAttendance: false,
      },
    ];
    render(
      <NextIntlClientProvider locale={locale} timeZone="Asia/Shanghai" messages={catalog}>
        <UnifiedAgenda />
      </NextIntlClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Global extra" }));
    const picker = screen.getByRole("dialog");
    expect(within(picker).getByText(recurringSlot)).toBeTruthy();
    expect(within(picker).getByText(pausedRegularSlot)).toBeTruthy();
    expect(within(picker).getByText(pausedMappedSlot)).toBeTruthy();
    expect(picker.textContent).not.toContain("2099");
  },
);

it.each(["tutor", "tutee"] as const)("keeps only confirmed upcoming session cards while retaining cancelled evidence for %s", (role) => {
  const scheduled = futureExtra();
  state.data!.cohorts = [
    { ...scheduled, id: "regular", kind: "REGULAR", subjects: ["Regular lesson"] },
    { ...scheduled, id: "extra", subjects: ["Confirmed extra"] },
    { ...scheduled, id: "rescheduled", kind: "REGULAR", rescheduled: true, subjects: ["Confirmed reschedule"] },
    { ...scheduled, id: "cancelled", status: "CANCELLED", subjects: ["Cancelled lesson"] },
    { ...scheduled, id: "paused", status: "CANCELLED", tutoringPaused: true, subjects: ["Paused lesson"] },
  ];
  render(<NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}><UnifiedAgenda role={role} /></NextIntlClientProvider>);
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(document.getElementById("session-regular")).toBeTruthy();
  expect(document.getElementById("session-extra")).toBeTruthy();
  expect(document.getElementById("session-rescheduled")).toBeTruthy();
  expect(document.getElementById("session-cancelled")).toBeNull();
  expect(document.getElementById("session-paused")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: en.unifiedSchedule.filter.all }));
  expect(document.getElementById("session-cancelled")).toBeTruthy();
  expect(document.getElementById("session-paused")).toBeTruthy();
});

it.each(["tutor", "tutee"] as const)("hides cancelled cards in the default week without losing ended attendance for %s", (role) => {
  state.data!.cohorts.push(
    { ...attendanceOccurrence, id: "cancelled", status: "CANCELLED", needsAttendance: false, canRecordAttendance: false },
    { ...attendanceOccurrence, id: "paused", status: "CANCELLED", tutoringPaused: true, needsAttendance: false, canRecordAttendance: false },
  );
  show(role);
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(document.getElementById("session-cohort-synthetic")).toBeTruthy();
  expect(document.getElementById("session-cancelled")).toBeNull();
  expect(document.getElementById("session-paused")).toBeNull();
});

it("preserves ended cancellation evidence in History", () => {
  state.data!.cohorts = [{ ...attendanceOccurrence, status: "CANCELLED", needsAttendance: false,
    canRecordAttendance: false, date: "2000-01-01", startsAt: new Date("2000-01-01T07:00:00Z"), endsAt: new Date("2000-01-01T07:45:00Z") }];
  render(<NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}><UnifiedAgenda /></NextIntlClientProvider>);
  expect(screen.queryByRole("article")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: en.unifiedSchedule.filter.history }));
  const card = screen.getByRole("article");
  expect(within(card).queryByRole("button", { name: messages.record })).toBeNull();
  expect(within(card).queryByRole("button", { name: messages.reschedule })).toBeNull();
});

it.each([false, true])("reveals a linked future cancellation in All and an ended cancellation in History (paused: %s)", (tutoringPaused) => {
  const future = futureExtra();
  state.data!.cohorts = [
    { ...future, id: "cancelled-future", status: "CANCELLED", tutoringPaused },
    { ...future, id: "cancelled-past", status: "CANCELLED", tutoringPaused,
      date: "2000-01-01", startsAt: new Date("2000-01-01T07:00:00Z"), endsAt: new Date("2000-01-01T07:45:00Z") },
  ];
  const previousUrl = window.location.href;
  const frames: FrameRequestCallback[] = [];
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
  const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
  const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
  let view: ReturnType<typeof render> | undefined;
  try {
    window.history.replaceState(null, "", "#session-cancelled-future");
    view = render(<NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}><UnifiedAgenda /></NextIntlClientProvider>);
    act(() => { for (const frame of frames.splice(0)) frame(0); });
    expect(screen.getByRole("button", { name: en.unifiedSchedule.filter.all }).getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement?.id).toBe("session-cancelled-future");

    act(() => {
      window.history.replaceState(null, "", "#session-cancelled-past");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    act(() => { for (const frame of frames.splice(0)) frame(0); });
    expect(screen.getByRole("button", { name: en.unifiedSchedule.filter.history }).getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement?.id).toBe("session-cancelled-past");
    expect(document.getElementById("session-cancelled-future")).toBeNull();
    expect(state.propose).not.toHaveBeenCalled();
    expect(state.respond).not.toHaveBeenCalled();
  } finally {
    view?.unmount();
    window.history.replaceState(null, "", previousUrl);
    requestFrame.mockRestore();
    cancelFrame.mockRestore();
    scroll.mockRestore();
  }
});

it.each([["en", en], ["zh", zh]] as const)(
  "formalizes a paused learner's suggestion with the exception roster (%s)",
  async (locale, catalog) => {
    const cohort = state.data!.cohorts[0]!;
    cohort.startsAt = new Date("2099-01-01T07:00:00Z");
    cohort.canArrangeException = true;
    cohort.pausedTutees = [{ id: "paused", name: "Paused Learner" }];
    state.data!.suggestions = [{
      id: "suggestion", version: 1, sourceVersion: cohort.version, planId: cohort.planId, cohortId: cohort.id,
      tuteeId: "paused", tuteeName: "Paused Learner", date: "2099-01-02",
      startMin: 900, roomId: null, online: true,
    }];
    render(
      <NextIntlClientProvider locale={locale} timeZone="Asia/Shanghai" messages={catalog}>
        <SessionAgenda role="tutor" />
      </NextIntlClientProvider>,
    );
    const labels = catalog.sessionPlanning;
    fireEvent.click(screen.getByRole("button", { name: labels.formalize }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("Paused Learner")).toBeTruthy();
    expect(dialog.queryByText("Remaining Learner")).toBeNull();
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: labels.review })));
    const selection = { pausedOnly: true, scope: "ONE", tuteeId: "paused" };
    expect(state.previewLocation).toHaveBeenCalledWith(expect.objectContaining(selection), { staleTime: 0 });
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: labels.sendProposal })));
    expect(state.propose).toHaveBeenCalledWith(expect.objectContaining({ ...selection, suggestionId: "suggestion" }));
  },
);

it("keeps a mixed cohort attendance roster separate from the paused exception audience", () => {
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  state.data!.cohorts = [{ ...attendanceOccurrence, date: "2099-01-01", canArrangeException: true,
    tutees: [{ id: "remaining", name: "Remaining Learner", excuse: null }],
    pausedTutees: [{ id: "paused", name: "Paused Learner" }],
    startsAt: new Date("2099-01-01T07:00:00Z"), endsAt: new Date("2099-01-01T07:45:00Z") }];
  show();
  const card = screen.getByRole("article");
  expect(within(card).getByText("Remaining Learner")).toBeTruthy();
  expect(within(card).queryByText(messages.tutoringPausedHelp)).toBeNull();
  expect(within(card).getByRole("button", { name: messages.record })).toBeTruthy();
  fireEvent.click(within(card).getByRole("button", { name: messages.arrangeException }));
  expect(screen.getByRole("dialog").textContent).toContain("Paused Learner");
  expect(screen.getByRole("dialog").textContent).not.toContain("Remaining Learner");
});

it.each([null, new Date("2099-01-01T00:00:00Z")])("an exception response shows explicit consent before or after delivery (%s)", (deliveredAt) => {
  const now = new Date("2099-01-01T00:00:00Z");
  render(<NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
    <SessionResponseDeadline deliveredAt={deliveredAt} deadline={new Date("2099-01-02T00:00:00Z")} cutoffAt={new Date("2099-01-03T00:00:00Z")} now={now} requiresExplicitAcceptance />
  </NextIntlClientProvider>);
  expect(screen.getByText(messages.requiresExplicit)).toBeTruthy();
  expect(screen.getByText(/Silence does not accept this offer/).textContent)
    .toMatch(/Jan 3, 2099.*8:00 AM/);
  expect(screen.queryByText(messages.deliveryPending)).toBeNull();
  expect(screen.queryByText(/24h/)).toBeNull();
  expect(screen.queryByText(/remaining/i)).toBeNull();
});

it("keeps ordinary agenda actions usable when optional pause metadata is absent", () => {
  delete state.data!.tutoringPauses;
  for (const cohort of state.data!.cohorts) {
    delete cohort.tutoringPaused;
    delete cohort.canArrangeException;
    delete cohort.pausedTutees;
  }
  show();
  const card = screen.getByRole("article");
  expect(within(card).getByText(/Remaining Learner/)).toBeTruthy();
  expect(within(card).getByRole("button", { name: messages.record })).toBeTruthy();
  expect(within(card).queryByRole("button", { name: messages.arrangeException })).toBeNull();
});

it.each([
  ["en", en],
  ["zh", zh],
] as const)(
  "lets active tutors explicitly refresh scheduling and invalidates related queries (%s)",
  async (locale, catalog) => {
    show("tutor", locale);
    const button = screen.getByRole("button", {
      name: catalog.sessionPlanning.refreshScheduling,
    });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(state.refreshSchedule).toHaveBeenCalledTimes(1);
    expect(state.refetch).toHaveBeenCalledWith({ throwOnError: true });
    expect(state.invalidatePairings).toHaveBeenCalledTimes(1);
    expect(state.invalidateGroups).toHaveBeenCalledTimes(1);
    expect(state.invalidateSchedule).toHaveBeenCalledTimes(1);
    expect(screen.getByText(catalog.sessionPlanning.refreshed)).toBeTruthy();
  },
);

it("hides refresh scheduling for tutees, preview mode, and inactive tutors", () => {
  show("tutee");
  expect(
    screen.queryByRole("button", { name: messages.refreshScheduling }),
  ).toBeNull();
  cleanup();

  state.data!.canTutorWrite = false;
  show("tutor");
  expect(
    screen.queryByRole("button", { name: messages.refreshScheduling }),
  ).toBeNull();
  cleanup();

  state.data!.canTutorWrite = true;
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" preview />
    </NextIntlClientProvider>,
  );
  expect(
    screen.queryByRole("button", { name: messages.refreshScheduling }),
  ).toBeNull();
});

it("deduplicates same-turn refresh scheduling clicks and separates refresh recovery from write replay", async () => {
  let resolveRefresh!: () => void;
  state.refreshSchedule.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      }),
  );
  state.refetch.mockRejectedValueOnce(new Error("Temporary network error"));
  show("tutor");
  const button = screen.getByRole("button", {
    name: messages.refreshScheduling,
  });
  await act(async () => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(state.refreshSchedule).toHaveBeenCalledTimes(1);
  await act(async () => {
    resolveRefresh();
  });
  expect(screen.getByText(messages.refreshedRefreshFailed)).toBeTruthy();
  state.refetch.mockResolvedValueOnce({ data: state.data });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: messages.retry }));
  });
  expect(state.refreshSchedule).toHaveBeenCalledTimes(1);
  expect(screen.getByText(messages.refreshed)).toBeTruthy();
});

it("surfaces server errors when refresh scheduling fails", async () => {
  state.refreshSchedule.mockRejectedValueOnce(
    new Error("Only this active tutor can file the formal request."),
  );
  show("tutor");
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.refreshScheduling }),
    );
  });
  expect(state.refreshSchedule).toHaveBeenCalledTimes(1);
  expect(
    screen.getByText("Only this active tutor can file the formal request."),
  ).toBeTruthy();
  expect(screen.queryByText(messages.refreshed)).toBeNull();
});

it("clears the completed attendance draft guard after save so opening another session does not prompt to discard", async () => {
  state.data!.cohorts.push({
    ...attendanceOccurrence,
    id: "second-cohort",
    subjects: ["Second subject"],
  });
  show();
  const recordButtons = screen.getAllByRole("button", {
    name: messages.record,
  });

  fireEvent.click(recordButtons[0]!);
  expect((await screen.findByRole("dialog")).textContent).toContain("cohort-synthetic");
  fireEvent.click(screen.getByRole("button", { name: "Save attendance mock" }));
  fireEvent.click(screen.getByRole("button", { name: "Close attendance" }));

  // Opening the second session after saving the first must not trigger discard confirmation.
  fireEvent.click(recordButtons[1]!);
  expect(screen.getByRole("dialog").textContent).not.toContain(
    messages.switchHelp,
  );
  expect(screen.getByRole("dialog").textContent).toContain("second-cohort");
});

it("offers Use New Slot only on eligible tutor cohorts, writes nothing on Cancel, retains idempotent clientKey on error, and recovers read-only on refresh failure", async () => {
  state.applyNewSchedule.mockReset();
  state.invalidatePairings.mockResolvedValue(undefined);
  state.invalidateSchedule.mockResolvedValue(undefined);
  const futureStart = new Date(Date.now() + 2 * 24 * 60 * 60_000);
  const futureEnd = new Date(futureStart.getTime() + 45 * 60_000);
  const nextStart = new Date(futureStart.getTime() + 24 * 60 * 60_000);
  state.data!.cohorts = [
    {
      ...state.data!.cohorts[0]!,
      id: "kept-cohort",
      version: 3,
      date: state.data!.windowStart,
      startMin: 1090,
      endMin: 1135,
      startsAt: futureStart,
      endsAt: futureEnd,
      roomId: "room-7",
      roomName: "Room 7",
      status: "SCHEDULED",
      rescheduled: false,
      unavailable: false,
      needsAttendance: false,
      canRecordAttendance: false,
      newScheduleMove: {
        date: state.data!.windowEnd,
        startMin: 970,
        endMin: 1015,
        startsAt: nextStart,
        roomId: "room-7",
        roomName: "Room 7",
      },
    },
  ];

  // Tutee view never renders Use New Slot.
  const tuteeView = render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("button", { name: messages.useNewSlot })).toBeNull();
  tuteeView.unmount();

  // Tutor view renders Use New Slot and Cancel writes nothing.
  show("tutor");
  const trigger = screen.getByRole("button", { name: messages.useNewSlot });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: messages.useNewSlotTitle });
  expect(dialog.textContent).toContain(messages.useNewSlotHelp);
  fireEvent.click(within(dialog).getByRole("button", { name: messages.cancel }));
  expect(state.applyNewSchedule).not.toHaveBeenCalled();

  // Reopen, fail first write, confirm retry reuses the same clientKey.
  fireEvent.click(screen.getByRole("button", { name: messages.useNewSlot }));
  state.applyNewSchedule.mockRejectedValueOnce(
    new Error("That time conflicts with another tutor, learner or room commitment."),
  );
  const confirmButton = () =>
    within(
      screen.getByRole("dialog", { name: messages.useNewSlotTitle }),
    ).getByRole("button", { name: messages.useNewSlotConfirm });
  await act(async () => {
    fireEvent.click(confirmButton());
  });
  expect(
    within(
      screen.getByRole("dialog", { name: messages.useNewSlotTitle }),
    ).getByText(
      "That time conflicts with another tutor, learner or room commitment.",
    ),
  ).toBeTruthy();
  const firstPayload = state.applyNewSchedule.mock.calls[0]?.[0] as
    | { clientKey: string }
    | undefined;
  const firstKey = firstPayload?.clientKey ?? "";
  expect(firstKey).toBeTruthy();

  // Retry succeeds, but agenda refresh fails -> read-only Retry does not replay write.
  state.applyNewSchedule.mockResolvedValueOnce({
    cohortId: "kept-cohort",
    version: 4,
    date: "2026-12-10",
    startMin: 970,
    endMin: 1015,
    roomId: "room-7",
  });
  state.refetch.mockRejectedValueOnce(new Error("Temporary network error"));
  await act(async () => {
    fireEvent.click(confirmButton());
  });
  expect(state.applyNewSchedule).toHaveBeenCalledTimes(2);
  expect(state.applyNewSchedule.mock.calls[1]?.[0]).toEqual({
    cohortId: "kept-cohort",
    expectedVersion: 3,
    clientKey: firstKey,
  });
  expect(screen.getByText(messages.savedRefreshFailed)).toBeTruthy();

  state.refetch.mockResolvedValueOnce({ data: state.data });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: messages.retry }));
  });
  expect(state.applyNewSchedule).toHaveBeenCalledTimes(2);
  expect(screen.getByText(messages.saved)).toBeTruthy();
});

it("handles #session-* deep links for tutees and #request-* deep links for both tutors and tutees", () => {
  const future = futureExtra();
  const requestRow: Agenda["requests"][number] = {
    id: "req-deep-link-1",
    cohortId: future.id,
    cohortVersion: 1,
    kind: "RESCHEDULE",
    status: "PENDING",
    initiatorRole: "TUTOR",
    currentDate: future.date,
    currentStartMin: future.startMin,
    currentEndMin: future.endMin,
    currentRoomName: future.roomName,
    proposedDate: future.date,
    proposedStartMin: future.startMin + 60,
    proposedEndMin: future.endMin + 60,
    proposedRoomName: "Room 202",
    reason: "Schedule conflict",
    createdAt: new Date("2026-10-01T00:00:00Z"),
    deliveredAt: new Date("2026-10-01T00:00:00Z"),
    responseDeadlineAt: new Date("2099-01-02T00:00:00Z"),
    effectiveCutoffAt: new Date("2099-01-03T00:00:00Z"),
    requiresExplicitAcceptance: false,
    autoAppliesOnSilence: true,
    canRespond: true,
    canFormalizeSplit: false,
    canRetryNotice: false,
    awaitingMyResponse: true,
    awaitingOtherParty: false,
    subjects: ["Math"],
    tutorName: "Tutor Lin",
    tutees: [{ id: "t1", name: "Learner" }],
    responses: [],
    noticeError: null,
  } as unknown as Agenda["requests"][number];

  state.data!.cohorts = [
    { ...future, id: "tutee-cancelled-future", status: "CANCELLED" },
  ];
  state.data!.requests = [requestRow];

  const previousUrl = window.location.href;
  const frames: FrameRequestCallback[] = [];
  const requestFrame = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
  const cancelFrame = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => undefined);
  const scroll = vi
    .spyOn(window, "scrollBy")
    .mockImplementation(() => undefined);

  try {
    // 1. Tutee follows #session-* deep link to a cancelled future session -> switches to All and focuses it.
    window.history.replaceState(null, "", "#session-tutee-cancelled-future");
    const tuteeView = render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <UnifiedAgenda role="tutee" />
      </NextIntlClientProvider>,
    );
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    expect(
      screen
        .getByRole("button", { name: en.unifiedSchedule.filter.all })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(document.activeElement?.id).toBe("session-tutee-cancelled-future");

    // 2. Tutee follows #request-* via hashchange -> focuses request card.
    act(() => {
      window.history.replaceState(null, "", "#request-req-deep-link-1");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    expect(document.activeElement?.id).toBe("request-req-deep-link-1");

    // 3. Tutee ignores #attendance (tutor-only).
    (document.activeElement as HTMLElement | null)?.blur();
    act(() => {
      window.history.replaceState(null, "", "#attendance");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    expect(document.activeElement).toBe(document.body);
    tuteeView.unmount();

    // 4. Tutor follows #request-* deep link on initial mount -> focuses request card.
    window.history.replaceState(null, "", "#request-req-deep-link-1");
    const tutorView = render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <UnifiedAgenda role="tutor" />
      </NextIntlClientProvider>,
    );
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    expect(document.activeElement?.id).toBe("request-req-deep-link-1");
    tutorView.unmount();

    // 5. Standalone <SessionAgenda role="tutee" /> (as mounted in StudentPortal without onViewChange)
    // reveals and focuses cancelled/out-of-window cohorts targeted by #session-*.
    window.history.replaceState(null, "", "#session-tutee-cancelled-future");
    const standaloneTutee = render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <SessionAgenda role="tutee" />
      </NextIntlClientProvider>,
    );
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    expect(document.getElementById("session-tutee-cancelled-future")).not.toBeNull();
    expect(document.activeElement?.id).toBe("session-tutee-cancelled-future");
    standaloneTutee.unmount();
  } finally {
    window.history.replaceState(null, "", previousUrl);
    requestFrame.mockRestore();
    cancelFrame.mockRestore();
    scroll.mockRestore();
  }
});

it.each(["en", "zh"] as const)(
  "localizes participant tutee-policy errors inside the Arrange Exception modal without duplicating the banner behind it (%s)",
  async (locale) => {
    const catalog = locale === "en" ? en : zh;
    const text = catalog.sessionPlanning;
    const expectedMessage = localizeAccountError(
      PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
      locale,
    );
    state.data!.windowStart = "2099-01-01";
    state.data!.windowEnd = "2099-01-14";
    state.data!.tutoringPauses = [
      {
        date: "2099-01-01",
        endDate: "2099-01-14",
        schedulingEffect: "PAUSE_REGULAR",
        active: true,
      },
    ];
    state.data!.cohorts = [
      {
        ...attendanceOccurrence,
        date: "2099-01-01",
        status: "CANCELLED",
        tutoringPaused: true,
        canArrangeException: true,
        pausedTutees: attendanceOccurrence.tutees,
        tutees: [],
        needsAttendance: false,
        canRecordAttendance: false,
        startsAt: new Date("2099-01-01T07:00:00Z"),
        endsAt: new Date("2099-01-01T07:45:00Z"),
      },
    ];
    state.propose.mockRejectedValueOnce(
      new Error(PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR),
    );
    render(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={catalog}
      >
        <UnifiedAgenda />
      </NextIntlClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Global extra" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: text.arrangeException,
      }),
    );
    const dialog = within(screen.getByRole("dialog"));
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: text.review })),
    );
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: text.sendProposal })),
    );
    // Rendered once inside the open modal, never duplicated on the background agenda.
    expect(screen.getAllByText(expectedMessage)).toHaveLength(1);
    expect(dialog.getByText(expectedMessage)).toBeTruthy();
    if (locale === "zh") {
      expect(
        screen.queryByText(PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR),
      ).toBeNull();
    }
    // Returning to Edit proposal clears the stale submission error so subsequent reviews stay clean.
    fireEvent.click(dialog.getByRole("button", { name: text.back }));
    expect(screen.queryByText(expectedMessage)).toBeNull();
    // Re-submit and verify dismissing the modal also clears its dialog-scoped error.
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: text.review })),
    );
    state.propose.mockRejectedValueOnce(
      new Error(PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR),
    );
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: text.sendProposal })),
    );
    expect(screen.getAllByText(expectedMessage)).toHaveLength(1);
    fireEvent.click(dialog.getByRole("button", { name: "Close editor" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(expectedMessage)).toBeNull();
  },
);

it("surfaces a localized self-policy error when previewLocation fails for unaccepted policy", async () => {
  const zhText = zh.sessionPlanning;
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.previewLocation.mockRejectedValueOnce(
    new Error(CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR),
  );
  show("tutee", "zh");
  fireEvent.click(screen.getByRole("button", { name: zhText.suggest }));
  const dialog = within(screen.getByRole("dialog"));
  await act(async () =>
    fireEvent.click(dialog.getByRole("button", { name: zhText.review })),
  );
  const expected = localizeAccountError(
    CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    "zh",
  );
  expect(dialog.getByText(expected)).toBeTruthy();
  expect(dialog.queryByText(zhText.allocationFailed)).toBeNull();
});

it("shows past excused absence count, punishment record, red-card warning, and reschedule option when tutee excuses absence", async () => {
  const enText = en.sessionPlanning;
  state.data!.cohorts[0]!.date = "2099-01-01";
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.data!.cohorts[0]!.endsAt = new Date("2099-01-01T07:45:00Z");
  state.excuseSummaryError = null;
  state.excuseSummaryData = {
    pastExcusedCount: 2,
    excusedAbsencesPerRedCard: 3,
    disciplineEnabled: true,
    alreadyEffectiveOnCohort: false,
    willAwardRedCard: true,
    willTriggerRemoval: false,
    excusesUntilNextRedCard: 1,
    standing: {
      validYellow: 1,
      validRed: 0,
      pendingYellow: 0,
      pendingRed: 0,
      effectiveReds: 0,
      yellowsTowardNextRed: 1,
      removalPending: false,
    },
    recentCards: [
      {
        id: "card-1",
        color: "YELLOW",
        source: "TUTOR",
        reviewStatus: "VALID",
        reason: "Arrived 15 minutes late.",
        createdAt: new Date("2026-10-05T08:00:00Z"),
      },
    ],
  };

  show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: enText.excuseAbsence }));

  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(enText.excusePastCountLabel)).toBeTruthy();
  expect(dialog.getByText("2")).toBeTruthy();
  expect(dialog.getByText(enText.punishmentRecordLabel)).toBeTruthy();
  expect(dialog.getByText("Arrived 15 minutes late.")).toBeTruthy();
  expect(dialog.getByText("1 absence until your next red card.")).toBeTruthy();
  expect(
    dialog.getByText(
      "This excuse will issue a red card (1 every 3 excused absences). Reschedule if you can.",
    ),
  ).toBeTruthy();
  const thresholdFooterButtons = dialog
    .getAllByRole("button")
    .map((button) => button.textContent?.trim());
  expect(thresholdFooterButtons).toEqual([
    enText.cancel,
    enText.continueToExcuse,
    enText.negotiateReschedule,
  ]);
  expect(
    dialog.getByRole("button", { name: enText.negotiateReschedule }).className,
  ).toContain("btn-primary");
  expect(
    dialog.getByRole("button", { name: enText.continueToExcuse }).className,
  ).toContain("btn-secondary");

  // Option 1: Negotiate Reschedule closes excuse popup and opens reschedule suggestion dialog
  fireEvent.click(
    dialog.getByRole("button", { name: enText.negotiateReschedule }),
  );
  const rescheduleDialog = screen.getByRole("dialog", { name: enText.suggest });
  expect(rescheduleDialog).toBeTruthy();
  fireEvent.click(
    within(rescheduleDialog).getByRole("button", { name: "Close editor" }),
  );

  // Option 2: Re-open and Continue to Excuse -> submit excuse and show red-card toast
  state.excuseTuteeSession.mockResolvedValueOnce({
    id: "ex-3",
    status: "EXCUSED",
    isLate: false,
    reason: "School competition",
    submittedAt: new Date(),
    redCardAwarded: true,
    removedByDiscipline: false,
  });
  fireEvent.click(screen.getByRole("button", { name: enText.excuseAbsence }));
  const summaryDialog = within(screen.getByRole("dialog"));
  fireEvent.click(
    summaryDialog.getByRole("button", { name: enText.continueToExcuse }),
  );
  const formDialog = within(screen.getByRole("dialog"));
  fireEvent.change(formDialog.getByLabelText(enText.excuseReasonLabel), {
    target: { value: "School competition" },
  });
  await act(async () => {
    fireEvent.click(formDialog.getByRole("button", { name: enText.submitExcuse }));
  });
  expect(state.excuseTuteeSession).toHaveBeenCalledWith({
    cohortId: state.data!.cohorts[0]!.id,
    reason: "School competition",
    expectedCohortVersion: state.data!.cohorts[0]!.version,
    expectedExcuseVersion: null,
  });
  expect(screen.getByText(enText.excuseSavedWithRedCard)).toBeTruthy();
});

it("keeps Continue to Excuse disabled when excuse summary fails to load and omits reschedule after session start", () => {
  const enText = en.sessionPlanning;
  state.data!.cohorts[0]!.startsAt = new Date("2020-01-01T07:00:00Z");
  state.data!.cohorts[0]!.endsAt = new Date("2099-01-01T07:45:00Z");
  state.excuseSummaryData = undefined;
  state.excuseSummaryError = { message: "Network error" };

  show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: enText.excuseAbsence }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(enText.excuseSummaryLoadFailed)).toBeTruthy();
  expect(
    dialog.queryByRole("button", { name: enText.negotiateReschedule }),
  ).toBeNull();
  expect(
    dialog
      .getByRole("button", { name: enText.continueToExcuse })
      .hasAttribute("disabled"),
  ).toBe(true);
});

it("shows forward-looking remaining-excuses guidance when not yet at the red-card threshold", () => {
  const enText = en.sessionPlanning;
  state.data!.cohorts[0]!.date = "2099-01-01";
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.data!.cohorts[0]!.endsAt = new Date("2099-01-01T07:45:00Z");
  state.excuseSummaryError = null;
  state.excuseSummaryData = {
    pastExcusedCount: 0,
    excusedAbsencesPerRedCard: 3,
    disciplineEnabled: true,
    alreadyEffectiveOnCohort: false,
    willAwardRedCard: false,
    willTriggerRemoval: false,
    excusesUntilNextRedCard: 3,
    standing: {
      validYellow: 0,
      validRed: 0,
      pendingYellow: 0,
      pendingRed: 0,
      effectiveReds: 0,
      yellowsTowardNextRed: 0,
      removalPending: false,
    },
    recentCards: [],
  };

  show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: enText.excuseAbsence }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("3 absences until your next red card.")).toBeTruthy();
  expect(
    dialog.getByText(
      "After this excuse, 2 more excused absences will issue a red card. Reschedule if you can.",
    ),
  ).toBeTruthy();
  const earlyFooterButtons = dialog
    .getAllByRole("button")
    .map((button) => button.textContent?.trim());
  expect(earlyFooterButtons).toEqual([
    enText.cancel,
    enText.continueToExcuse,
    enText.negotiateReschedule,
  ]);
  expect(
    dialog.getByRole("button", { name: enText.negotiateReschedule }).className,
  ).toContain("btn-primary");
  expect(
    dialog.getByRole("button", { name: enText.continueToExcuse }).className,
  ).toContain("btn-secondary");
});

it("keeps Negotiate Reschedule primary and marks Continue to Excuse danger on removal, and promotes Continue to Excuse post-start", () => {
  const enText = en.sessionPlanning;
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.data!.cohorts[0]!.endsAt = new Date("2099-01-01T07:45:00Z");
  state.excuseSummaryError = null;
  state.excuseSummaryData = {
    pastExcusedCount: 2,
    excusedAbsencesPerRedCard: 3,
    disciplineEnabled: true,
    alreadyEffectiveOnCohort: false,
    willAwardRedCard: true,
    willTriggerRemoval: true,
    excusesUntilNextRedCard: 1,
    standing: {
      validYellow: 0,
      validRed: 1,
      pendingYellow: 0,
      pendingRed: 0,
      effectiveReds: 1,
      yellowsTowardNextRed: 0,
      removalPending: false,
    },
    recentCards: [],
  };

  const { unmount } = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: enText.excuseAbsence }));
  const preStartDialog = within(screen.getByRole("dialog"));
  expect(
    preStartDialog
      .getAllByRole("button")
      .map((button) => button.textContent?.trim()),
  ).toEqual([
    enText.cancel,
    enText.continueToExcuse,
    enText.negotiateReschedule,
  ]);
  expect(
    preStartDialog.getByRole("button", { name: enText.continueToExcuse })
      .className,
  ).toContain("btn-danger");
  expect(
    preStartDialog.getByRole("button", { name: enText.negotiateReschedule })
      .className,
  ).toContain("btn-primary");
  unmount();

  // Post-start loaded (non-removal): omits Negotiate Reschedule and promotes Continue to Excuse to primary
  state.data!.cohorts[0]!.startsAt = new Date("2020-01-01T07:00:00Z");
  state.excuseSummaryData = {
    ...state.excuseSummaryData,
    willAwardRedCard: false,
    willTriggerRemoval: false,
    excusesUntilNextRedCard: 2,
  };
  const { unmount: unmountPostStart } = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: enText.excuseAbsence }));
  const postStartDialog = within(screen.getByRole("dialog"));
  expect(
    postStartDialog
      .getAllByRole("button")
      .map((button) => button.textContent?.trim()),
  ).toEqual([enText.cancel, enText.continueToExcuse]);
  expect(
    postStartDialog.getByRole("button", { name: enText.continueToExcuse })
      .className,
  ).toContain("btn-primary");
  unmountPostStart();

  // Blocked agenda error pre-start keeps Negotiate Reschedule mounted (disabled) without flipping Continue to Excuse
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.error = null;
  const blockedView = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: enText.excuseAbsence }));
  state.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  blockedView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  const blockedDialog = within(screen.getByRole("dialog"));
  expect(blockedDialog.getByText(enText.refreshFailed)).toBeTruthy();
  expect(
    blockedDialog
      .getAllByRole("button")
      .map((button) => button.textContent?.trim()),
  ).toEqual([
    enText.retry,
    enText.cancel,
    enText.continueToExcuse,
    enText.negotiateReschedule,
  ]);
  expect(
    blockedDialog
      .getByRole("button", { name: enText.negotiateReschedule })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(
    blockedDialog
      .getByRole("button", { name: enText.continueToExcuse })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(
    blockedDialog.getByRole("button", { name: enText.continueToExcuse })
      .className,
  ).toContain("btn-secondary");
});

it("displays accurate tutee self-excuse modal cutoff notices across calendar-day and cutoff-time settings", () => {
  const futureDate = "2099-05-15";
  const futureStart = new Date("2099-05-15T15:30:00+08:00");
  const pastDate = "2020-05-15";
  const pastStart = new Date("2020-05-15T15:30:00+08:00");
  state.error = null;
  state.excuseSummaryError = null;
  state.excuseSummaryData = {
    pastExcusedCount: 0,
    excusedAbsencesPerRedCard: 3,
    disciplineEnabled: true,
    alreadyEffectiveOnCohort: false,
    willAwardRedCard: false,
    willTriggerRemoval: false,
    excusesUntilNextRedCard: 3,
    standing: {
      validYellow: 0,
      validRed: 0,
      pendingYellow: 0,
      pendingRed: 0,
      effectiveReds: 0,
      yellowsTowardNextRed: 0,
      removalPending: false,
    },
    recentCards: [],
  };

  // 1) Default (1 day before at 22:00): on-time notice for future session
  state.data!.cohorts[0]!.date = futureDate;
  state.data!.cohorts[0]!.startsAt = futureStart;
  state.data!.cohorts[0]!.endsAt = new Date(futureStart.getTime() + 3_600_000);
  const first = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.excuseAbsence }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.continueToExcuse,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText(
      messages.excuseOnTimeDayBeforeAtTimeHelp.replace("{time}", "22:00"),
    ),
  ).toBeTruthy();
  first.unmount();

  // 2) Default (1 day before at 22:00): late notice once cutoff passed
  state.data!.cohorts[0]!.date = pastDate;
  state.data!.cohorts[0]!.startsAt = pastStart;
  state.data!.cohorts[0]!.endsAt = new Date(pastStart.getTime() + 3_600_000);
  const second = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.excuseAbsence }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.continueToExcuse,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText(
      messages.excuseLateDayBeforeAtTimeHelp.replace("{time}", "22:00"),
    ),
  ).toBeTruthy();
  second.unmount();

  // 3) Cutoff time toggle OFF (1 day before, until 23:59): before-day notice
  state.data!.tuteeExcuseCutoff = {
    cutoffDays: 1,
    cutoffTimeEnabled: false,
    cutoffMinutes: 22 * 60,
  };
  state.data!.cohorts[0]!.date = futureDate;
  state.data!.cohorts[0]!.startsAt = futureStart;
  const third = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.excuseAbsence }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.continueToExcuse,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText(
      messages.excuseOnTimeBeforeDayHelp,
    ),
  ).toBeTruthy();
  third.unmount();

  // 4) Multi-day with custom cutoff time (2 days before at 21:00)
  state.data!.tuteeExcuseCutoff = {
    cutoffDays: 2,
    cutoffTimeEnabled: true,
    cutoffMinutes: 21 * 60,
  };
  const fourth = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.excuseAbsence }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.continueToExcuse,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText(
      messages.excuseOnTimeDaysBeforeAtTimeHelp
        .replace("{days}", "2")
        .replace("{time}", "21:00"),
    ),
  ).toBeTruthy();
  fourth.unmount();

  // 5) 0 days cutoff: before-start notice
  state.data!.tuteeExcuseCutoff = {
    cutoffDays: 0,
    cutoffTimeEnabled: true,
    cutoffMinutes: 22 * 60,
  };
  show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.excuseAbsence }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.continueToExcuse,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText(
      messages.excuseOnTimeBeforeStartHelp,
    ),
  ).toBeTruthy();
});

function makeConflictError(
  message = "The session changed. Reload before continuing.",
) {
  return Object.assign(new Error(message), {
    data: { code: "CONFLICT" },
  });
}

function defaultExcuseSummary(): ExcuseSummary {
  return {
    pastExcusedCount: 1,
    excusedAbsencesPerRedCard: 3,
    disciplineEnabled: true,
    alreadyEffectiveOnCohort: false,
    willAwardRedCard: false,
    willTriggerRemoval: false,
    excusesUntilNextRedCard: 2,
    standing: {
      validYellow: 0,
      validRed: 0,
      pendingYellow: 0,
      pendingRed: 0,
      effectiveReds: 0,
      yellowsTowardNextRed: 0,
      removalPending: false,
    },
    recentCards: [],
  };
}

it.each(["en", "zh"] as const)(
  "snapshots CAS versions on excuse create, resists background refresh, preserves draft on CONFLICT, and reloads only after successful fetch (%s)",
  async (locale) => {
    const catalog = locale === "en" ? en : zh;
    const text = catalog.sessionPlanning;
    const expectedConflict = localizeAccountError(
      "The session changed. Reload before continuing.",
      locale,
    );
    const futureStart = new Date("2099-05-15T07:00:00Z");
    const futureEnd = new Date("2099-05-15T07:45:00Z");
    state.data!.windowStart = "2099-05-11";
    state.data!.windowEnd = "2099-05-24";
    state.data!.cohorts = [
      {
        ...attendanceOccurrence,
        id: "cohort-excuse-cas",
        version: 7,
        date: "2099-05-15",
        startsAt: futureStart,
        endsAt: futureEnd,
        status: "SCHEDULED",
        needsAttendance: false,
        canRecordAttendance: false,
        myExcuse: null,
      },
    ];
    state.excuseSummaryError = null;
    state.excuseSummaryData = defaultExcuseSummary();

    const view = show("tutee", locale);
    fireEvent.click(screen.getByRole("button", { name: text.excuseAbsence }));

    // Background refresh bumps cohort version and adds an active excuse while the modal is open.
    const refreshedCohort = {
      ...state.data!.cohorts[0]!,
      version: 9,
      myExcuse: {
        id: "ex-existing",
        version: 2,
        status: "EXCUSED" as const,
        isLate: false,
        reason: "Server-side reason",
        submittedAt: new Date("2099-05-10T07:00:00Z"),
        reviewedAt: null,
        reviewNote: null,
      },
    };
    state.data = { ...state.data!, cohorts: [refreshedCohort] };
    view.rerender(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={catalog}
      >
        <SessionAgenda role="tutee" />
      </NextIntlClientProvider>,
    );

    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(
      dialog.getByRole("button", { name: text.continueToExcuse }),
    );
    const reasonInput = dialog.getByLabelText<HTMLTextAreaElement>(
      text.excuseReasonLabel,
    );
    fireEvent.change(reasonInput, { target: { value: "Family trip" } });

    // First submit rejects with CONFLICT; must send snapshotted versions (7, null).
    state.excuseTuteeSession.mockRejectedValueOnce(makeConflictError());
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.submitExcuse }));
    });
    expect(state.excuseTuteeSession).toHaveBeenCalledTimes(1);
    expect(state.excuseTuteeSession).toHaveBeenLastCalledWith({
      cohortId: "cohort-excuse-cas",
      reason: "Family trip",
      expectedCohortVersion: 7,
      expectedExcuseVersion: null,
    });
    expect(dialog.getByText(expectedConflict)).toBeTruthy();
    expect(dialog.getByRole("button", { name: text.reload })).toBeTruthy();
    expect(reasonInput.value).toBe("Family trip");

    // Retry must NOT silently adopt refreshed background versions (9, 2).
    state.excuseTuteeSession.mockRejectedValueOnce(makeConflictError());
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.submitExcuse }));
    });
    expect(state.excuseTuteeSession).toHaveBeenCalledTimes(2);
    expect(state.excuseTuteeSession).toHaveBeenLastCalledWith({
      cohortId: "cohort-excuse-cas",
      reason: "Family trip",
      expectedCohortVersion: 7,
      expectedExcuseVersion: null,
    });
    expect(reasonInput.value).toBe("Family trip");

    // Failed Reload preserves draft and snapshotted versions.
    state.refetch.mockRejectedValueOnce(new Error("Temporary network error"));
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.reload }));
    });
    expect(reasonInput.value).toBe("Family trip");
    expect(dialog.getByText(expectedConflict)).toBeTruthy();

    // Successful Reload replaces draft & adopts latest versions (9, 2).
    state.refetch.mockResolvedValueOnce({ data: state.data });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.reload }));
    });
    expect(dialog.queryByText(expectedConflict)).toBeNull();
    expect(
      dialog.getByLabelText<HTMLTextAreaElement>(text.excuseReasonLabel).value,
    ).toBe("Server-side reason");

    fireEvent.change(
      dialog.getByLabelText<HTMLTextAreaElement>(text.excuseReasonLabel),
      { target: { value: "Updated family trip" } },
    );
    state.refetch.mockResolvedValueOnce({ data: state.data });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.submitExcuse }));
    });
    expect(state.excuseTuteeSession).toHaveBeenLastCalledWith({
      cohortId: "cohort-excuse-cas",
      reason: "Updated family trip",
      expectedCohortVersion: 9,
      expectedExcuseVersion: 2,
    });
  },
);

it("guards same-tick double-submit on excuse edit, passes snapshotted excuse version, and closes on Reload when no longer eligible", async () => {
  const futureStart = new Date("2099-05-15T07:00:00Z");
  const futureEnd = new Date("2099-05-15T07:45:00Z");
  state.data!.windowStart = "2099-05-11";
  state.data!.windowEnd = "2099-05-24";
  state.data!.cohorts = [
    {
      ...attendanceOccurrence,
      id: "cohort-edit-cas",
      version: 4,
      date: "2099-05-15",
      startsAt: futureStart,
      endsAt: futureEnd,
      status: "SCHEDULED",
      needsAttendance: false,
      canRecordAttendance: false,
      myExcuse: {
        id: "ex-edit-1",
        version: 3,
        status: "EXCUSED",
        isLate: false,
        reason: "Original reason",
        submittedAt: new Date("2099-05-10T07:00:00Z"),
        reviewedAt: null,
        reviewNote: null,
      },
    },
  ];

  const view = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.editExcuse }));

  // Background refresh updates versions without affecting open editor.
  state.data = {
    ...state.data!,
    cohorts: [
      {
        ...state.data!.cohorts[0]!,
        version: 10,
        myExcuse: {
          ...state.data!.cohorts[0]!.myExcuse!,
          version: 6,
          status: "REJECTED",
        },
      },
    ],
  };
  view.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );

  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(messages.excuseReasonLabel), {
    target: { value: "Edited reason" },
  });

  let rejectWrite!: (reason: unknown) => void;
  state.excuseTuteeSession.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectWrite = reject;
      }),
  );

  const submitBtn = dialog.getByRole("button", { name: messages.submitExcuse });
  act(() => {
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
  });
  expect(state.excuseTuteeSession).toHaveBeenCalledTimes(1);
  expect(state.excuseTuteeSession).toHaveBeenCalledWith({
    cohortId: "cohort-edit-cas",
    reason: "Edited reason",
    expectedCohortVersion: 4,
    expectedExcuseVersion: 3,
  });
  expect(
    dialog.getByRole<HTMLButtonElement>("button", { name: messages.cancel })
      .disabled,
  ).toBe(true);

  await act(async () => {
    rejectWrite(makeConflictError());
  });
  expect(
    dialog.getByText("The session changed. Reload before continuing."),
  ).toBeTruthy();

  // Reload sees REJECTED excuse -> closes modal cleanly so updated card is visible.
  state.refetch.mockResolvedValueOnce({ data: state.data });
  await act(async () => {
    fireEvent.click(dialog.getByRole("button", { name: messages.reload }));
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.queryByText("The session changed. Reload before continuing."),
  ).toBeNull();
});

it.each(["en", "zh"] as const)(
  "passes snapshotted CAS versions on inline Cancel Excuse, guards same-tick double-submit, and offers read-only Refresh on CONFLICT (%s)",
  async (locale) => {
    const catalog = locale === "en" ? en : zh;
    const text = catalog.sessionPlanning;
    const expectedConflict = localizeAccountError(
      "The session changed. Reload before continuing.",
      locale,
    );
    const futureStart = new Date("2099-05-15T07:00:00Z");
    const futureEnd = new Date("2099-05-15T07:45:00Z");
    state.data!.windowStart = "2099-05-11";
    state.data!.windowEnd = "2099-05-24";
    state.data!.cohorts = [
      {
        ...attendanceOccurrence,
        id: "cohort-cancel-cas",
        version: 8,
        date: "2099-05-15",
        startsAt: futureStart,
        endsAt: futureEnd,
        status: "SCHEDULED",
        needsAttendance: false,
        canRecordAttendance: false,
        myExcuse: {
          id: "ex-cancel-1",
          version: 5,
          status: "EXCUSED",
          isLate: false,
          reason: "Dentist",
          submittedAt: new Date("2099-05-10T07:00:00Z"),
          reviewedAt: null,
          reviewNote: null,
        },
      },
    ];

    show("tutee", locale);
    let rejectCancel!: (reason: unknown) => void;
    state.cancelTuteeSessionExcuse.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectCancel = reject;
        }),
    );

    const cancelBtn = screen.getByRole("button", { name: text.cancelExcuse });
    act(() => {
      fireEvent.click(cancelBtn);
      fireEvent.click(cancelBtn);
    });
    expect(state.cancelTuteeSessionExcuse).toHaveBeenCalledTimes(1);
    expect(state.cancelTuteeSessionExcuse).toHaveBeenCalledWith({
      cohortId: "cohort-cancel-cas",
      expectedCohortVersion: 8,
      expectedExcuseVersion: 5,
    });

    await act(async () => {
      rejectCancel(makeConflictError());
    });
    expect(screen.getByText(expectedConflict)).toBeTruthy();

    // Refresh recovery runs reads only and never replays cancelTuteeSessionExcuse.
    state.refetch.mockResolvedValueOnce({ data: state.data });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: text.retry }));
    });
    expect(state.cancelTuteeSessionExcuse).toHaveBeenCalledTimes(1);
    expect(state.refetch).toHaveBeenCalledWith({ throwOnError: true });
    expect(state.invalidateExcuseSummary).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(expectedConflict)).toBeNull();
  },
);

it.each(["en", "zh"] as const)(
  "snapshots CAS versions on tutor excuse review, preserves note on CONFLICT, resists background refresh, and enforces Reload and write revocation (%s)",
  async (locale) => {
    const catalog = locale === "en" ? en : zh;
    const text = catalog.sessionPlanning;
    const expectedConflict = localizeAccountError(
      "The session changed. Reload before continuing.",
      locale,
    );
    const futureStart = new Date("2099-05-15T07:00:00Z");
    const futureEnd = new Date("2099-05-15T07:45:00Z");
    state.data!.windowStart = "2099-05-11";
    state.data!.windowEnd = "2099-05-24";
    state.data!.cohorts = [
      {
        ...attendanceOccurrence,
        id: "cohort-review-cas",
        version: 7,
        date: "2099-05-15",
        startsAt: futureStart,
        endsAt: futureEnd,
        status: "SCHEDULED",
        needsAttendance: false,
        canRecordAttendance: false,
        pendingExcuseCount: 1,
        tutees: [
          {
            id: "tutee-1",
            name: "Learner Lin",
            excuse: {
              id: "ex-late-1",
              version: 2,
              status: "PENDING_TUTOR",
              isLate: true,
              reason: "Doctor visit",
              submittedAt: new Date("2099-05-15T06:00:00Z"),
              reviewedAt: null,
              reviewNote: null,
            },
          },
        ],
      },
    ];

    const view = show("tutor", locale);
    fireEvent.click(screen.getByRole("button", { name: text.approveExcuse }));

    // Background refresh mutates cohort version, excuse version, and reason while modal is open.
    const refreshedCohort = {
      ...state.data!.cohorts[0]!,
      version: 11,
      tutees: [
        {
          id: "tutee-1",
          name: "Learner Lin",
          excuse: {
            id: "ex-late-1",
            version: 6,
            status: "PENDING_TUTOR" as const,
            isLate: true,
            reason: "Updated doctor visit",
            submittedAt: new Date("2099-05-15T06:30:00Z"),
            reviewedAt: null,
            reviewNote: null,
          },
        },
      ],
    };
    state.data = { ...state.data!, cohorts: [refreshedCohort] };
    view.rerender(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={catalog}
      >
        <SessionAgenda role="tutor" />
      </NextIntlClientProvider>,
    );

    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("Doctor visit")).toBeTruthy();
    const noteInput = dialog.getByLabelText<HTMLTextAreaElement>(
      new RegExp(text.excuseReviewNoteLabel),
    );
    fireEvent.change(noteInput, { target: { value: "Approved for clinic" } });

    state.reviewTuteeSessionExcuse.mockRejectedValueOnce(makeConflictError());
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.approveExcuse }));
    });
    expect(state.reviewTuteeSessionExcuse).toHaveBeenCalledTimes(1);
    expect(state.reviewTuteeSessionExcuse).toHaveBeenLastCalledWith({
      excuseId: "ex-late-1",
      decision: "APPROVE",
      note: "Approved for clinic",
      expectedVersion: 2,
      expectedCohortVersion: 7,
    });
    expect(dialog.getByText(expectedConflict)).toBeTruthy();
    expect(noteInput.value).toBe("Approved for clinic");

    // Retry must NOT silently adopt refreshed versions (6, 11).
    state.reviewTuteeSessionExcuse.mockRejectedValueOnce(makeConflictError());
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.approveExcuse }));
    });
    expect(state.reviewTuteeSessionExcuse).toHaveBeenCalledTimes(2);
    expect(state.reviewTuteeSessionExcuse).toHaveBeenLastCalledWith({
      excuseId: "ex-late-1",
      decision: "APPROVE",
      note: "Approved for clinic",
      expectedVersion: 2,
      expectedCohortVersion: 7,
    });

    // Reload adopts fresh reason and versions (6, 11) and clears the old draft note.
    state.refetch.mockResolvedValueOnce({ data: state.data });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.reload }));
    });
    expect(dialog.queryByText(expectedConflict)).toBeNull();
    expect(dialog.getByText("Updated doctor visit")).toBeTruthy();
    expect(noteInput.value).toBe("");

    // Revoking tutor write access disables confirmation inside the retained review modal.
    state.data = { ...state.data, canTutorWrite: false };
    view.rerender(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={catalog}
      >
        <SessionAgenda role="tutor" />
      </NextIntlClientProvider>,
    );
    expect(
      dialog.getByRole<HTMLButtonElement>("button", {
        name: text.approveExcuse,
      }).disabled,
    ).toBe(true);

    // Restore write access and submit with reloaded CAS versions (6, 11).
    state.data = { ...state.data, canTutorWrite: true };
    view.rerender(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={catalog}
      >
        <SessionAgenda role="tutor" />
      </NextIntlClientProvider>,
    );
    state.refetch.mockResolvedValueOnce({ data: state.data });
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: text.approveExcuse }));
    });
    expect(state.reviewTuteeSessionExcuse).toHaveBeenLastCalledWith({
      excuseId: "ex-late-1",
      decision: "APPROVE",
      note: undefined,
      expectedVersion: 6,
      expectedCohortVersion: 11,
    });
  },
);

it("closes tutor excuse review modal on Reload if the pending excuse was cancelled or removed", async () => {
  const futureStart = new Date("2099-05-15T07:00:00Z");
  const futureEnd = new Date("2099-05-15T07:45:00Z");
  state.data!.windowStart = "2099-05-11";
  state.data!.windowEnd = "2099-05-24";
  state.data!.cohorts = [
    {
      ...attendanceOccurrence,
      id: "cohort-review-gone",
      version: 3,
      date: "2099-05-15",
      startsAt: futureStart,
      endsAt: futureEnd,
      status: "SCHEDULED",
      needsAttendance: false,
      canRecordAttendance: false,
      pendingExcuseCount: 1,
      tutees: [
        {
          id: "tutee-1",
          name: "Learner Lin",
          excuse: {
            id: "ex-late-gone",
            version: 1,
            status: "PENDING_TUTOR",
            isLate: true,
            reason: "Stomachache",
            submittedAt: new Date("2099-05-15T06:00:00Z"),
            reviewedAt: null,
            reviewNote: null,
          },
        },
      ],
    },
  ];

  show("tutor", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.rejectExcuse }));
  const dialog = within(screen.getByRole("dialog"));

  state.reviewTuteeSessionExcuse.mockRejectedValueOnce(makeConflictError());
  await act(async () => {
    fireEvent.click(dialog.getByRole("button", { name: messages.rejectExcuse }));
  });
  expect(state.reviewTuteeSessionExcuse).toHaveBeenCalledWith({
    excuseId: "ex-late-gone",
    decision: "REJECT",
    note: undefined,
    expectedVersion: 1,
    expectedCohortVersion: 3,
  });

  state.data = {
    ...state.data!,
    cohorts: [
      {
        ...state.data!.cohorts[0]!,
        version: 4,
        pendingExcuseCount: 0,
        tutees: [{ id: "tutee-1", name: "Learner Lin", excuse: null }],
      },
    ],
  };
  state.refetch.mockResolvedValueOnce({ data: state.data });
  await act(async () => {
    fireEvent.click(dialog.getByRole("button", { name: messages.reload }));
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps disciplinary removal and red-card excuse toasts pinned past 6.5s while auto-dismissing ordinary saved receipts", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-10-20T00:00:00Z"));
    state.data!.cohorts[0]!.date = "2099-01-01";
    state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
    state.data!.cohorts[0]!.endsAt = new Date("2099-01-01T07:45:00Z");
    state.excuseSummaryError = null;
    state.excuseSummaryData = {
      pastExcusedCount: 2,
      excusedAbsencesPerRedCard: 3,
      disciplineEnabled: true,
      alreadyEffectiveOnCohort: false,
      willAwardRedCard: true,
      willTriggerRemoval: true,
      excusesUntilNextRedCard: 1,
      standing: {
        validYellow: 0,
        validRed: 1,
        pendingYellow: 0,
        pendingRed: 0,
        effectiveReds: 1,
        yellowsTowardNextRed: 0,
        removalPending: false,
      },
      recentCards: [],
    };

    show("tutee", "en");

    async function submitExcuse(outcome: {
      redCardAwarded: boolean;
      removedByDiscipline: boolean;
    }) {
      state.excuseTuteeSession.mockResolvedValueOnce({
        id: "ex-notice",
        status: "EXCUSED",
        isLate: false,
        reason: "Family obligation",
        submittedAt: new Date("2026-10-20T00:00:00Z"),
        ...outcome,
      });
      fireEvent.click(
        screen.getByRole("button", { name: messages.excuseAbsence }),
      );
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", {
          name: messages.continueToExcuse,
        }),
      );
      const dialog = within(screen.getByRole("dialog"));
      fireEvent.change(dialog.getByLabelText(messages.excuseReasonLabel), {
        target: { value: "Family obligation" },
      });
      await act(async () => {
        fireEvent.click(
          dialog.getByRole("button", { name: messages.submitExcuse }),
        );
      });
    }

    // 1. Disciplinary removal notice (tone="error") must stay pinned past 6.5s until dismissed.
    await submitExcuse({ redCardAwarded: true, removedByDiscipline: true });
    const removalAlert = screen.getByRole("alert");
    expect(removalAlert.textContent).toContain(messages.excuseSavedWithRemoval);
    expect(removalAlert.getAttribute("data-toast-tone")).toBe("error");
    expect(removalAlert.querySelector(".toast-progress-track")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText(messages.excuseSavedWithRemoval)).toBeTruthy();
    fireEvent.click(
      within(removalAlert).getByRole("button", {
        name: "Dismiss notification",
      }),
    );
    expect(screen.queryByText(messages.excuseSavedWithRemoval)).toBeNull();

    // 2. Red-card warning notice (tone="warning") also stays pinned past 6.5s until dismissed.
    await submitExcuse({ redCardAwarded: true, removedByDiscipline: false });
    const redCardAlert = screen.getByRole("alert");
    expect(redCardAlert.textContent).toContain(messages.excuseSavedWithRedCard);
    expect(redCardAlert.getAttribute("data-toast-tone")).toBe("warning");
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText(messages.excuseSavedWithRedCard)).toBeTruthy();
    fireEvent.click(
      within(redCardAlert).getByRole("button", {
        name: "Dismiss notification",
      }),
    );
    expect(screen.queryByText(messages.excuseSavedWithRedCard)).toBeNull();

    // 3. Ordinary saved success receipt still auto-dismisses normally.
    await submitExcuse({ redCardAwarded: false, removedByDiscipline: false });
    const savedStatus = screen.getByRole("status");
    expect(savedStatus.textContent).toContain(messages.saved);
    expect(savedStatus.getAttribute("data-toast-tone")).toBe("success");
    act(() => {
      vi.advanceTimersByTime(4_500);
    });
    expect(screen.queryByText(messages.saved)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("renders in-dialog agenda refresh Retry notices inside newScheduleReview, excuseEditor, and excuseReview and recovers cleanly", async () => {
  const futureStart = new Date("2099-01-03T07:00:00Z");
  const futureEnd = new Date("2099-01-03T07:45:00Z");
  const nextStart = new Date("2099-01-04T07:00:00Z");
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  state.data!.cohorts = [
    {
      ...attendanceOccurrence,
      id: "cohort-retry-modals",
      version: 2,
      date: "2099-01-03",
      startsAt: futureStart,
      endsAt: futureEnd,
      status: "SCHEDULED",
      rescheduled: false,
      unavailable: false,
      needsAttendance: false,
      canRecordAttendance: false,
      pendingExcuseCount: 1,
      tutees: [
        {
          id: "remaining",
          name: "Remaining Learner",
          excuse: {
            id: "ex-pending-1",
            version: 1,
            status: "PENDING_TUTOR",
            isLate: true,
            reason: "Clinic appointment",
            submittedAt: new Date("2026-10-20T06:00:00Z"),
            reviewedAt: null,
            reviewNote: null,
          },
        },
      ],
      newScheduleMove: {
        date: "2099-01-04",
        startMin: 970,
        endMin: 1015,
        startsAt: nextStart,
        roomId: "room-7",
        roomName: "Room 7",
      },
    },
  ];

  // 1. newScheduleReview (tutor)
  const tutorView = show("tutor", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.useNewSlot }));
  state.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  tutorView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  let dialog = within(
    screen.getByRole("dialog", { name: messages.useNewSlotTitle }),
  );
  expect(dialog.getByRole("alert").textContent).toContain(
    messages.refreshFailed,
  );
  expect(
    dialog.getByRole<HTMLButtonElement>("button", {
      name: messages.useNewSlotConfirm,
    }).disabled,
  ).toBe(true);
  // While fetching, Retry is disabled.
  state.isFetching = true;
  tutorView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  expect(
    dialog.getByRole<HTMLButtonElement>("button", { name: messages.retry })
      .disabled,
  ).toBe(true);
  // Once settled, Retry triggers agenda.refetch() and recovery re-enables confirm.
  state.isFetching = false;
  tutorView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  state.refetch.mockClear();
  fireEvent.click(dialog.getByRole("button", { name: messages.retry }));
  expect(state.refetch).toHaveBeenCalledTimes(1);
  state.error = null;
  tutorView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  expect(dialog.queryByText(messages.refreshFailed)).toBeNull();
  expect(
    dialog.getByRole<HTMLButtonElement>("button", {
      name: messages.useNewSlotConfirm,
    }).disabled,
  ).toBe(false);
  fireEvent.click(dialog.getByRole("button", { name: messages.cancel }));

  // 2. excuseReview (tutor)
  fireEvent.click(screen.getByRole("button", { name: messages.approveExcuse }));
  state.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  tutorView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  dialog = within(
    screen.getByRole("dialog", { name: messages.approveExcuseTitle }),
  );
  expect(dialog.getByRole("alert").textContent).toContain(
    messages.refreshFailed,
  );
  expect(
    dialog.getByRole<HTMLButtonElement>("button", {
      name: messages.approveExcuse,
    }).disabled,
  ).toBe(true);
  state.refetch.mockClear();
  fireEvent.click(dialog.getByRole("button", { name: messages.retry }));
  expect(state.refetch).toHaveBeenCalledTimes(1);
  state.error = null;
  tutorView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  expect(dialog.queryByText(messages.refreshFailed)).toBeNull();
  expect(
    dialog.getByRole<HTMLButtonElement>("button", {
      name: messages.approveExcuse,
    }).disabled,
  ).toBe(false);
  tutorView.unmount();

  // 3. excuseEditor (tutee — both summary and form steps)
  state.excuseSummaryError = null;
  state.excuseSummaryData = {
    pastExcusedCount: 0,
    excusedAbsencesPerRedCard: 3,
    disciplineEnabled: true,
    alreadyEffectiveOnCohort: false,
    willAwardRedCard: false,
    willTriggerRemoval: false,
    excusesUntilNextRedCard: 3,
    standing: {
      validYellow: 0,
      validRed: 0,
      pendingYellow: 0,
      pendingRed: 0,
      effectiveReds: 0,
      yellowsTowardNextRed: 0,
      removalPending: false,
    },
    recentCards: [],
  };
  const tuteeView = show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.excuseAbsence }));
  state.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  tuteeView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  dialog = within(
    screen.getByRole("dialog", { name: messages.excuseAbsence }),
  );
  expect(dialog.getByRole("alert").textContent).toContain(
    messages.refreshFailed,
  );
  expect(
    dialog.getByRole<HTMLButtonElement>("button", {
      name: messages.continueToExcuse,
    }).disabled,
  ).toBe(true);
  expect(
    dialog.getByRole<HTMLButtonElement>("button", {
      name: messages.negotiateReschedule,
    }).disabled,
  ).toBe(true);
  state.refetch.mockClear();
  fireEvent.click(dialog.getByRole("button", { name: messages.retry }));
  expect(state.refetch).toHaveBeenCalledTimes(1);
  state.error = null;
  tuteeView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  expect(dialog.queryByText(messages.refreshFailed)).toBeNull();
  const continueBtn = dialog.getByRole<HTMLButtonElement>("button", {
    name: messages.continueToExcuse,
  });
  expect(continueBtn.disabled).toBe(false);
  fireEvent.click(continueBtn);

  // Also verify in-dialog agenda.error recovery on the form step.
  state.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  tuteeView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  expect(dialog.getByRole("alert").textContent).toContain(
    messages.refreshFailed,
  );
  expect(
    dialog.getByRole<HTMLButtonElement>("button", {
      name: messages.submitExcuse,
    }).disabled,
  ).toBe(true);
  state.refetch.mockClear();
  fireEvent.click(dialog.getByRole("button", { name: messages.retry }));
  expect(state.refetch).toHaveBeenCalledTimes(1);
  state.error = null;
  tuteeView.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  expect(dialog.queryByText(messages.refreshFailed)).toBeNull();
  expect(
    dialog.getByRole<HTMLButtonElement>("button", {
      name: messages.submitExcuse,
    }).disabled,
  ).toBe(false);
});

it("clears stale submission and validation errors when clicking Back in excuseEditor while keeping the draft reason", async () => {
  state.data!.cohorts[0]!.date = "2099-01-01";
  state.data!.cohorts[0]!.startsAt = new Date("2099-01-01T07:00:00Z");
  state.data!.cohorts[0]!.endsAt = new Date("2099-01-01T07:45:00Z");
  state.excuseSummaryError = null;
  state.excuseSummaryData = {
    pastExcusedCount: 0,
    excusedAbsencesPerRedCard: 3,
    disciplineEnabled: true,
    alreadyEffectiveOnCohort: false,
    willAwardRedCard: false,
    willTriggerRemoval: false,
    excusesUntilNextRedCard: 3,
    standing: {
      validYellow: 0,
      validRed: 0,
      pendingYellow: 0,
      pendingRed: 0,
      effectiveReds: 0,
      yellowsTowardNextRed: 0,
      removalPending: false,
    },
    recentCards: [],
  };

  show("tutee", "en");
  fireEvent.click(screen.getByRole("button", { name: messages.excuseAbsence }));
  const dialog = within(
    screen.getByRole("dialog", { name: messages.excuseAbsence }),
  );
  fireEvent.click(
    dialog.getByRole("button", { name: messages.continueToExcuse }),
  );

  // Trigger empty-reason inline validation, click Back, re-enter form -> stale validation cleared.
  fireEvent.click(dialog.getByRole("button", { name: messages.submitExcuse }));
  expect(dialog.getByText(messages.excuseReasonRequired)).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: messages.excuseBack }));
  fireEvent.click(
    dialog.getByRole("button", { name: messages.continueToExcuse }),
  );
  expect(dialog.queryByText(messages.excuseReasonRequired)).toBeNull();

  // Trigger a submission error, click Back -> stale submission error cleared, draft preserved.
  fireEvent.change(dialog.getByLabelText(messages.excuseReasonLabel), {
    target: { value: "Medical appointment" },
  });
  state.excuseTuteeSession.mockRejectedValueOnce(
    new Error("Synthetic excuse submission failure"),
  );
  await act(async () => {
    fireEvent.click(
      dialog.getByRole("button", { name: messages.submitExcuse }),
    );
  });
  expect(
    dialog.getByText("Synthetic excuse submission failure"),
  ).toBeTruthy();

  fireEvent.click(dialog.getByRole("button", { name: messages.excuseBack }));
  expect(screen.queryByText("Synthetic excuse submission failure")).toBeNull();
  expect(dialog.getByText(messages.excusePastCountLabel)).toBeTruthy();

  fireEvent.click(
    dialog.getByRole("button", { name: messages.continueToExcuse }),
  );
  expect(screen.queryByText("Synthetic excuse submission failure")).toBeNull();
  expect(
    dialog.getByLabelText<HTMLTextAreaElement>(messages.excuseReasonLabel)
      .value,
  ).toBe("Medical appointment");
});

it("moves an early-recorded future-ended exception out of Upcoming, into History, and routes its deep link to History", () => {
  const previousUrl = window.location.href;
  try {
    const earlyRecorded = {
      ...attendanceOccurrence,
      id: "early-exception-recorded",
      subjects: ["Early Recorded Exception"],
      kind: "EXTRA" as const,
      date: "2099-01-01",
      startsAt: new Date("2099-01-01T10:00:00Z"),
      endsAt: new Date("2099-01-01T10:45:00Z"),
      status: "RECORDED",
      needsAttendance: false,
      canRecordAttendance: false,
    };
    state.data!.windowStart = "2098-12-28";
    state.data!.windowEnd = "2099-01-10";
    state.data!.cohorts = [earlyRecorded];
    state.historyCohorts = [earlyRecorded];

    render(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <UnifiedAgenda />
      </NextIntlClientProvider>,
    );

    // Must not linger in Upcoming even though endsAt > now.
    expect(screen.queryByText("Early Recorded Exception")).toBeNull();

    // Must appear immediately in History with the Completed badge.
    fireEvent.click(
      screen.getByRole("button", { name: en.unifiedSchedule.filter.history }),
    );
    const card = document.getElementById("session-early-exception-recorded");
    expect(card).toBeTruthy();
    expect(card!.className).toContain("border-l-green-400");
    expect(within(card!).getByText(en.agendaEvents.completed)).toBeTruthy();

    // Switching back to Upcoming and arriving via #session-<id> switches to History (not All).
    fireEvent.click(
      screen.getByRole("button", { name: en.unifiedSchedule.filter.upcoming }),
    );
    window.history.replaceState(null, "", "#session-early-exception-recorded");
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(
      screen
        .getByRole("button", { name: en.unifiedSchedule.filter.history })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  } finally {
    window.history.replaceState(null, "", previousUrl);
  }
});

it("transitions an early-recorded exception out of Upcoming and immediately into History even with stale pre-submission history cache", () => {
  const scheduledException = {
    ...attendanceOccurrence,
    id: "live-early-exception",
    subjects: ["Live Early Exception"],
    kind: "EXTRA" as const,
    date: "2099-01-01",
    startsAt: new Date("2099-01-01T10:00:00Z"),
    endsAt: new Date("2099-01-01T10:45:00Z"),
    status: "SCHEDULED",
    needsAttendance: false,
    canRecordAttendance: true,
  };
  state.data!.windowStart = "2098-12-28";
  state.data!.windowEnd = "2099-01-10";
  state.data!.cohorts = [scheduledException];
  state.historyCohorts = [];

  const view = render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );

  // Visit History first (empty cache), then return to Upcoming where the exception is actionable.
  fireEvent.click(
    screen.getByRole("button", { name: en.unifiedSchedule.filter.history }),
  );
  expect(document.getElementById("session-live-early-exception")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.unifiedSchedule.filter.upcoming }),
  );
  expect(document.getElementById("session-live-early-exception")).toBeTruthy();

  // Simulate agenda refresh after early attendance submission while history cache is still pre-submission.
  state.data = {
    ...state.data!,
    cohorts: [
      {
        ...scheduledException,
        status: "RECORDED",
        needsAttendance: false,
        canRecordAttendance: false,
      },
    ],
  };
  view.rerender(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );

  expect(document.getElementById("session-live-early-exception")).toBeNull();
  expect(screen.queryByText("Live Early Exception")).toBeNull();

  // Switching to History must surface the recorded exception immediately via merged agenda data.
  fireEvent.click(
    screen.getByRole("button", { name: en.unifiedSchedule.filter.history }),
  );
  const card = document.getElementById("session-live-early-exception");
  expect(card).toBeTruthy();
  expect(within(card!).getByText(en.agendaEvents.completed)).toBeTruthy();
});

it("hides recorded sessions from tutee dashboard preview while keeping them in the full tutee week agenda", () => {
  const recorded = {
    ...attendanceOccurrence,
    id: "tutee-early-recorded",
    subjects: ["Tutee Early Recorded"],
    date: "2099-01-01",
    startsAt: new Date("2099-01-01T10:00:00Z"),
    endsAt: new Date("2099-01-01T10:45:00Z"),
    status: "RECORDED",
    needsAttendance: false,
    canRecordAttendance: false,
  };
  state.data!.windowStart = "2098-12-28";
  state.data!.windowEnd = "2099-01-10";
  state.data!.cohorts = [recorded];

  const previewRender = render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" preview />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText("Tutee Early Recorded")).toBeNull();
  previewRender.unmount();

  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText("Tutee Early Recorded")).toBeTruthy();
});

it("does not keep a stale cached history entry visible in Upcoming after live agenda removes it", () => {
  state.data!.cohorts = [];
  state.historyCohorts = [
    {
      ...attendanceOccurrence,
      id: "stale-overdue-history",
      subjects: ["Stale Overdue Cached Session"],
      date: "2020-01-01",
      startsAt: new Date("2020-01-01T07:00:00Z"),
      endsAt: new Date("2020-01-01T07:45:00Z"),
      status: "SCHEDULED",
      needsAttendance: true,
      canRecordAttendance: true,
    },
  ];
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText("Stale Overdue Cached Session")).toBeNull();
});

it("shows Request separate rescheduling to a tutee whose counteroffer is already ACCEPTED on a pending group request (#1514)", async () => {
  const myAcceptedResponse = {
    id: "resp-me",
    actorKey: "tutee:me",
    name: "Counterproposing Learner",
    state: "ACCEPTED" as const,
    deadline: null,
    deliveredAt: new Date("2099-01-01T07:00:00Z"),
    acceptedBy: "AUTHOR",
    isMe: true,
  };
  const peerPendingResponse = {
    id: "resp-peer",
    actorKey: "tutee:peer",
    name: "Waiting Peer",
    state: "PENDING" as const,
    deadline: new Date("2099-01-02T07:00:00Z"),
    deliveredAt: new Date("2099-01-01T07:00:00Z"),
    acceptedBy: null,
    isMe: false,
  };
  state.data!.requests = [
    {
      id: "group-counter-req",
      version: 2,
      planId: "plan-synthetic",
      cohortId: "cohort-synthetic",
      kind: "RESCHEDULE",
      scope: "ALL",
      status: "PENDING",
      stage: 1,
      participantIds: ["me", "peer"],
      currentOffer: {
        id: "offer-2",
        date: "2099-01-04",
        startMin: 900,
        endMin: 945,
        roomId: null,
        online: true,
        startsAt: new Date("2099-01-04T07:00:00Z"),
        endsAt: new Date("2099-01-04T07:45:00Z"),
        cutoffAt: new Date("2099-01-03T07:00:00Z"),
        schoolClosed: false,
        requiresExplicitAcceptance: false,
        responses: [myAcceptedResponse, peerPendingResponse],
        myResponse: myAcceptedResponse,
        canReject: false,
        canRequestSplit: true,
      },
    },
    {
      id: "cancel-req",
      version: 1,
      planId: "plan-synthetic",
      cohortId: "cohort-synthetic",
      kind: "CANCEL",
      scope: "ALL",
      status: "PENDING",
      stage: 1,
      participantIds: ["me", "peer"],
      currentOffer: {
        id: "offer-cancel",
        date: "2099-01-05",
        startMin: 900,
        endMin: 945,
        roomId: null,
        online: true,
        startsAt: new Date("2099-01-05T07:00:00Z"),
        endsAt: new Date("2099-01-05T07:45:00Z"),
        cutoffAt: new Date("2099-01-04T07:00:00Z"),
        schoolClosed: false,
        requiresExplicitAcceptance: false,
        responses: [myAcceptedResponse, peerPendingResponse],
        myResponse: myAcceptedResponse,
        canReject: false,
        canRequestSplit: true,
      },
    },
    {
      id: "completed-req",
      version: 4,
      planId: "plan-synthetic",
      cohortId: "cohort-synthetic",
      kind: "RESCHEDULE",
      scope: "ALL",
      status: "ACCEPTED",
      stage: 1,
      participantIds: ["me", "peer"],
      currentOffer: {
        id: "offer-done",
        date: "2099-01-06",
        startMin: 900,
        endMin: 945,
        roomId: null,
        online: true,
        startsAt: new Date("2099-01-06T07:00:00Z"),
        endsAt: new Date("2099-01-06T07:45:00Z"),
        cutoffAt: new Date("2099-01-05T07:00:00Z"),
        schoolClosed: false,
        requiresExplicitAcceptance: false,
        responses: [myAcceptedResponse],
        myResponse: myAcceptedResponse,
        canReject: false,
        canRequestSplit: true,
      },
    },
  ];

  show("tutee");

  const splitButtons = screen.getAllByRole("button", {
    name: messages.requestSeparate,
  });
  expect(splitButtons).toHaveLength(1);
  expect(screen.queryByRole("button", { name: messages.accept })).toBeNull();
  expect(
    screen.queryByRole("button", { name: messages.alternative }),
  ).toBeNull();

  fireEvent.click(splitButtons[0]!);
  expect(state.split).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.requestSeparate,
      }),
    );
  });
  expect(state.split).toHaveBeenCalledOnce();
  expect(state.split.mock.calls[0]?.[0]).toMatchObject({
    requestId: "group-counter-req",
    expectedVersion: 2,
  });
});

it("hides obsolete suggestions whose source version no longer matches the cohort and closes a stale Formalize editor on Reload (#1504)", async () => {
  const cohort = state.data!.cohorts[0]!;
  state.data!.cohorts = [
    {
      ...cohort,
      version: 2,
      date: "2099-01-02",
      startsAt: new Date("2099-01-02T07:00:00Z"),
      endsAt: new Date("2099-01-02T07:45:00Z"),
    },
  ];
  state.data!.suggestions = [
    {
      id: "stale-suggestion",
      planId: cohort.planId,
      cohortId: cohort.id,
      tuteeId: cohort.tutees[0]!.id,
      date: "2099-01-04",
      startMin: 900,
      roomId: null,
      online: true,
      version: 1,
      sourceVersion: 1,
      tuteeName: cohort.tutees[0]!.name,
    },
  ];

  show("tutor");
  expect(screen.queryByRole("button", { name: messages.formalize })).toBeNull();
  expect(screen.queryByText(messages.suggestions)).toBeNull();
});

it("closes a stale Formalize dialog on Reload when a concurrent group split removes the suggestion (#1504)", async () => {
  const cohort = state.data!.cohorts[0]!;
  const futureCohort = {
    ...cohort,
    version: 1,
    date: "2099-01-02",
    startsAt: new Date("2099-01-02T07:00:00Z"),
    endsAt: new Date("2099-01-02T07:45:00Z"),
  };
  state.data!.cohorts = [futureCohort];
  state.data!.suggestions = [
    {
      id: "valid-then-stale-suggestion",
      planId: cohort.planId,
      cohortId: cohort.id,
      tuteeId: cohort.tutees[0]!.id,
      date: "2099-01-04",
      startMin: 900,
      roomId: null,
      online: true,
      version: 1,
      sourceVersion: 1,
      tuteeName: cohort.tutees[0]!.name,
    },
  ];
  state.propose.mockRejectedValueOnce({
    data: { code: "CONFLICT" },
    message: "The suggestion changed or does not exactly match this proposal.",
  });
  state.refetch.mockImplementationOnce(async () => {
    state.data = {
      ...state.data!,
      cohorts: [{ ...futureCohort, version: 2 }],
      suggestions: [],
    };
    return { data: state.data };
  });

  show("tutor");
  fireEvent.click(screen.getByRole("button", { name: messages.formalize }));
  const dialog = screen.getByRole("dialog");
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.review }),
    );
  });
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.sendProposal,
      }),
    );
  });
  const reloadButton = within(screen.getByRole("dialog")).getByRole("button", {
    name: messages.reload,
  });
  await act(async () => {
    fireEvent.click(reloadButton);
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("allows adding an extra session from an active pairing during a multi-week winter break when no regular cohorts exist", async () => {
  state.data!.windowStart = "2026-12-21";
  state.data!.windowEnd = "2027-01-03";
  state.data!.cohorts = [];
  state.data!.schoolCalendarDays = [
    { date: "2026-12-25", isSchoolDay: false, timetableWeekday: null, active: true },
    { date: "2026-12-26", isSchoolDay: false, timetableWeekday: null, active: true },
  ];
  (state.data as Record<string, unknown>).extraPairingSources = [
    {
      id: "pairing-winter-1",
      primaryPairingId: "pairing-winter-1",
      pairingIds: ["pairing-winter-1"],
      subjects: ["AP Calculus"],
      tutees: [
        { id: "tutee-a", name: "Alice" },
        { id: "tutee-b", name: "Bob" },
      ],
      roomId: "room-101",
      roomName: "Room 101",
      recurringSchedule: {
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
      },
      defaultDate: "2026-12-25",
      defaultStartMin: 900,
    },
  ];
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );
  const globalExtra = screen.getByRole<HTMLButtonElement>("button", {
    name: "Global extra",
  });
  expect(globalExtra.disabled).toBe(false);
  fireEvent.click(globalExtra);
  const picker = screen.getByRole("dialog");
  expect(within(picker).getByText("AP Calculus")).toBeTruthy();
  expect(within(picker).getByText("Alice, Bob")).toBeTruthy();
  expect(within(picker).getByText("Mon 15:00–15:45")).toBeTruthy();
  fireEvent.click(
    within(picker).getByRole("button", {
      name: en.unifiedSchedule.chooseSession,
    }),
  );
  const editorDialog = screen.getByRole("dialog");
  expect(editorDialog.textContent).toContain(messages.schoolClosedProposal);
  fireEvent.change(within(editorDialog).getByLabelText(messages.date), {
    target: { value: "2026-12-26" },
  });
  await act(async () => {
    fireEvent.click(
      within(editorDialog).getByRole("button", { name: messages.review }),
    );
  });
  expect(state.previewLocation).toHaveBeenCalledWith(
    expect.objectContaining({
      mode: "propose",
      pairingId: "pairing-winter-1",
      expectedTuteeIds: ["tutee-a", "tutee-b"],
      kind: "EXTRA",
      date: "2026-12-26",
      scope: "ALL",
    }),
    { staleTime: 0 },
  );
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.sendProposal,
      }),
    );
  });
  expect(state.propose).toHaveBeenCalledWith(
    expect.objectContaining({
      pairingId: "pairing-winter-1",
      expectedTuteeIds: ["tutee-a", "tutee-b"],
      kind: "EXTRA",
      date: "2026-12-26",
      scope: "ALL",
      roomId: "allocated",
    }),
  );
});

it("deduplicates pairing extra sources when a future REGULAR cohort exists, keeps pairing source when only an EXTRA cohort exists, and hides EXTRA_SOURCE anchors from timeline views", () => {
  const regularCohort = {
    ...attendanceOccurrence,
    id: "regular-future",
    kind: "REGULAR",
    primaryPairingId: "pairing-regular",
    pairingIds: ["pairing-regular"],
    subjects: ["Physics"],
    date: "2099-01-05",
    startsAt: new Date("2099-01-05T07:00:00Z"),
    endsAt: new Date("2099-01-05T07:45:00Z"),
    needsAttendance: false,
    canRecordAttendance: false,
  };
  const extraOnlyCohort = {
    ...attendanceOccurrence,
    id: "extra-future",
    kind: "EXTRA",
    primaryPairingId: "pairing-break",
    pairingIds: ["pairing-break"],
    subjects: ["Chemistry"],
    tutees: [{ id: "tutee-a", name: "Alice", excuse: null }],
    date: "2099-01-06",
    startsAt: new Date("2099-01-06T07:00:00Z"),
    endsAt: new Date("2099-01-06T07:45:00Z"),
    needsAttendance: false,
    canRecordAttendance: false,
  };
  const anchorCohort = {
    ...attendanceOccurrence,
    id: "anchor-hidden",
    kind: "EXTRA_SOURCE",
    status: "CANCELLED",
    primaryPairingId: "pairing-break",
    pairingIds: ["pairing-break"],
    subjects: ["Hidden Anchor Subject"],
    date: "2099-01-07",
    startsAt: new Date("2099-01-07T07:00:00Z"),
    endsAt: new Date("2099-01-07T07:45:00Z"),
    needsAttendance: false,
    canRecordAttendance: false,
  };
  state.data!.cohorts = [regularCohort, extraOnlyCohort, anchorCohort];
  (state.data as Record<string, unknown>).extraPairingSources = [
    {
      id: "pairing-regular",
      primaryPairingId: "pairing-regular",
      pairingIds: ["pairing-regular"],
      subjects: ["Physics"],
      tutees: [{ id: "remaining", name: "Remaining Learner" }],
      roomId: null,
      roomName: null,
      recurringSchedule: {
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
      },
      defaultDate: "2099-01-05",
      defaultStartMin: 900,
    },
    {
      id: "pairing-break",
      primaryPairingId: "pairing-break",
      pairingIds: ["pairing-break"],
      subjects: ["Chemistry"],
      tutees: [
        { id: "tutee-a", name: "Alice" },
        { id: "tutee-b", name: "Bob" },
      ],
      roomId: null,
      roomName: null,
      recurringSchedule: {
        scheduleConfirmed: true,
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
      },
      defaultDate: "2099-01-05",
      defaultStartMin: 900,
    },
  ];
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );
  // Switch to All view: EXTRA_SOURCE anchor must never render as a session card.
  fireEvent.click(
    screen.getByRole("button", { name: en.unifiedSchedule.filter.all }),
  );
  expect(screen.queryByText("Hidden Anchor Subject")).toBeNull();
  // Open extra picker: Physics appears once (from regularCohort), while Chemistry
  // keeps its full pairing source ("Alice, Bob") alongside extraOnlyCohort.
  fireEvent.click(screen.getByRole("button", { name: "Global extra" }));
  const picker = screen.getByRole("dialog");
  expect(within(picker).getAllByText("Physics")).toHaveLength(1);
  expect(within(picker).getByText("Alice, Bob")).toBeTruthy();
});

it("refreshes or closes a pairing-backed extra editor on Reload when the pairing roster changes or disappears", async () => {
  state.data!.cohorts = [];
  (state.data as Record<string, unknown>).extraPairingSources = [
    {
      id: "pairing-winter-reload",
      primaryPairingId: "pairing-winter-reload",
      pairingIds: ["pairing-winter-reload"],
      subjects: ["Biology"],
      tutees: [{ id: "tutee-a", name: "Alice" }],
      roomId: null,
      roomName: null,
      recurringSchedule: {
        scheduleConfirmed: true,
        dayOfWeek: 3,
        startMin: 900,
        endMin: 945,
      },
      defaultDate: "2026-12-25",
      defaultStartMin: 900,
    },
  ];
  state.previewLocation.mockRejectedValueOnce({
    data: { code: "CONFLICT" },
    message: "The assignment or roster changed. Reload the session.",
  });
  state.refetch.mockImplementationOnce(async () => {
    (state.data as Record<string, unknown>).extraPairingSources = [];
    return { data: state.data };
  });
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Global extra" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.unifiedSchedule.chooseSession,
    }),
  );
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.review,
      }),
    );
  });
  const reloadBtn = within(screen.getByRole("dialog")).getByRole("button", {
    name: messages.reload,
  });
  await act(async () => {
    fireEvent.click(reloadBtn);
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("disables Add Extra Session after the quarter end date even when future cohorts exist", () => {
  (state.data as Record<string, unknown>).extraSessionWindow = {
    allowed: false,
    defaultDate: null,
    closedReason: "term_ended",
    endDate: "2026-12-20",
  };
  let capturedOverview: SessionOverview | null = null;
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda
        role="tutor"
        renderOverview={(overview) => {
          capturedOverview = overview;
          return (
            <div>
              <button
                type="button"
                disabled={!overview.canAddExtra}
                onClick={overview.openExtra}
              >
                Global extra
              </button>
              {overview.extraSourceUnavailable &&
                overview.extraClosedAfterEndDate && (
                  <p>{`Quarter ended ${overview.extraClosedAfterEndDate}`}</p>
                )}
            </div>
          );
        }}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Global extra" })
      .disabled,
  ).toBe(true);
  expect(capturedOverview).toMatchObject({
    canAddExtra: false,
    extraSourceUnavailable: true,
    extraClosedAfterEndDate: "2026-12-20",
  });
  expect(screen.getByText("Quarter ended 2026-12-20")).toBeTruthy();
});

it("enforces the quarter end date max bound inside the Add Extra Session editor", async () => {
  state.data!.cohorts = [];
  (state.data as Record<string, unknown>).extraSessionWindow = {
    allowed: true,
    defaultDate: "2026-12-26",
    closedReason: null,
    endDate: "2027-01-10",
  };
  (state.data as Record<string, unknown>).extraPairingSources = [
    {
      id: "pairing-end-cap",
      primaryPairingId: "pairing-end-cap",
      pairingIds: ["pairing-end-cap"],
      subjects: ["Mathematics"],
      tutees: [{ id: "tutee-a", name: "Alice" }],
      roomId: null,
      roomName: null,
      recurringSchedule: {
        scheduleConfirmed: true,
        dayOfWeek: 3,
        startMin: 900,
        endMin: 945,
      },
      defaultDate: "2026-12-26",
      defaultStartMin: 900,
    },
  ];
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <UnifiedAgenda />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Global extra" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.unifiedSchedule.chooseSession,
    }),
  );
  const dialog = screen.getByRole("dialog");
  const dateInput = within(dialog).getByLabelText<HTMLInputElement>(
    messages.date,
  );
  expect(dateInput.max).toBe("2027-01-10");
  expect(
    within(dialog).getByText(
      messages.extraPeriodEndHelp.replace("{date}", "2027-01-10"),
    ),
  ).toBeTruthy();

  fireEvent.change(dateInput, { target: { value: "2027-01-15" } });
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.review }),
    );
  });
  expect(state.previewLocation).not.toHaveBeenCalled();
  expect(
    within(dialog).getByText(
      "Choose a date on or before 2027-01-10 (the end of this tutoring period).",
    ),
  ).toBeTruthy();
});

it.each([
  {
    label: "fully paused Arrange exception modal",
    role: "tutor" as const,
    tutoringPaused: true,
    tutees: [{ id: "tutee-paused", name: "Paused Learner" }],
    pausedTutees: [{ id: "tutee-paused", name: "Paused Learner" }],
    openButton: messages.arrangeException,
  },
  {
    label: "mixed-cohort Arrange exception modal",
    role: "tutor" as const,
    tutoringPaused: false,
    tutees: [{ id: "tutee-scheduled", name: "Scheduled Learner" }],
    pausedTutees: [{ id: "tutee-paused", name: "Paused Learner" }],
    openButton: messages.arrangeException,
  },
  {
    label: "paused Suggest a time modal",
    role: "tutee" as const,
    tutoringPaused: true,
    tutees: [{ id: "tutee-paused", name: "Paused Learner" }],
    pausedTutees: [{ id: "tutee-paused", name: "Paused Learner" }],
    openButton: messages.suggest,
  },
])(
  "closes $label on Reload when the tutoring pause is removed instead of keeping an empty roster",
  async ({ role, tutoringPaused, tutees, pausedTutees, openButton }) => {
    state.data!.windowStart = "2099-01-01";
    state.data!.windowEnd = "2099-01-14";
    const baseCohort = {
      ...state.data!.cohorts[0]!,
      date: "2099-01-02",
      startsAt: new Date("2099-01-02T07:00:00Z"),
      endsAt: new Date("2099-01-02T07:45:00Z"),
    };
    state.data!.cohorts = [
      {
        ...baseCohort,
        version: 1,
        status: tutoringPaused ? "CANCELLED" : "SCHEDULED",
        tutoringPaused,
        canArrangeException: true,
        tutees,
        pausedTutees,
      },
    ];
    state.previewLocation.mockRejectedValueOnce({
      data: { code: "CONFLICT" },
      message: "The session changed. Reload before continuing.",
    });
    state.refetch.mockImplementationOnce(async () => {
      // Admin removed the tutoring pause: cohort remains scheduled, exception flags disappear.
      state.data!.cohorts = [
        {
          ...baseCohort,
          version: 2,
          status: "SCHEDULED",
          tutoringPaused: false,
          canArrangeException: false,
          tutees: [
            { id: "tutee-scheduled", name: "Scheduled Learner" },
            { id: "tutee-paused", name: "Paused Learner" },
          ],
          pausedTutees: [],
        },
      ];
      return { data: state.data };
    });

    render(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <SessionAgenda role={role} view="all" onViewChange={() => undefined} />
      </NextIntlClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: openButton }));
    const dialog = screen.getByRole("dialog");
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: messages.review }),
      );
    });
    const reloadBtn = within(dialog).getByRole("button", {
      name: messages.reload,
    });
    await act(async () => {
      fireEvent.click(reloadBtn);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it("keeps a mixed-cohort Arrange exception modal open on Reload when paused learners remain eligible", async () => {
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  const baseCohort = {
    ...state.data!.cohorts[0]!,
    date: "2099-01-02",
    startsAt: new Date("2099-01-02T07:00:00Z"),
    endsAt: new Date("2099-01-02T07:45:00Z"),
  };
  state.data!.cohorts = [
    {
      ...baseCohort,
      version: 1,
      status: "SCHEDULED",
      tutoringPaused: false,
      canArrangeException: true,
      tutees: [{ id: "tutee-scheduled", name: "Scheduled Learner" }],
      pausedTutees: [{ id: "tutee-paused", name: "Paused Learner" }],
    },
  ];
  state.previewLocation.mockRejectedValueOnce({
    data: { code: "CONFLICT" },
    message: "The session changed. Reload before continuing.",
  });
  state.refetch.mockImplementationOnce(async () => {
    state.data!.cohorts = [
      {
        ...baseCohort,
        version: 2,
        status: "SCHEDULED",
        tutoringPaused: false,
        canArrangeException: true,
        tutees: [{ id: "tutee-scheduled", name: "Scheduled Learner" }],
        pausedTutees: [{ id: "tutee-paused", name: "Paused Learner" }],
      },
    ];
    return { data: state.data };
  });

  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.arrangeException }),
  );
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.review,
      }),
    );
  });
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.reload,
      }),
    );
  });
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Paused Learner")).toBeTruthy();
  expect(within(dialog).queryByText("Scheduled Learner")).toBeNull();

  state.previewLocation.mockResolvedValueOnce({
    roomId: null,
    roomName: null,
    online: false,
    roomUnavailable: true,
    oddTime: false,
  });
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.review }),
    );
  });
  expect(state.previewLocation).toHaveBeenLastCalledWith(
    expect.objectContaining({
      expectedVersion: 2,
      pausedOnly: true,
      tuteeId: "tutee-paused",
    }),
    { staleTime: 0 },
  );
});

it("passes explicit tuteeId through preview and commit when a shared-account tutee suggests a time", async () => {
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  const baseCohort = {
    ...state.data!.cohorts[0]!,
    date: "2099-01-02",
    startsAt: new Date("2099-01-02T07:00:00Z"),
    endsAt: new Date("2099-01-02T07:45:00Z"),
  };
  state.data!.cohorts = [
    {
      ...baseCohort,
      version: 3,
      status: "SCHEDULED",
      tutoringPaused: false,
      canArrangeException: true,
      tutees: [
        { id: "tutee-b", name: "Beta Learner" },
        { id: "tutee-a", name: "Alpha Learner" },
      ],
      pausedTutees: [{ id: "tutee-0", name: "Paused Learner" }],
    },
  ];
  state.previewLocation.mockResolvedValueOnce({
    roomId: "room-1",
    roomName: "Room 101",
    online: false,
    roomUnavailable: false,
    oddTime: false,
  });
  state.suggest.mockResolvedValueOnce({ id: "sug-1" });
  state.refetch.mockResolvedValueOnce({ data: state.data });

  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: messages.suggest }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByLabelText(messages.includeAll)).toBeNull();
  const learnerSelect = within(dialog).getByLabelText<HTMLSelectElement>(
    messages.learner,
  );
  // Clearing the learner selection blocks preview/submit with validation error.
  fireEvent.change(learnerSelect, { target: { value: "" } });
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.review }),
    );
  });
  expect(state.previewLocation).not.toHaveBeenCalled();

  fireEvent.change(learnerSelect, { target: { value: "tutee-a" } });
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.review }),
    );
  });
  expect(state.previewLocation).toHaveBeenCalledWith(
    expect.objectContaining({
      mode: "suggest",
      scope: "ONE",
      tuteeId: "tutee-a",
      expectedVersion: 3,
    }),
    { staleTime: 0 },
  );
  expect(within(dialog).getByText(/Alpha Learner/)).toBeTruthy();
  expect(within(dialog).queryByText(/Beta Learner/)).toBeNull();
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.sendSuggestion }),
    );
  });
  expect(state.suggest).toHaveBeenCalledWith(
    expect.objectContaining({
      cohortId: baseCohort.id,
      expectedVersion: 3,
      tuteeId: "tutee-a",
    }),
  );
});

it("closes an open alternative modal on Reload when a ONE request advances to stage 3 (non-counterable)", async () => {
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  const baseCohort = {
    ...state.data!.cohorts[0]!,
    date: "2099-01-02",
    startsAt: new Date("2099-01-02T07:00:00Z"),
    endsAt: new Date("2099-01-02T07:45:00Z"),
  };
  const myResp = {
    id: "resp-one",
    actorKey: "tutee:tutee-a",
    name: "Alpha Learner",
    state: "PENDING",
    deadline: new Date("2099-01-01T07:00:00Z"),
    deliveredAt: new Date("2098-12-31T07:00:00Z"),
    acceptedBy: null,
    isMe: true,
  };
  const makeRequest = (stage: number, version: number) => ({
    id: "req-stage",
    version,
    planId: baseCohort.planId,
    cohortId: baseCohort.id,
    kind: "RESCHEDULE",
    scope: "ONE",
    status: "PENDING",
    stage,
    participantIds: ["tutee-a"],
    currentOffer: {
      id: `offer-${stage}`,
      date: "2099-01-03",
      startMin: 900,
      endMin: 945,
      roomId: null,
      online: true,
      startsAt: new Date("2099-01-03T07:00:00Z"),
      endsAt: new Date("2099-01-03T07:45:00Z"),
      cutoffAt: new Date("2099-01-02T07:00:00Z"),
      responses: [myResp],
      myResponse: myResp,
      schoolClosed: false,
      canReject: true,
      canRequestSplit: false,
    },
  });
  state.data!.cohorts = [baseCohort];
  state.data!.requests = [makeRequest(1, 1)];
  state.previewLocation.mockRejectedValueOnce({
    data: { code: "CONFLICT" },
    message: "This offer is no longer available for a counteroffer.",
  });
  state.refetch.mockImplementationOnce(async () => {
    state.data!.requests = [makeRequest(3, 3)];
    return { data: state.data };
  });

  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutee" />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: messages.alternative }));
  const dialog = screen.getByRole("dialog");
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.review }),
    );
  });
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.reload }),
    );
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("closes a non-paused propose modal on Reload when tutor write access is revoked or session starts", async () => {
  state.data!.windowStart = "2099-01-01";
  state.data!.windowEnd = "2099-01-14";
  const baseCohort = {
    ...state.data!.cohorts[0]!,
    date: "2099-01-02",
    startsAt: new Date("2099-01-02T07:00:00Z"),
    endsAt: new Date("2099-01-02T07:45:00Z"),
  };
  state.data!.cohorts = [baseCohort];
  state.previewLocation.mockRejectedValueOnce({
    data: { code: "CONFLICT" },
    message: "The session changed. Reload before continuing.",
  });
  state.refetch.mockImplementationOnce(async () => {
    state.data!.canTutorWrite = false;
    return { data: state.data };
  });

  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <SessionAgenda role="tutor" />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: messages.reschedule }));
  const dialog = screen.getByRole("dialog");
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.review }),
    );
  });
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.reload }),
    );
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("exposes #session-requests-title for suggestions-only state and focuses it cleanly via hash navigation", () => {
  const cohort = state.data!.cohorts[0]!;
  cohort.startsAt = new Date("2099-01-01T07:00:00Z");
  cohort.endsAt = new Date("2099-01-01T07:45:00Z");
  cohort.date = "2099-01-01";
  const historicalRequest: Agenda["requests"][number] = {
    ...cancellationRequest(),
    id: "historical-accepted-request",
    status: "ACCEPTED",
  };
  state.data!.requests = [historicalRequest];
  state.data!.suggestions = [
    {
      id: "suggestion-only-1",
      version: 1,
      sourceVersion: cohort.version,
      planId: cohort.planId,
      cohortId: cohort.id,
      tuteeId: cohort.tutees[0]!.id,
      tuteeName: cohort.tutees[0]!.name,
      date: "2099-01-02",
      startMin: 900,
      roomId: null,
      online: true,
    },
  ];

  const previousUrl = window.location.href;
  const frames: FrameRequestCallback[] = [];
  const requestFrame = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
  const cancelFrame = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => undefined);
  const scroll = vi
    .spyOn(window, "scrollBy")
    .mockImplementation(() => undefined);
  let view: ReturnType<typeof render> | undefined;
  try {
    window.history.replaceState(null, "", "#session-requests-title");
    view = render(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <SessionAgenda role="tutor" />
      </NextIntlClientProvider>,
    );
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });

    // Suggestions-only state owns #session-requests-title uniquely (even with historical requests present).
    const matches = document.querySelectorAll("#session-requests-title");
    expect(matches).toHaveLength(1);
    const heading = matches[0] as HTMLElement;
    expect(heading.textContent).toBe(messages.suggestions);
    expect(document.activeElement).toBe(heading);
    expect(document.getElementById("session-historical-requests-title")).toBeTruthy();

    // Subsequent hashchange to #session-requests-title re-focuses it cleanly.
    heading.blur();
    expect(document.activeElement).not.toBe(heading);
    act(() => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    expect(document.activeElement).toBe(heading);

    // When an active request is also present, #session-requests-title stays on the active requests heading
    // and suggestions use #session-suggestions-title without duplicate IDs.
    state.data!.requests = [cancellationRequest(), historicalRequest];
    view.rerender(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <SessionAgenda role="tutor" />
      </NextIntlClientProvider>,
    );
    expect(document.querySelectorAll("#session-requests-title")).toHaveLength(1);
    expect(
      document.getElementById("session-requests-title")?.textContent,
    ).toBe(messages.requests);
    expect(
      document.getElementById("session-suggestions-title")?.textContent,
    ).toBe(messages.suggestions);
  } finally {
    view?.unmount();
    window.history.replaceState(null, "", previousUrl);
    requestFrame.mockRestore();
    cancelFrame.mockRestore();
    scroll.mockRestore();
  }
});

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
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../messages/en.json";
import chinese from "../../../messages/zh.json";
import PatrolPage from "./page";
import type { RouterInputs } from "~/trpc/react";
import { createTestQueryClient } from "~/test/query-client";

type PatrolInput = RouterInputs["crew"]["submitPatrol"];

const state = vi.hoisted(() => ({
  hours: 0,
  status: "ACTIVE",
  isPending: false,
  isSuccess: true,
  error: null as { message: string } | null,
  mutate: vi.fn(),
  invalidateConfig: vi.fn(),
  invalidateHistory: vi.fn(),
  readError: ((): Record<
    string,
    { message: string; data?: { code: string } } | undefined
  > => ({}))(),
  cold: false,
  configCold: false,
  optOutError: null as { message: string } | null,
  recallError: null as { message: string } | null,
  pendingRequest: null as {
    id: string;
    kind?: "OPT_OUT" | "REENTRY";
    eligibleAt?: Date | null;
    cooldownActive?: boolean;
    requestedAt?: Date;
    reason?: string | null;
  } | null,
  optOutCooldownDays: undefined as number | undefined,
  refetch: vi.fn(),
  optOut: vi.fn(),
  invalidateStatus: vi.fn(),
  reviewTime: 0,
  myHours: 0.5,
  patrols: [] as unknown[],
}));
const lifecycle = vi.hoisted(() => ({
  onSuccess: () => Promise.resolve(),
  onSettled: (): void => undefined,
  recallOnSuccess: () => Promise.resolve(),
  reentryOnSuccess: () => Promise.resolve(),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      crew: {
        myStatus: { invalidate: state.invalidateStatus },
        patrolConfig: { invalidate: state.invalidateConfig },
        myPatrols: { invalidate: state.invalidateHistory },
      },
    }),
    crew: {
      myStatus: {
        name: "status",
        useQuery: () => ({
          data: state.cold
            ? undefined
            : {
                status: state.status,
                pendingRequest: state.pendingRequest,
                ...(state.optOutCooldownDays !== undefined
                  ? { optOutCooldownDays: state.optOutCooldownDays }
                  : {}),
              },
          error: state.readError.status,
          isSuccess: !state.cold && !state.readError.status,
          isFetching: false,
          refetch: state.refetch,
        }),
      },
      patrolConfig: {
        name: "config",
        useQuery: () => ({
          data:
            state.cold || state.configCold
              ? undefined
              : {
                  rooms: [{ id: "room", name: "Test room" }],
                  periodLabel: "26-27 S1",
                  schoolYear: "26-27",
                  semester: "S1",
                  myHours: state.myHours,
                  myPatrols: 2,
                },
          error: state.readError.config,
          isSuccess: !state.cold && !state.configCold && !state.readError.config,
          isFetching: false,
          refetch: state.refetch,
        }),
      },
      myPatrols: {
        name: "history",
        useQuery: () => ({
          data: state.cold ? undefined : state.patrols,
          error: state.readError.history,
          isSuccess: !state.cold && !state.readError.history,
          isFetching: false,
          refetch: state.refetch,
        }),
      },
      requestOptOut: {
        useMutation: () => ({
          mutateAsync: state.optOut,
          isPending: false,
          error: state.optOutError,
        }),
      },
      recallOptOut: {
        useMutation: (options?: { onSuccess?: () => Promise<void> }) => {
          if (options?.onSuccess) lifecycle.recallOnSuccess = options.onSuccess;
          return { mutate: vi.fn(), error: state.recallError };
        },
      },
      requestReentry: {
        useMutation: (options?: { onSuccess?: () => Promise<void> }) => {
          if (options?.onSuccess)
            lifecycle.reentryOnSuccess = options.onSuccess;
          return { mutate: vi.fn() };
        },
      },
      submitPatrol: {
        useMutation: (options: typeof lifecycle) => {
          Object.assign(lifecycle, options);
          return { ...state, data: { hours: state.hours } };
        },
      },
    },
  },
}));
vi.mock("@trpc/react-query", () => ({
  getQueryKey: (procedure: { name: string }) => [procedure.name],
}));
let queryClient: QueryClient;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
beforeEach(() => {
  Object.assign(state, {
    hours: 0,
    status: "ACTIVE",
    isPending: false,
    isSuccess: true,
    error: null,
  });
  state.readError = {};
  state.cold = false;
  state.configCold = false;
  state.optOutError = null;
  state.recallError = null;
  state.pendingRequest = null;
  state.optOutCooldownDays = undefined;
  state.refetch.mockReset();
  state.optOut.mockReset().mockResolvedValue({ id: "opt-out-1" });
  state.invalidateStatus.mockReset().mockResolvedValue(undefined);
  state.reviewTime = 0;
  state.myHours = 0.5;
  state.patrols = [];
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
  queryClient = createTestQueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  state.mutate.mockReset();
  state.invalidateConfig.mockReset().mockResolvedValue(undefined);
  state.invalidateHistory.mockReset().mockResolvedValue(undefined);
});
const view = (locale: "en" | "zh" = "en") => (
  <QueryClientProvider client={queryClient}>
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Shanghai"
      messages={locale === "zh" ? chinese : messages}
    >
      <PatrolPage />
    </NextIntlClientProvider>
  </QueryClientProvider>
);
const show = (locale: "en" | "zh" = "en") => render(view(locale));

function openCrewReview(locale: "en" | "zh" = "en") {
  const copy = locale === "zh" ? chinese : messages;
  vi.spyOn(performance, "now").mockImplementation(() => state.reviewTime);
  const opener = screen.getByRole("button", {
    name: copy.crew.patrol.optOut.request,
  });
  expect(opener.className).toContain("btn-danger");
  fireEvent.click(opener);
  fireEvent.change(screen.getByLabelText(copy.crew.patrol.optOut.reasonLabel), {
    target: { value: "  Exam schedule  " },
  });
  fireEvent.click(
    screen.getByRole("button", { name: copy.crew.patrol.optOut.submit }),
  );
  return within(
    screen.getByRole("dialog", { name: copy.crew.patrol.optOut.request }),
  );
}
function readyCrewReview() {
  act(() => {
    state.reviewTime += 3_000;
    fireEvent.focus(window);
  });
  return within(screen.getByRole("dialog")).getByRole("button", {
    name: messages.crew.patrol.optOut.submit,
  });
}

it.each(["en", "zh"] as const)(
  "reviews the red crew opt-out request and keeps cancellation safe in %s",
  (locale) => {
    show(locale);
    const copy = locale === "zh" ? chinese : messages;
    const waitLabel = copy.workflow.wait.replace("{seconds}", "3");
    const review = openCrewReview(locale);
    const confirm = review.getByRole<HTMLButtonElement>("button", {
      name: waitLabel,
    });
    expect(confirm.className).toContain("btn-danger");
    expect(confirm.disabled).toBe(true);
    expect(review.getByText("Exam schedule")).toBeTruthy();
    expect(review.getByText(copy.tutor.settings.optOutReviewHelp)).toBeTruthy();
    fireEvent.click(confirm);
    expect(state.optOut).not.toHaveBeenCalled();
    fireEvent.click(
      review.getByRole("button", { name: copy.actionReview.cancel }),
    );
    expect(
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: copy.crew.patrol.optOut.reasonLabel,
      }).value,
    ).toBe("  Exam schedule  ");
    fireEvent.click(
      screen.getByRole("button", { name: copy.crew.patrol.optOut.submit }),
    );
    expect(
      within(screen.getByRole("dialog")).getByRole<HTMLButtonElement>(
        "button",
        { name: waitLabel },
      ).disabled,
    ).toBe(true);
  },
);

it("admits one crew request, freezes pending inputs and retains a rejected reason", async () => {
  let reject!: (error: Error) => void;
  state.optOut.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  show();
  openCrewReview();
  const confirm = readyCrewReview();
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(state.optOut).toHaveBeenCalledExactlyOnceWith({
    reason: "Exam schedule",
  });
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: messages.crew.patrol.optOut.reasonLabel,
    }).disabled,
  ).toBe(true);
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { cancelable: true }),
  );
  expect(screen.getByRole("dialog")).toBeTruthy();
  await act(async () => {
    reject(new Error("Request failed"));
  });
  expect(screen.getByRole("alert").textContent).toContain("Request failed");
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.actionReview.cancel,
    }),
  );
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: messages.crew.patrol.optOut.reasonLabel,
    }).value,
  ).toBe("  Exam schedule  ");
  expect(state.invalidateStatus).not.toHaveBeenCalled();
});

it("recovers an accepted crew request through reads only after the review closes", async () => {
  state.invalidateStatus.mockRejectedValueOnce(new Error("Read unavailable"));
  show();
  openCrewReview();
  fireEvent.click(readyCrewReview());
  await screen.findByText(messages.actionReview.refreshFailed);
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.actionReview.close,
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.actionReview.retry }),
  );
  await screen.findByText(messages.tutor.settings.optOutSubmitted);
  expect(state.optOut).toHaveBeenCalledOnce();
  expect(state.invalidateStatus).toHaveBeenCalledTimes(2);
});

it("rechecks crew status and conceals private review evidence after access denial", async () => {
  const rendered = show();
  openCrewReview();
  state.status = "OPTED_OUT";
  rendered.rerender(view());
  fireEvent.click(readyCrewReview());
  await screen.findByText(messages.participantRecovery.loadFailed);
  expect(state.optOut).not.toHaveBeenCalled();
  state.readError.status = { message: "Denied", data: { code: "FORBIDDEN" } };
  rendered.rerender(view());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("Exam schedule")).toBeNull();
});

it("announces that evidence was saved without claiming zero-hour submissions earned credit", () => {
  state.hours = 0;
  show();
  expect(screen.getByRole("status").textContent).toBe(
    messages.crew.patrol.recordedWithoutCredit,
  );
  expect(screen.getByRole("status").textContent).toMatch(/no extra hours/i);
  expect(screen.getByRole("status").textContent).toMatch(/20 minutes/i);
  expect(screen.getByText(messages.crew.patrol.subtitle)).toBeTruthy();
});
it("keeps the ordinary success confirmation for an awarded sweep", () => {
  state.hours = 0.5;
  show();
  expect(screen.getByRole("status").textContent).toBe("Patrol recorded.");
});

it.each([0, 0.5])(
  "localizes the actual %s-hour outcome in Chinese",
  (hours) => {
    state.hours = hours;
    show("zh");
    expect(screen.getByRole("status").textContent).toBe(
      hours === 0
        ? chinese.crew.patrol.recordedWithoutCredit
        : chinese.crew.patrol.submitted,
    );
  },
);

it("disables submission while pending and retains the draft and request key after an error", () => {
  state.isSuccess = false;
  const rendered = show();
  fireEvent.click(screen.getByRole("button", { name: "1" }));
  const note = screen.getByPlaceholderText(
    messages.crew.patrol.notePlaceholder,
  );
  fireEvent.change(note, { target: { value: "Synthetic observation" } });
  fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
  const original = state.mutate.mock.calls[0]?.[0] as unknown;
  expect(original).toMatchObject({
    note: "Synthetic observation",
    observations: [{ roomId: "room", headcount: "ONE" }],
  });
  state.isPending = true;
  rendered.rerender(view());
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.crew.patrol.submitting,
    }).disabled,
  ).toBe(true);
  state.isPending = false;
  state.error = { message: "Temporary connection error" };
  lifecycle.onSettled();
  rendered.rerender(view());
  expect(screen.getByRole("alert").textContent).toBe(state.error.message);
  expect((note as HTMLTextAreaElement).value).toBe("Synthetic observation");
  fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
  expect(state.mutate.mock.calls[1]?.[0]).toEqual(original);
});

it("guards rapid/programmatic edits and duplicate submits until the saved draft finishes refreshing", async () => {
  state.isSuccess = false;
  const rendered = show();
  const one = screen.getByRole<HTMLButtonElement>("button", { name: "1" });
  const three = screen.getByRole<HTMLButtonElement>("button", { name: "3" });
  const note = screen.getByPlaceholderText<HTMLTextAreaElement>(
    messages.crew.patrol.notePlaceholder,
  );
  const submit = screen.getByRole("button", { name: /Submit Patrol/ });
  fireEvent.click(one);
  fireEvent.change(note, { target: { value: "Submitted note" } });
  fireEvent.click(submit);
  // Deliberately leave the mocked React mutation state idle for this synchronous event gap.
  fireEvent.click(three);
  fireEvent.change(note, {
    target: { value: "Must not overwrite the in-flight draft" },
  });
  fireEvent.click(submit);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  expect(one.getAttribute("aria-pressed")).toBe("true");
  expect(three.getAttribute("aria-pressed")).toBe("false");
  expect(note.value).toBe("Submitted note");
  state.isPending = true;
  rendered.rerender(view());
  expect(one.disabled).toBe(true);
  expect(three.disabled).toBe(true);
  expect(note.disabled).toBe(true);
  fireEvent.change(note, { target: { value: "Programmatic pending edit" } });
  expect(note.value).toBe("Submitted note");

  let finishRefresh!: () => void;
  state.invalidateConfig.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishRefresh = resolve;
    }),
  );
  let succeeded!: Promise<void>;
  act(() => {
    succeeded = lifecycle.onSuccess();
  });
  // The server has answered, but the ref guard must remain until success processing settles.
  state.isPending = false;
  rendered.rerender(view());
  fireEvent.click(three);
  fireEvent.change(note, { target: { value: "Refresh is still pending" } });
  expect(three.getAttribute("aria-pressed")).toBe("false");
  expect(note.value).toBe("");
  await act(async () => {
    finishRefresh();
    await succeeded;
    lifecycle.onSettled();
  });
  fireEvent.click(three);
  fireEvent.change(note, { target: { value: "Next draft" } });
  expect(three.getAttribute("aria-pressed")).toBe("true");
  expect(note.value).toBe("Next draft");
});

// Model a server commit separately from its lost transport response. The real endpoint version
// of this scenario is also exercised in the bounded browser rehearsal.
function savedRequests() {
  const saved = new Map<
    string,
    { payload: string; result: { id: string; hours: number } }
  >();
  const responses: { id: string; hours: number }[] = [];
  state.mutate.mockImplementation((input: PatrolInput) => {
    const previous = saved.get(input.submissionKey);
    if (previous) {
      expect(JSON.stringify(input)).toBe(previous.payload);
      responses.push(previous.result);
    } else {
      const result = {
        id: `saved-${saved.size + 1}`,
        hours: saved.size === 0 ? 0.5 : 0,
      };
      saved.set(input.submissionKey, {
        payload: JSON.stringify(input),
        result,
      });
      responses.push(result);
    }
  });
  return { saved, responses };
}

it("recovers an unchanged lost-response retry and then submits the next draft with a fresh key", async () => {
  state.isSuccess = false;
  const { saved, responses } = savedRequests();
  const rendered = show();
  fireEvent.click(screen.getByRole("button", { name: "1" }));
  const note = screen.getByPlaceholderText<HTMLTextAreaElement>(
    messages.crew.patrol.notePlaceholder,
  );
  fireEvent.change(note, { target: { value: "Original" } });
  fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
  const original = state.mutate.mock.calls[0]?.[0] as PatrolInput;
  const snapshot = JSON.stringify(original);
  state.error = { message: "Response lost after save" };
  lifecycle.onSettled();
  rendered.rerender(view());
  fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
  expect(state.mutate.mock.calls[1]?.[0]).toEqual(original);
  expect(saved.size).toBe(1);
  expect(responses[1]).toEqual(responses[0]);
  await act(async () => {
    await lifecycle.onSuccess();
    lifecycle.onSettled();
  });
  state.error = null;
  rendered.rerender(view());
  expect(note.value).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "3" }));
  fireEvent.change(note, { target: { value: "Next intent" } });
  fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
  expect(
    (state.mutate.mock.calls[2]?.[0] as PatrolInput).submissionKey,
  ).not.toBe(original.submissionKey);
  expect(JSON.stringify(original)).toBe(snapshot);
  expect(saved.size).toBe(2);
  expect(responses[2]?.hours).toBe(0);
});

it.each(["count", "observation time", "note", "note whitespace"])(
  "uses the right retry intent after response loss followed by a %s edit",
  (edit) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T01:00:00Z"));
    state.isSuccess = false;
    const { saved } = savedRequests();
    const rendered = show();
    fireEvent.click(screen.getByRole("button", { name: "1" }));
    const note = screen.getByPlaceholderText(
      messages.crew.patrol.notePlaceholder,
    );
    fireEvent.change(note, { target: { value: "Original" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
    const original = state.mutate.mock.calls[0]?.[0] as PatrolInput;
    const snapshot = JSON.stringify(original);
    state.error = { message: "Response lost after save" };
    lifecycle.onSettled();
    rendered.rerender(view());
    vi.setSystemTime(new Date("2026-10-02T01:01:00Z"));
    if (edit === "count")
      fireEvent.click(screen.getByRole("button", { name: "3" }));
    else if (edit === "observation time") {
      fireEvent.click(screen.getByRole("button", { name: "1" }));
      fireEvent.click(screen.getByRole("button", { name: "1" }));
    } else
      fireEvent.change(note, {
        target: { value: edit === "note" ? "Changed" : " Original " },
      });
    fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
    const next = state.mutate.mock.calls[1]?.[0] as PatrolInput;
    expect(JSON.stringify(original)).toBe(snapshot);
    if (edit === "note whitespace") {
      expect(next).toEqual(original);
      expect(saved.size).toBe(1);
    } else {
      expect(next.submissionKey).not.toBe(original.submissionKey);
      expect(saved.size).toBe(2);
      if (edit === "note")
        expect(next.observations).toEqual(original.observations);
      else
        expect(next.observations[0]?.observedAt).not.toEqual(
          original.observations[0]?.observedAt,
        );
    }
  },
);

it.each(["INACTIVE", "OPTED_OUT"])(
  "does not offer patrol submission to %s crew",
  (status) => {
    state.status = status;
    show();
    expect(screen.queryByRole("button", { name: /Submit Patrol/ })).toBeNull();
    expect(state.mutate).not.toHaveBeenCalled();
  },
);

it("does not mistake a failed initial status read for admin access or loaded zero totals", () => {
  state.cold = true;
  state.readError.status = { message: "Offline" };
  show();
  expect(screen.getByRole("alert").textContent).toContain(
    "Could not load Crew status",
  );
  expect(screen.queryByText("0.0 h")).toBeNull();
  expect(screen.queryByText("0 h")).toBeNull();
  expect(screen.queryByText(messages.crew.patrol.noRooms)).toBeNull();
  expect(screen.queryByRole("button", { name: /Submit Patrol/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry Crew status" }));
  expect(state.refetch).toHaveBeenCalledOnce();
});
it("keeps a sweep draft beside a failed refresh and disables dependent writes until recovery", () => {
  state.isSuccess = false;
  const rendered = show();
  fireEvent.click(screen.getByRole("button", { name: "1" }));
  fireEvent.change(screen.getByLabelText(messages.crew.patrol.noteLabel), {
    target: { value: "Retained sweep" },
  });
  state.readError.config = { message: "Offline" };
  rendered.rerender(view());
  expect(
    screen.getByLabelText<HTMLTextAreaElement>(messages.crew.patrol.noteLabel)
      .value,
  ).toBe("Retained sweep");
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: /Submit Patrol/ })
      .disabled,
  ).toBe(true);
  expect(
    screen.getByRole("button", { name: "1" }).getAttribute("aria-pressed"),
  ).toBe("true");
  state.readError = {};
  rendered.rerender(view());
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: /Submit Patrol/ })
      .disabled,
  ).toBe(false);
});
it("evicts concealed patrol evidence on revocation and does not restore it on a network failure", () => {
  const rendered = show();
  queryClient.setQueryData(["status"], { status: "ACTIVE" });
  queryClient.setQueryData(["config"], { private: true });
  fireEvent.click(screen.getByRole("button", { name: "1" }));
  state.readError.status = { message: "Denied", data: { code: "FORBIDDEN" } };
  rendered.rerender(view());
  expect(screen.queryByText("Test room")).toBeNull();
  expect(queryClient.getQueryData(["status"])).toBeUndefined();
  expect(queryClient.getQueryData(["config"])).toBeUndefined();
  state.readError.status = { message: "Offline" };
  rendered.rerender(view());
  expect(screen.queryByText("Test room")).toBeNull();
  state.readError = {};
  rendered.rerender(view());
  expect(screen.getByText("Test room")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "1" }).getAttribute("aria-pressed"),
  ).toBe("false");
});
it.each(["en", "zh"] as const)(
  "associates persistent note and reason labels in %s",
  (locale) => {
    show(locale);
    const labels = locale === "zh" ? chinese : messages;
    expect(screen.getByLabelText(labels.crew.patrol.noteLabel).tagName).toBe(
      "TEXTAREA",
    );
    fireEvent.click(
      screen.getByRole("button", { name: labels.crew.patrol.optOut.request }),
    );
    expect(
      screen.getByLabelText(labels.crew.patrol.optOut.reasonLabel).tagName,
    ).toBe("TEXTAREA");
  },
);

it.each(["status", "config"])(
  "starts a fresh intent after %s revocation clears an uncertain submission",
  (scope) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T01:00:00Z"));
    state.isSuccess = false;
    const rendered = show();
    fireEvent.click(screen.getByRole("button", { name: "1" }));
    fireEvent.change(screen.getByLabelText(messages.crew.patrol.noteLabel), {
      target: { value: "Synthetic private note" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
    const original = state.mutate.mock.calls[0]?.[0] as PatrolInput;
    lifecycle.onSettled();
    state.readError[scope] = {
      message: "Revoked",
      data: { code: "FORBIDDEN" },
    };
    rendered.rerender(view());
    expect(screen.queryByText("Test room")).toBeNull();
    state.readError[scope] = { message: "Offline" };
    rendered.rerender(view());
    expect(screen.queryByText("Test room")).toBeNull();
    state.readError = {};
    rendered.rerender(view());
    expect(
      screen.getByLabelText<HTMLTextAreaElement>(messages.crew.patrol.noteLabel)
        .value,
    ).toBe("");
    expect(
      screen.getByRole("button", { name: "1" }).getAttribute("aria-pressed"),
    ).toBe("false");
    // Even the exact same payload and timestamp now belongs to a new intent.
    fireEvent.click(screen.getByRole("button", { name: "1" }));
    fireEvent.change(screen.getByLabelText(messages.crew.patrol.noteLabel), {
      target: { value: "Synthetic private note" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Submit Patrol/ }));
    const fresh = state.mutate.mock.calls[1]?.[0] as PatrolInput;
    expect(fresh.observations).toEqual(original.observations);
    expect(fresh.note).toBe(original.note);
    expect(fresh.submissionKey).not.toBe(original.submissionKey);
  },
);

it("displays the active semester label inside the crew service-hours card", () => {
  show();
  const card = screen.getByRole("region", { name: messages.crew.patrol.myHours });
  expect(within(card).getByText("26-27 S1")).toBeTruthy();
  expect(within(card).getByText(/0\.5/)).toBeTruthy();
});

it("allows deselecting a room headcount bucket, renders patrol notes in history, and uses warning-surface for opted-out notices", () => {
  state.patrols = [
    {
      id: "patrol-note-1",
      createdAt: new Date("2026-10-02T01:00:00Z"),
      hours: 0.5,
      note: "Quiet room during study hall",
      observations: [
        {
          id: "obs-1",
          room: { name: "Test room" },
          headcount: "TWO",
          observedAt: new Date("2026-10-02T01:00:00Z"),
        },
      ],
    },
  ];
  const rendered = show();
  const bucket = screen.getByRole("button", { name: "1" });
  const submit = screen.getByRole<HTMLButtonElement>("button", {
    name: /Submit Patrol/,
  });
  expect(submit.disabled).toBe(true);
  fireEvent.click(bucket);
  expect(bucket.getAttribute("aria-pressed")).toBe("true");
  expect(submit.disabled).toBe(false);
  fireEvent.click(bucket);
  expect(bucket.getAttribute("aria-pressed")).toBe("false");
  expect(submit.disabled).toBe(true);
  expect(screen.getByText("Quiet room during study hall")).toBeTruthy();

  state.status = "OPTED_OUT";
  rendered.rerender(view());
  const optedOutNotice = screen
    .getByText(messages.crew.patrol.optedOut.title)
    .closest("[data-tone='warning']");
  expect(optedOutNotice).toBeTruthy();
  expect(optedOutNotice?.className).toContain("warning-surface");
});

it("keeps loaded patrol history visible in the fallback branch when patrolConfig fails, sets maxLength=500 on sweep note, and announces opt-out/recall errors with role=alert", () => {
  state.isSuccess = false;
  state.patrols = [
    {
      id: "fallback-patrol-1",
      createdAt: new Date("2026-10-03T01:00:00Z"),
      hours: 0.5,
      note: "Fallback patrol evidence",
      observations: [
        {
          id: "obs-fallback-1",
          room: { name: "Library 201" },
          headcount: "THREE_PLUS",
          observedAt: new Date("2026-10-03T01:00:00Z"),
        },
      ],
    },
  ];

  // Normal view: patrol note textarea enforces maxLength=500 matching server schema.
  const rendered = show();
  const noteInput = screen.getByLabelText<HTMLTextAreaElement>(
    messages.crew.patrol.noteLabel,
  );
  expect(noteInput.maxLength).toBe(500);

  // Opt-out and recall errors render with role="alert".
  state.optOutError = { message: "Opt-out failed" };
  rendered.rerender(view());
  expect(screen.getByRole("alert").textContent).toContain("Opt-out failed");

  state.optOutError = null;
  state.recallError = { message: "Recall failed" };
  rendered.rerender(view());
  expect(screen.getByRole("alert").textContent).toContain("Recall failed");

  // Fallback branch when patrolConfig fails: loaded history remains visible alongside opt-out!
  state.recallError = null;
  state.configCold = true;
  state.readError.config = { message: "Config offline" };
  rendered.rerender(view());
  expect(screen.getByText("Fallback patrol evidence")).toBeTruthy();
  expect(screen.getByText(/Library 201/)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: messages.crew.patrol.optOut.request }),
  ).toBeTruthy();

  // Authoritative denial on history conceals recent patrols even in the fallback branch.
  state.readError.history = {
    message: "Forbidden",
    data: { code: "FORBIDDEN" },
  };
  rendered.rerender(view());
  expect(screen.queryByText("Fallback patrol evidence")).toBeNull();
});

it("preserves fractional quarter-hour patrol credits in hero summary and patrol history (#1059)", () => {
  state.myHours = 2.25;
  state.patrols = [
    {
      id: "patrol-q1",
      createdAt: new Date("2026-10-02T01:00:00Z"),
      hours: 0.25,
      note: null,
      observations: [],
    },
    {
      id: "patrol-q2",
      createdAt: new Date("2026-10-03T01:00:00Z"),
      hours: 0.75,
      note: null,
      observations: [],
    },
  ];
  show();
  const card = screen.getByRole("region", { name: messages.crew.patrol.myHours });
  expect(card.textContent).toContain("2.25 h");
  expect(screen.getByText("0.25 h")).toBeTruthy();
  expect(screen.getByText("0.75 h")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/\b(2\.3|0\.3|0\.8) h\b/);
  state.myHours = 0.5;
});

it("shows top-layer StatusToast confirmations for opt-out recall and reentry requests", async () => {
  state.isSuccess = false;
  show();
  await act(async () => {
    await lifecycle.recallOnSuccess();
  });
  expect(screen.getByRole("status").getAttribute("data-toast-tone")).toBe(
    "success",
  );
  expect(screen.getByRole("status").textContent).toBe(messages.workflows.saved);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(screen.queryByRole("status")).toBeNull();

  await act(async () => {
    await lifecycle.reentryOnSuccess();
  });
  expect(screen.getByRole("status").getAttribute("data-toast-tone")).toBe(
    "success",
  );
  expect(screen.getByRole("status").textContent).toBe(
    messages.crew.patrol.reentry.pending,
  );
});

it.each([
  ["en", 0, /right away/, /cooldown|one-week|one week/i],
  ["en", 1, /1-day cooldown/, /one-week|one week/i],
  ["en", 2, /2-day cooldown/, /one-week|one week/i],
  ["zh", 2, /2 天冷静期/, /一周/],
  ["en", 7, /7-day cooldown/, /one-week|one week/i],
] as const)(
  "uses configured optOutCooldownDays=%i in Crew %s opt-out review and displays stamped eligibleAt (#1500)",
  async (locale, cooldownDays, expectedPattern, forbiddenPattern) => {
    const copy = locale === "zh" ? chinese : messages;
    state.optOutCooldownDays = cooldownDays;
    const stamped = new Date("2026-12-25T12:00:00Z");
    const cooldownActive = cooldownDays > 0;
    state.optOut.mockResolvedValueOnce({
      ok: true,
      id: "crew-req-1",
      eligibleAt: stamped,
      cooldownActive,
    });
    const rendered = show(locale);
    const review = openCrewReview(locale);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(expectedPattern);
    expect(dialog.textContent).not.toMatch(forbiddenPattern);

    act(() => {
      state.reviewTime += 3_000;
      fireEvent.focus(window);
    });
    fireEvent.click(
      review.getByRole("button", { name: copy.crew.patrol.optOut.submit }),
    );
    expect(
      await review.findByText(copy.tutor.settings.optOutSubmitted),
    ).toBeTruthy();
    if (cooldownActive) {
      expect(dialog.textContent).toMatch(/Dec 25, 2026|2026年12月25日/);
    } else {
      expect(dialog.textContent).toContain(copy.crew.patrol.optOut.pending);
      expect(dialog.textContent).not.toMatch(/Dec 25, 2026|2026年12月25日/);
    }
    rendered.unmount();

    // Existing pending Crew opt-out uses its own stamped eligibility even if settings change.
    state.optOutCooldownDays = 14;
    state.pendingRequest = {
      id: "crew-req-1",
      kind: "OPT_OUT",
      eligibleAt: stamped,
      cooldownActive,
    };
    show(locale);
    if (cooldownActive) {
      expect(document.body.textContent).toMatch(/Dec 25, 2026|2026年12月25日/);
    } else {
      expect(document.body.textContent).toContain(
        copy.crew.patrol.optOut.pending,
      );
    }
    expect(document.body.textContent).not.toContain("14");
  },
);

it("uses roving-tabindex toolbar keyboard navigation, displays per-room timestamps, and keeps a single sticky mobile submit bar", () => {
  state.isSuccess = false;
  show();
  const toolbar = screen.getByRole("toolbar", { name: "Test room" });
  const buttons = within(toolbar).getAllByRole<HTMLButtonElement>("button");
  expect(buttons).toHaveLength(5);
  expect(buttons[0]!.tabIndex).toBe(0);
  expect(buttons[1]!.tabIndex).toBe(-1);

  buttons[0]!.focus();
  fireEvent.keyDown(buttons[0]!, { key: "ArrowRight" });
  expect(document.activeElement).toBe(buttons[1]);
  expect(buttons[1]!.getAttribute("aria-pressed")).toBe("false");

  fireEvent.keyDown(buttons[1]!, { key: "End" });
  expect(document.activeElement).toBe(buttons[4]);

  fireEvent.keyDown(buttons[4]!, { key: "Home" });
  expect(document.activeElement).toBe(buttons[0]);

  fireEvent.click(buttons[2]!);
  expect(buttons[2]!.getAttribute("aria-pressed")).toBe("true");
  expect(buttons[2]!.className).toContain("forced-colors:");

  // Single Submit button wrapped in mobile sticky safe-area container.
  const submitButtons = screen.getAllByRole("button", { name: /Submit Patrol/ });
  expect(submitButtons).toHaveLength(1);
  expect(
    submitButtons[0]!.closest(".sticky")?.className,
  ).toContain("pb-[max(0.75rem,env(safe-area-inset-bottom))]");
});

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
import messages from "../../../messages/en.json";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { PatrolCorrections } from "./patrol-corrections";

const { mutate, row, state } = vi.hoisted(() => ({
  mutate: vi.fn(),
  state: {
    loaded: true,
    count: 1,
    error: null as null | { message: string; data?: { code?: string } },
    refetch: vi.fn(),
    input: ((): unknown => undefined)(),
  },
  row: {
    id: "synthetic-patrol",
    createdAt: new Date("2026-11-01T06:30:00Z"),
    updatedAt: new Date("2026-11-01T06:30:00Z"),
    hours: 0.5,
    note: null,
    crewUser: { name: "Synthetic crew" },
    observations: [
      {
        id: "observation",
        roomId: "room",
        room: { name: "Synthetic room" },
        headcount: "ONE",
        observedAt: new Date("2026-11-01T06:30:00Z"),
      },
    ],
  },
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        rooms: {
          fetch: async () => [{ id: "room", name: "Synthetic room" }],
        },
      },
      corrections: {
        patrols: { invalidate: async () => undefined },
        patrolById: {
          invalidate: async () => undefined,
          fetch: async () => row,
        },
      },
    }),
    admin: {
      rooms: {
        useQuery: () => ({ data: [{ id: "room", name: "Synthetic room" }] }),
      },
    },
    corrections: {
      patrols: {
        useQuery: (input: unknown) => {
          state.input = input;
          return {
            data: state.loaded
              ? Array.from({ length: state.count }, (_, index) =>
                  index === 0
                    ? row
                    : { ...row, id: `synthetic-patrol-${index}` },
                )
              : undefined,
            error: state.error,
            isSuccess: state.loaded && !state.error,
            isFetching: false,
            refetch: state.refetch,
          };
        },
      },
      correctPatrol: {
        useMutation: () => ({ mutate, mutateAsync: mutate, isPending: false }),
      },
    },
  },
}));
let clockNow = 0;

function acknowledgePatrolRisk() {
  const gate = screen.getByRole("dialog");
  fireEvent.click(within(gate).getByRole("checkbox"));
  fireEvent.click(
    within(gate).getByRole("button", {
      name: messages.admin.creationRisk.continue,
    }),
  );
}

function finishReviewDelay() {
  clockNow += INTERVENTION_REVIEW_DELAY_MS;
  fireEvent.focus(window);
}

beforeEach(() => {
  clockNow = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clockNow);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});

afterEach(() => {
  cleanup();
  state.loaded = true;
  state.count = 1;
  state.error = null;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it.each([
  ["ZERO", "0"],
  ["ONE", "1"],
  ["TWO", "2"],
  ["THREE", "3"],
  ["FOUR_PLUS", "4+"],
])(
  "renders stored %s headcount as %s without exposing its enum",
  (bucket, label) => {
    const original = row.observations[0]!.headcount;
    row.observations[0]!.headcount = bucket;
    render(
      <NextIntlClientProvider
        locale="en"
        messages={messages}
        timeZone="Asia/Shanghai"
      >
        <PatrolCorrections />
      </NextIntlClientProvider>,
    );
    expect(screen.getByText(`Synthetic room: ${label}`)).toBeTruthy();
    expect(screen.queryByText(`Synthetic room: ${bucket}`)).toBeNull();
    row.observations[0]!.headcount = original;
  },
);

it("labels a stored repeated-hour instant correctly and updates the offset when editing its date", async () => {
  const { container } = render(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="America/New_York"
    >
      <PatrolCorrections />
    </NextIntlClientProvider>,
  );
  const details = container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  acknowledgePatrolRisk();
  const form = container.querySelector("form");
  expect(form?.classList.contains("warning-surface")).toBe(true);
  expect(form?.classList.contains("border")).toBe(true);
  const input = screen.getByLabelText<HTMLInputElement>(/EST \(GMT-05:00\)/);
  expect(input.value).toBe("2026-11-01T01:30");
  finishReviewDelay();
  await act(async () => {
    fireEvent.submit(container.querySelector("form")!);
  });
  expect(mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      observations: [
        expect.objectContaining({
          observedAt: new Date("2026-11-01T06:30:00Z"),
        }),
      ],
    }),
  );
  details.open = true;
  fireEvent(details, new Event("toggle"));
  acknowledgePatrolRisk();
  const reloadedInput =
    screen.getByLabelText<HTMLInputElement>(/EST \(GMT-05:00\)/);
  fireEvent.change(reloadedInput, { target: { value: "2026-07-15T09:00" } });
  expect(screen.getByLabelText(/EDT \(GMT-04:00\)/)).toBe(reloadedInput);
  finishReviewDelay();
  await act(async () => {
    fireEvent.submit(container.querySelector("form")!);
  });
  expect(mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      observations: [
        expect.objectContaining({
          observedAt: new Date("2026-07-15T13:00:00Z"),
        }),
      ],
    }),
  );
});

it("reports patrol read/page readiness without sharing opaque cursors, evidence or editor drafts", () => {
  const onViewReadState = vi.fn();
  state.loaded = false;
  const show = () => (
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <PatrolCorrections onViewReadState={onViewReadState} />
    </NextIntlClientProvider>
  );
  const view = render(show());
  expect(onViewReadState).toHaveBeenLastCalledWith({
    ready: false,
    denied: false,
    page: 0,
  });
  state.loaded = true;
  state.count = 50;
  view.rerender(show());
  expect(onViewReadState).toHaveBeenLastCalledWith({
    ready: true,
    denied: false,
    page: 0,
  });
  fireEvent.click(
    screen.getByRole("button", { name: messages.corrections.older }),
  );
  expect(state.input).toEqual({ cursor: "synthetic-patrol-49" });
  expect(onViewReadState).toHaveBeenLastCalledWith({
    ready: true,
    denied: false,
    page: 1,
  });
  expect(JSON.stringify(onViewReadState.mock.calls)).not.toContain(
    "synthetic-patrol",
  );
  state.error = { message: "Denied", data: { code: "FORBIDDEN" } };
  view.rerender(show());
  expect(onViewReadState).toHaveBeenLastCalledWith({
    ready: false,
    denied: true,
    page: 1,
  });
  expect(screen.queryByText(/Synthetic crew/)).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: `Retry ${messages.corrections.patrolHistory}`,
    }),
  );
  expect(state.refetch).toHaveBeenCalledOnce();
  state.error = { message: "Network failure" };
  view.rerender(show());
  expect(screen.queryByText(/Synthetic crew/)).toBeNull();
  expect(mutate).not.toHaveBeenCalled();
});

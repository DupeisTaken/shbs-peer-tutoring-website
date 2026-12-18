/** @vitest-environment jsdom */
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AttendanceForm } from "./attendance-form";
import { attendanceOccurrence } from "./attendance-test-data";
import { createTestQueryClient } from "~/test/query-client";
vi.mock("~/app/_components/profile-dialog", () => ({
  ProfileDialog: ({ children }: { children: React.ReactNode }) => (
    <div role="dialog">{children}</div>
  ),
}));

type Request = {
  input: Record<string, unknown>;
  resolve: () => void;
  reject: (error: Error) => void;
};
const transport = vi.hoisted(() => ({
  requests: [] as Request[],
  totals: vi.fn<() => Promise<void>>(),
  sessions: vi.fn<() => Promise<void>>(),
  refresh: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: transport.refresh }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTimeZone: () => "Asia/Shanghai",
  useTranslations: () => (key: string) => key,
}));
vi.mock("~/app/_components/confirm-dialog", () => ({
  useDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));

// Exercise the real form resolver, merge context and mutation lifecycle. Only
// transport is controlled, so a held response does not depend on manual flags.
vi.mock("~/trpc/react", async () => {
  const { useMutation } = await import("@tanstack/react-query");
  return {
    api: {
      useUtils: () => ({
        sessionPlanning: { agenda: { invalidate: async () => undefined } },
        tutor: {
          myMonthlyTotal: { fetch: transport.totals },
          mySessions: { invalidate: transport.sessions },
        },
      }),
      program: {
        features: { useQuery: () => ({ data: { DISCIPLINE: true } }) },
      },
      tutor: {
        myPairings: {
          useQuery: () => ({
            data: [
              {
                id: "pairing",
                subject: "Synthetic subject",
                scheduleConfirmed: true,
                dayOfWeek: 1,
                startMin: 900,
                endMin: 960,
                room: null,
                tutees: [],
              },
            ],
          }),
        },
        myTuteeDiscipline: { useQuery: () => ({ data: [] }) },
        rooms: { useQuery: () => ({ data: [] }) },
        schedule: { useQuery: () => ({ data: { pairings: [], blocks: [] } }) },
        submitAttendance: {
          useMutation(options: {
            onSuccess: () => Promise<void>;
            onError: () => void;
          }) {
            return useMutation({
              mutationFn: (input: Record<string, unknown>) =>
                new Promise<void>((resolve, reject) => {
                  transport.requests.push({ input, resolve, reject });
                }),
              ...options,
            });
          },
        },
      },
    },
  };
});

let client: QueryClient;
beforeEach(() => {
  transport.requests = [];
  transport.totals.mockReset().mockResolvedValue(undefined);
  transport.sessions.mockReset().mockResolvedValue(undefined);
  transport.refresh.mockClear();
  client = createTestQueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
});
afterEach(() => {
  cleanup();
  client.clear();
});

function show() {
  render(
    <QueryClientProvider client={client}>
      <AttendanceForm
        occurrence={{ ...attendanceOccurrence, tutees: [] }}
        open
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
}
function fill() {
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Synthetic attendance draft" },
  });
  for (const field of [
    "Preparedness",
    "Participation",
    "Understanding",
    "Behavior",
    "Progress",
  ]) {
    fireEvent.click(
      screen.getByRole("radio", {
        name: `tutor.attendance.rating.rating${field}: 3 · tutor.attendance.likert.3`,
      }),
    );
  }
}
async function submit(times = 1) {
  const form = screen
    .getByLabelText(/tutor\.attendance\.comments/)
    .closest("form")!;
  await act(async () => {
    // Dispatch in the same turn, before async validation or React can disable
    // the form. Direct submission also checks admission during saved/pending UI.
    for (let attempt = 0; attempt < times; attempt++) fireEvent.submit(form);
  });
}

it("admits one same-turn submission, retains a rejected draft and permits its retry", async () => {
  show();
  fill();
  await submit(2);
  await waitFor(() => expect(transport.requests).toHaveLength(1));
  const request = transport.requests[0]!;
  await submit();
  expect(transport.requests).toHaveLength(1);
  await act(async () => {
    request.reject(new Error("Synthetic write failure"));
  });
  await screen.findByRole("alert");
  expect(
    screen.getByLabelText<HTMLTextAreaElement>(/tutor\.attendance\.comments/)
      .value,
  ).toBe("Synthetic attendance draft");
  await submit();
  await waitFor(() => expect(transport.requests).toHaveLength(2));
  expect(transport.requests[1]!.input).toEqual(request.input);
  await act(async () => {
    transport.requests[1]!.resolve();
  });
  await screen.findByRole("status");
});

it("keeps acceptance locked through failed refresh and read-only retry until an explicit new entry", async () => {
  let failTotals!: (error: Error) => void;
  transport.totals.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        failTotals = reject;
      }),
  );
  show();
  fill();
  await submit();
  await waitFor(() => expect(transport.requests).toHaveLength(1));
  await act(async () => {
    transport.requests[0]!.resolve();
  });
  await waitFor(() => expect(transport.totals).toHaveBeenCalledOnce());
  await submit();
  expect(transport.requests).toHaveLength(1);
  expect(
    screen.queryByRole("button", { name: "tutor.attendance.submitAnother" }),
  ).toBeNull();
  await act(async () => {
    failTotals(new Error("Synthetic refresh failure"));
  });
  await screen.findByRole("status");
  expect(screen.getByRole("alert").textContent).toContain(
    "tutor.tasks.savedRefreshError",
  );
  await submit();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "tutor.tasks.retry" }));
  });
  expect(transport.requests).toHaveLength(1);
  expect(transport.totals).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  await submit();
  expect(transport.requests).toHaveLength(1);
});

it("leaves a locally invalid draft editable without consuming submission admission", async () => {
  show();
  fill();
  fireEvent.change(screen.getByLabelText("tutor.attendance.tutorStatus"), {
    target: { value: "TUTOR_ABSENT" },
  });
  await submit();
  expect(transport.requests).toHaveLength(0);
  expect(
    screen
      .getAllByRole("alert")
      .some((el) =>
        el.textContent?.includes("tutor.attendance.errors.absenceReason"),
      ),
  ).toBe(true);
  fireEvent.change(
    screen.getByLabelText(/tutor\.attendance\.tutorAbsentReason/),
    {
      target: { value: "Synthetic absence reason" },
    },
  );
  await submit();
  await waitFor(() => expect(transport.requests).toHaveLength(1));
  await act(async () => {
    transport.requests[0]!.resolve();
  });
  await screen.findByRole("status");
});

it("submits TUTOR_ABSENT directly without selecting ratings first and omits hidden held-session edits", async () => {
  render(
    <QueryClientProvider client={client}>
      <AttendanceForm
        occurrence={attendanceOccurrence}
        open
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  // Make hidden held-session edits (unexcused tutee + card with no reason), then switch to TUTOR_ABSENT.
  fireEvent.change(
    screen.getByLabelText("Remaining Learner tutor.attendance.tuteeAttendance"),
    { target: { value: "UNEXCUSED_ABSENT" } },
  );
  fireEvent.change(
    screen.getByLabelText("Remaining Learner tutor.attendance.cardsTitle"),
    { target: { value: "YELLOW" } },
  );
  fireEvent.change(screen.getByLabelText("tutor.attendance.tutorStatus"), {
    target: { value: "TUTOR_ABSENT" },
  });
  fireEvent.change(
    screen.getByLabelText(/tutor\.attendance\.tutorAbsentReason/),
    { target: { value: "Medical appointment" } },
  );
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Will reschedule next week" },
  });
  await submit();
  await waitFor(() => expect(transport.requests).toHaveLength(1));
  expect(transport.requests[0]!.input).toMatchObject({
    tutorStatus: "TUTOR_ABSENT",
    tutorAbsentReason: "Medical appointment",
    startMin: 0,
    endMin: 0,
    tutees: [
      { tuteeId: "remaining", status: "PRESENT", absenceReason: undefined },
    ],
    ratingPreparedness: undefined,
    ratingParticipation: undefined,
    ratingUnderstanding: undefined,
    ratingBehavior: undefined,
    ratingProgress: undefined,
    cards: undefined,
  });
});

it("submits when all tutees are absent and strips previously selected ratings and room", async () => {
  render(
    <QueryClientProvider client={client}>
      <AttendanceForm
        occurrence={attendanceOccurrence}
        open
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fill();
  fireEvent.change(
    screen.getByLabelText("Remaining Learner tutor.attendance.tuteeAttendance"),
    { target: { value: "UNEXCUSED_ABSENT" } },
  );
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Learner did not show up" },
  });
  await submit();
  await waitFor(() => expect(transport.requests).toHaveLength(1));
  expect(transport.requests[0]!.input).toMatchObject({
    tutorStatus: "PRESENT",
    startMin: 0,
    endMin: 0,
    actualRoomId: null,
    online: false,
    tutees: [{ tuteeId: "remaining", status: "UNEXCUSED_ABSENT" }],
    ratingPreparedness: undefined,
    ratingParticipation: undefined,
    ratingUnderstanding: undefined,
    ratingBehavior: undefined,
    ratingProgress: undefined,
  });
});

it("shows ratingsRequired when a held session has unchecked ratings and re-shows it after dismissal", async () => {
  render(
    <QueryClientProvider client={client}>
      <AttendanceForm
        occurrence={attendanceOccurrence}
        open
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Held session missing ratings" },
  });
  await submit();
  expect(transport.requests).toHaveLength(0);
  expect(
    screen.getByText("tutor.attendance.errors.ratingsRequired"),
  ).toBeTruthy();
  // Dismiss the validation toast, then submit again with the same missing ratings.
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(
    screen.queryByText("tutor.attendance.errors.ratingsRequired"),
  ).toBeNull();
  await submit();
  expect(transport.requests).toHaveLength(0);
  expect(
    screen.getByText("tutor.attendance.errors.ratingsRequired"),
  ).toBeTruthy();
});

it("rejects non-increasing start/end times client-side including 00:00-00:00", async () => {
  render(
    <QueryClientProvider client={client}>
      <AttendanceForm
        occurrence={attendanceOccurrence}
        open
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fill();
  fireEvent.change(screen.getByLabelText("tutor.attendance.start"), {
    target: { value: "00:00" },
  });
  fireEvent.change(screen.getByLabelText("tutor.attendance.end"), {
    target: { value: "00:00" },
  });
  await submit();
  expect(transport.requests).toHaveLength(0);
  expect(screen.getByRole("alert").textContent).toContain(
    "End time must be after start time.",
  );
});

it("strips previously selected ratings and excused-absence state when switching to TUTOR_ABSENT", async () => {
  render(
    <QueryClientProvider client={client}>
      <AttendanceForm
        occurrence={{
          ...attendanceOccurrence,
          tutees: [
            {
              id: "remaining",
              name: "Remaining Learner",
              excuse: {
                id: "ex-1",
                version: 1,
                status: "EXCUSED",
                isLate: false,
                reason: "Family trip",
                submittedAt: new Date("2026-10-24T07:00:00Z"),
                reviewedAt: null,
                reviewNote: null,
              },
            },
          ],
        }}
        open
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fireEvent.change(
    screen.getByLabelText("Remaining Learner tutor.attendance.tuteeAttendance"),
    { target: { value: "PRESENT" } },
  );
  fill();
  fireEvent.change(
    screen.getByLabelText("Remaining Learner tutor.attendance.tuteeAttendance"),
    { target: { value: "EXCUSED_ABSENT" } },
  );
  fireEvent.change(screen.getByLabelText("tutor.attendance.tutorStatus"), {
    target: { value: "TUTOR_ABSENT" },
  });
  fireEvent.change(
    screen.getByLabelText(/tutor\.attendance\.tutorAbsentReason/),
    { target: { value: "Illness" } },
  );
  await submit();
  await waitFor(() => expect(transport.requests).toHaveLength(1));
  expect(transport.requests[0]!.input).toMatchObject({
    tutorStatus: "TUTOR_ABSENT",
    tutorAbsentReason: "Illness",
    startMin: 0,
    endMin: 0,
    tutees: [
      { tuteeId: "remaining", status: "PRESENT", absenceReason: undefined },
    ],
    ratingPreparedness: undefined,
    ratingParticipation: undefined,
    ratingUnderstanding: undefined,
    ratingBehavior: undefined,
    ratingProgress: undefined,
    cards: undefined,
  });
});

it("submits TUTOR_ABSENT as 00:00–00:00 even if time fields were previously cleared", async () => {
  render(
    <QueryClientProvider client={client}>
      <AttendanceForm
        occurrence={attendanceOccurrence}
        open
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("tutor.attendance.start"), {
    target: { value: "" },
  });
  fireEvent.change(screen.getByLabelText("tutor.attendance.end"), {
    target: { value: "" },
  });
  fireEvent.change(screen.getByLabelText("tutor.attendance.tutorStatus"), {
    target: { value: "TUTOR_ABSENT" },
  });
  fireEvent.change(
    screen.getByLabelText(/tutor\.attendance\.tutorAbsentReason/),
    { target: { value: "Family emergency" } },
  );
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Notified tutee in advance" },
  });
  await submit();
  await waitFor(() => expect(transport.requests).toHaveLength(1));
  expect(transport.requests[0]!.input).toMatchObject({
    tutorStatus: "TUTOR_ABSENT",
    startMin: 0,
    endMin: 0,
  });
});

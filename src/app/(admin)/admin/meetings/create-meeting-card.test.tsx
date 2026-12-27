/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../../../messages/en.json";
import { CreateMeetingCard } from "./create-meeting-card";

const mocks = vi.hoisted(() => ({
  createMeeting: vi.fn(),
  invalidate: vi.fn<() => Promise<void>>(),
  pendingCallbacks: null as null | {
    onSuccess?: (created?: { title?: string }) => Promise<void> | void;
    onError?: (error: { message: string }) => void;
    onSettled?: () => void;
  },
}));

vi.mock("~/app/_components/meeting-period-sections", () => ({
  useMeetingPeriodBusy: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        meetings: { invalidate: mocks.invalidate },
        meetingPeriods: { invalidate: mocks.invalidate },
        periodSummary: { invalidate: mocks.invalidate },
      },
      tutor: {
        myMeetings: { invalidate: mocks.invalidate },
        meetingRecords: { invalidate: mocks.invalidate },
        meetingPeriods: { invalidate: mocks.invalidate },
      },
      personalSchedule: {
        meetings: { invalidate: mocks.invalidate },
        meetingDetail: { invalidate: mocks.invalidate },
      },
    }),
    admin: {
      createMeeting: {
        useMutation: (options?: {
          onSuccess?: (created?: { title?: string }) => Promise<void> | void;
          onError?: (error: { message: string }) => void;
          onSettled?: () => void;
        }) => ({
          isPending: false,
          error: null,
          mutate: (input: { title: string; date: Date }) => {
            mocks.createMeeting(input);
            mocks.pendingCallbacks = options ?? null;
          },
        }),
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pendingCallbacks = null;
  mocks.invalidate.mockResolvedValue(undefined);
});

afterEach(cleanup);

it("blocks same-tick double-submit on CreateMeetingCard without sticking on validation errors and releases after settlement", async () => {
  const { container } = render(
    <NextIntlClientProvider
      locale="en"
      messages={en}
      timeZone="America/New_York"
    >
      <CreateMeetingCard
        terms={[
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
        ]}
        quarters
        currentPeriodLabel="2026–27 Q1"
      />
    </NextIntlClientProvider>,
  );

  const form = container.querySelector("form")!;
  const titleInput = screen.getByLabelText<HTMLInputElement>(
    en.admin.meetings.titlePlaceholder,
  );
  const dateInput = screen.getByLabelText<HTMLInputElement>(
    en.uiPatterns.meetingDate,
  );
  const timeInput = screen.getByLabelText<HTMLInputElement>(
    en.admin.meetings.timeLabel,
  );

  // Empty title validation failure must not stick the ref guard.
  fireEvent.submit(form);
  expect(mocks.createMeeting).not.toHaveBeenCalled();

  // Invalid DST-gap date parse error must not stick the ref guard.
  fireEvent.change(titleInput, { target: { value: "Weekly Sync" } });
  fireEvent.change(dateInput, { target: { value: "2027-03-14" } });
  fireEvent.change(timeInput, { target: { value: "02:30" } });
  fireEvent.submit(form);
  expect(mocks.createMeeting).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toBeTruthy();

  // Valid input + same-tick double-submit fires createMeeting only once.
  const invalidateResolvers: Array<() => void> = [];
  mocks.invalidate.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        invalidateResolvers.push(resolve);
      }),
  );
  fireEvent.change(dateInput, { target: { value: "2026-09-20" } });
  fireEvent.change(timeInput, { target: { value: "12:00" } });
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(mocks.createMeeting).toHaveBeenCalledTimes(1);

  // While post-create invalidate is still awaiting, ref stays held.
  let successPromise: Promise<void> | void;
  act(() => {
    successPromise = mocks.pendingCallbacks?.onSuccess?.({
      title: "Weekly Sync",
    });
  });
  fireEvent.change(titleInput, { target: { value: "Second Sync" } });
  fireEvent.submit(form);
  expect(mocks.createMeeting).toHaveBeenCalledTimes(1);

  // Once invalidate completes, ref releases and a new submit is admitted.
  await act(async () => {
    for (const resolve of invalidateResolvers.splice(0)) resolve();
    await successPromise;
    mocks.pendingCallbacks?.onSettled?.();
  });
  mocks.invalidate.mockResolvedValue(undefined);
  fireEvent.submit(form);
  expect(mocks.createMeeting).toHaveBeenCalledTimes(2);

  // Error settlement also releases the ref.
  act(() => {
    mocks.pendingCallbacks?.onError?.({ message: "Server error" });
    mocks.pendingCallbacks?.onSettled?.();
  });
  fireEvent.submit(form);
  expect(mocks.createMeeting).toHaveBeenCalledTimes(3);
});

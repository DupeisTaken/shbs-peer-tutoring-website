/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../../../messages/en.json";
import { HeadScheduler } from "./interview-head-scheduler";

type SaveCallbacks = {
  onSuccess?: (
    updated?: { updatedAt?: Date },
    variables?: { interviewAt: Date | null },
  ) => Promise<void> | void;
  onError?: () => void;
  onSettled?: () => void;
};

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  invalidate: vi.fn<() => Promise<void>>(),
  callbacks: null as SaveCallbacks | null,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      tutor: { myInterviews: { invalidate: mocks.invalidate, fetch: vi.fn() } },
    }),
    tutor: {
      setInterviewTime: {
        useMutation: (opts?: SaveCallbacks) => ({
          isPending: false,
          isSuccess: false,
          error: null,
          reset: vi.fn(),
          mutate: (input: unknown) => {
            mocks.save(input);
            mocks.callbacks = opts ?? null;
          },
        }),
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.callbacks = null;
  mocks.invalidate.mockResolvedValue(undefined);
});

afterEach(cleanup);

it("blocks same-tick double-click on HeadScheduler Save without sticking on invalid DST time", async () => {
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="America/New_York"
      messages={en}
    >
      <HeadScheduler
        applicationId="app-1"
        current={new Date("2026-11-22T15:00:00Z")}
        updatedAt={new Date("2026-11-21T00:00:00Z")}
      />
    </NextIntlClientProvider>,
  );

  const input = screen.getByLabelText<HTMLInputElement>(
    en.tutor.interviews.setTime,
  );
  const saveBtn = screen.getByRole("button", {
    name: en.tutor.interviews.setTime,
  });

  // Invalid DST-gap time must not stick the ref guard.
  fireEvent.change(input, { target: { value: "2027-03-14T02:30" } });
  fireEvent.click(saveBtn);
  expect(mocks.save).not.toHaveBeenCalled();

  // Valid time + same-tick double-click fires setInterviewTime only once.
  let resolveInvalidate!: () => void;
  mocks.invalidate.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        resolveInvalidate = resolve;
      }),
  );
  fireEvent.change(input, { target: { value: "2027-03-14T03:30" } });
  fireEvent.click(saveBtn);
  fireEvent.click(saveBtn);
  expect(mocks.save).toHaveBeenCalledTimes(1);

  // Ref stays held while post-save invalidation is awaiting.
  let successWork: Promise<void> | void;
  act(() => {
    successWork = mocks.callbacks?.onSuccess?.(
      { updatedAt: new Date("2026-11-22T00:00:00Z") },
      { interviewAt: new Date("2027-03-14T07:30:00Z") },
    );
  });
  fireEvent.click(saveBtn);
  expect(mocks.save).toHaveBeenCalledTimes(1);

  // Releasing invalidation unlocks subsequent save.
  await act(async () => {
    resolveInvalidate();
    await successWork;
    mocks.callbacks?.onSettled?.();
  });
  fireEvent.click(saveBtn);
  expect(mocks.save).toHaveBeenCalledTimes(2);

  // Error settlement also releases the ref guard.
  act(() => {
    mocks.callbacks?.onError?.();
    mocks.callbacks?.onSettled?.();
  });
  fireEvent.click(saveBtn);
  expect(mocks.save).toHaveBeenCalledTimes(3);
});

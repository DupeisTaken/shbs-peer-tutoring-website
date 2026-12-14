/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "./use-review-delay";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("ignores wall-clock jumps and becomes ready at the exact monotonic boundary", () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance", "Date"],
  });
  const { result } = renderHook(() => useReviewDelay(3_000));
  expect(result.current.remaining).toBe(3);
  act(() => {
    vi.setSystemTime(new Date("2040-01-01"));
    fireEvent.focus(window);
  });
  expect(result.current.remaining).toBe(3);
  expect(result.current.ready()).toBe(false);
  act(() => {
    vi.advanceTimersByTime(2_999);
  });
  expect(result.current.remaining).toBe(1);
  expect(result.current.ready()).toBe(false);
  act(() => {
    vi.setSystemTime(new Date("2000-01-01"));
    vi.advanceTimersByTime(1);
  });
  expect(result.current.remaining).toBe(0);
  expect(result.current.ready()).toBe(true);
});

it("samples elapsed time on visibility recovery and gives a reopened review a fresh delay", () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const first = renderHook(() => useReviewDelay(3_000));
  now = 10_000;
  expect(first.result.current.ready()).toBe(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(first.result.current.remaining).toBe(0);
  first.unmount();
  const next = renderHook(() => useReviewDelay(3_000));
  expect(next.result.current.remaining).toBe(3);
  expect(next.result.current.ready()).toBe(false);
});

it("renders milestone-only sr-only status and tabular button timer, and stays provider-less safe at zero delay", () => {
  // Provider-less safety when remaining is 0
  const zeroView = render(
    <>
      <ReviewCountdown id="zero-id" remaining={0} />
      <button type="button">
        <ReviewDelayLabel remaining={0}>Confirm action</ReviewDelayLabel>
      </button>
    </>,
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("timer")).toBeNull();
  expect(
    screen.getByRole("button", { name: "Confirm action" }),
  ).toBeTruthy();
  zeroView.unmount();

  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ReviewCountdown id="delay-id" remaining={3} />
      <button type="button" aria-describedby="delay-id" disabled>
        <ReviewDelayLabel remaining={3}>Request to Opt Out</ReviewDelayLabel>
      </button>
    </NextIntlClientProvider>,
  );
  const status = screen.getByRole("status");
  expect(status.id).toBe("delay-id");
  expect(status.className).toContain("sr-only");
  expect(status.textContent).toBe("Confirm in 3s");
  const timer = screen.getByRole("timer");
  expect(timer.getAttribute("aria-live")).toBe("off");
  expect(timer.className).toContain("tabular-nums");
  expect(timer.textContent).toBe("Confirm in 3s");
  expect(
    screen.getByRole("button", { name: "Confirm in 3s" }).contains(timer),
  ).toBe(true);

  // Mid-countdown updates button timer without re-announcing sr-only milestone.
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ReviewCountdown id="delay-id" remaining={1} />
      <button type="button" aria-describedby="delay-id" disabled>
        <ReviewDelayLabel remaining={1}>Request to Opt Out</ReviewDelayLabel>
      </button>
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("timer").textContent).toBe("Confirm in 1s");
  expect(screen.getByRole("status").textContent).toBe("Confirm in 3s");

  // Completion clears timer, announces ready milestone, and restores action label.
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ReviewCountdown id="delay-id" remaining={0} />
      <button type="button">
        <ReviewDelayLabel remaining={0}>Request to Opt Out</ReviewDelayLabel>
      </button>
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe(en.workflow.confirm);
  expect(
    screen.getByRole("button", { name: "Request to Opt Out" }),
  ).toBeTruthy();
});

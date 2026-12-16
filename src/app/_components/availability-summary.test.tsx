// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { AvailabilitySummary } from "./availability-summary";

afterEach(() => {
  cleanup();
});

it("groups, sorts, and deduplicates multiple slots per weekday inside an aligned dl timetable", () => {
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <AvailabilitySummary
        heading="Availability"
        density="relaxed"
        slots={[
          { dayOfWeek: 4, startMin: 1080, endMin: 1140 },
          { dayOfWeek: 2, startMin: 930, endMin: 990 },
          { dayOfWeek: 2, startMin: 855, endMin: 915 },
          { dayOfWeek: 2, startMin: 930, endMin: 990 }, // duplicate
          { dayOfWeek: 2, startMin: 1005, endMin: 1065 },
          { dayOfWeek: 2, startMin: 1080, endMin: 1140 },
          { dayOfWeek: 1, startMin: 930, endMin: 990 },
        ]}
      />
    </NextIntlClientProvider>,
  );

  expect(
    screen.getByRole("heading", { level: 3, name: "Availability" }),
  ).toBeTruthy();

  const terms = Array.from(document.querySelectorAll("dl dt")).map(
    (el) => el.textContent,
  );
  expect(terms).toEqual(["Mon", "Tue", "Thu"]);

  const defs = Array.from(document.querySelectorAll("dl dd"));
  expect(defs).toHaveLength(3);
  expect(defs[0]?.textContent).toBe("15:30–16:30");
  expect(defs[1]?.textContent).toBe(
    "14:15–15:15, 15:30–16:30, 16:45–17:45, 18:00–19:00",
  );
  expect(defs[2]?.textContent).toBe("18:00–19:00");

  // Exact time-range query matches cleanly without leading punctuation.
  expect(screen.getByText("14:15–15:15")).toBeTruthy();
  expect(screen.getByText("16:45–17:45")).toBeTruthy();
});

it("formats localized weekdays and renders emptyText when no slots are present", () => {
  const { rerender } = render(
    <NextIntlClientProvider locale="zh" timeZone="Asia/Shanghai" messages={zh}>
      <AvailabilitySummary
        slots={[{ dayOfWeek: 1, startMin: 930, endMin: 990 }]}
        emptyText="暂无时间"
      />
    </NextIntlClientProvider>,
  );

  expect(document.querySelector("dl dt")?.textContent).toBe("周一");
  expect(screen.getByText("15:30–16:30")).toBeTruthy();

  rerender(
    <NextIntlClientProvider locale="zh" timeZone="Asia/Shanghai" messages={zh}>
      <AvailabilitySummary slots={[]} emptyText="暂无时间" />
    </NextIntlClientProvider>,
  );

  expect(document.querySelector("dl")).toBeNull();
  expect(screen.getByText("暂无时间")).toBeTruthy();
});

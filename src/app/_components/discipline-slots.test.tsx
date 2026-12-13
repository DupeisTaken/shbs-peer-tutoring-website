// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import {
  DisciplineCardCounts,
  DisciplineCardIndicator,
  DisciplineSlots,
} from "./discipline-slots";

afterEach(cleanup);

describe("DisciplineSlots (#1054)", () => {
  it.each([
    {
      locale: "en" as const,
      messages: en,
      expectedLabel: "Discipline standing: 1 red, 2 yellow (5 of 6 slots)",
    },
    {
      locale: "zh" as const,
      messages: zh,
      expectedLabel: "纪律状态：1 张红牌，2 张黄牌（已满 5/6 格）",
    },
  ])(
    "exposes a localized role=img summary and forced-colors markers in $locale",
    ({ locale, messages, expectedLabel }) => {
      render(
        <NextIntlClientProvider locale={locale} messages={messages}>
          <DisciplineSlots validRed={1} validYellow={2} />
        </NextIntlClientProvider>,
      );

      const meter = screen.getByRole("img", { name: expectedLabel });
      const slots = meter.querySelectorAll<HTMLElement>("[data-slot-state]");
      expect(slots).toHaveLength(6);

      const states = [...slots].map((el) => el.dataset.slotState);
      expect(states).toEqual([
        "red",
        "red",
        "red",
        "yellow",
        "yellow",
        "empty",
      ]);

      // All decorative slot boxes are hidden from assistive technology.
      for (const slot of slots) {
        expect(slot.getAttribute("aria-hidden")).toBe("true");
      }

      // Three distinct forced-colors states: solid red, bordered+dot yellow, dashed empty.
      expect(slots[0]!.className).toContain("forced-colors:bg-[CanvasText]");
      expect(slots[0]!.className).toContain(
        "forced-colors:border-[CanvasText]",
      );
      expect(slots[3]!.className).toContain("forced-colors:border-[Highlight]");
      expect(slots[3]!.className).toContain("forced-colors:bg-[Canvas]");
      expect(
        slots[3]!.querySelector("span")?.className,
      ).toContain("forced-colors:bg-[Highlight]");
      expect(slots[5]!.className).toContain("forced-colors:border-dashed");
      expect(slots[5]!.className).toContain("forced-colors:border-[GrayText]");
    },
  );

  it("clamps overflow and zero/negative counts cleanly and supports sm sizing", () => {
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <DisciplineSlots validRed={3} validYellow={2} size="sm" />
      </NextIntlClientProvider>,
    );
    const fullMeter = screen.getByRole("img", {
      name: "Discipline standing: 3 red, 2 yellow (6 of 6 slots)",
    });
    const fullSlots = fullMeter.querySelectorAll<HTMLElement>(
      "[data-slot-state]",
    );
    expect([...fullSlots].every((el) => el.dataset.slotState === "red")).toBe(
      true,
    );
    expect(fullSlots[0]!.className).toContain("h-3 w-3");

    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <DisciplineSlots validRed={0} validYellow={0} />
      </NextIntlClientProvider>,
    );
    const emptyMeter = screen.getByRole("img", {
      name: "Discipline standing: 0 red, 0 yellow (0 of 6 slots)",
    });
    const emptySlots = emptyMeter.querySelectorAll<HTMLElement>(
      "[data-slot-state]",
    );
    expect(
      [...emptySlots].every((el) => el.dataset.slotState === "empty"),
    ).toBe(true);
  });
});

describe("DisciplineCardIndicator & DisciplineCardCounts (#1054)", () => {
  it.each([
    {
      locale: "en" as const,
      messages: en,
      redLabel: "Red card",
      yellowLabel: "Yellow card",
      countsLabel: "1 red, 2 yellow",
    },
    {
      locale: "zh" as const,
      messages: zh,
      redLabel: "红牌",
      yellowLabel: "黄牌",
      countsLabel: "1 张红牌，2 张黄牌",
    },
  ])(
    "hides decorative emojis from assistive tech and exposes localized text in $locale",
    ({ locale, messages, redLabel, yellowLabel, countsLabel }) => {
      const { container } = render(
        <NextIntlClientProvider locale={locale} messages={messages}>
          <div>
            <DisciplineCardIndicator color="RED" />
            <DisciplineCardIndicator color="YELLOW" srOnlyLabel />
            <DisciplineCardCounts red={1} yellow={2} />
          </div>
        </NextIntlClientProvider>,
      );

      expect(screen.getByText(redLabel)).toBeTruthy();
      const srYellow = screen.getByText(yellowLabel);
      expect(srYellow.className).toContain("sr-only");

      const srCounts = screen.getByText(countsLabel);
      expect(srCounts.className).toContain("sr-only");

      const hiddenEmojis = [
        ...container.querySelectorAll<HTMLElement>('[aria-hidden="true"]'),
      ].map((el) => el.textContent);
      expect(hiddenEmojis).toEqual(["🟥", "🟨", "1🟥", "2🟨"]);
    },
  );
});

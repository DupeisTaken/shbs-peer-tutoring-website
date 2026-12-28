// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import {
  AvailabilitySlotPicker,
  type PickerSlot,
} from "./availability-slot-picker";

afterEach(() => {
  cleanup();
});

const MIXED_SCHEDULE: PickerSlot[] = [
  {
    id: "mon-a",
    dayOfWeek: 1,
    startMin: 990,
    endMin: 1035,
    label: "Mon Block A",
  },
  {
    id: "mon-b",
    dayOfWeek: 1,
    startMin: 1040,
    endMin: 1085,
    label: "Mon Block B",
  },
  {
    id: "mon-c",
    dayOfWeek: 1,
    startMin: 1090,
    endMin: 1135,
    label: "Mon Block C",
  },
  {
    id: "tue-b",
    dayOfWeek: 2,
    startMin: 1040,
    endMin: 1085,
    label: "Tue Block B",
  },
  {
    id: "tue-c",
    dayOfWeek: 2,
    startMin: 1090,
    endMin: 1135,
    label: "Tue Block C",
  },
  {
    id: "wed-b",
    dayOfWeek: 3,
    startMin: 1040,
    endMin: 1085,
    label: "Wed Block B",
  },
  {
    id: "wed-c",
    dayOfWeek: 3,
    startMin: 1090,
    endMin: 1135,
    label: "Wed Block C",
  },
  {
    id: "thu-t",
    dayOfWeek: 4,
    startMin: 970,
    endMin: 1015,
    label: "Thu Block T",
  },
  {
    id: "thu-b",
    dayOfWeek: 4,
    startMin: 1040,
    endMin: 1085,
    label: "Thu Block B",
  },
  {
    id: "thu-c",
    dayOfWeek: 4,
    startMin: 1090,
    endMin: 1135,
    label: "Thu Block C",
  },
];

function renderPicker(
  props: Partial<Parameters<typeof AvailabilitySlotPicker>[0]> & {
    locale?: "en" | "zh";
  } = {},
) {
  const { locale = "en", ...rest } = props;
  const messages = locale === "zh" ? zh : en;
  const onToggle = rest.onToggle ?? vi.fn();
  const result = render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <AvailabilitySlotPicker
        slots={rest.slots ?? MIXED_SCHEDULE}
        selectedIds={rest.selectedIds ?? []}
        onToggle={onToggle}
        isSlotDisabled={rest.isSlotDisabled}
        invalid={rest.invalid}
        className={rest.className}
      />
    </NextIntlClientProvider>,
  );
  return { ...result, onToggle };
}

describe("AvailabilitySlotPicker", () => {
  it("keeps every weekday row on one shared weekday rail and identical 3-column tracks when days have mixed counts", () => {
    const { container } = renderPicker();

    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("sm:grid");
    expect(root.className).toContain(
      "sm:grid-cols-[minmax(3.25rem,auto)_minmax(0,1fr)]",
    );

    const groups = screen.getAllByRole("group");
    expect(groups).toHaveLength(4);
    for (const dayName of ["Mon", "Tue", "Wed", "Thu"]) {
      const group = screen.getByRole("group", { name: dayName });
      const labelledBy = group.getAttribute("aria-labelledby");
      expect(labelledBy).toBeTruthy();
      expect(
        group.querySelector(`#${CSS.escape(labelledBy!)}`)?.textContent,
      ).toBe(dayName);
    }

    const slotGrids = groups.map((group) => {
      expect(group.className).toContain("sm:col-span-2");
      expect(group.className).toContain("sm:grid-cols-subgrid");
      const containerWrap = group.querySelector(".\\@container");
      expect(containerWrap).not.toBeNull();
      const grid = containerWrap?.firstElementChild as HTMLElement | null;
      expect(grid).not.toBeNull();
      return grid!;
    });

    // Every day — including 2-block Tue/Wed alongside 3-block Mon/Thu — must share
    // the exact same container-queried track definition instead of `auto-fit`.
    for (const grid of slotGrids) {
      expect(grid.className).toContain("grid-cols-1");
      expect(grid.className).toContain("@[19.5rem]:grid-cols-2");
      expect(grid.className).toContain("@[29.5rem]:grid-cols-3");
      expect(grid.className).not.toContain("auto-fit");
      expect(grid.className).not.toContain("@[39.5rem]:grid-cols-4");
    }
  });

  it("caps track definitions to the busiest weekday (1, 2, 3, and 4+ blocks)", () => {
    const onePerDay: PickerSlot[] = [
      { id: "m1", dayOfWeek: 1, startMin: 990, endMin: 1035, label: "Mon A" },
      { id: "t1", dayOfWeek: 2, startMin: 990, endMin: 1035, label: "Tue A" },
    ];
    const { unmount } = renderPicker({ slots: onePerDay });
    const oneGrid = screen
      .getAllByRole("group")[0]!
      .querySelector(".\\@container > div")!;
    expect(oneGrid.className).toContain("grid-cols-1");
    expect(oneGrid.className).not.toContain("@[19.5rem]:grid-cols-2");
    unmount();

    const twoPerDay: PickerSlot[] = [
      { id: "m1", dayOfWeek: 1, startMin: 990, endMin: 1035, label: "Mon A" },
      { id: "m2", dayOfWeek: 1, startMin: 1040, endMin: 1085, label: "Mon B" },
      { id: "t1", dayOfWeek: 2, startMin: 1040, endMin: 1085, label: "Tue B" },
    ];
    const twoRender = renderPicker({ slots: twoPerDay });
    const twoGrids = screen
      .getAllByRole("group")
      .map((g) => g.querySelector(".\\@container > div")!);
    for (const grid of twoGrids) {
      expect(grid.className).toContain("@[19.5rem]:grid-cols-2");
      expect(grid.className).not.toContain("@[29.5rem]:grid-cols-3");
    }
    twoRender.unmount();

    const fivePerDay: PickerSlot[] = [
      { id: "m1", dayOfWeek: 1, startMin: 930, endMin: 975, label: "Mon 1" },
      { id: "m2", dayOfWeek: 1, startMin: 980, endMin: 1025, label: "Mon 2" },
      { id: "m3", dayOfWeek: 1, startMin: 1030, endMin: 1075, label: "Mon 3" },
      { id: "m4", dayOfWeek: 1, startMin: 1080, endMin: 1125, label: "Mon 4" },
      { id: "m5", dayOfWeek: 1, startMin: 1130, endMin: 1175, label: "Mon 5" },
      { id: "t1", dayOfWeek: 2, startMin: 1030, endMin: 1075, label: "Tue 3" },
    ];
    renderPicker({ slots: fivePerDay });
    const fiveGrids = screen
      .getAllByRole("group")
      .map((g) => g.querySelector(".\\@container > div")!);
    for (const grid of fiveGrids) {
      expect(grid.className).toContain("@[39.5rem]:grid-cols-4");
      expect(grid.className).not.toContain("grid-cols-5");
    }
  });

  it("sorts weekdays and slots chronologically (tie-breaking by endMin), handles blank labels, empty lists, and toggle/disabled/invalid states", () => {
    const unsorted: PickerSlot[] = [
      { id: "wed-2", dayOfWeek: 3, startMin: 1090, endMin: 1135, label: "   " },
      {
        id: "mon-2",
        dayOfWeek: 1,
        startMin: 990,
        endMin: 1050,
        label: "Mon Long",
      },
      { id: "mon-1", dayOfWeek: 1, startMin: 990, endMin: 1035, label: null },
    ];
    const onToggle = vi.fn();
    const { container, rerender } = renderPicker({
      locale: "zh",
      slots: unsorted,
      selectedIds: ["mon-2"],
      invalid: true,
      isSlotDisabled: (slot) => slot.id === "wed-2",
      onToggle,
    });

    const root = container.firstElementChild as HTMLElement;
    expect(root.getAttribute("data-invalid")).toBe("true");
    expect(root.className).toContain("field-group-invalid");

    const groups = screen.getAllByRole("group");
    expect(groups.map((g) => g.querySelector("p")?.textContent)).toEqual([
      "周一",
      "周三",
    ]);

    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes.map((c) => c.getAttribute("aria-label"))).toEqual([
      "周一 16:30–17:15",
      "周一 16:30–17:30 Mon Long",
      "周三 18:10–18:55",
    ]);
    expect((checkboxes[0] as HTMLInputElement).checked).toBe(false);
    expect((checkboxes[1] as HTMLInputElement).checked).toBe(true);
    expect((checkboxes[2] as HTMLInputElement).disabled).toBe(true);

    // Every block label preserves min-w-0 + [overflow-wrap:anywhere] so long labels
    // cannot blow out a grid column track.
    for (const label of container.querySelectorAll("label")) {
      expect(label.className).toContain("min-w-0");
    }

    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);
    fireEvent.click(checkboxes[2]!);
    expect(onToggle).toHaveBeenNthCalledWith(1, "mon-1");
    expect(onToggle).toHaveBeenNthCalledWith(2, "mon-2");
    expect(onToggle).toHaveBeenCalledTimes(2);

    // Empty slot lists must not paint an empty crimson invalid cage.
    rerender(
      <NextIntlClientProvider
        locale="zh"
        timeZone="Asia/Shanghai"
        messages={zh}
      >
        <AvailabilitySlotPicker
          slots={[]}
          selectedIds={[]}
          onToggle={onToggle}
          invalid
        />
      </NextIntlClientProvider>,
    );
    expect(screen.queryAllByRole("group")).toHaveLength(0);
    expect(
      (container.firstElementChild as HTMLElement).className,
    ).not.toContain("field-group-invalid");
  });

  it("compiles all subgrid and container-query column utilities in Tailwind v4", async () => {
    const { container } = renderPicker({
      slots: [
        ...MIXED_SCHEDULE,
        {
          id: "mon-d",
          dayOfWeek: 1,
          startMin: 1140,
          endMin: 1185,
          label: "Mon Block D",
        },
      ],
    });
    const candidates = new Set<string>();
    for (const el of [container, ...container.querySelectorAll("*")]) {
      for (const cls of el.classList) candidates.add(cls);
    }
    const compiler = await getCachedTailwindCompiler(
      "@theme { --breakpoint-sm: 40rem; } @tailwind utilities;",
    );
    const css = compiler.build([...candidates]);

    expect(css).toContain("container-type: inline-size");
    expect(css).toContain(
      "grid-template-columns: minmax(3.25rem,auto) minmax(0,1fr)",
    );
    expect(css).toContain("grid-template-columns: subgrid");
    expect(css).toContain("@media (width >= 40rem)");
    expect(css).toContain("@container (width >= 19.5rem)");
    expect(css).toContain("@container (width >= 29.5rem)");
    expect(css).toContain("@container (width >= 39.5rem)");
    expect(css).not.toContain("auto-fit");
  });
});

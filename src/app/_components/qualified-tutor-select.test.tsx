/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import { QueryClientProvider } from "@tanstack/react-query";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { QualifiedTutorSelect } from "./qualified-tutor-select";
import { createTestQueryClient } from "~/test/query-client";

const state = vi.hoisted(() => ({
  active: true,
  loading: false,
  error: null as Error | null,
  grants: [] as { tutorId: string; subjectId: string }[],
  workloads: [] as {
    id: string;
    count: number;
    preferredMaximum: number | null;
  }[],
}));

vi.mock("~/trpc/react", () => ({
  api: {
    admin: {
      assignmentWorkloads: {
        useQuery: () => ({
          data: { termId: "term", tutors: state.workloads },
          refetch: vi.fn(),
        }),
      },
      subjectEligibility: {
        useQuery: () => ({
          data: state.grants,
          isLoading: state.loading,
          error: state.error,
        }),
      },
      subjects: {
        useQuery: () => ({ data: [{ id: "math", active: state.active }] }),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  state.active = true;
  state.loading = false;
  state.error = null;
  state.grants = [];
  state.workloads = [];
});

it("keeps companions on the control row with combobox semantics, grouped listbox, and described guidance", () => {
  state.grants = [{ tutorId: "tutor", subjectId: "math" }];
  const change = vi.fn();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={[
            { id: "tutor", englishName: "Tutor" },
            { id: "other", englishName: "Other Tutor" },
          ]}
          subjectId="math"
          value=""
          onChange={change}
          label="Choose a tutor"
          leading={<span>Long subject label</span>}
          actions={<button>Assign</button>}
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  const control = screen.getByRole("combobox", { name: "Choose a tutor" });
  expect(control.getAttribute("aria-describedby")).toBeTruthy();
  expect(
    document.getElementById(
      control.getAttribute("aria-describedby")!.split(" ")[0]!,
    )?.textContent,
  ).toBeTruthy();
  expect(
    screen.getByText("Long subject label").parentElement?.className,
  ).toContain("lg:row-start-2");
  expect(
    screen.getByRole("button", { name: "Assign" }).parentElement?.className,
  ).toContain("lg:row-start-2");

  fireEvent.click(control);
  expect(control.getAttribute("aria-expanded")).toBe("true");
  const availableGroup = screen.getByRole("group", { name: /Available/ });
  const unavailableGroup = screen.getByRole("group", {
    name: /Not available/,
  });
  expect(availableGroup).toBeTruthy();
  expect(unavailableGroup).toBeTruthy();

  fireEvent.click(within(availableGroup).getByRole("option", { name: /Tutor/ }));
  expect(change).toHaveBeenCalledExactlyOnceWith("tutor");
  expect(control.getAttribute("aria-expanded")).toBe("false");
});

it("keeps the original default field and disables inactive subjects", () => {
  state.active = false;
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={[]}
          subjectId="math"
          value=""
          onChange={() => undefined}
          label="Tutor"
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  expect(screen.getByRole<HTMLButtonElement>("combobox").disabled).toBe(true);
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("keeps blank participant options identifiable without changing assignment IDs or decorated labels", () => {
  const change = vi.fn();
  const tutors = [
    { id: "handled", englishName: "  ", username: "known.handle" },
    { id: "accountless", englishName: "" },
    { id: "decorated", englishName: "", username: "other.handle" },
  ];
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={tutors}
          subjectId="math"
          value=""
          onChange={change}
          label="Tutor"
          optionLabel={(id) =>
            id === "decorated" ? "Other tutor · 2 sessions" : "  "
          }
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("combobox", { name: "Tutor" }));
  const handledOption = screen.getByRole("option", {
    name: /known\.handle \?/,
  });
  expect(handledOption).toBeTruthy();
  expect(
    screen.getByRole("option", {
      name: new RegExp(`${en.participantNames.unnamed} \\?`),
    }),
  ).toBeTruthy();
  expect(
    screen.getByRole("option", {
      name: /Other tutor · 2 sessions \?/,
    }),
  ).toBeTruthy();

  fireEvent.click(handledOption);
  expect(change).toHaveBeenCalledExactlyOnceWith("handled");
  expect(tutors[0]?.englishName).toBe("  ");
});

it.each(["en", "zh"] as const)(
  "composes a feature-owned %s grid without losing labels, guidance, or retained tutors",
  (locale) => {
    const messages = locale === "zh" ? zh : en;
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <NextIntlClientProvider locale={locale} messages={messages}>
          <QualifiedTutorSelect
            className="lg:col-start-2 lg:grid-rows-subgrid"
            tutors={[{ id: "current", englishName: "Current Tutor" }]}
            subjectId="math"
            value="retained"
            retainedTutor={{ id: "retained", englishName: "Previous Tutor" }}
            onChange={() => undefined}
            label="Choose a tutor for Mathematics"
            actions={<button>Assign Mathematics</button>}
          />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const control = screen.getByRole<HTMLButtonElement>("combobox", {
      name: /Choose a tutor for Mathematics.*Previous Tutor \?/,
    });
    const root = control.parentElement!.parentElement!;
    expect(root.className).toContain("grid w-full min-w-0");
    expect(root.className).toContain("lg:col-start-2 lg:grid-rows-subgrid");
    expect(
      root.contains(screen.getByRole("button", { name: "Assign Mathematics" })),
    ).toBe(true);
    expect(control.getAttribute("data-value")).toBe("retained");

    fireEvent.click(control);
    expect(
      screen
        .getByRole("option", { name: /Previous Tutor \?/ })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(screen.getAllByRole("group")).toHaveLength(2);
    for (const id of control.getAttribute("aria-describedby")!.split(" ")) {
      expect(document.getElementById(id)?.textContent).toBeTruthy();
    }
  },
);

it.each(["loading", "failed"] as const)(
  "keeps a composed selector disabled with readable guidance while qualification reads are %s",
  (readState) => {
    state.loading = readState === "loading";
    state.error = readState === "failed" ? new Error("Offline") : null;
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <NextIntlClientProvider locale="en" messages={en}>
          <QualifiedTutorSelect
            className="lg:grid-rows-subgrid"
            tutors={[{ id: "tutor", englishName: "Tutor" }]}
            subjectId="math"
            value="tutor"
            onChange={() => undefined}
            label="Tutor"
          />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const control = screen.getByRole<HTMLButtonElement>("combobox", {
      name: /^Tutor/,
    });
    expect(control.disabled).toBe(true);
    expect(control.getAttribute("data-value")).toBe("tutor");
    expect(
      screen.getByText(
        en.assignmentQualification[
          readState === "loading" ? "loading" : "loadError"
        ],
      ),
    ).toBeTruthy();
    if (readState === "failed") expect(screen.getByRole("alert")).toBeTruthy();
  },
);

it.each(["en", "zh"] as const)(
  "contains every %s workload description inside its own assignment field",
  async (locale) => {
    const messages = locale === "zh" ? zh : en;
    const layouts = ["pairing", "legacy-request", "self-service-request"] as const;
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <NextIntlClientProvider locale={locale} messages={messages}>
          {layouts.map((layout) => (
            <QualifiedTutorSelect
              key={layout}
              tutors={[{ id: "tutor", englishName: "Synthetic Tutor" }]}
              subjectId="math"
              value="tutor"
              onChange={() => undefined}
              label={layout}
              leading={
                layout === "legacy-request" ? <span>Subject</span> : undefined
              }
              actions={
                layout !== "pairing" ? <button>Assign</button> : undefined
              }
              className={
                layout === "self-service-request"
                  ? "lg:col-start-2 lg:row-span-4 lg:row-start-1 lg:grid-rows-subgrid"
                  : undefined
              }
            />
          ))}
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const controls = screen.getAllByRole<HTMLButtonElement>("combobox");
    expect(controls).toHaveLength(3);
    const descriptions = controls.map((control, idx) => {
      const ids = control.getAttribute("aria-describedby")!.split(" ");
      expect(ids).toHaveLength(2);
      expect(document.getElementById(ids[0]!)?.textContent).toBeTruthy();
      const description = document.getElementById(ids[1]!)!;
      const field = control.parentElement!.parentElement!;
      expect(field.contains(description)).toBe(true);
      expect(
        screen.getByRole("combobox", {
          name: new RegExp(`^${layouts[idx]!}`),
          description: (text) =>
            text.includes(messages.tutorWorkload.compactHelp),
        }),
      ).toBe(control);
      return description;
    });
    const descriptionIds = descriptions.map((description) => description.id);
    expect(new Set(descriptionIds).size).toBe(3);
    const helpers = descriptions.map((description) => {
      const helper = description.querySelector<HTMLElement>(".sr-only")!;
      expect(helper.textContent).toBe(messages.tutorWorkload.compactHelp);
      expect(description.closest("[hidden], [aria-hidden='true']")).toBeNull();
      return helper;
    });

    const compiler = await getCachedTailwindCompiler("@tailwind utilities;");
    const stylesheet = document.createElement("style");
    const utilities = [...descriptions, ...helpers].flatMap((element) => [
      ...element.classList,
    ]);
    stylesheet.textContent = compiler.build(utilities);
    document.head.append(stylesheet);
    try {
      for (const [index, helper] of helpers.entries()) {
        const style = getComputedStyle(helper);
        expect(style.position).toBe("absolute");
        expect(style.width).toBe("1px");
        expect(style.height).toBe("1px");
        expect(style.display).not.toBe("none");
        expect(style.visibility).not.toBe("hidden");
        let owner = helper.parentElement;
        while (
          owner &&
          !/^(relative|absolute|fixed|sticky)$/.test(
            getComputedStyle(owner).position,
          )
        )
          owner = owner.parentElement;
        expect(owner).toBe(descriptions[index]);
      }
    } finally {
      stylesheet.remove();
    }
  },
);

it("separates tutors into Available (with not-willing sorted last) and Not available with plain-language reasons", () => {
  state.grants = [
    { tutorId: "unwilling-avail", subjectId: "math" },
    { tutorId: "willing-avail", subjectId: "math" },
    { tutorId: "unset-avail", subjectId: "math" },
    { tutorId: "at-cap", subjectId: "math" },
    { tutorId: "no-times", subjectId: "math" },
  ];
  state.workloads = [
    { id: "unwilling-avail", count: 0, preferredMaximum: 2 },
    { id: "willing-avail", count: 1, preferredMaximum: 2 },
    { id: "unset-avail", count: 0, preferredMaximum: 1 },
    { id: "at-cap", count: 2, preferredMaximum: 2 },
    { id: "no-times", count: 1, preferredMaximum: null },
    { id: "unqualified", count: 0, preferredMaximum: 2 },
  ];
  const tutors = [
    { id: "unwilling-avail", englishName: "Alpha Unwilling" },
    { id: "at-cap", englishName: "Beta Full" },
    { id: "willing-avail", englishName: "Charlie Willing" },
    { id: "no-times", englishName: "Delta NoTime" },
    { id: "unset-avail", englishName: "Echo Unset" },
    { id: "unqualified", englishName: "Foxtrot Unqualified" },
  ];

  const { rerender } = render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={tutors}
          subjectId="math"
          value=""
          onChange={() => undefined}
          label="Tutor"
          tuteeSlotIds={["s1", "s2", "s1"]}
          matchingContext={{
            data: {
              willingness: [
                { tutorId: "unwilling-avail", subjectId: "math", willing: false },
                { tutorId: "willing-avail", subjectId: "math", willing: true },
              ],
              slotIdsByTutor: {
                "unwilling-avail": ["s1", "s2"],
                "willing-avail": ["s2"],
                "unset-avail": ["s1", "s2"],
                "at-cap": ["s1"],
                "no-times": [],
                unqualified: ["s1", "s2"],
              },
            },
          }}
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  const control = screen.getByRole("combobox", { name: "Tutor" });
  fireEvent.click(control);

  const availableGroup = screen.getByRole("group", { name: /Available/ });
  const unavailableGroup = screen.getByRole("group", {
    name: /Not available/,
  });

  const availableNames = within(availableGroup)
    .getAllByRole("option")
    .map((opt) => opt.textContent ?? "");
  // Willing first, unset next, not willing sorted strictly to the bottom of Available.
  expect(availableNames[0]).toContain("Charlie Willing");
  expect(availableNames[0]).toContain("1 matching time");
  expect(availableNames[0]).toContain("Willing");
  expect(availableNames[1]).toContain("Echo Unset");
  expect(availableNames[1]).toContain("2 matching times");
  expect(availableNames[1]).toContain("Willingness not set");
  expect(availableNames[2]).toContain("Alpha Unwilling");
  expect(availableNames[2]).toContain("Not willing");
  expect(availableNames.join(" ")).not.toContain("mutual slot");
  expect(availableNames.join(" ")).not.toContain("Willingness ?");

  const unavailableNames = within(unavailableGroup)
    .getAllByRole("option")
    .map((opt) => opt.textContent ?? "");
  // Qualified fallbacks appear ahead of unqualified tutors, with clear reasons.
  expect(unavailableNames[0]).toContain("Beta Full");
  expect(unavailableNames[0]).toContain("At capacity");
  expect(unavailableNames[0]).toContain("1 matching time");
  expect(unavailableNames[1]).toContain("Delta NoTime");
  expect(unavailableNames[1]).toContain("No matching times");
  expect(unavailableNames[2]).toContain("Foxtrot Unqualified");
  expect(unavailableNames[2]).toContain("Not qualified");

  // Errored matching context shows one honest notice instead of fabricating zeros.
  rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={[tutors[0]!]}
          subjectId="math"
          value=""
          onChange={() => undefined}
          label="Tutor"
          tuteeSlotIds={["s1"]}
          matchingContext={{ error: new Error("Unavailable") }}
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  expect(
    screen.getByText(en.assignmentQualification.matchingUnavailable),
  ).toBeTruthy();
  expect(screen.queryByText(/No matching times/)).toBeNull();
});

it("supports keyboard navigation, Tab to Clear, search filtering on large rosters, and typeahead on short rosters", () => {
  const roster = Array.from({ length: 10 }, (_, idx) => ({
    id: `t${idx}`,
    englishName: `Tutor ${String.fromCharCode(65 + idx)}`,
  }));
  state.grants = [{ tutorId: "t2", subjectId: "math" }];
  const change = vi.fn();

  const { rerender } = render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={roster}
          subjectId="math"
          value="t2"
          onChange={change}
          label="Tutor"
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  const control = screen.getByRole("combobox", { name: /^Tutor/ });
  fireEvent.keyDown(control, { key: "ArrowDown" });
  expect(control.getAttribute("aria-expanded")).toBe("true");

  const searchBox = screen.getByRole("combobox", { name: "Filter tutors" });
  expect(document.activeElement).toBe(searchBox);

  // Tab from search box moves to Clear rather than closing prematurely.
  fireEvent.keyDown(searchBox, { key: "Tab" });
  const clearBtn = screen.getByRole("button", { name: "Clear" });
  expect(document.activeElement).toBe(clearBtn);
  fireEvent.keyDown(clearBtn, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(searchBox);

  fireEvent.change(searchBox, { target: { value: "Tutor H" } });
  const visible = screen.getAllByRole("option");
  expect(visible).toHaveLength(1);
  expect(visible[0]!.textContent).toContain("Tutor H");

  fireEvent.keyDown(searchBox, { key: "Enter" });
  expect(change).toHaveBeenCalledWith("t7");
  expect(control.getAttribute("aria-expanded")).toBe("false");

  // Reopen and click Clear to reset selection.
  fireEvent.click(control);
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(change).toHaveBeenCalledWith("");

  // Short roster (< 8 tutors) supports single-key typeahead inside the listbox.
  rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={[
            { id: "a", englishName: "Alice" },
            { id: "z", englishName: "Zoe" },
          ]}
          subjectId="math"
          value=""
          onChange={change}
          label="Tutor"
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  const shortControl = screen.getByRole("combobox", { name: "Tutor" });
  fireEvent.click(shortControl);
  const listbox = screen.getByRole("listbox", { name: "Tutor" });
  expect(document.activeElement).toBe(listbox);
  fireEvent.keyDown(listbox, { key: "z" });
  fireEvent.keyDown(listbox, { key: "Enter" });
  expect(change).toHaveBeenCalledWith("z");
});

it("preserves active tutor identity across real reordering after search filtering, handles empty student schedules, and transfers focus when search unmounts", () => {
  const roster = Array.from({ length: 8 }, (_, idx) => ({
    id: `t${idx}`,
    englishName: `Tutor ${String.fromCharCode(65 + idx)}`,
  }));
  state.grants = [
    { tutorId: "t0", subjectId: "math" },
    { tutorId: "t1", subjectId: "math" },
  ];
  state.workloads = roster.map((r) => ({
    id: r.id,
    count: 0,
    preferredMaximum: 2,
  }));
  const change = vi.fn();

  const { rerender } = render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={roster}
          subjectId="math"
          value=""
          onChange={change}
          label="Assign tutor"
          tuteeSlotIds={[]}
          matchingContext={{
            data: {
              willingness: [],
              slotIdsByTutor: {},
            },
          }}
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  const control = screen.getByRole("combobox", { name: "Assign tutor" });
  fireEvent.click(control);

  // Empty student schedule (`[]`) never falsely puts tutors under Available.
  const availableEmptyGroup = screen.getByRole("group", { name: /Available/ });
  expect(within(availableEmptyGroup).queryAllByRole("option")).toHaveLength(0);
  expect(
    within(availableEmptyGroup).getByText(
      en.assignmentQualification.noAvailableTutors,
    ),
  ).toBeTruthy();

  // Filter down to Tutor A & Tutor B, anchoring active ID on Tutor A (index 0).
  const searchBox = screen.getByRole("combobox", { name: "Filter tutors" });
  fireEvent.change(searchBox, { target: { value: "Tutor " } });
  expect(searchBox.getAttribute("aria-activedescendant")).toContain("-opt-t0");

  // Reorder: Tutor B becomes Available (moves to index 0) while Tutor A stays Not available (moves to index 1).
  rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={roster}
          subjectId="math"
          value=""
          onChange={change}
          label="Assign tutor"
          tuteeSlotIds={["s1"]}
          matchingContext={{
            data: {
              willingness: [{ tutorId: "t1", subjectId: "math", willing: true }],
              slotIdsByTutor: { t0: [], t1: ["s1"] },
            },
          }}
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  // Enter still selects t0 (Tutor A), NOT t1 (which jumped into index 0).
  fireEvent.keyDown(searchBox, { key: "Enter" });
  expect(change).toHaveBeenCalledWith("t0");

  // Reopen with 8 tutors, then shrink roster to 7 while open -> focus transfers to listbox (not document.body).
  fireEvent.click(control);
  expect(document.activeElement).toBe(
    screen.getByRole("combobox", { name: "Filter tutors" }),
  );
  rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <QualifiedTutorSelect
          tutors={roster.slice(0, 7)}
          subjectId="math"
          value="t0"
          onChange={change}
          label="Assign tutor"
          tuteeSlotIds={["s1"]}
          matchingContext={{
            data: {
              willingness: [],
              slotIdsByTutor: { t0: [] },
            },
          }}
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  expect(document.activeElement).toBe(
    screen.getByRole("listbox", { name: "Assign tutor" }),
  );
  // Collapsed trigger retains a concise warning cue for unavailable selections
  // and keeps accessible-name tokens cleanly separated without middot noise.
  fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
  expect(control.textContent).toContain("Tutor A");
  expect(control.textContent).toContain(
    en.assignmentQualification.unavailableGroup,
  );
  expect(
    screen.getByRole("combobox", {
      name: /Assign tutor\s+Tutor A 0\/2 Not available/,
    }),
  ).toBe(control);
});

it("stays open, retains search focus, and clamps inside visualViewport when a mobile keyboard covers the trigger", () => {
  const roster = Array.from({ length: 10 }, (_, idx) => ({
    id: `t${idx}`,
    englishName: `Tutor ${idx}`,
  }));
  const listeners = new Map<string, Set<EventListener>>();
  const mockVisualViewport = {
    width: 390,
    height: 800,
    offsetLeft: 0,
    offsetTop: 0,
    addEventListener: (type: string, fn: EventListener) => {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
  };
  const originalInnerHeight = window.innerHeight;
  const originalInnerWidth = window.innerWidth;
  const originalVisualViewport = window.visualViewport;
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: 800,
  });
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 390,
  });
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: mockVisualViewport,
  });

  try {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <NextIntlClientProvider locale="en" messages={en}>
          <QualifiedTutorSelect
            tutors={roster}
            subjectId="math"
            value=""
            onChange={() => undefined}
            label="Mobile tutor"
          />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );

    const control = screen.getByRole("combobox", { name: "Mobile tutor" });
    vi.spyOn(control, "getBoundingClientRect").mockReturnValue({
      top: 680,
      bottom: 724,
      left: 20,
      right: 370,
      width: 350,
      height: 44,
      x: 20,
      y: 680,
      toJSON: () => ({}),
    });

    fireEvent.click(control);
    const searchBox = screen.getByRole("combobox", { name: "Filter tutors" });
    expect(document.activeElement).toBe(searchBox);

    // Simulate mobile software keyboard shrinking visualViewport below the trigger (680px > 480px).
    act(() => {
      mockVisualViewport.height = 480;
      for (const fn of listeners.get("resize") ?? []) {
        fn(new Event("resize"));
      }
    });

    // Menu stays open, search input retains focus, and panel is clamped inside [12, 468].
    expect(control.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(searchBox);
    const panel = screen
      .getByRole("listbox", { name: "Mobile tutor" })
      .closest<HTMLElement>(".popover-surface")!;
    const panelTop = Number.parseFloat(panel.style.top);
    const panelMaxHeight = Number.parseFloat(panel.style.maxHeight);
    expect(panelTop).toBeGreaterThanOrEqual(12);
    expect(panelTop + panelMaxHeight).toBeLessThanOrEqual(468);
  } finally {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: originalInnerHeight,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: originalInnerWidth,
    });
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: originalVisualViewport,
    });
  }
});

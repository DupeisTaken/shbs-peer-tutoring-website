import { describe, expect, it } from "vitest";
import {
  MAX_COLLATOR_CACHE_ENTRIES,
  _collatorCacheSizeForTests,
  getLocaleCollator,
} from "./locale-collator";
import {
  initialServiceHoursView as defaults,
  selectServiceHoursRows,
  serviceHoursSubtotal,
  serviceHoursViewParser,
  type ServiceHoursRow,
} from "./service-hours-view";

const row = (
  tutorId: string,
  overrides: Partial<ServiceHoursRow> = {},
): ServiceHoursRow => ({
  tutorId,
  englishName: tutorId,
  active: true,
  sessions: 0,
  adjustmentCount: 0,
  earned: 0,
  extras: 0,
  punishments: 0,
  total: 0,
  ...overrides,
});
const rows = [
  row("No records"),
  row("Zero credit", { sessions: 1 }),
  row("Zero adjustment", { adjustmentCount: 1 }),
  row("Deduction", {
    active: false,
    adjustmentCount: 1,
    punishments: 2,
    total: -2,
  }),
  row("Offset", { sessions: 1, earned: 2, adjustmentCount: 1, punishments: 2 }),
  row("Positive", { active: false, sessions: 1, earned: 3, total: 3 }),
];
describe("service-hour roster presentation", () => {
  it("defaults to active members while retaining active members with no records", () => {
    expect(
      selectServiceHoursRows(rows, defaults, "en").map((r) => r.tutorId),
    ).toEqual(["No records", "Zero credit", "Zero adjustment", "Offset"]);
  });
  it("intersects status, evidence and trimmed case-insensitive name search", () => {
    expect(
      selectServiceHoursRows(
        rows,
        { ...defaults, activity: "records" },
        "en",
      ).map((r) => r.tutorId),
    ).toEqual(["Zero credit", "Zero adjustment", "Offset"]);
    expect(
      selectServiceHoursRows(
        rows,
        {
          ...defaults,
          status: "inactive",
          activity: "records",
          search: " DEDuc ",
        },
        "en",
      ).map((r) => r.tutorId),
    ).toEqual(["Deduction"]);
    expect(
      selectServiceHoursRows(
        rows,
        { ...defaults, status: "all", activity: "none" },
        "en",
      ).map((r) => r.tutorId),
    ).toEqual(["No records"]);
  });
  it("returns no matches separately from the full roster and retains complete accounting", () => {
    const selected = selectServiceHoursRows(
      rows,
      { ...defaults, search: "missing" },
      "en",
    );
    expect(selected).toEqual([]);
    expect(serviceHoursSubtotal(selected)).toEqual({
      earned: 0,
      extras: 0,
      punishments: 0,
      total: 0,
    });
    expect(serviceHoursSubtotal(rows)).toEqual({
      earned: 5,
      extras: 0,
      punishments: 4,
      total: 1,
    });
  });
  it("sorts signed numbers, keeps same-name identities and preserves order across views", () => {
    const source = [
      row("one", { englishName: "Same", total: 2 }),
      row("two", { englishName: "Same", total: -1 }),
    ];
    const view = {
      ...defaults,
      sortKey: "total" as const,
      sortDir: "asc" as const,
    };
    expect(
      selectServiceHoursRows(source, view, "en").map((r) => r.tutorId),
    ).toEqual(["two", "one"]);
    expect(
      selectServiceHoursRows(source, { ...view, panel: "breakdown" }, "en"),
    ).toEqual(selectServiceHoursRows(source, view, "en"));
    expect(source.map((r) => r.tutorId)).toEqual(["one", "two"]);
  });
  it("restores only allowlisted presentation state and strips unrelated fields", () => {
    expect(
      serviceHoursViewParser({ ...defaults, status: "all", record: "private" }),
    ).toEqual({ ...defaults, status: "all" });
    expect(
      serviceHoursViewParser({ ...defaults, status: "ARCHIVED" }),
    ).toBeUndefined();
    expect(
      serviceHoursViewParser({ ...defaults, sortKey: "credential" }),
    ).toBeUndefined();
  });

  it.each(["earned", "extras", "punishments", "total"] as const)(
    "sorts %s by raw numeric precision without changing accounting inputs",
    (sortKey) => {
      const source = [10, 0.251, 2, 0.249, -0.25, 0.75].map((value) =>
        row(String(value), { [sortKey]: value }),
      );
      const selected = selectServiceHoursRows(
        source,
        { ...defaults, sortKey, sortDir: "asc" },
        "en",
      );
      expect(selected.map((record) => record[sortKey])).toEqual([
        -0.25, 0.249, 0.251, 0.75, 2, 10,
      ]);
      expect(source.map((record) => record[sortKey])).toEqual([
        10, 0.251, 2, 0.249, -0.25, 0.75,
      ]);
      expect(serviceHoursSubtotal(selected)[sortKey]).toBe(13);
    },
  );

  it("sums quarter-hour credits before any display formatting", () => {
    const source = ["one", "two", "three"].map((id) =>
      row(id, { adjustmentCount: 1, extras: 0.25, total: 0.25 }),
    );
    expect(serviceHoursSubtotal(source)).toEqual({
      earned: 0,
      extras: 0.75,
      punishments: 0,
      total: 0.75,
    });
  });

  it("cleans floating-point summation drift in subtotals while keeping exact repeating fractions", () => {
    const driftSource = [
      row("a", { earned: 0.1, extras: 50 / 60, total: 0.1 + 50 / 60 }),
      row("b", { earned: 0.2, extras: 45 / 60, total: 0.2 + 45 / 60 }),
      row("c", { earned: 0, extras: 70 / 60, total: 70 / 60 }),
    ];
    expect(serviceHoursSubtotal(driftSource)).toEqual({
      earned: 0.3,
      extras: 2.75,
      punishments: 0,
      total: 3.05,
    });
    expect(
      serviceHoursSubtotal([row("exact", { extras: 76.58333333333334, total: 76.58333333333334 })])
        .total,
    ).toBe(76.58333333333334);
  });

  it("reuses a bounded Intl.Collator cache across locales without unbounded growth", () => {
    const first = getLocaleCollator("en");
    expect(getLocaleCollator("en")).toBe(first);
    expect(first.compare("Room 2", "Room 10")).toBeLessThan(0);
    const locales = [
      "en",
      "zh",
      "es",
      "fr",
      "de",
      "ja",
      "ko",
      "el",
      "en-US",
      "en-GB",
      "zh-CN",
      "zh-TW",
      "fr-CA",
      "de-AT",
      "es-MX",
      "pt-BR",
      "it-IT",
      "nl-NL",
      "sv-SE",
      "pl-PL",
    ];
    for (const locale of locales) {
      getLocaleCollator(locale);
    }
    expect(_collatorCacheSizeForTests()).toBeLessThanOrEqual(
      MAX_COLLATOR_CACHE_ENTRIES,
    );
  });
});

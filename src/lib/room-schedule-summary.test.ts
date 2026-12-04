import { describe, expect, it } from "vitest";
import {
  buildSharedBlockCounts,
  formatCompactWeekdaySpans,
  formatMergedTimeSpans,
  groupRoomBlocksByDay,
  groupRoomBlocksByReason,
  summarizeRoomCatalogSlots,
  summarizeSharedRoomRules,
} from "./room-schedule-summary";

const day = (d: number) => ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][d] ?? "";

describe("room-schedule-summary", () => {
  it("merges consecutive weekdays and same-day time ranges cleanly", () => {
    expect(formatCompactWeekdaySpans([1, 2, 3, 4], day)).toBe("Mon–Thu");
    expect(formatCompactWeekdaySpans([1, 2], day)).toBe("Mon, Tue");
    expect(formatCompactWeekdaySpans([1, 3, 4, 5, 7], day)).toBe("Mon, Wed–Fri, Sun");

    expect(
      formatMergedTimeSpans(
        [
          { dayOfWeek: 1, startMin: 1140, endMin: 1260 },
          { dayOfWeek: 2, startMin: 1140, endMin: 1260 },
          { dayOfWeek: 3, startMin: 1140, endMin: 1260 },
          { dayOfWeek: 4, startMin: 1140, endMin: 1260 },
        ],
        day,
      ),
    ).toBe("Mon–Thu 19:00–21:00");

    expect(
      formatMergedTimeSpans(
        [
          { dayOfWeek: 1, startMin: 450, endMin: 985 },
          { dayOfWeek: 3, startMin: 450, endMin: 920 },
          { dayOfWeek: 3, startMin: 965, endMin: 1020 },
          { dayOfWeek: 5, startMin: 450, endMin: 865 },
        ],
        day,
      ),
    ).toBe("Mon 07:30–16:25 · Wed 07:30–15:20, 16:05–17:00 · Fri 07:30–14:25");
  });

  it("identifies catalog slots filtered out by unavailable periods", () => {
    const slots = [
      { id: "mon-a", label: "Mon Block A", dayOfWeek: 1, startMin: 990, endMin: 1035, active: true },
      { id: "mon-c", label: "Mon Block C", dayOfWeek: 1, startMin: 1090, endMin: 1135, active: true },
      { id: "thu-t", label: "Thu Block T", dayOfWeek: 4, startMin: 970, endMin: 1015, active: true },
      { id: "old", label: "Archived", dayOfWeek: 5, startMin: 900, endMin: 945, active: false },
    ];
    const room = {
      restrictToAllowedSlots: false,
      allowedSlots: [],
      unavailabilities: [
        { id: "b1", dayOfWeek: 1, startMin: 450, endMin: 985, reason: "Regular school classes" },
        { id: "b2", dayOfWeek: 1, startMin: 1080, endMin: 1140, reason: "ASB Meetings" },
        { id: "b3", dayOfWeek: 4, startMin: 970, endMin: 1015, reason: "TOEFL study hall" },
      ],
    };

    const summary = summarizeRoomCatalogSlots(room, slots);
    expect(summary.activeTotal).toBe(3);
    expect(summary.openCount).toBe(1);
    expect(summary.blockedCount).toBe(2);
    expect(summary.visibleSlots.map((s) => [s.slot.id, s.blocked, s.effectiveOpen, s.reasons])).toEqual([
      ["mon-a", false, true, []],
      ["mon-c", true, false, ["ASB Meetings"]],
      ["thu-t", true, false, ["TOEFL study hall"]],
    ]);
  });

  it("groups room-specific blocks before shared groups and summarizes shared rules across rooms", () => {
    const rooms = [
      {
        id: "r1",
        name: "Room 1",
        unavailabilities: [
          { id: "r1-cls", dayOfWeek: 1, startMin: 450, endMin: 985, reason: "Regular school classes" },
          { id: "r1-night1", dayOfWeek: 1, startMin: 1140, endMin: 1260, reason: "Night Study Halls" },
          { id: "r1-night2", dayOfWeek: 2, startMin: 1140, endMin: 1260, reason: "Night Study Halls" },
        ],
      },
      {
        id: "r8",
        name: "Room 8",
        unavailabilities: [
          { id: "r8-cls", dayOfWeek: 1, startMin: 450, endMin: 985, reason: "Regular school classes" },
          { id: "r8-asb", dayOfWeek: 1, startMin: 1080, endMin: 1140, reason: "ASB Meetings" },
          { id: "r8-night1", dayOfWeek: 1, startMin: 1140, endMin: 1260, reason: "Night Study Halls" },
          { id: "r8-night2", dayOfWeek: 2, startMin: 1140, endMin: 1260, reason: "Night Study Halls" },
        ],
      },
    ];

    const sharedCounts = buildSharedBlockCounts(rooms);
    const grouped = groupRoomBlocksByReason(rooms[1]!.unavailabilities, sharedCounts);
    expect(grouped.map((g) => [g.reason, g.sharedRoomCount, g.blocks.length])).toEqual([
      ["ASB Meetings", 0, 1],
      ["Regular school classes", 2, 1],
      ["Night Study Halls", 2, 2],
    ]);

    const byDay = groupRoomBlocksByDay(rooms[1]!.unavailabilities);
    expect(byDay.map((d) => [d.dayOfWeek, d.blocks.length])).toEqual([
      [1, 3],
      [2, 1],
    ]);

    const sharedRules = summarizeSharedRoomRules(rooms);
    expect(sharedRules).toHaveLength(2);
    expect(sharedRules[0]).toMatchObject({
      reason: "Night Study Halls",
      allRooms: true,
      roomNames: ["Room 1", "Room 8"],
      periods: [
        { dayOfWeek: 1, startMin: 1140, endMin: 1260 },
        { dayOfWeek: 2, startMin: 1140, endMin: 1260 },
      ],
    });
    expect(sharedRules[0]!.spans).toHaveLength(1);
    expect(sharedRules[0]!.spans[0]).toMatchObject({
      startMin: 1140,
      endMin: 1260,
      daysOfWeek: [1, 2],
    });
    expect(sharedRules[0]!.blockIds).toHaveLength(4);
  });
});

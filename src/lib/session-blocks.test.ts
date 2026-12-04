import { describe, expect, it } from "vitest";
import {
  combineSessionSubjects,
  consolidateSessionBlocks,
  isPrimaryBlockSession,
  sessionBlockKey,
  summarizeBlockAttendance,
  summarizeTutorSessionBlocks,
} from "./session-blocks";

describe("session-blocks", () => {
  it("computes block keys and primary identity cleanly", () => {
    expect(sessionBlockKey({ id: "s1", mergeGroupId: null })).toBe("s1");
    expect(sessionBlockKey({ id: "s1", mergeGroupId: "s1" })).toBe("s1");
    expect(sessionBlockKey({ id: "s2", mergeGroupId: "s1" })).toBe("s1");
    expect(isPrimaryBlockSession({ id: "s1", mergeGroupId: null })).toBe(true);
    expect(isPrimaryBlockSession({ id: "s1", mergeGroupId: "s1" })).toBe(true);
    expect(isPrimaryBlockSession({ id: "s2", mergeGroupId: "s1" })).toBe(false);
  });

  it("deduplicates identical subjects and joins distinct subjects in order", () => {
    expect(combineSessionSubjects(["Chemistry", "Chemistry"])).toBe(
      "Chemistry",
    );
    expect(combineSessionSubjects(["Physics", "Calculus", "Physics"])).toBe(
      "Physics + Calculus",
    );
    expect(combineSessionSubjects(["  ", null, undefined, "Biology"])).toBe(
      "Biology",
    );
  });

  it("consolidates split same-subject combined blocks into one row with all tutees", () => {
    const day = new Date("2026-01-15T00:00:00.000Z");
    const rows = [
      // Sibling intentionally placed before primary to verify order-independent grouping.
      {
        id: "sibling-row",
        mergeGroupId: "primary-row",
        date: day,
        createdAt: new Date("2026-01-15T08:58:59.232Z"),
        shCount: 0,
        shFactor: 0,
        pairing: { subject: "Chemistry" },
        tutees: [
          {
            sessionId: "sibling-row",
            tuteeId: "tutee-2",
            status: "PRESENT",
            tutee: { englishName: "Synthetic Student Two" },
          },
        ],
      },
      {
        id: "other-tutor-row",
        mergeGroupId: null,
        date: day,
        createdAt: new Date("2026-01-15T12:01:49.199Z"),
        shCount: 2,
        shFactor: 2,
        pairing: { subject: "Biology" },
        tutees: [
          {
            sessionId: "other-tutor-row",
            tuteeId: "tutee-3",
            status: "PRESENT",
            tutee: { englishName: "Synthetic Student Three" },
          },
        ],
      },
      {
        id: "primary-row",
        mergeGroupId: "primary-row",
        date: day,
        createdAt: new Date("2026-01-15T08:58:59.206Z"),
        shCount: 3,
        shFactor: 3,
        pairing: { subject: "Chemistry" },
        tutees: [
          {
            sessionId: "primary-row",
            tuteeId: "tutee-1",
            status: "PRESENT",
            tutee: { englishName: "Synthetic Student One" },
          },
        ],
      },
    ];

    const result = consolidateSessionBlocks(rows);
    expect(result).toHaveLength(2);
    expect(result[0]!.id).toBe("other-tutor-row");
    expect(result[1]!.id).toBe("primary-row");
    expect(result[1]!.pairing.subject).toBe("Chemistry");
    expect(result[1]!.shCount).toBe(3);
    expect(result[1]!.shFactor).toBe(3);
    expect(result[1]!.tutees.map((entry) => entry.tuteeId)).toEqual([
      "tutee-1",
      "tutee-2",
    ]);
  });

  it("consolidates multi-subject combined blocks and deduplicates shared tutees", () => {
    const day = new Date("2026-01-15T00:00:00.000Z");
    const result = consolidateSessionBlocks([
      {
        id: "primary-phys",
        mergeGroupId: "primary-phys",
        date: day,
        shCount: 3,
        pairing: { subject: "Physics" },
        tutees: [
          { tuteeId: "student-a", status: "PRESENT" },
          { tuteeId: "student-b", status: "EXCUSED_ABSENT" },
        ],
      },
      {
        id: "sibling-calc",
        mergeGroupId: "primary-phys",
        date: day,
        shCount: 0,
        pairing: { subject: "Calculus" },
        tutees: [
          { tuteeId: "student-a", status: "PRESENT" },
          { tuteeId: "student-b", status: "EXCUSED_ABSENT" },
        ],
      },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: "primary-phys",
      shCount: 3,
      pairing: { subject: "Physics + Calculus" },
    });
    expect(result[0]!.tutees.map((entry) => entry.tuteeId)).toEqual([
      "student-a",
      "student-b",
    ]);
  });

  it("summarizes distinct tutor session blocks without inflating counts for merged siblings", () => {
    const summary = summarizeTutorSessionBlocks([
      { id: "p1", tutorId: "tutor-a", mergeGroupId: "p1", shCount: 3 },
      { id: "s1", tutorId: "tutor-a", mergeGroupId: "p1", shCount: 0 },
      { id: "solo", tutorId: "tutor-a", mergeGroupId: null, shCount: 2 },
      { id: "other", tutorId: "tutor-b", mergeGroupId: null, shCount: 2 },
    ]);

    expect(summary.get("tutor-a")).toEqual({ sessions: 2, earned: 5 });
    expect(summary.get("tutor-b")).toEqual({ sessions: 1, earned: 2 });
  });

  it("counts block attendance per distinct (block, tutee) pair", () => {
    const counts = summarizeBlockAttendance<
      "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT"
    >([
      // Split same-subject block: two distinct tutees -> 2 PRESENT
      {
        tuteeId: "tutee-1",
        status: "PRESENT",
        session: { id: "chem-1", mergeGroupId: "chem-1" },
      },
      {
        tuteeId: "tutee-2",
        status: "PRESENT",
        session: { id: "chem-2", mergeGroupId: "chem-1" },
      },
      // Multi-subject block: same tutee across both rows -> 1 EXCUSED_ABSENT
      {
        tuteeId: "student-a",
        status: "EXCUSED_ABSENT",
        session: { id: "combo-2", mergeGroupId: "combo-1" },
      },
      {
        tuteeId: "student-a",
        status: "EXCUSED_ABSENT",
        session: { id: "combo-1", mergeGroupId: "combo-1" },
      },
    ]);

    expect(counts.get("PRESENT")).toBe(2);
    expect(counts.get("EXCUSED_ABSENT")).toBe(1);
    expect(counts.get("UNEXCUSED_ABSENT")).toBeUndefined();
  });
});

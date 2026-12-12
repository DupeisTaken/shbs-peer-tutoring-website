import { describe, expect, it } from "vitest";
import { isPastTutor, visibleTutors } from "./tutor-visibility";

describe("tutor visibility", () => {
  it.each([
    ["ACTIVE", false],
    ["PENDING", false],
    ["OPTED_OUT", false],
    ["ARCHIVED", true],
    ["GRADUATED", true],
    ["TRANSFERRED", true],
    [null, false],
    [undefined, false],
  ] as const)("classifies %s past status as %s", (status, expected) => {
    expect(isPastTutor(status)).toBe(expected);
  });

  it("hides ARCHIVED, GRADUATED, and TRANSFERRED tutors by default unless retained or showPast is enabled", () => {
    const tutors = [
      { id: "active", status: "ACTIVE" },
      { id: "pending", status: "PENDING" },
      { id: "opted-out", status: "OPTED_OUT" },
      { id: "archived", status: "ARCHIVED" },
      { id: "graduated", status: "GRADUATED" },
      { id: "transferred", status: "TRANSFERRED" },
    ];

    expect(visibleTutors(tutors, false).map((t) => t.id)).toEqual([
      "active",
      "pending",
      "opted-out",
    ]);
    expect(
      visibleTutors(tutors, false, ["transferred", "archived"]).map(
        (t) => t.id,
      ),
    ).toEqual(["active", "pending", "opted-out", "archived", "transferred"]);
    expect(visibleTutors(tutors, true).map((t) => t.id)).toEqual([
      "active",
      "pending",
      "opted-out",
      "archived",
      "graduated",
      "transferred",
    ]);
  });
});

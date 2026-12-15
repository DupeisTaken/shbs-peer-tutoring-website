import { expect, it } from "vitest";
import {
  demandedTuteeSubjectCount,
  hasEnoughTuteeAvailabilitySlots,
  minimumTuteeAvailabilitySlots,
  surveyInput,
} from "./student-signup";

const intake = {
  englishName: "  Alex Lin  ",
  email: "Alex@Example.test",
  firstChoiceId: "mathematics",
  agreed: true,
  policyRevision: "current-policy",
};

it.each([null, { unexpected: "nested input" }])(
  "rejects an oversized slot list before accumulating element errors (%j)",
  (invalidSlot) => {
    // GHSA-mrhx-c7xc-m3w5: 101 small values are enough to prove early rejection
    // at the actual public intake boundary, without a resource-intensive payload.
    const result = surveyInput.safeParse({
      ...intake,
      slotIds: Array.from({ length: 101 }, () => invalidSlot),
    });
    expect(result.success).toBe(false);
    if (result.success)
      throw new Error("Oversized intake unexpectedly accepted");
    expect(result.error.issues).toEqual([
      expect.objectContaining({
        code: "too_big",
        path: ["slotIds"],
        maximum: 100,
      }),
    ]);
  },
);

it("accepts the slot limit and preserves normalization and omitted-field defaults", () => {
  const slotIds = Array.from({ length: 100 }, (_, index) => `slot-${index}`);
  expect(surveyInput.parse({ ...intake, slotIds })).toMatchObject({
    englishName: "Alex Lin",
    email: "alex@example.test",
    preferredContact: "",
    signatureName: "",
    slotIds,
  });
  expect(surveyInput.parse(intake).slotIds).toEqual([]);
});

it("still rejects invalid elements within the size limit", () => {
  const result = surveyInput.safeParse({ ...intake, slotIds: ["valid", null] });
  expect(result.success).toBe(false);
  if (result.success) throw new Error("Invalid slot unexpectedly accepted");
  expect(result.error.issues).toEqual([
    expect.objectContaining({ code: "invalid_type", path: ["slotIds", 1] }),
  ]);
});

it("requires at least as many distinct availability slots as active demanded subjects", () => {
  expect(demandedTuteeSubjectCount(["math"])).toBe(1);
  expect(demandedTuteeSubjectCount(["math", "physics"])).toBe(2);
  expect(demandedTuteeSubjectCount(["math", "physics", "chem"])).toBe(3);
  expect(demandedTuteeSubjectCount(["math", "physics"], ["physics"])).toBe(1);

  expect(minimumTuteeAvailabilitySlots([])).toBe(1);
  expect(minimumTuteeAvailabilitySlots(["math"])).toBe(1);
  expect(minimumTuteeAvailabilitySlots(["math", "physics"])).toBe(2);
  expect(minimumTuteeAvailabilitySlots(["math", "physics"], ["physics"])).toBe(1);

  expect(hasEnoughTuteeAvailabilitySlots(["s1"], ["math"])).toBe(true);
  expect(hasEnoughTuteeAvailabilitySlots(["s1"], ["math", "physics"])).toBe(false);
  expect(hasEnoughTuteeAvailabilitySlots(["s1", "s1"], ["math", "physics"])).toBe(false);
  expect(hasEnoughTuteeAvailabilitySlots(["s1", "s2"], ["math", "physics"])).toBe(true);
  expect(
    hasEnoughTuteeAvailabilitySlots(["s1"], ["math", "physics"], {
      droppedSubjectIds: ["physics"],
    }),
  ).toBe(true);
  expect(
    hasEnoughTuteeAvailabilitySlots([], ["math", "physics"], {
      availabilityRequired: false,
    }),
  ).toBe(true);
});

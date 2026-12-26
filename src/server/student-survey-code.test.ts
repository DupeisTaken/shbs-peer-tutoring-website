import { expect, it } from "vitest";
import {
  CURRENT_SURVEY_EMAIL_CODE_VERSION,
  surveyEmailCode,
} from "./student-survey";

it("generates 6-digit surveyEmailCode by default (version 2) while retaining version-1 4-digit and version-0 6-hex compatibility", () => {
  const tokenHash = "a".repeat(64);
  expect(CURRENT_SURVEY_EMAIL_CODE_VERSION).toBe(2);
  expect(surveyEmailCode(tokenHash)).toMatch(/^[0-9]{6}$/);
  expect(surveyEmailCode(tokenHash, 2)).toBe(surveyEmailCode(tokenHash));
  expect(surveyEmailCode(tokenHash, 1)).toMatch(/^[0-9]{4}$/);
  expect(surveyEmailCode(tokenHash, 0)).toMatch(/^[0-9A-F]{6}$/);
});

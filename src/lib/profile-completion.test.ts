import { describe, expect, it } from "vitest";
import { academicSummary } from "./academics";
import { DEFAULT_NAME_FIELDS, type NameFieldStates } from "./name-field-policy";
import {
  computeMissingProfileFields,
  isProfileCompletionDraftReady,
  isProfileCompletionFieldReady,
  type ProfileCompletionDraft,
} from "./profile-completion";

const COMPLETE_ACADEMICS = academicSummary(
  {
    status: "REPORTED",
    gradeLevel: 11,
    rawGrade: null,
    schoolYear: "26-27",
    confirmedAt: new Date("2026-09-01T00:00:00Z"),
    reconfirmRequired: false,
  },
  "26-27",
);

const COMPLETE_NAMES = {
  firstName: "Alice",
  lastName: "Chen",
  preferredName: "",
  alternativeNames: "",
};

const ALL_HIDDEN_NAMES: NameFieldStates = {
  firstName: "hidden",
  lastName: "hidden",
  preferredName: "hidden",
  alternativeNames: "hidden",
};

describe("computeMissingProfileFields", () => {
  it("returns empty when all required account and active tutor fields are filled", () => {
    expect(
      computeMissingProfileFields({
        role: "TUTOR",
        username: "achen28",
        names: COMPLETE_NAMES,
        nameFieldPolicy: DEFAULT_NAME_FIELDS,
        academic: COMPLETE_ACADEMICS,
        currentSchoolYear: "26-27",
        isActiveTutor: true,
        activeTimeSlotCount: 4,
        selectedActiveSlotCount: 2,
        preferredAssignedBlocks: 2,
      }),
    ).toEqual([]);
  });

  it("flags all missing fields for an incomplete active tutor", () => {
    expect(
      computeMissingProfileFields({
        role: "TUTOR",
        username: null,
        names: {
          firstName: "",
          lastName: "",
          preferredName: "",
          alternativeNames: "",
        },
        nameFieldPolicy: DEFAULT_NAME_FIELDS,
        academic: academicSummary(null, "26-27"),
        currentSchoolYear: "26-27",
        isActiveTutor: true,
        activeTimeSlotCount: 3,
        selectedActiveSlotCount: 0,
        preferredAssignedBlocks: null,
      }),
    ).toEqual([
      "username",
      "name",
      "academics",
      "availability",
      "preferredSessions",
    ]);
  });

  it("flags stale prior-year academics after a school year rollover", () => {
    const stale = academicSummary(
      {
        status: "REPORTED",
        gradeLevel: 10,
        rawGrade: null,
        schoolYear: "25-26",
        confirmedAt: new Date("2025-09-01T00:00:00Z"),
        reconfirmRequired: false,
      },
      "26-27",
    );
    expect(
      computeMissingProfileFields({
        role: "TUTOR",
        username: "achen28",
        names: COMPLETE_NAMES,
        nameFieldPolicy: DEFAULT_NAME_FIELDS,
        academic: stale,
        currentSchoolYear: "26-27",
        isActiveTutor: true,
        activeTimeSlotCount: 2,
        selectedActiveSlotCount: 1,
        preferredAssignedBlocks: 1,
      }),
    ).toEqual(["academics"]);
  });

  it("accepts explicit saved preferred sessions (including 0) while flagging unset version 0 or null", () => {
    const base = {
      role: "TUTOR",
      username: "achen28",
      names: COMPLETE_NAMES,
      nameFieldPolicy: DEFAULT_NAME_FIELDS,
      academic: COMPLETE_ACADEMICS,
      currentSchoolYear: "26-27",
      isActiveTutor: true,
      activeTimeSlotCount: 2,
      selectedActiveSlotCount: 1,
    };
    expect(
      computeMissingProfileFields({
        ...base,
        preferredAssignedBlocks: 0,
        workloadPreferenceVersion: 1,
      }),
    ).toEqual([]);
    expect(
      computeMissingProfileFields({
        ...base,
        preferredAssignedBlocks: 1,
        workloadPreferenceVersion: 0,
      }),
    ).toEqual(["preferredSessions"]);
    expect(
      computeMissingProfileFields({
        ...base,
        preferredAssignedBlocks: null,
        workloadPreferenceVersion: 1,
      }),
    ).toEqual(["preferredSessions"]);
  });

  it("does not flag tutor-only fields for inactive tutors or non-tutor accounts", () => {
    expect(
      computeMissingProfileFields({
        role: "STUDENT",
        username: "student1",
        names: COMPLETE_NAMES,
        nameFieldPolicy: DEFAULT_NAME_FIELDS,
        academic: COMPLETE_ACADEMICS,
        currentSchoolYear: "26-27",
        isActiveTutor: false,
        activeTimeSlotCount: 4,
        selectedActiveSlotCount: 0,
        preferredAssignedBlocks: null,
      }),
    ).toEqual([]);
  });

  it("does not soft-lock tutors on availability when no active time slots exist", () => {
    expect(
      computeMissingProfileFields({
        role: "TUTOR",
        username: "achen28",
        names: COMPLETE_NAMES,
        nameFieldPolicy: DEFAULT_NAME_FIELDS,
        academic: COMPLETE_ACADEMICS,
        currentSchoolYear: "26-27",
        isActiveTutor: true,
        activeTimeSlotCount: 0,
        selectedActiveSlotCount: 0,
        preferredAssignedBlocks: 1,
      }),
    ).toEqual([]);
  });

  it("exempts VIEWER accounts from username and school academics while keeping name policy", () => {
    expect(
      computeMissingProfileFields({
        role: "VIEWER",
        username: null,
        names: COMPLETE_NAMES,
        nameFieldPolicy: DEFAULT_NAME_FIELDS,
        academic: academicSummary(null, "26-27"),
        currentSchoolYear: "26-27",
        isActiveTutor: false,
        activeTimeSlotCount: 4,
        selectedActiveSlotCount: 0,
        preferredAssignedBlocks: null,
      }),
    ).toEqual([]);

    expect(
      computeMissingProfileFields({
        role: "VIEWER",
        username: null,
        names: {
          firstName: "",
          lastName: "",
          preferredName: "",
          alternativeNames: "",
        },
        nameFieldPolicy: DEFAULT_NAME_FIELDS,
        academic: academicSummary(null, "26-27"),
        currentSchoolYear: "26-27",
        isActiveTutor: false,
        activeTimeSlotCount: 4,
        selectedActiveSlotCount: 0,
        preferredAssignedBlocks: null,
      }),
    ).toEqual(["name"]);
  });

  it("respects preserved legacy names without falsely flagging missing firstName", () => {
    expect(
      computeMissingProfileFields({
        role: "TUTOR",
        username: "achen28",
        names: {
          firstName: "",
          lastName: "",
          preferredName: "",
          alternativeNames: "",
        },
        legacyName: "Alice Chen",
        nameFieldPolicy: DEFAULT_NAME_FIELDS,
        academic: COMPLETE_ACADEMICS,
        currentSchoolYear: "26-27",
        isActiveTutor: true,
        activeTimeSlotCount: 2,
        selectedActiveSlotCount: 1,
        preferredAssignedBlocks: 1,
      }),
    ).toEqual([]);
  });

  it("respects an all-hidden name policy and avoids trapping when no active school year exists", () => {
    expect(
      computeMissingProfileFields({
        role: "ADMIN",
        username: "admin1",
        names: {
          firstName: "",
          lastName: "",
          preferredName: "",
          alternativeNames: "",
        },
        nameFieldPolicy: ALL_HIDDEN_NAMES,
        academic: academicSummary(null, null),
        currentSchoolYear: null,
        isActiveTutor: false,
        activeTimeSlotCount: 0,
        selectedActiveSlotCount: 0,
        preferredAssignedBlocks: null,
      }),
    ).toEqual([]);
  });
});

describe("isProfileCompletionDraftReady", () => {
  const baseDraft: ProfileCompletionDraft = {
    username: "",
    names: {
      firstName: "",
      lastName: "",
      preferredName: "",
      alternativeNames: "",
    },
    academicStatus: "REPORTED",
    gradeLevel: null,
    slotIds: [],
    preferredSessions: null,
  };

  const context = {
    missing: [
      "username",
      "name",
      "academics",
      "availability",
      "preferredSessions",
    ] as const,
    nameFieldPolicy: DEFAULT_NAME_FIELDS,
    originalNames: baseDraft.names,
    currentSchoolYear: "26-27",
    offeredGrades: [9, 10, 11, 12],
  };

  it("requires every missing field to be validly filled before enabling Proceed", () => {
    expect(isProfileCompletionDraftReady(baseDraft, context)).toBe(false);

    const almostReady: ProfileCompletionDraft = {
      username: "achen28",
      names: COMPLETE_NAMES,
      academicStatus: "REPORTED",
      gradeLevel: 11,
      slotIds: ["slot-1"],
      preferredSessions: null,
    };
    expect(isProfileCompletionDraftReady(almostReady, context)).toBe(false);
    expect(
      isProfileCompletionDraftReady(
        { ...almostReady, preferredSessions: 2 },
        context,
      ),
    ).toBe(true);
  });

  it("rejects invalid usernames, non-Latin edited names, and unoffered grades", () => {
    expect(
      isProfileCompletionFieldReady(
        "username",
        { ...baseDraft, username: "alice chen" },
        context,
      ),
    ).toBe(false);
    expect(
      isProfileCompletionFieldReady(
        "name",
        { ...baseDraft, names: { ...COMPLETE_NAMES, firstName: "陈爱丽" } },
        context,
      ),
    ).toBe(false);
    expect(
      isProfileCompletionFieldReady(
        "academics",
        { ...baseDraft, academicStatus: "REPORTED", gradeLevel: 7 },
        context,
      ),
    ).toBe(false);
    expect(
      isProfileCompletionFieldReady(
        "academics",
        { ...baseDraft, academicStatus: "NOT_APPLICABLE", gradeLevel: null },
        context,
      ),
    ).toBe(true);
  });

  it("mirrors preservedLegacy exemption for unsplit legacy names without deadlocking on other required name fields", () => {
    const policyWithAltRequired: NameFieldStates = {
      firstName: "required",
      lastName: "optional",
      preferredName: "optional",
      alternativeNames: "required",
    };
    const legacyContext = {
      missing: ["name"] as const,
      nameFieldPolicy: policyWithAltRequired,
      originalNames: baseDraft.names,
      legacyName: "Alice Chen",
      currentSchoolYear: "26-27",
      offeredGrades: [9, 10, 11, 12],
    };

    // Still missing required alternativeNames
    expect(isProfileCompletionFieldReady("name", baseDraft, legacyContext)).toBe(
      false,
    );
    expect(isProfileCompletionDraftReady(baseDraft, legacyContext)).toBe(false);

    // Filling alternativeNames while preserving unsplit legacyName satisfies "name"
    const withAlternativeNames: ProfileCompletionDraft = {
      ...baseDraft,
      names: { ...baseDraft.names, alternativeNames: "陈爱丽" },
    };
    expect(
      isProfileCompletionFieldReady("name", withAlternativeNames, legacyContext),
    ).toBe(true);
    expect(
      isProfileCompletionDraftReady(withAlternativeNames, legacyContext),
    ).toBe(true);

    // Typing a structured Latin part opts out of preservedLegacy so firstName is required again
    expect(
      isProfileCompletionFieldReady(
        "name",
        {
          ...baseDraft,
          names: {
            firstName: "",
            lastName: "Chen",
            preferredName: "",
            alternativeNames: "陈爱丽",
          },
        },
        legacyContext,
      ),
    ).toBe(false);

    // Without legacyName, blank firstName is still rejected
    expect(
      isProfileCompletionFieldReady("name", withAlternativeNames, {
        ...legacyContext,
        legacyName: null,
      }),
    ).toBe(false);

    // Clearing a previously structured firstName cannot fall back to preservedLegacy
    expect(
      isProfileCompletionFieldReady("name", withAlternativeNames, {
        ...legacyContext,
        originalNames: { ...baseDraft.names, firstName: "Alice" },
      }),
    ).toBe(false);
  });
});

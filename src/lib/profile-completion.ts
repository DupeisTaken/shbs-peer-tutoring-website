import { z } from "zod";
import { accountUsernameSchema } from "./username";
import {
  hasVisibleNameFields,
  missingPersonNames,
  type NameFieldStates,
} from "./name-field-policy";
import { isLatinPrimaryName } from "./profile-policy";
import type { PersonNameDraft } from "./person-name";
import type { AcademicSummary } from "./academics";

export const REQUIRED_PROFILE_FIELDS = [
  "username",
  "name",
  "academics",
  "availability",
  "preferredSessions",
] as const;

export type RequiredProfileField = (typeof REQUIRED_PROFILE_FIELDS)[number];

export const completionAcademicStatusSchema = z.enum([
  "REPORTED",
  "GRADUATED",
  "NOT_APPLICABLE",
]);

export type CompletionAcademicStatus = z.infer<
  typeof completionAcademicStatusSchema
>;

/** Transactional payload submitted from the mandatory profile-completion popup.
 * Every field carries the same validation and optimistic-concurrency guards as its owning editor. */
export const completeRequiredProfileInput = z
  .object({
    username: accountUsernameSchema.optional(),
    name: z
      .object({
        firstName: z.string().trim().max(100),
        lastName: z.string().trim().max(100),
        preferredName: z.string().trim().max(100).nullable().optional(),
        alternativeNames: z.string().trim().max(200).nullable().optional(),
      })
      .strict()
      .optional(),
    academics: z
      .object({
        status: completionAcademicStatusSchema,
        gradeLevel: z.number().int().min(1).max(12).nullable(),
        expectedSchoolYear: z.string().nullable().optional(),
      })
      .strict()
      .superRefine((value, ctx) => {
        if (value.status === "REPORTED" && value.gradeLevel === null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Select your current grade level.",
          });
        }
        if (value.status !== "REPORTED" && value.gradeLevel !== null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Only a reported grade may have a numeric grade.",
          });
        }
      })
      .optional(),
    availability: z
      .object({
        slotIds: z.array(z.string().min(1)).max(200),
      })
      .strict()
      .optional(),
    preferredSessions: z.number().int().min(0).max(4).optional(),
    expectedProfileVersion: z.number().int().nonnegative(),
    expectedWorkloadVersion: z
      .number()
      .int()
      .nonnegative()
      .max(2147483647)
      .optional(),
  })
  .strict();

export type CompleteRequiredProfileInput = z.infer<
  typeof completeRequiredProfileInput
>;

export type ProfileCompletionEvaluationInput = {
  role: string;
  username: string | null | undefined;
  names: PersonNameDraft;
  legacyName?: string | null;
  nameFieldPolicy: NameFieldStates;
  academic: AcademicSummary;
  currentSchoolYear: string | null;
  isActiveTutor: boolean;
  activeTimeSlotCount: number;
  selectedActiveSlotCount: number;
  preferredAssignedBlocks: number | null;
  workloadPreferenceVersion?: number;
};

function isPreservedLegacyName(
  names: PersonNameDraft,
  legacyName?: string | null,
  originalNames?: PersonNameDraft,
): boolean {
  return (
    Boolean(legacyName?.trim()) &&
    !names.firstName.trim() &&
    !names.lastName.trim() &&
    !names.preferredName.trim() &&
    (!originalNames ||
      (!originalNames.firstName.trim() &&
        !originalNames.lastName.trim() &&
        !originalNames.preferredName.trim()))
  );
}

/** Compute which required profile fields are still missing for a signed-in account.
 * Viewers sign in by email without usernames or school grades; tutor-only requirements
 * apply strictly to active, non-revoked participating tutors. */
export function computeMissingProfileFields(
  input: ProfileCompletionEvaluationInput,
): RequiredProfileField[] {
  const missing: RequiredProfileField[] = [];
  const isViewer = input.role === "VIEWER";

  if (!isViewer && !input.username?.trim()) {
    missing.push("username");
  }

  if (hasVisibleNameFields(input.nameFieldPolicy)) {
    const preservedLegacy = isPreservedLegacyName(
      input.names,
      input.legacyName,
    );
    const missingNames = missingPersonNames(
      input.names,
      input.nameFieldPolicy,
    ).filter((key) => !(preservedLegacy && key === "firstName"));
    if (missingNames.length > 0) {
      missing.push("name");
    }
  }

  if (
    !isViewer &&
    input.currentSchoolYear !== null &&
    (input.academic.status === "UNKNOWN" || input.academic.needsConfirmation)
  ) {
    missing.push("academics");
  }

  if (input.isActiveTutor) {
    if (input.activeTimeSlotCount > 0 && input.selectedActiveSlotCount === 0) {
      missing.push("availability");
    }
    if (
      input.preferredAssignedBlocks === null ||
      input.workloadPreferenceVersion === 0
    ) {
      missing.push("preferredSessions");
    }
  }

  return missing;
}

export type ProfileCompletionDraft = {
  username: string;
  names: PersonNameDraft;
  academicStatus: CompletionAcademicStatus;
  gradeLevel: number | null;
  slotIds: string[];
  preferredSessions: number | null;
};

export type ProfileCompletionDraftContext = {
  missing: readonly RequiredProfileField[];
  nameFieldPolicy: NameFieldStates;
  originalNames: PersonNameDraft;
  legacyName?: string | null;
  currentSchoolYear: string | null;
  offeredGrades: readonly number[];
};

export function isProfileCompletionFieldReady(
  field: RequiredProfileField,
  draft: ProfileCompletionDraft,
  context: Omit<ProfileCompletionDraftContext, "missing">,
): boolean {
  switch (field) {
    case "username":
      return accountUsernameSchema.safeParse(draft.username).success;
    case "name": {
      const preservedLegacy = isPreservedLegacyName(
        draft.names,
        context.legacyName,
        context.originalNames,
      );
      if (
        missingPersonNames(draft.names, context.nameFieldPolicy).some(
          (key) => !(preservedLegacy && key === "firstName"),
        )
      ) {
        return false;
      }
      for (const key of ["firstName", "lastName", "preferredName"] as const) {
        if (context.nameFieldPolicy[key] === "hidden") continue;
        const value = draft.names[key].trim();
        if (
          value &&
          value !== context.originalNames[key].trim() &&
          !isLatinPrimaryName(value)
        ) {
          return false;
        }
      }
      return true;
    }
    case "academics":
      if (
        draft.academicStatus === "GRADUATED" ||
        draft.academicStatus === "NOT_APPLICABLE"
      ) {
        return true;
      }
      return (
        context.currentSchoolYear !== null &&
        draft.gradeLevel !== null &&
        context.offeredGrades.includes(draft.gradeLevel)
      );
    case "availability":
      return draft.slotIds.length > 0;
    case "preferredSessions":
      return (
        draft.preferredSessions !== null &&
        Number.isInteger(draft.preferredSessions) &&
        draft.preferredSessions >= 0 &&
        draft.preferredSessions <= 4
      );
  }
}

export function isProfileCompletionDraftReady(
  draft: ProfileCompletionDraft,
  context: ProfileCompletionDraftContext,
): boolean {
  return (
    context.missing.length > 0 &&
    context.missing.every((field) =>
      isProfileCompletionFieldReady(field, draft, context),
    )
  );
}

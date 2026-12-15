import { z } from "zod";
import { optionalPersonNameFields } from "./person-name";
import { preferredLatinNameSchema } from "./username";

// Shared intake schemas have no server orchestration imports, avoiding invitation/editor cycles.
export const surveyInput = z.object({
  // Optional for retained intents; fresh public submissions require this fence.
  expectedTermId: z.string().min(1).optional(),
  ...optionalPersonNameFields,
  englishName: z.string().trim().max(200),
  preferredLatinName: preferredLatinNameSchema,
  email: z
    .string()
    .trim()
    .email()
    .max(254)
    .transform((v) => v.toLowerCase()),
  phone: z.string().trim().max(40).optional(),
  preferredContact: z.string().trim().max(200).default(""),
  gradeLevel: z.string().trim().max(40).optional(),
  firstChoiceId: z.string().min(1),
  secondChoiceId: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  slotIds: z.array(z.string().min(1)).max(100).default([]),
  signatureName: z.string().trim().max(120).default(""),
  agreed: z.literal(true),
  policyRevision: z.string().min(1),
});
export const signedInSurveyAnswersInput = z.object({
  expectedTermId: z.string().min(1),
  phone: z.string().trim().max(40).optional(),
  preferredContact: z.string().trim().max(200).default(""),
  gradeLevel: z.string().trim().max(40).optional(),
  firstChoiceId: z.string().min(1),
  secondChoiceId: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((value) => (value === "" ? undefined : value)),
  slotIds: z.array(z.string().min(1)).max(100).default([]),
  signatureName: z.string().trim().max(120).default(""),
  agreed: z.literal(true),
  policyRevision: z.string().min(1),
});

export const surveyToken = z.string().regex(/^[a-f0-9]{64}$/);

export const INSUFFICIENT_AVAILABILITY_SLOTS_ERROR =
  "Choose at least as many available time slots as requested subjects.";
export const REOPEN_INSUFFICIENT_AVAILABILITY_SLOTS_ERROR =
  "Add at least as many available time slots as requested subjects before reopening this subject.";

/**
 * Count distinct active (non-dropped) subjects requested by a tutee.
 */
export function demandedTuteeSubjectCount(
  choiceIds: readonly (string | null | undefined)[],
  droppedSubjectIds: readonly string[] = [],
): number {
  const dropped = new Set(
    droppedSubjectIds
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
  const distinct = new Set<string>();
  for (const id of choiceIds) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (!trimmed || dropped.has(trimmed)) continue;
    distinct.add(trimmed);
  }
  return distinct.size;
}

/**
 * Minimum number of distinct active availability time slots expected when
 * availability is required. Each requested subject represents a weekly tutoring
 * session, so requesting N >= 2 active subjects requires at least N time slots.
 */
export function minimumTuteeAvailabilitySlots(
  choiceIds: readonly (string | null | undefined)[],
  droppedSubjectIds: readonly string[] = [],
): number {
  return Math.max(1, demandedTuteeSubjectCount(choiceIds, droppedSubjectIds));
}

/**
 * Check whether the selected distinct availability slots satisfy the subject
 * session-count requirement.
 */
export function hasEnoughTuteeAvailabilitySlots(
  slotIds: readonly string[],
  choiceIds: readonly (string | null | undefined)[],
  options: {
    availabilityRequired?: boolean;
    droppedSubjectIds?: readonly string[];
  } = {},
): boolean {
  const { availabilityRequired = true, droppedSubjectIds = [] } = options;
  if (!availabilityRequired) return true;
  const required = minimumTuteeAvailabilitySlots(choiceIds, droppedSubjectIds);
  const distinctSlots = new Set<string>();
  for (const id of slotIds) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (trimmed) distinctSlots.add(trimmed);
  }
  return distinctSlots.size >= required;
}

import { z } from "zod";
import type { PolicySlug } from "./policy-evidence";

/** Canonical policy slugs supported by consent and handbook publication. */
export const POLICY_SLUGS = [
  "tutee-policy",
  "tutor-policy",
] as const satisfies readonly PolicySlug[];

export const policySlugSchema = z.enum(POLICY_SLUGS);

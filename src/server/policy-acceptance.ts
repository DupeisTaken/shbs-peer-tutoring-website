import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { isLocale } from "~/i18n/config";
import {
  CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
  type PolicySlug,
} from "~/lib/policy-evidence";
import { accountHistoryIds, accountRetirementChain } from "./account-history";
import { lockEntity, type TransactionDb } from "~/server/transactions";

/** Canonical policy slugs supported by consent and handbook publication. */
export const POLICY_SLUGS = [
  "tutee-policy",
  "tutor-policy",
] as const satisfies readonly PolicySlug[];

export const policySlugSchema = z.enum(POLICY_SLUGS);

/** Bounded Markdown length: ~5x the bundled handbooks while rejecting unbounded payloads. */
export const MAX_POLICY_BODY_LENGTH = 100_000;

/** Reject empty or whitespace-only policy text without altering valid Markdown indentation/newlines. */
export const policyBodySchema = z
  .string()
  .min(1)
  .max(MAX_POLICY_BODY_LENGTH)
  .refine((value) => value.trim().length > 0, {
    message: "Policy body cannot be empty.",
  });

export function policyLockKey(slug: PolicySlug): `policy:${PolicySlug}` {
  return `policy:${slug}`;
}

/** Serialize policy publication/deletion against consent checks and acceptances for one slug. */
export async function lockPolicy(
  tx: TransactionDb,
  slug: PolicySlug,
): Promise<void> {
  await lockEntity(tx, policyLockKey(slug));
}

/** A revision hashes every published locale belonging to a built-in or existing custom language,
 * so a changed translation also requires consent while orphaned custom-locale rows never linger.
 * Acceptance stores the exact snapshot rather than relying on mutable editor rows. */
export async function publishedPolicy(tx: TransactionDb, slug: string) {
  const rawDocuments = await tx.policyDocument.findMany({
    where: { slug },
    orderBy: { locale: "asc" },
    select: { locale: true, title: true, body: true, version: true },
  });
  const customLocales = rawDocuments
    .map((d) => d.locale)
    .filter((locale) => !isLocale(locale));
  let documents = rawDocuments;
  if (customLocales.length > 0) {
    const existingLanguages = await tx.language.findMany({
      where: { code: { in: customLocales } },
      select: { code: true },
    });
    const activeCustomCodes = new Set(existingLanguages.map((l) => l.code));
    documents = rawDocuments.filter(
      (d) => isLocale(d.locale) || activeCustomCodes.has(d.locale),
    );
  }
  if (!documents.some((d) => d.locale === "en" && d.body.trim())) return null;
  const revision = createHash("sha256")
    .update(JSON.stringify(documents))
    .digest("hex");
  return { slug, revision, documents };
}

/** Participation fails closed; read-only setup checks use publishedPolicy instead. */
export async function currentPolicy(tx: TransactionDb, slug: string) {
  const policy = await publishedPolicy(tx, slug);
  if (!policy)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The team must publish the policy before participation opens.",
    });
  return policy;
}
export async function requirePolicy(
  tx: TransactionDb,
  userId: string,
  slug: string,
  options?: { message?: string },
) {
  const policy = await currentPolicy(tx, slug);
  const accepted = await findAccountPolicy(tx, userId, slug, policy.revision);
  if (!accepted)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: options?.message ?? CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    });
}

/** Historical display is not consent. Only signatures still owned by this reader
 * and originating in its credential-retirement chain can authorize participation.
 * A corrected outside source requires fresh acceptance by its new reader. */
export async function accountPolicyIds(tx: TransactionDb, userId: string) {
  const sources = await accountHistoryIds(tx, userId);
  const eligible: string[] = [];
  for (const source of sources) {
    const chain = await accountRetirementChain(tx, source);
    if (chain[chain.length - 1] === userId) eligible.push(source);
  }
  return eligible;
}

/** Resolve valid consent without rewriting its original author or signature. */
export async function findAccountPolicy(tx: TransactionDb, userId: string, slug: string, revision?: string) {
  return tx.policyAcceptance.findFirst({ where: { userId: { in: await accountPolicyIds(tx, userId) }, slug, ...(revision ? { revision } : {}) }, orderBy: { acceptedAt: "desc" } });
}

/** A missing publication is expected during initial setup, not a failed network read. */
export async function publicSignupPolicy(
  tx: TransactionDb,
  slug: string,
  locale?: string,
) {
  const policy = await publishedPolicy(tx, slug);
  if (!policy) return null;
  const english = policy.documents.find((d) => d.locale === "en")!;
  const document =
    policy.documents.find((d) => d.locale === locale && d.body.trim()) ??
    english;
  return { ...document, revision: policy.revision };
}

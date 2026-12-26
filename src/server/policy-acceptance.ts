import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { isLocale } from "~/i18n/config";
import { POLICY_SLUGS, policySlugSchema } from "~/lib/domain-schemas";
import {
  CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
  type PolicySlug,
} from "~/lib/policy-evidence";
import { accountHistoryIds, accountRetirementChain } from "./account-history";
import { lockEntity, type TransactionDb } from "~/server/transactions";

export { POLICY_SLUGS, policySlugSchema };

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
  const accepted = await hasAccountPolicy(tx, userId, slug, policy.revision);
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
  if (sources.length <= 1) {
    // `accountHistoryIds` already verified `userId` is live (mergedIntoId: null,
    // recoveryVoidedAt: null), so its self-retirement chain is trivially [userId].
    return sources;
  }
  const retiredSources = sources.slice(1);
  if (typeof tx.$queryRaw !== "function") {
    const eligible = [sources[0]!];
    for (const source of retiredSources) {
      const chain = await accountRetirementChain(tx, source);
      if (chain[chain.length - 1] === userId) eligible.push(source);
    }
    return eligible;
  }
  const walks = await tx.$queryRaw<
    Array<{
      origin: string;
      terminalId: string | null;
      hasCycle: boolean;
      missingTarget: boolean;
    }>
  >`
    WITH RECURSIVE walk AS (
      SELECT
        u.id AS origin,
        u.id AS current_id,
        u."mergedIntoId" AS next_id,
        ARRAY[u.id]::text[] AS path,
        FALSE AS has_cycle,
        FALSE AS missing_target
      FROM "User" u
      WHERE u.id = ANY(${retiredSources}::text[])
      UNION ALL
      SELECT
        w.origin,
        next_u.id AS current_id,
        next_u."mergedIntoId" AS next_id,
        CASE
          WHEN next_u.id IS NULL THEN w.path
          ELSE w.path || next_u.id
        END AS path,
        CASE
          WHEN next_u.id IS NOT NULL AND next_u.id = ANY(w.path) THEN TRUE
          ELSE FALSE
        END AS has_cycle,
        CASE
          WHEN next_u.id IS NULL THEN TRUE
          ELSE FALSE
        END AS missing_target
      FROM walk w
      LEFT JOIN "User" next_u
        ON next_u.id = w.next_id
      WHERE w.next_id IS NOT NULL
        AND NOT w.has_cycle
        AND NOT w.missing_target
    )
    SELECT
      w.origin,
      w.current_id AS "terminalId",
      w.has_cycle AS "hasCycle",
      w.missing_target AS "missingTarget"
    FROM walk w
    WHERE w.next_id IS NULL
       OR w.has_cycle
       OR w.missing_target
  `;
  const walkByOrigin = new Map(walks.map((row) => [row.origin, row]));
  const eligible = [sources[0]!];
  for (const source of retiredSources) {
    const walk = walkByOrigin.get(source);
    if (!walk || walk.missingTarget) {
      throw new Error("Retirement target user not found.");
    }
    if (walk.hasCycle) {
      throw new Error("Invalid account retirement cycle.");
    }
    if (walk.terminalId === userId) {
      eligible.push(source);
    }
  }
  return eligible;
}

/** Batch-load published policies for multiple slugs with identical hashing and
 * custom-language filtering semantics to `publishedPolicy` (always live DB reads). */
export async function publishedPoliciesBatch(
  tx: TransactionDb,
  slugs: readonly string[],
) {
  const uniqueSlugs = [...new Set(slugs)];
  const result = new Map<
    string,
    {
      slug: string;
      revision: string;
      documents: Array<{
        locale: string;
        title: string;
        body: string;
        version: string | null;
      }>;
    } | null
  >();
  if (uniqueSlugs.length === 0) return result;
  if (uniqueSlugs.length === 1) {
    result.set(uniqueSlugs[0]!, await publishedPolicy(tx, uniqueSlugs[0]!));
    return result;
  }
  const rawDocuments = await tx.policyDocument.findMany({
    where: { slug: { in: uniqueSlugs } },
    orderBy: { locale: "asc" },
    select: {
      slug: true,
      locale: true,
      title: true,
      body: true,
      version: true,
    },
  });
  const customLocales = [
    ...new Set(
      rawDocuments
        .map((d) => d.locale)
        .filter((locale) => !isLocale(locale)),
    ),
  ];
  let activeCustomCodes: Set<string> | null = null;
  if (customLocales.length > 0) {
    const existingLanguages = await tx.language.findMany({
      where: { code: { in: customLocales } },
      select: { code: true },
    });
    activeCustomCodes = new Set(existingLanguages.map((l) => l.code));
  }
  const bySlug = new Map<
    string,
    Array<{
      locale: string;
      title: string;
      body: string;
      version: string | null;
    }>
  >();
  for (const doc of rawDocuments) {
    if (!isLocale(doc.locale) && !activeCustomCodes?.has(doc.locale)) continue;
    let bucket = bySlug.get(doc.slug);
    if (!bucket) {
      bucket = [];
      bySlug.set(doc.slug, bucket);
    }
    bucket.push({
      locale: doc.locale,
      title: doc.title,
      body: doc.body,
      version: doc.version,
    });
  }
  for (const slug of uniqueSlugs) {
    const documents = bySlug.get(slug) ?? [];
    if (!documents.some((d) => d.locale === "en" && d.body.trim())) {
      result.set(slug, null);
      continue;
    }
    const revision = createHash("sha256")
      .update(JSON.stringify(documents))
      .digest("hex");
    result.set(slug, { slug, revision, documents });
  }
  return result;
}

/** Resolve valid consent without rewriting its original author or signature.
 * Returns the full immutable acceptance record (including signature & snapshot). */
export async function findAccountPolicy(
  tx: TransactionDb,
  userId: string,
  slug: string,
  revision?: string,
  policyUserIds?: readonly string[],
) {
  const userIds = policyUserIds ?? (await accountPolicyIds(tx, userId));
  if (userIds.length === 0) return null;
  return tx.policyAcceptance.findFirst({
    where: {
      userId: { in: [...userIds] },
      slug,
      ...(revision ? { revision } : {}),
    },
    orderBy: { acceptedAt: "desc" },
  });
}

/** Narrow consent lookup selecting only identity/timestamp columns (omitting
 * multi-10 KB JSON `snapshot` payloads) for hot eligibility and UI checks. */
export async function hasAccountPolicy(
  tx: TransactionDb,
  userId: string,
  slug: string,
  revision?: string,
  policyUserIds?: readonly string[],
) {
  const userIds = policyUserIds ?? (await accountPolicyIds(tx, userId));
  if (userIds.length === 0) return null;
  return tx.policyAcceptance.findFirst({
    where: {
      userId: { in: [...userIds] },
      slug,
      ...(revision ? { revision } : {}),
    },
    orderBy: { acceptedAt: "desc" },
    select: { id: true, slug: true, revision: true, acceptedAt: true },
  });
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

import { expect, it, vi } from "vitest";
import type { TransactionDb } from "./transactions";
import {
  MAX_POLICY_BODY_LENGTH,
  POLICY_SLUGS,
  currentPolicy,
  lockPolicy,
  policyBodySchema,
  policyLockKey,
  policySlugSchema,
  publicSignupPolicy,
  publishedPolicy,
  requirePolicy,
} from "./policy-acceptance";
const client = (findMany: unknown) =>
  ({ policyDocument: { findMany } }) as TransactionDb;
it.each([
  { documents: [] },
  { documents: [{ locale: "en", body: " ", title: "Draft", version: 1 }] },
])("reports unpublished policy as setup state", async ({ documents }) => {
  expect(
    await publicSignupPolicy(
      client(vi.fn().mockResolvedValue(documents)),
      "tutee-policy",
      "en",
    ),
  ).toBeNull();
});
it("falls back to published English and preserves the acceptance revision", async () => {
  const documents = [
    { locale: "en", body: "Reviewed policy", title: "Policy", version: 1 },
  ];
  expect(
    await publicSignupPolicy(
      client(vi.fn().mockResolvedValue(documents)),
      "tutor-policy",
      "zh",
    ),
  ).toMatchObject({ ...documents[0], revision: expect.any(String) as unknown });
});
it("does not disguise real database failures as missing configuration", async () => {
  await expect(
    publicSignupPolicy(
      client(vi.fn().mockRejectedValue(new Error("offline"))),
      "tutor-policy",
    ),
  ).rejects.toThrow("offline");
});

it.each([
  { documents: [] },
  { documents: [{ locale: "en", body: " ", title: "Draft", version: "1" }] },
])(
  "rejects participation without non-empty English publication",
  async ({ documents }) => {
    const db = client(vi.fn().mockResolvedValue(documents));
    await expect(currentPolicy(db, "tutee-policy")).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(
      requirePolicy(db, "user", "tutee-policy"),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  },
);

it("validates policy slugs, rejects blank or oversized bodies, and preserves Markdown whitespace", () => {
  expect(POLICY_SLUGS).toEqual(["tutee-policy", "tutor-policy"]);
  expect(policySlugSchema.safeParse("tutee-policy").success).toBe(true);
  expect(policySlugSchema.safeParse("tutor-policy").success).toBe(true);
  expect(policySlugSchema.safeParse("custom-policy").success).toBe(false);
  expect(policySlugSchema.safeParse("").success).toBe(false);

  expect(policyBodySchema.safeParse("").success).toBe(false);
  expect(policyBodySchema.safeParse("   \n\t  ").success).toBe(false);
  expect(
    policyBodySchema.safeParse("a".repeat(MAX_POLICY_BODY_LENGTH + 1)).success,
  ).toBe(false);

  const indentedMarkdown = "    code block\n\nTrailing line\n";
  expect(policyBodySchema.parse(indentedMarkdown)).toBe(indentedMarkdown);
  expect(
    policyBodySchema.safeParse("a".repeat(MAX_POLICY_BODY_LENGTH)).success,
  ).toBe(true);
});

it("acquires the canonical slug-scoped advisory lock in lockPolicy", async () => {
  const executeRaw = vi.fn().mockResolvedValue(1);
  const tx = { $executeRaw: executeRaw } as unknown as TransactionDb;
  expect(policyLockKey("tutee-policy")).toBe("policy:tutee-policy");
  expect(policyLockKey("tutor-policy")).toBe("policy:tutor-policy");
  await lockPolicy(tx, "tutor-policy");
  expect(executeRaw).toHaveBeenCalledOnce();
  expect(executeRaw.mock.calls[0]?.[1]).toBe("policy:tutor-policy");
});

it("defaults requirePolicy to the self-directed message and supports custom third-party messages", async () => {
  const tx = {
    policyDocument: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { locale: "en", body: "Published policy", title: "Policy", version: "1" },
        ]),
    },
    accountHistoryLink: { findMany: vi.fn().mockResolvedValue([]) },
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    policyAcceptance: { findFirst: vi.fn().mockResolvedValue(null) },
  } as unknown as TransactionDb;

  await expect(requirePolicy(tx, "user-1", "tutee-policy")).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "Read and accept the current policy before participating.",
  });

  await expect(
    requirePolicy(tx, "user-1", "tutee-policy", {
      message:
        "Every participating tutee must read and accept the current tutee policy before formal scheduling.",
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message:
      "Every participating tutee must read and accept the current tutee policy before formal scheduling.",
  });
});

it("publishedPolicy excludes orphaned custom-locale PolicyDocument rows from consent hashes and publicSignupPolicy (#1261)", async () => {
  const enDoc = {
    locale: "en",
    title: "Policy EN",
    body: "Published English policy",
    version: "1",
  };
  const activeCustomDoc = {
    locale: "pt-br",
    title: "Política PT",
    body: "Política publicada",
    version: "1",
  };
  const orphanedCustomDoc = {
    locale: "zz",
    title: "Orphaned ZZ",
    body: "Deleted language body",
    version: "1",
  };

  const builtinLanguageLookup = vi.fn();
  const builtinOnly = await publishedPolicy(
    {
      policyDocument: { findMany: vi.fn().mockResolvedValue([enDoc]) },
      language: { findMany: builtinLanguageLookup },
    } as unknown as TransactionDb,
    "tutee-policy",
  );
  // Built-in-only policy documents never issue an extra Language table query.
  expect(builtinLanguageLookup).not.toHaveBeenCalled();

  const withOrphanOnly = await publishedPolicy(
    {
      policyDocument: {
        findMany: vi.fn().mockResolvedValue([enDoc, orphanedCustomDoc]),
      },
      language: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as TransactionDb,
    "tutee-policy",
  );
  expect(withOrphanOnly?.documents).toEqual([enDoc]);
  expect(withOrphanOnly?.revision).toBe(builtinOnly?.revision);

  const withActiveAndOrphan = await publishedPolicy(
    {
      policyDocument: {
        findMany: vi
          .fn()
          .mockResolvedValue([enDoc, activeCustomDoc, orphanedCustomDoc]),
      },
      language: {
        findMany: vi.fn().mockResolvedValue([{ code: "pt-br" }]),
      },
    } as unknown as TransactionDb,
    "tutee-policy",
  );
  expect(withActiveAndOrphan?.documents).toEqual([enDoc, activeCustomDoc]);
  expect(withActiveAndOrphan?.revision).not.toBe(builtinOnly?.revision);

  // Requesting the orphaned locale on publicSignupPolicy falls back to English.
  const signupDoc = await publicSignupPolicy(
    {
      policyDocument: {
        findMany: vi.fn().mockResolvedValue([enDoc, orphanedCustomDoc]),
      },
      language: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as TransactionDb,
    "tutee-policy",
    "zz",
  );
  expect(signupDoc).toMatchObject({
    locale: "en",
    title: "Policy EN",
    revision: builtinOnly?.revision,
  });
});

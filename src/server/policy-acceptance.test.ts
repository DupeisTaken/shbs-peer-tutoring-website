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

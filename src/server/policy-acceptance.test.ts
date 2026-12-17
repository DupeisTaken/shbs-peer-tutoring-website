import { describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "./db";
import type { DomainDb, TransactionDb } from "./transactions";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

import { applicablePolicySlugs } from "~/lib/policy-evidence";
import { createCaller } from "./api/root";
import { studentPolicyStatus } from "./student-workflow";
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

describe("Issue #1300: tutorAccessRevoked omits tutor-policy in studentPolicyStatus and student.acceptanceRecords", () => {
  const publishedDocs: Record<
    "tutee-policy" | "tutor-policy",
    { locale: string; body: string; title: string; version: string }[]
  > = {
    "tutee-policy": [
      {
        locale: "en",
        body: "Published tutee policy v2",
        title: "Tutee Policy",
        version: "2",
      },
    ],
    "tutor-policy": [
      {
        locale: "en",
        body: "Published tutor policy v3",
        title: "Tutor Policy",
        version: "3",
      },
    ],
  };

  function statusDb(options: {
    user: {
      studentId: string | null;
      tutorId: string | null;
      tutorAccessRevoked: boolean;
      tuteeMember: boolean;
      role?: string;
    };
    acceptedSlugs?: ("tutee-policy" | "tutor-policy")[];
    docs?: Partial<typeof publishedDocs>;
  }) {
    const accepted = new Set(options.acceptedSlugs ?? []);
    const docs = { ...publishedDocs, ...options.docs };
    return {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          role: options.user.role ?? "TUTOR",
          studentId: options.user.studentId,
          tutorId: options.user.tutorId,
          tutorAccessRevoked: options.user.tutorAccessRevoked,
          tuteeMember: options.user.tuteeMember,
          suspendedAt: null,
          emailVerifiedAt: new Date("2026-09-01T00:00:00.000Z"),
          mustChangePassword: false,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          historyAccessRevision: 1,
          schoolDeparture: null,
        }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({ mergedIntoId: null }),
      },
      policyDocument: {
        findMany: vi
          .fn()
          .mockImplementation(({ where }: { where: { slug: "tutee-policy" | "tutor-policy" } }) =>
            Promise.resolve(docs[where.slug] ?? []),
          ),
      },
      accountHistoryLink: { findMany: vi.fn().mockResolvedValue([]) },
      retiredHistoryOwnership: { findMany: vi.fn().mockResolvedValue([]) },
      policyAcceptance: {
        findFirst: vi
          .fn()
          .mockImplementation(({ where }: { where: { slug: "tutee-policy" | "tutor-policy" } }) =>
            Promise.resolve(
              accepted.has(where.slug)
                ? { id: `acc-${where.slug}`, acceptedAt: new Date("2026-09-02T00:00:00.000Z") }
                : null,
            ),
          ),
      },
    } as unknown as DomainDb;
  }

  it("omits tutor-policy in applicablePolicySlugs when tutorAccessRevoked is true while keeping tutee-policy", () => {
    expect(
      applicablePolicySlugs({
        studentId: null,
        tutorId: "tutor-1",
        tuteeMember: false,
        tutorAccessRevoked: true,
      }),
    ).toEqual([]);
    expect(
      applicablePolicySlugs({
        studentId: "student-1",
        tutorId: "tutor-1",
        tuteeMember: true,
        tutorAccessRevoked: true,
      }),
    ).toEqual(["tutee-policy"]);
    expect(
      applicablePolicySlugs({
        studentId: null,
        tutorId: "tutor-1",
        tuteeMember: true,
        tutorAccessRevoked: true,
      }),
    ).toEqual(["tutee-policy"]);
    expect(
      applicablePolicySlugs({
        studentId: null,
        tutorId: "tutor-1",
        tuteeMember: false,
        tutorAccessRevoked: false,
      }),
    ).toEqual(["tutor-policy"]);
    expect(
      applicablePolicySlugs({
        studentId: "student-1",
        tutorId: "tutor-1",
        tuteeMember: true,
        tutorAccessRevoked: null,
      }),
    ).toEqual(["tutee-policy", "tutor-policy"]);
  });

  it("returns null from studentPolicyStatus for a tutor-only revoked account even when a newer tutor-policy revision is published or missing", async () => {
    const published = statusDb({
      user: {
        studentId: null,
        tutorId: "tutor-revoked",
        tutorAccessRevoked: true,
        tuteeMember: false,
      },
      acceptedSlugs: [],
    });
    expect(await studentPolicyStatus(published, "user-revoked")).toBeNull();

    const unpublished = statusDb({
      user: {
        studentId: null,
        tutorId: "tutor-revoked",
        tutorAccessRevoked: true,
        tuteeMember: false,
      },
      docs: { "tutor-policy": [] },
    });
    expect(await studentPolicyStatus(unpublished, "user-revoked")).toBeNull();
  });

  it("prompts dual tutor+tutee accounts with revoked tutor access only for tutee-policy and never tutor-policy", async () => {
    const tuteeCurrent = statusDb({
      user: {
        studentId: "student-1",
        tutorId: "tutor-1",
        tutorAccessRevoked: true,
        tuteeMember: true,
      },
      acceptedSlugs: ["tutee-policy"],
    });
    expect(await studentPolicyStatus(tuteeCurrent, "user-dual")).toBeNull();

    const tuteePending = statusDb({
      user: {
        studentId: "student-1",
        tutorId: "tutor-1",
        tutorAccessRevoked: true,
        tuteeMember: true,
      },
      acceptedSlugs: [],
    });
    expect(await studentPolicyStatus(tuteePending, "user-dual")).toMatchObject({
      state: "review",
      slug: "tutee-policy",
    });

    const activeTutor = statusDb({
      user: {
        studentId: null,
        tutorId: "tutor-1",
        tutorAccessRevoked: false,
        tuteeMember: false,
      },
      acceptedSlugs: [],
    });
    expect(await studentPolicyStatus(activeTutor, "user-active")).toMatchObject({
      state: "review",
      slug: "tutor-policy",
    });
  });

  it("omits tutor-policy in student.acceptanceRecords for tutor-revoked accounts while preserving historical acceptance rows", async () => {
    const adminId = "c000000000000000000009001";
    const targetId = "c000000000000000000009002";
    const historicalRows = [
      {
        id: "hist-1",
        slug: "tutor-policy",
        signature: "Former Tutor",
        revision: "rev-old",
        acceptedAt: new Date("2026-08-01T00:00:00.000Z"),
        snapshot: [
          {
            locale: "en",
            title: "Tutor Policy",
            body: "Archived tutor rules",
            version: "1",
          },
        ],
      },
    ];

    const makeCaller = (targetUser: {
      studentId: string | null;
      tutorId: string | null;
      tuteeMember: boolean;
      tutorAccessRevoked: boolean;
    }) => {
      const userFindUnique = vi.fn().mockImplementation(
        ({ where }: { where: { id: string } }) => {
          if (where.id === adminId) {
            return Promise.resolve({
              id: adminId,
              role: "ADMIN",
              name: "Admin",
              username: "admin",
              email: "admin@example.test",
              tutorId: null,
              studentId: null,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              historyAccessRevision: 1,
              schoolDeparture: null,
              crewStatus: null,
              canTranslate: false,
              tutorAccessRevoked: false,
            });
          }
          return Promise.resolve(targetUser);
        },
      );
      const dbMock: Record<string, unknown> = {
        user: {
          findUnique: userFindUnique,
          findUniqueOrThrow: vi.fn().mockResolvedValue({ mergedIntoId: null }),
        },
        accountHistoryLink: { findMany: vi.fn().mockResolvedValue([]) },
        retiredHistoryOwnership: { findMany: vi.fn().mockResolvedValue([]) },
        policyAcceptance: {
          findMany: vi.fn().mockResolvedValue(historicalRows),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        policyDocument: {
          findMany: vi
            .fn()
            .mockImplementation(({ where }: { where: { slug: "tutee-policy" | "tutor-policy" } }) =>
              Promise.resolve(publishedDocs[where.slug] ?? []),
            ),
        },
      };
      dbMock.$transaction = async <T>(fn: (tx: unknown) => Promise<T>) => fn(dbMock);
      const session: Session = {
        user: { id: adminId, name: "Admin", email: "admin@example.test" },
        role: "ADMIN",
        tutorId: null,
        historyAccessRevision: 1,
        expires: "2099-01-01T00:00:00.000Z",
      };
      return {
        caller: createCaller({
          db: dbMock as unknown as typeof database,
          headers: new Headers(),
          session,
        }),
        userFindUnique,
      };
    };

    const tutorOnlyRevoked = makeCaller({
      studentId: null,
      tutorId: "tutor-1",
      tuteeMember: false,
      tutorAccessRevoked: true,
    });
    const tutorOnlyResult = await tutorOnlyRevoked.caller.student.acceptanceRecords({
      userId: targetId,
    });
    expect(tutorOnlyResult.current).toEqual([]);
    expect(tutorOnlyResult.rows).toHaveLength(1);
    expect(tutorOnlyResult.rows[0]?.slug).toBe("tutor-policy");
    expect(tutorOnlyRevoked.userFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: targetId }) as unknown,
        select: expect.objectContaining({ tutorAccessRevoked: true }) as unknown,
      }),
    );

    const dualRevoked = makeCaller({
      studentId: "student-1",
      tutorId: "tutor-1",
      tuteeMember: true,
      tutorAccessRevoked: true,
    });
    const dualResult = await dualRevoked.caller.student.acceptanceRecords({
      userId: targetId,
    });
    expect(dualResult.current.map((entry) => entry.slug)).toEqual(["tutee-policy"]);
    expect(dualResult.rows).toHaveLength(1);

    const activeTutor = makeCaller({
      studentId: null,
      tutorId: "tutor-1",
      tuteeMember: false,
      tutorAccessRevoked: false,
    });
    const activeResult = await activeTutor.caller.student.acceptanceRecords({
      userId: targetId,
    });
    expect(activeResult.current.map((entry) => entry.slug)).toEqual([
      "tutor-policy",
      "tutee-policy",
    ]);
  });
});

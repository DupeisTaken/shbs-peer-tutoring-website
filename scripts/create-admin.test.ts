/** Offline unit tests for scripts/create-admin.ts; no DB needed. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  LIVE_HEAD_WHERE,
  assertBootstrapAdminTargetUsable,
  bootstrapAdminInTransaction,
  parseBootstrapAdminEnv,
  resolveBootstrapAdminRole,
  type ExistingBootstrapUser,
} from "./create-admin";

function existingUser(
  overrides: Partial<ExistingBootstrapUser> = {},
): ExistingBootstrapUser {
  return {
    role: "TUTOR",
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    ...overrides,
  };
}

void test("LIVE_HEAD_WHERE excludes retired and recovery-voided HEAD rows", () => {
  assert.deepEqual(LIVE_HEAD_WHERE, {
    role: "HEAD",
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
});

void test("parseBootstrapAdminEnv validates required fields, password bounds, and quarter", () => {
  const parsed = parseBootstrapAdminEnv(
    {
      DATABASE_URL: "postgresql://postgres:password@localhost:5432/shbs_test",
      BOOTSTRAP_ADMIN_EMAIL: "  Head@School.Edu ",
      BOOTSTRAP_ADMIN_PASSWORD: "  valid-password-123  ",
      BOOTSTRAP_ADMIN_NAME: "  Alice Head  ",
      BOOTSTRAP_SCHOOL_YEAR: "26-27",
      BOOTSTRAP_QUARTER: "Q2",
    },
    new Date("2026-09-15T00:00:00Z"),
  );
  assert.deepEqual(parsed, {
    connectionString: "postgresql://postgres:password@localhost:5432/shbs_test",
    email: "head@school.edu",
    name: "Alice Head",
    password: "  valid-password-123  ",
    schoolYear: "26-27",
    quarter: "Q2",
  });

  assert.throws(
    () =>
      parseBootstrapAdminEnv({
        DATABASE_URL: "postgresql://localhost/db",
        BOOTSTRAP_ADMIN_EMAIL: "head@school.edu",
        BOOTSTRAP_ADMIN_PASSWORD: "short",
      }),
    /BOOTSTRAP_ADMIN_PASSWORD/,
  );
  assert.throws(
    () =>
      parseBootstrapAdminEnv({
        DATABASE_URL: "postgresql://localhost/db",
        BOOTSTRAP_ADMIN_EMAIL: "head@school.edu",
        BOOTSTRAP_ADMIN_PASSWORD: "long-enough-password",
        BOOTSTRAP_QUARTER: "Q9",
      }),
    /BOOTSTRAP_QUARTER/,
  );
});

void test("resolveBootstrapAdminRole rejects merged, recovery-voided, and suspended accounts", () => {
  assert.throws(
    () =>
      assertBootstrapAdminTargetUsable(
        existingUser({ mergedIntoId: "survivor-1" }),
      ),
    /retired login/,
  );
  assert.throws(
    () =>
      resolveBootstrapAdminRole(
        existingUser({ recoveryVoidedAt: new Date("2026-01-01T00:00:00Z") }),
        0,
      ),
    /recovery-voided/,
  );
  assert.throws(
    () =>
      resolveBootstrapAdminRole(
        existingUser({
          role: "ADMIN",
          suspendedAt: new Date("2026-02-01T00:00:00Z"),
        }),
        1,
      ),
    /suspended account/,
  );
  assert.throws(
    () =>
      resolveBootstrapAdminRole(
        existingUser({
          role: "HEAD",
          suspendedAt: new Date("2026-02-01T00:00:00Z"),
        }),
        1,
      ),
    /suspended account/,
  );
});

void test("resolveBootstrapAdminRole grants HEAD when no live HEAD exists or when repairing active HEAD", () => {
  assert.equal(resolveBootstrapAdminRole(null, 0), "HEAD");
  assert.equal(resolveBootstrapAdminRole(existingUser({ role: "TUTOR" }), 0), "HEAD");
  assert.equal(resolveBootstrapAdminRole(null, 1), "ADMIN");
  assert.equal(resolveBootstrapAdminRole(existingUser({ role: "HEAD" }), 1), "HEAD");
  assert.equal(resolveBootstrapAdminRole(existingUser({ role: "ADMIN" }), 1), "ADMIN");
});

void test("bootstrapAdminInTransaction counts only live HEADs and ignores recovery-voided/retired HEAD rows", async () => {
  const users = new Map<
    string,
    {
      id: string;
      email: string;
      name: string;
      role: string;
      mergedIntoId: string | null;
      recoveryVoidedAt: Date | null;
      suspendedAt: Date | null;
      passwordHash: string;
      mustChangePassword: boolean;
      emailVerifiedAt: Date | null;
    }
  >([
    [
      "voided-head@school.edu",
      {
        id: "u-voided-head",
        email: "voided-head@school.edu",
        name: "Old Voided Head",
        role: "HEAD",
        mergedIntoId: null,
        recoveryVoidedAt: new Date("2026-01-01T00:00:00Z"),
        suspendedAt: null,
        passwordHash: "old-hash",
        mustChangePassword: false,
        emailVerifiedAt: new Date("2025-09-01T00:00:00Z"),
      },
    ],
    [
      "merged-head@school.edu",
      {
        id: "u-merged-head",
        email: "merged-head@school.edu",
        name: "Old Merged Head",
        role: "HEAD",
        mergedIntoId: "u-survivor",
        recoveryVoidedAt: null,
        suspendedAt: null,
        passwordHash: "old-hash",
        mustChangePassword: false,
        emailVerifiedAt: new Date("2025-09-01T00:00:00Z"),
      },
    ],
  ]);

  const countQueries: unknown[] = [];
  const selectQueries: unknown[] = [];
  const updatePayloads: unknown[] = [];
  const auditRows: unknown[] = [];
  const initializedSources: Array<{ kind: "USER"; id: string }> = [];
  const fixedNow = new Date("2026-09-01T12:00:00Z");

  const tx = {
    $executeRaw: async () => 1,
    user: {
      count: async ({ where }: { where: typeof LIVE_HEAD_WHERE }) => {
        countQueries.push(where);
        let total = 0;
        for (const u of users.values()) {
          if (
            u.role === where.role &&
            u.mergedIntoId === where.mergedIntoId &&
            u.recoveryVoidedAt === where.recoveryVoidedAt
          ) {
            total++;
          }
        }
        return total;
      },
      findUnique: async ({
        where,
        select,
      }: {
        where: { email: string };
        select: {
          role: true;
          mergedIntoId: true;
          recoveryVoidedAt: true;
          suspendedAt: true;
        };
      }) => {
        selectQueries.push(select);
        const found = users.get(where.email);
        if (!found) return null;
        return {
          role: found.role,
          mergedIntoId: found.mergedIntoId,
          recoveryVoidedAt: found.recoveryVoidedAt,
          suspendedAt: found.suspendedAt,
        };
      },
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { email: string };
        update: {
          name: string;
          role: "HEAD" | "ADMIN";
          passwordHash: string;
          mustChangePassword: false;
          emailVerifiedAt: Date;
          profileVersion: { increment: 1 };
        };
        create: {
          email: string;
          name: string;
          role: "HEAD" | "ADMIN";
          passwordHash: string;
          mustChangePassword: false;
          emailVerifiedAt: Date;
        };
      }) => {
        updatePayloads.push(update);
        const current = users.get(where.email);
        if (current) {
          const next = { ...current, ...update };
          users.set(where.email, next);
          return { id: next.id, email: next.email, role: next.role };
        }
        const created = {
          id: `u-${users.size + 1}`,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          ...create,
        };
        users.set(where.email, created);
        return { id: created.id, email: created.email, role: created.role };
      },
    },
    auditLog: {
      create: async ({ data }: { data: unknown }) => {
        auditRows.push(data);
        return data;
      },
    },
  };

  const deps = {
    lockUsernameNamespace: async () => undefined,
    initializeProgram: async () => undefined,
    initializePersonSource: async (
      _tx: unknown,
      target: { kind: "USER"; id: string },
    ) => {
      initializedSources.push(target);
    },
    now: () => fixedNow,
  };

  // Creating a new admin when only recovery-voided/merged HEAD rows exist must create a live HEAD.
  const firstHead = await bootstrapAdminInTransaction(
    tx,
    {
      email: "new-head@school.edu",
      name: "New Head",
      passwordHash: "hash-1",
      schoolYear: "26-27",
      quarter: "Q1",
    },
    deps,
  );
  assert.equal(firstHead.role, "HEAD");
  assert.deepEqual(countQueries[0], LIVE_HEAD_WHERE);
  assert.deepEqual(selectQueries[0], {
    role: true,
    mergedIntoId: true,
    recoveryVoidedAt: true,
    suspendedAt: true,
  });
  assert.deepEqual(initializedSources, [{ kind: "USER", id: firstHead.id }]);
  assert.deepEqual(
    (updatePayloads[0] as Record<string, unknown>).profileVersion,
    { increment: 1 },
  );
  assert.equal(
    Object.hasOwn(updatePayloads[0] as Record<string, unknown>, "sessionVersion"),
    false,
    "create-admin must not manually increment sessionVersion (PG trigger owns it)",
  );
  assert.deepEqual(auditRows[0], {
    userId: null,
    userName: "CLI Operator",
    action: "CLI_BOOTSTRAP_ADMIN",
    entity: "User",
    entityId: firstHead.id,
    operation: "cli.createAdmin",
    details: {
      outcome: "CREATED",
      role: "HEAD",
      previousRole: null,
    },
  });
  assert.equal(
    JSON.stringify(auditRows[0]).includes("hash-1"),
    false,
    "CLI audit row must never contain password hashes or secrets",
  );

  // Re-running on an existing account records outcome UPDATED without touching sessionVersion.
  const repairedHead = await bootstrapAdminInTransaction(
    tx,
    {
      email: "new-head@school.edu",
      name: "Repaired Head",
      passwordHash: "hash-1-rotated",
      schoolYear: "26-27",
      quarter: "Q1",
    },
    deps,
  );
  assert.equal(repairedHead.id, firstHead.id);
  assert.deepEqual(auditRows[1], {
    userId: null,
    userName: "CLI Operator",
    action: "CLI_BOOTSTRAP_ADMIN",
    entity: "User",
    entityId: firstHead.id,
    operation: "cli.createAdmin",
    details: {
      outcome: "UPDATED",
      role: "HEAD",
      previousRole: "HEAD",
    },
  });

  // Creating a second admin now sees the live HEAD and assigns ADMIN.
  const secondAdmin = await bootstrapAdminInTransaction(
    tx,
    {
      email: "second@school.edu",
      name: "Second Admin",
      passwordHash: "hash-2",
      schoolYear: "26-27",
      quarter: "Q1",
    },
    deps,
  );
  assert.equal(secondAdmin.role, "ADMIN");

  // Attempting to recover onto the merged/retired HEAD fails closed without mutating it.
  await assert.rejects(
    () =>
      bootstrapAdminInTransaction(
        tx,
        {
          email: "merged-head@school.edu",
          name: "Attempted Revive Merged",
          passwordHash: "hash-merged",
          schoolYear: "26-27",
          quarter: "Q1",
        },
        deps,
      ),
    /retired login/,
  );
  assert.equal(users.get("merged-head@school.edu")?.passwordHash, "old-hash");

  // Attempting to recover onto the recovery-voided HEAD fails closed without mutating it.
  await assert.rejects(
    () =>
      bootstrapAdminInTransaction(
        tx,
        {
          email: "voided-head@school.edu",
          name: "Attempted Revive",
          passwordHash: "hash-3",
          schoolYear: "26-27",
          quarter: "Q1",
        },
        deps,
      ),
    /recovery-voided/,
  );
  assert.equal(users.get("voided-head@school.edu")?.passwordHash, "old-hash");

  // Attempting to recover onto a suspended account fails closed without leaving it locked out.
  users.set("suspended-admin@school.edu", {
    id: "u-suspended",
    email: "suspended-admin@school.edu",
    name: "Suspended Admin",
    role: "ADMIN",
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: new Date("2026-08-01T00:00:00Z"),
    passwordHash: "old-suspended-hash",
    mustChangePassword: false,
    emailVerifiedAt: new Date("2025-09-01T00:00:00Z"),
  });
  await assert.rejects(
    () =>
      bootstrapAdminInTransaction(
        tx,
        {
          email: "suspended-admin@school.edu",
          name: "Suspended Admin",
          passwordHash: "hash-4",
          schoolYear: "26-27",
          quarter: "Q1",
        },
        deps,
      ),
    /suspended account/,
  );
  assert.equal(
    users.get("suspended-admin@school.edu")?.passwordHash,
    "old-suspended-hash",
  );
});

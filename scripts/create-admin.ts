/**
 * Create or repair the first production administrator without running the demo seed.
 *
 * Required environment: DATABASE_URL, BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_PASSWORD.
 * The account becomes HEAD when no HEAD exists, otherwise ADMIN. Running it again is safe and
 * intentionally resets the named account's password, making the command useful for recovery too.
 */
import { config as loadDotenv } from "dotenv";

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "../generated/prisma";
import { utcDatabaseUrl } from "../src/server/database-url";
import { hashPassword } from "../src/server/auth/password";
import { newPasswordLengthError } from "../src/lib/password-contract";
import { initializeProgram } from "../src/server/program/bootstrap";
import { initializePersonSource } from "../src/server/person-source-initialization";
import { lockUsernameNamespace } from "../src/server/auth/username-namespace";

export const LIVE_HEAD_WHERE = {
  role: "HEAD",
  mergedIntoId: null,
  recoveryVoidedAt: null,
} as const;

export type BootstrapQuarter = "Q1" | "Q2" | "Q3" | "Q4";

export type ExistingBootstrapUser = {
  role: string;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  suspendedAt: Date | null;
};

export type BootstrapAdminInput = {
  connectionString: string;
  email: string;
  name: string;
  password: string;
  schoolYear: string;
  quarter: BootstrapQuarter;
};

export function parseBootstrapAdminEnv(
  source: Record<string, string | undefined>,
  now = new Date(),
): BootstrapAdminInput {
  const connectionString = source.DATABASE_URL;
  const email = source.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = source.BOOTSTRAP_ADMIN_PASSWORD ?? "";
  const candidateName = source.BOOTSTRAP_ADMIN_NAME?.trim();
  const name =
    candidateName && candidateName.length > 0 ? candidateName : "Program Head";

  if (!connectionString) throw new Error("DATABASE_URL is required.");
  if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
    throw new Error("BOOTSTRAP_ADMIN_EMAIL must be a valid email address.");
  }
  // Bootstrap keeps its stronger minimum, while every new credential must remain
  // usable by bounded account confirmations. Reject before hashing or connecting.
  const passwordError = newPasswordLengthError(password, 12);
  if (passwordError) {
    throw new Error(
      passwordError.replace(
        "Password must be",
        "BOOTSTRAP_ADMIN_PASSWORD must contain",
      ),
    );
  }

  const year = now.getUTCFullYear() - (now.getUTCMonth() < 7 ? 1 : 0);
  const schoolYear =
    source.BOOTSTRAP_SCHOOL_YEAR ??
    `${String(year).slice(-2)}-${String(year + 1).slice(-2)}`;
  const quarter = source.BOOTSTRAP_QUARTER ?? "Q1";
  if (!["Q1", "Q2", "Q3", "Q4"].includes(quarter)) {
    throw new Error("BOOTSTRAP_QUARTER must be Q1, Q2, Q3 or Q4.");
  }

  return {
    connectionString,
    email,
    name,
    password,
    schoolYear,
    quarter: quarter as BootstrapQuarter,
  };
}

/**
 * Leadership locking serializes this check with account combination, recovery
 * voiding, and suspension: bootstrap/recovery must never revive a retired or
 * recovery-voided identity, nor silently leave a suspended operator locked out.
 */
export function assertBootstrapAdminTargetUsable(
  existing: ExistingBootstrapUser | null,
): void {
  if (existing?.mergedIntoId) {
    throw new Error(
      "This email belongs to a retired login. Use the surviving account for administrator recovery.",
    );
  }
  if (existing?.recoveryVoidedAt) {
    throw new Error(
      "This email belongs to a recovery-voided account. Use an active account for administrator recovery.",
    );
  }
  if (existing?.suspendedAt) {
    throw new Error(
      "This email belongs to a suspended account. Unsuspend it or use another active account for administrator recovery.",
    );
  }
}

export function resolveBootstrapAdminRole(
  existing: ExistingBootstrapUser | null,
  liveHeadCount: number,
): "HEAD" | "ADMIN" {
  assertBootstrapAdminTargetUsable(existing);
  return existing?.role === "HEAD" || liveHeadCount === 0 ? "HEAD" : "ADMIN";
}

type BootstrapTx = {
  $executeRaw: (
    query: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<unknown>;
  user: {
    count: (args: { where: typeof LIVE_HEAD_WHERE }) => Promise<number>;
    findUnique: (args: {
      where: { email: string };
      select: {
        role: true;
        mergedIntoId: true;
        recoveryVoidedAt: true;
        suspendedAt: true;
      };
    }) => Promise<ExistingBootstrapUser | null>;
    upsert: (args: {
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
      select: { id: true; email: true; role: true };
    }) => Promise<{ id: string; email: string; role: string }>;
  };
  auditLog: {
    create: (args: {
      data: {
        userId: null;
        userName: string;
        action: "CLI_BOOTSTRAP_ADMIN";
        entity: "User";
        entityId: string;
        operation: "cli.createAdmin";
        details: {
          outcome: "CREATED" | "UPDATED";
          role: "HEAD" | "ADMIN";
          previousRole: string | null;
        };
      };
    }) => Promise<unknown>;
  };
};

export type BootstrapAdminDeps = {
  lockUsernameNamespace?: (tx: BootstrapTx) => Promise<unknown>;
  initializeProgram?: (
    tx: BootstrapTx,
    schoolYear: string,
    quarter: BootstrapQuarter,
  ) => Promise<unknown>;
  initializePersonSource?: (
    tx: BootstrapTx,
    target: { kind: "USER"; id: string },
  ) => Promise<unknown>;
  now?: () => Date;
};

export async function bootstrapAdminInTransaction(
  tx: BootstrapTx,
  params: {
    email: string;
    name: string;
    passwordHash: string;
    schoolYear: string;
    quarter: BootstrapQuarter;
  },
  deps: BootstrapAdminDeps = {},
): Promise<{ id: string; email: string; role: string }> {
  const lockNamespace =
    deps.lockUsernameNamespace ??
    ((client) =>
      lockUsernameNamespace(
        client as unknown as Parameters<typeof lockUsernameNamespace>[0],
      ));
  const initProgram =
    deps.initializeProgram ??
    ((client, year, quarter) =>
      initializeProgram(
        client as unknown as Parameters<typeof initializeProgram>[0],
        year,
        quarter,
      ));
  const initPersonSource =
    deps.initializePersonSource ??
    ((client, target) =>
      initializePersonSource(
        client as unknown as Parameters<typeof initializePersonSource>[0],
        target,
      ));
  const now = deps.now ?? (() => new Date());

  // Match identity writers' period -> namespace -> leadership lock order.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('program:period', 0))`;
  await lockNamespace(tx);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('program:leadership', 0))`;

  // Count only live (non-retired, non-recovery-voided) HEAD rows so voided
  // historical HEAD rows do not block bootstrapping a usable Program Head.
  const liveHeadCount = await tx.user.count({ where: LIVE_HEAD_WHERE });
  const existing = await tx.user.findUnique({
    where: { email: params.email },
    select: {
      role: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      suspendedAt: true,
    },
  });
  const role = resolveBootstrapAdminRole(existing, liveHeadCount);
  await initProgram(tx, params.schoolYear, params.quarter);
  const verifiedAt = now();
  // PostgreSQL trigger `advance_account_session_version()` already increments
  // `sessionVersion` whenever `passwordHash` changes; increment `profileVersion`
  // here so profile/role caches invalidate immediately without double-bumping sessions.
  const account = await tx.user.upsert({
    where: { email: params.email },
    update: {
      name: params.name,
      role,
      passwordHash: params.passwordHash,
      mustChangePassword: false,
      emailVerifiedAt: verifiedAt,
      profileVersion: { increment: 1 },
    },
    create: {
      email: params.email,
      name: params.name,
      role,
      passwordHash: params.passwordHash,
      mustChangePassword: false,
      emailVerifiedAt: verifiedAt,
    },
    select: { id: true, email: true, role: true },
  });
  await initPersonSource(tx, { kind: "USER", id: account.id });
  await tx.auditLog.create({
    data: {
      userId: null,
      userName: "CLI Operator",
      action: "CLI_BOOTSTRAP_ADMIN",
      entity: "User",
      entityId: account.id,
      operation: "cli.createAdmin",
      details: {
        outcome: existing ? "UPDATED" : "CREATED",
        role,
        previousRole: existing?.role ?? null,
      },
    },
  });
  return account;
}

export async function runCreateAdmin(
  source: Record<string, string | undefined> = process.env,
): Promise<{ id: string; email: string; role: string }> {
  const input = parseBootstrapAdminEnv(source);
  const passwordHash = hashPassword(input.password);
  const db: PrismaClient = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: utcDatabaseUrl(input.connectionString),
      max: 2,
    }),
  });

  try {
    return await db.$transaction((tx) =>
      bootstrapAdminInTransaction(tx as unknown as BootstrapTx, {
        email: input.email,
        name: input.name,
        passwordHash,
        schoolYear: input.schoolYear,
        quarter: input.quarter,
      }),
    );
  } finally {
    await db.$disconnect();
  }
}

const isMain =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  loadDotenv();
  const account = await runCreateAdmin(process.env);
  console.info(
    `Created or updated ${account.email} with role ${account.role}.`,
  );
}

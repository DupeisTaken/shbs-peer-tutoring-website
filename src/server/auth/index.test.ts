import { beforeEach, expect, it, vi } from "vitest";
import type { User } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import {
  rateLimitEntryCountForTest,
  resetRateLimitsForTest,
} from "~/server/rate-limit";
import {
  MANAGEMENT_SESSION_ABSOLUTE_MAX_MS,
  PARTICIPANT_SESSION_ABSOLUTE_MAX_MS,
} from "./config";
import {
  PENDING_2FA_COOKIE,
  serializePendingTwoFactorCookie,
} from "./pending-two-factor";

type JwtCallback = (args: { token: JWT; user?: User }) => Promise<JWT | null>;
type Authorize = (raw: object, request: Request) => Promise<object | null>;
const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  jwt: undefined as JwtCallback | undefined,
  authorize: undefined as Authorize | undefined,
  verifyPassword: vi.fn(),
  verifyCode: vi.fn(),
  credentialState: vi.fn(),
  updateUser: vi.fn(),
  countUsers: vi.fn(),
  createAudit: vi.fn(),
  txQueryRaw: vi.fn(),
  resolveTutorLink: vi.fn(),
  lockEntity: vi.fn(),
  lockAccountProfile: vi.fn(),
  updateAccountProfile: vi.fn(),
  ensureUserUsername: vi.fn(),
  lockUsernameNamespace: vi.fn(),
  getFeatures: vi.fn(),
  ensureNameFallbackForRole: vi.fn(),
  reconcileManagementReviewNotifications: vi.fn(),
  consumeInvitationLogin: vi.fn(),
  clientIp: "test-ip",
  bootstrapEmails: "",
}));
vi.mock("~/env", () => ({
  env: {
    get AUTH_BOOTSTRAP_ADMIN_EMAILS() {
      return mocks.bootstrapEmails;
    },
  },
}));
vi.mock("~/server/transactions", () => ({ lockEntity: mocks.lockEntity }));
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: mocks.lockAccountProfile,
  updateAccountProfile: mocks.updateAccountProfile,
}));
vi.mock("~/server/program/name-fields", () => ({
  ensureNameFallbackForRole: mocks.ensureNameFallbackForRole,
}));
vi.mock("~/server/notifications/management-reconcile", () => ({
  reconcileManagementReviewNotifications:
    mocks.reconcileManagementReviewNotifications,
}));
vi.mock("./tutor-link", () => ({ resolveTutorLink: mocks.resolveTutorLink }));
vi.mock("./username", () => ({
  ensureUserUsername: mocks.ensureUserUsername,
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("./credentials", () => ({
  SIGNIN_IDENTIFIER_MAX_LENGTH: 320,
  SIGNIN_MAX_PER_IP: 1000,
  SIGNIN_WINDOW_MS: 15 * 60_000,
  clientIpFromRequest: () => mocks.clientIp,
  verifySigninPassword: mocks.verifyPassword,
}));
vi.mock("./account-invitations", () => ({
  consumeInvitationLogin: mocks.consumeInvitationLogin,
}));
vi.mock("./two-factor", () => ({ verifyLoginCode: mocks.verifyCode }));
vi.mock("~/server/program/features", () => ({
  getFeatures: mocks.getFeatures,
}));
vi.mock("next-auth/providers/credentials", () => ({
  default: (config: object) => config,
}));
vi.mock("~/server/db", () => ({
  db: {
    user: { findUnique: mocks.findUser },
    $transaction: async (work: (tx: object) => Promise<unknown>) =>
      work({
        $queryRaw: mocks.txQueryRaw,
        user: {
          findUnique: mocks.credentialState,
          update: mocks.updateUser,
          count: mocks.countUsers,
        },
        auditLog: {
          create: mocks.createAudit,
        },
      }),
  },
}));
vi.mock("next-auth", () => ({
  CredentialsSignin: class extends Error {},
  default: (config: {
    callbacks: { jwt: JwtCallback };
    providers: { authorize: Authorize }[];
  }) => {
    mocks.jwt = config.callbacks.jwt;
    mocks.authorize = config.providers[0]!.authorize;
    return { auth: vi.fn(), handlers: {}, signIn: vi.fn(), signOut: vi.fn() };
  },
}));
import "./index";

beforeEach(() => {
  resetRateLimitsForTest();
  mocks.findUser.mockReset();
  mocks.verifyPassword.mockReset();
  mocks.verifyCode.mockReset();
  mocks.credentialState.mockReset();
  mocks.updateUser.mockReset();
  mocks.countUsers.mockReset().mockResolvedValue(1);
  mocks.createAudit.mockReset().mockResolvedValue({ id: "audit-1" });
  mocks.txQueryRaw.mockReset().mockResolvedValue([]);
  mocks.resolveTutorLink.mockReset().mockResolvedValue(null);
  mocks.lockEntity.mockReset();
  mocks.lockAccountProfile.mockReset();
  mocks.updateAccountProfile.mockReset();
  mocks.ensureUserUsername.mockReset();
  mocks.ensureNameFallbackForRole.mockReset();
  mocks.reconcileManagementReviewNotifications.mockReset();
  mocks.consumeInvitationLogin.mockReset().mockResolvedValue(null);
  mocks.clientIp = "test-ip";
  mocks.bootstrapEmails = "";
  mocks.lockUsernameNamespace.mockReset();
  mocks.getFeatures.mockReset().mockResolvedValue({ EMAIL_2FA: true });
});

it("invalidates a deleted student session instead of leaving a sign-in redirect loop", async () => {
  mocks.findUser.mockResolvedValue(null);
  expect(
    await mocks.jwt!({
      token: { sub: "deleted-student", role: "STUDENT", tutorId: null },
    }),
  ).toBeNull();
});
it("revokes tutor participation on the next request when management removes the link", async () => {
  mocks.findUser.mockResolvedValue({
    role: "STUDENT",
    tutorId: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
  });
  expect(
    await mocks.jwt!({
      token: {
        sub: "student",
        role: "STUDENT",
        tutorId: "old-tutor-link",
        sessionVersion: 0,
        historyAccessRevision: 0,
        authTime: Date.now(),
      },
    }),
  ).toMatchObject({ sub: "student", tutorId: null });
});

it("revokes tutor session access while retaining historical identity links", async () => {
  mocks.findUser.mockResolvedValue({
    tutorId: "historical-tutor",
    tutorAccessRevoked: true,
    role: "VIEWER",
    sessionVersion: 0,
    historyAccessRevision: 0,
  });
  expect(
    await mocks.jwt!({
      token: {
        sub: "historic",
        role: "TUTOR",
        tutorId: "historical-tutor",
        sessionVersion: 0,
        historyAccessRevision: 0,
        authTime: Date.now(),
      },
    }),
  ).toMatchObject({ role: "VIEWER", tutorId: null });
});

it("allows suspended 2FA users to authenticate for appeal only with a valid signed pending cookie and emailed code", async () => {
  const now = Date.now();
  const cookie = serializePendingTwoFactorCookie({
    userId: "suspended",
    sessionVersion: 2,
    codeRowId: "row-1",
    issuedAt: now,
    expiresAt: now + 10 * 60_000,
    resendCount: 0,
  });
  mocks.findUser.mockResolvedValue({
    id: "suspended",
    email: "suspended@example.test",
    twoFactorEnabled: true,
    sessionVersion: 2,
    suspendedAt: new Date(),
  });
  mocks.verifyCode.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const input = { intent: "login_2fa", code: "1234" };
  const requestWithCookie = new Request(
    "http://localhost/api/auth/callback/credentials",
    { headers: { cookie: `${PENDING_2FA_COOKIE}=${encodeURIComponent(cookie)}` } },
  );
  // Missing signed cookie is rejected even if a client tries to forge userId.
  expect(
    await mocks.authorize!(
      { intent: "login_2fa", userId: "suspended", code: "1234" },
      new Request("http://localhost/api/auth/callback/credentials"),
    ),
  ).toBeNull();
  expect(mocks.verifyCode).not.toHaveBeenCalled();

  expect(await mocks.authorize!(input, requestWithCookie)).toBeNull();
  expect(await mocks.authorize!(input, requestWithCookie)).toMatchObject({
    id: "suspended",
    sessionVersion: 2,
  });
  expect(mocks.verifyCode).toHaveBeenCalledTimes(2);
  expect(mocks.verifyCode).toHaveBeenCalledWith("suspended", "1234", "row-1");
});

it("rejects login_2fa when sessionVersion rotated after the pending cookie was issued", async () => {
  const now = Date.now();
  const cookie = serializePendingTwoFactorCookie({
    userId: "user-1",
    sessionVersion: 1,
    codeRowId: "row-2",
    issuedAt: now,
    expiresAt: now + 10 * 60_000,
    resendCount: 0,
  });
  mocks.findUser.mockResolvedValue({
    id: "user-1",
    email: "user-1@example.test",
    twoFactorEnabled: true,
    sessionVersion: 2,
  });
  const request = new Request("http://localhost/api/auth/callback/credentials", {
    headers: { cookie: `${PENDING_2FA_COOKIE}=${encodeURIComponent(cookie)}` },
  });
  expect(await mocks.authorize!({ intent: "login_2fa", code: "1234" }, request)).toBeNull();
  expect(mocks.verifyCode).not.toHaveBeenCalled();
});

it("rejects passwords exceeding PASSWORD_MAX_LENGTH in credentialsSchema before verifySigninPassword", async () => {
  expect(
    await mocks.authorize!(
      {
        identifier: "user@example.test",
        password: "p".repeat(PASSWORD_MAX_LENGTH + 1),
      },
      new Request("http://localhost"),
    ),
  ).toBeNull();
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
});

it("rejects identifiers exceeding SIGNIN_IDENTIFIER_MAX_LENGTH in credentialsSchema before verifySigninPassword", async () => {
  expect(
    await mocks.authorize!(
      {
        identifier: "a".repeat(321),
        password: "Password123!",
      },
      new Request("http://localhost"),
    ),
  ).toBeNull();
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
});

it("does not let a suspended 2FA user bypass the emailed code with a password-only POST", async () => {
  mocks.verifyPassword.mockResolvedValue({
    ok: true,
    user: {
      id: "suspended",
      email: "suspended@example.test",
      twoFactorEnabled: true,
    },
  });
  await expect(
    mocks.authorize!(
      { identifier: "suspended@example.test", password: "Password123!" },
      new Request("http://localhost"),
    ),
  ).rejects.toMatchObject({ code: "two_factor_required" });
  expect(mocks.getFeatures).toHaveBeenCalledTimes(1);
});

// Credential evidence keeps the generation captured before a reset, even when issuance resumes later.
it.each([undefined, 0, -1, 0.5, NaN])(
  "rejects a legacy or stale reused session (%s)",
  async (sessionVersion) => {
    mocks.findUser.mockResolvedValue({
      role: "VIEWER",
      tutorId: null,
      sessionVersion: 1,
    });
    expect(
      await mocks.jwt!({
        token: { sub: "user", role: "VIEWER", tutorId: null, sessionVersion },
      }),
    ).toBeNull();
  },
);
it("does not turn a password verified before rotation into a fresh session", async () => {
  mocks.credentialState.mockResolvedValue({
    id: "user",
    emailVerifiedAt: new Date(),
    tutorId: null,
    role: "VIEWER",
    sessionVersion: 1,
  });
  expect(
    await mocks.jwt!({
      token: { role: "VIEWER", tutorId: null },
      user: { id: "user", email: "user@example.test", sessionVersion: 0 },
    }),
  ).toBeNull();
  expect(mocks.updateUser).not.toHaveBeenCalled();
  expect(mocks.lockUsernameNamespace).not.toHaveBeenCalled();
});
it("carries the password generation from verified credentials without returning the hash or querying features for non-2FA", async () => {
  mocks.verifyPassword.mockResolvedValue({
    ok: true,
    user: {
      id: "user",
      email: "user@example.test",
      twoFactorEnabled: false,
      sessionVersion: 4,
    },
  });
  expect(
    await mocks.authorize!(
      { identifier: "user@example.test", password: "Password123!" },
      new Request("http://localhost"),
    ),
  ).toEqual({
    id: "user",
    email: "user@example.test",
    name: undefined,
    sessionVersion: 4,
  });
  expect(mocks.getFeatures).not.toHaveBeenCalled();
});

it("fast-paths repeat sign-ins without global locks, user writes, or username reconciliation", async () => {
  mocks.credentialState.mockResolvedValue({
    id: "tutor-1",
    name: "Alice Tutor",
    email: "alice@example.test",
    username: "atutor",
    role: "TUTOR",
    emailVerifiedAt: new Date(),
    tutorId: "t-1",
    tutorAccessRevoked: false,
    sessionVersion: 2,
    historyAccessRevision: 1,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutor: { id: "t-1", username: "atutor" },
  });

  const token = await mocks.jwt!({
    token: { role: "TUTOR", tutorId: null },
    user: { id: "tutor-1", email: "alice@example.test", sessionVersion: 2 },
  });

  expect(token).toMatchObject({
    sub: "tutor-1",
    role: "TUTOR",
    tutorId: "t-1",
    sessionVersion: 2,
    historyAccessRevision: 1,
  });
  expect(mocks.txQueryRaw).toHaveBeenCalledTimes(1);
  expect(mocks.lockUsernameNamespace).not.toHaveBeenCalled();
  expect(mocks.lockEntity).not.toHaveBeenCalled();
  expect(mocks.lockAccountProfile).not.toHaveBeenCalled();
  expect(mocks.resolveTutorLink).not.toHaveBeenCalled();
  expect(mocks.updateUser).not.toHaveBeenCalled();
  expect(mocks.ensureUserUsername).not.toHaveBeenCalled();
});

it("rechecks credential evidence under the user lock when rotation wins before legacy tutor linking", async () => {
  mocks.credentialState
    .mockResolvedValueOnce({
      id: "user",
      role: "TUTOR",
      username: "ututor",
      emailVerifiedAt: new Date(),
      tutorId: null,
      tutorAccessRevoked: false,
      sessionVersion: 0,
      tutor: null,
    })
    .mockResolvedValueOnce({ sessionVersion: 1 });
  expect(
    await mocks.jwt!({
      token: { role: "TUTOR", tutorId: null },
      user: { id: "user", email: "user@example.test", sessionVersion: 0 },
    }),
  ).toBeNull();
  expect(mocks.updateUser).not.toHaveBeenCalled();
  expect(mocks.resolveTutorLink).not.toHaveBeenCalled();
});

it("completes fresh former-tutor sign-in when the locked resolver declines its old email claim without an empty write", async () => {
  const former = {
    id: "former",
    name: "Former Tutor",
    email: "former@example.test",
    username: "ftutor",
    role: "TUTOR",
    emailVerifiedAt: new Date(),
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 2,
    historyAccessRevision: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutor: null,
  };
  mocks.credentialState.mockResolvedValue(former);
  expect(
    await mocks.jwt!({
      token: { role: "TUTOR", tutorId: null },
      user: { id: "former", email: "former@example.test", sessionVersion: 2 },
    }),
  ).toMatchObject({
    sub: "former",
    role: "TUTOR",
    tutorId: null,
    sessionVersion: 2,
    historyAccessRevision: 2,
  });
  expect(mocks.resolveTutorLink).toHaveBeenCalledWith(
    expect.objectContaining({
      user: {
        findUnique: mocks.credentialState,
        update: mocks.updateUser,
        count: mocks.countUsers,
      },
    }),
    "former",
    "former@example.test",
  );
  expect(mocks.lockEntity).not.toHaveBeenCalled();
  expect(mocks.updateUser).not.toHaveBeenCalled();
  expect(mocks.ensureUserUsername).not.toHaveBeenCalled();
});

it("reconciles username without locking leadership when a linked tutor handle diverges", async () => {
  mocks.credentialState.mockResolvedValue({
    id: "diverged",
    name: "Diverged Tutor",
    email: "diverged@example.test",
    username: "account_handle",
    role: "TUTOR",
    emailVerifiedAt: new Date(),
    tutorId: "t-2",
    tutorAccessRevoked: false,
    sessionVersion: 1,
    historyAccessRevision: 0,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutor: { id: "t-2", username: "stale_tutor_handle" },
  });

  const token = await mocks.jwt!({
    token: { role: "TUTOR", tutorId: null },
    user: {
      id: "diverged",
      email: "diverged@example.test",
      sessionVersion: 1,
    },
  });

  expect(token).toMatchObject({ sub: "diverged", tutorId: "t-2" });
  expect(mocks.ensureUserUsername).toHaveBeenCalledWith("diverged");
  expect(mocks.lockEntity).not.toHaveBeenCalled();
  expect(mocks.updateUser).not.toHaveBeenCalled();
});

it("issues a new login at the proved generation after rotation, then rejects it on the next rotation", async () => {
  mocks.credentialState.mockResolvedValue({
    id: "user",
    role: "VIEWER",
    email: "user@example.test",
    username: null,
    emailVerifiedAt: new Date(),
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 1,
    historyAccessRevision: 0,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutor: null,
  });
  const token = await mocks.jwt!({
    token: { role: "VIEWER", tutorId: null },
    user: { id: "user", sessionVersion: 1 },
  });
  expect(token).toMatchObject({ sub: "user", sessionVersion: 1 });
  mocks.findUser.mockResolvedValue({
    role: "VIEWER",
    tutorId: null,
    sessionVersion: 2,
  });
  expect(await mocks.jwt!({ token: token! })).toBeNull();
});

it("refreshes token.email on token reuse and sign-in after a verified primary email change", async () => {
  mocks.credentialState.mockResolvedValue({
    id: "admin-1",
    name: "Admin User",
    email: "old@example.test",
    username: "admin1",
    role: "ADMIN",
    emailVerifiedAt: new Date(),
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 3,
    historyAccessRevision: 1,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutor: null,
  });
  const signedIn = await mocks.jwt!({
    token: { role: "ADMIN", tutorId: null },
    user: { id: "admin-1", email: "old@example.test", sessionVersion: 3 },
  });
  expect(signedIn).toMatchObject({
    sub: "admin-1",
    email: "old@example.test",
    role: "ADMIN",
    sessionVersion: 3,
  });

  mocks.findUser.mockResolvedValue({
    name: "Admin User",
    email: "new@example.test",
    role: "ADMIN",
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 3,
    historyAccessRevision: 1,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
  const reused = await mocks.jwt!({ token: signedIn! });
  expect(reused).toMatchObject({
    sub: "admin-1",
    email: "new@example.test",
    role: "ADMIN",
    sessionVersion: 3,
  });
});

it("skips bootstrap elevation, legacy tutor linking, and writes when a suspended account signs in", async () => {
  mocks.bootstrapEmails = "suspended-head@example.test";
  mocks.credentialState.mockResolvedValue({
    id: "suspended-1",
    name: "Suspended User",
    email: "suspended-head@example.test",
    username: null,
    role: "TUTOR",
    emailVerifiedAt: new Date(),
    suspendedAt: new Date("2026-11-01T00:00:00Z"),
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 2,
    historyAccessRevision: 0,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutor: null,
  });
  const token = await mocks.jwt!({
    token: { role: "TUTOR", tutorId: null },
    user: {
      id: "suspended-1",
      email: "suspended-head@example.test",
      sessionVersion: 2,
    },
  });
  expect(token).toMatchObject({
    sub: "suspended-1",
    role: "TUTOR",
    tutorId: null,
    sessionVersion: 2,
  });
  expect(mocks.resolveTutorLink).not.toHaveBeenCalled();
  expect(mocks.updateUser).not.toHaveBeenCalled();
  expect(mocks.updateAccountProfile).not.toHaveBeenCalled();
  expect(mocks.reconcileManagementReviewNotifications).not.toHaveBeenCalled();
  expect(mocks.ensureUserUsername).not.toHaveBeenCalled();
});

it("increments profileVersion on bootstrap roleBump and excludes retired/voided HEADs from headCount", async () => {
  mocks.bootstrapEmails = "head@example.test";
  mocks.credentialState.mockResolvedValue({
    id: "head-1",
    name: "Designated Head",
    email: "head@example.test",
    username: "head1",
    role: "VIEWER",
    emailVerifiedAt: new Date(),
    suspendedAt: null,
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 4,
    historyAccessRevision: 0,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutor: null,
  });
  mocks.countUsers.mockResolvedValue(0);
  mocks.updateUser.mockResolvedValue({
    id: "head-1",
    name: "Designated Head",
    email: "head@example.test",
    role: "HEAD",
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 4,
    historyAccessRevision: 0,
    mergedIntoId: null,
  });
  const token = await mocks.jwt!({
    token: { role: "VIEWER", tutorId: null },
    user: { id: "head-1", email: "head@example.test", sessionVersion: 4 },
  });
  expect(token).toMatchObject({ sub: "head-1", role: "HEAD" });
  expect(mocks.countUsers).toHaveBeenCalledWith({
    where: { role: "HEAD", mergedIntoId: null, recoveryVoidedAt: null },
  });
  const updateCall = mocks.updateUser.mock.calls[0]?.[0] as
    | { where?: { id?: string }; data?: Record<string, unknown> }
    | undefined;
  expect(updateCall?.where).toEqual({ id: "head-1" });
  expect(updateCall?.data).toMatchObject({
    role: "HEAD",
    profileVersion: { increment: 1 },
  });
  const auditCall = mocks.createAudit.mock.calls[0]?.[0] as
    | { data?: Record<string, unknown> }
    | undefined;
  expect(auditCall?.data).toMatchObject({
    userId: "head-1",
    operation: "auth.bootstrapHead",
    entity: "User",
    entityId: "head-1",
  });
});

it("P1-16 restricts bootstrap strictly to the first configured email when liveHeadCount === 0 and logs structured warnings", async () => {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    mocks.bootstrapEmails = "head@example.test,secondary@example.test";

    // Secondary address is NEVER auto-elevated and emits structured warning.
    mocks.credentialState.mockResolvedValueOnce({
      id: "sec-1",
      name: "Secondary User",
      email: "secondary@example.test",
      username: "sec1",
      role: "VIEWER",
      emailVerifiedAt: new Date(),
      suspendedAt: null,
      tutorId: null,
      tutorAccessRevoked: false,
      sessionVersion: 1,
      historyAccessRevision: 0,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutor: null,
    });
    const secToken = await mocks.jwt!({
      token: { role: "VIEWER", tutorId: null },
      user: { id: "sec-1", email: "secondary@example.test", sessionVersion: 1 },
    });
    expect(secToken).toMatchObject({ sub: "sec-1", role: "VIEWER" });
    expect(mocks.updateUser).not.toHaveBeenCalled();
    expect(mocks.createAudit).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("bootstrap_secondary_email_ignored"),
    );

    // First address is NOT elevated to ADMIN when a live HEAD already exists.
    warnSpy.mockClear();
    mocks.countUsers.mockResolvedValueOnce(1);
    mocks.credentialState.mockResolvedValue({
      id: "first-1",
      name: "Former Head",
      email: "head@example.test",
      username: "head1",
      role: "VIEWER",
      emailVerifiedAt: new Date(),
      suspendedAt: null,
      tutorId: null,
      tutorAccessRevoked: false,
      sessionVersion: 2,
      historyAccessRevision: 0,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutor: null,
    });
    const firstToken = await mocks.jwt!({
      token: { role: "VIEWER", tutorId: null },
      user: { id: "first-1", email: "head@example.test", sessionVersion: 2 },
    });
    expect(firstToken).toMatchObject({ sub: "first-1", role: "VIEWER" });
    expect(mocks.updateUser).not.toHaveBeenCalled();
    expect(mocks.createAudit).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("bootstrap_skipped_live_head_exists"),
    );
  } finally {
    warnSpy.mockRestore();
  }
});

it("P2-2 stamps immutable authTime, enforces 7d management vs 30d participant absolute expiry, and rejects historyAccessRevision mismatch", async () => {
  const now = Date.now();
  mocks.credentialState.mockResolvedValue({
    id: "user-expiry",
    name: "User",
    email: "user@example.test",
    username: "userexp",
    role: "ADMIN",
    emailVerifiedAt: new Date(),
    suspendedAt: null,
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 1,
    historyAccessRevision: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutor: null,
  });
  const issued = await mocks.jwt!({
    token: { role: "ADMIN", tutorId: null },
    user: { id: "user-expiry", email: "user@example.test", sessionVersion: 1 },
  });
  expect(typeof issued?.authTime).toBe("number");

  // Management role expires after 7 days absolute.
  mocks.findUser.mockResolvedValue({
    role: "ADMIN",
    tutorId: null,
    tutorAccessRevoked: false,
    sessionVersion: 1,
    historyAccessRevision: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
  expect(
    await mocks.jwt!({
      token: {
        ...issued!,
        authTime: now - MANAGEMENT_SESSION_ABSOLUTE_MAX_MS - 1,
      },
    }),
  ).toBeNull();

  // Participant role survives past 7 days but expires at 30 days absolute.
  mocks.findUser.mockResolvedValue({
    role: "TUTOR",
    tutorId: "t-1",
    tutorAccessRevoked: false,
    sessionVersion: 1,
    historyAccessRevision: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
  expect(
    await mocks.jwt!({
      token: {
        ...issued!,
        role: "TUTOR",
        authTime: now - MANAGEMENT_SESSION_ABSOLUTE_MAX_MS - 1_000,
      },
    }),
  ).toMatchObject({ sub: "user-expiry", role: "TUTOR" });
  expect(
    await mocks.jwt!({
      token: {
        ...issued!,
        role: "TUTOR",
        authTime: now - PARTICIPANT_SESSION_ABSOLUTE_MAX_MS - 1,
      },
    }),
  ).toBeNull();

  // Missing authTime fails closed.
  expect(
    await mocks.jwt!({
      token: {
        sub: "user-expiry",
        role: "TUTOR",
        tutorId: "t-1",
        sessionVersion: 1,
        historyAccessRevision: 2,
      },
    }),
  ).toBeNull();

  // historyAccessRevision mismatch is explicitly rejected rather than silently overwritten.
  mocks.findUser.mockResolvedValue({
    role: "TUTOR",
    tutorId: "t-1",
    tutorAccessRevoked: false,
    sessionVersion: 1,
    historyAccessRevision: 3,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
  expect(
    await mocks.jwt!({
      token: {
        ...issued!,
        role: "TUTOR",
        historyAccessRevision: 2,
        authTime: now,
      },
    }),
  ).toBeNull();
});

it("prevents account_invitation random-ID floods from exhausting auth-boundary or locking out victim invitationIds and rejects malformed IDs", async () => {
  const victimId = "victimInv99";
  const validProof = "a".repeat(64);
  const forgedProof = "f".repeat(64);

  mocks.consumeInvitationLogin.mockImplementation(
    async (id: string, proof: string) =>
      id === victimId && proof === validProof
        ? {
            id: "victim-user",
            name: "Victim User",
            email: "victim@example.test",
            sessionVersion: 1,
          }
        : null,
  );

  // Malformed / hyphenated invitationIds are rejected before rate-limiting or DB lookup.
  for (const badId of ["victim-inv-99", "bad/id", "has space", "a".repeat(129)]) {
    await expect(
      mocks.authorize!(
        {
          intent: "account_invitation",
          invitationId: badId,
          proof: validProof,
        },
        new Request("http://localhost/api/auth/callback/credentials"),
      ),
    ).resolves.toBeNull();
  }
  expect(mocks.consumeInvitationLogin).not.toHaveBeenCalled();

  // 150 bogus random alphanumeric invitationIds from one attacker IP allocate ZERO per-ID entries
  // and ZERO auth-boundary entries.
  mocks.clientIp = "198.51.100.30";
  for (let i = 0; i < 150; i++) {
    await expect(
      mocks.authorize!(
        {
          intent: "account_invitation",
          invitationId: `random${i}`,
          proof: forgedProof,
        },
        new Request("http://localhost/api/auth/callback/credentials"),
      ),
    ).resolves.toBeNull();
  }
  expect(rateLimitEntryCountForTest("invitation-auth")).toBe(2); // ip + global only
  expect(rateLimitEntryCountForTest("auth-boundary")).toBe(0);

  // 20 wrong-proof attempts against the victim's invitationId (> per-ID limit of 10)
  // do NOT lock out the legitimate victim.
  mocks.clientIp = "198.51.100.31";
  for (let i = 0; i < 20; i++) {
    await expect(
      mocks.authorize!(
        {
          intent: "account_invitation",
          invitationId: victimId,
          proof: forgedProof,
        },
        new Request("http://localhost/api/auth/callback/credentials"),
      ),
    ).resolves.toBeNull();
  }

  mocks.clientIp = "198.51.100.32";
  await expect(
    mocks.authorize!(
      {
        intent: "account_invitation",
        invitationId: victimId,
        proof: validProof,
      },
      new Request("http://localhost/api/auth/callback/credentials"),
    ),
  ).resolves.toMatchObject({ id: "victim-user", sessionVersion: 1 });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetRateLimitsForTest } from "~/server/rate-limit";
const state = vi.hoisted(() => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  inspect: vi.fn(),
  owner: vi.fn(),
  redeem: vi.fn(),
  cookie: vi.fn(),
  cookieGet: vi.fn(),
  headers: new Headers(),
}));
vi.mock("~/server/auth", () => ({
  auth: state.auth,
  signIn: state.signIn,
  signOut: vi.fn(),
}));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: state.cookie, get: state.cookieGet }),
  headers: async () => state.headers,
}));
vi.mock("~/server/auth/account-invitations", () => ({
  inspectAccountInvitation: state.inspect,
  invitationEmailOwner: state.owner,
  redeemAccountInvitation: state.redeem,
}));
import {
  invitationSignIn,
  rememberInvitation,
  resolveRememberedInvitation,
} from "./actions";
const input = { invitationId: "recipient-invitation", proof: "a".repeat(64) };

it("scopes server-validated HttpOnly proof to the canonical account page", async () => {
  const handoff = { invitationId: "receipt123", proof: "a".repeat(64) };
  await rememberInvitation(handoff);
  expect(state.inspect).toHaveBeenCalledWith({}, handoff);
  expect(state.cookie).toHaveBeenCalledWith(
    "invitation-receipt123",
    handoff.proof,
    expect.objectContaining({
      httpOnly: true,
      sameSite: "lax",
      path: "/register-account",
      maxAge: 900,
    }),
  );
  state.cookie.mockClear();
  state.inspect.mockRejectedValueOnce(Error("invalid proof"));
  await expect(rememberInvitation(handoff)).rejects.toThrow("invalid proof");
  expect(state.cookie).not.toHaveBeenCalled();
});

it("recovers only a server-validated HttpOnly handoff cookie for manual code entry", async () => {
  const proof = "b".repeat(64);
  state.cookieGet.mockReturnValueOnce({ value: proof });
  await expect(resolveRememberedInvitation("receipt123")).resolves.toBe(proof);
  expect(state.cookieGet).toHaveBeenCalledWith("invitation-receipt123");
  expect(state.inspect).toHaveBeenCalledWith(
    {},
    {
      invitationId: "receipt123",
      proof,
    },
  );

  state.cookieGet.mockReturnValueOnce(undefined);
  await expect(resolveRememberedInvitation("receipt123")).resolves.toBeNull();

  state.cookieGet.mockReturnValueOnce({ value: "not-hex" });
  await expect(resolveRememberedInvitation("receipt123")).resolves.toBeNull();

  state.cookieGet.mockReturnValueOnce({ value: proof });
  state.inspect.mockRejectedValueOnce(Error("expired"));
  await expect(resolveRememberedInvitation("receipt123")).resolves.toBeNull();

  await expect(resolveRememberedInvitation("bad/id")).resolves.toBeNull();
});
beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  state.headers = new Headers();
  state.auth.mockResolvedValue(null);
  state.inspect.mockResolvedValue({
    kind: "LOGIN",
    email: "recipient@example.test",
    requiresSignIn: true,
    mfaRequired: false,
    needsPassword: false,
    completed: false,
  });
  state.signIn.mockResolvedValue(undefined);
  state.owner.mockResolvedValue({ id: "recipient" });
  state.redeem.mockResolvedValue({ completed: true });
});
it("records sign-in-only completion after an accepted session exchange", async () => {
  await expect(invitationSignIn(input)).resolves.toMatchObject({
    signedIn: true,
    completedLogin: true,
  });
  expect(state.signIn).toHaveBeenCalledOnce();
  expect(state.redeem).toHaveBeenCalledWith(
    {},
    { ...input, reviewed: true, firstName: "", lastName: "" },
    "recipient",
    true,
  );
  expect(state.signIn.mock.invocationCallOrder[0]).toBeLessThan(
    state.redeem.mock.invocationCallOrder[0]!,
  );
});
it("never records completion after failed session creation", async () => {
  state.signIn.mockRejectedValue(new Error("Session write failed"));
  await expect(invitationSignIn(input)).rejects.toThrow("Session write failed");
  expect(state.redeem).not.toHaveBeenCalled();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
});

it("rate-limits rememberInvitation and invitationSignIn before touching inspectAccountInvitation", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  state.headers = new Headers({ "x-signup-client-ip": "192.0.2.101" });
  const handoff = { invitationId: "invlimit1", proof: "b".repeat(64) };

  for (let i = 0; i < 20; i++) {
    await rememberInvitation(handoff);
  }
  state.inspect.mockClear();
  await expect(rememberInvitation(handoff)).rejects.toThrow(
    /Too many attempts/,
  );
  expect(state.inspect).not.toHaveBeenCalled();

  for (let i = 0; i < 20; i++) {
    await invitationSignIn(input);
  }
  state.inspect.mockClear();
  await expect(invitationSignIn(input)).rejects.toThrow(/Too many attempts/);
  expect(state.inspect).not.toHaveBeenCalled();
});
it("retains enforced MFA without consuming a sign-in-only source", async () => {
  state.inspect.mockResolvedValue({
    kind: "LOGIN",
    requiresSignIn: true,
    mfaRequired: true,
    needsPassword: false,
  });
  await expect(invitationSignIn(input)).resolves.toMatchObject({
    signedIn: false,
    mfaRequired: true,
  });
  expect(state.signIn).not.toHaveBeenCalled();
  expect(state.redeem).not.toHaveBeenCalled();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
});

it("rate-limits rememberInvitation and invitationSignIn before touching inspectAccountInvitation", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  state.headers = new Headers({ "x-signup-client-ip": "192.0.2.101" });
  const handoff = { invitationId: "invlimit1", proof: "b".repeat(64) };

  for (let i = 0; i < 20; i++) {
    await rememberInvitation(handoff);
  }
  state.inspect.mockClear();
  await expect(rememberInvitation(handoff)).rejects.toThrow(
    /Too many attempts/,
  );
  expect(state.inspect).not.toHaveBeenCalled();

  for (let i = 0; i < 20; i++) {
    await invitationSignIn(input);
  }
  state.inspect.mockClear();
  await expect(invitationSignIn(input)).rejects.toThrow(/Too many attempts/);
  expect(state.inspect).not.toHaveBeenCalled();
});
it("resumes sign-in-only completion after the exact recipient completes MFA", async () => {
  state.auth.mockResolvedValue({ user: { id: "recipient" } });
  state.inspect.mockResolvedValue({
    kind: "LOGIN",
    email: "recipient@example.test",
    requiresSignIn: false,
    mfaRequired: true,
    needsPassword: false,
  });
  await expect(invitationSignIn(input)).resolves.toMatchObject({
    completedLogin: true,
  });
  expect(state.signIn).not.toHaveBeenCalled();
  expect(state.redeem).toHaveBeenCalledOnce();
});
it("never automatically accepts participation when the code signs in an existing account", async () => {
  state.inspect.mockResolvedValue({
    kind: "CREW",
    requiresSignIn: true,
    mfaRequired: false,
    needsPassword: false,
  });
  await expect(invitationSignIn(input)).resolves.toMatchObject({
    signedIn: true,
    completedLogin: false,
  });
  expect(state.redeem).not.toHaveBeenCalled();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
});

it("rate-limits rememberInvitation and invitationSignIn before touching inspectAccountInvitation", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  state.headers = new Headers({ "x-signup-client-ip": "192.0.2.101" });
  const handoff = { invitationId: "invlimit1", proof: "b".repeat(64) };

  for (let i = 0; i < 20; i++) {
    await rememberInvitation(handoff);
  }
  state.inspect.mockClear();
  await expect(rememberInvitation(handoff)).rejects.toThrow(
    /Too many attempts/,
  );
  expect(state.inspect).not.toHaveBeenCalled();

  for (let i = 0; i < 20; i++) {
    await invitationSignIn(input);
  }
  state.inspect.mockClear();
  await expect(invitationSignIn(input)).rejects.toThrow(/Too many attempts/);
  expect(state.inspect).not.toHaveBeenCalled();
});

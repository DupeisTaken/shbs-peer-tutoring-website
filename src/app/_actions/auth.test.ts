import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signOut: vi.fn<(options?: { redirectTo?: string }) => Promise<void>>(),
}));

vi.mock("~/server/auth", () => ({
  signOut: mocks.signOut,
}));

import {
  signOutAction,
  signOutToSignupPath,
  switchToStudentSignin,
} from "./auth";

beforeEach(() => {
  mocks.signOut.mockReset().mockResolvedValue(undefined);
});

describe("auth server actions", () => {
  it("signs out to the public landing page", async () => {
    await signOutAction();
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ redirectTo: "/" });
  });

  it("signs out to the student sign-in page for explicit account switching", async () => {
    await switchToStudentSignin();
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({
      redirectTo: "/signin",
    });
  });

  it.each([
    "/tutee-signup",
    "/tutor-signup",
    "/crew-signup",
    "/viewer-signup",
    "/register-account",
  ])("signs out to allowlisted signup destination %s", async (destination) => {
    await signOutToSignupPath(destination);
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({
      redirectTo: destination,
    });
  });

  it.each([
    "https://evil.example/tutee-signup",
    "//evil.example/tutee-signup",
    "/\\evil.example",
    "/tutee-signup?callbackUrl=https://evil.example",
    "/tutee-signup/extra",
    " /tutee-signup",
    "/admin",
    "/signin",
    "javascript:alert(1)",
    "",
  ])(
    "rejects non-allowlisted or open-redirect destination %s and falls back to /",
    async (destination) => {
      await signOutToSignupPath(destination);
      expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({
        redirectTo: "/",
      });
    },
  );
});

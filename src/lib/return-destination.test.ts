import { describe, expect, it } from "vitest";
import { returnDestination } from "./return-destination";

describe("returnDestination", () => {
  it.each([
    "/%61pi/auth/signout",
    "/%61pi",
    "/%41PI/auth/signout",
    "/API/trpc/health",
    "/%73ignin",
    "/%73ignin?callbackUrl=/admin",
    "/SignIn",
    "/login",
    "/login/",
    "/login/nested",
    "/Login?callbackUrl=/admin",
    "/%6cogin",
    "/%73ignout",
    "/%73ignout/confirm",
    "/SignOut",
    "/logout",
    "/logout/",
    "/logout/confirm",
    "/LogOut",
    "/%6cogout",
    "/foo/%2e%2e/%61pi/auth/signout",
    "/messages%2f..%2fevil",
    "/admin%2Fusers?search=ok",
    "/admin%5cusers?search=ok",
    "https://school.example/messages%2fevil?ok=1",
    "/admin/users?search=%00",
    "/admin/users?search=%0d%0a",
    "/admin/users?search=%7f",
    "/%E0%A4%A",
    "/%ZZ",
    "/messages/%E0%A4%A",
    "/messages\u007f",
    "/\u007fadmin",
    "/messages?x=\u007f",
  ])("fails closed to '/' for unsafe or malformed destination %j", (input) => {
    expect(returnDestination(input)).toBe("/");
    expect(returnDestination(input, "https://school.example")).toBe("/");
  });

  it("preserves safe local routes including valid percent-encoded segments and query slashes and remains idempotent", () => {
    for (const safe of [
      "/messages",
      "/admin/approvals?request=1#details",
      "/admin/users?search=A%2FB&role=TUTOR",
      "/admin/users?search=A%5CB&role=TUTOR",
      "/register?returnTo=%2Fmy-account",
      "/help/getting%20started",
      "/messages/caf%C3%A9",
      "/apiary",
      "/login-help",
      "/signin-help",
      "/signout-info",
      "/logout-help",
    ]) {
      expect(returnDestination(safe)).toBe(safe);
      expect(returnDestination(safe, "https://school.example")).toBe(safe);
      expect(returnDestination(returnDestination(safe))).toBe(safe);
    }

    expect(
      returnDestination(
        "https://school.example/admin/users?search=A%2FB&role=TUTOR",
        "https://school.example",
      ),
    ).toBe("/admin/users?search=A%2FB&role=TUTOR");
  });
});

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
    "/foo/%2e%2e/%61pi/auth/signout",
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

  it("preserves safe local routes including valid percent-encoded segments and remains idempotent", () => {
    for (const safe of [
      "/messages",
      "/admin/approvals?request=1#details",
      "/help/getting%20started",
      "/messages/caf%C3%A9",
      "/apiary",
      "/login-help",
      "/signin-help",
      "/signout-info",
    ]) {
      expect(returnDestination(safe)).toBe(safe);
      expect(returnDestination(safe, "https://school.example")).toBe(safe);
      expect(returnDestination(returnDestination(safe))).toBe(safe);
    }
  });
});

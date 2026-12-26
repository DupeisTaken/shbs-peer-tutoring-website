import { describe, expect, it } from "vitest";
import {
  assertCanMutateMessagePermissionRole,
  assertCanMutateTargetUser,
  assertCanMutateTargetUsers,
  isHeadProtectedTarget,
} from "./target-protection";

describe("target-protection (S2 uniform HEAD protection)", () => {
  it("flags HEAD targets for all non-HEAD actors and allows HEAD-to-HEAD or non-HEAD targets", () => {
    expect(isHeadProtectedTarget("ADMIN", "HEAD")).toBe(true);
    expect(isHeadProtectedTarget("COORDINATOR", "HEAD")).toBe(true);
    expect(isHeadProtectedTarget("TUTOR", "HEAD")).toBe(true);
    expect(isHeadProtectedTarget("VIEWER", "HEAD")).toBe(true);

    expect(isHeadProtectedTarget("HEAD", "HEAD")).toBe(false);
    expect(isHeadProtectedTarget("ADMIN", "ADMIN")).toBe(false);
    expect(isHeadProtectedTarget("ADMIN", "COORDINATOR")).toBe(false);
    expect(isHeadProtectedTarget("ADMIN", "TUTOR")).toBe(false);
    expect(isHeadProtectedTarget("ADMIN", "STUDENT")).toBe(false);
    expect(isHeadProtectedTarget("ADMIN", "VIEWER")).toBe(false);
  });

  it("throws FORBIDDEN when a non-HEAD actor attempts to mutate a HEAD target", () => {
    expect(() =>
      assertCanMutateTargetUser({
        actorRole: "ADMIN",
        targetRole: "HEAD",
        action: "modify memberships for",
      }),
    ).toThrow(/Only Head may modify memberships for the Head account/);

    expect(() =>
      assertCanMutateTargetUser({
        actorRole: "HEAD",
        targetRole: "HEAD",
        action: "modify memberships for",
      }),
    ).not.toThrow();

    expect(() =>
      assertCanMutateTargetUser({
        actorRole: "ADMIN",
        targetRole: "ADMIN",
        action: "modify memberships for",
      }),
    ).not.toThrow();
  });

  it("blocks batch mutations if any affected owner holds HEAD", () => {
    expect(() =>
      assertCanMutateTargetUsers(
        "ADMIN",
        [{ role: "STUDENT" }, { role: "TUTOR" }, { role: "HEAD" }],
        "transfer participation involving",
      ),
    ).toThrow(/Only Head may transfer participation involving the Head account/);

    expect(() =>
      assertCanMutateTargetUsers("ADMIN", [
        { role: "STUDENT" },
        { role: "ADMIN" },
      ]),
    ).not.toThrow();

    expect(() =>
      assertCanMutateTargetUsers("HEAD", [
        { role: "STUDENT" },
        { role: "HEAD" },
      ]),
    ).not.toThrow();
  });

  it("blocks non-HEAD from mutating ROLE:HEAD messaging permissions while allowing non-HEAD roles", () => {
    expect(() =>
      assertCanMutateMessagePermissionRole("ADMIN", "HEAD"),
    ).toThrow(/Only Head may change messaging permissions for the Head account/);
    expect(() =>
      assertCanMutateMessagePermissionRole("HEAD", "HEAD"),
    ).not.toThrow();
    expect(() =>
      assertCanMutateMessagePermissionRole("ADMIN", "ADMIN"),
    ).not.toThrow();
    expect(() =>
      assertCanMutateMessagePermissionRole("ADMIN", "STUDENT"),
    ).not.toThrow();
  });
});

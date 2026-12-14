import { describe, expect, it } from "vitest";
import {
  ACCOUNT_REQUIREMENTS_WINDOW_MS,
  accountRequirementsDestination,
  applicableAccountReminderPolicies,
  computeNextAccountRequirementsWakeMs,
  currentAccountRequirementsWindow,
  isAccountRequirementsReminderDue,
  isoWeekdayOfDateKey,
  normalizeMissingPolicies,
  normalizeMissingProfileFields,
  parseAccountRequirementsContext,
} from "./account-requirements-reminder";

describe("account-requirements weekly schedule helpers", () => {
  it("opens strictly on Mondays from 12:00 to 13:00 in the configured program time zone", () => {
    // 2026-12-14 is a Monday. In Asia/Shanghai (UTC+8), 12:00 = 04:00Z, 13:00 = 05:00Z.
    expect(isoWeekdayOfDateKey("2026-12-14")).toBe(1);
    expect(isoWeekdayOfDateKey("2026-12-13")).toBe(7);
    expect(isoWeekdayOfDateKey("2026-12-15")).toBe(2);

    // 11:59:59 Asia/Shanghai -> outside window
    expect(
      currentAccountRequirementsWindow(
        new Date("2026-12-14T03:59:59.999Z"),
        "Asia/Shanghai",
      ),
    ).toBeNull();

    // 12:00:00 Asia/Shanghai -> inside window
    const atNoon = currentAccountRequirementsWindow(
      new Date("2026-12-14T04:00:00.000Z"),
      "Asia/Shanghai",
    );
    expect(atNoon).toEqual({
      weekDate: "2026-12-14",
      scheduledAt: new Date("2026-12-14T04:00:00.000Z"),
      windowEnd: new Date("2026-12-14T05:00:00.000Z"),
      timeZone: "Asia/Shanghai",
    });

    // 12:59:59.999 Asia/Shanghai -> still inside window
    expect(
      currentAccountRequirementsWindow(
        new Date("2026-12-14T04:59:59.999Z"),
        "Asia/Shanghai",
      )?.weekDate,
    ).toBe("2026-12-14");

    // 13:00:00 Asia/Shanghai -> window closed
    expect(
      currentAccountRequirementsWindow(
        new Date("2026-12-14T05:00:00.000Z"),
        "Asia/Shanghai",
      ),
    ).toBeNull();

    // Tuesday 12:00 Asia/Shanghai -> outside window
    expect(
      currentAccountRequirementsWindow(
        new Date("2026-12-15T04:00:00.000Z"),
        "Asia/Shanghai",
      ),
    ).toBeNull();
  });

  it("honors non-default IANA time zones including DST offsets", () => {
    // 2026-07-06 is Monday in America/New_York (EDT = UTC-4 -> 12:00 local = 16:00Z).
    const summer = currentAccountRequirementsWindow(
      new Date("2026-07-06T16:15:00.000Z"),
      "America/New_York",
    );
    expect(summer?.weekDate).toBe("2026-07-06");
    expect(summer?.scheduledAt.toISOString()).toBe("2026-07-06T16:00:00.000Z");

    // 2026-12-14 is Monday in America/New_York (EST = UTC-5 -> 12:00 local = 17:00Z).
    expect(
      currentAccountRequirementsWindow(
        new Date("2026-12-14T16:30:00.000Z"),
        "America/New_York",
      ),
    ).toBeNull();
    const winter = currentAccountRequirementsWindow(
      new Date("2026-12-14T17:00:00.000Z"),
      "America/New_York",
    );
    expect(winter?.weekDate).toBe("2026-12-14");
    expect(winter?.scheduledAt.toISOString()).toBe("2026-12-14T17:00:00.000Z");
  });

  it("computes the exact next Monday 12:00 wake instant and returns nowMs while inside the window", () => {
    // Sunday 2026-12-13 23:00 Asia/Shanghai (15:00Z) -> Monday 12:00 Asia/Shanghai (04:00Z)
    expect(
      computeNextAccountRequirementsWakeMs(
        Date.parse("2026-12-13T15:00:00.000Z"),
        "Asia/Shanghai",
      ),
    ).toBe(Date.parse("2026-12-14T04:00:00.000Z"));

    // Monday 12:15 Asia/Shanghai (04:15Z) -> immediate wake (nowMs)
    const duringWindow = Date.parse("2026-12-14T04:15:00.000Z");
    expect(
      computeNextAccountRequirementsWakeMs(duringWindow, "Asia/Shanghai"),
    ).toBe(duringWindow);

    // Monday 13:00 Asia/Shanghai (05:00Z) -> next Monday 2026-12-21 12:00 Asia/Shanghai
    expect(
      computeNextAccountRequirementsWakeMs(
        Date.parse("2026-12-14T05:00:00.000Z"),
        "Asia/Shanghai",
      ),
    ).toBe(Date.parse("2026-12-21T04:00:00.000Z"));

    // Invalid time zone fails closed
    expect(
      computeNextAccountRequirementsWakeMs(duringWindow, "Mars/Phobos"),
    ).toBeNull();
    expect(
      currentAccountRequirementsWindow(new Date(duringWindow), "Mars/Phobos"),
    ).toBeNull();
  });

  it("validates bounded delivery windows via isAccountRequirementsReminderDue", () => {
    const dueAt = new Date("2026-12-14T04:00:00.000Z");
    expect(
      isAccountRequirementsReminderDue(dueAt, new Date(dueAt.getTime() - 1)),
    ).toBe(false);
    expect(isAccountRequirementsReminderDue(dueAt, dueAt)).toBe(true);
    expect(
      isAccountRequirementsReminderDue(
        dueAt,
        new Date(dueAt.getTime() + ACCOUNT_REQUIREMENTS_WINDOW_MS - 1),
      ),
    ).toBe(true);
    expect(
      isAccountRequirementsReminderDue(
        dueAt,
        new Date(dueAt.getTime() + ACCOUNT_REQUIREMENTS_WINDOW_MS),
      ),
    ).toBe(false);
  });
});

describe("account-requirements destination, policies, and context schema", () => {
  it("routes active members to a portal workspace that prompts every missing policy", () => {
    expect(
      accountRequirementsDestination({
        isActiveTutor: true,
        isActiveTutee: true,
        isActiveCrew: true,
      }),
    ).toBe("/dashboard");
    expect(
      accountRequirementsDestination({
        isActiveTutor: false,
        isActiveTutee: true,
        isActiveCrew: true,
      }),
    ).toBe("/student");
    expect(
      accountRequirementsDestination({
        isActiveTutor: false,
        isActiveTutee: false,
        isActiveCrew: true,
      }),
    ).toBe("/patrol");

    // Dual active tutor + owned active tutee without studentId/tuteeMember needing tutee-policy
    // must land on /student (tuteeEntry: true) so StudentPolicyGate prompts for tutee-policy.
    expect(
      accountRequirementsDestination({
        isActiveTutor: true,
        isActiveTutee: true,
        isActiveCrew: false,
        studentId: null,
        tuteeMember: false,
        missingPolicies: ["tutee-policy", "tutor-policy"],
      }),
    ).toBe("/student");

    // Active tutee (non-active tutor) missing only tutor-policy must land on /my-account
    // (tuteeEntry: false) so StudentPolicyGate checks applicablePolicySlugs instead of only tutee-policy.
    expect(
      accountRequirementsDestination({
        isActiveTutor: false,
        isActiveTutee: true,
        isActiveCrew: false,
        studentId: "stu-1",
        tuteeMember: true,
        missingPolicies: ["tutor-policy"],
      }),
    ).toBe("/my-account");
  });

  it("computes applicable policies excluding revoked tutor access and including active owned tutees", () => {
    expect(
      applicableAccountReminderPolicies({
        studentId: null,
        tutorId: "t1",
        tuteeMember: false,
        tutorAccessRevoked: false,
        isActiveTutee: false,
      }),
    ).toEqual(["tutor-policy"]);

    expect(
      applicableAccountReminderPolicies({
        studentId: null,
        tutorId: "t1",
        tuteeMember: false,
        tutorAccessRevoked: true,
        isActiveTutee: false,
      }),
    ).toEqual([]);

    expect(
      applicableAccountReminderPolicies({
        studentId: null,
        tutorId: "t1",
        tuteeMember: false,
        tutorAccessRevoked: false,
        isActiveTutee: true,
      }),
    ).toEqual(["tutee-policy", "tutor-policy"]);

    expect(
      applicableAccountReminderPolicies({
        studentId: null,
        tutorId: null,
        tuteeMember: false,
        tutorAccessRevoked: false,
        isActiveTutee: false,
      }),
    ).toEqual([]);
  });

  it("normalizes missing field and policy arrays in canonical order", () => {
    expect(
      normalizeMissingProfileFields([
        "preferredSessions",
        "username",
        "username",
        "academics",
      ]),
    ).toEqual(["username", "academics", "preferredSessions"]);
    expect(
      normalizeMissingPolicies(["tutor-policy", "tutee-policy", "tutor-policy"]),
    ).toEqual(["tutee-policy", "tutor-policy"]);
  });

  it("validates delivery context and rejects empty requirement payloads", () => {
    const valid = parseAccountRequirementsContext({
      kind: "account_requirements",
      weekDate: "2026-12-14",
      scheduledAt: "2026-12-14T04:00:00.000Z",
      timeZone: "Asia/Shanghai",
      missingFields: ["username"],
      missingPolicies: [],
      fingerprint: "a".repeat(64),
    });
    expect(valid).not.toBeNull();

    expect(
      parseAccountRequirementsContext({
        kind: "account_requirements",
        weekDate: "2026-12-14",
        scheduledAt: "2026-12-14T04:00:00.000Z",
        timeZone: "Asia/Shanghai",
        missingFields: [],
        missingPolicies: [],
        fingerprint: "a".repeat(64),
      }),
    ).toBeNull();
  });
});

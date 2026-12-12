import { expect, it } from "vitest";
import { notificationEvents } from "./notification-events";
import {
  effectiveNotificationPreference,
  eligibleManagementNotificationRecipient,
  eligibleReviewRecipient,
  isCategoryPermittedForUser,
  notificationCategories,
  notificationCategory,
  notificationCategoryGroups,
  notificationEventCategories,
  notificationLockCategories,
} from "./notification-categories";

it("covers every maintained event and keeps unknown legacy notices visible", () => {
  expect(Object.keys(notificationEventCategories).sort()).toEqual(
    [...notificationEvents].sort(),
  );
  expect(notificationCategory(null, undefined, "/messages")).toBe("messages");
  expect(notificationCategory("future_event")).toBe("program");
});
it("partitions every notification category into exactly one UI group", () => {
  const flattened = notificationCategoryGroups.flatMap(
    (group) => group.categories,
  );
  expect(new Set(flattened).size).toBe(flattened.length);
  expect([...flattened].sort()).toEqual([...notificationCategories].sort());
});
it("gates staff-only categories by active permission without hiding ordinary categories", () => {
  expect(isCategoryPermittedForUser({ role: "HEAD" }, "reviews")).toBe(true);
  expect(isCategoryPermittedForUser({ role: "ADMIN" }, "reviews")).toBe(true);
  expect(isCategoryPermittedForUser({ role: "ADMIN" }, "management")).toBe(
    true,
  );
  expect(isCategoryPermittedForUser({ role: "COORDINATOR" }, "reviews")).toBe(
    false,
  );
  expect(
    isCategoryPermittedForUser({ role: "COORDINATOR" }, "management"),
  ).toBe(true);
  expect(
    isCategoryPermittedForUser(
      { role: "TUTOR", canTranslate: true },
      "management",
    ),
  ).toBe(true);
  expect(
    isCategoryPermittedForUser(
      { role: "TUTOR", canTranslate: false },
      "reviews",
    ),
  ).toBe(false);
  expect(
    isCategoryPermittedForUser(
      { role: "TUTOR", canTranslate: false },
      "management",
    ),
  ).toBe(false);
  expect(isCategoryPermittedForUser({ role: "STUDENT" }, "reviews")).toBe(
    false,
  );
  expect(isCategoryPermittedForUser({ role: "STUDENT" }, "management")).toBe(
    false,
  );
  expect(isCategoryPermittedForUser({ role: "STUDENT" }, "tutoring")).toBe(
    true,
  );
  expect(
    isCategoryPermittedForUser(
      { role: "ADMIN", suspendedAt: new Date() },
      "reviews",
    ),
  ).toBe(false);
  expect(
    isCategoryPermittedForUser(
      { role: "ADMIN", suspendedAt: new Date() },
      "management",
    ),
  ).toBe(false);
  expect(
    eligibleReviewRecipient({ role: "HEAD", recoveryVoidedAt: new Date() }),
  ).toBe(false);
  expect(
    eligibleReviewRecipient(
      { role: "ADMIN", recoveryVoidedAt: new Date() },
      "crew_application_pending",
    ),
  ).toBe(false);
  expect(
    eligibleManagementNotificationRecipient({
      role: "HEAD",
      recoveryVoidedAt: new Date(),
    }),
  ).toBe(false);
  expect(
    eligibleManagementNotificationRecipient({
      role: "COORDINATOR",
      recoveryVoidedAt: new Date(),
    }),
  ).toBe(false);
  expect(
    eligibleManagementNotificationRecipient({
      role: "TUTOR",
      canTranslate: true,
      recoveryVoidedAt: new Date(),
    }),
  ).toBe(false);
  expect(
    isCategoryPermittedForUser(
      { role: "HEAD", recoveryVoidedAt: new Date() },
      "reviews",
    ),
  ).toBe(false);
  expect(
    isCategoryPermittedForUser(
      { role: "ADMIN", recoveryVoidedAt: new Date() },
      "management",
    ),
  ).toBe(false);
  expect(
    isCategoryPermittedForUser(
      { role: "TUTOR", canTranslate: true, recoveryVoidedAt: new Date() },
      "management",
    ),
  ).toBe(false);
});
it("overlays only valid ON requirements and restores saved values without changing them", () => {
  const saved = [
    { category: "messages", badgeEnabled: false, emailEnabled: false },
  ];
  const required = {
    messages: { badgeLocked: true, emailLocked: true },
    reminders: { badgeLocked: true, emailLocked: true },
  };
  expect(
    effectiveNotificationPreference({}, "messages", saved, required),
  ).toMatchObject({ badgeEnabled: true, emailEnabled: true });
  expect(
    effectiveNotificationPreference({}, "messages", saved, {}),
  ).toMatchObject({ badgeEnabled: false, emailEnabled: false });
  expect(saved[0]).toMatchObject({ badgeEnabled: false, emailEnabled: false });
  expect(
    notificationLockCategories(required).find(
      (row) => row.category === "reminders",
    ),
  ).toMatchObject({ badgeLocked: false, emailLocked: true });
  expect(
    notificationLockCategories({ messages: { emailLocked: "true" } }).some(
      (row) => row.emailLocked,
    ),
  ).toBe(false);
});
it("distinguishes reviewers from participants without changing the event's domain", () => {
  expect(
    notificationCategory("student_withdrawal_pending", { role: "ADMIN" }),
  ).toBe("reviews");
  expect(
    notificationCategory("student_withdrawal_pending", { role: "STUDENT" }),
  ).toBe("tutoring");
  expect(
    notificationCategory("crew_application_pending", { role: "ADMIN" }),
  ).toBe("reviews");
  expect(
    notificationCategory("crew_application_pending", { role: "STUDENT" }),
  ).toBe("applications");
  expect(
    notificationCategory("management_head_review_pending", { role: "ADMIN" }),
  ).toBe("management");
  expect(
    notificationCategory("crew_application_pending", { role: "HEAD" }),
  ).toBe("reviews");
  expect(
    notificationCategory("management_review_pending", {
      role: "HEAD",
      suspendedAt: new Date(),
    }),
  ).toBe("management");
  expect(
    notificationCategory("management_review_pending", {
      role: "HEAD",
      recoveryVoidedAt: new Date(),
    }),
  ).toBe("management");
});
it("inherits broad email choices until an explicit category override exists", () => {
  expect(
    effectiveNotificationPreference({ emailInfo: true }, "tutoring"),
  ).toEqual({ category: "tutoring", badgeEnabled: true, emailEnabled: true });
  expect(
    effectiveNotificationPreference({ emailInfo: true }, "tutoring", [
      { category: "tutoring", badgeEnabled: false, emailEnabled: false },
    ]),
  ).toEqual({ category: "tutoring", badgeEnabled: false, emailEnabled: false });
  expect(
    effectiveNotificationPreference({ emailInfo: true }, "reviews")
      .emailEnabled,
  ).toBe(false);
});

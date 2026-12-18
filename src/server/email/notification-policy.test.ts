import { describe, expect, it } from "vitest";
import {
  canReceiveAnnouncementNotice,
  eligibleReviewRecipient,
  isAnnouncementEvent,
} from "./notification-policy";
import { notificationEmailCopy } from "./notification-copy";

describe("review email eligibility", () => {
  it("rechecks the required live reviewer authority", () => {
    expect(
      eligibleReviewRecipient({ role: "HEAD" }, "crew_application_pending"),
    ).toBe(true);
    expect(
      eligibleReviewRecipient({ role: "ADMIN" }, "crew_application_pending"),
    ).toBe(true);
    for (const event of ["tutor_optout_requested", "tutor_reentry_requested", "crew_optout_requested", "crew_reentry_requested"]) {
      expect(eligibleReviewRecipient({ role: "ADMIN" }, event)).toBe(true);
      expect(eligibleReviewRecipient({ role: "STUDENT" }, event)).toBe(false);
    }
    expect(eligibleReviewRecipient({ role: "ADMIN" }, "management_head_review_pending")).toBe(false);
    expect(
      eligibleReviewRecipient({ role: "ADMIN" }, "management_review_pending"),
    ).toBe(true);
    expect(
      eligibleReviewRecipient(
        { role: "COORDINATOR" },
        "management_review_pending",
      ),
    ).toBe(false);
    expect(
      eligibleReviewRecipient(
        { role: "HEAD", suspendedAt: new Date() },
        "management_review_pending",
      ),
    ).toBe(false);
    expect(
      eligibleReviewRecipient(
        { role: "HEAD", mergedIntoId: "other" },
        "management_review_pending",
      ),
    ).toBe(false);
    expect(
      eligibleReviewRecipient({ role: "HEAD" }, "management_approved"),
    ).toBe(false);
  });
});

describe("announcement email eligibility (#1399)", () => {
  const activeTutor = {
    role: "TUTOR",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    tutor: { status: "ACTIVE" },
  };
  it("recognizes only announcement_published", () => {
    expect(isAnnouncementEvent("announcement_published")).toBe(true);
    expect(isAnnouncementEvent("program_update")).toBe(false);
    expect(isAnnouncementEvent(null)).toBe(false);
  });
  it("enforces destination-scoped live tutor and management/observer rules", () => {
    expect(canReceiveAnnouncementNotice(activeTutor, "/dashboard")).toBe(true);
    expect(
      canReceiveAnnouncementNotice(
        { ...activeTutor, schoolDeparture: { reason: null } },
        "/dashboard",
      ),
    ).toBe(true);
    expect(
      canReceiveAnnouncementNotice(activeTutor, "/admin/announcements"),
    ).toBe(false);
    expect(
      canReceiveAnnouncementNotice(
        { ...activeTutor, tutorAccessRevoked: true },
        "/dashboard",
      ),
    ).toBe(false);
    for (const status of [
      "ARCHIVED",
      "OPTED_OUT",
      "GRADUATED",
      "TRANSFERRED",
      "PENDING",
    ]) {
      expect(
        canReceiveAnnouncementNotice(
          { ...activeTutor, tutor: { status } },
          "/dashboard",
        ),
      ).toBe(false);
    }
    expect(
      canReceiveAnnouncementNotice(
        { ...activeTutor, schoolDeparture: { reason: "GRADUATED" } },
        "/dashboard",
      ),
    ).toBe(false);
    expect(
      canReceiveAnnouncementNotice(
        { ...activeTutor, suspendedAt: new Date() },
        "/dashboard",
      ),
    ).toBe(false);
    expect(
      canReceiveAnnouncementNotice(
        { ...activeTutor, mergedIntoId: "survivor" },
        "/dashboard",
      ),
    ).toBe(false);
    expect(
      canReceiveAnnouncementNotice(
        { ...activeTutor, recoveryVoidedAt: new Date() },
        "/dashboard",
      ),
    ).toBe(false);

    // Dual-role active ADMIN with revoked/inactive tutor: /admin/announcements allowed, /dashboard blocked.
    const revokedAdmin = {
      ...activeTutor,
      role: "ADMIN",
      tutorAccessRevoked: true,
    };
    expect(canReceiveAnnouncementNotice(revokedAdmin, "/dashboard")).toBe(
      false,
    );
    expect(
      canReceiveAnnouncementNotice(revokedAdmin, "/admin/announcements"),
    ).toBe(true);
    expect(
      canReceiveAnnouncementNotice(
        { ...revokedAdmin, schoolDeparture: { reason: "TRANSFERRED" } },
        "/admin/announcements",
      ),
    ).toBe(false);

    // Active non-departed VIEWER: /admin/announcements allowed, /dashboard blocked; departed/suspended VIEWER blocked.
    const viewer = { ...activeTutor, role: "VIEWER" };
    expect(canReceiveAnnouncementNotice(viewer, "/admin/announcements")).toBe(
      true,
    );
    expect(canReceiveAnnouncementNotice(viewer, "/dashboard")).toBe(false);
    expect(
      canReceiveAnnouncementNotice(
        { ...viewer, schoolDeparture: { reason: "GRADUATED" } },
        "/admin/announcements",
      ),
    ).toBe(false);
    expect(
      canReceiveAnnouncementNotice(
        { ...viewer, suspendedAt: new Date() },
        "/admin/announcements",
      ),
    ).toBe(false);
  });
});

it.each(["en", "zh"] as const)("renders approved %s facts, without copying arbitrary message/profile fields", (locale) => {
  const copy = notificationEmailCopy("student_assignment_updated", {
    emailDetail: {
      en: "Morgan is assigned to Alex for Mathematics.",
      zh: "Morgan 已分配给 Alex 辅导数学。",
    },
    body: "Private body sentinel",
    reason: "Private reason sentinel",
    email: "private@example.test",
  }, locale);
  expect(copy.description).toContain(locale === "en" ? "Morgan is assigned to Alex for Mathematics." : "Morgan 已分配给 Alex 辅导数学。");
  expect(JSON.stringify(copy)).not.toMatch(/sentinel|private@example/);
});

it.each([
  "security_changed",
  "information_changed",
  "program_update",
  "unknown_event",
])("does not accept factual-detail overrides for %s", (event) => {
  expect(
    JSON.stringify(
      notificationEmailCopy(event, {
        emailDetail: { en: "private sentinel", zh: "private sentinel" },
      }),
    ),
  ).not.toContain("sentinel");
});

it.each([
  { en: "only one language" },
  { en: " ", zh: "empty" },
  { en: "x".repeat(1001), zh: "too long" },
  { en: { name: "private sentinel" }, zh: "private sentinel" },
])("falls back safely for malformed email detail", (emailDetail) => {
  const copy = notificationEmailCopy("student_assignment_updated", {
    emailDetail,
  });
  expect(copy.description).toContain("Your weekly tutoring schedule was updated.");
  expect(copy.description).not.toContain("sentinel");
});

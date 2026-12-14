import { afterAll, beforeEach, expect, it } from "vitest";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import {
  informationCategories,
  notificationCategories,
  type NotificationCategory,
} from "~/lib/notification-categories";
import { createUnsubscribeToken } from "./unsubscribe-token";
import { getUnsubscribeStatus, unsubscribeFromEmail } from "./unsubscribe";

const userId = "unsubscribe-synthetic-owner";
const primary = "unsubscribe-primary@example.test";
const secondary = "unsubscribe-secondary@example.test";
beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await db.emailDelivery.deleteMany({ where: { userId } });
  await db.user.deleteMany({ where: { id: userId } });
  await db.user.create({
    data: {
      id: userId,
      email: primary,
      emailVerifiedAt: new Date(),
      emailMessages: true,
      emailInfo: true,
      emailReviewRequests: true,
      emailEventReminders: true,
      emailSecondaryRecipients: true,
    },
  });
  await db.accountEmail.create({
    data: { userId, email: secondary, verifiedAt: new Date() },
  });
});
afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    await db.emailDelivery.deleteMany({ where: { userId } });
    await db.user.deleteMany({ where: { id: userId } });
  } finally {
    await db.$disconnect();
  }
});
async function delivery(
  category = "messages",
  recipient = primary,
  preferenceTopic: NotificationCategory | null = null,
) {
  const row = await db.emailDelivery.create({
    data: {
      userId,
      category,
      preferenceTopic,
      recipient,
      event: category === "messages" ? "message_received" : "program_update",
    },
  });
  return { row, token: createUnsubscribeToken(row.id) };
}

it("status checks cannot change preferences or pending deliveries", async () => {
  const { row, token } = await delivery();
  const status = await getUnsubscribeStatus(token);
  expect(status).toMatchObject({
    status: "ready",
    category: "messages",
  });
  // Synthetic fixture user has every email flag true, so all categories remain actionable.
  expect(
    status.status === "ready" ? status.categories.length : 0,
  ).toBe(notificationCategories.length);

  // Turning off unpermitted staff categories hides them from non-staff status responses.
  await db.user.update({
    where: { id: userId },
    data: { emailReviewRequests: false, emailInfo: false },
  });
  const studentStatus = await getUnsubscribeStatus(token);
  expect(studentStatus.status).toBe("ready");
  if (studentStatus.status === "ready") {
    expect(studentStatus.categories.some((c) => c.category === "reviews")).toBe(
      false,
    );
    expect(
      studentStatus.categories.some((c) => c.category === "management"),
    ).toBe(false);
  }
  await db.user.update({
    where: { id: userId },
    data: { emailReviewRequests: true, emailInfo: true },
  });
  expect(
    status.status === "ready"
      ? status.categories.find((item) => item.category === "messages")
      : null,
  ).toEqual({
    category: "messages",
    enabled: true,
    locked: false,
    linked: true,
  });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: userId } })).emailMessages,
  ).toBe(true);
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }))
      .status,
  ).toBe("PENDING");
});

it("category unsubscribe applies to all recipient copies, preserves other preferences and is idempotent", async () => {
  const { token } = await delivery("messages", secondary);
  await delivery("messages");
  const { row: info } = await delivery("info");
  const { row: security } = await delivery("security");
  const original = await db.user.findUniqueOrThrow({ where: { id: userId } });
  expect(await unsubscribeFromEmail(token, "category")).toEqual({
    status: "unsubscribed",
    category: "messages",
    unsubscribedCategories: ["messages"],
  });
  expect(await unsubscribeFromEmail(token, "category")).toEqual({
    status: "unsubscribed",
    category: "messages",
    unsubscribedCategories: ["messages"],
  });
  expect(await getUnsubscribeStatus(token)).toMatchObject({
    status: "already-unsubscribed",
    category: "messages",
  });
  const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
  expect(user).toMatchObject({
    emailMessages: false,
    emailInfo: true,
    emailSecurity: original.emailSecurity,
    emailSecondaryRecipients: true,
  });
  expect(
    await db.emailDelivery.count({
      where: { userId, category: "messages", status: "SKIPPED" },
    }),
  ).toBe(2);
  expect(
    await db.emailDelivery.count({
      where: { id: { in: [info.id, security.id] }, status: "PENDING" },
    }),
  ).toBe(2);
});

it("selected scope disables only chosen categories, preserves unrelated info topics and badges, and rejects invalid lists", async () => {
  const { token } = await delivery("messages", primary, "messages");
  const { row: announcement } = await delivery("info", primary, "announcements");
  const { row: tutoring } = await delivery("info", primary, "tutoring");
  const { row: security } = await delivery("security");

  expect(await unsubscribeFromEmail(token, "selected", [])).toEqual({
    status: "invalid",
  });
  expect(
    await unsubscribeFromEmail(token, "selected", ["messages", "messages"]),
  ).toEqual({ status: "invalid" });

  expect(
    await unsubscribeFromEmail(token, "selected", [
      "messages",
      "announcements",
    ]),
  ).toEqual({
    status: "unsubscribed",
    category: "messages",
    unsubscribedCategories: ["messages", "announcements"],
  });

  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    include: { notificationPreferences: true },
  });
  expect(user.emailMessages).toBe(false);
  expect(user.emailInfo).toBe(true);
  expect(
    user.notificationPreferences.find((p) => p.category === "announcements"),
  ).toMatchObject({ badgeEnabled: true, emailEnabled: false });
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: announcement.id } }))
      .status,
  ).toBe("SKIPPED");
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: tutoring.id } }))
      .status,
  ).toBe("PENDING");
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: security.id } }))
      .status,
  ).toBe("PENDING");

  const after = await getUnsubscribeStatus(token);
  expect(after.status).toBe("already-unsubscribed");
  if (after.status !== "invalid") {
    expect(
      after.categories.find((c) => c.category === "announcements")?.enabled,
    ).toBe(false);
    expect(
      after.categories.find((c) => c.category === "tutoring")?.enabled,
    ).toBe(true);
  }

  // Selecting every information category also clears the legacy emailInfo fallback.
  expect(
    await unsubscribeFromEmail(token, "selected", [...informationCategories]),
  ).toMatchObject({
    status: "unsubscribed",
    unsubscribedCategories: [...informationCategories],
  });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: userId } })).emailInfo,
  ).toBe(false);
});

it("all optional scope disables every optional category but preserves essential mail", async () => {
  const { token } = await delivery("info");
  await delivery("messages");
  await delivery("information");
  await delivery("review");
  await delivery("reminder");
  const { row: security } = await delivery("security");
  expect(await unsubscribeFromEmail(token, "all")).toEqual({
    status: "unsubscribed",
    category: "info",
    unsubscribedCategories: [...notificationCategories],
  });
  expect(
    await db.user.findUniqueOrThrow({ where: { id: userId } }),
  ).toMatchObject({
    emailMessages: false,
    emailInfo: false,
    emailReviewRequests: false,
    emailEventReminders: false,
  });
  expect(
    await db.emailDelivery.count({ where: { userId, status: "SKIPPED" } }),
  ).toBe(5);
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: security.id } }))
      .status,
  ).toBe("PENDING");
});

it.each(["review", "reminder"])(
  "unsubscribes only %s copies without changing the other preferences",
  async (category) => {
    const { token } = await delivery(category);
    await delivery(category, secondary);
    const other = category === "review" ? "reminder" : "review";
    const { row } = await delivery(other);
    expect(await getUnsubscribeStatus(token)).toMatchObject({
      status: "ready",
      category,
    });
    await unsubscribeFromEmail(token, "category");
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.emailInfo).toBe(true);
    expect(user.emailMessages).toBe(true);
    expect(user.emailReviewRequests).toBe(category !== "review");
    expect(user.emailEventReminders).toBe(category !== "reminder");
    expect(
      await db.emailDelivery.count({
        where: { userId, category, status: "SKIPPED" },
      }),
    ).toBe(2);
    expect(
      (await db.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }))
        .status,
    ).toBe("PENDING");
  },
);

it.each(["security", "unknown"])(
  "rejects %s even with a valid signature",
  async (category) => {
    const { token } = await delivery(category);
    expect(await getUnsubscribeStatus(token)).toEqual({ status: "invalid" });
    expect(await unsubscribeFromEmail(token, "all")).toEqual({
      status: "invalid",
    });
    expect(
      await db.user.findUniqueOrThrow({ where: { id: userId } }),
    ).toMatchObject({ emailMessages: true, emailInfo: true });
  },
);

it.each(["removed", "unverified", "previous-primary", "deleted-delivery"])(
  "invalidates %s ownership without changing preferences",
  async (scenario) => {
    const { row, token } = await delivery("messages", secondary);
    if (scenario === "removed")
      await db.accountEmail.delete({ where: { email: secondary } });
    if (scenario === "unverified")
      await db.accountEmail.update({
        where: { email: secondary },
        data: { verifiedAt: null },
      });
    if (scenario === "previous-primary")
      await db.emailDelivery.update({
        where: { id: row.id },
        data: { previousPrimary: true },
      });
    if (scenario === "deleted-delivery")
      await db.emailDelivery.delete({ where: { id: row.id } });
    expect(await getUnsubscribeStatus(token)).toEqual({ status: "invalid" });
    expect(await unsubscribeFromEmail(token, "all")).toEqual({
      status: "invalid",
    });
    expect(
      await db.user.findUniqueOrThrow({ where: { id: userId } }),
    ).toMatchObject({ emailMessages: true, emailInfo: true });
  },
);

it("rolls back both preferences and skipped queue rows with the containing transaction", async () => {
  const { row, token } = await delivery();
  await expect(
    db.$transaction(async (tx) => {
      expect(await unsubscribeFromEmail(token, "all", tx)).toEqual({
        status: "unsubscribed",
        category: "messages",
        unsubscribedCategories: [...notificationCategories],
      });
      throw new Error("rollback synthetic unsubscribe");
    }),
  ).rejects.toThrow("rollback synthetic unsubscribe");
  expect(
    await db.user.findUniqueOrThrow({ where: { id: userId } }),
  ).toMatchObject({ emailMessages: true, emailInfo: true });
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }))
      .status,
  ).toBe("PENDING");
});

it("rejects retired history owners while preserving the permanent merge guard", async () => {
  const { token } = await delivery();
  // Roll back this fixture: real retired identities are deliberately undeletable.
  await expect(
    db.$transaction(async (tx) => {
      const survivor = await tx.user.create({
        data: { email: "unsubscribe-survivor@example.test" },
      });
      await tx.user.update({
        where: { id: userId },
        data: { mergedIntoId: survivor.id },
      });
      expect(await getUnsubscribeStatus(token, tx)).toEqual({
        status: "invalid",
      });
      expect(await unsubscribeFromEmail(token, "all", tx)).toEqual({
        status: "invalid",
      });
      throw new Error("rollback retired fixture");
    }),
  ).rejects.toThrow("rollback retired fixture");
});

it("returns locked without mutating preferences when scope=all and every category is admin-locked", async () => {
  const { row, token } = await delivery("messages");
  const allLocked = Object.fromEntries(
    notificationCategories.map((category) => [
      category,
      { emailLocked: true, badgeLocked: false },
    ]),
  );
  await expect(
    db.$transaction(async (tx) => {
      await tx.programSettings.upsert({
        where: { id: "program" },
        create: { id: "program", notificationLocks: allLocked },
        update: { notificationLocks: allLocked },
      });
      const result = await unsubscribeFromEmail(token, "all", tx);
      expect(result.status).toBe("locked");
      if (result.status === "locked") {
        expect(result.requiredRemaining).toBe(true);
        expect(result.categories.every((c) => c.locked && c.enabled)).toBe(true);
      }
      expect(
        await tx.user.findUniqueOrThrow({ where: { id: userId } }),
      ).toMatchObject({
        emailMessages: true,
        emailInfo: true,
        emailReviewRequests: true,
        emailEventReminders: true,
      });
      expect(
        (await tx.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }))
          .status,
      ).toBe("PENDING");
      throw new Error("rollback all-locked fixture");
    }),
  ).rejects.toThrow("rollback all-locked fixture");
});

it("rejects recovery-voided accounts for status checks and unsubscribe mutations", async () => {
  const { row, token } = await delivery("messages");
  await expect(
    db.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { recoveryVoidedAt: new Date() },
      });
      expect(await getUnsubscribeStatus(token, tx)).toEqual({
        status: "invalid",
      });
      expect(await unsubscribeFromEmail(token, "category", tx)).toEqual({
        status: "invalid",
      });
      expect(await unsubscribeFromEmail(token, "all", tx)).toEqual({
        status: "invalid",
      });
      expect(
        await unsubscribeFromEmail(token, "selected", ["messages"], tx),
      ).toEqual({
        status: "invalid",
      });
      expect(
        await tx.user.findUniqueOrThrow({ where: { id: userId } }),
      ).toMatchObject({ emailMessages: true, emailInfo: true });
      expect(
        (await tx.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }))
          .status,
      ).toBe("PENDING");
      throw new Error("rollback recovery-voided fixture");
    }),
  ).rejects.toThrow("rollback recovery-voided fixture");
});

it.each([
  {
    category: "messages",
    topic: "messages" as const,
    flag: "emailMessages" as const,
  },
  {
    category: "review",
    topic: "reviews" as const,
    flag: "emailReviewRequests" as const,
  },
  {
    category: "reminder",
    topic: "reminders" as const,
    flag: "emailEventReminders" as const,
  },
])(
  "category unsubscribe on topic-tagged $topic also disables legacy $flag and skips pending null-topic rows (#1015)",
  async ({ category, topic, flag }) => {
    const { row: tagged, token } = await delivery(category, primary, topic);
    const { row: legacy } = await delivery(category, secondary, null);
    const { row: unrelated } = await delivery("info", primary, null);

    expect(await unsubscribeFromEmail(token, "category")).toEqual({
      status: "unsubscribed",
      category: topic,
      unsubscribedCategories: [topic],
    });

    const user = await db.user.findUniqueOrThrow({
      where: { id: userId },
      include: { notificationPreferences: true },
    });
    expect(user[flag]).toBe(false);
    expect(user.emailInfo).toBe(true);
    expect(
      user.notificationPreferences.find((pref) => pref.category === topic),
    ).toMatchObject({ emailEnabled: false });
    expect(
      (await db.emailDelivery.findUniqueOrThrow({ where: { id: tagged.id } }))
        .status,
    ).toBe("SKIPPED");
    expect(
      (await db.emailDelivery.findUniqueOrThrow({ where: { id: legacy.id } }))
        .status,
    ).toBe("SKIPPED");
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: unrelated.id },
        })
      ).status,
    ).toBe("PENDING");
  },
);

it("category unsubscribe on a topic-tagged info sub-topic preserves legacy emailInfo and pending null-topic info rows (#1015)", async () => {
  const { row: tagged, token } = await delivery(
    "info",
    primary,
    "announcements",
  );
  const { row: legacyInfo } = await delivery("info", primary, null);

  expect(await unsubscribeFromEmail(token, "category")).toEqual({
    status: "unsubscribed",
    category: "announcements",
    unsubscribedCategories: ["announcements"],
  });

  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    include: { notificationPreferences: true },
  });
  expect(user.emailInfo).toBe(true);
  expect(
    user.notificationPreferences.find(
      (pref) => pref.category === "announcements",
    ),
  ).toMatchObject({ emailEnabled: false });
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: tagged.id } }))
      .status,
  ).toBe("SKIPPED");
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: legacyInfo.id } }))
      .status,
  ).toBe("PENDING");
});

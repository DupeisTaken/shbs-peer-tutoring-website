import { describe, expect, it, vi } from "vitest";
import {
  notificationCategories,
  type NotificationCategory,
} from "~/lib/notification-categories";
import type { DomainDb } from "~/server/transactions";
import { createUnsubscribeToken } from "./unsubscribe-token";
import { getUnsubscribeStatus, unsubscribeFromEmail } from "./unsubscribe";

type MockState = {
  user?: Partial<{
    id: string;
    role: string;
    canTranslate: boolean;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
    emailMessages: boolean;
    emailInfo: boolean;
    emailReviewRequests: boolean;
    emailEventReminders: boolean;
  }>;
  lockedCategories?: readonly NotificationCategory[];
  deliveryCategory?: string;
  preferenceTopic?: NotificationCategory | null;
  previousPrimary?: boolean;
};

function createMockDb(state: MockState = {}) {
  const userId = state.user?.id ?? "user-1";
  const recipient = "member@example.test";
  const deliveryRow = {
    id: "delivery-1",
    userId,
    recipient,
    category: state.deliveryCategory ?? "messages",
    preferenceTopic: state.preferenceTopic ?? null,
    previousPrimary: state.previousPrimary ?? false,
    user: {
      id: userId,
      role: state.user?.role ?? "HEAD",
      canTranslate: state.user?.canTranslate ?? false,
      suspendedAt: state.user?.suspendedAt ?? null,
      mergedIntoId: state.user?.mergedIntoId ?? null,
      recoveryVoidedAt: state.user?.recoveryVoidedAt ?? null,
      emailMessages: state.user?.emailMessages ?? true,
      emailInfo: state.user?.emailInfo ?? true,
      emailReviewRequests: state.user?.emailReviewRequests ?? true,
      emailEventReminders: state.user?.emailEventReminders ?? true,
      emails: [{ email: recipient, verifiedAt: new Date("2026-01-01T00:00:00Z") }],
      notificationPreferences: [],
    },
  };
  const lockSet = new Set(state.lockedCategories ?? []);
  const notificationLocks = Object.fromEntries(
    notificationCategories.map((category) => [
      category,
      { emailLocked: lockSet.has(category), badgeLocked: false },
    ]),
  );

  const spies = {
    userUpdate: vi.fn().mockResolvedValue({}),
    preferenceUpsert: vi.fn().mockResolvedValue({}),
    deliveryUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
  };

  const client = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
    emailDelivery: {
      findUnique: vi.fn().mockResolvedValue(deliveryRow),
      updateMany: spies.deliveryUpdateMany,
    },
    programSettings: {
      findUnique: vi.fn().mockResolvedValue({ notificationLocks }),
    },
    user: {
      update: spies.userUpdate,
    },
    notificationPreference: {
      upsert: spies.preferenceUpsert,
    },
  };

  return {
    db: client as unknown as DomainDb,
    token: createUnsubscribeToken(deliveryRow.id),
    spies,
  };
}

describe("email unsubscribe guards (#1034)", () => {
  it("returns locked with requiredRemaining and performs zero writes when scope=all and every category is admin-locked", async () => {
    const { db, token, spies } = createMockDb({
      lockedCategories: notificationCategories,
    });

    const result = await unsubscribeFromEmail(token, "all", db);

    expect(result.status).toBe("locked");
    if (result.status === "locked") {
      expect(result.category).toBe("messages");
      expect(result.requiredRemaining).toBe(true);
      expect(result.categories).toHaveLength(notificationCategories.length);
      expect(result.categories.every((c) => c.locked && c.enabled)).toBe(true);
    }
    expect(spies.userUpdate).not.toHaveBeenCalled();
    expect(spies.preferenceUpsert).not.toHaveBeenCalled();
    expect(spies.deliveryUpdateMany).not.toHaveBeenCalled();
  });

  it("still unsubscribes unlocked categories with requiredRemaining when scope=all and only some categories are locked", async () => {
    const { db, token, spies } = createMockDb({
      lockedCategories: ["messages"],
    });

    const result = await unsubscribeFromEmail(token, "all", db);

    expect(result).toEqual({
      status: "unsubscribed",
      category: "messages",
      unsubscribedCategories: notificationCategories.filter(
        (category) => category !== "messages",
      ),
      requiredRemaining: true,
    });
    expect(spies.userUpdate).toHaveBeenCalledTimes(1);
    expect(spies.preferenceUpsert).toHaveBeenCalled();
    expect(spies.deliveryUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("rejects recovery-voided accounts for getUnsubscribeStatus and all unsubscribeFromEmail scopes with zero writes", async () => {
    const { db, token, spies } = createMockDb({
      user: { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") },
    });

    expect(await getUnsubscribeStatus(token, db)).toEqual({
      status: "invalid",
    });
    expect(await unsubscribeFromEmail(token, "category", db)).toEqual({
      status: "invalid",
    });
    expect(await unsubscribeFromEmail(token, "all", db)).toEqual({
      status: "invalid",
    });
    expect(
      await unsubscribeFromEmail(token, "selected", ["messages"], db),
    ).toEqual({
      status: "invalid",
    });
    expect(spies.userUpdate).not.toHaveBeenCalled();
    expect(spies.preferenceUpsert).not.toHaveBeenCalled();
    expect(spies.deliveryUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    {
      deliveryCategory: "messages",
      preferenceTopic: "messages" as const,
      expectedFlag: { emailMessages: false },
      legacyCategory: "messages",
    },
    {
      deliveryCategory: "review",
      preferenceTopic: "reviews" as const,
      expectedFlag: { emailReviewRequests: false },
      legacyCategory: "review",
    },
    {
      deliveryCategory: "reminder",
      preferenceTopic: "reminders" as const,
      expectedFlag: { emailEventReminders: false },
      legacyCategory: "reminder",
    },
    {
      deliveryCategory: "weekly_schedule",
      preferenceTopic: "reminders" as const,
      expectedFlag: { emailEventReminders: false },
      legacyCategory: "reminder",
    },
  ])(
    "category unsubscribe on topic-tagged $preferenceTopic also disables legacy flag and skips legacy null-topic rows (#1015)",
    async ({ deliveryCategory, preferenceTopic, expectedFlag, legacyCategory }) => {
      const { db, token, spies } = createMockDb({
        deliveryCategory,
        preferenceTopic,
      });

      const result = await unsubscribeFromEmail(token, "category", db);

      expect(result).toEqual({
        status: "unsubscribed",
        category: preferenceTopic,
        unsubscribedCategories: [preferenceTopic],
      });
      expect(spies.userUpdate).toHaveBeenCalledWith({
        where: { id: "user-1" },
        data: expectedFlag,
      });
      expect(spies.preferenceUpsert).toHaveBeenCalledWith({
        where: {
          userId_category: { userId: "user-1", category: preferenceTopic },
        },
        create: {
          userId: "user-1",
          category: preferenceTopic,
          emailEnabled: false,
        },
        update: { emailEnabled: false },
      });
      expect(spies.deliveryUpdateMany).toHaveBeenCalledWith({
        where: {
          userId: "user-1",
          status: "PENDING",
          OR: [
            { preferenceTopic: { in: [preferenceTopic] } },
            { preferenceTopic: null, category: { in: [legacyCategory] } },
          ],
        },
        data: {
          status: "SKIPPED",
          completedAt: expect.any(Date) as Date,
          leaseUntil: null,
        },
      });
    },
  );

  it("category unsubscribe on a topic-tagged info sub-topic keeps legacy emailInfo enabled and legacy info rows pending (#1015)", async () => {
    const { db, token, spies } = createMockDb({
      deliveryCategory: "info",
      preferenceTopic: "announcements",
    });

    const result = await unsubscribeFromEmail(token, "category", db);

    expect(result).toEqual({
      status: "unsubscribed",
      category: "announcements",
      unsubscribedCategories: ["announcements"],
    });
    expect(spies.userUpdate).not.toHaveBeenCalled();
    expect(spies.deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        userId: "user-1",
        status: "PENDING",
        OR: [{ preferenceTopic: { in: ["announcements"] } }],
      },
      data: {
        status: "SKIPPED",
        completedAt: expect.any(Date) as Date,
        leaseUntil: null,
      },
    });
  });
});

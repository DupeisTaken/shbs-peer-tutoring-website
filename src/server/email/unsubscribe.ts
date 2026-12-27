import { db } from "~/server/db";
import { lockAccountProfile } from "~/server/account-profile";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { verifyUnsubscribeToken } from "./unsubscribe-token";
import {
  effectiveNotificationPreference,
  informationCategories,
  isCategoryPermittedForUser,
  isNotificationCategory,
  notificationCategories,
  notificationLockCategories,
  type LegacyNotificationPreferences,
  type NotificationCategory,
  type NotificationPreferenceValue,
} from "~/lib/notification-categories";

export type UnsubscribeCategory =
  | NotificationCategory
  | "info"
  | "review"
  | "reminder";
export type UnsubscribeScope = "category" | "all" | "selected";
export type UnsubscribeCategoryState = {
  category: NotificationCategory;
  enabled: boolean;
  locked: boolean;
  linked: boolean;
};
export type UnsubscribeStatus =
  | { status: "invalid" }
  | {
      status: "locked";
      category: UnsubscribeCategory;
      categories: UnsubscribeCategoryState[];
      requiredRemaining?: boolean;
    }
  | {
      status: "ready" | "already-unsubscribed";
      category: UnsubscribeCategory;
      categories: UnsubscribeCategoryState[];
      requiredRemaining?: boolean;
    };
export type UnsubscribeResult =
  | { status: "invalid" }
  | {
      status: "locked";
      category: UnsubscribeCategory;
      categories: UnsubscribeCategoryState[];
      requiredRemaining?: boolean;
    }
  | {
      status: "unsubscribed";
      category: UnsubscribeCategory;
      unsubscribedCategories: NotificationCategory[];
      requiredRemaining?: boolean;
    };

function deliveryTopics(delivery: {
  topic: NotificationCategory | null;
  category: UnsubscribeCategory;
}): readonly NotificationCategory[] {
  return delivery.topic
    ? [delivery.topic]
    : delivery.category === "messages"
      ? ["messages"]
      : delivery.category === "review"
        ? ["reviews"]
        : delivery.category === "reminder"
          ? ["reminders"]
          : informationCategories;
}

/** Resolve legacy boolean and null-topic stop flags from the unlocked target
 * topics. Single-topic categories (messages, reviews, reminders) align across
 * category, selected, and all scopes; legacy emailInfo stays gated so opting
 * out of one info sub-topic never disables unrelated legacy info mail. */
export function resolveLegacyUnsubscribeStops(input: {
  scope: UnsubscribeScope;
  deliveryTopic: NotificationCategory | null;
  deliveryCategory: UnsubscribeCategory;
  topics: readonly NotificationCategory[];
  locked: ReadonlySet<NotificationCategory>;
}) {
  const topicSet = new Set(input.topics);
  const unlockedInfo = informationCategories.filter(
    (topic) => !input.locked.has(topic),
  );
  const allUnlockedInfoSelected =
    unlockedInfo.length > 0 &&
    unlockedInfo.every((topic) => topicSet.has(topic));
  return {
    stopMessages: !input.locked.has("messages") && topicSet.has("messages"),
    stopInfo:
      (input.scope === "all" && unlockedInfo.length > 0) ||
      (input.scope === "category" &&
        !input.deliveryTopic &&
        input.deliveryCategory === "info" &&
        unlockedInfo.length > 0) ||
      (input.scope === "selected" && allUnlockedInfoSelected),
    stopReview: !input.locked.has("reviews") && topicSet.has("reviews"),
    stopReminders:
      !input.locked.has("reminders") && topicSet.has("reminders"),
  };
}

function buildCategoryStates(
  delivery: {
    row: {
      user: LegacyNotificationPreferences & {
        role: string;
        canTranslate: boolean;
        suspendedAt: Date | null;
        mergedIntoId: string | null;
        recoveryVoidedAt: Date | null;
        notificationPreferences: readonly NotificationPreferenceValue[];
      };
    };
    topic: NotificationCategory | null;
    category: UnsubscribeCategory;
  },
  locked: ReadonlySet<NotificationCategory>,
): UnsubscribeCategoryState[] {
  const linkedTopics = new Set(deliveryTopics(delivery));
  const states: UnsubscribeCategoryState[] = [];
  for (const category of notificationCategories) {
    const isLocked = locked.has(category);
    const isLinked = linkedTopics.has(category);
    const effective = effectiveNotificationPreference(
      delivery.row.user,
      category,
      delivery.row.user.notificationPreferences,
    );
    const permitted = isCategoryPermittedForUser(delivery.row.user, category);
    // Omit role-restricted categories the account does not hold permission for,
    // unless that category is linked by this email or still enabled to opt out of.
    if (!permitted && !isLinked && !effective.emailEnabled) continue;
    states.push({
      category,
      enabled: isLocked || effective.emailEnabled,
      locked: isLocked,
      linked: isLinked,
    });
  }
  return states;
}

export function isValidUnsubscribeCategoryList(
  value: unknown,
): value is NotificationCategory[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > notificationCategories.length
  )
    return false;
  const seen = new Set<NotificationCategory>();
  for (const item of value) {
    if (!isNotificationCategory(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

/** Legacy information rows map to the same preference; unknown categories fail closed. */
export function optionalEmailCategory(
  category: string,
): UnsubscribeCategory | null {
  return category === "messages" ||
    category === "review" ||
    category === "reminder"
    ? category
    : category === "weekly_schedule"
      ? "reminder"
      : ["info", "information", "monthly_hours"].includes(category)
        ? "info"
        : null;
}

async function eligibleDelivery(client: DomainDb, deliveryId: string) {
  const row = await client.emailDelivery.findUnique({
    where: { id: deliveryId },
    include: {
      user: { include: { emails: true, notificationPreferences: true } },
    },
  });
  if (
    !row?.user ||
    row.user.mergedIntoId ||
    row.user.recoveryVoidedAt ||
    row.previousPrimary
  )
    return null;
  const legacyCategory = optionalEmailCategory(row.category);
  const topic = isNotificationCategory(row.preferenceTopic)
    ? row.preferenceTopic
    : null;
  const category = legacyCategory ? (topic ?? legacyCategory) : null;
  // Retired, recovery-voided accounts and removed/unverified addresses cannot control current preferences.
  // A still-owned secondary address remains valid even if secondary delivery was disabled.
  const owned = row.user.emails.some(
    (address) => address.email === row.recipient && address.verifiedAt !== null,
  );
  return category && owned
    ? { row: { ...row, user: row.user }, category, topic }
    : null;
}

/** Link scanners and page previews perform only reads. No account identity is returned. */
export async function getUnsubscribeStatus(
  token: string,
  client: DomainDb = db,
): Promise<UnsubscribeStatus> {
  const id = verifyUnsubscribeToken(token);
  if (!id) return { status: "invalid" };
  const delivery = await eligibleDelivery(client, id);
  if (!delivery) return { status: "invalid" };
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
    select: { notificationLocks: true },
  });
  const locked = new Set(
    notificationLockCategories(settings?.notificationLocks)
      .filter((row) => row.emailLocked)
      .map((row) => row.category),
  );
  const categories = buildCategoryStates(delivery, locked);
  const topics = deliveryTopics(delivery).filter((topic) => !locked.has(topic));
  if (!topics.length)
    return {
      status: "locked",
      category: delivery.category,
      categories,
      ...(locked.size ? { requiredRemaining: true } : {}),
    };
  const enabled = topics.some(
    (topic) =>
      effectiveNotificationPreference(
        delivery.row.user,
        topic,
        delivery.row.user.notificationPreferences,
      ).emailEnabled,
  );
  return {
    status: enabled ? "ready" : "already-unsubscribed",
    category: delivery.category,
    categories,
    ...(locked.size ? { requiredRemaining: true } : {}),
  };
}

/** The signed delivery grants only disabling optional mail for its current owner. */
export async function unsubscribeFromEmail(
  token: string,
  scope: "category" | "all",
  client?: DomainDb,
): Promise<UnsubscribeResult>;
export async function unsubscribeFromEmail(
  token: string,
  scope: "selected",
  categories: readonly NotificationCategory[],
  client?: DomainDb,
): Promise<UnsubscribeResult>;
export async function unsubscribeFromEmail(
  token: string,
  scope: UnsubscribeScope,
  categoriesOrClient: readonly NotificationCategory[] | DomainDb = db,
  maybeClient: DomainDb = db,
): Promise<UnsubscribeResult> {
  if (scope !== "category" && scope !== "all" && scope !== "selected")
    return { status: "invalid" };
  const selectedCategories =
    scope === "selected" ? categoriesOrClient : undefined;
  if (
    scope === "selected" &&
    !isValidUnsubscribeCategoryList(selectedCategories)
  )
    return { status: "invalid" };
  const client: DomainDb =
    scope === "selected"
      ? maybeClient
      : Array.isArray(categoriesOrClient)
        ? db
        : (categoriesOrClient as DomainDb);
  const id = verifyUnsubscribeToken(token);
  if (!id) return { status: "invalid" };
  return inTransaction<UnsubscribeResult>(client, async (tx) => {
    // Match canonical lock order (username-namespace -> email-notifications-setting
    // -> account-profile) shared with program email settings and preference writers.
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "email-notifications-setting");
    const initial = await tx.emailDelivery.findUnique({
      where: { id },
      select: { userId: true },
    });
    if (!initial?.userId) return { status: "invalid" };
    // Match email removal/merge lock order, then re-check ownership under that lock.
    await lockAccountProfile(tx, initial.userId);
    const delivery = await eligibleDelivery(tx, id);
    if (delivery?.row.userId !== initial.userId) return { status: "invalid" };
    const settings = await tx.programSettings.findUnique({
      where: { id: "program" },
      select: { notificationLocks: true },
    });
    const locked = new Set(
      notificationLockCategories(settings?.notificationLocks)
        .filter((row) => row.emailLocked)
        .map((row) => row.category),
    );
    const requestedTopics: readonly NotificationCategory[] =
      scope === "all"
        ? notificationCategories
        : scope === "selected"
          ? (selectedCategories as readonly NotificationCategory[])
          : deliveryTopics(delivery);
    const topics = requestedTopics.filter((topic) => !locked.has(topic));
    if (!topics.length)
      return {
        status: "locked",
        category: delivery.category,
        categories: buildCategoryStates(delivery, locked),
        ...(locked.size ? { requiredRemaining: true } : {}),
      };
    const { stopMessages, stopInfo, stopReview, stopReminders } =
      resolveLegacyUnsubscribeStops({
        scope,
        deliveryTopic: delivery.topic,
        deliveryCategory: delivery.category,
        topics,
        locked,
      });
    const hasLegacyStop =
      stopMessages || stopInfo || stopReview || stopReminders;
    // Freeze required topics before changing a broad legacy fallback. Other legacy
    // information mail can then stop without losing the choices restored on unlock.
    if (stopInfo) {
      for (const category of informationCategories.filter((topic) =>
        locked.has(topic),
      )) {
        const original = effectiveNotificationPreference(
          delivery.row.user,
          category,
          delivery.row.user.notificationPreferences,
        );
        await tx.notificationPreference.upsert({
          where: { userId_category: { userId: initial.userId, category } },
          create: { userId: initial.userId, ...original },
          update: {},
        });
      }
    }
    if (hasLegacyStop) {
      await tx.user.update({
        where: { id: initial.userId },
        data: {
          ...(stopMessages ? { emailMessages: false } : {}),
          ...(stopInfo ? { emailInfo: false } : {}),
          ...(stopReview ? { emailReviewRequests: false } : {}),
          ...(stopReminders ? { emailEventReminders: false } : {}),
        },
      });
    }
    for (const category of topics) {
      await tx.notificationPreference.upsert({
        where: { userId_category: { userId: initial.userId, category } },
        create: { userId: initial.userId, category, emailEnabled: false },
        update: { emailEnabled: false },
      });
    }
    const legacyCategories = [
      ...(stopMessages ? ["messages"] : []),
      ...(stopInfo &&
      !informationCategories.some((category) => locked.has(category))
        ? ["info", "information", "monthly_hours"]
        : []),
      ...(stopReview ? ["review"] : []),
      ...(stopReminders ? ["reminder"] : []),
    ];
    // Include all verified recipient copies, including leased rows not yet sent. SMTP already
    // in flight cannot be recalled; future worker reads and enqueue triggers honor preferences.
    if (topics.length || legacyCategories.length) {
      await tx.emailDelivery.updateMany({
        where: {
          userId: initial.userId,
          status: "PENDING",
          OR: [
            ...(topics.length ? [{ preferenceTopic: { in: [...topics] } }] : []),
            ...(legacyCategories.length
              ? [
                  {
                    preferenceTopic: null,
                    category: { in: legacyCategories },
                  },
                ]
              : []),
          ],
        },
        data: { status: "SKIPPED", completedAt: new Date(), leaseUntil: null },
      });
    }
    return {
      status: "unsubscribed",
      category: delivery.category,
      unsubscribedCategories: [...topics],
      ...(locked.size ? { requiredRemaining: true } : {}),
    };
  });
}

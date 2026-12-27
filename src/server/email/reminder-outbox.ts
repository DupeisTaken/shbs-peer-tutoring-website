import type { Prisma } from "../../../generated/prisma";
import type { DomainDb } from "~/server/transactions";
import { parseAccountRequirementsContext } from "./account-requirements-reminder";
import { parseWeeklyScheduleContext } from "./weekly-schedule-reminder";

export type ReminderOutboxDelivery<
  TContext extends Prisma.InputJsonObject & { fingerprint: string } =
    Prisma.InputJsonObject & { fingerprint: string },
> = {
  userId: string;
  recipient: string;
  category: string;
  preferenceTopic: string | null;
  event: string;
  context: TContext;
  reminderKey: string;
  destination: string;
  availableAt: Date;
};

export type ReminderOutboxUpsertInput<
  TContext extends Prisma.InputJsonObject & { fingerprint: string } =
    Prisma.InputJsonObject & { fingerprint: string },
> =
  | {
      policy: "event";
      deliveries: readonly ReminderOutboxDelivery<TContext>[];
      now: Date;
    }
  | {
      policy: "accountRequirements";
      deliveries: readonly ReminderOutboxDelivery<TContext>[];
      now: Date;
    }
  | {
      policy: "weeklySchedule";
      deliveries: readonly ReminderOutboxDelivery<TContext>[];
      now: Date;
    };

function storedRawFingerprint(context: unknown): string | null {
  return context &&
    typeof context === "object" &&
    "fingerprint" in context &&
    typeof (context as { fingerprint?: unknown }).fingerprint === "string"
    ? (context as { fingerprint: string }).fingerprint
    : null;
}

/**
 * Bulk-insert reminder outbox rows (`skipDuplicates: true`) and selectively
 * refresh stale, unleased, unattempted snapshots (or revive unattempted
 * `SKIPPED` rows whose lease is null or expired) according to the 3-variant
 * category policy:
 * - `"event"`: inspects `PENDING | SKIPPED`, revives unattempted `SKIPPED`
 *   rows (including expired zombie leases) even when the fingerprint matches,
 *   resets `status`/`leaseUntil`/`attempts`/errors, and returns `created` and
 *   `refreshed` counts.
 * - `"accountRequirements"`: refreshes stale unleased `PENDING` snapshots via
 *   `parseAccountRequirementsContext` and revives unattempted `SKIPPED` rows
 *   (counted in `created` so callers include revived rows in `queued`) without
 *   mutating `SENT`/`FAILED`/`UNCERTAIN`/`CANCELLED` or attempted rows.
 * - `"weeklySchedule"`: refreshes stale unleased `PENDING` snapshots via
 *   `parseWeeklyScheduleContext` and revives unattempted `SKIPPED` rows
 *   (counted in `created` so callers include revived rows in `queued`) without
 *   mutating `SENT`/`FAILED`/`UNCERTAIN`/`CANCELLED` or attempted rows.
 */
export async function upsertReminderDeliveries<
  TContext extends Prisma.InputJsonObject & { fingerprint: string },
>(
  client: DomainDb,
  input: ReminderOutboxUpsertInput<TContext>,
): Promise<{ created: number; refreshed: number }> {
  const { policy, deliveries, now } = input;
  if (deliveries.length === 0) {
    return { created: 0, refreshed: 0 };
  }

  const created = (
    await client.emailDelivery.createMany({
      data: [...deliveries],
      skipDuplicates: true,
    })
  ).count;

  if (created >= deliveries.length) {
    return { created, refreshed: 0 };
  }

  let toRefresh = deliveries;
  const reviveKeys = new Set<string>();
  const hasFindMany = typeof client.emailDelivery.findMany === "function";
  if (hasFindMany) {
    const keys = deliveries.map((delivery) => delivery.reminderKey);
    const desiredByKey = new Map(
      deliveries.map((delivery) => [
        delivery.reminderKey,
        delivery.context.fingerprint,
      ]),
    );
    const staleKeys = new Set<string>();

    const existingRows = await client.emailDelivery.findMany({
      where: {
        reminderKey: { in: keys },
        status: { in: ["PENDING", "SKIPPED"] },
        attemptStartedAt: null,
        OR: [
          {
            status: "SKIPPED",
            OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
          },
          { status: "PENDING", leaseUntil: null },
        ],
      },
      select: { reminderKey: true, status: true, context: true },
    });

    if (policy === "event") {
      for (const row of existingRows) {
        if (
          !row.reminderKey ||
          (row.status !== undefined &&
            row.status !== "SKIPPED" &&
            row.status !== "PENDING")
        )
          continue;
        if (
          row.status === "SKIPPED" ||
          storedRawFingerprint(row.context) !==
            desiredByKey.get(row.reminderKey)
        ) {
          staleKeys.add(row.reminderKey);
        }
      }
    } else {
      for (const row of existingRows) {
        if (
          !row.reminderKey ||
          (row.status !== undefined &&
            row.status !== "SKIPPED" &&
            row.status !== "PENDING")
        )
          continue;
        if (row.status === "SKIPPED") {
          reviveKeys.add(row.reminderKey);
          staleKeys.add(row.reminderKey);
          continue;
        }
        const parsed =
          policy === "accountRequirements"
            ? parseAccountRequirementsContext(row.context)
            : parseWeeklyScheduleContext(row.context);
        if (parsed?.fingerprint !== desiredByKey.get(row.reminderKey)) {
          staleKeys.add(row.reminderKey);
        }
      }
    }

    toRefresh = staleKeys.size
      ? deliveries.filter((delivery) => staleKeys.has(delivery.reminderKey))
      : [];
  }

  let refreshed = 0;
  let revived = 0;
  for (const delivery of toRefresh) {
    if (policy === "event") {
      refreshed += (
        await client.emailDelivery.updateMany({
          where: {
            reminderKey: delivery.reminderKey,
            attemptStartedAt: null,
            OR: [
              {
                status: "SKIPPED",
                OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
              },
              {
                status: "PENDING",
                leaseUntil: null,
                NOT: {
                  context: {
                    path: ["fingerprint"],
                    equals: delivery.context.fingerprint,
                  },
                },
              },
            ],
          },
          data: {
            context: delivery.context,
            destination: delivery.destination,
            status: "PENDING",
            completedAt: null,
            leaseUntil: null,
            availableAt: now,
            attempts: 0,
            lastError: null,
          },
        })
      ).count;
    } else if (reviveKeys.has(delivery.reminderKey)) {
      revived += (
        await client.emailDelivery.updateMany({
          where: {
            reminderKey: delivery.reminderKey,
            status: "SKIPPED",
            attemptStartedAt: null,
            OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
          },
          data: {
            ...(policy === "accountRequirements"
              ? { recipient: delivery.recipient }
              : {}),
            context: delivery.context,
            destination: delivery.destination,
            status: "PENDING",
            completedAt: null,
            leaseUntil: null,
            availableAt: now,
            attempts: 0,
            lastError: null,
          },
        })
      ).count;
    } else if (policy === "accountRequirements") {
      refreshed += (
        await client.emailDelivery.updateMany({
          where: {
            reminderKey: delivery.reminderKey,
            status: "PENDING",
            leaseUntil: null,
            attemptStartedAt: null,
          },
          data: {
            recipient: delivery.recipient,
            context: delivery.context,
            destination: delivery.destination,
            availableAt: now,
          },
        })
      ).count;
    } else {
      refreshed += (
        await client.emailDelivery.updateMany({
          where: {
            reminderKey: delivery.reminderKey,
            status: "PENDING",
            leaseUntil: null,
            attemptStartedAt: null,
          },
          data: {
            context: delivery.context,
            destination: delivery.destination,
            availableAt: now,
          },
        })
      ).count;
    }
  }

  return { created: created + revived, refreshed };
}

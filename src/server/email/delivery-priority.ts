import { programDateTimeInput } from "~/lib/program-time";
import { nextCalendarDate } from "~/lib/school-calendar";

/** Matches Nodemailer `maxConnections` in `./sender.ts`. */
export const CHANNEL_CONCURRENCY = 3;

/**
 * Canonical delivery urgency tier shared by `deliverNotifications`,
 * `resendStuckEmails`, and property tests so security alerts, essential
 * service mail, and short-window reminders never starve behind bulk
 * info/announcement/calendar blasts.
 */
export function emailDeliveryPriorityRank(category: string): number {
  switch (category) {
    case "security":
      return 0;
    case "request_service":
    case "school_hours":
      return 1;
    case "reminder":
      return 2;
    case "review":
    case "messages":
      return 3;
    default:
      return 4;
  }
}

/**
 * Partition claimed deliveries into independent SECURITY and PROGRAM transport
 * lanes, grouping rows that share a `userId` (or anonymous recipient) into
 * serial per-recipient buckets so distinct users can saturate the bounded SMTP
 * pool concurrently without breaking mid-batch opt-out/unsubscribe or per-user
 * ordering invariants.
 */
export function partitionDeliveryLanes<
  T extends {
    id: string;
    category: string;
    userId: string | null;
    recipient: string;
  },
>(items: readonly T[]): { security: T[][]; program: T[][] } {
  const securityBuckets = new Map<string, T[]>();
  const programBuckets = new Map<string, T[]>();
  const security: T[][] = [];
  const program: T[][] = [];
  for (const item of items) {
    const isSecurity = item.category === "security";
    const map = isSecurity ? securityBuckets : programBuckets;
    const list = isSecurity ? security : program;
    const key = item.userId ? `user:${item.userId}` : `anon:${item.recipient}`;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
      list.push(bucket);
    }
    bucket.push(item);
  }
  return { security, program };
}

/**
 * Earliest local `YYYY-MM-DD` school-calendar date whose
 * `18:00 prevDay -> 12:00 day` advance reminder window has not already closed
 * at `now`.
 */
export function minEligibleSchoolCalendarDate(
  now: Date,
  timeZone: string,
): string {
  const wall = programDateTimeInput(now, timeZone);
  const today = wall.slice(0, 10);
  return wall >= `${today}T12:00` ? nextCalendarDate(today) : today;
}

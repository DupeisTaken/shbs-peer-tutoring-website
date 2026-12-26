/**
 * Helper to fan out in-app notifications. Node runtime only (uses the Prisma singleton).
 */
import { db } from "~/server/db";
import type { TransactionDb } from "~/server/transactions";
import {
  notifyUsers as notifyUsersWithClient,
  notifyAdmins as notifyAdminsWithClient,
  notifyTutors as notifyTutorsWithClient,
  notificationData,
  namedNotificationDetail,
  managementNotificationRecipients,
  managementReviewers,
  managementReviewSourceLink,
  type NotificationInput,
} from "./core";
export {
  notificationData,
  namedNotificationDetail,
  managementNotificationRecipients,
  managementReviewers,
  managementReviewSourceLink,
};
export type { NotificationInput } from "./core";

/** Create the same notification for each of the given user ids (de-duplicated, skips empty). */
export async function notifyUsers(
  userIds: readonly string[],
  data: NotificationInput,
  client: TransactionDb = db,
): Promise<void> {
  return notifyUsersWithClient(userIds, data, client);
}

/** Fan out to the event's current active management audience, with optional actor exclusion. */
export async function notifyAdmins(
  data: NotificationInput,
  opts?: { exclude?: string; headOnly?: boolean },
  client: TransactionDb = db,
): Promise<void> {
  return notifyAdminsWithClient(data, opts, client);
}

/** Notify the User accounts linked to the given Tutor ids (tutors without a login are skipped). */
export async function notifyTutors(
  tutorIds: readonly string[],
  data: NotificationInput,
  client: TransactionDb = db,
): Promise<void> {
  return notifyTutorsWithClient(tutorIds, data, client);
}

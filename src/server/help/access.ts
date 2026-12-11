import "server-only";

import { helpAccess } from "~/lib/help/access";
import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";

/** Resolve afresh for every page, image and PDF request. Never cache an account's
 * help allowlist across requests or infer permissions from a client-selected role. */
export async function getHelpAccess() {
  const session = await auth();
  if (!session?.user) return helpAccess(null);
  const [account, features] = await Promise.all([
    getRequestUser(session.user.id),
    getFeatures(db),
  ]);
  return helpAccess(account, features.CREW, session.historyAccessRevision ?? 0);
}

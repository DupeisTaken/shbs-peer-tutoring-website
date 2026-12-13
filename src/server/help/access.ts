import "server-only";

import type { Session } from "next-auth";
import { helpAccess, type HelpAccess } from "~/lib/help/access";
import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";

/** Resolve afresh for every page, image and PDF request. Never cache an account's
 * help allowlist across requests or infer permissions from a client-selected role. */
export async function getHelpAccess(
  resolvedSession?: Session | null,
): Promise<HelpAccess> {
  let session: Session | null;
  if (resolvedSession === undefined) {
    session = await auth();
  } else {
    session = resolvedSession;
  }
  if (!session?.user) return helpAccess(null);
  const [account, features] = await Promise.all([
    getRequestUser(session.user.id),
    getFeatures(db),
  ]);
  return helpAccess(account, features.CREW, session.historyAccessRevision ?? 0);
}

import { db } from "./db";
import { getRequestUser } from "./auth/request-user";
import { portalAccess } from "~/lib/portal-access";

/** Fresh server state is shared by page guards and APIs; never cache across requests.
 * Reuses the request-scoped `React.cache` snapshot from `auth()` when available. */
export async function accountPortalAccess(userId: string) {
  const cached = await getRequestUser(userId);
  if (cached) return portalAccess(cached);
  const account = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      tutorAccessRevoked: true,
      schoolDeparture: true,
    },
  });
  return portalAccess(account);
}

"use server";
import { signOut } from "~/server/auth";
import { withInFlightRequest } from "~/server/shutdown";

/** Explicit POST-only account switching retains the invitation. Tokens are data in one
 * fixed local destination; neither malformed inputs nor a forwarded URL can redirect off-site. */
export async function switchHistoryAccount(
  token: string,
  invitationId?: string,
): Promise<void> {
  return withInFlightRequest(async () => {
    const destination =
      invitationId && /^[a-z0-9]{1,128}$/i.test(invitationId)
        ? `/history/claim?invitation=${invitationId}`
        : /^[a-f0-9]{64}$/.test(token)
          ? `/history/claim?token=${token}`
          : "/history/claim";
    await signOut({ redirectTo: destination });
  });
}

"use server";

import { AuthError } from "next-auth";
import { z } from "zod";
import { cookies, headers } from "next/headers";
import { auth, signIn, signOut } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import { db } from "~/server/db";
import {
  inspectAccountInvitation,
  invitationEmailOwner,
  redeemAccountInvitation,
} from "~/server/auth/account-invitations";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";

const REGISTER_ACTION_WINDOW_MS = 15 * 60_000;
const REGISTER_ACTION_MAX_PER_IP = 60;
const REGISTER_ACTION_MAX_PER_INVITATION = 20;
const REGISTER_ACTION_MAX_GLOBAL = 300;

async function enforceRegisterActionRateLimit(
  action: "remember" | "resolve" | "signin",
  invitationId: string,
): Promise<void> {
  const ip = trustedClientIp(await headers());
  const ipLimit = rateLimit(`register-action:${action}:ip:${ip}`, {
    max: REGISTER_ACTION_MAX_PER_IP,
    windowMs: REGISTER_ACTION_WINDOW_MS,
  });
  if (!ipLimit.ok) {
    throw new Error(
      "Too many attempts. Please wait a few minutes and try again.",
    );
  }
  const idLimit = rateLimit(`register-action:${action}:id:${invitationId}`, {
    max: REGISTER_ACTION_MAX_PER_INVITATION,
    windowMs: REGISTER_ACTION_WINDOW_MS,
  });
  if (!idLimit.ok) {
    throw new Error(
      "Too many attempts. Please wait a few minutes and try again.",
    );
  }
  const globalLimit = rateLimit(`register-action:${action}:global`, {
    max: REGISTER_ACTION_MAX_GLOBAL,
    windowMs: REGISTER_ACTION_WINDOW_MS,
  });
  if (!globalLimit.ok) {
    throw new Error(
      "Too many attempts. Please wait a few minutes and try again.",
    );
  }
}

/** Keep the verified-browser handoff out of URLs and JavaScript storage. The code
 * is shareable authorization; only this short-lived HttpOnly cookie carries proof. */
export async function rememberInvitation(input: {
  invitationId: string;
  proof: string;
}) {
  return withInFlightRequest(async () => {
    const parsed = z
      .object({
        invitationId: z
          .string()
          .regex(/^[a-z0-9]+$/i)
          .max(128),
        proof: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(input);
    await enforceRegisterActionRateLimit("remember", parsed.invitationId);
    await inspectAccountInvitation(db, parsed);
    (await cookies()).set(`invitation-${parsed.invitationId}`, parsed.proof, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      // The short /register link redirects before rendering; only the canonical
      // account page needs proof. A /register cookie does not match /register-account.
      path: "/register-account",
      maxAge: 15 * 60,
    });
  });
}

/** Recover a valid browser-verified handoff cookie after manual code entry on /register-account. */
export async function resolveRememberedInvitation(
  invitationId: string,
): Promise<string | null> {
  return withInFlightRequest(async () => {
    const parsed = z
      .string()
      .regex(/^[a-z0-9]+$/i)
      .max(128)
      .safeParse(invitationId);
    if (!parsed.success) return null;
    const proof = (await cookies()).get(`invitation-${parsed.data}`)?.value;
    if (!proof || !/^[a-f0-9]{64}$/.test(proof)) return null;
    try {
      await enforceRegisterActionRateLimit("resolve", parsed.data);
      await inspectAccountInvitation(db, {
        invitationId: parsed.data,
        proof,
      });
      return proof;
    } catch {
      return null;
    }
  });
}

/** Mailbox-proof login is a separate, single-use Auth.js exchange. A failed session
 * response never repeats the participation write; the UI offers sign-in recovery. */
export async function invitationSignIn(input: {
  invitationId: string;
  proof: string;
}) {
  return withInFlightRequest(async () => {
    const parsed = z
      .object({
        invitationId: z.string().min(1).max(128),
        proof: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(input);
    await enforceRegisterActionRateLimit("signin", parsed.invitationId);
    const session = await auth();
    const details = await inspectAccountInvitation(db, {
      ...parsed,
      userId: session?.user.id,
    });
    async function acceptedSession() {
      if (
        details.kind === "LOGIN" &&
        !details.needsPassword &&
        !details.completed
      ) {
        const owner = await invitationEmailOwner(db, details.email);
        if (!owner) throw new Error("Invitation recipient changed");
        await redeemAccountInvitation(
          db,
          { ...parsed, reviewed: true, firstName: "", lastName: "" },
          owner.id,
          true,
        );
        return { signedIn: true, mfaRequired: false, completedLogin: true };
      }
      return {
        signedIn: true,
        mfaRequired: false,
        completedLogin: Boolean(details.completed && details.kind === "LOGIN"),
      };
    }
    if (!details.requiresSignIn) return acceptedSession();
    if (details.mfaRequired)
      return { signedIn: false, mfaRequired: true, completedLogin: false };
    try {
      await signIn("credentials", {
        intent: "account_invitation",
        ...parsed,
        redirect: false,
      });
      return acceptedSession();
    } catch (error) {
      if (error instanceof AuthError)
        return { signedIn: false, mfaRequired: false, completedLogin: false };
      throw error;
    }
  });
}

/** Explicit account switch retains the invitation destination without trusting an external URL. */
export async function switchInvitationAccount(invitationId: string) {
  const id = z.string().min(1).max(128).parse(invitationId);
  await signOut({
    redirectTo: `/signin?callbackUrl=${encodeURIComponent(`/register?invitation=${id}`)}`,
  });
}

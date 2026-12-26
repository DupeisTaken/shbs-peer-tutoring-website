"use server";

import { signOut } from "~/server/auth";
import { withInFlightRequest } from "~/server/shutdown";

/** Sign the current user out and return them to the public landing page. */
export async function signOutAction(): Promise<void> {
  return withInFlightRequest(async () => {
    await signOut({ redirectTo: "/" });
  });
}

/** Explicit account switching on shared devices; never sign a user out from a GET request. */
export async function switchToStudentSignin(): Promise<void> {
  return withInFlightRequest(async () => {
    await signOut({ redirectTo: "/signin" });
  });
}

const SIGNUP_SIGN_OUT_DESTINATIONS = new Set([
  "/tutee-signup",
  "/tutor-signup",
  "/crew-signup",
  "/viewer-signup",
  "/register-account",
]);

/** Sign out and return to an allowlisted public signup route so another person can register. */
export async function signOutToSignupPath(path: string): Promise<void> {
  return withInFlightRequest(async () => {
    const redirectTo = SIGNUP_SIGN_OUT_DESTINATIONS.has(path) ? path : "/";
    await signOut({ redirectTo });
  });
}

import { getTranslations } from "next-intl/server";

import { SignOutButtonClient } from "./sign-out-client";

/**
 * Sign-out control backed by a server action with client-side cross-tab
 * invalidation and offline/5xx error recovery. Used in the tutor and admin shells.
 */
export async function SignOutButton({ className }: { className?: string }) {
  const t = await getTranslations();
  return (
    <SignOutButtonClient
      label={t("components.signOut.label")}
      className={className}
    />
  );
}

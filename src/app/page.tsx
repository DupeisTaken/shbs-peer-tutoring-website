import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { APP_TITLE } from "~/server/branding";
import { sessionIdentity } from "~/lib/session-identity";
import {
  resolveSignedInLandingLinks,
  signedInLandingLinkLabels,
} from "~/lib/signed-in-landing-links";
import { LandingView } from "~/app/_components/landing-view";
import { renderSignedInWorkspaceHeader } from "~/app/_components/signed-in-workspace-header";

/**
 * Root route (`/`): always lands on Program Home.
 * Active suspended accounts still route directly to `/suspended` for appeal;
 * merged or recovery-voided sessions fall back to the public view; active
 * signed-in accounts receive the unified workspace header and role-aware link
 * replacements.
 */
export default async function Home() {
  const session = await auth();
  if (session?.user) {
    // Reuses the request-scoped `React.cache` user snapshot from `auth()` and loads
    // translations + program features in parallel instead of sequentially.
    const [account, t, features] = await Promise.all([
      getRequestUser(session.user.id),
      getTranslations(),
      getFeatures(db),
    ]);

    if (account && !account.mergedIntoId && !account.recoveryVoidedAt) {
      if (account.suspendedAt) redirect("/suspended");
      if (account.mustChangePassword === true || account.emailVerifiedAt === null)
        redirect("/onboarding/email");

      const signedInLinks = resolveSignedInLandingLinks({
        account,
        crewEnabled: features.CREW,
        labels: signedInLandingLinkLabels(t),
      });
      return (
        <LandingView
          signedInHeader={renderSignedInWorkspaceHeader({
            account,
            crewEnabled: features.CREW,
            t,
            href: "/",
            title: APP_TITLE,
            currentArea: "home",
            sessionIdentity: sessionIdentity(session),
          })}
          signedInLinks={signedInLinks}
        />
      );
    }
  }

  return <LandingView />;
}

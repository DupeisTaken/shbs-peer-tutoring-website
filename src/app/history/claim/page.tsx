import type { Metadata } from "next";
import { pageMetadata } from "~/server/branding-metadata";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { auth } from "~/server/auth";
import { HistoryClaim } from "./history-claim";
import { HistoryAccountSetup } from "./history-account-setup";
import { PublicFormPage } from "~/app/_components/public-form-page";
import { getSignedInWorkspaceHeader } from "~/app/_components/signed-in-workspace-header";
import { SUPPORT_EMAIL } from "~/server/branding";
import { switchHistoryAccount } from "./actions";

export async function generateMetadata(): Promise<Metadata> {
  return {
    ...(await pageMetadata("tuteeHistory.claimTitle")),
    robots: { index: false, follow: false },
    // The URL carries a history-claim capability token; never forward it as a referrer.
    referrer: "no-referrer",
  };
}

export default async function HistoryClaimPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; invitation?: string }>;
}) {
  const session = await auth();
  const t = await getTranslations("tuteeHistory");
  const params = await searchParams;
  const token = params.token ?? "";
  const invitationId = params.invitation;
  const signedInHeader = session?.user
    ? await getSignedInWorkspaceHeader({
        href: "/history/claim",
        title: t("claimTitle"),
        session,
      })
    : null;
  // Match inspection precedence so a different capability owns a fresh client
  // controller, including its confirmation, pending work and completion receipt.
  const capabilityKey = invitationId
    ? `invitation:${invitationId}`
    : `token:${token}`;
  // Keep the exact claim through the existing two-step sign-in flow. The token is
  // data in a fixed local route, never an arbitrary redirect destination.
  const destination = invitationId
    ? `/history/claim?invitation=${encodeURIComponent(invitationId)}`
    : `/history/claim?token=${encodeURIComponent(token)}`;
  return (
    <PublicFormPage
      title={t("claimTitle")}
      description={t("linkHelp")}
      backLabel={t("back")}
      header={signedInHeader ?? undefined}
      wide
    >
      {/* Separate independent claim, account-setup and support sections at the feature boundary. */}
      <div className="space-y-6">
        {session?.user && (
          <div className="flex flex-wrap justify-end gap-2">
            <form action={switchHistoryAccount.bind(null, token, invitationId)}>
              <button className="btn-secondary btn-sm min-h-11 lg:min-h-8 lg:py-0">
                {t("switchAccount")}
              </button>
            </form>
          </div>
        )}
        {session?.user ? (
          <HistoryClaim
            key={capabilityKey}
            token={token}
            invitationId={invitationId}
          />
        ) : (
          <>
            <section className="card space-y-4 p-5">
              <p>{t("signInHelp")}</p>
              <div className="flex flex-wrap gap-3">
                <Link
                  className="btn-primary min-h-11"
                  href={`/signin?callbackUrl=${encodeURIComponent(destination)}`}
                >
                  {t("signIn")}
                </Link>
                <Link
                  className="btn-secondary min-h-11"
                  href="/forgot-password"
                >
                  {t("recoverAccount")}
                </Link>
              </div>
            </section>
            {!invitationId && <HistoryAccountSetup key={token} token={token} />}
          </>
        )}
        <aside
          aria-label={t("supportNoticeLabel")}
          className="space-y-2 border-t border-slate-200 pt-4 text-sm"
        >
          <p>{t("historySupport")}</p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {SUPPORT_EMAIL && (
              <a
                className="link inline-flex min-h-11 items-center break-all"
                href={`mailto:${SUPPORT_EMAIL}`}
              >
                {SUPPORT_EMAIL}
              </a>
            )}
            <Link
              className="link inline-flex min-h-11 items-center"
              href="/privacy"
            >
              {t("privacy")}
            </Link>
          </div>
        </aside>
      </div>
    </PublicFormPage>
  );
}

import type { ReactNode } from "react";
import type { Session } from "next-auth";
import { getSignedInWorkspaceHeader } from "./signed-in-workspace-header";

/**
 * Server-only helper that resolves the shared signed-in workspace header props
 * for public signup and registration pages without a route-group layout wrapper.
 */
export async function getSignupPageHeader({
  t,
  session,
}: {
  t: (key: string) => string;
  session: Session | null;
}): Promise<{ headerTitle: string; header: ReactNode | undefined }> {
  const headerTitle = t("components.workspaceTitles.signupForms");
  const signedInHeader = session?.user
    ? await getSignedInWorkspaceHeader({
        href: "/",
        title: headerTitle,
        session,
      })
    : null;
  return {
    headerTitle,
    header: signedInHeader ?? undefined,
  };
}

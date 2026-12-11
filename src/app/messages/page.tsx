import { pageMetadata } from "~/server/branding-metadata";
import { getTranslations } from "next-intl/server";
import { WorkflowShell } from "~/app/_components/workflow-shell";
import { MessageInbox } from "~/app/_components/message-inbox";
import { redirect } from "next/navigation";
import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { messageDestination } from "~/lib/messaging";
export async function generateMetadata() {
  return pageMetadata("workflows.messages");
}

export default async function Page() {
  const [session, t] = await Promise.all([
    auth(),
    getTranslations("workflows"),
  ]);
  if (!session?.user) redirect("/signin");
  const user = await getRequestUser(session.user.id);
  if (!user) redirect("/signin");
  if (user.suspendedAt) redirect("/suspended");
  const destination = messageDestination(user.role);
  if (destination !== "/messages") redirect(destination);
  return (
    <WorkflowShell title={t("messages")}>
      <MessageInbox />
    </WorkflowShell>
  );
}

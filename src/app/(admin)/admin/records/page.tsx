import { pageMetadata } from "~/server/branding-metadata";
import { redirect } from "next/navigation";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { RecordTransfer } from "~/app/_components/record-transfer";
import { SessionPagePosition } from "~/app/_components/session-view-state";

export async function generateMetadata() {
  return pageMetadata("recordTransfer.title");
}

export default async function RecordsPage() {
  const session = await auth();
  if (!session?.user) redirect("/signin");
  const user = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !user ||
    !["HEAD", "ADMIN"].includes(user.role) ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt
  )
    redirect("/admin");
  return <><SessionPagePosition id="records" ready /><RecordTransfer /></>;
}

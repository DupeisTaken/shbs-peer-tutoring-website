import { pageMetadata } from "~/server/branding-metadata";
import { redirect } from "next/navigation";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { DatabaseInspector } from "~/app/_components/database-inspector";

export async function generateMetadata() {
  return pageMetadata("recordInspector.nav");
}

export default async function DatabasePage({
  searchParams,
}: {
  searchParams: Promise<{ table?: string; key?: string }>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/signin");
  const account = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !account ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt ||
    !["ADMIN", "HEAD"].includes(account.role)
  )
    redirect("/admin");
  const params = await searchParams;
  return (
    <DatabaseInspector
      initialTable={
        typeof params.table === "string" && params.table.length <= 100
          ? params.table
          : ""
      }
      initialKey={
        typeof params.key === "string" && params.key.length <= 4096
          ? params.key
          : ""
      }
    />
  );
}

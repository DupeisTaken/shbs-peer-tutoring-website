import { pageMetadata } from "~/server/branding-metadata";
import { redirect } from "next/navigation";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { HistoricalAcademicCorrections } from "~/app/_components/historical-academic-corrections";

export async function generateMetadata() {
  return pageMetadata("historicalAcademics.title");
}

export default async function AcademicCorrectionsPage({
  searchParams,
}: {
  searchParams: Promise<{ participantId?: string }>;
}) {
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
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    !["HEAD", "ADMIN", "COORDINATOR"].includes(user.role)
  )
    redirect("/admin");
  const query = await searchParams;
  return (
    <HistoricalAcademicCorrections
      coordinator={user.role === "COORDINATOR"}
      initialSearch={
        typeof query.participantId === "string"
          ? query.participantId.slice(0, 100)
          : ""
      }
    />
  );
}

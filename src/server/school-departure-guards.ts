import { TRPCError } from "@trpc/server";
import type { DomainDb } from "./transactions";
import { requireParticipantSourceParticipation } from "./participant-source-restrictions";

/** Shared by intake, restoration and assignment paths, including approval replay. */
export async function requireSchoolParticipation(db: DomainDb, userId: string) {
  const departure = await db.schoolDeparture.findUnique({ where: { userId } });
  if (departure?.reason)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "School departure is confirmed. Ask Head to review your return before participating.",
    });
}

/** Historical ownership is explicit and may contain more than the current student pointer. */
export async function requireStudentSchoolParticipation(
  db: DomainDb,
  tuteeId: string,
) {
  await requireParticipantSourceParticipation(db, "TUTEE", tuteeId);
}

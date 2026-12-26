import { z } from "zod";
import type { TransactionDb } from "~/server/transactions";
import { participantIdentity } from "./shared";

const participantPairingSchema = z.object({
  id: z.string(),
  tutorId: z.string(),
  termId: z.string(),
  subject: z.string(),
  tuteeIds: z.array(z.string()),
  schedule: z.string(),
});

export const participantSnapshotSchema = z.object({
  version: z.literal(1),
  kind: z.enum(["TUTOR", "TUTEE"]),
  id: z.string(),
  status: z.string(),
  termId: z.string().nullable(),
  bindingHash: z.string(),
  pairings: z.array(participantPairingSchema).max(200),
  children: z
    .array(
      z.object({
        id: z.string(),
        status: z.enum(["ACTIVE", "PENDING", "INACTIVE"]),
      }),
    )
    .max(400),
  memberships: z
    .array(
      z.object({
        pairingId: z.string(),
        tuteeId: z.string(),
        scheduleHash: z.string(),
        enrollmentHash: z.string(),
      }),
    )
    .max(400),
});

export async function participantOwnerIds(
  tx: TransactionDb,
  kind: "TUTOR" | "TUTEE",
  id: string,
  raw?: unknown,
): Promise<string[]> {
  const term = await tx.term.findFirst({
    where: { active: true },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const pairings =
    term && typeof tx.pairing?.findMany === "function"
      ? await tx.pairing.findMany({
          where: {
            termId: term.id,
            ...(kind === "TUTOR"
              ? { tutorId: id }
              : { tutees: { some: { tuteeId: id } } }),
          },
          include: {
            tutees: { orderBy: { tuteeId: "asc" } },
          },
          orderBy: { id: "asc" },
          take: 201,
        })
      : [];
  const parsed =
    raw !== undefined ? participantSnapshotSchema.safeParse(raw) : null;
  const saved = parsed?.success ? parsed.data : null;
  const tuteeIds = [
    ...new Set([
      ...(kind === "TUTEE" ? [id] : []),
      ...pairings.flatMap((row) => row.tutees.map((link) => link.tuteeId)),
      ...(saved?.pairings.flatMap((row) => row.tuteeIds) ?? []),
    ]),
  ].sort();
  const tutorIds = [
    ...new Set([
      ...(kind === "TUTOR" ? [id] : []),
      ...pairings.map((row) => row.tutorId),
      ...(saved?.pairings.map((row) => row.tutorId) ?? []),
    ]),
  ].sort();
  const ownerIds = new Set<string>();
  for (const sourceId of tutorIds) {
    const exists = await tx.tutor.findUnique({
      where: { id: sourceId },
      select: { id: true },
    });
    if (!exists) continue;
    for (const ownerId of (await participantIdentity(tx, "TUTOR", sourceId))
      .ownerIds)
      ownerIds.add(ownerId);
  }
  for (const sourceId of tuteeIds) {
    const exists = await tx.tutee.findUnique({
      where: { id: sourceId },
      select: { id: true },
    });
    if (!exists) continue;
    for (const ownerId of (await participantIdentity(tx, "TUTEE", sourceId))
      .ownerIds)
      ownerIds.add(ownerId);
  }
  return [...ownerIds].sort();
}

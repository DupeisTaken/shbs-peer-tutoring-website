import type { Prisma } from "../../../generated/prisma";
import { PROGRAM_PERIOD_LOCK } from "../lock-keys";
import { lockEntity } from "../transactions";
import {
  newContinuationOpening,
  settleContinuationOpening,
  updateContinuationOpening,
} from "./continuation-opening";

/** Production bootstrap creates configuration only, never demonstration people or attendance. */
export async function initializeProgram(
  tx: Prisma.TransactionClient,
  schoolYear: string,
  quarter: "Q1" | "Q2" | "Q3" | "Q4",
) {
  if (
    !/^\d{2}-\d{2}$/.test(schoolYear) ||
    (Number(schoolYear.slice(0, 2)) + 1) % 100 !== Number(schoolYear.slice(3))
  )
    throw new Error(
      "School year must be consecutive years, for example 26-27.",
    );
  await lockEntity(tx, PROGRAM_PERIOD_LOCK);
  const active = await tx.term.findFirst({ where: { active: true } });
  if (active) return active;
  const existing = await tx.term.findUnique({
    where: { schoolYear_quarter: { schoolYear, quarter } },
  });
  if (existing)
    return updateContinuationOpening(tx, existing.id, { active: true });
  const now = new Date();
  const created = await tx.term.create({
    data: {
      schoolYear,
      quarter,
      name: `${schoolYear} ${quarter}`,
      active: true,
      ...newContinuationOpening(null, { schoolYear, quarter }, false, now),
    },
  });
  return settleContinuationOpening(tx, created.id, now);
}

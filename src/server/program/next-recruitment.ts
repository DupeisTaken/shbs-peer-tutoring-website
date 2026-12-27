import { TRPCError } from "@trpc/server";
import type { NextRecruitmentPreparation, Prisma, Term } from "../../../generated/prisma";
import {
  nextRecruitmentRefreshEvidenceSchema,
  sameNextRecruitmentTarget,
  type NextRecruitmentPreparationEvidence,
  type NextRecruitmentRefreshEvidence,
  type NextRecruitmentTarget,
  type PrepareNextRecruitmentInput,
} from "~/lib/next-recruitment";
import { nextPeriod, periodLabel } from "~/lib/period";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { isSerializationFailure } from "~/server/auth/username-snapshot";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { databaseScope, isPrismaTransactionClient } from "~/server/db-scope";
import {
  hasActiveTransactionScope,
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { DEFAULT_FEATURES, type FeatureKey } from "./features";

/** Run a consistent lock-free read-only snapshot in RepeatableRead.
 * When composing inside a caller-owned transaction or databaseScope, inherits
 * that boundary without issuing SET TRANSACTION READ ONLY. */
export async function inReadOnlySnapshot<T>(
  db: DomainDb,
  work: (tx: TransactionDb) => Promise<T>,
): Promise<T> {
  const ownsTransaction =
    "$transaction" in db &&
    !databaseScope.getStore() &&
    !hasActiveTransactionScope() &&
    !isPrismaTransactionClient(db);
  return inTransaction(
    db,
    async (tx) => {
      if (ownsTransaction) {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      }
      return work(tx);
    },
    { isolationLevel: "RepeatableRead" },
  );
}

/** All period-dependent writers take the period barrier before the source and timezone. */
export async function lockNextRecruitment(tx: TransactionDb) {
  await lockEntity(tx, "program:period");
  // Approval decisions may already own a Serializable snapshot before waiting on the
  // advisory lock. The source-row fence makes a concurrent committed writer abort
  // that stale snapshot, including when no preparation row existed at capture time.
  try {
    await tx.$queryRaw`SELECT "id" FROM "Term" WHERE "active" = true ORDER BY "id" FOR UPDATE`;
  } catch (error) {
    if (isSerializationFailure(error)) conflict("NEXT_RECRUITMENT_CHANGED");
    throw error;
  }
  await lockEntity(tx, "program-timezone");
}

/** Must run under the period barrier; excluded from user evidence for audience independence. */
export async function advanceNextRecruitmentFence(tx: TransactionDb) {
  await tx.term.updateMany({
    where: { active: true },
    data: { nextRecruitmentRevision: { increment: 1 } },
  });
}

/** Admission before waiting is insufficient: freeze and recheck the live actor after the barrier. */
export async function assertNextRecruitmentActor(
  tx: TransactionDb,
  userId: string,
  allowedRoles: readonly string[] = ["HEAD"],
  options?: { skipActorLock?: boolean },
) {
  if (!options?.skipActorLock) {
    try {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR SHARE`;
    } catch (error) {
      if (isSerializationFailure(error)) conflict("NEXT_RECRUITMENT_CHANGED");
      throw error;
    }
  }
  const actor = await tx.user.findUnique({ where: { id: userId },
    select: { id: true, name: true, username: true, role: true, suspendedAt: true, mergedIntoId: true, recoveryVoidedAt: true, refreshAuthorityRevision: true } });
  if (!actor || actor.suspendedAt || actor.mergedIntoId || actor.recoveryVoidedAt || !allowedRoles.includes(actor.role))
    throw new TRPCError({ code: "FORBIDDEN", message: "Your current role cannot apply this change." });
  return actor;
}

function conflict(message: string): never {
  throw new TRPCError({ code: "CONFLICT", message });
}

function preparationEvidence(
  row: NextRecruitmentPreparation | undefined,
): NextRecruitmentPreparationEvidence | null {
  if (!row) return null;
  return {
    version: row.version,
    opensAt: row.opensAt,
    timeZone: row.timeZone,
    target: {
      sourceTermId: row.sourceTermId,
      sourceSchoolYear: row.sourceSchoolYear,
      sourceQuarter: row.sourceQuarter,
      destinationSchoolYear: row.destinationSchoolYear,
      destinationQuarter: row.destinationQuarter,
      semesterMode: row.semesterMode,
      modeRevision: row.modeRevision,
    },
  };
}

function destinationEvidence(term: Term | null): NextRecruitmentRefreshEvidence["destination"] {
  return term ? {
    termId: term.id,
    tutor: { enabled: term.tutorSignupEnabled, opensAt: term.tutorSignupOpensAt,
      closesAt: term.tutorSignupClosesAt, previewUrl: term.tutorSignupPreviewUrl },
    tutee: { enabled: term.signupEnabled, opensAt: term.signupOpensAt,
      closesAt: term.signupClosesAt, previewUrl: term.signupPreviewUrl },
  } : null;
}

function storedFeatureChanges(
  features: NonNullable<NextRecruitmentRefreshEvidence["stagedFeatures"]>,
) {
  // Storing an untouched default has the same effect as leaving the row absent.
  // Keep revisions so a real edit and reversal still require a new review.
  return features.filter(
    ({ key, enabled, pendingEnabled, revision }) =>
      revision !== 0 ||
      pendingEnabled !== null ||
      enabled !== DEFAULT_FEATURES[key as FeatureKey],
  );
}

/** Read source, staged mode and both preparation rows. Callers performing writes
 * or authoritative refreshes must hold the period barrier first. */
async function readNextRecruitmentSnapshot(db: DomainDb) {
  const source = await db.term.findFirst({
    where: { active: true }, orderBy: { createdAt: "desc" },
  });
  if (!source) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Create an active program period first." });
  const features = await db.programFeature.findMany({
    select: { key: true, enabled: true, pendingEnabled: true, revision: true },
    orderBy: { key: "asc" },
  });
  const mode = features.find((row) => row.key === "QUARTER_SYSTEM");
  const semesterMode = !(mode?.pendingEnabled ?? mode?.enabled ?? true);
  const destination = nextPeriod(source, semesterMode);
  const target: NextRecruitmentTarget = {
    sourceTermId: source.id,
    sourceSchoolYear: source.schoolYear,
    sourceQuarter: source.quarter,
    destinationSchoolYear: destination.schoolYear,
    destinationQuarter: destination.quarter,
    semesterMode,
    modeRevision: mode?.revision ?? 0,
  };
  const [rows, timeZone, existingDestination] = await Promise.all([
    db.nextRecruitmentPreparation.findMany({ where: { sourceTermId: source.id } }),
    getProgramTimeZone(db),
    db.term.findUnique({ where: { schoolYear_quarter: destination } }),
  ]);
  const preparations = {
    tutor: preparationEvidence(rows.find((row) => row.audience === "tutor")),
    tutee: preparationEvidence(rows.find((row) => row.audience === "tutee")),
  };
  const refreshEvidence: NextRecruitmentRefreshEvidence = {
    target, timeZone, preparations, destination: destinationEvidence(existingDestination),
    stagedFeatures: storedFeatureChanges(features),
  };
  const withState = (row: NextRecruitmentPreparationEvidence | null) => row ? {
    ...row, matchesTarget: sameNextRecruitmentTarget(row.target, target),
  } : null;
  return {
    target,
    currentName: periodLabel(source, !(mode?.enabled ?? true)),
    nextName: periodLabel(destination, semesterMode),
    timeZone,
    preparations: { tutor: withState(preparations.tutor), tutee: withState(preparations.tutee) },
    refreshEvidence,
  };
}

function readLockedNextRecruitment(tx: TransactionDb) {
  return readNextRecruitmentSnapshot(tx);
}

/** Read a consistent next-recruitment snapshot in RepeatableRead without taking
 * exclusive write locks. All write paths still acquire `lockNextRecruitment` authoritatively. */
export async function readNextRecruitment(db: DomainDb) {
  return inReadOnlySnapshot(db, (tx) => readNextRecruitmentSnapshot(tx));
}

function assertOpeningFits(opensAt: Date | null, closesAt: Date | null) {
  // Past openings are valid: activation then opens immediately, subject to other intake gates.
  if (opensAt && closesAt && opensAt >= closesAt)
    throw new TRPCError({ code: "BAD_REQUEST", message: "NEXT_RECRUITMENT_CLOSING_CONFLICT" });
}

/** Proposal capture and direct/application writes share identical locked validation. */
export async function validateNextRecruitmentWrite(tx: TransactionDb, input: PrepareNextRecruitmentInput) {
  await lockNextRecruitment(tx);
  const snapshot = await readLockedNextRecruitment(tx);
  if (!sameNextRecruitmentTarget(input.expectedTarget, snapshot.target))
    conflict("NEXT_RECRUITMENT_TARGET_CHANGED");
  if (input.expectedTimeZone !== snapshot.timeZone)
    conflict("NEXT_RECRUITMENT_TIME_ZONE_CHANGED");
  const preparation = snapshot.refreshEvidence.preparations[input.audience];
  if (input.expectedVersion !== (preparation?.version ?? 0))
    conflict("NEXT_RECRUITMENT_CHANGED");
  const destinationClosesAt = snapshot.refreshEvidence.destination?.[input.audience].closesAt ?? null;
  assertOpeningFits(input.opensAt, destinationClosesAt);
  // Only this audience is captured for saves: a Tutor proposal does not invalidate a Tutee one.
  return { target: snapshot.target, currentName: snapshot.currentName, nextName: snapshot.nextName,
    timeZone: snapshot.timeZone, preparation, destinationClosesAt };
}

export async function saveNextRecruitment(
  db: DomainDb,
  input: PrepareNextRecruitmentInput,
  actor: { id: string; name?: string | null },
) {
  return inTransaction(db, async (tx) => {
    const before = await validateNextRecruitmentWrite(tx, input);
    await lockUsernameNamespace(tx);
    const currentActor = await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
    const actorName =
      currentActor.name !== undefined || currentActor.username !== undefined
        ? (currentActor.name ?? currentActor.username ?? null)
        : (actor.name ?? null);
    const target = before.target;
    const data = {
      sourceSchoolYear: target.sourceSchoolYear,
      sourceQuarter: target.sourceQuarter,
      destinationSchoolYear: target.destinationSchoolYear,
      destinationQuarter: target.destinationQuarter,
      semesterMode: target.semesterMode,
      modeRevision: target.modeRevision,
      opensAt: input.opensAt,
      timeZone: before.timeZone,
      updatedById: actor.id,
      updatedByName: actorName,
    };
    const row = await tx.nextRecruitmentPreparation.upsert({
      where: { sourceTermId_audience: { sourceTermId: target.sourceTermId, audience: input.audience } },
      create: { sourceTermId: target.sourceTermId, audience: input.audience, createdById: actor.id, ...data },
      update: { ...data, version: { increment: 1 } },
    });
    await advanceNextRecruitmentFence(tx);
    const after = preparationEvidence(row)!;
    await tx.auditLog.create({ data: {
      userId: actor.id, userName: actorName,
      entity: "NextRecruitmentPreparation", entityId: `${target.sourceTermId}:${input.audience}`,
      operation: "program.prepareNextRecruitment",
      action: `Prepared ${input.audience} opening for ${periodLabel({ schoolYear: target.destinationSchoolYear, quarter: target.destinationQuarter }, target.semesterMode)}`,
      details: JSON.parse(JSON.stringify({ audience: input.audience, before, after, currentIntakePreserved: true })) as Prisma.InputJsonValue,
    } });
    return { ...after, matchesTarget: true };
  });
}

function comparableRefreshEvidence(evidence: NextRecruitmentRefreshEvidence) {
  const parsed = nextRecruitmentRefreshEvidenceSchema.parse(evidence);
  return JSON.stringify({
    ...parsed,
    // Authorizations already stored before this rule may include default rows.
    stagedFeatures: parsed.stagedFeatures && storedFeatureChanges(parsed.stagedFeatures),
  });
}

function assertSnapshotMatchesEvidence(
  snapshot: Awaited<ReturnType<typeof readNextRecruitmentSnapshot>>,
  evidence: NextRecruitmentRefreshEvidence,
) {
  if (!sameNextRecruitmentTarget(evidence.target, snapshot.target))
    conflict("NEXT_RECRUITMENT_TARGET_CHANGED");
  if (comparableRefreshEvidence(evidence) !== comparableRefreshEvidence(snapshot.refreshEvidence))
    conflict("NEXT_RECRUITMENT_CHANGED");
  for (const audience of ["tutor", "tutee"] as const) {
    const row = snapshot.preparations[audience];
    if (row && !row.matchesTarget) conflict("NEXT_RECRUITMENT_STALE_TARGET");
    if (row) assertOpeningFits(row.opensAt, snapshot.refreshEvidence.destination?.[audience].closesAt ?? null);
  }
  return snapshot;
}

/** Refresh must recheck the reviewed effects before archiving or activating anything. */
export async function validateNextRecruitmentRefresh(
  tx: DomainDb,
  evidence: NextRecruitmentRefreshEvidence,
  options: { readOnly: true },
): Promise<Awaited<ReturnType<typeof readNextRecruitmentSnapshot>>>;
export async function validateNextRecruitmentRefresh(
  tx: TransactionDb,
  evidence: NextRecruitmentRefreshEvidence,
  options?: { prelocked?: boolean; readOnly?: false },
): Promise<Awaited<ReturnType<typeof readNextRecruitmentSnapshot>>>;
export async function validateNextRecruitmentRefresh(
  tx: DomainDb,
  evidence: NextRecruitmentRefreshEvidence,
  options?: { prelocked?: boolean; readOnly?: boolean },
) {
  if (options?.readOnly) {
    const snapshot = await readNextRecruitmentSnapshot(tx);
    return assertSnapshotMatchesEvidence(snapshot, evidence);
  }
  if (!options?.prelocked) await lockNextRecruitment(tx);
  const snapshot = await readLockedNextRecruitment(tx);
  return assertSnapshotMatchesEvidence(snapshot, evidence);
}

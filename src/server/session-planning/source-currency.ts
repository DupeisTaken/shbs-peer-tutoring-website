import type { Prisma } from "../../../generated/prisma";
import { isExtraSourcePlan } from "~/lib/session-planning";
import { lockPlanningSources } from "./source-locks";
import type { TransactionDb } from "~/server/transactions";
import { reconcileCohortExcusesOnLifecycleChange } from "./tutee-excuse-reconciliation";
import { supersededPairingIds, transferredPlanIsCurrent } from "~/server/participant-execution";
import { type Plan, planInclude, sourcePairingInclude, expectedAssignmentRoster, ids } from "./core";


/** One source snapshot per invalidation pass, read only after every source fence.
 * Planning, period and source locks remain held until the caller commits; cohort
 * state is deliberately not reused here. Isolated mutation checks stay fresh.
 */
export async function loadSourceEvidence(
  tx: TransactionDb,
  plans: Plan[],
  options?: { readOnly?: boolean },
) {
  const readOnly = options?.readOnly ?? false;
  let freshPlans: Plan[];
  if (readOnly) {
    // Callers already loaded `plans` within the same RepeatableRead read snapshot;
    // avoid acquiring locks or issuing redundant sessionPlan reloads.
    freshPlans = plans;
  } else {
    await lockPlanningSources(
      tx,
      plans.map((plan) => ({
        tutorId: plan.tutorId,
        tuteeIds: plan.participants.map((person) => person.tuteeId),
        pairingIds: plan.assignments.map((row) => row.pairingId),
      })),
      { skipUserLock: true },
    );
    freshPlans = [];
    for (let offset = 0; offset < plans.length; offset += 500) {
      freshPlans.push(
        ...(await tx.sessionPlan.findMany({
          where: {
            id: {
              in: plans.slice(offset, offset + 500).map((plan) => plan.id),
            },
          },
          include: planInclude,
        })),
      );
    }
  }
  const pairingIds = [
    ...new Set(
      freshPlans.flatMap((plan) =>
        plan.assignments.map((row) => row.pairingId),
      ),
    ),
  ];
  const accountIds = [
    ...new Set(
      freshPlans.flatMap((plan) =>
        plan.tutor.user ? [plan.tutor.user.id] : [],
      ),
    ),
  ];
  const departed = new Set<string>();
  if (typeof tx.schoolDeparture?.findMany === "function") {
    for (let offset = 0; offset < accountIds.length; offset += 500) {
      for (const row of await tx.schoolDeparture.findMany({
        where: { userId: { in: accountIds.slice(offset, offset + 500) } },
        select: { userId: true, reason: true },
      }))
        if (row.reason) departed.add(row.userId);
    }
  }
  const pairings: Prisma.PairingGetPayload<{
    include: typeof sourcePairingInclude;
  }>[] = [];
  const continuations: {
    targetPairingId: string | null;
    tuteeId: string;
    assignedAt: Date | null;
  }[] = [];
  const oldest = freshPlans.length
    ? new Date(
        freshPlans.reduce(
          (minimum, plan) => Math.min(minimum, plan.createdAt.getTime()),
          Infinity,
        ),
      )
    : null;
  for (let offset = 0; offset < pairingIds.length; offset += 500) {
    const batch = pairingIds.slice(offset, offset + 500);
    pairings.push(
      ...(await tx.pairing.findMany({
        where: { id: { in: batch } },
        include: sourcePairingInclude,
        orderBy: { id: "asc" },
      })),
    );
    if (
      oldest &&
      typeof tx.studentContinuationAssignment?.findMany === "function"
    )
      continuations.push(
        ...(await tx.studentContinuationAssignment.findMany({
          where: {
            targetPairingId: { in: batch },
            status: "ASSIGNED",
            assignedAt: { gt: oldest },
          },
          select: { targetPairingId: true, tuteeId: true, assignedAt: true },
        })),
      );
  }
  const pairingsById = new Map(pairings.map((row) => [row.id, row]));
  const continuationsByPairingId = new Map<
    string,
    {
      targetPairingId: string | null;
      tuteeId: string;
      assignedAt: Date | null;
    }[]
  >();
  for (const row of continuations) {
    if (!row.targetPairingId) continue;
    let bucket = continuationsByPairingId.get(row.targetPairingId);
    if (!bucket) {
      bucket = [];
      continuationsByPairingId.set(row.targetPairingId, bucket);
    }
    bucket.push(row);
  }
  const groupIds = [
    ...new Set(
      pairings.flatMap((row) => (row.groupId ? [row.groupId] : [])),
    ),
  ];
  const groupMembers = new Map<string, Set<string>>();
  if (groupIds.length) {
    const superseded = await supersededPairingIds(tx);
    for (let offset = 0; offset < groupIds.length; offset += 500) {
      const members = await tx.pairing.findMany({
        where: {
          id: { notIn: superseded },
          groupId: { in: groupIds.slice(offset, offset + 500) },
        },
        select: { id: true, groupId: true },
      });
      for (const member of members) {
        if (!member.groupId) continue;
        let set = groupMembers.get(member.groupId);
        if (!set) {
          set = new Set();
          groupMembers.set(member.groupId, set);
        }
        set.add(member.id);
      }
    }
  }
  const executions = new Map<
    string,
    Prisma.SessionPlanExecutionGetPayload<Record<string, never>>
  >();
  if (typeof tx.sessionPlanExecution?.findMany === "function") {
    for (let offset = 0; offset < freshPlans.length; offset += 500) {
      const batch = freshPlans.slice(offset, offset + 500).map((plan) => plan.id);
      for (const row of await tx.sessionPlanExecution.findMany({
        where: { planId: { in: batch } },
      })) {
        executions.set(row.planId, row);
      }
    }
  }
  return {
    plans: new Map(freshPlans.map((plan) => [plan.id, plan])),
    executions,
    departed,
    pairingsById,
    groupMembers,
    continuationsByPairingId,
  };
}

type SourceEvidence = Awaited<ReturnType<typeof loadSourceEvidence>>;


/** Compare assignment evidence, not mutable personal names or inbox addresses. */
export async function sourceIsCurrent(
  tx: TransactionDb,
  plan: Plan,
  allowEndedTerm = false,
  evidence?: SourceEvidence,
  readOnly = false,
) {
  if (evidence) {
    const fresh = evidence.plans.get(plan.id);
    if (!fresh) return false;
    plan = fresh;
  }
  // A reviewed execution successor has its own exact roster/ownership check.
  // Batch absence is authoritative within this fenced snapshot: no per-plan query.
  const transferred = await transferredPlanIsCurrent(tx, plan, allowEndedTerm, undefined, evidence ? evidence.executions.get(plan.id) ?? null : undefined, readOnly);
  if (transferred !== null) return transferred;
  if (!evidence && !readOnly) {
    const tuteeIds = plan.participants.map((person) => person.tuteeId).sort();
    const pairingIds = plan.assignments.map((row) => row.pairingId).sort();
    // Active planning participants' User rows are locked before lockSessionPlanning
    // via lockPlanningEntry / lockActivePlanningUsers.
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=${plan.tutorId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id=ANY(${tuteeIds}::text[]) ORDER BY id FOR SHARE`;
    // Parent UPDATE locks also fence insertion of new roster joins through their FK;
    // join-row SHARE locks fence removals. Re-read after waiting for either writer.
    await tx.$queryRaw`SELECT id FROM "Pairing" WHERE id=ANY(${pairingIds}::text[]) ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`SELECT "pairingId","tuteeId" FROM "PairingTutee" WHERE "pairingId"=ANY(${pairingIds}::text[]) ORDER BY "pairingId","tuteeId" FOR SHARE`;
    plan = await tx.sessionPlan.findUniqueOrThrow({
      where: { id: plan.id },
      include: planInclude,
    });
  }
  if (
    (!plan.term.active && !allowEndedTerm) ||
    plan.tutor.status !== "ACTIVE" ||
    !plan.tutor.user ||
    plan.tutor.user.role === "VIEWER" ||
    plan.tutor.user.suspendedAt ||
    plan.tutor.user.tutorAccessRevoked ||
    plan.tutor.user.mergedIntoId ||
    plan.tutor.user.recoveryVoidedAt
  )
    return false;
  if (
    evidence
      ? evidence.departed.has(plan.tutor.user.id)
      : Boolean(
          (
            await tx.schoolDeparture.findUnique({
              where: { userId: plan.tutor.user.id },
            })
          )?.reason,
        )
  )
    return false;
  // Ended, published lessons retain their captured roster instead of using today's enrollment.
  if (!plan.term.active && allowEndedTerm) return true;
  return assignmentSourceMatches(tx, plan, undefined, evidence, allowEndedTerm, readOnly);
}


/**
 * Check whether a single SessionPlan's source pairing/tutor/roster is still current.
 * When `readOnly` is true, performs zero row locks (safe inside RepeatableRead reads
 * and after `tutee:*` locks under a `session-planning` fence).
 */
export async function isSessionPlanSourceCurrent(
  tx: TransactionDb,
  planId: string,
  options?: { allowEndedTerm?: boolean; readOnly?: boolean },
): Promise<boolean> {
  if (typeof tx.sessionPlan?.findUnique !== "function") return true;
  const plan = await tx.sessionPlan.findUnique({
    where: { id: planId },
    include: planInclude,
  });
  if (!plan) return false;
  return sourceIsCurrent(
    tx,
    plan,
    options?.allowEndedTerm ?? false,
    undefined,
    options?.readOnly ?? false,
  );
}


/**
 * Filter a batch of SessionPlan IDs to those whose source pairing/tutor/roster
 * is still current. When `readOnly` is true, performs zero row locks.
 */
export async function filterCurrentSessionPlanIds(
  tx: TransactionDb,
  planIds: readonly string[],
  options?: { allowEndedTerm?: boolean; readOnly?: boolean },
): Promise<Set<string>> {
  const uniqueIds = [...new Set(planIds)];
  if (uniqueIds.length === 0) return new Set();
  if (typeof tx.sessionPlan?.findMany !== "function") {
    return new Set(uniqueIds);
  }
  const allowEndedTerm = options?.allowEndedTerm ?? false;
  const readOnly = options?.readOnly ?? false;
  const plans: Plan[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += 500) {
    plans.push(
      ...(await tx.sessionPlan.findMany({
        where: { id: { in: uniqueIds.slice(offset, offset + 500) } },
        include: planInclude,
      })),
    );
  }
  const current = new Set<string>();
  const evidence =
    plans.length > 0 && typeof tx.pairing?.findMany === "function"
      ? await loadSourceEvidence(tx, plans, { readOnly })
      : undefined;
  for (const plan of plans) {
    if (await sourceIsCurrent(tx, plan, allowEndedTerm, evidence, readOnly)) {
      current.add(plan.id);
    }
  }
  return current;
}


/** Delegate to the lock-free tutee-excuse reconciliation module without creating
 * a runtime cycle between session-planning/index and tutee-excuse. */
export async function reconcileCohortExcuses(
  tx: TransactionDb,
  params: {
    cohortId: string;
    tuteeIds?: readonly string[];
    includeRejected?: boolean;
    preserveExcuseCardsForTuteeIds?: readonly string[];
    reason: string;
    now: Date;
    notifiedRemovalReviewTuteeIds?: Set<string>;
  },
) {
  if (typeof tx.sessionTuteeExcuse?.findMany !== "function") return;
  await reconcileCohortExcusesOnLifecycleChange(tx, {
    ...params,
    filterCurrentPlanIds: filterCurrentSessionPlanIds,
  });
}


/** Consent deltas preserve a publication; an unrelated roster edit starts a new
 * publication revision. Account availability does not itself mint revisions. */
export async function assignmentSourceMatches(
  tx: TransactionDb,
  plan: Plan,
  addition?: { pairingId: string; tuteeId: string },
  evidence?: SourceEvidence,
  allowEndedTerm = false,
  readOnly = false,
) {
  const transferred = await transferredPlanIsCurrent(tx, plan, allowEndedTerm, addition, evidence ? evidence.executions.get(plan.id) ?? null : undefined, readOnly);
  if (transferred !== null) return transferred;
  const pairingIds = plan.assignments.map((row) => row.pairingId);
  const rows = evidence
    ? pairingIds
        .map((id) => evidence.pairingsById.get(id))
        .filter((row): row is NonNullable<typeof row> => row !== undefined)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    : await tx.pairing.findMany({
        where: { id: { in: plan.assignments.map((row) => row.pairingId) } },
        include: sourcePairingInclude,
        orderBy: { id: "asc" },
      });
  if (rows.length !== plan.assignments.length) return false;
  // Live recurring plans and pairing-backed extra anchors must match their
  // current teaching unit: combining an individual pairing, splitting a group,
  // or changing group membership retires future plans/pending requests for the
  // superseded shape while leaving ended/agreed extra sessions intact.
  if (!allowEndedTerm && (plan.kind === "REGULAR" || isExtraSourcePlan(plan))) {
    if (rows.length === 1) {
      if (rows[0]!.groupId !== null) return false;
    } else if (rows.length > 1) {
      const groupId = rows[0]!.groupId;
      if (!groupId || !rows.every((row) => row.groupId === groupId)) return false;
      const liveMembers = evidence
        ? evidence.groupMembers.get(groupId)
        : new Set(
            (
              await tx.pairing.findMany({
                where: {
                  id: { notIn: await supersededPairingIds(tx) },
                  groupId,
                },
                select: { id: true },
              })
            ).map((member) => member.id),
          );
      if (
        liveMembers?.size !== rows.length ||
        !rows.every((row) => liveMembers.has(row.id))
      )
        return false;
    }
  }
  const laterContinuations = evidence
    ? pairingIds.flatMap((pairingId) =>
        (evidence.continuationsByPairingId.get(pairingId) ?? []).filter(
          (row) => row.assignedAt !== null && row.assignedAt > plan.createdAt,
        ),
      )
    : await tx.studentContinuationAssignment.findMany({
        where: {
          targetPairingId: { in: pairingIds },
          status: "ASSIGNED",
          assignedAt: { gt: plan.createdAt },
        },
        select: { targetPairingId: true, tuteeId: true },
      });
  return rows.every((row) => {
    const before = plan.assignments.find(
      (item) => item.pairingId === row.id,
    )!;
    const expected = expectedAssignmentRoster({
      pairingId: row.id,
      originalTuteeIds: ids(before.tuteeIds),
      continuationMembers: plan.continuationMembers,
      laterContinuations,
      addition,
    });
    return (
      row.tutorId === plan.tutorId &&
      row.termId === plan.termId &&
      row.subject === before.subject &&
      JSON.stringify(row.tutees.map((item) => item.tuteeId).sort()) ===
        JSON.stringify(expected)
    );
  });
}

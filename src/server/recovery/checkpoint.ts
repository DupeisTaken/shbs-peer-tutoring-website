import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createHash } from "node:crypto";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { recordAudit } from "~/server/audit/record";
import { auditActorScope, databaseScope } from "~/server/db-scope";
import {
  inTransaction,
  isSerializationOrSnapshotConflict,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { recoveryHash, recoveryJson } from "./capture";
import {
  checkpointAdapterIds,
  UnsupportedCheckpointSnapshot,
  type CheckpointActor,
  type CheckpointAdapter,
  type CheckpointAdapterId,
  type CheckpointCapture,
  type CheckpointContext,
  type CheckpointPlan,
  type CheckpointScopeEntity,
} from "./checkpoint-contract";
import { attendanceCheckpointAdapter } from "./adapters/attendance";
import { cardCheckpointAdapter } from "./adapters/card";
import {
  participantOwnerIds,
  tutorCheckpointAdapter,
  tuteeCheckpointAdapter,
} from "./adapters/participant";
import {
  studentWorkflowCheckpointAdapter,
  studentWorkflowOwnerIds,
} from "./adapters/student-workflow";
import { studentQuarterWithdrawalCheckpointAdapter } from "./adapters/student-quarter-withdrawal";
import { resolveQuarterWithdrawalProfileLockIds } from "~/server/student-quarter-withdrawal";
import { programRefreshCheckpointAdapter } from "./adapters/program-refresh";
import {
  participantIdentity,
  preservedCheckpointChange,
} from "./adapters/shared";
import {
  cancelRecoveryDeliveryEffects,
  inspectRecoveryDeliveryEffects,
  recoveryDeliveryRootIds,
} from "./delivery-effects";

const adapters: Record<CheckpointAdapterId, CheckpointAdapter> = {
  PARTICIPANT_TUTOR: tutorCheckpointAdapter,
  PARTICIPANT_TUTEE: tuteeCheckpointAdapter,
  STUDENT_WORKFLOW: studentWorkflowCheckpointAdapter,
  STUDENT_QUARTER_WITHDRAWAL: studentQuarterWithdrawalCheckpointAdapter,
  ATTENDANCE: attendanceCheckpointAdapter,
  CARD: cardCheckpointAdapter,
  PROGRAM_REFRESH: programRefreshCheckpointAdapter,
};
const id = z.string().trim().min(1).max(200);
export const captureCheckpointInput = z
  .object({ adapter: z.enum(checkpointAdapterIds), sourceId: id })
  .strict();
export const restoreCheckpointInput = z
  .object({
    checkpointId: id,
    expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    clientKey: z.string().uuid(),
    reason: z.string().trim().min(5).max(2000),
  })
  .strict();
const scopeSchema = z
  .array(
    z
      .object({
        entity: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
        recordId: id,
      })
      .strict(),
  )
  .max(1000);

const programRefreshOwnerSnapshotSchema = z.object({
  tutors: z.array(z.object({ id: z.string() })).default([]),
  tutees: z.array(z.object({ id: z.string() })).default([]),
  departures: z.array(z.object({ userId: z.string() })).default([]),
});

export async function resolveCheckpointProfileLockIds(
  tx: TransactionDb,
  adapterId: CheckpointAdapterId,
  sourceId: string,
  raw: unknown,
  actorId: string | null,
): Promise<string[]> {
  if (adapterId === "PARTICIPANT_TUTOR") {
    if (
      typeof tx.term?.findFirst !== "function" ||
      typeof tx.tutorProfileOwnership?.findUnique !== "function"
    )
      return [];
    return participantOwnerIds(tx, "TUTOR", sourceId, raw);
  }
  if (adapterId === "PARTICIPANT_TUTEE") {
    if (
      typeof tx.term?.findFirst !== "function" ||
      typeof tx.studentProfileOwnership?.findUnique !== "function"
    )
      return [];
    return participantOwnerIds(tx, "TUTEE", sourceId, raw);
  }
  if (adapterId === "STUDENT_WORKFLOW") {
    const owners = await studentWorkflowOwnerIds(tx, sourceId, raw);
    // Both restoreStudentSignupAnswers and automatic checkpoint wrappers
    // (editStudentSignupAnswers, unassignStudentSignup -> lockedOwnedSignup) lock
    // actor's account profile FOR UPDATE. Always pre-lock actorId upfront so
    // checkpoint capture never upgrades FOR SHARE -> FOR UPDATE.
    return [...new Set([...owners, ...(actorId ? [actorId] : [])])].sort();
  }
  if (adapterId === "STUDENT_QUARTER_WITHDRAWAL") {
    // Pre-lock withdrawal owner account profiles and User FOR UPDATE rows BEFORE
    // adapter.lock -> lockQuarterWithdrawalScope acquires course-catalogue/session-planning
    // so capture never inverts catalogue -> account-profile or self-upgrades actor.id.
    return resolveQuarterWithdrawalProfileLockIds(tx, sourceId, raw);
  }
  if (adapterId === "PROGRAM_REFRESH") {
    const [tutors, links] = await Promise.all([
      tx.tutor.findMany({
        where: { status: { in: ["ACTIVE", "PENDING"] } },
        select: { id: true },
        orderBy: { id: "asc" },
        take: 1001,
      }),
      tx.pairingTutee.findMany({
        where: { pairing: { termId: sourceId } },
        select: { tuteeId: true },
        orderBy: [{ pairingId: "asc" }, { tuteeId: "asc" }],
        take: 401,
      }),
    ]);
    const tutees = await tx.tutee.findMany({
      where: {
        OR: [
          { status: { in: ["ACTIVE", "PENDING"] } },
          { id: { in: links.map((link) => link.tuteeId) } },
        ],
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: 1001,
    });
    const parsed =
      raw !== undefined
        ? programRefreshOwnerSnapshotSchema.safeParse(raw)
        : null;
    const saved = parsed?.success ? parsed.data : null;
    const tutorIds = [
      ...new Set([
        ...tutors.map((row) => row.id),
        ...(saved?.tutors.map((row) => row.id) ?? []),
      ]),
    ].sort();
    const tuteeIds = [
      ...new Set([
        ...tutees.map((row) => row.id),
        ...(saved?.tutees.map((row) => row.id) ?? []),
      ]),
    ].sort();
    const ownerIds = new Set<string>(
      saved?.departures.map((row) => row.userId) ?? [],
    );
    for (const tutorId of tutorIds) {
      const exists = await tx.tutor.findUnique({
        where: { id: tutorId },
        select: { id: true },
      });
      if (!exists) continue;
      for (const ownerId of (await participantIdentity(tx, "TUTOR", tutorId))
        .ownerIds)
        ownerIds.add(ownerId);
    }
    for (const tuteeId of tuteeIds) {
      const exists = await tx.tutee.findUnique({
        where: { id: tuteeId },
        select: { id: true },
      });
      if (!exists) continue;
      for (const ownerId of (await participantIdentity(tx, "TUTEE", tuteeId))
        .ownerIds)
        ownerIds.add(ownerId);
    }
    return [...ownerIds].sort();
  }
  if (adapterId === "CARD" || adapterId === "ATTENDANCE") {
    // Card/attendance corrections may remove or reinstate tutees through
    // syncPunishmentRemoval(..., { prelockedProfiles: true }). Pre-lock the same
    // raw + consolidated owner set correctCardReview/correctAttendance would lock,
    // before adapter.lock takes catalogue -> planning -> tutee:* (#1105).
    const rawTuteeIds: string[] = [];
    if (adapterId === "CARD") {
      if (typeof tx.disciplinaryCard?.findUnique !== "function") return [];
      const card = await tx.disciplinaryCard.findUnique({
        where: { id: sourceId },
        select: { tuteeId: true },
      });
      if (card) rawTuteeIds.push(card.tuteeId);
    } else {
      if (
        typeof tx.session?.findUnique !== "function" ||
        typeof tx.session?.findMany !== "function"
      )
        return [];
      const session = await tx.session.findUnique({
        where: { id: sourceId },
        select: { id: true, mergeGroupId: true },
      });
      if (session) {
        const primaryId = session.mergeGroupId ?? session.id;
        const block = await tx.session.findMany({
          where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
          select: { tutees: { select: { tuteeId: true } } },
        });
        for (const row of block)
          for (const tt of row.tutees) rawTuteeIds.push(tt.tuteeId);
      }
    }
    if (!rawTuteeIds.length) return [];
    const { resolveTuteeLockPlan } = await import("~/server/corrections/card");
    return (await resolveTuteeLockPlan(tx, actorId ?? "", rawTuteeIds))
      .profileLockUserIds;
  }
  return [];
}

/** Pre-lock target account-profile:* advisory locks in sorted order, then lock
 * [actorId, ...targetIds] User rows in ascending ID order (FOR UPDATE for targets,
 * FOR SHARE only if actorId is not a target) so adapters never upgrade FOR SHARE -> FOR UPDATE. */
export async function lockCheckpointActorAndProfiles(
  tx: TransactionDb,
  actorId: string | null,
  targetOwnerIds: readonly string[],
) {
  const sortedTargets = [...new Set(targetOwnerIds)].sort();
  for (const targetId of sortedTargets) {
    await lockEntity(tx, `account-profile:${targetId}`);
  }
  const targetSet = new Set(sortedTargets);
  const rowLockIds = [
    ...new Set([...(actorId ? [actorId] : []), ...sortedTargets]),
  ].sort();
  for (const userId of rowLockIds) {
    if (targetSet.has(userId)) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR SHARE`;
    }
  }
}

async function currentActor(
  tx: TransactionDb,
  actorId: string,
  allowed: readonly string[],
  lock = false,
) {
  if (lock)
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=${actorId} FOR SHARE`;
  const actor = await tx.user.findUnique({
    where: { id: actorId },
    select: {
      id: true,
      name: true,
      username: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !actor ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt ||
    !allowed.includes(actor.role)
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Current management authority is required for this checkpoint.",
    });
  return actor;
}
function adapterFor(adapter: string) {
  const key = z.enum(checkpointAdapterIds).safeParse(adapter);
  if (!key.success)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Unsupported checkpoint adapter cannot be restored.",
    });
  return adapters[key.data];
}
function orderedScope(scope: CheckpointScopeEntity[]) {
  const entries = scopeSchema.parse([
    ...new Map(
      scope.map((entry) => [`${entry.entity}:${entry.recordId}`, entry]),
    ).values(),
  ]);
  return entries.sort((a, b) =>
    `${a.entity}:${a.recordId}`.localeCompare(`${b.entity}:${b.recordId}`),
  );
}

/** Capture is prospective metadata under the same domain barriers as mutation.
 * It grants no membership, proves no consent and never reconstructs legacy history. */
export async function captureRecoveryCheckpoint(
  db: DomainDb,
  raw: z.input<typeof captureCheckpointInput>,
  actor: CheckpointActor,
) {
  return captureCheckpoint(db, raw, actor, false);
}
async function captureCheckpoint(
  db: DomainDb,
  raw: z.input<typeof captureCheckpointInput>,
  actor: CheckpointActor | null,
  automatic: boolean,
  allowedRoles?: readonly string[],
  options?: { prelockedProfiles?: boolean },
) {
  const input = captureCheckpointInput.parse(raw);
  const adapter = adapters[input.adapter];
  return inTransaction(
    db,
    async (tx) => {
      if (input.adapter === "ATTENDANCE") await lockAttendanceSchedule(tx);
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      if (!options?.prelockedProfiles) {
        const targetOwnerIds = await resolveCheckpointProfileLockIds(
          tx,
          input.adapter,
          input.sourceId,
          undefined,
          actor?.id ?? null,
        );
        await lockCheckpointActorAndProfiles(
          tx,
          actor?.id ?? null,
          targetOwnerIds,
        );
      }
      let principal: Awaited<ReturnType<typeof currentActor>> | null = null;
      if (actor) {
        principal = await currentActor(
          tx,
          actor.id,
          allowedRoles ??
            (automatic
              ? [
                  "STUDENT",
                  "VIEWER",
                  "CREW",
                  "TUTOR",
                  "COORDINATOR",
                  "ADMIN",
                  "HEAD",
                ]
              : input.adapter === "PROGRAM_REFRESH"
                ? ["ADMIN", "HEAD"]
                : ["COORDINATOR", "ADMIN", "HEAD"]),
          false,
        );
      } else if (!automatic) throw new TRPCError({ code: "FORBIDDEN" });
      let captured: CheckpointCapture;
      let schemaVersion = 1;
      let scope: CheckpointScopeEntity[];
      try {
        await adapter.lock(tx, input.sourceId);
        captured = await adapter.capture(tx, input.sourceId);
        scope = orderedScope([
          { entity: adapter.sourceEntity, recordId: input.sourceId },
          ...captured.scope,
        ]);
      } catch (error) {
        if (
          !automatic ||
          !(
            error instanceof UnsupportedCheckpointSnapshot ||
            error instanceof z.ZodError
          )
        )
          throw error;
        schemaVersion = 0;
        captured = {
          snapshot: { unsupportedSnapshot: true, adapter: adapter.id },
          scope: [],
        };
        scope = [{ entity: adapter.sourceEntity, recordId: input.sourceId }];
      }
      const [clock] = await tx.$queryRaw<
        Array<{ transactionId: string }>
      >`SELECT txid_current()::text AS "transactionId"`;
      if (!clock)
        throw new Error("Checkpoint transaction identity unavailable");
      const action = await tx.recoveryAction.create({
        data: {
          kind: "DOMAIN_CHECKPOINT",
          applicationId: null,
          before: captured.snapshot,
        },
      });
      const checkpoint = await tx.recoveryCheckpoint.create({
        data: {
          actionId: action.id,
          schemaVersion,
          adapter: adapter.id,
          adapterVersion: adapter.version,
          sourceEntity: adapter.sourceEntity,
          sourceId: input.sourceId,
          capturedById: actor?.id ?? "SYSTEM",
          captureTransactionId: clock.transactionId,
          scope: recoveryJson(scope),
        },
      });
      await tx.recoveryTrackedEntity.createMany({
        data: scope.map((entry) => ({ actionId: action.id, ...entry })),
      });
      await tx.recoveryEvent.create({
        data: {
          id: createHash("md5")
            .update(`${action.id}:${clock.transactionId}`)
            .digest("hex"),
          actionId: action.id,
          transactionId: clock.transactionId,
          kind: "CHECKPOINT_CAPTURE",
        },
      });
      await tx.recoveryAction.update({
        where: { id: action.id },
        data: { after: { checkpointId: checkpoint.id } },
      });
      if (!automatic && principal) {
        await recordAudit(
          {
            userId: principal.id,
            userName: principal.name ?? principal.username ?? null,
            role: principal.role,
            action: `Captured ${adapter.id} recovery checkpoint`,
            operation: "recovery.captureCheckpoint",
            entity: adapter.sourceEntity,
            entityId: input.sourceId,
            effects: {
              checkpointId: checkpoint.id,
              actionId: action.id,
              adapter: adapter.id,
            },
          },
          tx,
        );
      }
      return { checkpointId: checkpoint.id, actionId: action.id };
    },
    automatic
      ? undefined
      : { isolationLevel: "Serializable", retrySerialization: true },
  ).catch((cause: unknown) => {
    if (!automatic && isSerializationOrSnapshotConflict(cause))
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Records changed while capturing this checkpoint. Reload and try again.",
        cause,
      });
    throw cause;
  });
}

/** The ordinary writer owns authorization. One logical outer action captures
 * nested consequences; a nested source never relabels or duplicates that root.
 * Standalone writes restore their predecessor transaction-local source on return. */
export async function withAutomaticRecoveryCheckpoint<T>(
  tx: TransactionDb,
  input: z.input<typeof captureCheckpointInput>,
  actor: CheckpointActor | null,
  work: () => Promise<T>,
  options?: { allowedRoles?: readonly string[]; prelockedProfiles?: boolean },
): Promise<T> {
  const parsed = captureCheckpointInput.parse(input);
  const [previous] = await tx.$queryRaw<
    Array<{
      action: string | null;
      kind: string | null;
      compensating: string | null;
    }>
  >`
    SELECT current_setting('shbs.recovery_action',true) AS action,current_setting('shbs.recovery_kind',true) AS kind,
      current_setting('shbs.recovery_compensating',true) AS compensating`;
  if (previous?.compensating) return work();
  if (previous?.action) {
    const selected = await tx.recoveryCheckpoint.findUnique({
      where: { actionId: previous.action },
    });
    if (
      selected?.adapter === parsed.adapter &&
      selected.sourceId === parsed.sourceId
    )
      return work();
    const outer = await tx.recoveryAction.findUnique({
      where: { id: previous.action },
      select: { kind: true },
    });
    if (
      outer &&
      ["INITIAL_ADMISSION", "DOMAIN_CHECKPOINT"].includes(outer.kind)
    )
      return work();
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "Unknown outer recovery source cannot authorize nested checkpoint capture.",
    });
  }
  const checkpoint = await captureCheckpoint(
    tx,
    parsed,
    actor,
    true,
    options?.allowedRoles,
    options,
  );
  await tx.$queryRaw`SELECT set_config('shbs.recovery_action',${checkpoint.actionId},true),set_config('shbs.recovery_kind',${parsed.adapter},true)`;
  const restoreSource = () =>
    tx.$queryRaw`SELECT set_config('shbs.recovery_action',${previous?.action ?? ""},true),set_config('shbs.recovery_kind',${previous?.kind ?? ""},true)`;
  let result: T;
  try {
    result = await work();
  } catch (error) {
    // PostgreSQL may already have aborted the transaction. Preserve the original
    // domain/constraint error instead of replacing it with a failed cleanup read.
    try {
      await restoreSource();
    } catch {
      /* the transaction owner rolls back */
    }
    throw error;
  }
  await restoreSource();
  return result;
}

/** Property-only saves retain their ordinary behavior. The shared period and
 * identity barriers make the status preflight stable across supported writers. */
export async function withParticipantLifecycleCheckpoint<T>(
  tx: TransactionDb,
  input: {
    adapter: "PARTICIPANT_TUTOR" | "PARTICIPANT_TUTEE";
    sourceId: string;
    status: string;
  },
  actor: CheckpointActor,
  work: () => Promise<T>,
  options?: { prelockedProfiles?: boolean },
): Promise<T> {
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  if (!options?.prelockedProfiles) {
    const targetOwnerIds = await resolveCheckpointProfileLockIds(
      tx,
      input.adapter,
      input.sourceId,
      undefined,
      actor.id,
    );
    await lockCheckpointActorAndProfiles(tx, actor.id, targetOwnerIds);
  }
  // Verify live management authority under lock BEFORE checking target existence
  // so unauthorized/suspended/retired callers never get a NOT_FOUND existence oracle.
  await currentActor(tx, actor.id, ["COORDINATOR", "ADMIN", "HEAD"], false);
  const current =
    input.adapter === "PARTICIPANT_TUTOR"
      ? await tx.tutor.findUnique({
          where: { id: input.sourceId },
          select: { status: true },
        })
      : await tx.tutee.findUnique({
          where: { id: input.sourceId },
          select: { status: true },
        });
  if (!current) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message:
        input.adapter === "PARTICIPANT_TUTOR"
          ? "Tutor not found."
          : "Tutee not found.",
    });
  }
  return current.status === input.status
    ? work()
    : withAutomaticRecoveryCheckpoint(
        tx,
        { adapter: input.adapter, sourceId: input.sourceId },
        actor,
        work,
        { prelockedProfiles: true },
      );
}

async function graph(tx: TransactionDb, checkpointId: string) {
  const checkpoint = await tx.recoveryCheckpoint.findUniqueOrThrow({
    where: { id: checkpointId },
    include: { action: true },
  });
  const adapterId = z.enum(checkpointAdapterIds).safeParse(checkpoint.adapter);
  const adapter = adapterId.success ? adapters[adapterId.data] : null;
  const events = await tx.recoveryEvent.findMany({
    where: { actionId: checkpoint.actionId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 101,
  });
  const changes = await tx.recoveryChange.findMany({
    where: { actionId: checkpoint.actionId },
    orderBy: { id: "asc" },
    take: 2001,
  });
  const tracked = await tx.recoveryTrackedEntity.findMany({
    where: { actionId: checkpoint.actionId },
    orderBy: [{ entity: "asc" }, { recordId: "asc" }],
    take: 1001,
  });
  const receipt = await tx.recoveryReceipt.findUnique({
    where: { actionId: checkpoint.actionId },
    select: { id: true },
  });
  const context: CheckpointContext = {
    actionId: checkpoint.actionId,
    captureTransactionId: checkpoint.captureTransactionId,
    scope: tracked.map(({ entity, recordId }) => ({ entity, recordId })),
    events,
    changes: changes.map((change) => ({ ...change, id: change.id.toString() })),
  };
  // Translation terminal receipts preserve deny/replay evidence independently
  // of every checkpoint adapter; only this exact metadata table is exempt.
  const coverage = await tx.$queryRaw<Array<{ tableName: string }>>`
    SELECT tablename AS "tableName" FROM pg_tables p WHERE schemaname='public'
    AND tablename NOT IN ('RecoveryAction','RecoveryCheckpoint','RecoveryEvent','RecoveryTrackedEntity','RecoveryFence','RecoveryChange','RecoveryReceipt','RecoveryDeliveryEffect','RecoveryDeliveryCancellation','RecoveryDeliveryCoverage','RecoveryWorkflowDraft','TranslationIntentReceipt','_prisma_migrations','AuditLog','Notification','EmailDelivery','EmailOutbox','SignupMailAttempt','UsernameNamespaceGuard','SignupQuota','SignupLease','PublicApplicationRateLimit','CaptchaProof','CaptchaGrant','SchedulingMaintenanceState','SchedulingDirtyEvent')
    AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=format('%I.%I',p.schemaname,p.tablename)::regclass
      AND t.tgname='recovery_change_journal' AND t.tgenabled IN ('O','A') AND t.tgtype=29 AND t.tgqual IS NULL AND t.tgattr::text='' AND t.tgnargs=0 AND NOT t.tgisinternal
      AND t.tgconstraint=0 AND NOT t.tgdeferrable AND NOT t.tginitdeferred
      AND t.tgfoid=CASE WHEN p.tablename IN ('RetiredHistoryOwnership','HistoryRowOwnership','PersonHistoryCorrectionReceipt','ParticipantConsolidation','PairingExecutionSuccessor','SessionPlanExecution','SessionParticipantExecution','SessionResponseExecution','QualificationTransferGrant','PersonParticipationTransferReceipt','StudentRequestExecutionAssignment') THEN to_regprocedure('recovery_capture_identity_authority()') WHEN p.tablename='PersonPartitionReceipt' THEN to_regprocedure('recovery_capture_person_partition()') WHEN p.tablename IN ('StudentContinuationReceipt','StudentContinuationAssignment','StudentContinuationPairing','SessionPlanContinuationMember') THEN to_regprocedure('recovery_capture_continuation_change()') WHEN p.tablename='ImportedRecordProvenance' THEN to_regprocedure('recovery_capture_imported_provenance()') WHEN p.tablename='ArchiveProvenanceReceipt' THEN to_regprocedure('recovery_capture_archive_provenance_receipt()') ELSE to_regprocedure('recovery_capture_change()') END) ORDER BY tablename`;
  const [replication] = await tx.$queryRaw<
    Array<{ mode: string }>
  >`SELECT current_setting('session_replication_role') AS mode`;
  // Unsupported metadata never reaches a current adapter parser or source read.
  // Future/legacy evidence remains inspectable without pretending its JSON has
  // the current format; the same condition independently blocks application.
  const supportedMetadata =
    adapter !== null &&
    checkpoint.schemaVersion === 1 &&
    checkpoint.adapterVersion === adapter.version &&
    checkpoint.sourceEntity === adapter.sourceEntity &&
    checkpoint.action.kind === "DOMAIN_CHECKPOINT";
  const inspection = supportedMetadata
    ? await adapter.inspect(
        tx,
        checkpoint.sourceId,
        checkpoint.action.before,
        context,
      )
    : {
        current: {},
        blockers: [
          checkpoint.schemaVersion === 0
            ? "The ordinary action repaired unsupported legacy data; its old snapshot cannot be restored."
            : "Unsupported checkpoint format, source or adapter version.",
        ],
        warnings: [],
        effects: [],
        preserved: [],
        compensatedEventIds: [],
      };
  const blockers = [...inspection.blockers];
  const compensatedEventIds =
    inspection.compensatedEventIds ??
    events
      .filter((event) =>
        context.changes.some(
          (change) =>
            change.eventId === event.id && !preservedCheckpointChange(change),
        ),
      )
      .map((event) => event.id);
  const deliveryScope = {
    actionId: checkpoint.actionId,
    eventIds: compensatedEventIds,
  };
  const delivery = await inspectRecoveryDeliveryEffects(tx, deliveryScope);
  blockers.push(...delivery.blockers);
  for (const eventId of compensatedEventIds) {
    const rows = context.changes.filter((change) => change.eventId === eventId);
    if (
      rows.some(preservedCheckpointChange) &&
      rows.some((change) => !preservedCheckpointChange(change)) &&
      delivery.effects.some((effect) => effect.eventId === eventId)
    )
      blockers.push(
        "A logical event mixes preserved facts and compensation with indistinguishable delivery effects.",
      );
  }
  if (events.length > 100 || changes.length > 2000 || tracked.length > 1000)
    blockers.push("Checkpoint dependency limits exceeded.");
  if (replication?.mode !== "origin")
    blockers.push("Recovery requires origin replication mode.");
  if (coverage.length)
    blockers.push(
      `Missing recovery coverage: ${coverage.map((row) => row.tableName).join(", ")}.`,
    );
  const later = events.filter(
    (event) => event.transactionId !== checkpoint.captureTransactionId,
  );
  const fingerprint = recoveryHash({
    adapterVersion: adapter?.version ?? null,
    checkpoint,
    context,
    current: inspection.current,
    coverage,
    replication,
    delivery,
    compensatedEventIds,
  });
  const plan: CheckpointPlan = {
    version: 1,
    checkpointId: checkpoint.id,
    actionId: checkpoint.actionId,
    // Unknown adapter text is metadata only. Browser input never chooses an
    // adapter, and apply's registry lookup refuses this value before domain work.
    adapter: checkpoint.adapter as CheckpointAdapterId,
    sourceEntity: checkpoint.sourceEntity,
    sourceId: checkpoint.sourceId,
    createdAt: checkpoint.createdAt,
    fingerprint,
    coverage: blockers.length ? "UNKNOWN" : "COMPLETE",
    dependentEventCount: later.length,
    websiteEligible: !blockers.length && later.length <= 1 && !receipt,
    blockers: [...new Set(blockers)],
    warnings: inspection.warnings,
    effects: inspection.effects,
    preserved: inspection.preserved,
    chronology: events,
    receiptId: receipt?.id ?? null,
    directRoles: adapter?.directRoles ?? [],
    delivery,
  };
  return { checkpoint, adapter, context, plan, deliveryScope };
}

export async function inspectRecoveryCheckpoint(
  db: DomainDb,
  input: { checkpointId: string },
) {
  const checkpointId = id.parse(input.checkpointId);
  const ownsTransaction = "$transaction" in db && !databaseScope.getStore();
  return inTransaction(
    db,
    async (tx) => {
      if (ownsTransaction)
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      return (await graph(tx, checkpointId)).plan;
    },
    { isolationLevel: "RepeatableRead" },
  );
}

async function apply(
  db: DomainDb,
  raw: z.input<typeof restoreCheckpointInput>,
  actor: CheckpointActor,
  channel: "WEBSITE" | "OPERATOR",
) {
  const input = restoreCheckpointInput.parse(raw);
  return inTransaction(
    db,
    async (tx) => {
      const checkpoint =
        typeof tx.recoveryCheckpoint?.findUnique === "function"
          ? await tx.recoveryCheckpoint.findUnique({
              where: { id: input.checkpointId },
              include: { action: true },
            })
          : await tx.recoveryCheckpoint.findUniqueOrThrow({
              where: { id: input.checkpointId },
              include: { action: true },
            });
      if (checkpoint?.adapter === "ATTENDANCE") await lockAttendanceSchedule(tx);
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      const parsedAdapter = checkpoint
        ? z.enum(checkpointAdapterIds).safeParse(checkpoint.adapter)
        : null;
      const initialAdapter = parsedAdapter?.success
        ? adapters[parsedAdapter.data]
        : null;
      const targetOwnerIds =
        checkpoint && initialAdapter
          ? await resolveCheckpointProfileLockIds(
              tx,
              initialAdapter.id,
              checkpoint.sourceId,
              checkpoint.action.before,
              actor.id,
            )
          : [];
      await lockCheckpointActorAndProfiles(tx, actor.id, targetOwnerIds);
      // Lock and verify live actor BEFORE throwing NOT_FOUND or unsupported-adapter errors
      // so unauthorized/suspended/retired callers cannot probe checkpoint IDs.
      const principal = await currentActor(
        tx,
        actor.id,
        initialAdapter ? initialAdapter.directRoles : ["ADMIN", "HEAD"],
        false,
      );
      if (!checkpoint) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Recovery checkpoint not found.",
        });
      }
      const adapter = initialAdapter ?? adapterFor(checkpoint.adapter);
      if (
        checkpoint.schemaVersion !== 1 ||
        checkpoint.adapterVersion !== adapter.version
      )
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Unsupported checkpoint format cannot be restored.",
        });
      await adapter.lock(tx, checkpoint.sourceId, checkpoint.action.before);
      // Prelock known overlap in one order. Newly discovered roots remain fenced by
      // triggers; a dynamic lock-set deadlock aborts the whole intent, never coverage.
      const currentScope = await tx.recoveryTrackedEntity.findMany({
        where: { actionId: checkpoint.actionId },
        select: { entity: true, recordId: true },
        take: 1001,
      });
      if (currentScope.length > 1000)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Checkpoint dependency limits exceeded.",
        });
      const scope = orderedScope([
        ...scopeSchema.parse(checkpoint.scope),
        ...currentScope,
      ]);
      const roots = await tx.recoveryTrackedEntity.findMany({
        where: {
          OR: scope.map((entry) => ({
            entity: entry.entity,
            recordId: entry.recordId,
          })),
        },
        select: { actionId: true },
        distinct: ["actionId"],
        take: 101,
      });
      if (roots.length > 100)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Checkpoint overlap limits exceeded.",
        });
      const lockedRoots = new Set([checkpoint.actionId, ...roots.map((row) => row.actionId),
        ...await recoveryDeliveryRootIds(tx, checkpoint.actionId)]);
      if (lockedRoots.size > 100) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Checkpoint overlap limits exceeded." });
      for (const rootId of [...lockedRoots].sort())
        await lockEntity(tx, `recovery:${rootId}`);
      await tx.$executeRaw`INSERT INTO "RecoveryFence"("actionId",revision) VALUES(${checkpoint.actionId},1) ON CONFLICT ("actionId") DO UPDATE SET revision="RecoveryFence".revision+1`;
      const inputHash = recoveryHash(input);
      const previous = await tx.recoveryReceipt.findUnique({
        where: {
          actorId_clientKey: { actorId: actor.id, clientKey: input.clientKey },
        },
      });
      if (previous) {
        if (previous.inputHash !== inputHash)
          throw new TRPCError({
            code: "CONFLICT",
            message: "This retry key belongs to another recovery intent.",
          });
        return {
          checkpointId: input.checkpointId,
          actionId: previous.actionId,
          receiptId: previous.id,
          replayed: true,
        };
      }
      const reviewed = await graph(tx, input.checkpointId);
      if (reviewed.plan.receiptId)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This checkpoint was already restored. Read its immutable receipt.",
        });
      if (reviewed.plan.fingerprint !== input.expectedFingerprint)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Checkpoint consequences changed. Inspect and review them again.",
        });
      if (reviewed.plan.coverage !== "COMPLETE")
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: reviewed.plan.blockers.join(" "),
        });
      if (channel === "WEBSITE" && reviewed.plan.dependentEventCount > 1)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Two or more dependent events require the operator CLI.",
        });
      const [settings] = await tx.$queryRaw<
        Array<{ compensating: string | null }>
      >`SELECT current_setting('shbs.recovery_compensating',true) AS compensating`;
      if (settings?.compensating)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Nested recovery compensation is unsupported.",
        });
      await tx.$queryRaw`SELECT set_config('shbs.recovery_compensating',${checkpoint.actionId},true)`;
      const deliveries = await cancelRecoveryDeliveryEffects(
        tx,
        reviewed.deliveryScope,
        input.clientKey,
      );
      const principalName = principal.name ?? principal.username ?? null;
      const result = await auditActorScope.run(
        { id: principal.id, name: principalName, role: principal.role },
        () =>
          adapter.apply(
            tx,
            checkpoint.sourceId,
            checkpoint.action.before,
            { id: principal.id, name: principalName },
            input.reason,
            reviewed.context,
          ),
      );
      await tx.$queryRaw`SELECT set_config('shbs.recovery_compensating','',true)`;
      const receipt = await tx.recoveryReceipt.create({
        data: {
          actionId: checkpoint.actionId,
          actorId: actor.id,
          clientKey: input.clientKey,
          inputHash,
          reason: input.reason,
          channel,
          fingerprint: reviewed.plan.fingerprint,
          evidence: recoveryJson({
            version: 1,
            checkpointId: checkpoint.id,
            adapter: adapter.id,
            adapterVersion: adapter.version,
            effects: reviewed.plan.effects,
            preserved: reviewed.plan.preserved,
            deliveries,
            result,
          }),
        },
      });
      await tx.auditLog.create({
        data: {
          userId: principal.id,
          userName: principalName,
          kind: "REVERSAL",
          operation: "recovery.restoreCheckpoint",
          entity: adapter.sourceEntity,
          entityId: checkpoint.sourceId,
          action: `Restored reviewed ${adapter.id} checkpoint: ${input.reason}`,
          details: { checkpointId: checkpoint.id, receiptId: receipt.id },
        },
      });
      return {
        checkpointId: checkpoint.id,
        actionId: checkpoint.actionId,
        receiptId: receipt.id,
        replayed: false,
      };
    },
    { isolationLevel: "Serializable" },
  ).catch((cause: unknown) => {
    if (isSerializationOrSnapshotConflict(cause))
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Checkpoint consequences changed concurrently. Inspect and review them again.",
        cause,
      });
    throw cause;
  });
}
export const applyRecoveryCheckpoint = (
  db: DomainDb,
  input: z.input<typeof restoreCheckpointInput>,
  actor: CheckpointActor,
) => apply(db, input, actor, "WEBSITE");
export const applyRecoveryCheckpointFromOperator = (
  db: DomainDb,
  input: z.input<typeof restoreCheckpointInput>,
  actor: CheckpointActor,
) => apply(db, input, actor, "OPERATOR");

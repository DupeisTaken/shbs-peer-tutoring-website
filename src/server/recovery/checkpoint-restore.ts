import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { retryUsernameSnapshot } from "~/server/auth/username-snapshot";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import {
  auditActorScope,
  databaseScope,
  isPrismaTransactionClient,
  runWithAfterCommitScope,
} from "~/server/db-scope";
import {
  hasActiveTransactionScope,
  inTransaction,
  isSerializationOrSnapshotConflict,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { recoveryHash, recoveryJson } from "./capture";
import {
  checkpointAdapterIds,
  type CheckpointActor,
  type CheckpointAdapter,
  type CheckpointAdapterId,
  type CheckpointContext,
  type CheckpointPlan,
} from "./checkpoint-contract";
import {
  checkpointIdSchema,
  currentCheckpointActor,
  lockCheckpointActorAndProfiles,
  orderedCheckpointScope,
  resolveCheckpointProfileLockIds,
  restoreCheckpointInput,
  scopeSchema,
} from "./checkpoint-context";
import { attendanceCheckpointAdapter } from "./adapters/attendance";
import { cardCheckpointAdapter } from "./adapters/card";
import {
  tutorCheckpointAdapter,
  tuteeCheckpointAdapter,
} from "./adapters/participant";
import { studentWorkflowCheckpointAdapter } from "./adapters/student-workflow";
import { studentQuarterWithdrawalCheckpointAdapter } from "./adapters/student-quarter-withdrawal";
import { programRefreshCheckpointAdapter } from "./adapters/program-refresh";
import { preservedCheckpointChange } from "./adapters/shared";
import {
  cancelRecoveryDeliveryEffects,
  inspectRecoveryDeliveryEffects,
  recoveryDeliveryRootIds,
} from "./delivery-effects";
import { findMissingRecoveryJournalCoverage } from "./journal-coverage";

export const CHECKPOINT_ADAPTERS: Readonly<
  Record<CheckpointAdapterId, CheckpointAdapter>
> = {
  PARTICIPANT_TUTOR: tutorCheckpointAdapter,
  PARTICIPANT_TUTEE: tuteeCheckpointAdapter,
  STUDENT_WORKFLOW: studentWorkflowCheckpointAdapter,
  STUDENT_QUARTER_WITHDRAWAL: studentQuarterWithdrawalCheckpointAdapter,
  ATTENDANCE: attendanceCheckpointAdapter,
  CARD: cardCheckpointAdapter,
  PROGRAM_REFRESH: programRefreshCheckpointAdapter,
};
const adapters = CHECKPOINT_ADAPTERS;

function adapterFor(adapter: string) {
  const key = z.enum(checkpointAdapterIds).safeParse(adapter);
  if (!key.success)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Unsupported checkpoint adapter cannot be restored.",
    });
  return adapters[key.data];
}

async function graph(tx: TransactionDb, checkpointId: string) {
  const checkpoint = await tx.recoveryCheckpoint.findUnique({
    where: { id: checkpointId },
    include: { action: true },
  });
  if (!checkpoint) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Recovery checkpoint not found.",
    });
  }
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
  const coverage = await findMissingRecoveryJournalCoverage(tx);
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
      // Consuming a one-time confirmation ticket or recording approval queue
      // workflow metadata is not an independent domain fact with delivery effects.
      rows.some(
        (change) =>
          preservedCheckpointChange(change) &&
          change.entity !== "StudentActionConfirmation" &&
          change.entity !== "ApprovalRequest",
      ) &&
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
  options?: { actorRole?: string },
) {
  const checkpointId = checkpointIdSchema.parse(input.checkpointId);
  const ownsTransaction =
    "$transaction" in db &&
    !databaseScope.getStore() &&
    !hasActiveTransactionScope() &&
    !isPrismaTransactionClient(db);
  return inTransaction(
    db,
    async (tx) => {
      if (ownsTransaction)
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      const { checkpoint, plan } = await graph(tx, checkpointId);
      if (
        checkpoint.adapter === "PROGRAM_REFRESH" &&
        options?.actorRole &&
        !["ADMIN", "HEAD"].includes(options.actorRole)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Administrator access required for program refresh recovery.",
        });
      }
      return {
        ...plan,
        chronology: plan.chronology.map(({ id: eventId, kind, createdAt }) => ({
          id: eventId,
          kind,
          createdAt,
        })),
      };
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
  const run = () =>
    runWithAfterCommitScope(db, () =>
      inTransaction(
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
        if (checkpoint?.adapter === "ATTENDANCE")
          await lockAttendanceSchedule(tx);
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
        const principal = await currentCheckpointActor(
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
        const scope = orderedCheckpointScope([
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
        const lockedRoots = new Set([
          checkpoint.actionId,
          ...roots.map((row) => row.actionId),
          ...(await recoveryDeliveryRootIds(tx, checkpoint.actionId)),
        ]);
        if (lockedRoots.size > 100)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Checkpoint overlap limits exceeded.",
          });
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
    ),
  );
  return (databaseScope.getStore() ? run() : retryUsernameSnapshot(run)).catch(
    (cause: unknown) => {
      if (isSerializationOrSnapshotConflict(cause))
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Checkpoint consequences changed concurrently. Inspect and review them again.",
          cause,
        });
      throw cause;
    },
  );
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

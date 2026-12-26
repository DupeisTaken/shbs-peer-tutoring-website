import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createHash } from "node:crypto";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { recordAudit } from "~/server/audit/record";
import {
  inTransaction,
  isSerializationOrSnapshotConflict,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { recoveryJson } from "./capture";
import {
  checkpointAdapterIds,
  UnsupportedCheckpointSnapshot,
  type CheckpointActor,
  type CheckpointCapture,
  type CheckpointScopeEntity,
} from "./checkpoint-contract";
import {
  captureAdapters,
  resolveCheckpointProfileLockIds,
} from "./checkpoint-capture-adapters";
import { lockCheckpointActorAndProfiles } from "./checkpoint-locks";

export { lockCheckpointActorAndProfiles, resolveCheckpointProfileLockIds };

export const checkpointIdSchema = z.string().trim().min(1).max(200);
export const captureCheckpointInput = z
  .object({ adapter: z.enum(checkpointAdapterIds), sourceId: checkpointIdSchema })
  .strict();
export const restoreCheckpointInput = z
  .object({
    checkpointId: checkpointIdSchema,
    expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    clientKey: z.string().uuid(),
    reason: z.string().trim().min(5).max(2000),
  })
  .strict();
export const scopeSchema = z
  .array(
    z
      .object({
        entity: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
        recordId: checkpointIdSchema,
      })
      .strict(),
  )
  .max(1000);

export async function currentCheckpointActor(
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

export function orderedCheckpointScope(scope: CheckpointScopeEntity[]) {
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
  const adapter = captureAdapters[input.adapter];
  return inTransaction(
    db,
    async (tx) => {
      if (input.adapter === "ATTENDANCE") await lockAttendanceSchedule(tx);
      if (!options?.prelockedProfiles) {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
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
      let principal: Awaited<ReturnType<typeof currentCheckpointActor>> | null =
        null;
      if (actor) {
        principal = await currentCheckpointActor(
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
        if (
          options?.prelockedProfiles &&
          (input.adapter === "PARTICIPANT_TUTOR" ||
            input.adapter === "PARTICIPANT_TUTEE" ||
            input.adapter === "STUDENT_WORKFLOW")
        ) {
          await adapter.lock(tx, input.sourceId, undefined, {
            prelockedProfiles: true,
          });
        } else {
          await adapter.lock(tx, input.sourceId);
        }
        captured = await adapter.capture(tx, input.sourceId);
        scope = orderedCheckpointScope([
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
  // so unauthorized/demoted/suspended/retired callers never get a NOT_FOUND existence oracle.
  await currentCheckpointActor(tx, actor.id, ["ADMIN", "HEAD"], false);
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

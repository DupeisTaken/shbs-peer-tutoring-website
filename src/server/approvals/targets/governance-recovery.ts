import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  announcementAudienceSchema,
  selectAnnouncementRecipients,
} from "~/lib/announcement-recipients";
import { announcementCandidates } from "~/server/announcement-recipients";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { staleConflict } from "~/server/concurrency";
import { approvalScope } from "~/server/db-scope";
import {
  historicalApplyInput,
  lockHistoricalCorrections,
  previewHistoricalCorrectionsInTransaction,
  verifyHistoricalPreview,
} from "~/server/historical-academics";
import { lockEntity } from "~/server/transactions";
import type { Prisma } from "../../../../generated/prisma";
import { authoritySnapshot } from "../authority";
import { toTimestampMs, type TargetCaptureContext } from "./shared";

export async function captureEarlyGovernanceRecoveryTargets(
  ctx: TargetCaptureContext,
): Promise<Record<string, Prisma.InputJsonValue> | null> {
  const { client, operation, input, fields, evidence, capturedTargets } = ctx;
  const includeAuthorityContext = evidence.includeAuthorityContext ?? false;

  if (operation === "recovery.restoreCheckpoint") {
    const { inspectRecoveryCheckpoint, restoreCheckpointInput } =
      await import("~/server/recovery/checkpoint");
    const submitted = restoreCheckpointInput.parse(input);
    const plan = await inspectRecoveryCheckpoint(client, {
      checkpointId: submitted.checkpointId,
    });
    if (
      !plan.websiteEligible ||
      plan.fingerprint !== submitted.expectedFingerprint
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Checkpoint evidence changed or requires the operator CLI. Inspect it again.",
      });
    return JSON.parse(JSON.stringify(plan)) as Record<
      string,
      Prisma.InputJsonValue
    >;
  }

  if (operation === "recovery.voidAdmission") {
    // The complete causal graph is review evidence, not a requester assertion.
    // Rebuilding it at approval detects changed-away-and-back descendant writes.
    const { inspectAdmissionRecovery } =
      await import("~/server/recovery/admission");
    const plan = await inspectAdmissionRecovery(client, {
      actionId: z.string().parse(fields.actionId),
    });
    if (
      !plan.websiteEligible ||
      plan.fingerprint !== fields.expectedFingerprint
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Recovery evidence changed or requires the operator CLI. Inspect it again.",
      });
    return JSON.parse(JSON.stringify(plan)) as Record<
      string,
      Prisma.InputJsonValue
    >;
  }

  if (operation === "historicalAcademics.correctBatch") {
    const { ticket, ...proposal } = historicalApplyInput.parse(input);
    verifyHistoricalPreview(proposal, ticket);
    if (evidence.prelockedScope) {
      await lockHistoricalCorrections(client, proposal, evidence.actorId, {
        prelockedProfiles: true,
      });
    } else {
      await lockHistoricalCorrections(client, proposal, evidence.actorId);
    }
    // Save exact named before/after records, original evidence and ownership. Rebuilding
    // this snapshot during approval rejects drift before any correction is appended.
    return capturedTargets({
      historicalAcademics: await previewHistoricalCorrectionsInTransaction(
        client,
        proposal,
      ),
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }

  return null;
}

export async function guardGovernanceRecoveryTarget(
  ctx: TargetCaptureContext,
): Promise<void> {
  const { client, operation, fields } = ctx;

  if (operation === "admin.updateAnnouncement") {
    const id = z.string().parse(fields.id);
    await lockUsernameNamespace(client);
    await lockEntity(client, "announcements");
    const existing = await client.announcement.findUnique({
      where: { id },
      select: { title: true, body: true, pinned: true, active: true },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (
      fields.expectedAnnouncement &&
      typeof fields.expectedAnnouncement === "object" &&
      !Array.isArray(fields.expectedAnnouncement)
    ) {
      const exp = fields.expectedAnnouncement as {
        title?: unknown;
        body?: unknown;
        pinned?: unknown;
        active?: unknown;
      };
      if (
        existing.title !== exp.title ||
        existing.body !== exp.body ||
        existing.pinned !== exp.pinned ||
        existing.active !== exp.active
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This announcement changed. Reload before saving.",
        });
      }
    }
    return;
  }

  if (
    operation === "admin.deleteAnnouncement" &&
    typeof fields.id === "string" &&
    !approvalScope.getStore()
  ) {
    await lockUsernameNamespace(client);
    await lockEntity(client, "announcements");
    const existing = await client.announcement.findUnique({
      where: { id: fields.id },
      select: { id: true },
    });
    if (!existing) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Announcement not found.",
      });
    }
    return;
  }

  if (operation === "messaging.setPermission") {
    const target = fields.target as
      | { type?: unknown; role?: unknown; userId?: unknown }
      | undefined;
    const scope =
      target?.type === "ROLE" && typeof target.role === "string"
        ? `ROLE:${target.role}`
        : target?.type === "USER" && typeof target.userId === "string"
          ? `USER:${target.userId}`
          : null;
    if (scope) {
      await lockEntity(client, `message-permission:${scope}`);
      if (fields.expectedUpdatedAt !== undefined) {
        const expectedMs =
          fields.expectedUpdatedAt === null
            ? null
            : z.coerce.date().parse(fields.expectedUpdatedAt).getTime();
        const current = await client.messagePermission.findUnique({
          where: { scope },
          select: { updatedAt: true },
        });
        const actualMs = current ? toTimestampMs(current.updatedAt) : null;
        if (actualMs !== expectedMs) {
          staleConflict();
        }
      }
    }
    return;
  }

  if (operation === "messaging.moderate") {
    // Review authority does not grant access to legacy private deliveries. Reject before
    // collecting their sender/recipient metadata, as the live supervision handler does.
    const message = await client.directMessage.findFirst({
      where: { id: z.string().parse(fields.id), supervisable: true },
      select: { id: true },
    });
    if (!message) throw new TRPCError({ code: "NOT_FOUND" });
  }
}

export async function captureGovernanceRecoveryTargets(
  ctx: TargetCaptureContext,
  targets: Record<string, unknown>,
): Promise<void> {
  const { client, operation, primary, fields } = ctx;

  if (operation === "messaging.restrict") {
    targets.restriction = await client.messageRestriction.findUnique({
      where: { userId: z.string().parse(fields.userId) },
    });
    return;
  }

  if (primary === "MessagePermission") {
    targets.messagePermissions = await client.messagePermission.findMany({
      orderBy: { scope: "asc" },
    });
    return;
  }

  // Recipient identities/names are review evidence too. A changed filtered audience must
  // be proposed again, rather than silently expanding when an administrator approves it.
  if (operation === "admin.createAnnouncement") {
    const audience = announcementAudienceSchema.parse(fields.audience ?? {});
    targets.announcementRecipients = selectAnnouncementRecipients(
      await announcementCandidates(client),
      audience,
    )
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
}

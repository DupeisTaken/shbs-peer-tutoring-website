import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type {
  CardColor,
  CardReviewStatus,
  CardSource,
} from "../../../../../generated/prisma";
import {
  announcementAudienceSchema,
  selectAnnouncementRecipients,
} from "~/lib/announcement-recipients";
import { auditActors } from "~/lib/audit-actors";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  activeManagementActor,
  cuid,
  DEFAULT_POLICY_LOCALE,
} from "~/server/admin/management-helpers";
import { announcementCandidates } from "~/server/announcement-recipients";
import { adminProcedure, viewerProcedure } from "~/server/api/trpc";
import { auditFilters, auditWhere } from "~/server/audit/filters";
import {
  AUDIT_LOG_SUMMARY_SELECT,
  canViewSupervisionAudit,
  executeUndoAudit,
  isSupervisionAuditEntry,
  recordAudit,
  scopeAuditLogWhere,
} from "~/server/audit/log";
import {
  SUPERVISION_AUDIT_ENTITIES,
  SUPERVISION_AUDIT_OPERATIONS,
} from "~/server/audit/record";
import { lockUsernameNamespace } from "~/server/auth/username";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { isLivePrismaClient } from "~/server/db-scope";
import { cardReviewInput, reviewCard } from "~/server/corrections/card";
import { canReceiveAnnouncementNotice } from "~/server/email/notification-policy";
import { notifyUsers } from "~/server/notifications/create";
import {
  lockPolicy,
  policyBodySchema,
  policySlugSchema,
} from "~/server/policy-acceptance";
import { inTransaction, lockEntity } from "~/server/transactions";
import { requireTranslationLocale } from "~/server/translation-destination";

export const adminContentAuditProcedures = {
  // --------------------------------------------------------------------------
  // Policy documents (editable handbooks)
  // --------------------------------------------------------------------------
  // Every stored policy version (one row per slug + locale); the page groups them by slug
  // and offers a per-language tab (the default `en` copy is the fallback).
  policies: viewerProcedure.query(({ ctx }) =>
    ctx.db.policyDocument.findMany({
      orderBy: [{ slug: "asc" }, { locale: "asc" }],
      select: {
        id: true,
        slug: true,
        locale: true,
        title: true,
        body: true,
        version: true,
        updatedAt: true,
        updatedBy: { select: { name: true, email: true } },
      },
    }),
  ),

  // Save a policy version for a (slug, locale) — creating the language version if it's the
  // first time that translation is edited.
  upsertPolicy: adminProcedure
    .input(
      z.object({
        slug: policySlugSchema,
        locale: z.string().trim().min(1).max(10),
        title: z.string().trim().min(1).max(200),
        version: z.string().trim().max(40).nullable().optional(),
        body: policyBodySchema,
        expectedUpdatedAt: expectedUpdatedAt.nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: username-namespace -> User FOR SHARE -> policy:<slug>.
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        await lockPolicy(tx, input.slug);
        const locale = await requireTranslationLocale(tx, input.locale);
        const version = input.version?.trim() ? input.version.trim() : null;
        // Snapshot the outgoing version into the archive before overwriting it (only when it
        // actually changes), so admins can review earlier copies.
        const existing = await tx.policyDocument.findUnique({
          where: { slug_locale: { slug: input.slug, locale } },
          select: { title: true, body: true, version: true, updatedAt: true },
        });
        if (input.expectedUpdatedAt !== undefined) {
          const liveTime = existing ? existing.updatedAt.getTime() : null;
          const expectedTime = input.expectedUpdatedAt
            ? input.expectedUpdatedAt.getTime()
            : null;
          if (liveTime !== expectedTime) staleConflict();
        }
        if (
          existing &&
          (existing.body !== input.body ||
            existing.title !== input.title ||
            (existing.version ?? null) !== version)
        ) {
          await tx.policyArchive.create({
            data: {
              slug: input.slug,
              locale,
              title: existing.title,
              body: existing.body,
              version: existing.version,
              archivedByName: actor.name ?? actor.username ?? null,
            },
          });
        }
        return tx.policyDocument.upsert({
          where: { slug_locale: { slug: input.slug, locale } },
          update: {
            title: input.title,
            version,
            body: input.body,
            updatedById: actor.id,
          },
          create: {
            slug: input.slug,
            locale,
            title: input.title,
            version,
            body: input.body,
            updatedById: actor.id,
          },
        });
      }),
    ),

  /**
   * Remove one language version of a policy (cannot remove the default `en` copy, which is the
   * fallback shown when a translation is missing). Snapshots into the archive first, so it's
   * recoverable from version history.
   */
  deletePolicyLocale: adminProcedure
    .input(
      z.object({
        slug: policySlugSchema,
        locale: z.string().trim().min(1).max(10),
        expectedUpdatedAt: expectedUpdatedAt.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: username-namespace -> User FOR SHARE -> policy:<slug>.
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        // Consent snapshots and edits share a lock across locales.
        await lockPolicy(tx, input.slug);
        if (input.locale === DEFAULT_POLICY_LOCALE) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "The default language can't be removed.",
          });
        }
        const existing = await tx.policyDocument.findUnique({
          where: { slug_locale: { slug: input.slug, locale: input.locale } },
          select: { title: true, body: true, version: true, updatedAt: true },
        });
        if (input.expectedUpdatedAt !== undefined) {
          const liveTime = existing ? existing.updatedAt.getTime() : null;
          const expectedTime = input.expectedUpdatedAt
            ? input.expectedUpdatedAt.getTime()
            : null;
          if (liveTime !== expectedTime) staleConflict();
        }
        if (!existing) return { ok: true };
        await tx.policyArchive.create({
          data: {
            slug: input.slug,
            locale: input.locale,
            title: existing.title,
            body: existing.body,
            version: existing.version,
            archivedByName: actor.name ?? actor.username ?? null,
          },
        });
        await tx.policyDocument.delete({
          where: { slug_locale: { slug: input.slug, locale: input.locale } },
        });
        return { ok: true };
      }),
    ),

  /** Archived (superseded) policy versions, newest first — for the version-history viewer.
   * Defaults `includeBody: true` for backwards compatibility with callers not yet passing
   * `includeBody: false`; callers can omit large Markdown bodies and fetch on-demand via
   * `admin.policyArchiveBody`. */
  policyArchives: viewerProcedure
    .input(z.object({ includeBody: z.boolean().default(true) }).optional())
    .query(({ ctx, input }) => {
      const includeBody = input?.includeBody ?? true;
      return ctx.db.policyArchive.findMany({
        orderBy: { archivedAt: "desc" },
        select: {
          id: true,
          slug: true,
          locale: true,
          title: true,
          ...(includeBody ? { body: true } : {}),
          version: true,
          archivedByName: true,
          archivedAt: true,
        },
      });
    }),

  /** On-demand full archived policy body reader for version-history previews. */
  policyArchiveBody: viewerProcedure
    .input(z.object({ id: cuid }))
    .query(({ ctx, input }) =>
      ctx.db.policyArchive.findUnique({
        where: { id: input.id },
        select: {
          id: true,
          slug: true,
          locale: true,
          title: true,
          body: true,
          version: true,
          archivedByName: true,
          archivedAt: true,
        },
      }),
    ),

  // --------------------------------------------------------------------------
  // Announcements (broadcast to tutors)
  // --------------------------------------------------------------------------
  announcements: viewerProcedure.query(({ ctx }) =>
    ctx.db.announcement.findMany({
      orderBy: [{ active: "desc" }, { pinned: "desc" }, { createdAt: "desc" }],
      select: {
        id: true,
        title: true,
        body: true,
        pinned: true,
        active: true,
        createdAt: true,
        createdBy: { select: { name: true } },
        audienceRestricted: true,
        recipientTutorIds: true,
        _count: { select: { acks: true } },
      },
    }),
  ),

  announcementCandidates: viewerProcedure.query(({ ctx }) =>
    announcementCandidates(ctx.db),
  ),

  createAnnouncement: adminProcedure
    .input(
      z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().trim().min(1).max(5000),
        pinned: z.boolean().default(false),
        // Parse an omitted audience through its nested defaults; Zod 4's
        // default({}) would return the unparsed empty object immediately.
        audience: announcementAudienceSchema.prefault({}),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Resolve once at publication (or approval execution). Subsequent roster changes never
      // broaden readership. Tutor identities never match by mutable names or email addresses.
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        await lockEntity(tx, "announcements");
        const candidates = await announcementCandidates(tx);
        const knownIds = new Set(candidates.map((candidate) => candidate.id));
        if (
          [
            ...input.audience.includeTutorIds,
            ...input.audience.excludeTutorIds,
          ].some((id) => !knownIds.has(id))
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "A selected tutor no longer exists. Refresh the recipients.",
          });
        }
        if (
          input.audience.mode === "filtered" &&
          input.audience.assignment !== "any" &&
          !(await tx.term.findFirst({
            where: { active: true },
            select: { id: true },
          }))
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Set an active term before filtering tutor assignments.",
          });
        }
        const recipientTutorIds = selectAnnouncementRecipients(
          candidates,
          input.audience,
        ).map((candidate) => candidate.id);
        if (!recipientTutorIds.length)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Select at least one announcement recipient.",
          });
        const announcement = await tx.announcement.create({
          data: {
            title: input.title,
            body: input.body,
            pinned: input.pinned,
            createdById: actor.id,
            audienceRestricted: true,
            recipientTutorIds,
          },
        });
        // Notification bodies are private too. Management retains oversight; unrelated,
        // suspended, merged, voided, departed, revoked, or inactive accounts never receive
        // the announcement body or an inaccessible link.
        const notDeparted = {
          OR: [{ schoolDeparture: null }, { schoolDeparture: { reason: null } }],
        };
        const users = await tx.user.findMany({
          where: {
            id: { not: actor.id },
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            AND: [
              notDeparted,
              {
                OR: [
                  {
                    tutorId: { in: recipientTutorIds },
                    role: { not: "VIEWER" },
                    tutorAccessRevoked: false,
                    tutor: { status: "ACTIVE" },
                  },
                  {
                    role: { in: ["HEAD", "ADMIN", "COORDINATOR", "VIEWER"] },
                  },
                ],
              },
            ],
          },
          select: {
            id: true,
            role: true,
            tutorId: true,
            tutorAccessRevoked: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            schoolDeparture: { select: { reason: true } },
            tutor: { select: { status: true } },
          },
        });
        const recipientSet = new Set(recipientTutorIds);
        const tutorRecipientIds: string[] = [];
        const managementRecipientIds: string[] = [];
        for (const u of users) {
          if (
            u.tutorId &&
            recipientSet.has(u.tutorId) &&
            canReceiveAnnouncementNotice(u, "/dashboard")
          ) {
            tutorRecipientIds.push(u.id);
          } else if (canReceiveAnnouncementNotice(u, "/admin/announcements")) {
            managementRecipientIds.push(u.id);
          }
        }
        const body = input.body;
        const title = `📣 ${input.title}`;
        await Promise.all([
          notifyUsers(
            tutorRecipientIds,
            {
              title,
              body,
              link: "/dashboard",
              ...notificationInAppEvent(
                "announcement_published",
                {
                  announcementTitle: input.title,
                  announcementAction: "published",
                },
                {
                  en: `New announcement: “${input.title}”.`,
                  zh: `新公告：“${input.title}”。`,
                },
              ),
            },
            tx,
          ),
          notifyUsers(
            managementRecipientIds,
            {
              title,
              body,
              link: "/admin/announcements",
              ...notificationInAppEvent(
                "announcement_published",
                {
                  announcementTitle: input.title,
                  announcementAction: "published",
                },
                {
                  en: `New announcement: “${input.title}”.`,
                  zh: `新公告：“${input.title}”。`,
                },
              ),
            },
            tx,
          ),
        ]);
        return announcement;
      });
    }),

  updateAnnouncement: adminProcedure
    .input(
      z.object({
        id: cuid,
        title: z.string().trim().min(1).max(200).optional(),
        body: z.string().trim().min(1).max(5000).optional(),
        pinned: z.boolean().optional(),
        active: z.boolean().optional(),
        expectedAnnouncement: z
          .object({
            title: z.string(),
            body: z.string(),
            pinned: z.boolean(),
            active: z.boolean(),
          })
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockEntity(tx, "announcements");
        const { id, expectedAnnouncement, ...rest } = input;
        const existing = await tx.announcement.findUnique({
          where: { id },
          select: { title: true, body: true, pinned: true, active: true },
        });
        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Announcement not found.",
          });
        }
        if (
          expectedAnnouncement &&
          (existing.title !== expectedAnnouncement.title ||
            existing.body !== expectedAnnouncement.body ||
            existing.pinned !== expectedAnnouncement.pinned ||
            existing.active !== expectedAnnouncement.active)
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This announcement changed. Reload before saving.",
          });
        }
        return tx.announcement.update({ where: { id }, data: rest });
      }),
    ),

  deleteAnnouncement: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        await lockEntity(tx, "announcements");
        const a = await tx.announcement.findUnique({
          where: { id: input.id },
          select: {
            id: true,
            title: true,
            body: true,
            pinned: true,
            active: true,
            createdById: true,
            createdAt: true,
            acks: { select: { userId: true, ackedAt: true } },
            audienceRestricted: true,
            recipientTutorIds: true,
          },
        });
        if (!a) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Announcement not found.",
          });
        }
        const deleted = await tx.announcement.delete({
          where: { id: input.id },
        });
        await recordAudit(
          {
            userId: actor.id,
            userName: actor.name ?? actor.username ?? ctx.session.user.name,
            role: actor.role,
            action: `Deleted announcement "${a.title}"`,
            entity: "Announcement",
            entityId: a.id,
            undo: {
              kind: "announcement.restore",
              payload: {
                ...a,
                createdAt: a.createdAt.toISOString(),
                acks: a.acks.map((r) => ({
                  ...r,
                  ackedAt: r.ackedAt.toISOString(),
                })),
              },
            },
          },
          tx,
        );
        return deleted;
      }),
    ),

  // --------------------------------------------------------------------------
  // Disciplinary cards (team recheck of yellow/red cards)
  // --------------------------------------------------------------------------
  disciplinaryCards: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    if (isLivePrismaClient(ctx.db)) {
      // Single JOIN read replaces Prisma's 4-query relation hydrate (which
      // issued a large `Session WHERE id IN (...)` storm at scale).
      const rows = await ctx.db.$queryRaw<
        Array<{
          id: string;
          color: CardColor;
          source: CardSource;
          reason: string | null;
          reviewStatus: CardReviewStatus;
          reviewNote: string | null;
          createdAt: Date;
          updatedAt: Date;
          tuteeId: string;
          tuteeEnglishName: string;
          tutorJoinId: string | null;
          issuedByTutorEnglishName: string | null;
          sessionJoinId: string | null;
          sessionDate: Date | null;
        }>
      >`
        SELECT
          dc.id,
          dc.color,
          dc.source,
          CASE WHEN ${isViewer} THEN NULL ELSE dc.reason END AS reason,
          dc."reviewStatus",
          CASE WHEN ${isViewer} THEN NULL ELSE dc."reviewNote" END AS "reviewNote",
          dc."createdAt",
          dc."updatedAt",
          t.id AS "tuteeId",
          t."englishName" AS "tuteeEnglishName",
          tut.id AS "tutorJoinId",
          tut."englishName" AS "issuedByTutorEnglishName",
          s.id AS "sessionJoinId",
          s.date AS "sessionDate"
        FROM "DisciplinaryCard" dc
        JOIN "Tutee" t ON t.id = dc."tuteeId"
        LEFT JOIN "Tutor" tut ON tut.id = dc."issuedByTutorId"
        LEFT JOIN "Session" s ON s.id = dc."sessionId"
        ORDER BY dc."reviewStatus" ASC, dc."createdAt" DESC
      `;
      return rows.map((row) => ({
        id: row.id,
        color: row.color,
        source: row.source,
        reason: isViewer ? null : row.reason,
        reviewStatus: row.reviewStatus,
        reviewNote: isViewer ? null : row.reviewNote,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        tutee: { id: row.tuteeId, englishName: row.tuteeEnglishName },
        issuedByTutor:
          row.tutorJoinId !== null && row.issuedByTutorEnglishName !== null
            ? { englishName: row.issuedByTutorEnglishName }
            : null,
        session:
          row.sessionJoinId !== null && row.sessionDate !== null
            ? { date: row.sessionDate }
            : null,
      }));
    }
    const cards = await ctx.db.disciplinaryCard.findMany({
      orderBy: [{ reviewStatus: "asc" }, { createdAt: "desc" }],
      select: {
        id: true,
        color: true,
        source: true,
        reason: true,
        reviewStatus: true,
        reviewNote: true,
        createdAt: true,
        updatedAt: true,
        tutee: { select: { id: true, englishName: true } },
        issuedByTutor: { select: { englishName: true } },
        session: { select: { date: true } },
      },
    });
    // Withhold the card reason + staff review note free-text from VIEWER.
    return isViewer
      ? cards.map((c) => ({ ...c, reason: null, reviewNote: null }))
      : cards;
  }),

  reviewCard: adminProcedure
    .input(cardReviewInput)
    .mutation(({ ctx, input }) => reviewCard(ctx.db, input, ctx.session.user)),

  // --------------------------------------------------------------------------
  // Audit log + undo
  // --------------------------------------------------------------------------
  auditLog: viewerProcedure
    .input(auditFilters.optional())
    .query(async ({ ctx, input }) => {
      const allowSupervision =
        canViewSupervisionAudit(ctx.session.role) &&
        !ctx.portalAccess.maskManagementData;
      const rows = await ctx.db.auditLog.findMany({
        where: scopeAuditLogWhere(
          auditWhere(input, ctx.portalAccess.maskManagementData),
          allowSupervision,
        ),
        select: AUDIT_LOG_SUMMARY_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100,
        ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
      });
      return allowSupervision
        ? rows
        : rows.filter((row) => !isSupervisionAuditEntry(row));
    }),

  auditLogPage: viewerProcedure
    .input(auditFilters.optional())
    .query(async ({ ctx, input }) => {
      const allowSupervision =
        canViewSupervisionAudit(ctx.session.role) &&
        !ctx.portalAccess.maskManagementData;
      const rows = await ctx.db.auditLog.findMany({
        where: scopeAuditLogWhere(
          auditWhere(input, ctx.portalAccess.maskManagementData),
          allowSupervision,
        ),
        select: AUDIT_LOG_SUMMARY_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 101,
        ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
      });
      const visible = allowSupervision
        ? rows
        : rows.filter((row) => !isSupervisionAuditEntry(row));
      return {
        entries: visible.slice(0, 100),
        hasMore: visible.length > 100,
      };
    }),

  auditLogDetail: adminProcedure
    .input(z.object({ id: cuid }))
    .query(async ({ ctx, input }) => {
      // Read immutable event evidence on demand. Executable undo instructions and
      // current entity/account joins are intentionally outside this read contract.
      const entry = await ctx.db.auditLog.findUnique({
        where: { id: input.id },
        select: {
          ...AUDIT_LOG_SUMMARY_SELECT,
          details: true,
        },
      });
      if (!entry)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Audit entry not found.",
        });
      if (
        isSupervisionAuditEntry(entry) &&
        !canViewSupervisionAudit(ctx.session.role)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Message supervision audit evidence is restricted to Admin and Head.",
        });
      }
      return entry;
    }),

  auditFilterOptions: viewerProcedure.query(async ({ ctx }) => {
    const allowSupervision =
      canViewSupervisionAudit(ctx.session.role) &&
      !ctx.portalAccess.maskManagementData;
    const supervisionOperations = [...SUPERVISION_AUDIT_OPERATIONS];
    const supervisionEntities = [...SUPERVISION_AUDIT_ENTITIES];
    const useNativeSql = typeof ctx.db.$queryRaw === "function";
    const baseScope = scopeAuditLogWhere({}, allowSupervision);

    const [historical, operations, entities, fullUsers] = await Promise.all([
      useNativeSql
        ? allowSupervision
          ? ctx.db.$queryRaw<
              Array<{ userId: string | null; userName: string | null }>
            >`
              WITH RECURSIVE distinct_users AS (
                (
                  SELECT a."userId"
                  FROM "AuditLog" a
                  WHERE a."userId" IS NOT NULL
                  ORDER BY a."userId" ASC
                  LIMIT 1
                )
                UNION ALL
                SELECT next_u."userId"
                FROM distinct_users d
                CROSS JOIN LATERAL (
                  SELECT a."userId"
                  FROM "AuditLog" a
                  WHERE a."userId" > d."userId"
                  ORDER BY a."userId" ASC
                  LIMIT 1
                ) next_u
              )
              SELECT latest."userId", latest."userName"
              FROM distinct_users d
              CROSS JOIN LATERAL (
                SELECT a."userId", a."userName"
                FROM "AuditLog" a
                WHERE a."userId" = d."userId"
                ORDER BY a."createdAt" DESC, a.id DESC
                LIMIT 1
              ) latest
            `
          : ctx.db.$queryRaw<
              Array<{ userId: string | null; userName: string | null }>
            >`
              WITH RECURSIVE distinct_users AS (
                (
                  SELECT a."userId"
                  FROM "AuditLog" a
                  WHERE a."userId" IS NOT NULL
                  ORDER BY a."userId" ASC
                  LIMIT 1
                )
                UNION ALL
                SELECT next_u."userId"
                FROM distinct_users d
                CROSS JOIN LATERAL (
                  SELECT a."userId"
                  FROM "AuditLog" a
                  WHERE a."userId" > d."userId"
                  ORDER BY a."userId" ASC
                  LIMIT 1
                ) next_u
              )
              SELECT latest."userId", latest."userName"
              FROM distinct_users d
              CROSS JOIN LATERAL (
                SELECT a."userId", a."userName"
                FROM "AuditLog" a
                WHERE a."userId" = d."userId"
                  AND (a.operation IS NULL OR (NOT (a.operation = ANY(${supervisionOperations}::text[])) AND NOT (a.operation LIKE 'messaging.%')))
                  AND NOT (a.entity = ANY(${supervisionEntities}::text[]))
                ORDER BY a."createdAt" DESC, a.id DESC
                LIMIT 1
              ) latest
            `
        : ctx.db.auditLog.findMany({
            ...(allowSupervision ? {} : { where: baseScope }),
            distinct: ["userId"],
            select: { userId: true, userName: true },
            orderBy: { createdAt: "desc" },
          }),
      useNativeSql
        ? allowSupervision
          ? ctx.db.$queryRaw<Array<{ operation: string | null }>>`
              WITH RECURSIVE distinct_ops AS (
                (
                  SELECT a.operation
                  FROM "AuditLog" a
                  WHERE a.operation IS NOT NULL
                  ORDER BY a.operation ASC
                  LIMIT 1
                )
                UNION ALL
                SELECT next_op.operation
                FROM distinct_ops d
                CROSS JOIN LATERAL (
                  SELECT a.operation
                  FROM "AuditLog" a
                  WHERE a.operation > d.operation
                  ORDER BY a.operation ASC
                  LIMIT 1
                ) next_op
              )
              SELECT d.operation
              FROM distinct_ops d
              ORDER BY d.operation ASC
            `
          : ctx.db.$queryRaw<Array<{ operation: string | null }>>`
              WITH RECURSIVE distinct_ops AS (
                (
                  SELECT a.operation
                  FROM "AuditLog" a
                  WHERE a.operation IS NOT NULL
                  ORDER BY a.operation ASC
                  LIMIT 1
                )
                UNION ALL
                SELECT next_op.operation
                FROM distinct_ops d
                CROSS JOIN LATERAL (
                  SELECT a.operation
                  FROM "AuditLog" a
                  WHERE a.operation > d.operation
                  ORDER BY a.operation ASC
                  LIMIT 1
                ) next_op
              )
              SELECT d.operation
              FROM distinct_ops d
              WHERE NOT (d.operation = ANY(${supervisionOperations}::text[]))
                AND NOT (d.operation LIKE 'messaging.%')
                AND EXISTS (
                  SELECT 1
                  FROM "AuditLog" a
                  WHERE a.operation = d.operation
                    AND NOT (a.entity = ANY(${supervisionEntities}::text[]))
                )
              ORDER BY d.operation ASC
            `
        : ctx.db.auditLog.findMany({
            distinct: ["operation"],
            select: { operation: true },
            where: scopeAuditLogWhere(
              { operation: { not: null } },
              allowSupervision,
            ),
            orderBy: { operation: "asc" },
          }),
      useNativeSql
        ? allowSupervision
          ? ctx.db.$queryRaw<Array<{ entity: string }>>`
              WITH RECURSIVE distinct_entities AS (
                (
                  SELECT a.entity
                  FROM "AuditLog" a
                  ORDER BY a.entity ASC
                  LIMIT 1
                )
                UNION ALL
                SELECT next_e.entity
                FROM distinct_entities d
                CROSS JOIN LATERAL (
                  SELECT a.entity
                  FROM "AuditLog" a
                  WHERE a.entity > d.entity
                  ORDER BY a.entity ASC
                  LIMIT 1
                ) next_e
              )
              SELECT d.entity
              FROM distinct_entities d
              ORDER BY d.entity ASC
            `
          : ctx.db.$queryRaw<Array<{ entity: string }>>`
              WITH RECURSIVE distinct_entities AS (
                (
                  SELECT a.entity
                  FROM "AuditLog" a
                  ORDER BY a.entity ASC
                  LIMIT 1
                )
                UNION ALL
                SELECT next_e.entity
                FROM distinct_entities d
                CROSS JOIN LATERAL (
                  SELECT a.entity
                  FROM "AuditLog" a
                  WHERE a.entity > d.entity
                  ORDER BY a.entity ASC
                  LIMIT 1
                ) next_e
              )
              SELECT d.entity
              FROM distinct_entities d
              WHERE NOT (d.entity = ANY(${supervisionEntities}::text[]))
                AND EXISTS (
                  SELECT 1
                  FROM "AuditLog" a
                  WHERE a.entity = d.entity
                    AND (a.operation IS NULL OR (NOT (a.operation = ANY(${supervisionOperations}::text[])) AND NOT (a.operation LIKE 'messaging.%')))
                )
              ORDER BY d.entity ASC
            `
        : ctx.db.auditLog.findMany({
            ...(allowSupervision ? {} : { where: baseScope }),
            distinct: ["entity"],
            select: { entity: true },
            orderBy: { entity: "asc" },
          }),
      ctx.portalAccess.maskManagementData
        ? Promise.resolve(null)
        : ctx.db.user.findMany({
            select: { id: true, name: true, username: true },
            orderBy: { name: "asc" },
          }),
    ]);

    let users: { id: string; name: string | null; username: string | null }[];
    if (fullUsers !== null) {
      users = fullUsers;
    } else {
      // Masked observers must not enumerate the full User table; only resolve
      // accounts actually referenced in visible AuditLog entries.
      const actorIds = [
        ...new Set(
          historical.flatMap((entry) => (entry.userId ? [entry.userId] : [])),
        ),
      ];
      users = actorIds.length
        ? await ctx.db.user.findMany({
            where: { id: { in: actorIds } },
            select: { id: true, name: true, username: true },
            orderBy: { name: "asc" },
          })
        : [];
    }
    return {
      users: auditActors(users, historical),
      operations: operations.flatMap((o) =>
        o.operation &&
        (allowSupervision ||
          !isSupervisionAuditEntry({ operation: o.operation }))
          ? [o.operation]
          : [],
      ),
      entities: entities
        .map((e) => e.entity)
        .filter(
          (entity) => allowSupervision || !isSupervisionAuditEntry({ entity }),
        ),
    };
  }),

  undoAudit: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(({ ctx, input }) =>
      executeUndoAudit(ctx.db, input.id, {
        id: ctx.session.user.id,
        name: ctx.session.user.name,
        role: ctx.session.role,
      }),
    ),
};

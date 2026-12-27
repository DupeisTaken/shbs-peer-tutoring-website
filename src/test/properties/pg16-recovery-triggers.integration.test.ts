import { randomUUID } from "node:crypto";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revokeAllAccountSessions } from "~/server/account/security";
import { correctAttendance } from "~/server/corrections/attendance";
import { db } from "~/server/db";
import { isLockDagEnforcementEnabled } from "~/server/lock-dag";
import { decideMembership } from "~/server/membership";
import { currentPolicy } from "~/server/policy-acceptance";
import { recoveryJson } from "~/server/recovery/capture";
import {
  applyRecoveryCheckpoint,
  applyRecoveryCheckpointFromOperator,
  captureRecoveryCheckpoint,
  findMissingRecoveryJournalCoverage,
  inspectRecoveryCheckpoint,
} from "~/server/recovery/checkpoint";
import {
  consumeRecoveryWorkflowDraft,
  readRecoveryWorkflowDraft,
} from "~/server/recovery/workflow-draft";
import {
  cancelTuteeSessionExcuse,
  excuseTuteeSession,
  reviewTuteeSessionExcuse,
} from "~/server/session-planning/tutee-excuse";
import { editOwnedStudentSignup } from "~/server/student-signup-editor";
import { recallStudentRequest } from "~/server/student-workflow";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const HOOK_TIMEOUT = 25_000;
const TEST_TIMEOUT = 45_000;

interface SessionVersionTracker {
  highWater: Map<string, number>;
}

function createSessionVersionTracker(): SessionVersionTracker {
  return { highWater: new Map() };
}

async function truncateDatabase() {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '2s'");
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '8s'");
      await resetTestDatabase(tx);
    },
    { maxWait: 2_000, timeout: 12_000 },
  );
}

function makeRestoreIntent(checkpointId: string, expectedFingerprint: string) {
  return {
    checkpointId,
    expectedFingerprint,
    clientKey: randomUUID(),
    reason: "Fuzz-verified recovery checkpoint compensation",
  };
}

function findLastMatch<T>(
  items: readonly T[],
  predicate: (item: T) => boolean,
): T | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item !== undefined && predicate(item)) {
      return item;
    }
  }
  return undefined;
}

/**
 * Relational & PostgreSQL 16 trigger invariant oracle executed after every step
 * in randomized mutation -> checkpoint -> recovery -> re-mutation sequences.
 */
async function assertPg16Invariants(
  tracker: SessionVersionTracker,
  options: { checkCatalogCoverage?: boolean } = {},
) {
  if (options.checkCatalogCoverage) {
    const missingCoverage = await db.$transaction((tx) =>
      findMissingRecoveryJournalCoverage(tx),
    );
    expect(missingCoverage).toEqual([]);
  }

  // 1. Consolidated PG16 relational/trigger/orphan invariant counts in one round-trip
  const [users, accountEmails, [counts]] = await Promise.all([
    db.user.findMany({
      select: {
        id: true,
        email: true,
        emailVerifiedAt: true,
        sessionVersion: true,
      },
    }),
    db.accountEmail.findMany({
      select: { email: true, userId: true, verifiedAt: true },
    }),
    db.$queryRaw<
      Array<{
        approvalJournalTriggers: number;
        approvalChanges: number;
        unrevokedResetTokens: number;
        unrevokedCodes: number;
        mismatchedUserNames: number;
        mismatchedTutorNames: number;
        mismatchedTuteeNames: number;
        overlappingRooms: number;
        illegalClosedPairings: number;
        illegalClosedActiveTutees: number;
        orphanedCheckpoints: number;
        orphanedEvents: number;
        orphanedChanges: number;
        orphanedReceipts: number;
        orphanedTracked: number;
        orphanedRestoreAudits: number;
      }>
    >`
      SELECT
        (SELECT COUNT(*)::int FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'ApprovalRequest'
            AND t.tgname = 'recovery_change_journal' AND NOT t.tgisinternal) AS "approvalJournalTriggers",
        (SELECT COUNT(*)::int FROM "RecoveryChange" WHERE entity = 'ApprovalRequest') AS "approvalChanges",
        (SELECT COUNT(*)::int FROM "PasswordResetToken" t
          WHERE t."consumedAt" IS NULL AND t."targetEmail" IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM "AccountEmail" ae
              WHERE ae."userId" = t."userId" AND ae.email = lower(trim(t."targetEmail"))
            )) AS "unrevokedResetTokens",
        (SELECT COUNT(*)::int FROM "EmailVerificationCode" c
          WHERE c."consumedAt" IS NULL AND c."targetEmail" IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM "AccountEmail" ae
              WHERE ae."userId" = c."userId" AND ae.email = lower(trim(c."targetEmail"))
            )) AS "unrevokedCodes",
        (SELECT COUNT(*)::int FROM "User" u
          WHERE u.name IS DISTINCT FROM NULLIF(
            public.program_person_name(
              u."firstName", u."lastName", u."preferredName",
              u."alternativeNames", u."legacyName", u.role::text, u.username
            ), ''
          )) AS "mismatchedUserNames",
        (SELECT COUNT(*)::int FROM "Tutor" t
          LEFT JOIN "User" u ON u."tutorId" = t.id
          WHERE t."englishName" IS DISTINCT FROM public.program_person_name(
            CASE WHEN t."nameFieldsConfirmed" THEN t."firstName" ELSE NULL END,
            CASE WHEN t."nameFieldsConfirmed" THEN t."lastName" ELSE NULL END,
            CASE WHEN t."nameFieldsConfirmed" THEN t."preferredName" ELSE NULL END,
            t."alternativeNames", t."legacyName",
            COALESCE(u.role::text, 'TUTOR'), COALESCE(u.username, t.username)
          )) AS "mismatchedTutorNames",
        (SELECT COUNT(*)::int FROM "Tutee" t
          LEFT JOIN "User" u ON u."studentId" = t.id
          WHERE t."englishName" IS DISTINCT FROM public.program_person_name(
            t."firstName", t."lastName", t."preferredName",
            t."alternativeNames", t."legacyName",
            COALESCE(u.role::text, 'STUDENT'), u.username
          )) AS "mismatchedTuteeNames",
        (SELECT COUNT(*)::int FROM "Pairing" a
          JOIN "Pairing" b
            ON a.id < b.id AND a."scheduleConfirmed" AND b."scheduleConfirmed"
           AND a."roomId" IS NOT NULL AND a."roomId" = b."roomId"
           AND a."termId" = b."termId" AND a."dayOfWeek" = b."dayOfWeek"
           AND a."startMin" < b."endMin" AND a."endMin" > b."startMin"
           AND NOT (
             a."groupId" IS NOT NULL AND b."groupId" IS NOT NULL
             AND a."groupId" = b."groupId" AND a."tutorId" = b."tutorId"
           )
           AND NOT EXISTS (
             SELECT 1 FROM "PairingExecutionSuccessor" e
             JOIN "Pairing" target ON target.id = e."targetPairingId" AND target."termId" = a."termId"
             WHERE e."sourcePairingId" = a.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM "PairingExecutionSuccessor" e
             JOIN "Pairing" target ON target.id = e."targetPairingId" AND target."termId" = b."termId"
             WHERE e."sourcePairingId" = b.id
           )) AS "overlappingRooms",
        (SELECT COUNT(*)::int FROM "PairingTutee" pt
          JOIN "StudentSurvey" s ON s."tuteeId" = pt."tuteeId"
          WHERE (
            s.state <> 'OPEN' OR s."invalidatedAt" IS NOT NULL
            OR (s."confirmedAt" IS NULL AND s."verificationDueAt" <= CURRENT_TIMESTAMP)
          ) AND NOT EXISTS (
            SELECT 1 FROM "StudentRequestExecutionAssignment" ex
            WHERE ex."pairingId" = pt."pairingId" AND ex."tuteeId" = pt."tuteeId"
              AND ex."releasedAt" IS NULL
          )) AS "illegalClosedPairings",
        (SELECT COUNT(*)::int FROM "Tutee" t
          JOIN "StudentSurvey" s ON s."tuteeId" = t.id
          WHERE t.status <> 'INACTIVE' AND (
            s.state <> 'OPEN' OR s."invalidatedAt" IS NOT NULL
            OR (s."confirmedAt" IS NULL AND s."verificationDueAt" <= CURRENT_TIMESTAMP)
          ) AND NOT EXISTS (
            SELECT 1 FROM "StudentRequestExecutionAssignment" ex
            WHERE ex."tuteeId" = t.id AND ex."releasedAt" IS NULL
          )) AS "illegalClosedActiveTutees",
        (SELECT COUNT(*)::int FROM "RecoveryCheckpoint" rc
          LEFT JOIN "RecoveryAction" ra ON ra.id = rc."actionId"
          WHERE ra.id IS NULL) AS "orphanedCheckpoints",
        (SELECT COUNT(*)::int FROM "RecoveryEvent" re
          LEFT JOIN "RecoveryAction" ra ON ra.id = re."actionId"
          WHERE ra.id IS NULL) AS "orphanedEvents",
        (SELECT COUNT(*)::int FROM "RecoveryChange" ch
          LEFT JOIN "RecoveryAction" ra ON ra.id = ch."actionId"
          LEFT JOIN "RecoveryEvent" re ON re.id = ch."eventId" AND re."actionId" = ch."actionId"
          WHERE ra.id IS NULL OR re.id IS NULL) AS "orphanedChanges",
        (SELECT COUNT(*)::int FROM "RecoveryReceipt" rr
          LEFT JOIN "RecoveryAction" ra ON ra.id = rr."actionId"
          WHERE ra.id IS NULL) AS "orphanedReceipts",
        (SELECT COUNT(*)::int FROM "RecoveryTrackedEntity" te
          LEFT JOIN "RecoveryAction" ra ON ra.id = te."actionId"
          WHERE ra.id IS NULL) AS "orphanedTracked",
        (SELECT COUNT(*)::int FROM "AuditLog" al
          WHERE al.operation = 'recovery.restoreCheckpoint'
            AND (
              NOT EXISTS (SELECT 1 FROM "RecoveryCheckpoint" rc WHERE rc.id = al.details->>'checkpointId')
              OR NOT EXISTS (SELECT 1 FROM "RecoveryReceipt" rr WHERE rr.id = al.details->>'receiptId')
            )) AS "orphanedRestoreAudits"
    `,
  ]);

  expect(counts).toEqual({
    approvalJournalTriggers: 0,
    approvalChanges: 0,
    unrevokedResetTokens: 0,
    unrevokedCodes: 0,
    mismatchedUserNames: 0,
    mismatchedTutorNames: 0,
    mismatchedTuteeNames: 0,
    overlappingRooms: 0,
    illegalClosedPairings: 0,
    illegalClosedActiveTutees: 0,
    orphanedCheckpoints: 0,
    orphanedEvents: 0,
    orphanedChanges: 0,
    orphanedReceipts: 0,
    orphanedTracked: 0,
    orphanedRestoreAudits: 0,
  });

  // 2. Email normalization, AccountEmail reservation sync, and sessionVersion monotonicity
  const emailByAddr = new Map(accountEmails.map((row) => [row.email, row]));
  const userIds = new Set(users.map((u) => u.id));

  for (const user of users) {
    expect(user.email).toBe(user.email.trim().toLowerCase());
    const reserved = emailByAddr.get(user.email);
    expect(reserved).toBeDefined();
    expect(reserved?.userId).toBe(user.id);
    expect(reserved?.verifiedAt?.getTime() ?? null).toBe(
      user.emailVerifiedAt?.getTime() ?? null,
    );
    const prevHigh = tracker.highWater.get(user.id);
    if (prevHigh !== undefined) {
      expect(user.sessionVersion).toBeGreaterThanOrEqual(prevHigh);
    }
    tracker.highWater.set(user.id, user.sessionVersion);
  }
  for (const row of accountEmails) {
    expect(userIds.has(row.userId)).toBe(true);
    expect(row.email).toBe(row.email.trim().toLowerCase());
  }
}

const cleanTokenArb = fc.string({
  unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
  minLength: 3,
  maxLength: 10,
});

const personLabelArb = fc.string({
  unit: fc.constantFrom(
    ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz".split(""),
  ),
  minLength: 2,
  maxLength: 10,
});

describe("PG16 recovery/undo & trigger invariant fuzzing", () => {
  beforeAll(() => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
  });

  afterAll(async () => {
    await truncateDatabase();
    await db.$disconnect();
  }, HOOK_TIMEOUT);

  it(
    "PARTICIPANT_TUTOR stateful command fuzzing: multi-tx mutation -> checkpoint -> undo -> re-mutation -> second recovery + ApprovalRequest exemption",
    async () => {
      type TutorStatus = "ACTIVE" | "OPTED_OUT";
      interface TrackedCheckpoint {
        id: string;
        actionId: string;
        statusBefore: TutorStatus;
        restored: boolean;
        knownFingerprint: string;
        dependentTxCount: number;
      }
      interface TutorModel {
        status: TutorStatus;
        checkpoints: TrackedCheckpoint[];
        restoredCount: number;
        approvalCount: number;
      }
      interface TutorReal {
        actor: { id: string; name: string };
        tutorId: string;
        tutorUserId: string;
        tracker: SessionVersionTracker;
        step: number;
      }

      const decideCmd = (
        kind: "OPT_OUT" | "REENTRY",
      ): fc.AsyncCommand<TutorModel, TutorReal> => ({
        check: (m) =>
          (kind === "OPT_OUT" && m.status === "ACTIVE") ||
          (kind === "REENTRY" && m.status === "OPTED_OUT"),
        async run(m, r) {
          r.step += 1;
          const prevStatus = m.status;
          const request = await db.tutorStatusRequest.create({
            data: {
              tutorId: r.tutorId,
              kind,
              eligibleAt: kind === "OPT_OUT" ? new Date(0) : null,
            },
          });
          await decideMembership(db, "tutor", request.id, true, r.actor);
          const nextStatus: TutorStatus =
            kind === "OPT_OUT" ? "OPTED_OUT" : "ACTIVE";
          m.status = nextStatus;

          // Every open earlier checkpoint observes the TutorStatusRequest create + decideMembership tx!
          for (const cp of m.checkpoints) {
            if (!cp.restored) {
              cp.dependentTxCount += 2;
            }
          }

          const newest = await db.recoveryCheckpoint.findFirstOrThrow({
            where: { adapter: "PARTICIPANT_TUTOR", sourceId: r.tutorId },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          });
          const plan = await inspectRecoveryCheckpoint(db, {
            checkpointId: newest.id,
          });
          expect(plan.coverage).toBe("COMPLETE");
          expect(plan.dependentEventCount).toBe(0);
          expect(plan.websiteEligible).toBe(true);

          m.checkpoints.push({
            id: newest.id,
            actionId: newest.actionId,
            statusBefore: prevStatus,
            restored: false,
            knownFingerprint: plan.fingerprint,
            dependentTxCount: 0,
          });

          const tutor = await db.tutor.findUniqueOrThrow({
            where: { id: r.tutorId },
          });
          expect(tutor.status).toBe(nextStatus);
          await assertPg16Invariants(r.tracker);
        },
        toString: () => `DecideMembership(${kind})`,
      });

      const editTutorNameCmd = (
        firstName: string,
        lastName: string,
        preferredName: string | null,
      ): fc.AsyncCommand<TutorModel, TutorReal> => ({
        check: () => true,
        async run(m, r) {
          r.step += 1;
          await db.tutor.update({
            where: { id: r.tutorId },
            data: {
              firstName,
              lastName,
              preferredName,
              alternativeNames: `Alt-${r.step}`,
              nameFieldsConfirmed: true,
            },
          });
          for (const cp of m.checkpoints) {
            if (!cp.restored) {
              cp.dependentTxCount += 1;
            }
          }
          await assertPg16Invariants(r.tracker);
        },
        toString: () =>
          `EditTutorName(${firstName},${lastName},${String(preferredName)})`,
      });

      const toggleDisplayCmd = (
        usePreferredNames: boolean,
        showAlternateNames: boolean,
      ): fc.AsyncCommand<TutorModel, TutorReal> => ({
        check: () => true,
        async run(m, r) {
          r.step += 1;
          const prev = await db.programSettings.findUnique({
            where: { id: "program" },
            select: { usePreferredNames: true, showAlternateNames: true },
          });
          const willCascade =
            prev?.usePreferredNames !== usePreferredNames ||
            prev.showAlternateNames !== showAlternateNames;
          await db.programSettings.upsert({
            where: { id: "program" },
            create: {
              id: "program",
              usePreferredNames,
              showAlternateNames,
            },
            update: {
              usePreferredNames,
              showAlternateNames,
            },
          });
          if (willCascade) {
            for (const cp of m.checkpoints) {
              if (!cp.restored) {
                cp.dependentTxCount += 1;
              }
            }
          }
          await assertPg16Invariants(r.tracker);
        },
        toString: () =>
          `ToggleProgramNameDisplay(pref=${String(usePreferredNames)},alt=${String(showAlternateNames)})`,
      });

      const approvalNoiseCmd = (
        nextState: "APPROVED" | "REJECTED" | "CANCELLED",
      ): fc.AsyncCommand<TutorModel, TutorReal> => ({
        check: () => true,
        async run(m, r) {
          r.step += 1;
          const activeCp = findLastMatch(m.checkpoints, (cp) => !cp.restored);
          const beforePlan = activeCp
            ? await inspectRecoveryCheckpoint(db, { checkpointId: activeCp.id })
            : null;

          const created = await db.approvalRequest.create({
            data: {
              requesterId: r.actor.id,
              requesterName: r.actor.name,
              operation: "tutor.updateStatus",
              payload: { tutorId: r.tutorId, step: r.step },
              fingerprint: `fp-${r.step}`,
              targets: { tutorId: r.tutorId },
              state: "PENDING",
            },
          });
          await db.approvalRequest.update({
            where: { id: created.id },
            data: {
              state: nextState,
              reviewerId: r.actor.id,
              reviewerName: r.actor.name,
              reviewNote: `Reviewed step ${r.step}`,
              reviewedAt: new Date(),
            },
          });
          m.approvalCount += 1;

          // ApprovalRequest exemption: MUST NOT alter dependentEventCount or fingerprint
          if (activeCp && beforePlan) {
            const afterPlan = await inspectRecoveryCheckpoint(db, {
              checkpointId: activeCp.id,
            });
            expect(afterPlan.dependentEventCount).toBe(
              beforePlan.dependentEventCount,
            );
            expect(afterPlan.fingerprint).toBe(beforePlan.fingerprint);
          }
          await assertPg16Invariants(r.tracker);
        },
        toString: () => `ApprovalRequestNoise(${nextState})`,
      });

      const securityBumpCmd = (
        field: "twoFactorEnabled" | "passwordHash",
      ): fc.AsyncCommand<TutorModel, TutorReal> => ({
        check: () => true,
        async run(m, r) {
          r.step += 1;
          const before = await db.user.findUniqueOrThrow({
            where: { id: r.tutorUserId },
            omit: { passwordHash: false },
          });
          const data =
            field === "twoFactorEnabled"
              ? { twoFactorEnabled: !before.twoFactorEnabled }
              : { passwordHash: `synthetic-hash-${r.step}` };

          const after = await db.user.update({
            where: { id: r.tutorUserId },
            data,
            omit: { passwordHash: false },
          });
          expect(after.sessionVersion).toBe(before.sessionVersion + 1);
          // User is in tutor checkpoint scope, so real later tx adds 1 dependent event.
          for (const cp of m.checkpoints) {
            if (!cp.restored) {
              cp.dependentTxCount += 1;
            }
          }
          await assertPg16Invariants(r.tracker);
        },
        toString: () => `SecurityBump(${field})`,
      });

      const restoreLatestCmd: fc.AsyncCommand<TutorModel, TutorReal> = {
        check: (m) => m.checkpoints.some((cp) => !cp.restored),
        async run(m, r) {
          r.step += 1;
          // Pick the most recent un-restored checkpoint.
          const target = findLastMatch(m.checkpoints, (cp) => !cp.restored);
          if (!target) return;

          const plan = await inspectRecoveryCheckpoint(db, {
            checkpointId: target.id,
          });
          expect(plan.coverage).toBe("COMPLETE");
          expect(plan.dependentEventCount).toBe(target.dependentTxCount);

          // If later transactions occurred after capture, stale fingerprint MUST reject with CONFLICT
          if (target.dependentTxCount > 0) {
            expect(plan.fingerprint).not.toBe(target.knownFingerprint);
            await expect(
              applyRecoveryCheckpoint(
                db,
                makeRestoreIntent(target.id, target.knownFingerprint),
                r.actor,
              ),
            ).rejects.toMatchObject({ code: "CONFLICT" });
          }

          const restoreIntent = makeRestoreIntent(target.id, plan.fingerprint);
          let receipt: { receiptId: string; replayed: boolean };

          if (plan.dependentEventCount <= 1) {
            expect(plan.websiteEligible).toBe(true);
            receipt = await applyRecoveryCheckpoint(db, restoreIntent, r.actor);
            expect(receipt.replayed).toBe(false);
            // Strict clientKey idempotency replay
            expect(
              await applyRecoveryCheckpoint(db, restoreIntent, r.actor),
            ).toMatchObject({
              receiptId: receipt.receiptId,
              replayed: true,
            });
          } else {
            expect(plan.websiteEligible).toBe(false);
            await expect(
              applyRecoveryCheckpoint(db, restoreIntent, r.actor),
            ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
            receipt = await applyRecoveryCheckpointFromOperator(
              db,
              restoreIntent,
              r.actor,
            );
            expect(receipt.replayed).toBe(false);
            expect(
              await applyRecoveryCheckpointFromOperator(
                db,
                restoreIntent,
                r.actor,
              ),
            ).toMatchObject({
              receiptId: receipt.receiptId,
              replayed: true,
            });
          }

          // Fresh clientKey on an already-restored checkpoint MUST reject with CONFLICT
          await expect(
            applyRecoveryCheckpointFromOperator(
              db,
              makeRestoreIntent(target.id, plan.fingerprint),
              r.actor,
            ),
          ).rejects.toMatchObject({ code: "CONFLICT" });

          expect(
            await db.recoveryReceipt.count({
              where: { actionId: target.actionId },
            }),
          ).toBe(1);

          target.restored = true;
          m.status = target.statusBefore;
          m.restoredCount += 1;

          // Compensating write updates Tutor in a real tx visible to any OTHER open checkpoints
          for (const cp of m.checkpoints) {
            if (!cp.restored && cp.id !== target.id) {
              cp.dependentTxCount += 1;
            }
          }

          const tutorAfter = await db.tutor.findUniqueOrThrow({
            where: { id: r.tutorId },
          });
          expect(tutorAfter.status).toBe(target.statusBefore);
          await assertPg16Invariants(r.tracker);
        },
        toString: () => "RestoreLatestCheckpoint",
      };

      const commandsArb = fc.commands(
        [
          fc.constant(decideCmd("OPT_OUT")),
          fc.constant(decideCmd("REENTRY")),
          fc.constant(restoreLatestCmd),
          fc.constant(restoreLatestCmd),
          fc
            .tuple(
              personLabelArb,
              personLabelArb,
              fc.option(personLabelArb, { nil: null }),
            )
            .map(([f, l, p]) => editTutorNameCmd(f, l, p)),
          fc
            .tuple(fc.boolean(), fc.boolean())
            .map(([u, s]) => toggleDisplayCmd(u, s)),
          fc
            .constantFrom(
              "APPROVED" as const,
              "REJECTED" as const,
              "CANCELLED" as const,
            )
            .map((state) => approvalNoiseCmd(state)),
          fc
            .constantFrom("twoFactorEnabled" as const, "passwordHash" as const)
            .map((field) => securityBumpCmd(field)),
        ],
        { maxCommands: 8 },
      );

      await fc.assert(
        fc.asyncProperty(commandsArb, async (cmds) => {
          await truncateDatabase();
          const tracker = createSessionVersionTracker();
          const term = await db.term.create({
            data: {
              id: "fuzz-tutor-term",
              schoolYear: "26-27",
              quarter: "Q1",
              name: "Fuzz Tutor Term",
              active: true,
            },
          });
          await db.policyDocument.upsert({
            where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
            create: {
              slug: "tutor-policy",
              locale: "en",
              title: "Tutor Policy",
              body: "Synthetic tutor participation policy",
            },
            update: { body: "Synthetic tutor participation policy" },
          });
          const policy = await db.$transaction((tx) =>
            currentPolicy(tx, "tutor-policy"),
          );
          const actor = await db.user.create({
            data: {
              id: "fuzz-tutor-admin",
              role: "ADMIN",
              email: "  Fuzz-Admin@Example.TEST ",
              name: "Fuzz Admin",
            },
          });
          const tutor = await db.tutor.create({
            data: {
              id: "fuzz-tutor-1",
              englishName: "Fuzz Tutor",
              firstName: "Fuzz",
              lastName: "Tutor",
              nameFieldsConfirmed: true,
              status: "ACTIVE",
              preferredAssignedBlocks: 2,
            },
          });
          const tutorUser = await db.user.create({
            data: {
              id: "fuzz-tutor-user",
              role: "TUTOR",
              email: "Fuzz.Tutor@Example.TEST",
              emailVerifiedAt: new Date(),
              tutor: { connect: { id: tutor.id } },
              passwordHash: "initial-hash",
              academicProfile: {
                create: {
                  status: "REPORTED",
                  gradeLevel: 11,
                  schoolYear: term.schoolYear,
                  confirmedAt: new Date(),
                  reconfirmRequired: false,
                },
              },
            },
          });
          await db.policyAcceptance.create({
            data: {
              userId: tutorUser.id,
              slug: "tutor-policy",
              revision: policy.revision,
              snapshot: policy.documents,
              signature: "Fuzz Tutor Signature",
            },
          });

          await assertPg16Invariants(tracker);

          const model: TutorModel = {
            status: "ACTIVE",
            checkpoints: [],
            restoredCount: 0,
            approvalCount: 0,
          };
          const real: TutorReal = {
            actor: { id: actor.id, name: actor.name ?? "Fuzz Admin" },
            tutorId: tutor.id,
            tutorUserId: tutorUser.id,
            tracker,
            step: 0,
          };

          await fc.asyncModelRun(() => ({ model, real }), cmds);
          await assertPg16Invariants(tracker, { checkCatalogCoverage: true });
        }),
        { numRuns: 2, seed: 20261227 },
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "STUDENT_WORKFLOW randomized edit -> undo -> re-edit -> second undo -> recall -> roster guard -> draft recovery -> adoption",
    async () => {
      const scenarioArb = fc.record({
        firstContact: cleanTokenArb,
        secondContact: cleanTokenArb,
        thirdContact: cleanTokenArb,
        addApprovalNoise: fc.boolean(),
        bumpSessionRevoked: fc.boolean(),
        useSecondChoice: fc.boolean(),
      });

      await truncateDatabase();
      const tracker = createSessionVersionTracker();
      const term = await db.term.create({
        data: {
          id: "fuzz-sw-term",
          schoolYear: "26-27",
          quarter: "Q1",
          name: "Fuzz SW Term",
          active: true,
        },
      });
      await db.programSettings.upsert({
        where: { id: "program" },
        create: {
          id: "program",
          signupFields: {},
          nameFields: {},
          offeredGrades: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        },
        update: {
          signupFields: {},
          nameFields: {},
          offeredGrades: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        },
      });
      await db.policyDocument.upsert({
        where: { slug_locale: { slug: "tutee-policy", locale: "en" } },
        create: {
          slug: "tutee-policy",
          locale: "en",
          title: "Tutee Policy",
          body: "Synthetic tutee policy",
        },
        update: { body: "Synthetic tutee policy" },
      });
      const policy = await db.$transaction((tx) =>
        currentPolicy(tx, "tutee-policy"),
      );
      const admin = await db.user.create({
        data: {
          id: "fuzz-sw-admin",
          role: "ADMIN",
          email: "SW.Admin@Example.TEST",
          name: "SW Admin",
        },
      });
      const subjectA = await db.subject.create({
        data: { id: "fuzz-sw-subj-a", name: "Fuzz Algebra" },
      });
      const subjectB = await db.subject.create({
        data: { id: "fuzz-sw-subj-b", name: "Fuzz Geometry" },
      });
      const slot = await db.timeSlot.create({
        data: {
          id: "fuzz-sw-slot",
          label: "Monday 16:00",
          dayOfWeek: 1,
          startMin: 960,
          endMin: 1020,
        },
      });
      const slotB = await db.timeSlot.create({
        data: {
          id: "fuzz-sw-slot-b",
          label: "Wednesday 16:00",
          dayOfWeek: 3,
          startMin: 960,
          endMin: 1020,
        },
      });
      let swIter = 0;

      await fc.assert(
        fc.asyncProperty(scenarioArb, async (scenario) => {
          swIter += 1;
          const p = `sw${swIter}`;
          const tutee = await db.tutee.create({
            data: {
              id: `${p}-tutee`,
              englishName: `Student ${swIter}`,
              firstName: "Student",
              lastName: `Case${swIter}`,
              intakeTermId: term.id,
              firstChoiceId: subjectA.id,
              status: "ACTIVE",
              availabilities: {
                create: [{ slotId: slot.id }, { slotId: slotB.id }],
              },
            },
          });
          const owner = await db.user.create({
            data: {
              id: `${p}-owner`,
              role: "STUDENT",
              email: `  ${p}.Student.Owner@Example.TEST  `,
              emailVerifiedAt: new Date(),
              student: { connect: { id: tutee.id } },
              tuteeMember: true,
              passwordHash: "owner-secret-hash",
              academicProfile: {
                create: {
                  status: "REPORTED",
                  gradeLevel: 10,
                  schoolYear: term.schoolYear,
                  confirmedAt: new Date(),
                  reconfirmRequired: false,
                },
              },
            },
            omit: { passwordHash: false },
          });
          await db.studentProfileOwnership.create({
            data: { userId: owner.id, tuteeId: tutee.id },
          });
          await db.policyAcceptance.create({
            data: {
              userId: owner.id,
              slug: "tutee-policy",
              revision: policy.revision,
              snapshot: policy.documents,
              signature: "private-original-consent-signature",
            },
          });

          const baseAnswers = {
            firstName: "Student",
            lastName: `Case${swIter}`,
            englishName: `Student Case${swIter}`,
            preferredContact: `orig-${scenario.firstContact}`,
            firstChoiceId: subjectA.id,
            slotIds: [slot.id, slotB.id],
          };
          const survey = await db.studentSurvey.create({
            data: {
              id: `${p}-survey`,
              email: owner.email,
              intakeTermId: term.id,
              tuteeId: tutee.id,
              payload: {
                ...baseAnswers,
                email: owner.email,
                signatureName: "private-original-consent-signature",
                agreed: true,
                policyRevision: policy.revision,
              },
              policyRevision: policy.revision,
              policySnapshot: policy.documents,
              confirmedAt: new Date(),
              tokenHash: randomUUID().replaceAll("-", "").repeat(2),
              expiresAt: new Date(Date.now() + 3_600_000),
            },
          });

          await assertPg16Invariants(tracker);

          // Step 1: First edit -> automatic STUDENT_WORKFLOW checkpoint
          await editOwnedStudentSignup(db, owner.id, {
            id: survey.id,
            expectedVersion: 0,
            clientKey: randomUUID(),
            answers: {
              ...baseAnswers,
              secondChoiceId: scenario.useSecondChoice
                ? subjectB.id
                : undefined,
              preferredContact: `edit1-${scenario.secondContact}`,
            },
          });
          const cp1 = await db.recoveryCheckpoint.findFirstOrThrow({
            where: { adapter: "STUDENT_WORKFLOW", sourceId: survey.id },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          });
          const plan1BeforeNoise = await inspectRecoveryCheckpoint(db, {
            checkpointId: cp1.id,
          });
          expect(plan1BeforeNoise.coverage).toBe("COMPLETE");
          expect(plan1BeforeNoise.dependentEventCount).toBe(0);

          if (scenario.addApprovalNoise) {
            await db.approvalRequest.create({
              data: {
                requesterId: admin.id,
                requesterName: "SW Admin",
                operation: "student.review",
                payload: { surveyId: survey.id },
                fingerprint: "sw-noise",
                targets: { surveyId: survey.id, tuteeId: tutee.id },
              },
            });
            const planAfterApproval = await inspectRecoveryCheckpoint(db, {
              checkpointId: cp1.id,
            });
            expect(planAfterApproval.dependentEventCount).toBe(0);
            expect(planAfterApproval.fingerprint).toBe(
              plan1BeforeNoise.fingerprint,
            );
          }

          if (scenario.bumpSessionRevoked) {
            const bumped = await db.user.update({
              where: { id: owner.id },
              data: { twoFactorEnabled: true },
            });
            expect(bumped.sessionVersion).toBe(owner.sessionVersion + 1);
          }

          const plan1 = await inspectRecoveryCheckpoint(db, {
            checkpointId: cp1.id,
          });
          expect(plan1.coverage).toBe("COMPLETE");
          expect(plan1.dependentEventCount).toBe(
            scenario.bumpSessionRevoked ? 1 : 0,
          );
          if (scenario.bumpSessionRevoked) {
            await expect(
              applyRecoveryCheckpoint(
                db,
                makeRestoreIntent(cp1.id, plan1BeforeNoise.fingerprint),
                admin,
              ),
            ).rejects.toMatchObject({ code: "CONFLICT" });
          }

          const intent1 = makeRestoreIntent(cp1.id, plan1.fingerprint);
          const receipt1 = await applyRecoveryCheckpoint(db, intent1, admin);
          expect(receipt1.replayed).toBe(false);
          expect(
            await applyRecoveryCheckpoint(db, intent1, admin),
          ).toMatchObject({ receiptId: receipt1.receiptId, replayed: true });

          const afterUndo1 = await db.studentSurvey.findUniqueOrThrow({
            where: { id: survey.id },
          });
          expect(afterUndo1.currentVersion).toBe(2);
          expect(afterUndo1.currentPayload).toHaveProperty(
            "preferredContact",
            baseAnswers.preferredContact,
          );
          expect(afterUndo1.tokenHash).toBe(survey.tokenHash);
          await assertPg16Invariants(tracker);

          // Step 2: Re-edit -> second checkpoint -> second undo
          await editOwnedStudentSignup(db, owner.id, {
            id: survey.id,
            expectedVersion: afterUndo1.currentVersion,
            clientKey: randomUUID(),
            answers: {
              ...baseAnswers,
              secondChoiceId: undefined,
              preferredContact: `edit2-${scenario.thirdContact}`,
            },
          });
          const cp2 = await db.recoveryCheckpoint.findFirstOrThrow({
            where: {
              adapter: "STUDENT_WORKFLOW",
              sourceId: survey.id,
              id: { not: cp1.id },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          });
          const plan2 = await inspectRecoveryCheckpoint(db, {
            checkpointId: cp2.id,
          });
          expect(plan2.coverage).toBe("COMPLETE");
          await applyRecoveryCheckpoint(
            db,
            makeRestoreIntent(cp2.id, plan2.fingerprint),
            admin,
          );
          const afterUndo2 = await db.studentSurvey.findUniqueOrThrow({
            where: { id: survey.id },
          });
          expect(afterUndo2.currentVersion).toBe(4);
          expect(afterUndo2.currentPayload).toHaveProperty(
            "preferredContact",
            baseAnswers.preferredContact,
          );
          await assertPg16Invariants(tracker);

          // Step 3: Recall -> closed student roster triggers -> draft recovery -> adoption
          const ticket = await db.studentActionConfirmation.create({
            data: {
              userId: owner.id,
              action: "RECALL",
              target: survey.id,
              readyAt: new Date(0),
              expiresAt: new Date(Date.now() + 3_600_000),
            },
          });
          await recallStudentRequest(db, owner.id, survey.id, ticket.id);

          // student_roster_status MUST reject reactivating a recalled tutee
          await expect(
            db.tutee.update({
              where: { id: tutee.id },
              data: { status: "ACTIVE" },
            }),
          ).rejects.toThrow(
            /Closed or expired student request cannot be assigned or reactivated/,
          );

          // student_roster_pairing MUST reject pairing a recalled tutee
          const tutor = await db.tutor.create({
            data: {
              id: `${p}-tutor`,
              englishName: "Guard Tutor",
              status: "ACTIVE",
            },
          });
          const pairing = await db.pairing.create({
            data: {
              id: `${p}-pairing`,
              tutorId: tutor.id,
              termId: term.id,
              subject: subjectA.name,
              dayOfWeek: 1,
              startMin: 960,
              endMin: 1020,
            },
          });
          await expect(
            db.pairingTutee.create({
              data: { pairingId: pairing.id, tuteeId: tutee.id },
            }),
          ).rejects.toThrow(
            /Closed or expired student request cannot be assigned or reactivated/,
          );

          const cpRecall = await db.recoveryCheckpoint.findFirstOrThrow({
            where: {
              adapter: "STUDENT_WORKFLOW",
              sourceId: survey.id,
              id: { notIn: [cp1.id, cp2.id] },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          });
          const recallPlan = await inspectRecoveryCheckpoint(db, {
            checkpointId: cpRecall.id,
          });
          expect(recallPlan.coverage).toBe("COMPLETE");
          await applyRecoveryCheckpoint(
            db,
            makeRestoreIntent(cpRecall.id, recallPlan.fingerprint),
            admin,
          );

          // Original request remains RECALLED; owner-only draft created without signature leakage
          expect(
            (
              await db.studentSurvey.findUniqueOrThrow({
                where: { id: survey.id },
              })
            ).state,
          ).toBe("RECALLED");
          const draft = await db.recoveryWorkflowDraft.findFirstOrThrow({
            where: { actionId: cpRecall.actionId },
          });
          expect(JSON.stringify(draft.answers)).not.toContain(
            "private-original-consent-signature",
          );
          await expect(
            readRecoveryWorkflowDraft(db, { draftId: draft.id }, admin),
          ).rejects.toMatchObject({ code: "NOT_FOUND" });
          expect(
            await readRecoveryWorkflowDraft(db, { draftId: draft.id }, owner),
          ).toMatchObject({ state: "PENDING_OWNER_REVIEW", version: 1 });

          // Owner submits fresh survey and adopts draft idempotently
          const freshSurvey = await db.studentSurvey.create({
            data: {
              email: owner.email,
              intakeTermId: term.id,
              payload: recoveryJson({
                ...baseAnswers,
                email: owner.email,
                signatureName: "fresh-explicit-agreement",
                agreed: true,
                policyRevision: policy.revision,
              }),
              policyRevision: policy.revision,
              policySnapshot: recoveryJson(policy.documents),
              tokenHash: randomUUID().replaceAll("-", "").repeat(2),
              expiresAt: new Date(Date.now() + 3_600_000),
              submittedAt: new Date(draft.createdAt.getTime() + 10),
            },
          });
          const adoption = {
            draftId: draft.id,
            expectedVersion: 1,
            surveyId: freshSurvey.id,
          };
          expect(
            await consumeRecoveryWorkflowDraft(db, adoption, owner),
          ).toMatchObject({ replayed: false, verificationRequired: true });
          expect(
            await consumeRecoveryWorkflowDraft(db, adoption, owner),
          ).toMatchObject({ replayed: true, verificationRequired: true });

          // Re-adopting with another survey MUST reject with CONFLICT
          await expect(
            consumeRecoveryWorkflowDraft(
              db,
              { draftId: draft.id, expectedVersion: 1, surveyId: survey.id },
              owner,
            ),
          ).rejects.toMatchObject({ code: "CONFLICT" });

          await assertPg16Invariants(tracker, { checkCatalogCoverage: true });
        }),
        { numRuns: 2, seed: 20261228 },
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "SESSION_PLANNING/SessionTuteeExcuse recovery journal + ATTENDANCE multi-cycle recovery + hours-journal privacy & baseline idempotency",
    async () => {
      const scenarioArb = fc.record({
        excuseFlow: fc.constantFrom(
          "ADVANCE_AND_CANCEL" as const,
          "LATE_APPROVE" as const,
          "LATE_REJECT" as const,
        ),
        firstEndMin: fc.constantFrom(990, 1020),
        secondEndMin: fc.constantFrom(930, 1050),
        privateSecret: cleanTokenArb,
        addIndependentCard: fc.boolean(),
      });

      await truncateDatabase();
      const tracker = createSessionVersionTracker();

      const term = await db.term.create({
        data: {
          id: "fuzz-att-term",
          schoolYear: "26-27",
          quarter: "Q1",
          name: "Fuzz Attendance Term",
          active: true,
        },
      });
      await db.programFeature.upsert({
        where: { key: "DISCIPLINE" },
        create: { key: "DISCIPLINE", enabled: true },
        update: { enabled: true },
      });
      for (const slug of ["tutee-policy", "tutor-policy"] as const) {
        await db.policyDocument.upsert({
          where: { slug_locale: { slug, locale: "en" } },
          create: {
            slug,
            locale: "en",
            title: `${slug} title`,
            body: `Synthetic ${slug}`,
          },
          update: { body: `Synthetic ${slug}` },
        });
      }
      const [tuteePolicy, tutorPolicy] = await db.$transaction(async (tx) => [
        await currentPolicy(tx, "tutee-policy"),
        await currentPolicy(tx, "tutor-policy"),
      ]);
      const head = await db.user.create({
        data: {
          id: "fuzz-att-head",
          role: "HEAD",
          email: "Att.Head@Example.TEST",
          name: "Att Head",
        },
      });
      let attIter = 0;

      await fc.assert(
        fc.asyncProperty(scenarioArb, async (scenario) => {
          attIter += 1;
          const p = `att${attIter}`;
          const tutor = await db.tutor.create({
            data: {
              id: `${p}-tutor`,
              englishName: `Att Tutor ${attIter}`,
              status: "ACTIVE",
            },
          });
          const tutorUser = await db.user.create({
            data: {
              id: `${p}-tutor-user`,
              role: "TUTOR",
              email: `${p}.Att.Tutor@Example.TEST`,
              emailVerifiedAt: new Date(),
              tutor: { connect: { id: tutor.id } },
              academicProfile: {
                create: {
                  status: "REPORTED",
                  gradeLevel: 11,
                  schoolYear: term.schoolYear,
                  confirmedAt: new Date(),
                  reconfirmRequired: false,
                },
              },
            },
          });
          const tutee = await db.tutee.create({
            data: {
              id: `${p}-tutee`,
              englishName: `Att Tutee ${attIter}`,
              status: "ACTIVE",
              intakeTermId: term.id,
            },
          });
          const tuteeUser = await db.user.create({
            data: {
              id: `${p}-tutee-user`,
              role: "STUDENT",
              email: `${p}.Att.Tutee@Example.TEST`,
              emailVerifiedAt: new Date(),
              student: { connect: { id: tutee.id } },
              tuteeMember: true,
              academicProfile: {
                create: {
                  status: "REPORTED",
                  gradeLevel: 10,
                  schoolYear: term.schoolYear,
                  confirmedAt: new Date(),
                  reconfirmRequired: false,
                },
              },
            },
          });
          await db.studentProfileOwnership.create({
            data: { userId: tuteeUser.id, tuteeId: tutee.id },
          });
          await db.policyAcceptance.createMany({
            data: [
              {
                userId: tuteeUser.id,
                slug: "tutee-policy",
                revision: tuteePolicy.revision,
                snapshot: tuteePolicy.documents,
                signature: "Att Tutee Sig",
              },
              {
                userId: tutorUser.id,
                slug: "tutor-policy",
                revision: tutorPolicy.revision,
                snapshot: tutorPolicy.documents,
                signature: "Att Tutor Sig",
              },
            ],
          });

          const pairing = await db.pairing.create({
            data: {
              id: `${p}-pairing`,
              tutorId: tutor.id,
              termId: term.id,
              subject: "Fuzz Physics",
              dayOfWeek: 1,
              startMin: 900,
              endMin: 960,
              tutees: { create: { tuteeId: tutee.id } },
            },
          });

          // 1. SessionPlanning + SessionTuteeExcuse recovery journaling (20261222020000)
          const plan = await db.sessionPlan.create({
            data: {
              id: `${p}-plan`,
              generationKey: `gen-${randomUUID()}`,
              tutorId: tutor.id,
              termId: term.id,
              originalDate: "2026-10-19",
              timeZone: "Asia/Shanghai",
              sourceFingerprint: "fp-src",
              sourceScheduleFingerprint: "fp-sched",
              assignments: {
                create: {
                  pairingId: pairing.id,
                  subject: pairing.subject,
                  tuteeIds: [tutee.id],
                  primary: true,
                },
              },
            },
          });
          const cohortStartsAt = new Date("2026-10-19T15:00:00+08:00");
          const cohortEndsAt = new Date("2026-10-19T15:45:00+08:00");
          const cohort = await db.sessionPlanCohort.create({
            data: {
              id: `${p}-cohort`,
              planId: plan.id,
              date: "2026-10-19",
              startMin: 900,
              endMin: 945,
              startsAt: cohortStartsAt,
              endsAt: cohortEndsAt,
              status: "SCHEDULED",
            },
          });
          await db.sessionPlanParticipant.create({
            data: {
              planId: plan.id,
              tuteeId: tutee.id,
              cohortId: cohort.id,
              status: "SCHEDULED",
            },
          });

          // Capture a PARTICIPANT_TUTOR checkpoint BEFORE excuse activity to verify
          // SessionTuteeExcuse trigger propagation & redaction via recovery_planning_references
          const tutorCp = await captureRecoveryCheckpoint(
            db,
            { adapter: "PARTICIPANT_TUTOR", sourceId: tutor.id },
            head,
          );

          const privateReason = `PRIVATE_EXCUSE_REASON_${scenario.privateSecret}`;
          const privateReviewNote = `PRIVATE_REVIEW_NOTE_${scenario.privateSecret}`;

          if (scenario.excuseFlow === "ADVANCE_AND_CANCEL") {
            const advanceNow = new Date("2026-10-18T18:00:00+08:00");
            const excused = await excuseTuteeSession(
              db,
              { id: tuteeUser.id },
              {
                cohortId: cohort.id,
                reason: privateReason,
                expectedCohortVersion: 1,
                expectedExcuseVersion: null,
              },
              advanceNow,
            );
            expect(excused.status).toBe("EXCUSED");
            await cancelTuteeSessionExcuse(
              db,
              { id: tuteeUser.id },
              {
                cohortId: cohort.id,
                expectedCohortVersion: 2,
                expectedExcuseVersion: excused.version,
              },
              new Date("2026-10-18T19:00:00+08:00"),
            );
          } else {
            const lateNow = new Date("2026-10-19T08:00:00+08:00");
            const pending = await excuseTuteeSession(
              db,
              { id: tuteeUser.id },
              {
                cohortId: cohort.id,
                reason: privateReason,
                expectedCohortVersion: 1,
                expectedExcuseVersion: null,
              },
              lateNow,
            );
            expect(pending.status).toBe("PENDING_TUTOR");
            const reviewed = await reviewTuteeSessionExcuse(
              db,
              { id: tutorUser.id, tutorId: tutor.id },
              {
                excuseId: pending.id,
                decision:
                  scenario.excuseFlow === "LATE_APPROVE" ? "APPROVE" : "REJECT",
                note: privateReviewNote,
                expectedVersion: pending.version,
                expectedCohortVersion: 2,
              },
              new Date("2026-10-19T09:00:00+08:00"),
            );
            expect(reviewed.status).toBe(
              scenario.excuseFlow === "LATE_APPROVE" ? "APPROVED" : "REJECTED",
            );
          }

          // Verify SessionTuteeExcuse changes were journaled on the tutor checkpoint AND
          // private free-text fields (`reason`, `reviewNote`) were strictly redacted.
          const excuseChanges = await db.recoveryChange.findMany({
            where: {
              actionId: tutorCp.actionId,
              entity: "SessionTuteeExcuse",
            },
          });
          expect(excuseChanges.length).toBeGreaterThanOrEqual(2);
          for (const ch of excuseChanges) {
            const serialized = JSON.stringify({
              before: ch.before,
              after: ch.after,
              recordKey: ch.recordKey,
            });
            expect(serialized).not.toContain(privateReason);
            expect(serialized).not.toContain(privateReviewNote);
            if (ch.after && typeof ch.after === "object") {
              expect(ch.after).not.toHaveProperty("reason");
              expect(ch.after).not.toHaveProperty("reviewNote");
            }
          }
          // Parent SessionPlan must have been tracked automatically by recovery_capture_change
          expect(
            await db.recoveryTrackedEntity.findUnique({
              where: {
                actionId_entity_recordId: {
                  actionId: tutorCp.actionId,
                  entity: "SessionPlan",
                  recordId: plan.id,
                },
              },
            }),
          ).not.toBeNull();

          // 2. ATTENDANCE multi-cycle correction -> checkpoint -> undo -> re-correct -> second undo
          const session = await db.session.create({
            data: {
              id: `${p}-session`,
              tutorId: tutor.id,
              pairingId: pairing.id,
              date: new Date("2026-10-05T00:00:00Z"),
              schoolYear: "26-27",
              quarter: "Q1",
              month: "2026-10",
              startMin: 900,
              endMin: 960,
              durationMin: 60,
              shFactor: 2,
              shCount: 2,
              online: true,
              tutorStatus: "PRESENT",
              ratingPreparedness: 3,
              ratingParticipation: 3,
              ratingUnderstanding: 3,
              ratingBehavior: 3,
              ratingProgress: 3,
              tutees: { create: { tuteeId: tutee.id, status: "PRESENT" } },
            },
          });

          await correctAttendance(
            db,
            {
              ...session,
              expectedUpdatedAt: session.updatedAt,
              endMin: scenario.firstEndMin,
              reason: "First randomized duration edit",
              tutees: [
                { tuteeId: tutee.id, status: "PRESENT", absenceReason: null },
              ],
            },
            head,
          );
          const attCp1 = await db.recoveryCheckpoint.findFirstOrThrow({
            where: { adapter: "ATTENDANCE", sourceId: session.id },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          });

          if (scenario.addIndependentCard) {
            await db.disciplinaryCard.create({
              data: {
                id: `${p}-ind-card`,
                tuteeId: tutee.id,
                color: "YELLOW",
                source: "TUTOR",
                reviewStatus: "VALID",
              },
            });
          }

          // ApprovalRequest noise must never poison ATTENDANCE inspection
          await db.approvalRequest.create({
            data: {
              requesterId: head.id,
              requesterName: "Att Head",
              operation: "attendance.correct",
              payload: { sessionId: session.id },
              fingerprint: "att-approval-fp",
              targets: { sessionId: session.id, tutorId: tutor.id },
            },
          });

          const attPlan1 = await inspectRecoveryCheckpoint(db, {
            checkpointId: attCp1.id,
          });
          expect(attPlan1.coverage).toBe("COMPLETE");
          expect(attPlan1.blockers).toEqual([]);
          expect(attPlan1.dependentEventCount).toBe(
            scenario.addIndependentCard ? 1 : 0,
          );

          const attIntent1 = makeRestoreIntent(attCp1.id, attPlan1.fingerprint);
          const attReceipt1 = await applyRecoveryCheckpoint(
            db,
            attIntent1,
            head,
          );
          expect(
            await applyRecoveryCheckpoint(db, attIntent1, head),
          ).toMatchObject({ receiptId: attReceipt1.receiptId, replayed: true });

          const restoredSession1 = await db.session.findUniqueOrThrow({
            where: { id: session.id },
          });
          expect(restoredSession1.endMin).toBe(960);
          expect(restoredSession1.shCount).toBe(2);
          if (scenario.addIndependentCard) {
            expect(
              (
                await db.disciplinaryCard.findUniqueOrThrow({
                  where: { id: `${p}-ind-card` },
                })
              ).reviewStatus,
            ).toBe("VALID");
          }

          // Re-mutate attendance -> second checkpoint -> restore second checkpoint
          await correctAttendance(
            db,
            {
              ...restoredSession1,
              expectedUpdatedAt: restoredSession1.updatedAt,
              endMin: scenario.secondEndMin,
              comments: `Second edit ${scenario.privateSecret}`,
              reason: "Second randomized duration edit",
              tutees: [
                { tuteeId: tutee.id, status: "PRESENT", absenceReason: null },
              ],
            },
            head,
          );
          const attCp2 = await db.recoveryCheckpoint.findFirstOrThrow({
            where: {
              adapter: "ATTENDANCE",
              sourceId: session.id,
              id: { not: attCp1.id },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          });
          const attPlan2 = await inspectRecoveryCheckpoint(db, {
            checkpointId: attCp2.id,
          });
          expect(attPlan2.coverage).toBe("COMPLETE");
          await applyRecoveryCheckpoint(
            db,
            makeRestoreIntent(attCp2.id, attPlan2.fingerprint),
            head,
          );
          expect(
            await db.session.findUniqueOrThrow({ where: { id: session.id } }),
          ).toMatchObject({ endMin: 960, shCount: 2, comments: null });

          // 3. Hours recovery journal redaction + idempotent recovery_register_hours_baseline()
          const hoursPrefix = `${p}-hours-${scenario.privateSecret}`;
          const monthlySchedule = await db.monthlyHoursSchedule.create({
            data: {
              id: `${hoursPrefix}-ms`,
              recipientUserIds: [`private-staff-${scenario.privateSecret}`],
            },
          });
          await db.monthlyHoursReport.create({
            data: {
              id: `${hoursPrefix}-mr`,
              scheduleId: monthlySchedule.id,
              month: `2026-${String(attIter).padStart(2, "0")}`,
              revision: 1,
              configVersion: 0,
              timeZone: "Asia/Shanghai",
              contentHash: "a".repeat(64),
              generationHash: "b".repeat(64),
              generationKey: `${hoursPrefix}-mkey`,
              snapshot: { secret: `private-snap-${scenario.privateSecret}` },
              intendedRecipients: [
                `private-rcpt-${scenario.privateSecret}@example.test`,
              ],
              reason: `private-hours-reason-${scenario.privateSecret}`,
            },
          });
          const schoolSchedule = await db.schoolHoursSchedule.create({
            data: {
              id: `${hoursPrefix}-ss`,
              recipientEmails: [
                `private-school-${scenario.privateSecret}@example.test`,
              ],
              recipientLabels: {
                [`private-school-${scenario.privateSecret}@example.test`]: `private-label-${scenario.privateSecret}`,
              },
              openingBaseline: {
                secret: `private-open-${scenario.privateSecret}`,
              },
            },
          });
          const schoolReport = await db.schoolHoursReport.create({
            data: {
              id: `${hoursPrefix}-sr`,
              scheduleId: schoolSchedule.id,
              month: `2026-${String(attIter).padStart(2, "0")}`,
              revision: 1,
              configVersion: 0,
              baselineVersion: 0,
              timeZone: "Asia/Shanghai",
              contentHash: "c".repeat(64),
              generationHash: "d".repeat(64),
              generationKey: `${hoursPrefix}-skey`,
              generatedById: tutorUser.id,
              snapshot: { secret: `private-ssnap-${scenario.privateSecret}` },
              sourceBaseline: {
                secret: `private-sbase-${scenario.privateSecret}`,
              },
              intendedRecipients: [
                `private-school-${scenario.privateSecret}@example.test`,
              ],
              linkTokenHash: `private-token-${scenario.privateSecret}`,
              reason: `private-sreason-${scenario.privateSecret}`,
            },
          });
          await db.schoolHoursSchedule.update({
            where: { id: schoolSchedule.id },
            data: { headReportId: schoolReport.id },
          });

          const hoursRoot = await db.recoveryAction.create({
            data: {
              id: `${hoursPrefix}-root`,
              kind: "INITIAL_ADMISSION",
              applicationId: `${hoursPrefix}-app`,
              before: {},
              after: {},
            },
          });
          await db.recoveryTrackedEntity.createMany({
            data: [
              {
                actionId: hoursRoot.id,
                entity: "MonthlyHoursSchedule",
                recordId: monthlySchedule.id,
              },
              {
                actionId: hoursRoot.id,
                entity: "User",
                recordId: tutorUser.id,
              },
            ],
          });

          await db.$executeRaw`SELECT public.recovery_register_hours_baseline()`;
          const baselineChanges1 = await db.recoveryChange.findMany({
            where: { actionId: hoursRoot.id },
            orderBy: { id: "asc" },
          });
          expect(baselineChanges1).toHaveLength(4);
          for (const ch of baselineChanges1) {
            expect(ch.operation).toBe("BASELINE");
            const serialized = JSON.stringify({
              after: ch.after,
              recordKey: ch.recordKey,
            });
            expect(serialized).not.toContain("private-");
          }

          // Second baseline call MUST be strictly idempotent
          await db.$executeRaw`SELECT public.recovery_register_hours_baseline()`;
          const baselineChanges2 = await db.recoveryChange.findMany({
            where: { actionId: hoursRoot.id },
            orderBy: { id: "asc" },
          });
          expect(baselineChanges2).toEqual(baselineChanges1);

          await assertPg16Invariants(tracker, { checkCatalogCoverage: true });
        }),
        { numRuns: 2, seed: 20261229 },
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "PG16 trigger & relational guard adversarial fuzzing: emails, names, sessionVersion, combined_account_guard, pairing_room_guard",
    async () => {
      const triggerCaseArb = fc.record({
        emailLocal1: cleanTokenArb,
        emailLocal2: cleanTokenArb,
        firstVerified: fc.boolean(),
        firstName: personLabelArb,
        lastName: personLabelArb,
        preferredName: fc.option(personLabelArb, { nil: null }),
        altName: fc.option(personLabelArb, { nil: null }),
        usePreferred: fc.boolean(),
        showAlt: fc.boolean(),
        illegalCombinedField: fc.constantFrom(
          "clearMergedInto" as const,
          "setPasswordHash" as const,
          "setTutorId" as const,
          "changeRole" as const,
          "changeEmail" as const,
          "changeUsername" as const,
        ),
        slotAStart: fc.constantFrom(480, 540, 600, 660),
        slotALen: fc.constantFrom(60, 90),
        slotBStart: fc.constantFrom(510, 540, 600, 720),
        slotBLen: fc.constantFrom(60, 90),
        confirmB: fc.boolean(),
        sameGroup: fc.boolean(),
      });

      await truncateDatabase();
      const tracker = createSessionVersionTracker();
      let iteration = 0;

      await fc.assert(
        fc.asyncProperty(triggerCaseArb, async (tc) => {
          iteration += 1;
          const p = `t${iteration}`;

          // A. Email normalize, reserve, duplicate rejection, and revoke_removed_email
          const rawEmail1 = `  ${p}-${tc.emailLocal1.toUpperCase()}@Example.TEST `;
          const normEmail1 = `${p}-${tc.emailLocal1.toLowerCase()}@example.test`;
          const rawEmail2 = `  ${p}-${tc.emailLocal2.toUpperCase()}-ALT@Example.TEST  `;
          const normEmail2 = `${p}-${tc.emailLocal2.toLowerCase()}-alt@example.test`;

          const user1 = await db.user.create({
            data: {
              id: `${p}-user-1`,
              role: "TUTOR",
              email: rawEmail1,
              emailVerifiedAt: tc.firstVerified ? new Date() : null,
              firstName: tc.firstName,
              lastName: tc.lastName,
              preferredName: tc.preferredName,
              alternativeNames: tc.altName,
              passwordHash: "hash-1",
            },
            omit: { passwordHash: false },
          });
          expect(user1.email).toBe(normEmail1);

          // Duplicate email across distinct account MUST reject with 23505
          await expect(
            db.user.create({
              data: {
                id: `${p}-user-dup`,
                role: "STUDENT",
                email: ` ${normEmail1.toUpperCase()} `,
              },
            }),
          ).rejects.toThrow();

          // Create active reset token & verification code for email1 before transition
          const resetToken = await db.passwordResetToken.create({
            data: {
              userId: user1.id,
              targetEmail: normEmail1,
              tokenHash: `reset-${randomUUID()}`,
              expiresAt: new Date(Date.now() + 3_600_000),
            },
          });
          const loginCode = await db.emailVerificationCode.create({
            data: {
              userId: user1.id,
              targetEmail: normEmail1,
              codeHash: `code-${randomUUID()}`,
              purpose: "LOGIN_2FA",
              expiresAt: new Date(Date.now() + 3_600_000),
            },
          });

          // Change primary email -> unverified old email removed (triggering account_email_revoke),
          // verified old email retained as secondary until explicitly deleted
          const updatedUser1 = await db.user.update({
            where: { id: user1.id },
            data: { email: rawEmail2, emailVerifiedAt: new Date() },
          });
          expect(updatedUser1.email).toBe(normEmail2);
          // LOGIN_2FA code always consumed on primary email change
          expect(
            (
              await db.emailVerificationCode.findUniqueOrThrow({
                where: { id: loginCode.id },
              })
            ).consumedAt,
          ).not.toBeNull();

          if (!tc.firstVerified) {
            expect(
              await db.accountEmail.findUnique({
                where: { email: normEmail1 },
              }),
            ).toBeNull();
            expect(
              (
                await db.passwordResetToken.findUniqueOrThrow({
                  where: { id: resetToken.id },
                })
              ).consumedAt,
            ).not.toBeNull();
          } else {
            expect(
              await db.accountEmail.findUnique({
                where: { email: normEmail1 },
              }),
            ).not.toBeNull();
            // Explicitly deleting the secondary email MUST trigger account_email_revoke
            await db.accountEmail.delete({ where: { email: normEmail1 } });
            expect(
              (
                await db.passwordResetToken.findUniqueOrThrow({
                  where: { id: resetToken.id },
                })
              ).consumedAt,
            ).not.toBeNull();
          }

          // B. Program name display trigger cascade + Tutor/Tutee name triggers
          const tutor = await db.tutor.create({
            data: {
              id: `${p}-tutor-1`,
              englishName: "Legacy Tutor",
              firstName: tc.firstName,
              lastName: tc.lastName,
              preferredName: tc.preferredName,
              alternativeNames: tc.altName,
              nameFieldsConfirmed: true,
              status: "ACTIVE",
            },
          });
          const tutee = await db.tutee.create({
            data: {
              id: `${p}-tutee-1`,
              englishName: "Legacy Tutee",
              firstName: tc.firstName,
              lastName: tc.lastName,
              preferredName: tc.preferredName,
              alternativeNames: tc.altName,
              status: "ACTIVE",
            },
          });
          await db.programSettings.upsert({
            where: { id: "program" },
            create: {
              id: "program",
              usePreferredNames: tc.usePreferred,
              showAlternateNames: tc.showAlt,
            },
            update: {
              usePreferredNames: tc.usePreferred,
              showAlternateNames: tc.showAlt,
            },
          });
          await assertPg16Invariants(tracker);

          // Flip both toggles to exercise UPDATE branch of program_name_display
          await db.programSettings.update({
            where: { id: "program" },
            data: {
              usePreferredNames: !tc.usePreferred,
              showAlternateNames: !tc.showAlt,
            },
          });
          await assertPg16Invariants(tracker);

          // C. account_session_version trigger: security vs non-security + backward historyAccessRevision guard
          const uBefore = await db.user.findUniqueOrThrow({
            where: { id: user1.id },
          });
          const uAfterNonSec = await db.user.update({
            where: { id: user1.id },
            data: { alternativeNames: "NonSecChange" },
          });
          expect(uAfterNonSec.sessionVersion).toBe(uBefore.sessionVersion);

          const uAfterSec = await db.user.update({
            where: { id: user1.id },
            data: {
              historyAccessRevision: uBefore.historyAccessRevision + 1,
            },
          });
          expect(uAfterSec.sessionVersion).toBe(uBefore.sessionVersion + 1);

          const uAfterRevoke = await db.user.update({
            where: { id: user1.id },
            data: { sessionRevokedAt: new Date() },
          });
          expect(uAfterRevoke.sessionVersion).toBe(
            uAfterSec.sessionVersion + 1,
          );

          await expect(
            db.user.update({
              where: { id: user1.id },
              data: { historyAccessRevision: uBefore.historyAccessRevision },
            }),
          ).rejects.toThrow(/History access revisions cannot move backwards/);

          // D. combined_account_guard trigger: retired login mutations & delete guards
          const retired = await db.user.create({
            data: {
              id: `${p}-user-retired`,
              role: "STUDENT",
              email: `${p}-retired-${tc.emailLocal1}@example.test`,
              username: `${p}_retired_${tc.emailLocal1}`,
              mergedIntoId: user1.id,
              passwordHash: null,
            },
          });
          const illegalUpdate =
            tc.illegalCombinedField === "clearMergedInto"
              ? { mergedIntoId: null }
              : tc.illegalCombinedField === "setPasswordHash"
                ? { passwordHash: "illegal-revive" }
                : tc.illegalCombinedField === "setTutorId"
                  ? { tutorId: tutor.id }
                  : tc.illegalCombinedField === "changeRole"
                    ? { role: "ADMIN" as const }
                    : tc.illegalCombinedField === "changeEmail"
                      ? { email: `${p}-hijack-${tc.emailLocal2}@example.test` }
                      : { username: `${p}_hijack_${tc.emailLocal2}` };

          await expect(
            db.user.update({
              where: { id: retired.id },
              data: illegalUpdate,
            }),
          ).rejects.toThrow(/Retired login cannot be restored or reassigned/);

          await expect(
            db.user.delete({ where: { id: retired.id } }),
          ).rejects.toThrow(/Combined account history must be retained/);
          await expect(
            db.user.delete({ where: { id: user1.id } }),
          ).rejects.toThrow(/Combined account history must be retained/);

          // E. pairing_room_guard trigger: confirmed room overlap + RoomUnavailability
          const term = await db.term.create({
            data: {
              id: `${p}-term`,
              schoolYear: `${20 + iteration}-${21 + iteration}`,
              quarter: "Q1",
              name: `Trig Term ${iteration}`,
              active: false,
            },
          });
          const room = await db.room.create({
            data: { id: `${p}-room`, name: `Room ${100 + iteration}` },
          });
          const group = tc.sameGroup
            ? await db.pairingGroup.create({
                data: {
                  id: `${p}-group`,
                  tutorId: tutor.id,
                  termId: term.id,
                  primaryPairingId: `${p}-pairing-a`,
                },
              })
            : null;

          const aEnd = tc.slotAStart + tc.slotALen;
          const bEnd = tc.slotBStart + tc.slotBLen;
          await db.pairing.create({
            data: {
              id: `${p}-pairing-a`,
              tutorId: tutor.id,
              termId: term.id,
              subject: "Math A",
              dayOfWeek: 2,
              startMin: tc.slotAStart,
              endMin: aEnd,
              roomId: room.id,
              groupId: group?.id ?? null,
              scheduleConfirmed: true,
              tutees: { create: { tuteeId: tutee.id } },
            },
          });

          const overlaps = tc.slotAStart < bEnd && aEnd > tc.slotBStart;
          const shouldReject = tc.confirmB && overlaps && !tc.sameGroup;

          const createB = () =>
            db.pairing.create({
              data: {
                id: `${p}-pairing-b`,
                tutorId: tutor.id,
                termId: term.id,
                subject: "Physics B",
                dayOfWeek: 2,
                startMin: tc.slotBStart,
                endMin: bEnd,
                roomId: room.id,
                groupId: group?.id ?? null,
                scheduleConfirmed: tc.confirmB,
              },
            });

          if (shouldReject) {
            await expect(createB()).rejects.toThrow(
              /Room already allocated at this time/,
            );
          } else {
            await expect(createB()).resolves.toMatchObject({
              id: `${p}-pairing-b`,
            });
          }

          // RoomUnavailability MUST block confirmed pairing at that time
          await db.roomUnavailability.create({
            data: {
              roomId: room.id,
              dayOfWeek: 4,
              startMin: 800,
              endMin: 900,
              reason: "Maintenance",
            },
          });
          await expect(
            db.pairing.create({
              data: {
                id: `${p}-pairing-blocked`,
                tutorId: tutor.id,
                termId: term.id,
                subject: "Blocked",
                dayOfWeek: 4,
                startMin: 830,
                endMin: 890,
                roomId: room.id,
                scheduleConfirmed: true,
              },
            }),
          ).rejects.toThrow(/Room already allocated at this time/);

          await assertPg16Invariants(tracker, { checkCatalogCoverage: true });
        }),
        { numRuns: 3, seed: 20261230 },
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "REPRODUCER: revokeAllAccountSessions (User.sessionRevokedAt) must NOT poison active recovery checkpoints",
    async () => {
      await truncateDatabase();
      const tracker = createSessionVersionTracker();

      const term = await db.term.create({
        data: {
          id: "repro-term",
          schoolYear: "26-27",
          quarter: "Q1",
          name: "Repro Term",
          active: true,
        },
      });
      const admin = await db.user.create({
        data: {
          id: "repro-admin",
          role: "ADMIN",
          email: "repro-admin@example.test",
          name: "Repro Admin",
        },
      });
      const tutor = await db.tutor.create({
        data: {
          id: "repro-tutor",
          englishName: "Repro Tutor",
          status: "ACTIVE",
        },
      });
      const tutorUser = await db.user.create({
        data: {
          id: "repro-tutor-user",
          role: "TUTOR",
          email: "repro-tutor@example.test",
          emailVerifiedAt: new Date(),
          tutor: { connect: { id: tutor.id } },
          academicProfile: {
            create: {
              status: "REPORTED",
              gradeLevel: 11,
              schoolYear: term.schoolYear,
              confirmedAt: new Date(),
              reconfirmRequired: false,
            },
          },
        },
      });
      await db.policyDocument.upsert({
        where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
        create: {
          slug: "tutor-policy",
          locale: "en",
          title: "Tutor Policy",
          body: "Synthetic tutor policy",
        },
        update: { body: "Synthetic tutor policy" },
      });
      const policy = await db.$transaction((tx) =>
        currentPolicy(tx, "tutor-policy"),
      );
      await db.policyAcceptance.create({
        data: {
          userId: tutorUser.id,
          slug: "tutor-policy",
          revision: policy.revision,
          snapshot: policy.documents,
          signature: "Repro Tutor Sig",
        },
      });

      const request = await db.tutorStatusRequest.create({
        data: { tutorId: tutor.id, kind: "OPT_OUT", eligibleAt: new Date(0) },
      });
      await decideMembership(db, "tutor", request.id, true, {
        id: admin.id,
        name: "Repro Admin",
      });
      const checkpoint = await db.recoveryCheckpoint.findFirstOrThrow({
        where: { adapter: "PARTICIPANT_TUTOR", sourceId: tutor.id },
      });

      const beforePlan = await inspectRecoveryCheckpoint(db, {
        checkpointId: checkpoint.id,
      });
      expect(beforePlan.coverage).toBe("COMPLETE");
      expect(beforePlan.dependentEventCount).toBe(0);

      // User exercises real self-service "Sign out all devices" (account.revokeAllSessions)
      await revokeAllAccountSessions(db, tutorUser.id);

      const bumpedUser = await db.user.findUniqueOrThrow({
        where: { id: tutorUser.id },
      });
      expect(bumpedUser.sessionVersion).toBe(tutorUser.sessionVersion + 1);
      expect(bumpedUser.sessionRevokedAt).not.toBeNull();

      // Inspecting the checkpoint after self-service session revocation MUST remain
      // COMPLETE (preserving live sessionRevokedAt & sessionVersion just like passwordHash / twoFactorEnabled)
      const afterPlan = await inspectRecoveryCheckpoint(db, {
        checkpointId: checkpoint.id,
      });
      expect(afterPlan.blockers).toEqual([]);
      expect(afterPlan.coverage).toBe("COMPLETE");
      expect(afterPlan.dependentEventCount).toBe(1);
      expect(afterPlan.websiteEligible).toBe(true);

      const receipt = await applyRecoveryCheckpoint(
        db,
        makeRestoreIntent(checkpoint.id, afterPlan.fingerprint),
        { id: admin.id, name: "Repro Admin" },
      );
      expect(receipt.replayed).toBe(false);

      // Live sessionVersion and sessionRevokedAt MUST be preserved (never rolled back)
      const userAfterRestore = await db.user.findUniqueOrThrow({
        where: { id: tutorUser.id },
      });
      expect(userAfterRestore.sessionVersion).toBe(bumpedUser.sessionVersion);
      expect(userAfterRestore.sessionRevokedAt).toEqual(
        bumpedUser.sessionRevokedAt,
      );

      await assertPg16Invariants(tracker, { checkCatalogCoverage: true });
    },
    TEST_TIMEOUT,
  );

  it(
    "REPRODUCER: primary email change & secondary email removal consuming active EmailVerificationCode/PasswordResetToken must NOT poison active recovery checkpoints",
    async () => {
      await truncateDatabase();
      const tracker = createSessionVersionTracker();

      const term = await db.term.upsert({
        where: { id: "repro-term" },
        create: {
          id: "repro-term",
          schoolYear: "26-27",
          quarter: "Q1",
          name: "Repro Term",
          active: true,
        },
        update: { active: true },
      });
      const admin = await db.user.upsert({
        where: { id: "repro-email-admin" },
        create: {
          id: "repro-email-admin",
          role: "ADMIN",
          email: "repro-email-admin@example.test",
          name: "Repro Email Admin",
        },
        update: {},
      });
      const tutor = await db.tutor.create({
        data: {
          id: "repro-email-tutor",
          englishName: "Repro Email Tutor",
          status: "ACTIVE",
        },
      });
      const tutorUser = await db.user.create({
        data: {
          id: "repro-email-tutor-user",
          role: "TUTOR",
          email: "repro-email-old@example.test",
          emailVerifiedAt: new Date(),
          tutor: { connect: { id: tutor.id } },
          academicProfile: {
            create: {
              status: "REPORTED",
              gradeLevel: 11,
              schoolYear: term.schoolYear,
              confirmedAt: new Date(),
              reconfirmRequired: false,
            },
          },
        },
      });
      await db.policyDocument.upsert({
        where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
        create: {
          slug: "tutor-policy",
          locale: "en",
          title: "Tutor Policy",
          body: "Synthetic tutor policy",
        },
        update: { body: "Synthetic tutor policy" },
      });
      const policy = await db.$transaction((tx) =>
        currentPolicy(tx, "tutor-policy"),
      );
      await db.policyAcceptance.create({
        data: {
          userId: tutorUser.id,
          slug: "tutor-policy",
          revision: policy.revision,
          snapshot: policy.documents,
          signature: "Repro Email Tutor Sig",
        },
      });

      // Ordinary pending 2FA code and password reset token exist on the tutor's account before the checkpoint.
      const secondaryEmail = "repro-email-secondary@example.test";
      await db.accountEmail.create({
        data: {
          email: secondaryEmail,
          userId: tutorUser.id,
          verifiedAt: new Date(),
        },
      });
      await db.emailVerificationCode.create({
        data: {
          userId: tutorUser.id,
          targetEmail: tutorUser.email,
          codeHash: `repro-code-${randomUUID()}`,
          purpose: "LOGIN_2FA",
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });
      await db.passwordResetToken.create({
        data: {
          userId: tutorUser.id,
          targetEmail: secondaryEmail,
          tokenHash: `repro-reset-${randomUUID()}`,
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });

      const request = await db.tutorStatusRequest.create({
        data: { tutorId: tutor.id, kind: "OPT_OUT", eligibleAt: new Date(0) },
      });
      await decideMembership(db, "tutor", request.id, true, {
        id: admin.id,
        name: "Repro Email Admin",
      });
      const checkpoint = await db.recoveryCheckpoint.findFirstOrThrow({
        where: { adapter: "PARTICIPANT_TUTOR", sourceId: tutor.id },
      });

      // Changing User.email fires PG16 trigger `account_email_reserve` (consuming
      // EmailVerificationCode via UPDATE consumedAt), and removing a secondary
      // AccountEmail fires `account_email_revoke` (consuming PasswordResetToken
      // via UPDATE consumedAt). Running both in one transaction produces 1
      // dependent event (websiteEligible=true) and must not poison recovery.
      await db.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: tutorUser.id },
          data: {
            email: "repro-email-new@example.test",
            emailVerifiedAt: new Date(),
          },
        });
        await tx.accountEmail.delete({
          where: { email: secondaryEmail },
        });
      });

      const afterPlan = await inspectRecoveryCheckpoint(db, {
        checkpointId: checkpoint.id,
      });
      expect(afterPlan.blockers).toEqual([]);
      expect(afterPlan.coverage).toBe("COMPLETE");
      expect(afterPlan.websiteEligible).toBe(true);

      const receipt = await applyRecoveryCheckpoint(
        db,
        makeRestoreIntent(checkpoint.id, afterPlan.fingerprint),
        { id: admin.id, name: "Repro Email Admin" },
      );
      expect(receipt.replayed).toBe(false);
      await assertPg16Invariants(tracker, { checkCatalogCoverage: true });
    },
    TEST_TIMEOUT,
  );
});

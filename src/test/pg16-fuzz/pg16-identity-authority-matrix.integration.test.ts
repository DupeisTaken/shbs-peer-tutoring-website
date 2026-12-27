import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as fc from "fast-check";
import type { Session } from "next-auth";
import { TRPCError } from "@trpc/server";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { Role, TutorStatus } from "../../../generated/prisma";
import { portalAccess } from "~/lib/portal-access";
import {
  accountHistoryIds,
  accountHistoryIdsBatch,
  accountHistoryReaderId,
  accountHistoryReaderIdsBatch,
  accountRetirementChain,
  accountRetirementFamilyIds,
} from "~/server/account-history";
import { createCaller } from "~/server/api/root";
import { ApprovalQueued } from "~/server/approvals";
import { verifySigninPassword } from "~/server/auth/credentials";
import {
  checkSessionCurrent,
  isSessionCurrent,
  resolveScheduleEventsSession,
} from "~/server/auth/session-version";
import { db } from "~/server/db";
import {
  accountPolicyIds,
  hasAccountPolicy,
  publishedPolicy,
  requirePolicy,
} from "~/server/policy-acceptance";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

const TEST_PASSWORD = "MatrixFuzzPassword2026!";
const TEST_PASSWORD_HASH = hashPasswordForTest(TEST_PASSWORD);
const ELEVATED_ROLES = new Set<Role>([Role.HEAD, Role.ADMIN, Role.COORDINATOR]);
const ADMIN_TIER_ROLES = new Set<Role>([Role.HEAD, Role.ADMIN]);

const ALL_ROLES = Object.values(Role) as readonly Role[];
const ALL_TUTOR_STATUSES = Object.values(TutorStatus) as readonly TutorStatus[];

let idCounter = 0;
function nextTag(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${idCounter}`;
}

async function nextMillisecond(): Promise<void> {
  const start = Date.now();
  while (Date.now() <= start) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function makeCaller(opts: {
  userId: string;
  role: Session["role"];
  tutorId?: string | null;
  sessionVersion?: number;
  historyAccessRevision?: number;
}) {
  return createCaller({
    db,
    headers: new Headers({ "x-forwarded-for": "127.0.0.1" }),
    session: {
      user: { id: opts.userId },
      role: opts.role,
      tutorId: opts.tutorId ?? null,
      sessionVersion: opts.sessionVersion,
      historyAccessRevision: opts.historyAccessRevision ?? 0,
      expires: "2099-01-01T00:00:00.000Z",
    },
  });
}

/**
 * Recursively asserts that `passwordHash` keys, scrypt hash material, and any
 * caller-supplied forbidden sentinel strings NEVER appear anywhere inside
 * serialized responses or database projections.
 */
function assertNoPasswordHashLeak(
  payload: unknown,
  contextLabel: string,
  extraForbiddenStrings: readonly string[] = [],
): void {
  const seen = new WeakSet<object>();
  const walk = (value: unknown, path: string): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
      if (value.includes("scrypt$") || value.includes("scrypt2$")) {
        throw new Error(
          `[${contextLabel}] Leaked scrypt hash string at ${path}`,
        );
      }
      for (const secret of extraForbiddenStrings) {
        if (secret && value.includes(secret)) {
          throw new Error(
            `[${contextLabel}] Leaked forbidden sentinel "${secret}" at ${path}`,
          );
        }
      }
      return;
    }
    if (typeof value !== "object") return;
    if (value instanceof Date) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        walk(value[i], `${path}[${i}]`);
      }
      return;
    }
    for (const [key, nested] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (key === "passwordHash") {
        throw new Error(
          `[${contextLabel}] Leaked passwordHash key at ${path}.${key}`,
        );
      }
      walk(nested, `${path}.${key}`);
    }
  };
  walk(payload, "$");
}

async function expectTrpcError(
  promise: Promise<unknown>,
  expectedCodes: readonly TRPCError["code"][],
): Promise<TRPCError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    const trpcError = error as TRPCError;
    expect(expectedCodes).toContain(trpcError.code);
    return trpcError;
  }
  throw new Error(
    `Expected TRPCError (${expectedCodes.join(" | ")}) but promise resolved.`,
  );
}

async function seedPublishedPolicies(versionSuffix = "v1") {
  await db.policyDocument.upsert({
    where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
    create: {
      slug: "tutor-policy",
      locale: "en",
      title: "Tutor Policy",
      body: `Tutor policy rules (${versionSuffix}).`,
      version: versionSuffix,
    },
    update: {
      title: "Tutor Policy",
      body: `Tutor policy rules (${versionSuffix}).`,
      version: versionSuffix,
    },
  });
  await db.policyDocument.upsert({
    where: { slug_locale: { slug: "tutee-policy", locale: "en" } },
    create: {
      slug: "tutee-policy",
      locale: "en",
      title: "Tutee Policy",
      body: `Tutee policy rules (${versionSuffix}).`,
      version: versionSuffix,
    },
    update: {
      title: "Tutee Policy",
      body: `Tutee policy rules (${versionSuffix}).`,
      version: versionSuffix,
    },
  });
  const [tutorPolicy, tuteePolicy] = await Promise.all([
    publishedPolicy(db, "tutor-policy"),
    publishedPolicy(db, "tutee-policy"),
  ]);
  return {
    tutorRevision: tutorPolicy!.revision,
    tuteeRevision: tuteePolicy!.revision,
  };
}

async function seedActiveTermAndSlot() {
  const existingTerm = await db.term.findFirst({ where: { active: true } });
  const term =
    existingTerm ??
    (await db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      },
    }));
  const existingSlot = await db.timeSlot.findFirst({ where: { active: true } });
  const slot =
    existingSlot ??
    (await db.timeSlot.create({
      data: {
        label: "Mon P1",
        dayOfWeek: 1,
        startMin: 480,
        endMin: 540,
        active: true,
      },
    }));
  return { term, slot };
}

async function createUserFixture(opts: {
  role: Role;
  tutorStatus?: TutorStatus | null;
  tutorAccessRevoked?: boolean;
  tuteeMember?: boolean;
  departureReason?: "GRADUATED" | "TRANSFERRED" | null;
  observerRevoked?: boolean;
  tutorDerived?: boolean;
  suspended?: boolean;
  mergedIntoId?: string | null;
  recoveryVoided?: boolean;
  emailVerified?: boolean;
  mustChangePassword?: boolean;
  twoFactorEnabled?: boolean;
  policySlug?: "tutor-policy" | "tutee-policy";
  policyRevision?: string;
  passwordHash?: string | null;
  email?: string;
  name?: string;
}) {
  const tag = nextTag("u");
  let tutorId: string | null = null;
  if (opts.tutorStatus !== undefined && opts.tutorStatus !== null) {
    const tutor = await db.tutor.create({
      data: {
        englishName: `Tutor ${tag}`,
        username: `tutor_${tag}`,
        email: `tutor_${tag}@example.test`,
        status: opts.tutorStatus,
      },
    });
    tutorId = tutor.id;
  }

  const user = await db.user.create({
    data: {
      name: opts.name ?? `User ${tag}`,
      username: `user_${tag}`,
      email: opts.email ?? `${tag}@example.test`,
      passwordHash: opts.recoveryVoided
        ? null
        : opts.passwordHash === undefined
          ? TEST_PASSWORD_HASH
          : opts.passwordHash,
      role: opts.role,
      tutorId,
      tutorAccessRevoked: opts.tutorAccessRevoked ?? false,
      tuteeMember: opts.tuteeMember ?? false,
      emailVerifiedAt: opts.emailVerified === false ? null : new Date(),
      mustChangePassword: opts.mustChangePassword ?? false,
      twoFactorEnabled: opts.twoFactorEnabled ?? false,
      suspendedAt: opts.suspended ? new Date() : null,
      mergedIntoId: opts.mergedIntoId ?? null,
      recoveryVoidedAt: opts.recoveryVoided ? new Date() : null,
    },
    select: {
      id: true,
      email: true,
      username: true,
      role: true,
      tutorId: true,
      sessionVersion: true,
      historyAccessRevision: true,
      profileVersion: true,
    },
  });

  if (opts.departureReason) {
    await db.schoolDeparture.create({
      data: {
        userId: user.id,
        reason: opts.departureReason,
        source: "HEAD",
        observerRevoked: opts.observerRevoked ?? false,
        tutorDerived: opts.tutorDerived ?? Boolean(tutorId),
      },
    });
  }

  if (opts.policySlug && opts.policyRevision) {
    await db.policyAcceptance.create({
      data: {
        userId: user.id,
        slug: opts.policySlug,
        revision: opts.policyRevision,
        snapshot: { version: opts.policyRevision },
        signature: `User ${tag}`,
      },
    });
  }

  return user;
}

/**
 * Retires `originId` through `hops` chronological merges into `terminalId`:
 * `origin -> hop1 -> ... -> terminal`, obeying PG16's `initialize_retired_history`
 * trigger (each new retirement targets a live recipient, which then itself retires).
 */
async function retireThroughChronologicalChain(
  originId: string,
  terminalId: string,
  hops: number,
): Promise<string[]> {
  const intermediates: string[] = [];
  for (let h = 1; h < hops; h += 1) {
    const hop = await createUserFixture({ role: Role.STUDENT });
    intermediates.push(hop.id);
  }
  const chain = [originId, ...intermediates, terminalId];
  for (let i = 0; i < chain.length - 1; i += 1) {
    await db.user.update({
      where: { id: chain[i]! },
      data: { mergedIntoId: chain[i + 1]! },
    });
  }
  return chain;
}

describe("PG16 Stateful Identity & Authority Matrix Fuzzing", () => {
  afterAll(async () => {
    try {
      await resetTestDatabase(db);
    } finally {
      await db.$disconnect();
    }
  });

  it("verifies exact Prisma enum coverage for all 7 Roles and all 6 TutorStatuses", () => {
    expect(ALL_ROLES).toHaveLength(7);
    expect(new Set(ALL_ROLES)).toEqual(
      new Set([
        "STUDENT",
        "VIEWER",
        "CREW",
        "TUTOR",
        "COORDINATOR",
        "ADMIN",
        "HEAD",
      ]),
    );
    expect(ALL_TUTOR_STATUSES).toHaveLength(6);
    expect(new Set(ALL_TUTOR_STATUSES)).toEqual(
      new Set([
        "TRANSFERRED",
        "ACTIVE",
        "PENDING",
        "GRADUATED",
        "OPTED_OUT",
        "ARCHIVED",
      ]),
    );
  });

  describe("DB-backed Matrix Suites", () => {
    beforeAll(async () => {
      await resetTestDatabase();
    });

    beforeEach(() => {
      resetRateLimitsForTest();
    });

    describe("1. Combinatorial 7-Axis Direct tRPC & Session Surface Matrix", () => {
      it("enforces exact authority boundaries across all 7 axes + sessionVersion staleness on real PG16", async () => {
        const { slot } = await seedActiveTermAndSlot();
        const { tutorRevision, tuteeRevision } =
          await seedPublishedPolicies("v1");
        const survivor = await createUserFixture({ role: Role.STUDENT });

        type MatrixState = {
          role: Role;
          tutorAccessRevoked: boolean;
          tutorStatus: TutorStatus | null;
          departure: "NONE" | "GRADUATED" | "TRANSFERRED";
          observerRevoked: boolean;
          tutorDerived: boolean;
          tuteeMember: boolean;
          retired: boolean;
          voided: boolean;
          tutorPolicyState: "CURRENT" | "OUTDATED" | "MISSING";
          tuteePolicyState: "CURRENT" | "OUTDATED" | "MISSING";
          staleSessionVersion: boolean;
        };

        async function assertMatrixCase(s: MatrixState) {
          const user = await createUserFixture({
            role: s.role,
            tutorStatus: s.tutorStatus,
            tutorAccessRevoked: s.tutorAccessRevoked,
            tuteeMember: s.tuteeMember,
            departureReason: s.departure === "NONE" ? null : s.departure,
            observerRevoked: s.observerRevoked,
            tutorDerived: s.tutorDerived,
          });

          if (s.tutorPolicyState !== "MISSING") {
            await db.policyAcceptance.create({
              data: {
                userId: user.id,
                slug: "tutor-policy",
                revision:
                  s.tutorPolicyState === "CURRENT"
                    ? tutorRevision
                    : "outdated-tutor-rev",
                snapshot: { rev: s.tutorPolicyState },
                signature: "Test Sig",
              },
            });
          }
          if (s.tuteePolicyState !== "MISSING") {
            await db.policyAcceptance.create({
              data: {
                userId: user.id,
                slug: "tutee-policy",
                revision:
                  s.tuteePolicyState === "CURRENT"
                    ? tuteeRevision
                    : "outdated-tutee-rev",
                snapshot: { rev: s.tuteePolicyState },
                signature: "Test Sig",
              },
            });
          }

          let currentSessionVersion = user.sessionVersion;
          if (s.staleSessionVersion) {
            const bumped = await db.user.update({
              where: { id: user.id },
              data: { sessionRevokedAt: new Date() },
              select: { sessionVersion: true },
            });
            currentSessionVersion = bumped.sessionVersion;
            expect(currentSessionVersion).toBe(user.sessionVersion + 1);
          }

          // Apply retirement / recovery-voiding AFTER session revocation to obey
          // PG16's retired-login immutability and recovery-voided credential triggers.
          if (s.voided) {
            const voidedRow = await db.user.update({
              where: { id: user.id },
              data: { recoveryVoidedAt: new Date() },
              select: { sessionVersion: true },
            });
            currentSessionVersion = voidedRow.sessionVersion;
          }
          if (s.retired) {
            await db.user.update({
              where: { id: user.id },
              data: { mergedIntoId: survivor.id },
            });
          }

          const tokenSessionVersion = s.staleSessionVersion
            ? user.sessionVersion
            : currentSessionVersion;
          const caller = makeCaller({
            userId: user.id,
            role: s.role,
            tutorId: user.tutorId,
            sessionVersion: tokenSessionVersion,
          });

          const isAlive = !s.retired && !s.voided;
          const isSessionValid = isAlive && !s.staleSessionVersion;
          const departed = s.departure !== "NONE";
          const access = portalAccess({
            role: s.role,
            mergedIntoId: s.retired ? survivor.id : null,
            recoveryVoidedAt: s.voided ? new Date() : null,
            tutorAccessRevoked: s.tutorAccessRevoked,
            schoolDeparture: departed
              ? {
                  reason: s.departure,
                  observerRevoked: s.observerRevoked,
                  tutorDerived: s.tutorDerived,
                }
              : null,
          });

          // 1) Session verification surface (`checkSessionCurrent` & `resolveScheduleEventsSession`)
          const sessionCheck = await checkSessionCurrent(db, {
            sub: user.id,
            sessionVersion: tokenSessionVersion,
          });
          if (!isAlive) {
            expect(sessionCheck).toEqual({
              current: false,
              reason: "invalid",
            });
          } else if (s.staleSessionVersion) {
            expect(sessionCheck).toEqual({
              current: false,
              reason: "stale_version",
            });
          } else {
            expect(sessionCheck).toEqual({ current: true });
          }

          const sse = await resolveScheduleEventsSession(db, {
            sub: user.id,
            sessionVersion: tokenSessionVersion,
            historyAccessRevision: 0,
          });
          if (!isSessionValid) {
            expect(sse.status).toBe("unauthorized");
          } else if (s.role === Role.VIEWER || departed) {
            expect(sse.status).toBe("forbidden");
          } else {
            const hasActiveTutor =
              Boolean(user.tutorId) &&
              !s.tutorAccessRevoked &&
              s.tutorStatus === TutorStatus.ACTIVE;
            const expectedSseOk =
              ELEVATED_ROLES.has(s.role) || hasActiveTutor || s.tuteeMember;
            expect(sse.status).toBe(expectedSseOk ? "ok" : "forbidden");
          }

          // 2) protectedProcedure (`account.me`)
          if (!isSessionValid) {
            await expectTrpcError(caller.account.me(), ["UNAUTHORIZED"]);
          } else {
            const me = await caller.account.me();
            expect(me.id).toBe(user.id);
            assertNoPasswordHashLeak(me, "account.me");
          }

          // 3) tutorProcedure (`tutor.me`) & activeTutorProcedure + departure + tutor-policy (`tutor.setAvailability`)
          const hasEffectiveTutor =
            Boolean(user.tutorId) &&
            s.role !== Role.VIEWER &&
            !s.tutorAccessRevoked;
          if (!isSessionValid) {
            await expectTrpcError(caller.tutor.me(), ["UNAUTHORIZED"]);
            await expectTrpcError(
              caller.tutor.setAvailability({ slotIds: [slot.id] }),
              ["UNAUTHORIZED"],
            );
          } else if (!hasEffectiveTutor) {
            await expectTrpcError(caller.tutor.me(), ["FORBIDDEN"]);
            await expectTrpcError(
              caller.tutor.setAvailability({ slotIds: [slot.id] }),
              ["FORBIDDEN"],
            );
          } else {
            const tutorMe = await caller.tutor.me();
            expect(tutorMe?.id).toBe(user.tutorId);
            assertNoPasswordHashLeak(tutorMe, "tutor.me");

            if (departed || s.tutorStatus !== TutorStatus.ACTIVE) {
              await expectTrpcError(
                caller.tutor.setAvailability({ slotIds: [slot.id] }),
                ["FORBIDDEN"],
              );
            } else if (s.tutorPolicyState !== "CURRENT") {
              await expectTrpcError(
                caller.tutor.setAvailability({ slotIds: [slot.id] }),
                ["PRECONDITION_FAILED"],
              );
            } else {
              const res = await caller.tutor.setAvailability({
                slotIds: [slot.id],
              });
              expect(res.ok).toBe(true);
            }
          }

          // 4) TUTEE_CONSENT_OPERATIONS (`student.me`) including dual-role gate
          if (!isSessionValid) {
            await expectTrpcError(caller.student.me(), ["UNAUTHORIZED"]);
          } else if (s.role === Role.VIEWER || (!s.tuteeMember && !departed)) {
            await expectTrpcError(caller.student.me(), ["FORBIDDEN"]);
          } else if (
            user.tutorId &&
            !departed &&
            s.tuteePolicyState === "MISSING"
          ) {
            await expectTrpcError(caller.student.me(), ["PRECONDITION_FAILED"]);
          } else {
            const studentMe = await caller.student.me();
            assertNoPasswordHashLeak(studentMe, "student.me");
          }

          // 5) viewerProcedure (`admin.tutors`), adminProcedure (`admin.accounts`, `admin.createRoom`), adminOnlyProcedure (`approval.requesters`)
          if (!isSessionValid) {
            await expectTrpcError(caller.admin.tutors(), ["UNAUTHORIZED"]);
            await expectTrpcError(caller.admin.accounts(), ["UNAUTHORIZED"]);
            await expectTrpcError(caller.approval.requesters(), [
              "UNAUTHORIZED",
            ]);
          } else {
            if (access.canReadManagement) {
              const tutors = await caller.admin.tutors();
              assertNoPasswordHashLeak(tutors, "admin.tutors");
              if (access.maskManagementData) {
                for (const row of tutors) {
                  expect(row.email).toBeNull();
                }
              }
            } else {
              await expectTrpcError(caller.admin.tutors(), ["FORBIDDEN"]);
            }

            if (ELEVATED_ROLES.has(s.role)) {
              const accounts = await caller.admin.accounts();
              assertNoPasswordHashLeak(accounts, "admin.accounts");
            } else {
              await expectTrpcError(caller.admin.accounts(), ["FORBIDDEN"]);
            }

            if (ADMIN_TIER_ROLES.has(s.role)) {
              const requesters = await caller.approval.requesters();
              assertNoPasswordHashLeak(requesters, "approval.requesters");
            } else {
              await expectTrpcError(caller.approval.requesters(), [
                "FORBIDDEN",
              ]);
            }

            const roomName = `MatrixRoom_${nextTag("r")}`;
            if (ADMIN_TIER_ROLES.has(s.role)) {
              const created = await caller.admin.createRoom({ name: roomName });
              expect(created.name).toBe(roomName);
            } else if (s.role === Role.COORDINATOR) {
              const err = await expectTrpcError(
                caller.admin.createRoom({ name: roomName }),
                ["PRECONDITION_FAILED"],
              );
              expect(err.cause).toBeInstanceOf(ApprovalQueued);
            } else {
              await expectTrpcError(
                caller.admin.createRoom({ name: roomName }),
                ["FORBIDDEN"],
              );
            }
          }
        }

        // Verify PG16 `User_viewer_exclusive` check constraint directly:
        // a VIEWER cannot hold unrevoked tutor access or tuteeMember=true.
        await expect(
          createUserFixture({
            role: Role.VIEWER,
            tutorStatus: TutorStatus.ACTIVE,
            tutorAccessRevoked: false,
          }),
        ).rejects.toThrow(/User_viewer_exclusive|23514/);
        await expect(
          createUserFixture({
            role: Role.VIEWER,
            tuteeMember: true,
          }),
        ).rejects.toThrow(/User_viewer_exclusive|23514/);

        // Deterministic baseline sweep covering all 6 TutorStatus values explicitly.
        for (const status of ALL_TUTOR_STATUSES) {
          await assertMatrixCase({
            role: Role.TUTOR,
            tutorAccessRevoked: false,
            tutorStatus: status,
            departure: "NONE",
            observerRevoked: false,
            tutorDerived: true,
            tuteeMember: true,
            retired: false,
            voided: false,
            tutorPolicyState: "CURRENT",
            tuteePolicyState: "CURRENT",
            staleSessionVersion: false,
          });
        }

        const stateArb: fc.Arbitrary<MatrixState> = fc
          .record({
            role: fc.constantFrom(...ALL_ROLES),
            tutorAccessRevoked: fc.boolean(),
            tutorStatus: fc.constantFrom<TutorStatus | null>(
              null,
              ...ALL_TUTOR_STATUSES,
            ),
            departure: fc.constantFrom<"NONE" | "GRADUATED" | "TRANSFERRED">(
              "NONE",
              "GRADUATED",
              "TRANSFERRED",
            ),
            observerRevoked: fc.boolean(),
            tutorDerived: fc.boolean(),
            tuteeMember: fc.boolean(),
            retired: fc.boolean(),
            voided: fc.boolean(),
            tutorPolicyState: fc.constantFrom<
              "CURRENT" | "OUTDATED" | "MISSING"
            >("CURRENT", "OUTDATED", "MISSING"),
            tuteePolicyState: fc.constantFrom<
              "CURRENT" | "OUTDATED" | "MISSING"
            >("CURRENT", "OUTDATED", "MISSING"),
            staleSessionVersion: fc.boolean(),
          })
          .map((s) =>
            s.role === Role.VIEWER
              ? {
                  ...s,
                  tutorAccessRevoked:
                    s.tutorStatus !== null ? true : s.tutorAccessRevoked,
                  tuteeMember: false,
                }
              : s,
          );

        await fc.assert(fc.asyncProperty(stateArb, assertMatrixCase), {
          numRuns: 10,
          seed: 20261226,
        });
      }, 20_000);
    });

    describe("2. Transitive mergedIntoId Chains (1..3 Hops), recoveryVoidedAt & PolicyAcceptance Heritage", () => {
      it("enforces fail-closed auth, PG16 retirement triggers, and transitive CTE policy resolution across 1/2/3-hop chains", async () => {
        const { slot } = await seedActiveTermAndSlot();

        const chainArb = fc.record({
          hops: fc.integer({ min: 1, max: 3 }),
          ownershipState: fc.constantFrom<"ASSIGNED" | "QUARANTINED">(
            "ASSIGNED",
            "QUARANTINED",
          ),
          voidOrigin: fc.boolean(),
          includeOutsideReassigned: fc.boolean(),
          updatePolicyAfterAcceptance: fc.boolean(),
        });

        await fc.assert(
          fc.asyncProperty(chainArb, async (cfg) => {
            const rev1 = await seedPublishedPolicies(`v1_${nextTag("p")}`);

            // Create origin and terminal as live accounts, then retire chronologically
            // so PG16's `initialize_retired_history` trigger populates & retargets
            // `RetiredHistoryOwnership` and bumps `historyAccessRevision` + `sessionVersion`.
            const origin = await createUserFixture({ role: Role.TUTOR });
            const terminal = await createUserFixture({
              role: Role.TUTOR,
              tutorStatus: TutorStatus.ACTIVE,
              tuteeMember: true,
            });
            const preMergeTerminalSessionVersion = terminal.sessionVersion;
            const preMergeTerminalHistoryRevision =
              terminal.historyAccessRevision;

            // Origin accepted both tutor-policy and tutee-policy at rev1 before retirement.
            await db.policyAcceptance.createMany({
              data: [
                {
                  userId: origin.id,
                  slug: "tutor-policy",
                  revision: rev1.tutorRevision,
                  snapshot: { rev: "v1" },
                  signature: "Origin Sig",
                },
                {
                  userId: origin.id,
                  slug: "tutee-policy",
                  revision: rev1.tuteeRevision,
                  snapshot: { rev: "v1" },
                  signature: "Origin Sig",
                },
              ],
            });

            const chainIds = await retireThroughChronologicalChain(
              origin.id,
              terminal.id,
              cfg.hops,
            );
            const retiredIds = chainIds.slice(0, -1);

            // Verify PG16 `revoke_changed_history_sessions` + `advance_account_session_version`
            // bumped terminal's historyAccessRevision & sessionVersion on retirement!
            const terminalAfterMerge = await db.user.findUniqueOrThrow({
              where: { id: terminal.id },
              select: {
                sessionVersion: true,
                historyAccessRevision: true,
              },
            });
            expect(terminalAfterMerge.historyAccessRevision).toBeGreaterThan(
              preMergeTerminalHistoryRevision,
            );
            expect(terminalAfterMerge.sessionVersion).toBeGreaterThan(
              preMergeTerminalSessionVersion,
            );

            // Pre-merge token for terminal MUST be rejected by protectedProcedure & SSE!
            const staleTerminalCaller = makeCaller({
              userId: terminal.id,
              role: Role.TUTOR,
              tutorId: terminal.tutorId,
              sessionVersion: preMergeTerminalSessionVersion,
              historyAccessRevision: preMergeTerminalHistoryRevision,
            });
            await expectTrpcError(staleTerminalCaller.account.me(), [
              "UNAUTHORIZED",
            ]);

            if (cfg.voidOrigin) {
              await db.user.update({
                where: { id: origin.id },
                data: { recoveryVoidedAt: new Date() },
              });
            }

            if (cfg.ownershipState === "QUARANTINED") {
              await db.retiredHistoryOwnership.update({
                where: { sourceUserId: origin.id },
                data: { state: "QUARANTINED", readerUserId: null },
              });
            }

            // Optionally attach an outside retired account whose merge chain terminates
            // at a DIFFERENT survivor (`otherTerminal`), then reassign its RetiredHistoryOwnership
            // to `terminal`. Historical display (`accountHistoryIds`) includes it, but
            // `accountPolicyIds` PG16 recursive CTE MUST exclude it ("Historical display is not consent")!
            let outsideOriginId: string | null = null;
            if (cfg.includeOutsideReassigned) {
              const otherTerminal = await createUserFixture({
                role: Role.STUDENT,
              });
              const outside = await createUserFixture({ role: Role.STUDENT });
              await db.user.update({
                where: { id: outside.id },
                data: { mergedIntoId: otherTerminal.id },
              });
              await db.retiredHistoryOwnership.update({
                where: { sourceUserId: outside.id },
                data: { readerUserId: terminal.id, state: "ASSIGNED" },
              });
              await db.policyAcceptance.create({
                data: {
                  userId: outside.id,
                  slug: "tutor-policy",
                  revision: rev1.tutorRevision,
                  snapshot: { rev: "outside" },
                  signature: "Outside Sig",
                },
              });
              outsideOriginId = outside.id;
            }

            // PG16 trigger `enforce_history_assignment` MUST forbid raw DELETE on RetiredHistoryOwnership.
            await expect(
              db.$executeRaw`DELETE FROM "RetiredHistoryOwnership" WHERE "sourceUserId" = ${origin.id}`,
            ).rejects.toThrow(
              /History ownership requires an explicit versioned quarantine|23514/,
            );

            // 1) Verify transitive chain & family resolution.
            const resolvedChain = await accountRetirementChain(db, origin.id);
            expect(resolvedChain).toEqual(chainIds);

            const family = await accountRetirementFamilyIds(db, terminal.id);
            for (const id of chainIds) {
              expect(family).toContain(id);
            }

            // 2) Verify retired origin cannot authenticate via credentials, session checks, or tRPC.
            const originAuth = await verifySigninPassword(
              origin.email,
              TEST_PASSWORD,
              `10.20.0.${(idCounter % 200) + 1}`,
            );
            expect(originAuth).toEqual({ ok: false, reason: "invalid" });

            for (const retiredId of retiredIds) {
              const row = await db.user.findUniqueOrThrow({
                where: { id: retiredId },
                select: { sessionVersion: true, historyAccessRevision: true },
              });
              expect(
                await checkSessionCurrent(db, {
                  sub: retiredId,
                  sessionVersion: row.sessionVersion,
                }),
              ).toEqual({ current: false, reason: "invalid" });

              expect(
                await resolveScheduleEventsSession(db, {
                  sub: retiredId,
                  sessionVersion: row.sessionVersion,
                  historyAccessRevision: row.historyAccessRevision,
                }),
              ).toEqual({ status: "unauthorized", isStaff: false });

              const retiredCaller = makeCaller({
                userId: retiredId,
                role: Role.TUTOR,
                sessionVersion: row.sessionVersion,
                historyAccessRevision: row.historyAccessRevision,
              });
              await expectTrpcError(retiredCaller.account.me(), [
                "UNAUTHORIZED",
              ]);
            }

            // 3) Verify single vs batch parity for history & reader resolution.
            const singleHistory = await accountHistoryIds(db, terminal.id);
            const batchHistory = await accountHistoryIdsBatch(db, [
              terminal.id,
              origin.id,
            ]);
            expect(batchHistory.get(terminal.id)).toEqual(singleHistory);
            expect(batchHistory.get(origin.id)).toEqual([]);

            const singleReader = await accountHistoryReaderId(db, origin.id);
            const batchReaders = await accountHistoryReaderIdsBatch(db, [
              origin.id,
              terminal.id,
            ]);
            expect(batchReaders.get(origin.id)).toBe(singleReader);
            expect(batchReaders.get(terminal.id)).toBe(terminal.id);

            const expectedOriginOwned =
              cfg.ownershipState === "ASSIGNED" && !cfg.voidOrigin;
            expect(singleReader).toBe(expectedOriginOwned ? terminal.id : null);
            expect(singleHistory.includes(origin.id)).toBe(expectedOriginOwned);

            // 4) Verify PG16 recursive CTE inside `accountPolicyIds`!
            const policyIds = await accountPolicyIds(db, terminal.id);
            expect(policyIds.includes(terminal.id)).toBe(true);
            expect(policyIds.includes(origin.id)).toBe(expectedOriginOwned);
            if (outsideOriginId) {
              expect(singleHistory.includes(outsideOriginId)).toBe(true);
              expect(policyIds.includes(outsideOriginId)).toBe(false);
            }

            // 5) Optionally republish policy to make rev1 outdated.
            if (cfg.updatePolicyAfterAcceptance) {
              const rev2 = await seedPublishedPolicies(`v2_${nextTag("p")}`);
              expect(rev2.tutorRevision).not.toBe(rev1.tutorRevision);
            }

            const currentTutorPolicy = await publishedPolicy(
              db,
              "tutor-policy",
            );
            const hasCurrentTutorConsent = Boolean(
              await hasAccountPolicy(
                db,
                terminal.id,
                "tutor-policy",
                currentTutorPolicy!.revision,
              ),
            );
            const expectCurrentConsent =
              expectedOriginOwned && !cfg.updatePolicyAfterAcceptance;
            expect(hasCurrentTutorConsent).toBe(expectCurrentConsent);

            const liveTerminal = await db.user.findUniqueOrThrow({
              where: { id: terminal.id },
              select: {
                sessionVersion: true,
                historyAccessRevision: true,
              },
            });
            const terminalCaller = makeCaller({
              userId: terminal.id,
              role: Role.TUTOR,
              tutorId: terminal.tutorId,
              sessionVersion: liveTerminal.sessionVersion,
              historyAccessRevision: liveTerminal.historyAccessRevision,
            });

            if (expectCurrentConsent) {
              await expect(
                requirePolicy(db, terminal.id, "tutor-policy"),
              ).resolves.toBeUndefined();
              const avail = await terminalCaller.tutor.setAvailability({
                slotIds: [slot.id],
              });
              expect(avail.ok).toBe(true);
            } else {
              await expectTrpcError(
                requirePolicy(db, terminal.id, "tutor-policy"),
                ["PRECONDITION_FAILED"],
              );
              await expectTrpcError(
                terminalCaller.tutor.setAvailability({ slotIds: [slot.id] }),
                ["PRECONDITION_FAILED"],
              );
            }

            // Dual-role `student.me` checks `readDualRoleTuteePolicyAccepted` via `accountPolicyIds`.
            if (expectedOriginOwned) {
              const snap = await terminalCaller.student.me();
              assertNoPasswordHashLeak(snap, "student.me(chain)");
            } else {
              await expectTrpcError(terminalCaller.student.me(), [
                "PRECONDITION_FAILED",
              ]);
            }
          }),
          { numRuns: 5, seed: 20261227 },
        );
      }, 20_000);
    });

    describe("3. Security #1542: sessionRevokedAt Trigger, Stale JWT Rejection & PRISMA_GLOBAL_OMIT", () => {
      it("enforces atomic PG16 account_session_version trigger invariants across fuzzed credential mutations", async () => {
        type TriggerOp =
          | "REVOKE_SESSIONS_TRPC"
          | "CHANGE_PASSWORD_HASH"
          | "TOGGLE_TWO_FACTOR"
          | "BUMP_HISTORY_REVISION"
          | "EDIT_NAME_ONLY"
          | "CHANGE_ROLE_ONLY"
          | "ATTEMPT_VERSION_DOWNGRADE"
          | "ATTEMPT_HISTORY_REGRESSION";

        const opsArb = fc.array(
          fc.constantFrom<TriggerOp>(
            "REVOKE_SESSIONS_TRPC",
            "CHANGE_PASSWORD_HASH",
            "TOGGLE_TWO_FACTOR",
            "BUMP_HISTORY_REVISION",
            "EDIT_NAME_ONLY",
            "CHANGE_ROLE_ONLY",
            "ATTEMPT_VERSION_DOWNGRADE",
            "ATTEMPT_HISTORY_REGRESSION",
          ),
          { minLength: 3, maxLength: 6 },
        );

        await fc.assert(
          fc.asyncProperty(opsArb, async (ops) => {
            const user = await createUserFixture({
              role: Role.TUTOR,
              tutorStatus: TutorStatus.ACTIVE,
            });
            let expectedVersion = user.sessionVersion;
            let expectedHistoryRev = user.historyAccessRevision;
            let twoFactor = false;
            let passwordIdx = 0;

            for (const op of ops) {
              const prevVersion = expectedVersion;

              if (op === "REVOKE_SESSIONS_TRPC") {
                await db.emailVerificationCode.create({
                  data: {
                    userId: user.id,
                    purpose: "LOGIN_2FA",
                    targetEmail: user.email,
                    codeHash: `hash_${nextTag("c")}`,
                    expiresAt: new Date(Date.now() + 600_000),
                  },
                });
                const caller = makeCaller({
                  userId: user.id,
                  role: Role.TUTOR,
                  sessionVersion: expectedVersion,
                  historyAccessRevision: expectedHistoryRev,
                });
                // Guarantee distinct TIMESTAMP(3) millisecond across back-to-back
                // revocations so advance_account_session_version() sees IS DISTINCT FROM.
                await nextMillisecond();
                const res = await caller.account.revokeAllSessions();
                expect(res.ok).toBe(true);
                expectedVersion += 1;

                const unconsumed = await db.emailVerificationCode.count({
                  where: { userId: user.id, consumedAt: null },
                });
                expect(unconsumed).toBe(0);
              } else if (op === "CHANGE_PASSWORD_HASH") {
                passwordIdx += 1;
                await db.user.update({
                  where: { id: user.id },
                  data: {
                    passwordHash: hashPasswordForTest(
                      `${TEST_PASSWORD}_${passwordIdx}`,
                    ),
                  },
                });
                expectedVersion += 1;
              } else if (op === "TOGGLE_TWO_FACTOR") {
                twoFactor = !twoFactor;
                await db.user.update({
                  where: { id: user.id },
                  data: { twoFactorEnabled: twoFactor },
                });
                expectedVersion += 1;
              } else if (op === "BUMP_HISTORY_REVISION") {
                expectedHistoryRev += 1;
                await db.user.update({
                  where: { id: user.id },
                  data: { historyAccessRevision: expectedHistoryRev },
                });
                expectedVersion += 1;
              } else if (op === "EDIT_NAME_ONLY") {
                await db.user.update({
                  where: { id: user.id },
                  data: { name: `Renamed ${nextTag("n")}` },
                });
              } else if (op === "CHANGE_ROLE_ONLY") {
                await db.user.update({
                  where: { id: user.id },
                  data: { role: Role.COORDINATOR },
                });
              } else if (op === "ATTEMPT_VERSION_DOWNGRADE") {
                await db.user.update({
                  where: { id: user.id },
                  data: { sessionVersion: 0 },
                });
              } else if (op === "ATTEMPT_HISTORY_REGRESSION") {
                if (expectedHistoryRev > 0) {
                  await expect(
                    db.$executeRaw`UPDATE "User" SET "historyAccessRevision" = ${expectedHistoryRev - 1} WHERE id = ${user.id}`,
                  ).rejects.toThrow(
                    /History access revisions cannot move backwards|23514/,
                  );
                }
              }

              const row = await db.user.findUniqueOrThrow({
                where: { id: user.id },
                select: {
                  sessionVersion: true,
                  historyAccessRevision: true,
                  role: true,
                },
              });
              expect(row.sessionVersion).toBe(expectedVersion);
              expect(row.historyAccessRevision).toBe(expectedHistoryRev);

              if (expectedVersion > prevVersion) {
                expect(
                  await checkSessionCurrent(db, {
                    sub: user.id,
                    sessionVersion: prevVersion,
                  }),
                ).toEqual({ current: false, reason: "stale_version" });
                expect(
                  await isSessionCurrent(db, {
                    sub: user.id,
                    sessionVersion: prevVersion,
                  }),
                ).toBe(false);
                expect(
                  await resolveScheduleEventsSession(db, {
                    sub: user.id,
                    sessionVersion: prevVersion,
                    historyAccessRevision: expectedHistoryRev,
                  }),
                ).toEqual({ status: "unauthorized", isStaff: false });

                const staleCaller = makeCaller({
                  userId: user.id,
                  role: row.role,
                  sessionVersion: prevVersion,
                  historyAccessRevision: expectedHistoryRev,
                });
                await expectTrpcError(staleCaller.account.me(), [
                  "UNAUTHORIZED",
                ]);
              }

              expect(
                await isSessionCurrent(db, {
                  sub: user.id,
                  sessionVersion: expectedVersion,
                }),
              ).toBe(true);
              const freshCaller = makeCaller({
                userId: user.id,
                role: row.role,
                sessionVersion: expectedVersion,
                historyAccessRevision: expectedHistoryRev,
              });
              const me = await freshCaller.account.me();
              expect(me.id).toBe(user.id);
              assertNoPasswordHashLeak(me, "account.me(fresh)");
            }

            // Stamping recoveryVoidedAt must increment sessionVersion AND clear
            // passwordHash to NULL via PG16 `account_recovery_void_guard`, and
            // subsequent attempts to revive passwordHash/clear voiding must fail.
            const voided = await db.user.update({
              where: { id: user.id },
              data: { recoveryVoidedAt: new Date() },
              select: { sessionVersion: true, passwordHash: true },
            });
            expect(voided.sessionVersion).toBe(expectedVersion + 1);
            expect(voided.passwordHash).toBeNull();
            await expect(
              db.user.update({
                where: { id: user.id },
                data: { passwordHash: TEST_PASSWORD_HASH },
              }),
            ).rejects.toThrow(
              /Voided admission credentials require fresh independent authorization|23514/,
            );
            await expect(
              db.user.update({
                where: { id: user.id },
                data: { recoveryVoidedAt: null },
              }),
            ).rejects.toThrow(
              /Voided admission credentials require fresh independent authorization|23514/,
            );
          }),
          { numRuns: 5, seed: 20261228 },
        );
      }, 20_000);

      it("enforces PRISMA_GLOBAL_OMIT on raw Prisma reads and guarantees zero passwordHash across all tRPC surfaces", async () => {
        await resetTestDatabase();
        await seedActiveTermAndSlot();
        const { tutorRevision, tuteeRevision } =
          await seedPublishedPolicies("v1");

        const head = await createUserFixture({
          role: Role.HEAD,
          tutorStatus: TutorStatus.ACTIVE,
          tuteeMember: true,
          policySlug: "tutor-policy",
          policyRevision: tutorRevision,
        });
        await db.policyAcceptance.create({
          data: {
            userId: head.id,
            slug: "tutee-policy",
            revision: tuteeRevision,
            snapshot: { v: 1 },
            signature: "Head Sig",
          },
        });
        const coordinator = await createUserFixture({
          role: Role.COORDINATOR,
          tutorStatus: TutorStatus.ACTIVE,
        });
        const viewer = await createUserFixture({ role: Role.VIEWER });

        // Raw Prisma default queries MUST omit passwordHash via PRISMA_GLOBAL_OMIT.
        const defaultUser = await db.user.findUniqueOrThrow({
          where: { id: head.id },
        });
        expect("passwordHash" in defaultUser).toBe(false);
        assertNoPasswordHashLeak(defaultUser, "db.user.findUnique");

        const defaultUsers = await db.user.findMany();
        for (const row of defaultUsers) {
          expect("passwordHash" in row).toBe(false);
        }
        assertNoPasswordHashLeak(defaultUsers, "db.user.findMany");

        const nestedTutor = await db.tutor.findUniqueOrThrow({
          where: { id: head.tutorId! },
          include: { user: true },
        });
        expect(nestedTutor.user).toBeTruthy();
        expect("passwordHash" in nestedTutor.user!).toBe(false);
        assertNoPasswordHashLeak(
          nestedTutor,
          "db.tutor.findUnique(include:user)",
        );

        // Explicit select still allows auth internals to read passwordHash.
        const explicitAuth = await db.user.findUniqueOrThrow({
          where: { id: head.id },
          select: { id: true, passwordHash: true },
        });
        expect(explicitAuth.passwordHash).toBe(TEST_PASSWORD_HASH);

        // Queue one coordinator approval request so approval.list has real rows.
        const coordCaller = makeCaller({
          userId: coordinator.id,
          role: Role.COORDINATOR,
          sessionVersion: coordinator.sessionVersion,
        });
        await expectTrpcError(
          coordCaller.admin.createRoom({ name: "AuditRoom1542" }),
          ["PRECONDITION_FAILED"],
        );

        const headCaller = makeCaller({
          userId: head.id,
          role: Role.HEAD,
          tutorId: head.tutorId,
          sessionVersion: head.sessionVersion,
        });
        const viewerCaller = makeCaller({
          userId: viewer.id,
          role: Role.VIEWER,
          sessionVersion: viewer.sessionVersion,
        });

        const readPayloads: Array<[string, unknown]> = [
          ["account.me", await headCaller.account.me()],
          ["admin.accounts", await headCaller.admin.accounts()],
          [
            "admin.accountDetails",
            await headCaller.admin.accountDetails({ userId: coordinator.id }),
          ],
          ["admin.tutors", await headCaller.admin.tutors()],
          ["admin.tutees", await headCaller.admin.tutees()],
          ["approval.list", await headCaller.approval.list({ page: 0 })],
          ["departure.state", await headCaller.departure.state({})],
          ["tutor.me", await headCaller.tutor.me()],
          ["tutor.myProfile", await headCaller.tutor.myProfile()],
          ["student.me", await headCaller.student.me()],
          ["viewer:admin.tutors", await viewerCaller.admin.tutors()],
          ["viewer:admin.tutees", await viewerCaller.admin.tutees()],
          ["viewer:admin.policies", await viewerCaller.admin.policies()],
          [
            "viewer:admin.registrationCodes",
            await viewerCaller.admin.registrationCodes(),
          ],
        ];

        for (const [label, payload] of readPayloads) {
          assertNoPasswordHashLeak(payload, label);
        }

        const [approvals, audits] = await Promise.all([
          db.approvalRequest.findMany(),
          db.auditLog.findMany(),
        ]);
        assertNoPasswordHashLeak(approvals, "db.approvalRequest");
        assertNoPasswordHashLeak(audits, "db.auditLog");
      }, 15_000);
    });

    describe("4. Coordinator Approval-Replay Surface Under Mid-Flight Authority Mutations", () => {
      it("blocks replay of queued management proposals when requester, target, or approver authority mutates mid-flight", async () => {
        type MidFlightMutation =
          | { actor: "REQUESTER"; kind: "DEMOTE"; toRole: Role }
          | { actor: "REQUESTER"; kind: "SUSPEND" }
          | { actor: "REQUESTER"; kind: "MERGE"; hops: 1 | 2 | 3 }
          | { actor: "REQUESTER"; kind: "VOID" }
          | { actor: "TARGET"; kind: "MERGE" }
          | { actor: "TARGET"; kind: "VOID" }
          | { actor: "TARGET"; kind: "PROFILE_DRIFT" }
          | { actor: "APPROVER"; kind: "DEMOTE"; toRole: Role }
          | { actor: "APPROVER"; kind: "SUSPEND" }
          | { actor: "APPROVER"; kind: "MERGE" }
          | { actor: "APPROVER"; kind: "VOID" }
          | { actor: "APPROVER"; kind: "REVOKE_SESSION" };

        const mutationArb: fc.Arbitrary<MidFlightMutation> = fc.oneof(
          fc
            .constantFrom<Role>(
              Role.STUDENT,
              Role.VIEWER,
              Role.CREW,
              Role.TUTOR,
            )
            .map((toRole): MidFlightMutation => ({
              actor: "REQUESTER",
              kind: "DEMOTE",
              toRole,
            })),
          fc.constant<MidFlightMutation>({
            actor: "REQUESTER",
            kind: "SUSPEND",
          }),
          fc
            .constantFrom<1 | 2 | 3>(1, 2, 3)
            .map((hops): MidFlightMutation => ({
              actor: "REQUESTER",
              kind: "MERGE",
              hops,
            })),
          fc.constant<MidFlightMutation>({ actor: "REQUESTER", kind: "VOID" }),
          fc.constant<MidFlightMutation>({ actor: "TARGET", kind: "MERGE" }),
          fc.constant<MidFlightMutation>({ actor: "TARGET", kind: "VOID" }),
          fc.constant<MidFlightMutation>({
            actor: "TARGET",
            kind: "PROFILE_DRIFT",
          }),
          fc
            .constantFrom<Role>(
              Role.COORDINATOR,
              Role.TUTOR,
              Role.STUDENT,
              Role.VIEWER,
              Role.CREW,
            )
            .map((toRole): MidFlightMutation => ({
              actor: "APPROVER",
              kind: "DEMOTE",
              toRole,
            })),
          fc.constant<MidFlightMutation>({
            actor: "APPROVER",
            kind: "SUSPEND",
          }),
          fc.constant<MidFlightMutation>({ actor: "APPROVER", kind: "MERGE" }),
          fc.constant<MidFlightMutation>({ actor: "APPROVER", kind: "VOID" }),
          fc.constant<MidFlightMutation>({
            actor: "APPROVER",
            kind: "REVOKE_SESSION",
          }),
        );

        await fc.assert(
          fc.asyncProperty(mutationArb, async (mut) => {
            const coordinator = await createUserFixture({
              role: Role.COORDINATOR,
            });
            const admin = await createUserFixture({ role: Role.ADMIN });
            const target = await createUserFixture({
              role: Role.STUDENT,
              name: `TargetBefore_${nextTag("t")}`,
            });
            const survivor = await createUserFixture({ role: Role.STUDENT });

            const coordCaller = makeCaller({
              userId: coordinator.id,
              role: Role.COORDINATOR,
              sessionVersion: coordinator.sessionVersion,
            });
            const adminCaller = makeCaller({
              userId: admin.id,
              role: Role.ADMIN,
              sessionVersion: admin.sessionVersion,
            });

            const isTargetMutation = mut.actor === "TARGET";
            const roomName = `ReplayRoom_${nextTag("rm")}`;
            const updatedTargetName = `TargetAfter_${nextTag("ta")}`;

            const queuedErr = await expectTrpcError(
              isTargetMutation
                ? coordCaller.admin.updateAccountProfile({
                    userId: target.id,
                    name: updatedTargetName,
                    alternativeNames: null,
                    expectedProfileVersion: target.profileVersion,
                    reason: "Fuzz update",
                  })
                : coordCaller.admin.createRoom({ name: roomName }),
              ["PRECONDITION_FAILED"],
            );
            expect(queuedErr.cause).toBeInstanceOf(ApprovalQueued);
            const approvalId = (queuedErr.cause as ApprovalQueued).approvalId;

            if (mut.actor === "REQUESTER") {
              if (mut.kind === "DEMOTE") {
                await db.user.update({
                  where: { id: coordinator.id },
                  data: { role: mut.toRole },
                });
              } else if (mut.kind === "SUSPEND") {
                await db.user.update({
                  where: { id: coordinator.id },
                  data: { suspendedAt: new Date() },
                });
              } else if (mut.kind === "VOID") {
                await db.user.update({
                  where: { id: coordinator.id },
                  data: { recoveryVoidedAt: new Date() },
                });
              } else if (mut.kind === "MERGE") {
                await retireThroughChronologicalChain(
                  coordinator.id,
                  survivor.id,
                  mut.hops,
                );
              }
            } else if (mut.actor === "TARGET") {
              if (mut.kind === "MERGE") {
                await db.user.update({
                  where: { id: target.id },
                  data: { mergedIntoId: survivor.id },
                });
              } else if (mut.kind === "VOID") {
                await db.user.update({
                  where: { id: target.id },
                  data: { recoveryVoidedAt: new Date() },
                });
              } else if (mut.kind === "PROFILE_DRIFT") {
                await db.user.update({
                  where: { id: target.id },
                  data: {
                    name: `Drifted_${nextTag("d")}`,
                    profileVersion: { increment: 1 },
                  },
                });
              }
            } else if (mut.actor === "APPROVER") {
              if (mut.kind === "DEMOTE") {
                await db.user.update({
                  where: { id: admin.id },
                  data: { role: mut.toRole },
                });
              } else if (mut.kind === "SUSPEND") {
                await db.user.update({
                  where: { id: admin.id },
                  data: { suspendedAt: new Date() },
                });
              } else if (mut.kind === "MERGE") {
                await db.user.update({
                  where: { id: admin.id },
                  data: { mergedIntoId: survivor.id },
                });
              } else if (mut.kind === "VOID") {
                await db.user.update({
                  where: { id: admin.id },
                  data: { recoveryVoidedAt: new Date() },
                });
              } else if (mut.kind === "REVOKE_SESSION") {
                await adminCaller.account.revokeAllSessions();
              }
            }

            const expectedCodes: TRPCError["code"][] =
              mut.actor === "APPROVER"
                ? mut.kind === "MERGE" ||
                  mut.kind === "VOID" ||
                  mut.kind === "REVOKE_SESSION"
                  ? ["UNAUTHORIZED"]
                  : ["FORBIDDEN"]
                : ["CONFLICT"];

            await expectTrpcError(
              adminCaller.approval.decide({
                id: approvalId,
                approve: true,
                note: "Attempt replay after authority mutation",
              }),
              expectedCodes,
            );

            const req = await db.approvalRequest.findUniqueOrThrow({
              where: { id: approvalId },
            });
            expect(req.state).toBe("PENDING");
            assertNoPasswordHashLeak(req, "approvalRequest(blocked-replay)");

            if (isTargetMutation) {
              const targetAfter = await db.user.findUniqueOrThrow({
                where: { id: target.id },
                select: { name: true },
              });
              expect(targetAfter.name).not.toBe(updatedTargetName);
            } else {
              const room = await db.room.findUnique({
                where: { name: roomName },
              });
              expect(room).toBeNull();
            }
          }),
          { numRuns: 10, seed: 20261229 },
        );
      }, 20_000);

      it("blocks tutor.decideInterview approval-replay across ALL 7 chair axes + sessionRevokedAt, while allowing unmutated control replay", async () => {
        type ChairAxisMutation =
          | { kind: "NONE_CONTROL" }
          | { kind: "DEMOTE_ROLE"; toRole: Role }
          | { kind: "REVOKE_TUTOR_ACCESS" }
          | { kind: "TUTOR_STATUS"; status: TutorStatus }
          | { kind: "DEPARTURE"; reason: "GRADUATED" | "TRANSFERRED" }
          | { kind: "MERGE_CHAIN"; hops: 1 | 2 | 3 }
          | { kind: "RECOVERY_VOID" }
          | { kind: "POLICY_OUTDATED" }
          | { kind: "POLICY_DELETED" }
          | { kind: "REVIEWER_SESSION_REVOKED" };

        const nonActiveStatuses = ALL_TUTOR_STATUSES.filter(
          (st) => st !== TutorStatus.ACTIVE,
        );

        const cases: ChairAxisMutation[] = [
          { kind: "NONE_CONTROL" },
          { kind: "DEMOTE_ROLE", toRole: Role.STUDENT },
          { kind: "DEMOTE_ROLE", toRole: Role.VIEWER },
          { kind: "DEMOTE_ROLE", toRole: Role.CREW },
          { kind: "REVOKE_TUTOR_ACCESS" },
          ...nonActiveStatuses.map((status) => ({
            kind: "TUTOR_STATUS" as const,
            status,
          })),
          { kind: "DEPARTURE", reason: "GRADUATED" },
          { kind: "DEPARTURE", reason: "TRANSFERRED" },
          { kind: "MERGE_CHAIN", hops: 1 },
          { kind: "MERGE_CHAIN", hops: 3 },
          { kind: "RECOVERY_VOID" },
          { kind: "POLICY_OUTDATED" },
          { kind: "POLICY_DELETED" },
          { kind: "REVIEWER_SESSION_REVOKED" },
        ];

        // Share stable panelists, survivor, and subject across cases while creating
        // a fresh chair, reviewer, and interview application for every axis mutation.
        const panelist2 = await createUserFixture({
          role: Role.TUTOR,
          tutorStatus: TutorStatus.ACTIVE,
        });
        const panelist3 = await createUserFixture({
          role: Role.TUTOR,
          tutorStatus: TutorStatus.ACTIVE,
        });
        const survivor = await createUserFixture({ role: Role.STUDENT });
        const subject = await db.subject.create({
          data: {
            name: `Calculus_${nextTag("s")}`,
            baseName: "Calculus",
          },
        });
        const qualifierAdmin = await createUserFixture({ role: Role.ADMIN });
        await db.tutorQualification.create({
          data: {
            tutorId: panelist2.tutorId!,
            subjectId: subject.id,
            approvedById: qualifierAdmin.id,
            status: "APPROVED",
          },
        });
        await db.qualificationGrant.create({
          data: {
            tutorId: panelist2.tutorId!,
            sourceSubjectId: subject.id,
            subjectId: subject.id,
          },
        });

        let policies = await seedPublishedPolicies(`iv_${nextTag("p")}`);

        for (const mut of cases) {
          const admin =
            mut.kind === "REVIEWER_SESSION_REVOKED"
              ? await createUserFixture({ role: Role.ADMIN })
              : qualifierAdmin;
          const chair = await createUserFixture({
            role: Role.COORDINATOR,
            tutorStatus: TutorStatus.ACTIVE,
            policySlug: "tutor-policy",
            policyRevision: policies.tutorRevision,
          });

          const app = await db.tutorApplication.create({
            data: {
              name: `Applicant ${nextTag("a")}`,
              email: `applicant_${nextTag("a")}@example.test`,
              type: "INITIAL",
              status: "INTERVIEW",
              subjectIntents: {
                create: [{ subjectId: subject.id, taken: true, grade: "A" }],
              },
              interviewers: {
                create: [
                  { tutorId: chair.tutorId!, isHead: true, attended: true },
                  {
                    tutorId: panelist2.tutorId!,
                    isHead: false,
                    attended: true,
                  },
                  {
                    tutorId: panelist3.tutorId!,
                    isHead: false,
                    attended: true,
                  },
                ],
              },
              votes: {
                create: [
                  {
                    tutorId: chair.tutorId!,
                    accept: false,
                    comment: "Not ready",
                  },
                  {
                    tutorId: panelist2.tutorId!,
                    accept: false,
                    comment: "Not ready",
                  },
                  {
                    tutorId: panelist3.tutorId!,
                    accept: false,
                    comment: "Not ready",
                  },
                ],
              },
            },
          });

          // Queue rejection proposal as Coordinator chair.
          const chairCaller = makeCaller({
            userId: chair.id,
            role: Role.COORDINATOR,
            tutorId: chair.tutorId,
            sessionVersion: chair.sessionVersion,
          });
          const queuedErr = await expectTrpcError(
            chairCaller.tutor.decideInterview({
              applicationId: app.id,
              accept: false,
              comment: "Needs more preparation",
              expectedUpdatedAt: app.updatedAt,
            }),
            ["PRECONDITION_FAILED"],
          );
          expect(queuedErr.cause).toBeInstanceOf(ApprovalQueued);
          const approvalId = (queuedErr.cause as ApprovalQueued).approvalId;

          const adminCaller = makeCaller({
            userId: admin.id,
            role: Role.ADMIN,
            sessionVersion: admin.sessionVersion,
          });

          if (mut.kind === "DEMOTE_ROLE") {
            await db.user.update({
              where: { id: chair.id },
              data:
                mut.toRole === Role.VIEWER
                  ? {
                      role: mut.toRole,
                      tutorAccessRevoked: true,
                      tuteeMember: false,
                    }
                  : { role: mut.toRole },
            });
          } else if (mut.kind === "REVOKE_TUTOR_ACCESS") {
            await db.user.update({
              where: { id: chair.id },
              data: { tutorAccessRevoked: true },
            });
          } else if (mut.kind === "TUTOR_STATUS") {
            await db.tutor.update({
              where: { id: chair.tutorId! },
              data: { status: mut.status },
            });
          } else if (mut.kind === "DEPARTURE") {
            await db.schoolDeparture.create({
              data: {
                userId: chair.id,
                reason: mut.reason,
                source: "HEAD",
                tutorDerived: true,
              },
            });
          } else if (mut.kind === "MERGE_CHAIN") {
            await retireThroughChronologicalChain(
              chair.id,
              survivor.id,
              mut.hops,
            );
          } else if (mut.kind === "RECOVERY_VOID") {
            await db.user.update({
              where: { id: chair.id },
              data: { recoveryVoidedAt: new Date() },
            });
          } else if (mut.kind === "POLICY_OUTDATED") {
            policies = await seedPublishedPolicies(`iv_new_${nextTag("p")}`);
          } else if (mut.kind === "POLICY_DELETED") {
            await db.policyAcceptance.deleteMany({
              where: { userId: chair.id, slug: "tutor-policy" },
            });
          } else if (mut.kind === "REVIEWER_SESSION_REVOKED") {
            await adminCaller.account.revokeAllSessions();
          }

          if (mut.kind === "NONE_CONTROL") {
            const decided = await adminCaller.approval.decide({
              id: approvalId,
              approve: true,
              note: "Approved valid chair rejection",
            });
            expect(decided.state).toBe("APPROVED");
            assertNoPasswordHashLeak(decided, "approval.decide(control)");
            const appAfter = await db.tutorApplication.findUniqueOrThrow({
              where: { id: app.id },
              select: { status: true },
            });
            expect(appAfter.status).toBe("REJECTED");
          } else {
            const expectedCodes: readonly TRPCError["code"][] =
              mut.kind === "REVIEWER_SESSION_REVOKED"
                ? ["UNAUTHORIZED"]
                : ["CONFLICT", "FORBIDDEN", "PRECONDITION_FAILED"];
            await expectTrpcError(
              adminCaller.approval.decide({
                id: approvalId,
                approve: true,
                note: `Replay with ${mut.kind}`,
              }),
              expectedCodes,
            );
            const [appAfter, reqAfter] = await Promise.all([
              db.tutorApplication.findUniqueOrThrow({
                where: { id: app.id },
                select: { status: true },
              }),
              db.approvalRequest.findUniqueOrThrow({
                where: { id: approvalId },
                select: { state: true },
              }),
            ]);
            expect(appAfter.status).toBe("INTERVIEW");
            expect(reqAfter.state).toBe("PENDING");
          }
        }
      }, 25_000);
    });

    describe("5. Viewer & Departed-Observer Masked Read Boundary", () => {
      it("redacts all private contact/secret fields and blocks mutations across VIEWER and departed observer combinations", async () => {
        await resetTestDatabase();
        const { term, slot } = await seedActiveTermAndSlot();
        await seedPublishedPolicies("v1");

        const SENTINEL_EMAIL = "private-contact-sentinel@secret.example";
        const SENTINEL_PHONE = "555-0199-8877";
        const SENTINEL_NOTES = "CONFIDENTIAL_MEDICAL_NOTE_XYZ";
        const SENTINEL_CODE = "SECRETREGCODE9988";
        const SENTINEL_ISSUER_EMAIL = "issuer-private@secret.example";
        const SENTINEL_AUDIT_REASON = "SECRET_APPEAL_DETAIL_TEXT";

        const head = await createUserFixture({
          role: Role.HEAD,
          email: SENTINEL_ISSUER_EMAIL,
        });
        const activeTutor = await createUserFixture({
          role: Role.TUTOR,
          tutorStatus: TutorStatus.ACTIVE,
          email: "tutor-private@secret.example",
        });
        await db.tutor.update({
          where: { id: activeTutor.tutorId! },
          data: { email: SENTINEL_EMAIL },
        });
        const tutee = await db.tutee.create({
          data: {
            englishName: "Student Public Name",
            email: SENTINEL_EMAIL,
            phone: SENTINEL_PHONE,
            preferredContact: SENTINEL_PHONE,
            notes: SENTINEL_NOTES,
            status: "ACTIVE",
          },
        });
        const room = await db.room.create({
          data: { name: "Room 201", programOrder: 1 },
        });
        await db.pairing.create({
          data: {
            subject: "Physics",
            dayOfWeek: 1,
            startMin: 480,
            endMin: 540,
            tutorId: activeTutor.tutorId!,
            termId: term.id,
            roomId: room.id,
            timeSlotId: slot.id,
            tutees: { create: [{ tuteeId: tutee.id }] },
          },
        });
        await db.registrationCode.create({
          data: {
            code: SENTINEL_CODE,
            kind: "TUTOR",
            email: SENTINEL_EMAIL,
            label: "Private Label",
            issuedById: head.id,
            issuedByName: "Head User",
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
        await db.auditLog.create({
          data: {
            userId: head.id,
            userName: "Head User",
            kind: "DECISION",
            operation: "admin.decideAppeal",
            action: `Appeal decision: ${SENTINEL_AUDIT_REASON}`,
            entity: "AccountAppeal",
            details: { note: SENTINEL_AUDIT_REASON },
          },
        });

        const forbiddenSentinels = [
          SENTINEL_EMAIL,
          SENTINEL_PHONE,
          SENTINEL_NOTES,
          SENTINEL_CODE,
          SENTINEL_ISSUER_EMAIL,
          SENTINEL_AUDIT_REASON,
        ] as const;

        type ObserverCase = {
          role: Role;
          departure: "GRADUATED" | "TRANSFERRED" | null;
          observerRevoked: boolean;
          tutorDerived: boolean;
          tutorAccessRevoked: boolean;
        };

        const observerArb: fc.Arbitrary<ObserverCase> = fc.oneof(
          fc.constant<ObserverCase>({
            role: Role.VIEWER,
            departure: null,
            observerRevoked: false,
            tutorDerived: false,
            tutorAccessRevoked: false,
          }),
          fc.record({
            role: fc.constantFrom<Role>(Role.STUDENT, Role.TUTOR, Role.CREW),
            departure: fc.constantFrom<"GRADUATED" | "TRANSFERRED">(
              "GRADUATED",
              "TRANSFERRED",
            ),
            observerRevoked: fc.boolean(),
            tutorDerived: fc.boolean(),
            tutorAccessRevoked: fc.boolean(),
          }),
        );

        await fc.assert(
          fc.asyncProperty(observerArb, async (obs) => {
            const user = await createUserFixture({
              role: obs.role,
              tutorStatus:
                obs.role === Role.TUTOR ? TutorStatus.GRADUATED : null,
              tutorAccessRevoked: obs.tutorAccessRevoked,
              departureReason: obs.departure,
              observerRevoked: obs.observerRevoked,
              tutorDerived: obs.tutorDerived,
            });
            const caller = makeCaller({
              userId: user.id,
              role: obs.role,
              tutorId: user.tutorId,
              sessionVersion: user.sessionVersion,
            });

            const canObserve =
              obs.role === Role.VIEWER ||
              (obs.departure !== null &&
                !obs.observerRevoked &&
                !(obs.tutorDerived && obs.tutorAccessRevoked));

            if (canObserve) {
              const tutors = await caller.admin.tutors();
              const tutees = await caller.admin.tutees();
              const pairings = await caller.admin.pairings();
              const policies = await caller.admin.policies();
              const regCodes = await caller.admin.registrationCodes();
              const rooms = await caller.admin.rooms();
              const auditRows = await caller.admin.auditLog({});
              const feed = await caller.admin.activityFeed();

              const payloads: Array<[string, unknown]> = [
                ["viewer:tutors", tutors],
                ["viewer:tutees", tutees],
                ["viewer:pairings", pairings],
                ["viewer:policies", policies],
                ["viewer:registrationCodes", regCodes],
                ["viewer:rooms", rooms],
                ["viewer:auditLog", auditRows],
                ["viewer:activityFeed", feed],
              ];
              for (const [label, payload] of payloads) {
                assertNoPasswordHashLeak(payload, label, forbiddenSentinels);
              }
              expect(tutees.every((row) => row.email === null)).toBe(true);
              expect(tutees.every((row) => row.phone === null)).toBe(true);
              expect(tutees.every((row) => row.notes === null)).toBe(true);
              expect(regCodes.every((row) => row.code === null)).toBe(true);
            } else {
              await expectTrpcError(caller.admin.tutors(), ["FORBIDDEN"]);
              await expectTrpcError(caller.admin.tutees(), ["FORBIDDEN"]);
              await expectTrpcError(caller.admin.registrationCodes(), [
                "FORBIDDEN",
              ]);
            }

            await expectTrpcError(caller.admin.accounts(), ["FORBIDDEN"]);
            await expectTrpcError(
              caller.admin.createRoom({ name: `BlockedRoom_${nextTag("b")}` }),
              ["FORBIDDEN"],
            );
            await expectTrpcError(
              caller.admin.setUserRole({
                userId: head.id,
                role: Role.STUDENT,
                confirmPassword: TEST_PASSWORD,
              }),
              ["FORBIDDEN"],
            );
            if (obs.role === Role.VIEWER) {
              await expectTrpcError(
                caller.departure.request({
                  action: "GRADUATED",
                  expectedRevision: 0,
                  explanation: "Not allowed for standalone viewer",
                }),
                ["FORBIDDEN"],
              );
            }
          }),
          { numRuns: 6, seed: 20261230 },
        );
      }, 20_000);
    });

    describe("6. Stateful Model-Based Authority Transition Fuzzing (fc.commands)", () => {
      it("maintains strict oracle parity across interleaved multi-axis mutations on real PG16", async () => {
        const { slot } = await seedActiveTermAndSlot();

        type Model = {
          role: Role;
          tutorAccessRevoked: boolean;
          tutorStatus: TutorStatus;
          departure: "NONE" | "GRADUATED" | "TRANSFERRED";
          observerRevoked: boolean;
          tutorDerived: boolean;
          tuteeMember: boolean;
          tutorPolicyState: "CURRENT" | "OUTDATED" | "MISSING";
          tuteePolicyAcceptedEver: boolean;
          sessionVersion: number;
          tokenSessionVersion: number;
          retired: boolean;
          voided: boolean;
        };

        type RealEnv = {
          userId: string;
          tutorId: string;
          survivorId: string;
          slotId: string;
          currentTutorRevision: string;
          currentTuteeRevision: string;
        };

        async function verifyOracle(m: Model, r: RealEnv) {
          const caller = makeCaller({
            userId: r.userId,
            role: m.role,
            tutorId: r.tutorId,
            sessionVersion: m.tokenSessionVersion,
          });

          const isAlive = !m.retired && !m.voided;
          const isSessionValid =
            isAlive && m.tokenSessionVersion === m.sessionVersion;
          const departed = m.departure !== "NONE";
          const access = portalAccess({
            role: m.role,
            mergedIntoId: m.retired ? r.survivorId : null,
            recoveryVoidedAt: m.voided ? new Date() : null,
            tutorAccessRevoked: m.tutorAccessRevoked,
            schoolDeparture: departed
              ? {
                  reason: m.departure,
                  observerRevoked: m.observerRevoked,
                  tutorDerived: m.tutorDerived,
                }
              : null,
          });

          const sessionStatus = await checkSessionCurrent(db, {
            sub: r.userId,
            sessionVersion: m.tokenSessionVersion,
          });
          if (!isAlive) {
            expect(sessionStatus).toEqual({
              current: false,
              reason: "invalid",
            });
          } else if (m.tokenSessionVersion < m.sessionVersion) {
            expect(sessionStatus).toEqual({
              current: false,
              reason: "stale_version",
            });
          } else {
            expect(sessionStatus).toEqual({ current: true });
          }

          if (!isSessionValid) {
            await expectTrpcError(caller.account.me(), ["UNAUTHORIZED"]);
          } else {
            const me = await caller.account.me();
            expect(me.role).toBe(m.role);
            assertNoPasswordHashLeak(me, "model:account.me");
          }

          const hasEffectiveTutor =
            m.role !== Role.VIEWER && !m.tutorAccessRevoked;
          if (!isSessionValid) {
            await expectTrpcError(
              caller.tutor.setAvailability({ slotIds: [r.slotId] }),
              ["UNAUTHORIZED"],
            );
          } else if (
            !hasEffectiveTutor ||
            departed ||
            m.tutorStatus !== TutorStatus.ACTIVE
          ) {
            await expectTrpcError(
              caller.tutor.setAvailability({ slotIds: [r.slotId] }),
              ["FORBIDDEN"],
            );
          } else if (m.tutorPolicyState !== "CURRENT") {
            await expectTrpcError(
              caller.tutor.setAvailability({ slotIds: [r.slotId] }),
              ["PRECONDITION_FAILED"],
            );
          } else {
            const res = await caller.tutor.setAvailability({
              slotIds: [r.slotId],
            });
            expect(res.ok).toBe(true);
          }

          if (!isSessionValid) {
            await expectTrpcError(caller.student.me(), ["UNAUTHORIZED"]);
          } else if (m.role === Role.VIEWER || (!m.tuteeMember && !departed)) {
            await expectTrpcError(caller.student.me(), ["FORBIDDEN"]);
          } else if (!departed && !m.tuteePolicyAcceptedEver) {
            await expectTrpcError(caller.student.me(), ["PRECONDITION_FAILED"]);
          } else {
            const snap = await caller.student.me();
            assertNoPasswordHashLeak(snap, "model:student.me");
          }

          if (!isSessionValid) {
            await expectTrpcError(caller.admin.tutors(), ["UNAUTHORIZED"]);
            await expectTrpcError(caller.admin.accounts(), ["UNAUTHORIZED"]);
          } else {
            if (access.canReadManagement) {
              const tutors = await caller.admin.tutors();
              assertNoPasswordHashLeak(tutors, "model:admin.tutors");
            } else {
              await expectTrpcError(caller.admin.tutors(), ["FORBIDDEN"]);
            }
            if (ELEVATED_ROLES.has(m.role)) {
              const accounts = await caller.admin.accounts();
              assertNoPasswordHashLeak(accounts, "model:admin.accounts");
            } else {
              await expectTrpcError(caller.admin.accounts(), ["FORBIDDEN"]);
            }
          }
        }

        class SetRoleCmd implements fc.AsyncCommand<Model, RealEnv> {
          constructor(readonly nextRole: Role) {}
          check(m: Readonly<Model>) {
            return !m.retired && !m.voided;
          }
          async run(m: Model, r: RealEnv) {
            if (this.nextRole === Role.VIEWER) {
              await db.user.update({
                where: { id: r.userId },
                data: {
                  role: Role.VIEWER,
                  tutorAccessRevoked: true,
                  tuteeMember: false,
                },
              });
              m.role = Role.VIEWER;
              m.tutorAccessRevoked = true;
              m.tuteeMember = false;
            } else {
              await db.user.update({
                where: { id: r.userId },
                data: { role: this.nextRole },
              });
              m.role = this.nextRole;
            }
            await verifyOracle(m, r);
          }
          toString() {
            return `SetRole(${this.nextRole})`;
          }
        }

        class ToggleTutorRevokedCmd implements fc.AsyncCommand<Model, RealEnv> {
          check(m: Readonly<Model>) {
            return !m.retired && !m.voided && m.role !== Role.VIEWER;
          }
          async run(m: Model, r: RealEnv) {
            m.tutorAccessRevoked = !m.tutorAccessRevoked;
            await db.user.update({
              where: { id: r.userId },
              data: { tutorAccessRevoked: m.tutorAccessRevoked },
            });
            await verifyOracle(m, r);
          }
          toString() {
            return "ToggleTutorRevoked";
          }
        }

        class SetTutorStatusCmd implements fc.AsyncCommand<Model, RealEnv> {
          constructor(readonly status: TutorStatus) {}
          check(m: Readonly<Model>) {
            return !m.retired && !m.voided;
          }
          async run(m: Model, r: RealEnv) {
            await db.tutor.update({
              where: { id: r.tutorId },
              data: { status: this.status },
            });
            m.tutorStatus = this.status;
            await verifyOracle(m, r);
          }
          toString() {
            return `SetTutorStatus(${this.status})`;
          }
        }

        class SetDepartureCmd implements fc.AsyncCommand<Model, RealEnv> {
          constructor(
            readonly departure: "NONE" | "GRADUATED" | "TRANSFERRED",
            readonly observerRevoked: boolean,
            readonly tutorDerived: boolean,
          ) {}
          check(m: Readonly<Model>) {
            return !m.retired && !m.voided;
          }
          async run(m: Model, r: RealEnv) {
            if (this.departure === "NONE") {
              await db.schoolDeparture.deleteMany({
                where: { userId: r.userId },
              });
            } else {
              await db.schoolDeparture.upsert({
                where: { userId: r.userId },
                create: {
                  userId: r.userId,
                  reason: this.departure,
                  source: "HEAD",
                  observerRevoked: this.observerRevoked,
                  tutorDerived: this.tutorDerived,
                },
                update: {
                  reason: this.departure,
                  observerRevoked: this.observerRevoked,
                  tutorDerived: this.tutorDerived,
                },
              });
            }
            m.departure = this.departure;
            m.observerRevoked = this.observerRevoked;
            m.tutorDerived = this.tutorDerived;
            await verifyOracle(m, r);
          }
          toString() {
            return `SetDeparture(${this.departure},revoked=${this.observerRevoked},td=${this.tutorDerived})`;
          }
        }

        class PolicyStepCmd implements fc.AsyncCommand<Model, RealEnv> {
          constructor(
            readonly action:
              | "ACCEPT_TUTOR"
              | "REPUBLISH_TUTOR"
              | "ACCEPT_TUTEE"
              | "TOGGLE_TUTEE_MEMBER",
          ) {}
          check(m: Readonly<Model>) {
            if (m.retired || m.voided) return false;
            if (
              this.action === "TOGGLE_TUTEE_MEMBER" &&
              m.role === Role.VIEWER
            ) {
              return false;
            }
            return true;
          }
          async run(m: Model, r: RealEnv) {
            if (this.action === "ACCEPT_TUTOR") {
              await db.policyAcceptance.upsert({
                where: {
                  userId_slug_revision: {
                    userId: r.userId,
                    slug: "tutor-policy",
                    revision: r.currentTutorRevision,
                  },
                },
                create: {
                  userId: r.userId,
                  slug: "tutor-policy",
                  revision: r.currentTutorRevision,
                  snapshot: { ok: true },
                  signature: "Model Sig",
                },
                update: {},
              });
              m.tutorPolicyState = "CURRENT";
            } else if (this.action === "REPUBLISH_TUTOR") {
              const next = await seedPublishedPolicies(
                `model_${nextTag("mp")}`,
              );
              r.currentTutorRevision = next.tutorRevision;
              r.currentTuteeRevision = next.tuteeRevision;
              if (m.tutorPolicyState === "CURRENT") {
                m.tutorPolicyState = "OUTDATED";
              }
            } else if (this.action === "ACCEPT_TUTEE") {
              await db.policyAcceptance.upsert({
                where: {
                  userId_slug_revision: {
                    userId: r.userId,
                    slug: "tutee-policy",
                    revision: r.currentTuteeRevision,
                  },
                },
                create: {
                  userId: r.userId,
                  slug: "tutee-policy",
                  revision: r.currentTuteeRevision,
                  snapshot: { ok: true },
                  signature: "Model Sig",
                },
                update: {},
              });
              m.tuteePolicyAcceptedEver = true;
            } else if (this.action === "TOGGLE_TUTEE_MEMBER") {
              m.tuteeMember = !m.tuteeMember;
              await db.user.update({
                where: { id: r.userId },
                data: { tuteeMember: m.tuteeMember },
              });
            }
            await verifyOracle(m, r);
          }
          toString() {
            return `PolicyStep(${this.action})`;
          }
        }

        class SessionRevokeOrRefreshCmd implements fc.AsyncCommand<
          Model,
          RealEnv
        > {
          constructor(readonly action: "REVOKE" | "REFRESH") {}
          check(m: Readonly<Model>) {
            return !m.retired && !m.voided;
          }
          async run(m: Model, r: RealEnv) {
            if (this.action === "REVOKE") {
              // Ensure TIMESTAMP(3) advances across back-to-back revocations on fast CPUs.
              await nextMillisecond();
              if (m.tokenSessionVersion === m.sessionVersion) {
                const caller = makeCaller({
                  userId: r.userId,
                  role: m.role,
                  tutorId: r.tutorId,
                  sessionVersion: m.tokenSessionVersion,
                });
                await caller.account.revokeAllSessions();
              } else {
                await db.user.update({
                  where: { id: r.userId },
                  data: { sessionRevokedAt: new Date() },
                });
              }
              m.sessionVersion += 1;
            } else {
              m.tokenSessionVersion = m.sessionVersion;
            }
            await verifyOracle(m, r);
          }
          toString() {
            return `Session(${this.action})`;
          }
        }

        class TerminalRetireOrVoidCmd implements fc.AsyncCommand<
          Model,
          RealEnv
        > {
          constructor(readonly mode: "MERGE" | "VOID") {}
          check(m: Readonly<Model>) {
            return !m.retired && !m.voided;
          }
          async run(m: Model, r: RealEnv) {
            if (this.mode === "MERGE") {
              await db.user.update({
                where: { id: r.userId },
                data: { mergedIntoId: r.survivorId },
              });
              m.retired = true;
            } else {
              await db.user.update({
                where: { id: r.userId },
                data: { recoveryVoidedAt: new Date() },
              });
              m.voided = true;
              m.sessionVersion += 1;
            }
            await verifyOracle(m, r);
          }
          toString() {
            return `Terminal(${this.mode})`;
          }
        }

        const commandArbs = [
          fc.constantFrom(...ALL_ROLES).map((role) => new SetRoleCmd(role)),
          fc.constant(new ToggleTutorRevokedCmd()),
          fc
            .constantFrom(...ALL_TUTOR_STATUSES)
            .map((status) => new SetTutorStatusCmd(status)),
          fc
            .tuple(
              fc.constantFrom<"NONE" | "GRADUATED" | "TRANSFERRED">(
                "NONE",
                "GRADUATED",
                "TRANSFERRED",
              ),
              fc.boolean(),
              fc.boolean(),
            )
            .map(([d, rev, td]) => new SetDepartureCmd(d, rev, td)),
          fc
            .constantFrom<
              | "ACCEPT_TUTOR"
              | "REPUBLISH_TUTOR"
              | "ACCEPT_TUTEE"
              | "TOGGLE_TUTEE_MEMBER"
            >(
              "ACCEPT_TUTOR",
              "REPUBLISH_TUTOR",
              "ACCEPT_TUTEE",
              "TOGGLE_TUTEE_MEMBER",
            )
            .map((a) => new PolicyStepCmd(a)),
          fc
            .constantFrom<"REVOKE" | "REFRESH">("REVOKE", "REFRESH")
            .map((a) => new SessionRevokeOrRefreshCmd(a)),
          fc
            .constantFrom<"MERGE" | "VOID">("MERGE", "VOID")
            .map((mode) => new TerminalRetireOrVoidCmd(mode)),
        ];

        await fc.assert(
          fc.asyncProperty(
            fc.commands(commandArbs, { maxCommands: 5 }),
            async (cmds) => {
              const policies = await seedPublishedPolicies(
                `init_${nextTag("i")}`,
              );
              const survivor = await createUserFixture({ role: Role.STUDENT });
              const user = await createUserFixture({
                role: Role.TUTOR,
                tutorStatus: TutorStatus.ACTIVE,
                tuteeMember: true,
                policySlug: "tutor-policy",
                policyRevision: policies.tutorRevision,
              });
              const model: Model = {
                role: Role.TUTOR,
                tutorAccessRevoked: false,
                tutorStatus: TutorStatus.ACTIVE,
                departure: "NONE",
                observerRevoked: false,
                tutorDerived: true,
                tuteeMember: true,
                tutorPolicyState: "CURRENT",
                tuteePolicyAcceptedEver: false,
                sessionVersion: user.sessionVersion,
                tokenSessionVersion: user.sessionVersion,
                retired: false,
                voided: false,
              };
              const real: RealEnv = {
                userId: user.id,
                tutorId: user.tutorId!,
                survivorId: survivor.id,
                slotId: slot.id,
                currentTutorRevision: policies.tutorRevision,
                currentTuteeRevision: policies.tuteeRevision,
              };
              await fc.asyncModelRun(() => ({ model, real }), cmds);
            },
          ),
          { numRuns: 6, seed: 20261231 },
        );
      }, 25_000);
    });
  });
});

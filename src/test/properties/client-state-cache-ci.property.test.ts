import path from "node:path";
import { pathToFileURL } from "node:url";
import type { QueryClient } from "@tanstack/react-query";
import * as fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ZodError, type core } from "zod";
import type { TestSpecification } from "vitest/node";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { participantNameLabel } from "~/app/_components/participant-name";
import { pruneAcceptedCalendarVersions } from "~/app/_components/school-calendar";
import { parseServerNowMs } from "~/app/_components/use-server-clock";
import {
  createSessionAccessAuthority,
  reconcileSessionAccessDenied,
  type SessionAccessQuery,
} from "~/app/_components/session-view-state";
import { compare, nextSort, type SortDir } from "~/app/_components/sortable";
import {
  isEnglishErrorLocale,
  isKnownLocalizedAccountError,
  localizeAccountError,
  localizeAccountErrorOrFallback,
} from "~/lib/account-error-message";
import {
  APPLICATION_COMPLETIONS,
  APPLICATION_IDENTITIES,
  APPLICATION_SORTS,
  emptyApplicationFilters,
  matchesApplicationFilters,
  sortApplications,
  type ApplicationSort,
} from "~/lib/application-filters";
import {
  errorRecoveryKey,
  formatClientError,
  type KnownErrorCode,
} from "~/lib/client-error-message";
import {
  confirmationState,
  type AnchoredConfirmation,
} from "~/lib/confirmation-timing";
import {
  resolveSignedInCrewView,
  type SignedInCrewApplicationStatus,
  type SignedInCrewInvitationState,
} from "~/lib/crew-signup-state";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import {
  buildSetNotificationPreferencesPayload,
  editEmailLocale,
  editNotificationCategoryBatch,
  editNotificationCategoryChannel,
  editSecondaryRecipients,
  resolveDisplayedNotificationPreferences,
  type NotificationPreferencePatchDraft,
  type NotificationPreferencesServerSnapshot,
} from "~/lib/notification-preference-draft";
import { notificationCategories } from "~/lib/notification-categories";
import {
  CREW_PANELS,
  USER_VIEW_ACCOUNTS,
  USER_VIEW_ROLES,
  USER_VIEW_STATUSES,
  crewPanelParser,
  reportViewParser,
  userDirectoryViewParser,
  viewCatalogId,
  viewMonth,
  type CrewPanel,
} from "~/lib/management-view-state";
import {
  roomSelectionParser,
  scheduleFiltersParser,
} from "~/lib/program-view-state";
import { sessionIdentity } from "~/lib/session-identity";
import {
  getSessionReadReceipts,
  installSessionReadReceipts,
} from "~/lib/session-read-receipts";
import { createSnapshotRefreshOwners } from "~/app/student/signup-restriction";
import {
  VIEW_STATE_PREFIX,
  clearOtherViewIdentities,
  isViewState,
  readViewState,
  readViewStateSnapshot,
  viewAccessDenied,
  viewFields,
  viewIdentifier,
  viewPage,
  viewStateKey,
  writeViewState,
  type ViewState,
  type ViewValue,
} from "~/lib/session-view-state";
import { settleRefreshes } from "~/lib/settle-refreshes";
import {
  STALE_RECORD_MESSAGE,
  localizedStaleRecordError,
} from "~/lib/stale-record-error";
import { tutorSubjectRows } from "~/lib/subject-availability";
import { sortTutorSubjectRows } from "~/lib/subject-display-order";
import { invalidateTuteeViews } from "~/lib/tutee-cache";
import {
  emptyUserFilters,
  isTutorStatusApplicable,
  matchesSelection,
  matchesUserFilters,
  normalizeUserFilters,
  parseUserFilters,
  type Selection,
  type UserFilterMember,
  type UserFilters,
} from "~/lib/user-filters";
import { invalidateWorkloads } from "~/lib/workload-cache";
import {
  resolveWorkspaceNavigation,
  type WorkspaceArea,
  type WorkspaceNavAccount,
  type WorkspaceNavLabels,
} from "~/lib/workspace-navigation";
import { validationSummary } from "~/server/api/trpc";
import { notificationsForModelMutation } from "~/server/realtime/model-channels";
import { CiShardSequencer } from "../../../scripts/ci-shard-sequencer";
import shardTimings from "../../../scripts/ci-shard-timings.json";
import {
  createParityAliasRewriter,
  selectParityCaptureSchema,
} from "../../../scripts/scheduling-profile/parity";
import {
  PROP_RUNS,
  boundedDateArb,
  createMemoryStorage,
  isoDateKeyArb,
  permuteWithKeys,
  prototypeKeyArb,
  safeIdArb,
} from "./helpers";
import { createTestQueryClient } from "~/test/query-client";

const NON_EN_LOCALES = ["zh", "es", "fr", "ja", "ko", "el", "de"] as const;
const REGIONAL_NON_EN_LOCALES = [
  "zh",
  "zh-CN",
  "ZH_TW",
  "es",
  "es-MX",
  "fr",
  "fr-CA",
  "ja",
  "ja-JP",
  "ko",
  "ko-KR",
  "el",
  "el-GR",
  "de",
  "de_DE",
] as const;

const KNOWN_TRPC_CODES: readonly KnownErrorCode[] = [
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "TOO_MANY_REQUESTS",
  "TIMEOUT",
  "PRECONDITION_FAILED",
  "BAD_REQUEST",
  "INTERNAL_SERVER_ERROR",
];

const WORKSPACE_AREAS: readonly WorkspaceArea[] = [
  "management",
  "tutor",
  "tutee",
  "crew",
  "translations",
  "home",
  "help",
];

const NAV_LABELS: WorkspaceNavLabels = {
  management: "Management",
  viewer: "Program Overview",
  tutor: "Tutor Workspace",
  tutee: "Student Workspace",
  crew: "Crew Workspace",
  translations: "Translations",
  programHome: "Program Home",
  helpCenter: "Help Center",
};

const flushMicrotasks = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
};

// ---------------------------------------------------------------------------
// 1. Confirmation timing & clock-jump safety
// ---------------------------------------------------------------------------
describe("1. Confirmation timing & clock-jump safety (84a75b792, 84187e537, af0e14213)", () => {
  const validAnchorArb: fc.Arbitrary<AnchoredConfirmation> = fc
    .record({
      id: safeIdArb(1, 16),
      serverNowMs: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
      readyDelayMs: fc.integer({ min: 0, max: 30_000 }),
      validWindowMs: fc.integer({ min: 1, max: 120_000 }),
      requestStartedAt: fc.integer({ min: 0, max: 10_000_000 }),
      rttMs: fc.integer({ min: 0, max: 20_000 }),
    })
    .map(
      ({
        id,
        serverNowMs,
        readyDelayMs,
        validWindowMs,
        requestStartedAt,
        rttMs,
      }) => ({
        ticket: {
          id,
          serverNow: new Date(serverNowMs),
          readyAt: new Date(serverNowMs + readyDelayMs),
          expiresAt: new Date(serverNowMs + readyDelayMs + validWindowMs),
        },
        requestStartedAt,
        receivedAt: requestStartedAt + rttMs,
      }),
    );

  it("returns inactive state for a null anchor regardless of client clock value", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double(),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.constant(Number.NEGATIVE_INFINITY),
        ),
        (now) => {
          expect(confirmationState(null, now)).toEqual({
            remaining: null,
            expired: false,
            eligible: false,
          });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("clamps backward clock jumps (now < receivedAt) identically to now === receivedAt", () => {
    fc.assert(
      fc.property(
        validAnchorArb,
        fc.integer({ min: 1, max: 10_000_000 }),
        (anchor, backwardDelta) => {
          const atReceipt = confirmationState(anchor, anchor.receivedAt);
          const beforeReceipt = confirmationState(
            anchor,
            anchor.receivedAt - backwardDelta,
          );
          expect(beforeReceipt).toEqual(atReceipt);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("is monotonic in now and preserves strict mutual exclusion eligible === (!expired && remaining === 0)", () => {
    fc.assert(
      fc.property(
        validAnchorArb,
        fc.integer({ min: -50_000, max: 200_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        (anchor, offset1, step) => {
          const s1 = confirmationState(anchor, anchor.receivedAt + offset1);
          const s2 = confirmationState(
            anchor,
            anchor.receivedAt + offset1 + step,
          );

          expect(s1.eligible).toBe(!s1.expired && s1.remaining === 0);
          expect(s2.eligible).toBe(!s2.expired && s2.remaining === 0);
          expect(s1.eligible && s1.expired).toBe(false);
          expect(s2.eligible && s2.expired).toBe(false);

          expect(s1.remaining).not.toBeNull();
          expect(s2.remaining).not.toBeNull();
          if (s1.remaining !== null && s2.remaining !== null) {
            expect(s2.remaining).toBeLessThanOrEqual(s1.remaining);
          }
          if (s1.expired) {
            expect(s2.expired).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("applies transit upper-bound asymmetrically: larger RTT can only expire sooner and never unlocks early", () => {
    fc.assert(
      fc.property(
        validAnchorArb,
        fc.integer({ min: 0, max: 60_000 }),
        fc.integer({ min: -5_000, max: 150_000 }),
        (anchor, extraRtt, nowOffset) => {
          const slower: AnchoredConfirmation = {
            ...anchor,
            requestStartedAt: anchor.requestStartedAt - extraRtt,
          };
          const now = anchor.receivedAt + nowOffset;
          const fastState = confirmationState(anchor, now);
          const slowState = confirmationState(slower, now);

          expect(slowState.remaining).toBe(fastState.remaining);
          if (fastState.expired) {
            expect(slowState.expired).toBe(true);
          }
          if (slowState.eligible) {
            expect(fastState.eligible).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces exact readyAt and expiresAt millisecond boundaries", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
        fc.integer({ min: 1, max: 20_000 }),
        fc.integer({ min: 1, max: 20_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 5_000_000 }),
        (serverNowMs, readyDelayMs, extraLifetimeMs, rttMs, requestStartedAt) => {
          const expiresDelayMs = readyDelayMs + rttMs + extraLifetimeMs;
          const anchor: AnchoredConfirmation = {
            ticket: {
              id: "boundary-ticket",
              serverNow: new Date(serverNowMs),
              readyAt: new Date(serverNowMs + readyDelayMs),
              expiresAt: new Date(serverNowMs + expiresDelayMs),
            },
            requestStartedAt,
            receivedAt: requestStartedAt + rttMs,
          };

          const justBeforeReady = confirmationState(
            anchor,
            anchor.receivedAt + readyDelayMs - 1,
          );
          expect(justBeforeReady.remaining).toBe(1);
          expect(justBeforeReady.eligible).toBe(false);
          expect(justBeforeReady.expired).toBe(false);

          const atReady = confirmationState(
            anchor,
            anchor.receivedAt + readyDelayMs,
          );
          expect(atReady.remaining).toBe(0);
          expect(atReady.expired).toBe(false);
          expect(atReady.eligible).toBe(true);

          const expireElapsed = expiresDelayMs - rttMs;
          const justBeforeExpire = confirmationState(
            anchor,
            anchor.receivedAt + expireElapsed - 1,
          );
          expect(justBeforeExpire.expired).toBe(false);

          const atExpire = confirmationState(
            anchor,
            anchor.receivedAt + expireElapsed,
          );
          expect(atExpire.expired).toBe(true);
          expect(atExpire.eligible).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("fails closed (expired=true, eligible=false) for malformed, non-finite, or inverted tickets", () => {
    const malformedAnchorArb: fc.Arbitrary<{
      anchor: AnchoredConfirmation;
      now: number;
    }> = fc.oneof(
      // Inverted or equal expiresAt <= readyAt
      fc
        .record({
          serverNowMs: fc.integer({
            min: 1_700_000_000_000,
            max: 1_900_000_000_000,
          }),
          readyDelta: fc.integer({ min: 0, max: 10_000 }),
          backDelta: fc.integer({ min: 0, max: 10_000 }),
          receivedAt: fc.integer({ min: 0, max: 100_000 }),
        })
        .map(({ serverNowMs, readyDelta, backDelta, receivedAt }) => ({
          anchor: {
            ticket: {
              id: "inverted",
              serverNow: new Date(serverNowMs),
              readyAt: new Date(serverNowMs + readyDelta),
              expiresAt: new Date(serverNowMs + readyDelta - backDelta),
            },
            requestStartedAt: receivedAt,
            receivedAt,
          },
          now: receivedAt + readyDelta,
        })),
      // Invalid Date in any ticket timestamp
      fc.constantFrom("serverNow", "readyAt", "expiresAt").map((badField) => {
        const base = 1_750_000_000_000;
        const ticket = {
          id: "invalid-date",
          serverNow: new Date(badField === "serverNow" ? Number.NaN : base),
          readyAt: new Date(badField === "readyAt" ? Number.NaN : base + 2_000),
          expiresAt: new Date(
            badField === "expiresAt" ? Number.NaN : base + 10_000,
          ),
        };
        return {
          anchor: { ticket, requestStartedAt: 100, receivedAt: 120 },
          now: 2_500,
        };
      }),
      // Non-finite clock/transit inputs
      fc
        .constantFrom(
          { requestStartedAt: Number.NaN, receivedAt: 100, now: 200 },
          {
            requestStartedAt: Number.NEGATIVE_INFINITY,
            receivedAt: 100,
            now: 200,
          },
          { requestStartedAt: 100, receivedAt: Number.NaN, now: 200 },
          {
            requestStartedAt: 100,
            receivedAt: Number.POSITIVE_INFINITY,
            now: 200,
          },
          { requestStartedAt: 100, receivedAt: 120, now: Number.NaN },
          {
            requestStartedAt: 100,
            receivedAt: 120,
            now: Number.POSITIVE_INFINITY,
          },
        )
        .map(({ requestStartedAt, receivedAt, now }) => ({
          anchor: {
            ticket: {
              id: "non-finite",
              serverNow: new Date(1_750_000_000_000),
              readyAt: new Date(1_750_000_002_000),
              expiresAt: new Date(1_750_000_020_000),
            },
            requestStartedAt,
            receivedAt,
          },
          now,
        })),
    );

    fc.assert(
      fc.property(malformedAnchorArb, ({ anchor, now }) => {
        const state = confirmationState(anchor, now);
        expect(state.expired).toBe(true);
        expect(state.eligible).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Stale record error localization
// ---------------------------------------------------------------------------
describe("2. Stale record error localization (0cc3ddda6)", () => {
  it("acts as an exact-match bijection with STALE_RECORD_MESSAGE and never invokes translate otherwise", () => {
    fc.assert(
      fc.property(fc.string(), (translatedText) => {
        const translate = vi.fn((_key: "staleRecord") => translatedText);
        expect(
          localizedStaleRecordError(STALE_RECORD_MESSAGE, translate),
        ).toBe(translatedText);
        expect(translate).toHaveBeenCalledTimes(1);
        expect(translate).toHaveBeenCalledWith("staleRecord");
      }),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.string().filter((value) => value !== STALE_RECORD_MESSAGE),
          prototypeKeyArb,
          fc.constant(` ${STALE_RECORD_MESSAGE}`),
          fc.constant(`${STALE_RECORD_MESSAGE} `),
          fc.constant(STALE_RECORD_MESSAGE.toLowerCase()),
          fc.constant(STALE_RECORD_MESSAGE.slice(0, -1)),
        ),
        (message) => {
          const translate = vi.fn((_key: "staleRecord") => "translated");
          expect(localizedStaleRecordError(message, translate)).toBeUndefined();
          expect(translate).not.toHaveBeenCalled();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Cache invalidation, settled refreshes & tutee/workload cache coordination
// ---------------------------------------------------------------------------
describe("3. Cache invalidation, settled refreshes & tutee/workload coordination (cc817bc50, be3329baa, 9852c23d7, e2f0dfd6b, 114765aea / #206)", () => {
  type OutcomeKind = "resolve" | "reject" | "sync-throw";

  it("settleRefreshes resolves ordered values when every callback succeeds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 0,
          maxLength: 8,
        }),
        async (values) => {
          const callbacks = values.map(
            (value) => async () => {
              await Promise.resolve();
              return value;
            },
          );
          await expect(settleRefreshes(callbacks)).resolves.toEqual(values);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("settleRefreshes invokes every callback, waits for all promises to settle, and rejects with the first failing index", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .array(
            fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
            { minLength: 1, maxLength: 7 },
          )
          .filter((kinds) => kinds.some((kind) => kind !== "resolve")),
        async (kinds) => {
          const invoked = kinds.map(() => false);
          const errors = kinds.map((_, idx) => new Error(`failure-${idx}`));
          const releases: (() => void)[] = [];

          const callbacks = kinds.map((kind, idx) => () => {
            invoked[idx] = true;
            const err = errors[idx] ?? new Error(`failure-${idx}`);
            if (kind === "sync-throw") {
              throw err;
            }
            return new Promise<number>((resolve, reject) => {
              releases.push(() => {
                if (kind === "reject") {
                  reject(err);
                } else {
                  resolve(idx);
                }
              });
            });
          });

          let settled = false;
          let caught: unknown;
          const run = settleRefreshes(callbacks).then(
            () => {
              settled = true;
            },
            (reason: unknown) => {
              settled = true;
              caught = reason;
            },
          );

          // Every callback must have been started synchronously, even after sync throws.
          expect(invoked.every(Boolean)).toBe(true);

          // While any sibling async promise remains pending, settleRefreshes must not settle.
          if (releases.length > 0) {
            await flushMicrotasks(2);
            expect(settled).toBe(false);
            for (const release of releases) {
              release();
            }
          }

          await run;
          expect(settled).toBe(true);
          const firstFailedIdx = kinds.findIndex((kind) => kind !== "resolve");
          expect(caught).toBe(errors[firstFailedIdx]);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("invalidateAndReport passes throwOnError:false, ignores pre-existing errors (delta===0), and preserves/wraps new errors (delta>0)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            initialErrors: fc.integer({ min: 0, max: 5 }),
            delta: fc.integer({ min: 0, max: 3 }),
            errorKind: fc.constantFrom<"error" | "string" | "null" | "object">(
              "error",
              "string",
              "null",
              "object",
            ),
            message: safeIdArb(1, 20),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        async (specs) => {
          let capturedThrowOnError: boolean | undefined;
          const queries = specs.map((spec) => {
            const errorObj =
              spec.errorKind === "error"
                ? new Error(spec.message)
                : spec.errorKind === "string"
                  ? spec.message
                  : spec.errorKind === "null"
                    ? null
                    : { detail: spec.message };
            const query: {
              state: { errorUpdateCount: number; error: unknown };
            } = {
              state: {
                errorUpdateCount: spec.initialErrors,
                error:
                  spec.initialErrors > 0 ? new Error("pre-existing") : null,
              },
            };
            return {
              spec,
              errorObj,
              query,
            };
          });

          const target: InvalidationTarget = {
            invalidate: async (_input, filters, options) => {
              capturedThrowOnError = options?.throwOnError;
              for (const entry of queries) {
                filters?.predicate?.(entry.query);
              }
              await Promise.resolve();
              for (const entry of queries) {
                if (entry.spec.delta > 0) {
                  entry.query.state.errorUpdateCount += entry.spec.delta;
                  entry.query.state.error = entry.errorObj;
                }
                // Re-running predicate after update must not overwrite the baseline snapshot.
                filters?.predicate?.(entry.query);
              }
            },
          };

          const firstNewFailure = queries.find((entry) => entry.spec.delta > 0);
          if (!firstNewFailure) {
            await expect(invalidateAndReport(target)).resolves.toBeUndefined();
          } else {
            let caught: unknown;
            try {
              await invalidateAndReport(target);
            } catch (err: unknown) {
              caught = err;
            }
            expect(caught).toBeInstanceOf(Error);
            if (firstNewFailure.spec.errorKind === "error") {
              expect(caught).toBe(firstNewFailure.errorObj);
            } else {
              expect((caught as Error).message).toBe(
                "A requested refresh failed.",
              );
            }
          }
          expect(capturedThrowOnError).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("invalidateWorkloads invokes all present invalidators and settles all under arbitrary failure subsets", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
        fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
        async (
          hasAdmin,
          hasTutor,
          reportErrors,
          adminOutcome,
          tutorOutcome,
        ) => {
          const calls: string[] = [];
          const releases: (() => void)[] = [];
          const adminErr = new Error("admin-workload-failed");
          const tutorErr = new Error("tutor-workload-failed");

          const makeTarget = (
            label: string,
            outcome: OutcomeKind,
            err: Error,
          ): InvalidationTarget => ({
            invalidate: (_input, _filters, options) => {
              calls.push(label);
              if (reportErrors) {
                expect(options?.throwOnError).toBe(false);
              }
              if (outcome === "sync-throw") throw err;
              return new Promise<void>((resolve, reject) => {
                releases.push(() => {
                  if (outcome === "reject") reject(err);
                  else resolve();
                });
              });
            },
          });

          let settled = false;
          let caught: unknown;
          const run = invalidateWorkloads(
            {
              admin: hasAdmin
                ? {
                    assignmentWorkloads: makeTarget(
                      "admin",
                      adminOutcome,
                      adminErr,
                    ),
                  }
                : undefined,
              tutor: hasTutor
                ? {
                    workloadPreference: makeTarget(
                      "tutor",
                      tutorOutcome,
                      tutorErr,
                    ),
                  }
                : undefined,
            },
            reportErrors,
          ).then(
            () => {
              settled = true;
            },
            (reason: unknown) => {
              settled = true;
              caught = reason;
            },
          );

          const expectedCalls = [
            ...(hasAdmin ? ["admin"] : []),
            ...(hasTutor ? ["tutor"] : []),
          ];
          expect(calls).toEqual(expectedCalls);

          if (releases.length > 0) {
            await flushMicrotasks(2);
            expect(settled).toBe(false);
            for (const release of releases) release();
          }

          await run;
          expect(settled).toBe(true);

          const expectedError =
            hasAdmin && adminOutcome !== "resolve"
              ? adminErr
              : hasTutor && tutorOutcome !== "resolve"
                ? tutorErr
                : undefined;
          expect(caught).toBe(expectedError);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("invalidateTuteeViews invokes all mandatory and present optional invalidators and settles all under arbitrary failure subsets", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.tuple(
          fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
          fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
          fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
          fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
          fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
          fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
          fc.constantFrom<OutcomeKind>("resolve", "reject", "sync-throw"),
        ),
        async (hasAdminWorkload, hasTutorWorkload, reportErrors, outcomes) => {
          const names = [
            "tutees",
            "tuteeStats",
            "pairings",
            "accounts",
            "tuteeHistory",
            "assignmentWorkloads",
            "workloadPreference",
          ] as const;
          const invoked = new Set<string>();
          const releases: (() => void)[] = [];
          const errors = names.map((name) => new Error(`failed-${name}`));

          const makeTarget = (idx: number): InvalidationTarget => {
            const name = names[idx] ?? "unknown";
            const outcome = outcomes[idx] ?? "resolve";
            const err = errors[idx] ?? new Error("unknown");
            return {
              invalidate: (_input, _filters, options) => {
                invoked.add(name);
                if (reportErrors) {
                  expect(options?.throwOnError).toBe(false);
                }
                if (outcome === "sync-throw") throw err;
                return new Promise<void>((resolve, reject) => {
                  releases.push(() => {
                    if (outcome === "reject") reject(err);
                    else resolve();
                  });
                });
              },
            };
          };

          let settled = false;
          let caught: unknown;
          const run = invalidateTuteeViews(
            {
              admin: {
                tutees: makeTarget(0),
                tuteeStats: makeTarget(1),
                pairings: makeTarget(2),
                accounts: makeTarget(3),
                assignmentWorkloads: hasAdminWorkload
                  ? makeTarget(5)
                  : undefined,
              },
              tutor: hasTutorWorkload
                ? { workloadPreference: makeTarget(6) }
                : undefined,
              tuteeHistory: makeTarget(4),
            },
            { reportErrors },
          ).then(
            () => {
              settled = true;
            },
            (reason: unknown) => {
              settled = true;
              caught = reason;
            },
          );

          const activeIndices = [
            0,
            1,
            2,
            3,
            4,
            ...(hasAdminWorkload ? [5] : []),
            ...(hasTutorWorkload ? [6] : []),
          ];
          expect(invoked).toEqual(
            new Set(activeIndices.map((idx) => names[idx])),
          );

          if (releases.length > 0) {
            await flushMicrotasks(2);
            expect(settled).toBe(false);
            for (const release of releases) release();
          }

          await run;
          expect(settled).toBe(true);

          const firstFailureIdx = activeIndices.find(
            (idx) => outcomes[idx] !== "resolve",
          );
          expect(caught).toBe(
            firstFailureIdx === undefined ? undefined : errors[firstFailureIdx],
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Session view state persistence, quota safety, identity isolation & parsers
// ---------------------------------------------------------------------------
describe("4. Session view state persistence, quota safety, identity isolation & parsers (afa7e33ab, 40ae0b4cd, 0aac87fad, 7c1d33d21, f79b4c130)", () => {
  const finiteNumberArb = fc
    .double({ noNaN: true, noDefaultInfinity: true, min: -1e9, max: 1e9 })
    .map((n) => (Object.is(n, -0) ? 0 : n));

  const validViewValueArb: fc.Arbitrary<ViewValue> = fc.oneof(
    fc.constant(null),
    fc.boolean(),
    finiteNumberArb,
    fc.string({ maxLength: 60 }),
    fc.array(fc.oneof(fc.string({ maxLength: 20 }), finiteNumberArb), {
      maxLength: 10,
    }),
  );

  const validViewStateArb: fc.Arbitrary<ViewState> = fc.oneof(
    validViewValueArb,
    fc.dictionary(safeIdArb(1, 20), validViewValueArb, {
      maxKeys: 8,
      noNullPrototype: true,
    }),
  );

  it("viewStateKey is strictly injective across all 4 tuple coordinates", () => {
    const coordArb = fc.string({ maxLength: 32 });
    fc.assert(
      fc.property(
        fc.tuple(coordArb, coordArb, coordArb, coordArb),
        fc.tuple(coordArb, coordArb, coordArb, coordArb),
        ([i1, p1, id1, s1], [i2, p2, id2, s2]) => {
          const k1 = viewStateKey(i1, p1, id1, s1);
          const k2 = viewStateKey(i2, p2, id2, s2);
          expect(k1.startsWith(VIEW_STATE_PREFIX)).toBe(true);
          const sameTuple = i1 === i2 && p1 === p2 && id1 === id2 && s1 === s2;
          expect(k1 === k2).toBe(sameTuple);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isViewState enforces exact structural bounds on strings, numbers, arrays, and objects", () => {
    fc.assert(
      fc.property(validViewStateArb, (value) => {
        expect(isViewState(value)).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.constant(Number.NEGATIVE_INFINITY),
          // String > 160 chars
          fc.integer({ min: 161, max: 220 }).map((len) => "a".repeat(len)),
          // Array > 40 elements
          fc.integer({ min: 41, max: 55 }).map((len) => Array.from({ length: len }, (_, i) => i)),
          // Object > 20 entries
          fc.integer({ min: 21, max: 30 }).map((len) =>
            Object.fromEntries(
              Array.from({ length: len }, (_, i) => [`k${i}`, i]),
            ),
          ),
          // Object key > 80 chars
          fc.integer({ min: 81, max: 110 }).map((len) => ({
            ["k".repeat(len)]: 1,
          })),
          // Nested object
          fc.constant({ nested: { a: 1 } }),
        ),
        (invalid) => {
          expect(isViewState(invalid)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("writeViewState + readViewState round-trips within 4096 UTF-8 bytes and deletes stale keys on over-budget writes", () => {
    const encoder = new TextEncoder();
    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        safeIdArb(1, 20),
        validViewStateArb,
        (identity, id, value) => {
          const storage = createMemoryStorage();
          const key = viewStateKey(identity, "/admin", id, "scope");
          const raw = JSON.stringify(value);
          const totalBytes =
            encoder.encode(key).byteLength + encoder.encode(raw).byteLength;

          writeViewState(storage, key, value);
          if (totalBytes <= 4096) {
            expect(readViewState(storage, key)).toEqual(value);
          } else {
            expect(storage.getItem(key)).toBeNull();
          }

          // Now write an over-budget payload (passes isViewState: 40 strings * 150 chars > 4096 bytes)
          const oversized: ViewState = Array.from({ length: 40 }, () =>
            "x".repeat(150),
          );
          expect(isViewState(oversized)).toBe(true);
          writeViewState(storage, key, oversized);
          expect(storage.getItem(key)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces capacity <= 100 entries while preserving non-prefixed keys and isolating quota errors", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 101, max: 115 }),
        fc.uniqueArray(safeIdArb(1, 16), { minLength: 1, maxLength: 5 }),
        (totalWrites, foreignKeys) => {
          const storage = createMemoryStorage();
          for (const foreignKey of foreignKeys) {
            storage.setItem(`other:${foreignKey}`, `val:${foreignKey}`);
          }

          for (let i = 0; i < totalWrites; i += 1) {
            const key = viewStateKey("id-1", "/admin", `view-${i}`, "");
            writeViewState(storage, key, { idx: i });
            const prefixedCount = Array.from(storage.rawMap.keys()).filter(
              (k) => k.startsWith(VIEW_STATE_PREFIX),
            ).length;
            expect(prefixedCount).toBeLessThanOrEqual(100);
          }

          for (const foreignKey of foreignKeys) {
            expect(storage.getItem(`other:${foreignKey}`)).toBe(
              `val:${foreignKey}`,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Quota failure removes stale target key without evicting any unrelated key.
    fc.assert(
      fc.property(safeIdArb(1, 16), safeIdArb(1, 16), (a, b) => {
        const backing = createMemoryStorage();
        const targetKey = viewStateKey("id-1", "/admin", `target-${a}`, "");
        const siblingKey = viewStateKey("id-1", "/admin", `sibling-${b}`, "");
        backing.setItem(targetKey, JSON.stringify({ step: 1 }));
        backing.setItem(siblingKey, JSON.stringify({ step: 2 }));
        backing.setItem("unrelated:key", "keep-me");

        const quotaStorage: Storage = {
          get length() {
            return backing.length;
          },
          clear: () => backing.clear(),
          getItem: (k) => backing.getItem(k),
          key: (index) => backing.key(index),
          removeItem: (k) => backing.removeItem(k),
          setItem: () => {
            throw new Error("QuotaExceededError");
          },
        };

        writeViewState(quotaStorage, targetKey, { step: 99 });
        expect(backing.getItem(targetKey)).toBeNull();
        expect(backing.getItem(siblingKey)).toBe(JSON.stringify({ step: 2 }));
        expect(backing.getItem("unrelated:key")).toBe("keep-me");
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("clearOtherViewIdentities removes only other identities and readViewStateSnapshot never mutates storage", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        fc.uniqueArray(safeIdArb(1, 16), { minLength: 1, maxLength: 6 }),
        safeIdArb(1, 16),
        (keepIdentity, otherIdentities, foreignKey) => {
          const storage = createMemoryStorage();
          const keptKey = viewStateKey(keepIdentity, "/admin", "tab", "");
          writeViewState(storage, keptKey, "kept");
          storage.setItem(`foreign:${foreignKey}`, "untouched");
          storage.setItem(`${VIEW_STATE_PREFIX}not-json`, "corrupt");

          const distinctOthers = otherIdentities.filter(
            (id) => id !== keepIdentity,
          );
          for (const otherId of distinctOthers) {
            writeViewState(
              storage,
              viewStateKey(otherId, "/admin", "tab", ""),
              "other",
            );
          }

          clearOtherViewIdentities(storage, keepIdentity);
          expect(storage.getItem(keptKey)).toBe(JSON.stringify("kept"));
          expect(storage.getItem(`foreign:${foreignKey}`)).toBe("untouched");
          expect(storage.getItem(`${VIEW_STATE_PREFIX}not-json`)).toBeNull();
          for (const otherId of distinctOthers) {
            expect(
              storage.getItem(viewStateKey(otherId, "/admin", "tab", "")),
            ).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // readViewStateSnapshot is strictly read-only even on corrupt/oversized data.
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("{not valid json"),
          fc.constant(JSON.stringify({ nested: { bad: true } })),
          fc.constant("z".repeat(5000)),
          fc.constant(JSON.stringify({ ok: 1 })),
        ),
        (rawValue) => {
          const storage = createMemoryStorage();
          const key = viewStateKey("id", "/admin", "snap", "");
          storage.setItem(key, rawValue);
          const beforeEntries = Array.from(storage.rawMap.entries());
          readViewStateSnapshot(storage, key);
          expect(Array.from(storage.rawMap.entries())).toEqual(beforeEntries);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("viewPage, viewIdentifier, viewFields, viewAccessDenied, and sessionIdentity uphold strict contracts", () => {
    fc.assert(
      fc.property(fc.integer({ min: -50, max: 100_050 }), (n) => {
        const expected = n >= 0 && n <= 100_000 ? n : undefined;
        expect(viewPage(n)).toBe(expected);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        expect(viewIdentifier(s)).toBe(s.length <= 160 ? s : undefined);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const parsePair = viewFields<{ page: number; id: string }>({
      page: viewPage,
      id: viewIdentifier,
    });
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        safeIdArb(1, 30),
        fc.dictionary(safeIdArb(1, 20), fc.string({ maxLength: 20 }), {
          maxKeys: 5,
          noNullPrototype: true,
        }),
        (page, id, extras) => {
          const parsed = parsePair({ ...extras, page, id });
          expect(parsed).toEqual({ page, id });
          expect(Object.keys(parsed ?? {}).sort()).toEqual(["id", "page"]);
          expect(parsePair({ page })).toBeUndefined();
          expect(parsePair({ id })).toBeUndefined();
          expect(parsePair(null)).toBeUndefined();
          expect(parsePair([])).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.option(fc.oneof(fc.constantFrom(...KNOWN_TRPC_CODES), fc.string()), {
          nil: undefined,
        }),
        (code) => {
          const expected = code === "FORBIDDEN" || code === "UNAUTHORIZED";
          expect(viewAccessDenied({ data: { code } })).toBe(expected);
          expect(viewAccessDenied(null)).toBe(false);
          expect(viewAccessDenied(undefined)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // sessionIdentity fallback and sensitivity
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.string(),
          fc.integer(),
          fc.constant({}),
          fc.constant({ user: null }),
          fc.constant({ user: { id: 123 } }),
        ),
        (invalidSession) => {
          expect(sessionIdentity(invalidSession)).toBe("anonymous");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        fc.constantFrom("ADMIN", "TUTOR", "STUDENT", "VIEWER"),
        fc.option(safeIdArb(1, 12), { nil: null }),
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 0, max: 10 }),
        fc.string({ maxLength: 30 }),
        fc.string({ maxLength: 30 }),
        (userId, role, tutorId, sessionVersion, historyRev, nameA, nameB) => {
          const base = {
            user: { id: userId, name: nameA },
            role,
            tutorId,
            sessionVersion,
            historyAccessRevision: historyRev,
          };
          const sameAuthDifferentDisplay = {
            ...base,
            user: { id: userId, name: nameB },
          };
          expect(sessionIdentity(base)).toBe(
            sessionIdentity(sameAuthDifferentDisplay),
          );
          expect(sessionIdentity({ ...base, user: { id: `${userId}_x` } })).not.toBe(
            sessionIdentity(base),
          );
          expect(
            sessionIdentity({ ...base, sessionVersion: sessionVersion + 1 }),
          ).not.toBe(sessionIdentity(base));
          expect(
            sessionIdentity({ ...base, historyAccessRevision: historyRev + 1 }),
          ).not.toBe(sessionIdentity(base));

          const fullBase = {
            ...base,
            suspended: false,
            departed: false,
            observerRevoked: false,
            crewStatus: null as string | null,
            canTranslate: false,
            tuteeMember: false,
            mustChangePassword: false,
            emailVerified: true,
          };
          expect(
            sessionIdentity({ ...fullBase, user: { id: userId, name: nameB } }),
          ).toBe(sessionIdentity(fullBase));
          for (const patch of [
            { suspended: true },
            { departed: true },
            { observerRevoked: true },
            { crewStatus: "ACTIVE" },
            { canTranslate: true },
            { tuteeMember: true },
            { mustChangePassword: true },
            { emailVerified: false },
          ]) {
            expect(sessionIdentity({ ...fullBase, ...patch })).not.toBe(
              sessionIdentity(fullBase),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Clock-independent access-denial latch & read-receipt proof fencing
// ---------------------------------------------------------------------------
describe("5. Clock-independent access-denial latch & read-receipt proof fencing (5cec90d3a, af0e14213, ef3ba67ff)", () => {
  const buildDescriptor = (
    client: QueryClient,
    queryKey: readonly unknown[],
    denialKey: string,
    timestamps?: { dataUpdatedAt?: number; errorUpdatedAt?: number },
  ): SessionAccessQuery => {
    const query = client.getQueryCache().find({ queryKey, exact: true });
    const state = query?.state;
    return {
      denialKey,
      queryKey,
      status: state?.status ?? "pending",
      data: state?.data,
      error: state?.error,
      isSuccess: state?.status === "success",
      isFetching: state?.fetchStatus === "fetching",
      dataUpdatedAt: timestamps?.dataUpdatedAt,
      errorUpdatedAt: timestamps?.errorUpdatedAt,
    };
  };

  it("installSessionReadReceipts is strictly idempotent per QueryClient", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 6 }), (repeatCount) => {
        const client = createTestQueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        try {
          expect(getSessionReadReceipts(client)).toBeUndefined();
          const first = installSessionReadReceipts(client);
          expect(getSessionReadReceipts(client)).toBe(first);
          for (let i = 0; i < repeatCount; i += 1) {
            expect(installSessionReadReceipts(client)).toBe(first);
          }
        } finally {
          client.clear();
        }
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("reconcileSessionAccessDenied is invariant to arbitrary dataUpdatedAt/errorUpdatedAt wall-clock timestamps", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("FORBIDDEN", "UNAUTHORIZED"),
        fc.oneof(fc.double(), fc.constant(Number.NaN)),
        fc.oneof(fc.double(), fc.constant(Number.NaN)),
        fc.oneof(fc.double(), fc.constant(Number.NaN)),
        fc.oneof(fc.double(), fc.constant(Number.NaN)),
        async (code, dataTs1, errTs1, dataTs2, errTs2) => {
          const client = createTestQueryClient({
            defaultOptions: { queries: { retry: false } },
          });
          installSessionReadReceipts(client);
          const queryKey = ["protected", "ts-invariance"] as const;
          try {
            await client
              .fetchQuery({
                queryKey,
                queryFn: async () => {
                  const err = Object.assign(new Error("denied"), {
                    data: { code },
                  });
                  throw err;
                },
              })
              .catch(() => undefined);

            const auth1 = reconcileSessionAccessDenied(
              createSessionAccessAuthority(),
              [
                buildDescriptor(client, queryKey, "slot-1", {
                  dataUpdatedAt: dataTs1,
                  errorUpdatedAt: errTs1,
                }),
              ],
              client,
            );
            const auth2 = reconcileSessionAccessDenied(
              createSessionAccessAuthority(),
              [
                buildDescriptor(client, queryKey, "slot-1", {
                  dataUpdatedAt: dataTs2,
                  errorUpdatedAt: errTs2,
                }),
              ],
              client,
            );
            expect(auth1.denied).toBe(true);
            expect(auth2.denied).toBe(true);
          } finally {
            client.clear();
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("stateful sequence property: latches denials, rejects manual/in-flight/pre-denial recovery, clears on post-denial proof, and resets on client swap", async () => {
    type StepKind =
      | "deny-forbidden"
      | "deny-unauthorized"
      | "manual-set-data"
      | "in-flight-fetch-busy"
      | "pre-denial-inflight-resolve"
      | "fresh-post-denial-fetch"
      | "swap-client";

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<StepKind>(
            "deny-forbidden",
            "deny-unauthorized",
            "manual-set-data",
            "in-flight-fetch-busy",
            "pre-denial-inflight-resolve",
            "fresh-post-denial-fetch",
            "swap-client",
          ),
          { minLength: 1, maxLength: 8 },
        ),
        async (steps) => {
          let client = createTestQueryClient({
            defaultOptions: { queries: { retry: false } },
          });
          installSessionReadReceipts(client);
          const clientsToClear: QueryClient[] = [client];
          let authority = createSessionAccessAuthority();
          let expectedDenied = false;
          let activeKey: readonly unknown[] = ["slot", "main"];
          let seq = 0;

          try {
            for (const step of steps) {
              seq += 1;
              if (step === "deny-forbidden" || step === "deny-unauthorized") {
                const code =
                  step === "deny-forbidden" ? "FORBIDDEN" : "UNAUTHORIZED";
                await client
                  .fetchQuery({
                    queryKey: activeKey,
                    queryFn: async () => {
                      throw Object.assign(new Error(code), { data: { code } });
                    },
                  })
                  .catch(() => undefined);
                expectedDenied = true;
                authority = reconcileSessionAccessDenied(
                  authority,
                  [buildDescriptor(client, activeKey, "slot-main")],
                  client,
                );
                expect(authority.denied).toBe(true);
              } else if (step === "manual-set-data") {
                client.setQueryData(activeKey, { manual: seq });
                authority = reconcileSessionAccessDenied(
                  authority,
                  [buildDescriptor(client, activeKey, "slot-main")],
                  client,
                );
                // Manual setQueryData must never clear a latched denial.
                expect(authority.denied).toBe(expectedDenied);
              } else if (step === "in-flight-fetch-busy") {
                let finish!: (value: { ok: number }) => void;
                const pending = client.fetchQuery({
                  queryKey: activeKey,
                  queryFn: () =>
                    new Promise<{ ok: number }>((resolve) => {
                      finish = resolve;
                    }),
                });
                // While fetchStatus === "fetching", denial must never clear.
                authority = reconcileSessionAccessDenied(
                  authority,
                  [buildDescriptor(client, activeKey, "slot-main")],
                  client,
                );
                expect(authority.denied).toBe(expectedDenied);
                finish({ ok: seq });
                await pending;
                await flushMicrotasks();
                // After this fresh post-denial fetch settles cleanly, reconcile clears denial.
                expectedDenied = false;
                authority = reconcileSessionAccessDenied(
                  authority,
                  [buildDescriptor(client, activeKey, "slot-main")],
                  client,
                );
                expect(authority.denied).toBe(false);
              } else if (step === "pre-denial-inflight-resolve") {
                // Start a fetch on a secondary scope BEFORE a denial, then deny, then let the pre-denial fetch finish.
                const preKey = ["slot", `pre-${seq}`] as const;
                let finishPre!: (value: { pre: number }) => void;
                const preFetch = client.fetchQuery({
                  queryKey: preKey,
                  queryFn: () =>
                    new Promise<{ pre: number }>((resolve) => {
                      finishPre = resolve;
                    }),
                });
                await client
                  .fetchQuery({
                    queryKey: activeKey,
                    queryFn: async () => {
                      throw Object.assign(new Error("FORBIDDEN"), {
                        data: { code: "FORBIDDEN" },
                      });
                    },
                  })
                  .catch(() => undefined);
                expectedDenied = true;
                authority = reconcileSessionAccessDenied(
                  authority,
                  [buildDescriptor(client, activeKey, "slot-main")],
                  client,
                );
                expect(authority.denied).toBe(true);

                // Resolve the pre-denial in-flight fetch and point the same denial slot at it.
                finishPre({ pre: seq });
                await preFetch;
                await flushMicrotasks();
                activeKey = preKey;
                authority = reconcileSessionAccessDenied(
                  authority,
                  [buildDescriptor(client, activeKey, "slot-main")],
                  client,
                );
                // Pre-denial in-flight fetch is fenced and must NEVER clear denial.
                expect(authority.denied).toBe(true);
              } else if (step === "fresh-post-denial-fetch") {
                await client.fetchQuery({
                  queryKey: activeKey,
                  queryFn: async () => ({ fresh: seq }),
                });
                await flushMicrotasks();
                expectedDenied = false;
                authority = reconcileSessionAccessDenied(
                  authority,
                  [buildDescriptor(client, activeKey, "slot-main")],
                  client,
                );
                expect(authority.denied).toBe(false);
              } else {
                // swap-client resets cleanly to a fresh authority for the new QueryClient
                client = createTestQueryClient({
                  defaultOptions: { queries: { retry: false } },
                });
                installSessionReadReceipts(client);
                clientsToClear.push(client);
                activeKey = ["slot", `fresh-${seq}`];
                expectedDenied = false;
                authority = reconcileSessionAccessDenied(
                  authority,
                  [buildDescriptor(client, activeKey, "slot-main")],
                  client,
                );
                expect(authority.denied).toBe(false);
              }
            }
          } finally {
            for (const c of clientsToClear) {
              c.clear();
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("session read receipts prune retired key revisions once evicted and unsubscribed while preserving active removal notifications (#1483)", () => {
    type KeyOp =
      | { kind: "set"; keyIdx: number }
      | { kind: "remove"; keyIdx: number }
      | { kind: "subscribe"; keyIdx: number }
      | { kind: "unsubscribe"; keyIdx: number };

    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("set" as const),
              keyIdx: fc.integer({ min: 0, max: 7 }),
            }),
            fc.record({
              kind: fc.constant("remove" as const),
              keyIdx: fc.integer({ min: 0, max: 7 }),
            }),
            fc.record({
              kind: fc.constant("subscribe" as const),
              keyIdx: fc.integer({ min: 0, max: 7 }),
            }),
            fc.record({
              kind: fc.constant("unsubscribe" as const),
              keyIdx: fc.integer({ min: 0, max: 7 }),
            }),
          ),
          { minLength: 1, maxLength: 50 },
        ),
        (ops: KeyOp[]) => {
          const client = createTestQueryClient({
            defaultOptions: { queries: { retry: false } },
          });
          const ledger = installSessionReadReceipts(client);
          const keys = Array.from({ length: 8 }, (_, i) => [
            "prop-receipt",
            `k-${i}`,
          ] as const);
          const hashes = keys.map(
            (queryKey) =>
              client.defaultQueryOptions({ queryKey }).queryHash,
          );
          const unsubs = new Map<number, Array<() => void>>();

          try {
            let step = 0;
            for (const op of ops) {
              step += 1;
              const queryKey = keys[op.keyIdx]!;
              const hash = hashes[op.keyIdx]!;
              if (op.kind === "set") {
                client.setQueryData(queryKey, { step });
              } else if (op.kind === "remove") {
                const cached = client
                  .getQueryCache()
                  .find({ queryKey, exact: true });
                const subs = unsubs.get(op.keyIdx) ?? [];
                const beforeRev = ledger.getKeyRevision(hash);
                if (cached) {
                  client.getQueryCache().remove(cached);
                  if (subs.length > 0) {
                    expect(ledger.getKeyRevision(hash)).toBeGreaterThan(
                      beforeRev,
                    );
                  }
                }
              } else if (op.kind === "subscribe") {
                const list = unsubs.get(op.keyIdx) ?? [];
                list.push(ledger.subscribeKey(hash, () => undefined));
                unsubs.set(op.keyIdx, list);
              } else {
                const list = unsubs.get(op.keyIdx);
                const stop = list?.pop();
                stop?.();
              }

              // Invariant: any key absent from the cache AND with zero active
              // keyed subscribers must never retain a positive revision entry.
              for (let i = 0; i < keys.length; i += 1) {
                const inCache = !!client.getQueryCache().get(hashes[i]!);
                const activeSubs = (unsubs.get(i)?.length ?? 0) > 0;
                if (!inCache && !activeSubs) {
                  expect(ledger.getKeyRevision(hashes[i]!)).toBe(0);
                }
              }
            }

            // Final cleanup: remove every query and unsubscribe every listener -> all 0.
            for (const list of unsubs.values()) {
              while (list.length > 0) list.pop()?.();
            }
            client.clear();
            for (const hash of hashes) {
              expect(ledger.getKeyRevision(hash)).toBe(0);
            }
          } finally {
            client.clear();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("createSnapshotRefreshOwners releases idle entries and prevents obsolete completions from removing newer owners (#1498)", async () => {
    type OwnerOp =
      | { kind: "run"; snapIdx: number }
      | { kind: "retire"; snapIdx: number }
      | { kind: "finish"; workIdx: number }
      | { kind: "clear" };

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("run" as const),
              snapIdx: fc.integer({ min: 0, max: 5 }),
            }),
            fc.record({
              kind: fc.constant("retire" as const),
              snapIdx: fc.integer({ min: 0, max: 5 }),
            }),
            fc.record({
              kind: fc.constant("finish" as const),
              workIdx: fc.integer({ min: 0, max: 10 }),
            }),
            fc.record({
              kind: fc.constant("clear" as const),
            }),
          ),
          { minLength: 1, maxLength: 35 },
        ),
        async (ops: OwnerOp[]) => {
          const owners = createSnapshotRefreshOwners();
          type PendingStep = {
            snap: string;
            token: symbol;
            resolve: () => void;
          };
          const inflight: PendingStep[] = [];
          const expectedActive = new Map<
            string,
            { token: symbol; queued: boolean }
          >();

          for (const op of ops) {
            if (op.kind === "run") {
              const snap = `snap-${op.snapIdx}`;
              const current = expectedActive.get(snap);
              if (current) {
                current.queued = true;
                void owners.run(snap, async () => undefined);
              } else {
                const token = Symbol(snap);
                expectedActive.set(snap, { token, queued: false });
                void owners.run(snap, async (owner) => {
                  while (owner.queued) {
                    owner.queued = false;
                    await new Promise<void>((resolve) => {
                      inflight.push({ snap, token, resolve });
                    });
                  }
                });
              }
              expect(owners.hasActive(snap)).toBe(true);
            } else if (op.kind === "retire") {
              const snap = `snap-${op.snapIdx}`;
              owners.retire(snap);
              expectedActive.delete(snap);
              expect(owners.hasActive(snap)).toBe(false);
            } else if (op.kind === "clear") {
              owners.clear();
              expectedActive.clear();
              expect(owners.size).toBe(0);
            } else if (inflight.length > 0) {
              const idx = op.workIdx % inflight.length;
              const [step] = inflight.splice(idx, 1);
              const current = expectedActive.get(step!.snap);
              const isCurrent = current?.token === step!.token;
              if (isCurrent) {
                if (current.queued) {
                  // Follow-up loop will run immediately and stay active.
                  current.queued = false;
                } else {
                  expectedActive.delete(step!.snap);
                }
              }
              step!.resolve();
              await flushMicrotasks(4);
              // An obsolete step resolving must NEVER clear a newer owner for the same snap.
              for (const snap of expectedActive.keys()) {
                expect(owners.hasActive(snap)).toBe(true);
              }
            }
            expect(owners.size).toBe(expectedActive.size);
          }

          // Drain all remaining steps; map must return strictly to 0.
          while (inflight.length > 0) {
            const step = inflight.shift()!;
            step.resolve();
            await flushMicrotasks(4);
          }
          expect(owners.size).toBe(0);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ---------------------------------------------------------------------------
// 6. Management, program & landing view-state parsers
// ---------------------------------------------------------------------------
describe("6. Management, program & landing view-state parsers (afa7e33ab, 0aac87fad, f215a5e5f)", () => {
  it("viewMonth accepts only empty string or strict YYYY-MM with year != 0000 and month 01..12", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 9999 }),
        fc.integer({ min: 1, max: 12 }),
        (year, month) => {
          const valid = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
          expect(viewMonth(valid)).toBe(valid);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    expect(viewMonth("")).toBe("");

    fc.assert(
      fc.property(
        fc.oneof(
          fc
            .integer({ min: 1, max: 12 })
            .map((m) => `0000-${String(m).padStart(2, "0")}`),
          fc
            .tuple(
              fc.integer({ min: 1, max: 9999 }),
              fc.oneof(fc.constant(0), fc.integer({ min: 13, max: 99 })),
            )
            .map(
              ([y, m]) =>
                `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`,
            ),
          isoDateKeyArb, // YYYY-MM-DD must be rejected
          fc.constant(null),
          fc.constant(202601),
        ),
        (invalid) => {
          expect(viewMonth(invalid)).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("viewCatalogId downgrades obsolete IDs to empty string and preserves current catalog IDs", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(1, 24), { minLength: 0, maxLength: 10 }),
        safeIdArb(1, 24),
        (catalog, candidate) => {
          const parse = viewCatalogId(catalog);
          const result = parse(candidate);
          expect(result).toBe(catalog.includes(candidate) ? candidate : "");
          expect(parse(result)).toBe(result);
          expect(parse("x".repeat(161))).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("reportViewParser forces maskPii=true for read-only observers and downgrades quarters when disabled", () => {
    const scopeArb = fc.constantFrom(
      "year",
      "S1",
      "S2",
      "Q1",
      "Q2",
      "Q3",
      "Q4",
    );
    const depthArb = fc.constantFrom("summary", "detailed", "full");
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(1, 10), { minLength: 1, maxLength: 5 }),
        safeIdArb(1, 10),
        scopeArb,
        depthArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (years, schoolYear, scope, depth, maskPii, quarters, readOnly) => {
          const parse = reportViewParser(years, quarters, readOnly);
          const parsed = parse({ schoolYear, scope, depth, maskPii });
          expect(parsed).toBeDefined();
          if (!parsed) return;

          if (readOnly) {
            expect(parsed.maskPii).toBe(true);
          } else {
            expect(parsed.maskPii).toBe(maskPii);
          }
          if (!quarters && scope.startsWith("Q")) {
            expect(parsed.scope).toBe("year");
          } else {
            expect(parsed.scope).toBe(scope);
          }
          expect(parsed.schoolYear).toBe(
            years.includes(schoolYear) ? schoolYear : "",
          );
          expect(parse(parsed)).toEqual(parsed);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("crewPanelParser, userDirectoryViewParser, roomSelectionParser, and scheduleFiltersParser are idempotent and enforce domain bounds", () => {
    // crewPanelParser
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom<CrewPanel>(...CREW_PANELS), {
          minLength: 0,
          maxLength: 3,
        }),
        fc.constantFrom<CrewPanel>(...CREW_PANELS),
        (available, panel) => {
          const parse = crewPanelParser(available);
          const result = parse(panel);
          expect(result).toBeDefined();
          if (available.length > 0) {
            expect(available).toContain(result);
            if (available.includes(panel)) {
              expect(result).toBe(panel);
            } else {
              expect(result).toBe(available[0]);
            }
          } else {
            expect(result).toBe("review");
          }
          expect(parse(result)).toBe(result);
          expect(parse("invalid-panel")).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // userDirectoryViewParser idempotence & non-Tutor status clearing
    fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.constantFrom(...USER_VIEW_ROLES), safeIdArb(1, 8)), {
          maxLength: 6,
        }),
        fc.array(fc.constantFrom(...USER_VIEW_ROLES), { maxLength: 4 }),
        fc.array(fc.constantFrom(...USER_VIEW_STATUSES), { maxLength: 4 }),
        fc.array(fc.constantFrom(...USER_VIEW_STATUSES), { maxLength: 4 }),
        fc.array(fc.constantFrom(...USER_VIEW_ACCOUNTS), { maxLength: 4 }),
        fc.array(fc.constantFrom(...USER_VIEW_ACCOUNTS), { maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        fc.string({ maxLength: 30 }),
        (
          roleInclude,
          roleExclude,
          statusInclude,
          statusExclude,
          accountInclude,
          accountExclude,
          showPastTutors,
          showUnverified,
          search,
        ) => {
          const parsed = userDirectoryViewParser({
            roleInclude,
            roleExclude,
            statusInclude,
            statusExclude,
            accountInclude,
            accountExclude,
            showPastTutors,
            showUnverified,
            search,
          });
          expect(parsed).toBeDefined();
          if (!parsed) return;
          expect(userDirectoryViewParser(parsed)).toEqual(parsed);

          const applicable = isTutorStatusApplicable({
            include: parsed.roleInclude,
            exclude: parsed.roleExclude,
          });
          if (!applicable) {
            expect(parsed.statusInclude).toEqual([]);
            expect(parsed.statusExclude).toEqual([]);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // USER_VIEW_STATUSES and userDirectoryViewParser must preserve TRANSFERRED (issue #1189 / #1190)
    expect(USER_VIEW_STATUSES).toContain("TRANSFERRED");
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.string({ maxLength: 20 }),
        (inExclude, showPastTutors, showUnverified, search) => {
          const input = {
            roleInclude: ["TUTOR"],
            roleExclude: [],
            statusInclude: inExclude ? [] : ["TRANSFERRED"],
            statusExclude: inExclude ? ["TRANSFERRED"] : [],
            accountInclude: [],
            accountExclude: [],
            showPastTutors,
            showUnverified,
            search,
          };
          const parsed = userDirectoryViewParser(input);
          expect(parsed).toBeDefined();
          expect(parsed?.statusInclude).toEqual(input.statusInclude);
          expect(parsed?.statusExclude).toEqual(input.statusExclude);
          expect(userDirectoryViewParser(parsed)).toEqual(parsed);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // roomSelectionParser: "default" vs null vs deduplicated array & owner check
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(1, 10), { minLength: 0, maxLength: 8 }),
        safeIdArb(1, 12),
        fc.oneof(
          fc.constant<"default">("default"),
          fc.constant<null>(null),
          fc.array(safeIdArb(1, 10), { maxLength: 10 }),
        ),
        (roomIds, owner, ids) => {
          const parse = roomSelectionParser(roomIds, owner);
          const parsed = parse({ owner, ids });
          expect(parsed).toBeDefined();
          if (!parsed) return;

          if (ids === "default" || ids === null) {
            expect(parsed.ids).toBe(ids);
          } else {
            expect(Array.isArray(parsed.ids)).toBe(true);
            if (Array.isArray(parsed.ids)) {
              expect(new Set(parsed.ids).size).toBe(parsed.ids.length);
              expect(parsed.ids.every((id) => roomIds.includes(id))).toBe(true);
            }
          }
          expect(parse(parsed)).toEqual(parsed);
          expect(parse({ owner: `${owner}_other`, ids })).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // scheduleFiltersParser
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(1, 10), { maxLength: 5 }),
        fc.uniqueArray(safeIdArb(1, 10), { maxLength: 5 }),
        fc.uniqueArray(safeIdArb(1, 10), { maxLength: 5 }),
        fc.constantFrom("", "1", "2", "3", "4", "5", "6", "7"),
        safeIdArb(1, 10),
        safeIdArb(1, 10),
        safeIdArb(1, 10),
        (rooms, slots, intervals, day, room, slot, interval) => {
          const parse = scheduleFiltersParser({ rooms, slots, intervals });
          const parsed = parse({ day, room, slot, interval });
          expect(parsed).toEqual({
            day,
            room: rooms.includes(room) ? room : "",
            slot: slots.includes(slot) ? slot : "",
            interval: intervals.includes(interval) ? interval : "",
          });
          expect(parse(parsed)).toEqual(parsed);
          expect(parse({ day: "8", room, slot, interval })).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ---------------------------------------------------------------------------
// 7. User filters, application filters/sorting & subject display/availability
// ---------------------------------------------------------------------------
describe("7. User filters, application filters/sorting & subject display/availability (f215a5e5f, d6ec417fd, 40ae0b4cd, bdac4e876)", () => {
  const selectionArb = (pool: readonly string[]): fc.Arbitrary<Selection> =>
    fc.record({
      include: fc.array(fc.constantFrom(...pool), { maxLength: 4 }),
      exclude: fc.array(fc.constantFrom(...pool), { maxLength: 4 }),
    });

  const userFiltersArb: fc.Arbitrary<UserFilters> = fc.record({
    role: selectionArb(USER_VIEW_ROLES),
    status: selectionArb(USER_VIEW_STATUSES),
    account: selectionArb(USER_VIEW_ACCOUNTS),
    showPastTutors: fc.boolean(),
    showUnverified: fc.boolean(),
  });

  it("normalizeUserFilters is idempotent, clears non-Tutor statuses, and parseUserFilters is total and normalized", () => {
    fc.assert(
      fc.property(userFiltersArb, (filters) => {
        const normalized = normalizeUserFilters(filters);
        expect(normalizeUserFilters(normalized)).toEqual(normalized);
        if (!isTutorStatusApplicable(filters.role)) {
          expect(normalized.status).toEqual({ include: [], exclude: [] });
        } else {
          expect(normalized.status).toEqual(filters.status);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(fc.option(fc.string(), { nil: null }), (raw) => {
        const parsed = parseUserFilters(raw);
        expect(normalizeUserFilters(parsed)).toEqual(parsed);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("matchesSelection enforces strict exclusion precedence over inclusion", () => {
    fc.assert(
      fc.property(
        fc.option(fc.constantFrom("TUTOR", "ADMIN", "STUDENT", "VIEWER"), {
          nil: null,
        }),
        fc.array(
          fc.constantFrom("TUTOR", "ADMIN", "STUDENT", "VIEWER", "__none__"),
          { maxLength: 4 },
        ),
        fc.array(
          fc.constantFrom("TUTOR", "ADMIN", "STUDENT", "VIEWER", "__none__"),
          { maxLength: 4 },
        ),
        (value, include, exclude) => {
          const normalized = value ?? "__none__";
          // Explicitly add normalized to both include and exclude: exclude must win.
          expect(
            matchesSelection(value, {
              include: [...include, normalized],
              exclude: [...exclude, normalized],
            }),
          ).toBe(false);

          const expected =
            !exclude.includes(normalized) &&
            (include.length === 0 || include.includes(normalized));
          expect(matchesSelection(value, { include, exclude })).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("matchesUserFilters evaluates single-member conjunction with zero cross-sibling leakage and classifies TRANSFERRED tutors as past", () => {
    const memberArb: fc.Arbitrary<UserFilterMember> = fc.record({
      role: fc.constantFrom("TUTOR", "STUDENT", "ADMIN", "VIEWER", null),
      tutorStatus: fc.constantFrom(
        "ACTIVE",
        "PENDING",
        "GRADUATED",
        "ARCHIVED",
        "TRANSFERRED",
        null,
      ),
      account: fc.constantFrom(...USER_VIEW_ACCOUNTS),
      hasTutorHistory: fc.boolean(),
      name: fc.constantFrom("Alice Chen", "Bob Lin", "Carol Wu", "David Park"),
      username: fc.constantFrom("alice", "bob", "carol", "david"),
    });

    fc.assert(
      fc.property(
        fc.array(memberArb, { minLength: 1, maxLength: 4 }),
        userFiltersArb,
        fc.constantFrom("", "alice", "bob", "carol", "zzz"),
        (members, filters, search) => {
          const lead = members[0];
          if (!lead) return;
          const combinedMatches = matchesUserFilters(
            { ...lead, directoryMembers: members },
            filters,
            search,
          );
          const anySingleMatches = members.some((member) =>
            matchesUserFilters(member, filters, search),
          );
          expect(combinedMatches).toBe(anySingleMatches);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // TRANSFERRED tutors: excluded from default views unless otherCurrent or showPastTutors,
    // and included (regardless of hasTutorHistory or showPastTutors) when explicitly filtered
    // by role=["TUTOR"] & status.include=["TRANSFERRED"] (issue #1163 / #1190).
    fc.assert(
      fc.property(
        fc.constantFrom(
          "TUTOR",
          "STUDENT",
          "ADMIN",
          "VIEWER",
          "HEAD",
          "COORDINATOR",
          null,
        ),
        fc.constantFrom(...USER_VIEW_ACCOUNTS),
        fc.constantFrom("ACTIVE", "INACTIVE", null),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          role,
          account,
          crewStatus,
          canTranslate,
          currentTutee,
          hasTutorHistory,
          showPastTutors,
        ) => {
          const member: UserFilterMember = {
            role,
            tutorStatus: "TRANSFERRED",
            account,
            crewStatus,
            canTranslate,
            currentTutee,
            hasTutorHistory,
            name: "Alice Chen",
            username: "alice",
          };
          const otherCurrent =
            ["HEAD", "ADMIN", "COORDINATOR", "VIEWER"].includes(role ?? "") ||
            crewStatus === "ACTIVE" ||
            canTranslate ||
            currentTutee;

          expect(
            matchesUserFilters(member, {
              ...emptyUserFilters(),
              showPastTutors,
            }),
          ).toBe(otherCurrent || showPastTutors);

          expect(
            matchesUserFilters(member, {
              ...emptyUserFilters(),
              role: { include: ["TUTOR"], exclude: [] },
              status: { include: ["TRANSFERRED"], exclude: [] },
              showPastTutors,
            }),
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit cross-sibling anti-leakage check: sibling A has role, sibling B has account/search.
    fc.assert(
      fc.property(safeIdArb(4, 12), safeIdArb(4, 12), (tokenA, tokenB) => {
        fc.pre(tokenA.toLowerCase() !== tokenB.toLowerCase());
        const siblingA: UserFilterMember = {
          role: "TUTOR",
          tutorStatus: "ACTIVE",
          account: "none",
          name: `User ${tokenA}`,
        };
        const siblingB: UserFilterMember = {
          role: "STUDENT",
          tutorStatus: null,
          account: "registered",
          name: `User ${tokenB}`,
        };
        const filters: UserFilters = {
          ...emptyUserFilters(),
          role: { include: ["TUTOR"], exclude: [] },
          account: { include: ["registered"], exclude: [] },
        };
        expect(
          matchesUserFilters(
            { ...siblingA, directoryMembers: [siblingA, siblingB] },
            filters,
            tokenB,
          ),
        ).toBe(false);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("sortApplications is non-mutating, stable, idempotent, and places missing/invalid dates strictly last for both ASC and DESC", () => {
    const appDateArb = fc.oneof(
      boundedDateArb,
      boundedDateArb.map((d) => d.toISOString()),
      fc.constant<Date | string | null>(null),
      fc.constant<Date | string | null>(""),
      fc.constant<Date | string | null>("not-a-valid-date"),
      fc.constant<Date | string | null>(new Date(Number.NaN)),
    );

    const appArb = fc.record({
      id: safeIdArb(1, 10),
      name: fc.constantFrom("Alice", "Bob", "alice", "Charlie", "Bob 2", "Bob 10"),
      createdAt: appDateArb,
      interviewCompletedAt: appDateArb,
    });

    const toValidTimestamp = (
      value: Date | string | null | undefined,
    ): number | null => {
      if (value == null || value === "") return null;
      const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
      return Number.isFinite(parsed) ? parsed : null;
    };

    fc.assert(
      fc.property(
        fc.array(appArb, { maxLength: 15 }),
        fc.constantFrom<ApplicationSort>(...APPLICATION_SORTS),
        (apps, sort) => {
          const snapshot = apps.map((app) => ({ ...app }));
          const sorted = sortApplications(apps, sort, "en");

          // Non-mutation & permutation
          expect(apps).toEqual(snapshot);
          expect(sorted).toHaveLength(apps.length);
          expect(new Set(sorted)).toEqual(new Set(apps));

          // Idempotence
          expect(sortApplications(sorted, sort, "en")).toEqual(sorted);

          if (sort.startsWith("CREATED_") || sort.startsWith("COMPLETED_")) {
            const field = sort.startsWith("COMPLETED_")
              ? "interviewCompletedAt"
              : "createdAt";
            const desc = sort.endsWith("_DESC");
            let seenMissing = false;
            let prevValid: number | null = null;
            for (const item of sorted) {
              const ts = toValidTimestamp(item[field]);
              if (ts === null) {
                seenMissing = true;
              } else {
                // No valid date may appear after a missing/invalid date.
                expect(seenMissing).toBe(false);
                if (prevValid !== null) {
                  if (desc) {
                    expect(ts).toBeLessThanOrEqual(prevValid);
                  } else {
                    expect(ts).toBeGreaterThanOrEqual(prevValid);
                  }
                }
                prevValid = ts;
              }
            }
          }

          // Stability for equal timestamps / both missing
          if (sort === "CREATED_ASC" || sort === "CREATED_DESC") {
            const indexByRef = new Map(apps.map((item, idx) => [item, idx]));
            for (let i = 1; i < sorted.length; i += 1) {
              const prev = sorted[i - 1];
              const curr = sorted[i];
              if (!prev || !curr) continue;
              if (
                toValidTimestamp(prev.createdAt) ===
                toValidTimestamp(curr.createdAt)
              ) {
                expect(indexByRef.get(prev) ?? 0).toBeLessThan(
                  indexByRef.get(curr) ?? 0,
                );
              }
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("matchesApplicationFilters gates identity filter strictly to INITIAL + PENDING/INTERVIEW + boolean identityNeedsReview", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("INITIAL", "QUALIFICATION", "RENEWAL"),
        fc.constantFrom("PENDING", "INTERVIEW", "APPROVED", "REJECTED"),
        fc.option(fc.boolean(), { nil: undefined }),
        fc.constantFrom(...APPLICATION_IDENTITIES),
        fc.constantFrom(...APPLICATION_COMPLETIONS),
        (type, status, identityNeedsReview, identityFilter, completionFilter) => {
          const app = {
            name: "Alice Smith",
            email: "alice@example.edu",
            status,
            type,
            subjectIntents: [{ subjectId: "math" }],
            interviewCompletedAt:
              completionFilter === "COMPLETED" ? "not-a-date" : null,
            identityNeedsReview,
          };

          expect(matchesApplicationFilters(app, emptyApplicationFilters)).toBe(
            true,
          );

          const identityResult = matchesApplicationFilters(app, {
            ...emptyApplicationFilters,
            identity: identityFilter,
          });
          if (identityFilter !== "") {
            const eligible =
              type === "INITIAL" &&
              (status === "PENDING" || status === "INTERVIEW") &&
              typeof identityNeedsReview === "boolean" &&
              identityNeedsReview === (identityFilter === "NEEDS_REVIEW");
            expect(identityResult).toBe(eligible);
          } else {
            expect(identityResult).toBe(true);
          }

          // Invalid interviewCompletedAt must never count as COMPLETED.
          if (completionFilter === "COMPLETED") {
            expect(
              matchesApplicationFilters(app, {
                ...emptyApplicationFilters,
                completion: "COMPLETED",
              }),
            ).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sortTutorSubjectRows enforces strict 4-tier rank order and stability", () => {
    const rankOf = (row: { qualified: boolean; willing: boolean | null }) =>
      !row.qualified
        ? 3
        : row.willing === true
          ? 0
          : row.willing === false
            ? 1
            : 2;

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.integer({ min: 0, max: 1000 }),
            qualified: fc.boolean(),
            willing: fc.constantFrom<boolean | null>(true, false, null),
          }),
          { maxLength: 20 },
        ),
        (rows) => {
          const indexed = rows.map((row, idx) => ({ ...row, origIdx: idx }));
          const sorted = sortTutorSubjectRows(indexed);
          expect(sorted).toHaveLength(indexed.length);
          expect(sortTutorSubjectRows(sorted)).toEqual(sorted);

          for (let i = 1; i < sorted.length; i += 1) {
            const prev = sorted[i - 1];
            const curr = sorted[i];
            if (!prev || !curr) continue;
            const prevRank = rankOf(prev);
            const currRank = rankOf(curr);
            expect(prevRank).toBeLessThanOrEqual(currRank);
            if (prevRank === currRank) {
              expect(prev.origIdx).toBeLessThan(curr.origIdx);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("tutorSubjectRows enforces tutor isolation, unapproved-grant exclusion, self-grant exclusion, and inactive evidence retention", () => {
    const subjectIds = ["sub-a", "sub-b", "sub-c", "sub-d"] as const;
    const subjectArb = fc.tuple(
      ...subjectIds.map((id) =>
        fc.record({
          id: fc.constant(id),
          name: fc.constant(`Name ${id}`),
          active: fc.boolean(),
          groupId: fc.constant<string | null>(null),
          group: fc.constant<{ name: string } | null>(null),
          level: fc.oneof(
            fc.constant<{ name: string; active: boolean } | null>(null),
            fc.boolean().map((active) => ({ name: "L1", active })),
          ),
        }),
      ),
    );

    const qualStatusArb = fc.constantFrom<"PENDING" | "APPROVED" | "REJECTED">(
      "PENDING",
      "APPROVED",
      "REJECTED",
    );

    fc.assert(
      fc.property(
        subjectArb,
        fc.array(
          fc.record({
            tutorId: fc.constantFrom("tutor-1", "tutor-2"),
            subjectId: fc.constantFrom(...subjectIds),
            status: qualStatusArb,
          }),
          { maxLength: 8 },
        ),
        fc.array(
          fc.record({
            tutorId: fc.constantFrom("tutor-1", "tutor-2"),
            sourceSubjectId: fc.constantFrom(...subjectIds),
            subjectId: fc.constantFrom(...subjectIds),
          }),
          { maxLength: 8 },
        ),
        fc.array(
          fc.record({
            tutorId: fc.constantFrom("tutor-1", "tutor-2"),
            subjectId: fc.constantFrom(...subjectIds),
            willing: fc.boolean(),
          }),
          { maxLength: 8 },
        ),
        (subjects, quals, grants, willingRows) => {
          const allRows = tutorSubjectRows(
            "tutor-1",
            subjects,
            quals,
            grants,
            willingRows,
          );
          const isolatedRows = tutorSubjectRows(
            "tutor-1",
            subjects,
            quals.filter((q) => q.tutorId === "tutor-1"),
            grants.filter((g) => g.tutorId === "tutor-1"),
            willingRows.filter((w) => w.tutorId === "tutor-1"),
          );

          // Strict tutor isolation
          expect(allRows).toEqual(isolatedRows);

          const approvedForTutor1 = new Map(
            quals
              .filter((q) => q.tutorId === "tutor-1")
              .map((q) => [q.subjectId, q.status]),
          );

          for (const row of allRows) {
            // Self-grants never appear in inheritedFrom
            expect(row.inheritedFrom).not.toContain(row.name);
            expect(row.inheritedFrom).not.toContain(row.id);

            // Qualified implies at least one grant from an APPROVED source for tutor-1
            const validGrantSources = grants.filter(
              (g) =>
                g.tutorId === "tutor-1" &&
                g.subjectId === row.id &&
                approvedForTutor1.get(g.sourceSubjectId) === "APPROVED",
            );
            expect(row.qualified).toBe(validGrantSources.length > 0);

            // Inactive subjects appear only with evidence
            if (!row.active) {
              expect(
                row.qualification !== null ||
                  row.qualified ||
                  row.willing !== null,
              ).toBe(true);
            }
          }

          // Every active subject is always returned
          const returnedIds = new Set(allRows.map((r) => r.id));
          for (const subject of subjects) {
            const effectivelyActive =
              subject.active && subject.level?.active !== false;
            if (effectivelyActive) {
              expect(returnedIds.has(subject.id)).toBe(true);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ---------------------------------------------------------------------------
// 8. Client & account error localization + tRPC validation summary
// ---------------------------------------------------------------------------
describe("8. Client & account error localization + tRPC validation summary (79be9d756, e1861c066, c55875a73, d9e48ae25)", () => {
  it("errorRecoveryKey prioritizes known tRPC codes over messages, detects case-insensitive network phrases, and falls back generically", () => {
    const networkPhrases = [
      "Failed to fetch",
      "NETWORKERROR when attempting to fetch resource",
      "Load Failed",
      "network request failed: timeout",
      "signal is aborted without reason",
      "The user aborted a request.",
      "The operation was aborted.",
      "Fetch is aborted",
      "AbortError",
    ] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...KNOWN_TRPC_CODES),
        fc.oneof(fc.constantFrom(...networkPhrases), fc.string()),
        (code, message) => {
          const key = errorRecoveryKey({ data: { code }, message });
          expect(key).not.toBe("errorRecovery.network");
          expect(key).not.toBe("errorRecovery.generic");
          expect(
            formatClientError({ data: { code }, message }, (k) => `t:${k}`),
          ).toBe(`t:${key}`);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(...networkPhrases),
        fc.string({ maxLength: 20 }),
        fc.string({ maxLength: 20 }),
        (phrase, prefix, suffix) => {
          expect(
            errorRecoveryKey({ message: `${prefix}${phrase}${suffix}` }),
          ).toBe("errorRecovery.network");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc
          .string({ maxLength: 40 })
          .filter(
            (msg) =>
              !/failed to fetch|networkerror|load failed|network request failed|signal is aborted|aborted without reason|the user aborted a request|operation was aborted|fetch is aborted|aborterror/i.test(
                msg,
              ),
          ),
        (msg) => {
          expect(errorRecoveryKey({ message: msg })).toBe(
            "errorRecovery.generic",
          );
          expect(errorRecoveryKey(null)).toBe("errorRecovery.generic");
          expect(errorRecoveryKey(undefined)).toBe("errorRecovery.generic");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Prototype keys as tRPC error codes must never return Object.prototype methods
    fc.assert(
      fc.property(prototypeKeyArb, (protoCode) => {
        expect(errorRecoveryKey({ data: { code: protoCode } })).toBe(
          "errorRecovery.generic",
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("localizeAccountError & localizeAccountErrorOrFallback are strictly idempotent across all 7 non-English locales (+ regional subtags), safe on prototype keys, and fall back for unmapped English", () => {
    const staticMessages = [
      "Current password is incorrect.",
      "Email delivery is unavailable.",
      "This changed since you loaded it — refresh and try again.",
      "Your account is suspended.",
      "UNAUTHORIZED",
      "FORBIDDEN",
      "NOT_FOUND",
      "Enter a password of 1–1024 characters.",
      "Use at least 8 characters.",
    ] as const;

    const dynamicMessageArb = fc.oneof(
      fc
        .integer({ min: 1, max: 600 })
        .map(
          (minutes) =>
            `Too late to excuse — this meeting is within ${minutes} minutes.`,
        ),
      fc
        .integer({ min: 1, max: 600 })
        .map(
          (minutes) =>
            `Too late to change — this meeting is within ${minutes} minutes.`,
        ),
      safeIdArb(2, 16).map(
        (missing) =>
          `Every student must have every selected subject. Missing assignments: ${missing}`,
      ),
      fc.constant(
        "Please correct the highlighted field: Invalid email address.",
      ),
      fc
        .integer({ min: 1, max: 5 })
        .map(
          (more) =>
            `Please correct the highlighted fields: Required; Invalid URL; ${more} more issue(s).`,
        ),
      fc.constant(
        "Invalid ICU syntax. Check placeholders and plural clauses. Keep the source argument names, value types and rich-text tags. Correct the translation or clear it to use the default. Reject an older incompatible draft and submit a corrected draft.",
      ),
      safeIdArb(2, 12).map(
        (arg) =>
          `Missing: ${arg}. Keep the source argument names, value types and rich-text tags. Correct the translation or clear it to use the default. Reject an older incompatible draft and submit a corrected draft.`,
      ),
    );

    const knownMessageArb = fc.oneof(
      fc.constantFrom(...staticMessages),
      dynamicMessageArb,
    );

    fc.assert(
      fc.property(
        knownMessageArb,
        fc.constantFrom(...REGIONAL_NON_EN_LOCALES),
        safeIdArb(3, 20),
        (message, locale, fallback) => {
          expect(isEnglishErrorLocale(locale)).toBe(false);
          const localized = localizeAccountError(message, locale);
          expect(localized).not.toBe(message);
          expect(isKnownLocalizedAccountError(localized, locale)).toBe(true);
          expect(localizeAccountError(localized, locale)).toBe(localized);

          const viaFallback = localizeAccountErrorOrFallback(
            message,
            locale,
            fallback,
          );
          expect(viaFallback).toBe(localized);
          expect(
            localizeAccountErrorOrFallback(viaFallback, locale, fallback),
          ).toBe(localized);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Prototype keys as message or locale must never crash or leak prototype values
    fc.assert(
      fc.property(
        prototypeKeyArb,
        fc.constantFrom(...NON_EN_LOCALES, "en", "en-US"),
        safeIdArb(3, 16),
        (protoKey, locale, fallback) => {
          expect(localizeAccountError(protoKey, locale)).toBe(protoKey);
          const withFallback = localizeAccountErrorOrFallback(
            protoKey,
            locale,
            fallback,
          );
          if (isEnglishErrorLocale(locale)) {
            expect(withFallback).toBe(protoKey);
          } else {
            expect(withFallback).toBe(fallback);
          }
          expect(
            typeof localizeAccountError(
              "Current password is incorrect.",
              protoKey,
            ),
          ).toBe("string");
          // Prototype keys inside validation summary detail must not match Object.prototype
          // and must not leak unmapped raw text in non-English locales.
          const detailMsg = `Please correct the highlighted field: ${protoKey}.`;
          const localizedDetail = localizeAccountError(detailMsg, locale);
          expect(typeof localizedDetail).toBe("string");
          expect(localizedDetail).not.toContain("function");
          if (isEnglishErrorLocale(locale)) {
            expect(localizedDetail).toContain(protoKey);
          } else {
            expect(localizedDetail).not.toContain(protoKey);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Unmapped English text falls back in non-English locales, preserved in English locales
    fc.assert(
      fc.property(
        safeIdArb(4, 24).map((tok) => `Unmapped raw failure ${tok}`),
        fc.constantFrom(...NON_EN_LOCALES),
        safeIdArb(3, 16),
        (unmapped, nonEnLocale, fallback) => {
          expect(
            localizeAccountErrorOrFallback(unmapped, nonEnLocale, fallback),
          ).toBe(fallback);
          expect(
            localizeAccountErrorOrFallback(unmapped, "en-US", fallback),
          ).toBe(unmapped);
          expect(
            localizeAccountErrorOrFallback("   ", nonEnLocale, fallback),
          ).toBe(fallback);
          expect(
            localizeAccountErrorOrFallback(null, "en", fallback),
          ).toBe(fallback);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("validationSummary deduplicates messages, caps at 3 + overflow suffix, passes through PROFILE_LATIN_NAME_REQUIRED, and never leaks field paths", () => {
    expect(validationSummary(new ZodError([]))).toBe(
      "Please review the submitted values.",
    );
    expect(
      validationSummary(
        new ZodError([
          {
            code: "custom",
            path: ["secretFieldPath"],
            message: "PROFILE_LATIN_NAME_REQUIRED",
          },
        ]),
      ),
    ).toBe("PROFILE_LATIN_NAME_REQUIRED");

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            pathSegment: safeIdArb(6, 12).map((s) => `secretPath_${s}`),
            message: fc.constantFrom(
              "First rule failed",
              "Second rule failed",
              "Third rule failed",
              "Fourth rule failed",
              "Fifth rule failed",
              "",
            ),
          }),
          { minLength: 0, maxLength: 10 },
        ),
        (entries) => {
          const issues: core.$ZodIssue[] = entries.map((entry) => ({
            code: "custom",
            path: [entry.pathSegment],
            message: entry.message,
          }));
          const summary = validationSummary(new ZodError(issues));

          // Never leaks unrelated field paths
          for (const entry of entries) {
            expect(summary).not.toContain(entry.pathSegment);
          }

          // ZodError.flatten() groups field errors by path[0], so compute expected order accordingly.
          const groupedByPath = new Map<string, string[]>();
          for (const entry of entries) {
            const list = groupedByPath.get(entry.pathSegment) ?? [];
            list.push(entry.message);
            groupedByPath.set(entry.pathSegment, list);
          }
          const unique = [
            ...new Set(
              Array.from(groupedByPath.values())
                .flat()
                .filter((msg) => msg.length > 0),
            ),
          ];

          if (unique.length === 0) {
            expect(summary).toBe("Please review the submitted values.");
          } else if (unique.length === 1) {
            expect(summary).toBe(
              `Please correct the highlighted field: ${unique[0]}.`,
            );
          } else if (unique.length <= 3) {
            expect(summary).toBe(
              `Please correct the highlighted fields: ${unique.join("; ")}.`,
            );
          } else {
            expect(summary).toBe(
              `Please correct the highlighted fields: ${unique.slice(0, 3).join("; ")}; ${unique.length - 3} more issue(s).`,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Raw Zod v4 developer validation defaults never leak regex patterns, enum lists, cuid/UUID jargon, or JS types
    fc.assert(
      fc.property(
        fc.constantFrom(
          "Invalid cuid",
          "Invalid UUID",
          "Invalid string: must match pattern /^[a-f0-9]{64}$/",
          'Invalid option: expected one of "HEAD"|"ADMIN"|"VIEWER"',
          "Too small: expected string to have >=1 characters",
          "Too small: expected string to have >=5 characters",
          "Too big: expected string to have <=200 characters",
          "Invalid input: expected int, received number",
          "Invalid input: expected number, received NaN",
          "Invalid input: expected string, received undefined",
          "Invalid ISO datetime",
        ),
        fc.constantFrom(...REGIONAL_NON_EN_LOCALES),
        (rawZodDefault, nonEnLocale) => {
          const summary = validationSummary(
            new ZodError([
              { code: "custom", path: ["internalSecretField"], message: rawZodDefault },
            ]),
          );
          expect(summary).not.toContain("internalSecretField");
          expect(summary).not.toMatch(/cuid|uuid|must match pattern|expected one of|received NaN|received undefined/i);
          const localized = localizeAccountError(summary, nonEnLocale);
          expect(localized).not.toBe(summary);
          expect(localizeAccountError(localized, nonEnLocale)).toBe(localized);
          expect(isKnownLocalizedAccountError(localized, nonEnLocale)).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ---------------------------------------------------------------------------
// 9. Workspace navigation, sortable helper & participant name fallback
// ---------------------------------------------------------------------------
describe("9. Workspace navigation, sortable helper & participant name fallback (3b13a0d83, 3bb5b215b, 2d972c155)", () => {
  const navAccountArb: fc.Arbitrary<WorkspaceNavAccount> = fc.record({
    role: fc.constantFrom(
      "HEAD",
      "ADMIN",
      "COORDINATOR",
      "VIEWER",
      "TUTOR",
      "STUDENT",
      "CREW",
    ),
    suspendedAt: fc.option(boundedDateArb, { nil: null }),
    mergedIntoId: fc.option(safeIdArb(1, 8), { nil: null }),
    recoveryVoidedAt: fc.option(boundedDateArb, { nil: null }),
    crewStatus: fc.constantFrom("ACTIVE", "INACTIVE", null),
    tutorId: fc.option(safeIdArb(1, 8), { nil: null }),
    tutorAccessRevoked: fc.boolean(),
    canTranslate: fc.boolean(),
    schoolDeparture: fc.option(
      fc.record({
        reason: fc.constantFrom("GRADUATED", "TRANSFERRED", null),
        observerRevoked: fc.boolean(),
        tutorDerived: fc.boolean(),
      }),
      { nil: null },
    ),
    tutor: fc.option(
      fc.record({
        status: fc.constantFrom("ACTIVE", "PENDING", "ARCHIVED", "GRADUATED"),
      }),
      { nil: null },
    ),
  });

  it("resolveWorkspaceNavigation enforces suspension/merge/void hiding, currentArea exclusion, unique IDs, crew gating, and VIEWER restrictions", () => {
    fc.assert(
      fc.property(
        navAccountArb,
        fc.boolean(),
        fc.option(fc.constantFrom<WorkspaceArea>(...WORKSPACE_AREAS), {
          nil: null,
        }),
        (account, crewEnabled, currentArea) => {
          const result = resolveWorkspaceNavigation({
            account,
            crewEnabled,
            currentArea,
            labels: NAV_LABELS,
          });
          const ids = result.items.map((item) => item.id);

          // Unique IDs
          expect(new Set(ids).size).toBe(ids.length);

          // Suspended / merged / recovery-voided accounts get empty switcher
          if (
            account.suspendedAt !== null &&
            account.suspendedAt !== undefined ||
            account.mergedIntoId !== null &&
            account.mergedIntoId !== undefined ||
            account.recoveryVoidedAt !== null &&
            account.recoveryVoidedAt !== undefined
          ) {
            expect(result.items).toEqual([]);
            return;
          }

          // currentArea excluded
          if (currentArea !== null) {
            expect(ids).not.toContain(currentArea);
          }

          // crewEnabled: false omits crew
          if (!crewEnabled) {
            expect(ids).not.toContain("crew");
          }

          // VIEWER gets viewer label & never tutee
          if (account.role === "VIEWER") {
            expect(result.managementLabel).toBe(NAV_LABELS.viewer);
            expect(ids).not.toContain("tutee");
          }

          // Revoked tutor access never exposes tutor area
          if (account.tutorAccessRevoked) {
            expect(ids).not.toContain("tutor");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("nextSort cycles none->asc->desc->none on same key and resets to asc on key change; compare is antisymmetric with non-finite numbers last", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 12),
        safeIdArb(1, 12),
        fc.constantFrom<SortDir>("none", "asc", "desc"),
        (k1, k2, dir) => {
          // 3-step cycle on same key
          const s1 = nextSort({ key: k1, dir }, k1);
          const s2 = nextSort(s1, k1);
          const s3 = nextSort(s2, k1);
          expect(s3).toEqual({ key: k1, dir });

          const fromNone = nextSort({ key: k1, dir: "none" }, k1);
          const fromAsc = nextSort(fromNone, k1);
          const fromDesc = nextSort(fromAsc, k1);
          expect([fromNone.dir, fromAsc.dir, fromDesc.dir]).toEqual([
            "asc",
            "desc",
            "none",
          ]);

          // Key change resets to asc
          if (k1 !== k2) {
            expect(nextSort({ key: k1, dir }, k2)).toEqual({
              key: k2,
              dir: "asc",
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const finiteArb = fc.double({
      noNaN: true,
      noDefaultInfinity: true,
      min: -1e9,
      max: 1e9,
    });
    const nonFiniteArb = fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    );

    fc.assert(
      fc.property(finiteArb, finiteArb, nonFiniteArb, nonFiniteArb, (a, b, nf1, nf2) => {
        expect(
          Math.sign(compare(a, b, "en")) + Math.sign(compare(b, a, "en")),
        ).toBe(0);
        expect(compare(a, a, "en")).toBe(0);
        expect(compare(a, nf1, "en")).toBeLessThan(0);
        expect(compare(nf1, a, "en")).toBeGreaterThan(0);
        expect(compare(nf1, nf2, "en")).toBe(0);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(safeIdArb(0, 16), safeIdArb(0, 16), (a, b) => {
        expect(
          Math.sign(compare(a, b, "en")) + Math.sign(compare(b, a, "en")),
        ).toBe(0);
        expect(compare(a, a, "en")).toBe(0);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("participantNameLabel follows strict trimmed name -> username -> unnamed precedence", () => {
    const blankOrNullArb = fc.oneof(
      fc.constant<string | null | undefined>(null),
      fc.constant<string | null | undefined>(undefined),
      fc.constant<string | null | undefined>(""),
      fc.constant<string | null | undefined>("   \t\n "),
    );
    const nonBlankArb = safeIdArb(1, 20).map((s) => ` ${s} `);

    fc.assert(
      fc.property(
        fc.oneof(blankOrNullArb, nonBlankArb),
        fc.oneof(blankOrNullArb, nonBlankArb),
        safeIdArb(1, 16),
        (name, username, unnamed) => {
          const label = participantNameLabel(name, username, unnamed);
          if (name?.trim()) {
            expect(label).toBe(name);
          } else if (username?.trim()) {
            expect(label).toBe(username);
          } else {
            expect(label).toBe(unnamed);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ---------------------------------------------------------------------------
// 10. Pure CI shard sequencer, runtime image comparison & scheduling parity rewriter
// ---------------------------------------------------------------------------
type InventoryEntry = {
  path: string;
  size: number;
  mode: number;
  sha256: string;
};

type CompareRuntimeImagesModule = {
  compareInventories: (
    baseline: readonly InventoryEntry[],
    candidate: readonly InventoryEntry[],
  ) => string[];
  withCommonOperatorPayload: (
    baseline: string,
    candidate: string,
    requiredFiles: Set<string>,
  ) => { source: string; addedFiles: string[] };
  withCommonRuntimeOsUpgrades: (
    baseline: string,
    candidate: string,
  ) => { source: string; normalizedRuntimeOsUpgrade: boolean };
};

const compareRuntimeImagesUrl = pathToFileURL(
  path.resolve(process.cwd(), "scripts/compare-runtime-images.mjs"),
).href;

describe("10. Pure CI shard sequencer, runtime image comparison & scheduling parity rewriter (c38571b12, 70fd5911e, cafb67ca9, 2ecda18ee, 776501e55, de0f612fd, fa0618c9b)", () => {
  let compareImagesMod: CompareRuntimeImagesModule;

  beforeAll(async () => {
    const loaded = (await import(
      /* @vite-ignore */ compareRuntimeImagesUrl
    )) as CompareRuntimeImagesModule;
    compareImagesMod = loaded;
  });

  const durationsMap: Readonly<Record<string, number>> = shardTimings.durationsMs;
  const knownTimingPaths = Object.keys(durationsMap).slice(0, 20);

  const fileWeight = (relPath: string): number => {
    const durationMs = durationsMap[relPath] ?? shardTimings.fallbackMs;
    return (
      Math.ceil(durationMs * shardTimings.executionMultiplier) +
      shardTimings.perFileOverheadMs
    );
  };

  const runShard = async (
    root: string,
    shard: { index: number; count: number } | undefined,
    moduleIds: readonly string[],
  ): Promise<string[]> => {
    const fakeSequencer = {
      ctx: { config: { root, shard } },
    } as unknown as CiShardSequencer;
    const specs = moduleIds.map(
      (moduleId) => ({ moduleId }) as unknown as TestSpecification,
    );
    const result = await CiShardSequencer.prototype.shard.call(
      fakeSequencer,
      specs,
    );
    return result.map((spec) => spec.moduleId);
  };

  it("CiShardSequencer produces an exact disjoint partition, is permutation-deterministic, satisfies LPT load balance, and rejects invalid shard indices", async () => {
    const fakeRoot = path.resolve(process.cwd());
    const relPathArb = fc.oneof(
      fc.constantFrom(...knownTimingPaths),
      safeIdArb(3, 14).map((name) => `src/lib/${name}.test.ts`),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(relPathArb, { minLength: 1, maxLength: 18 }),
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 18,
          maxLength: 18,
        }),
        async (relPaths, shardCount, permKeys) => {
          const moduleIds = relPaths.map((rel) => path.join(fakeRoot, rel));
          const permutedIds = permuteWithKeys(moduleIds, permKeys);

          // Undefined shard passes files through verbatim
          expect(await runShard(fakeRoot, undefined, moduleIds)).toEqual(
            moduleIds,
          );

          const shardResults: string[][] = [];
          const shardWeights: number[] = [];
          for (let index = 1; index <= shardCount; index += 1) {
            const assigned = await runShard(
              fakeRoot,
              { index, count: shardCount },
              moduleIds,
            );
            const assignedPermuted = await runShard(
              fakeRoot,
              { index, count: shardCount },
              permutedIds,
            );
            // Permutation determinism
            expect(assignedPermuted).toEqual(assigned);
            shardResults.push(assigned);

            const weight = assigned.reduce((acc, moduleId) => {
              const rel = path
                .relative(fakeRoot, moduleId)
                .split(path.sep)
                .join("/");
              return acc + fileWeight(rel);
            }, 0);
            shardWeights.push(weight);
          }

          // Exact disjoint partition
          const flattened = shardResults.flat();
          expect(flattened).toHaveLength(moduleIds.length);
          expect(new Set(flattened)).toEqual(new Set(moduleIds));

          // LPT load balance: max(W) - min(W) <= maxSingleWeight
          const maxWeight = Math.max(...shardWeights);
          const minWeight = Math.min(...shardWeights);
          const maxSingleWeight = Math.max(
            ...relPaths.map((rel) => fileWeight(rel)),
          );
          expect(maxWeight - minWeight).toBeLessThanOrEqual(maxSingleWeight);

          // Invalid shard indices throw
          await expect(
            runShard(fakeRoot, { index: 0, count: shardCount }, moduleIds),
          ).rejects.toThrow(`Invalid shard 0/${shardCount}`);
          await expect(
            runShard(
              fakeRoot,
              { index: shardCount + 1, count: shardCount },
              moduleIds,
            ),
          ).rejects.toThrow(`Invalid shard ${shardCount + 1}/${shardCount}`);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("compareInventories is reflexive, symmetric, sorted, and exact", () => {
    const entryArb: fc.Arbitrary<InventoryEntry> = fc.record({
      path: fc.constantFrom(
        "server.js",
        "package.json",
        "scripts/a.ts",
        "scripts/b.ts",
        "messages/en.json",
        "src/lib/x.ts",
      ),
      size: fc.integer({ min: 0, max: 10_000 }),
      mode: fc.constantFrom(0o644, 0o755),
      sha256: safeIdArb(4, 12),
    });

    const uniqueInventoryArb = fc
      .array(entryArb, { maxLength: 6 })
      .map((entries) => {
        const byPath = new Map(entries.map((entry) => [entry.path, entry]));
        return Array.from(byPath.values());
      });

    fc.assert(
      fc.property(uniqueInventoryArb, uniqueInventoryArb, (a, b) => {
        expect(compareImagesMod.compareInventories(a, a)).toEqual([]);
        const ab = compareImagesMod.compareInventories(a, b);
        const ba = compareImagesMod.compareInventories(b, a);
        expect(ab).toEqual(ba);
        expect(ab).toEqual([...ab].sort());
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("withCommonOperatorPayload is CRLF/LF invariant, idempotent, and rejects files outside requiredFiles", () => {
    const operatorFiles = [
      "src/server/alpha.ts",
      "src/server/beta.ts",
      "scripts/tool.mjs",
      "messages/en.json",
      "src/lib/helper.ts",
    ] as const;

    const makeDockerfile = (files: readonly string[], eol: "\n" | "\r\n") =>
      [
        "FROM build AS runtime-files",
        "COPY --from=runtime-deps /app/node_modules /runtime-production/node_modules",
        "RUN node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output",
        ...files.map(
          (file) => `COPY --from=build /app/${file} /runtime-output/app/${file}`,
        ),
        "FROM node:22-alpine AS runner",
        "COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./",
        "ENV NODE_ENV=production",
        "",
      ].join(eol);

    const requiredSet = new Set<string>(operatorFiles);

    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...operatorFiles), { maxLength: 5 }),
        fc.uniqueArray(fc.constantFrom(...operatorFiles), { maxLength: 5 }),
        (baseFiles, candFiles) => {
          const baseLf = makeDockerfile(baseFiles, "\n");
          const candLf = makeDockerfile(candFiles, "\n");
          const baseCrlf = makeDockerfile(baseFiles, "\r\n");
          const candCrlf = makeDockerfile(candFiles, "\r\n");

          const resLf = compareImagesMod.withCommonOperatorPayload(
            baseLf,
            candLf,
            requiredSet,
          );
          const resCrlf = compareImagesMod.withCommonOperatorPayload(
            baseCrlf,
            candCrlf,
            requiredSet,
          );

          // CRLF / LF invariance
          expect(resCrlf).toEqual(resLf);

          // Exact set difference
          const baseSet = new Set(baseFiles);
          const expectedAdded = candFiles
            .filter((file) => !baseSet.has(file))
            .sort();
          expect(resLf.addedFiles).toEqual(expectedAdded);

          // Idempotence
          const second = compareImagesMod.withCommonOperatorPayload(
            resLf.source,
            candLf,
            requiredSet,
          );
          expect(second).toEqual({ source: resLf.source, addedFiles: [] });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Rejects unauthorized addition outside requiredFiles
    const unauthorizedCandidate = makeDockerfile(
      ["src/server/unapproved.ts"],
      "\n",
    );
    expect(() =>
      compareImagesMod.withCommonOperatorPayload(
        makeDockerfile([], "\n"),
        unauthorizedCandidate,
        requiredSet,
      ),
    ).toThrow(/outside the required operator graph/);
  });

  it("withCommonRuntimeOsUpgrades is CRLF/LF invariant, idempotent, scoped to runner, and never leaks extra candidate packages", () => {
    const makeRunnerDockerfile = (
      mode: "pre" | "single-line" | "multi-line" | "separate-layer" | "extra-flag",
      extraPackages: readonly string[],
      eol: "\n" | "\r\n",
    ) => {
      const pkgs = ["openssl", ...extraPackages].join(" ");
      let runLines: string[];
      if (mode === "pre") {
        runLines = [
          `RUN apk add --no-cache ${pkgs} \\`,
          "    && addgroup -S nodejs -g 1001 \\",
          "    && adduser -S nextjs -u 1001 -G nodejs",
        ];
      } else if (mode === "single-line") {
        runLines = [
          `RUN apk upgrade --no-cache && apk add --no-cache ${pkgs} && addgroup -S nodejs -g 1001 && adduser -S nextjs -u 1001 -G nodejs`,
        ];
      } else if (mode === "multi-line") {
        runLines = [
          "RUN apk upgrade --no-cache \\",
          `    && apk add --no-cache ${pkgs} \\`,
          "    && addgroup -S nodejs -g 1001 \\",
          "    && adduser -S nextjs -u 1001 -G nodejs",
        ];
      } else if (mode === "separate-layer") {
        runLines = [
          "RUN apk upgrade --no-cache",
          `RUN apk add --no-cache ${pkgs} && addgroup -S nodejs -g 1001`,
        ];
      } else {
        runLines = [
          `RUN apk upgrade --no-cache --available && apk add --no-cache ${pkgs} && addgroup -S nodejs -g 1001`,
        ];
      }
      return [
        "FROM node:22-alpine AS base",
        "RUN apk add --no-cache libc6-compat openssl",
        "FROM node:22-alpine AS runner",
        "WORKDIR /app",
        ...runLines,
        "COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./",
        "",
      ].join(eol);
    };

    const extraPkgArb = fc.uniqueArray(
      fc.constantFrom("curl", "ca-certificates", "tzdata"),
      { maxLength: 2 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom<"pre" | "single-line" | "multi-line">(
          "pre",
          "single-line",
          "multi-line",
        ),
        fc.constantFrom<
          "pre" | "single-line" | "multi-line" | "separate-layer" | "extra-flag"
        >("pre", "single-line", "multi-line", "separate-layer", "extra-flag"),
        extraPkgArb,
        extraPkgArb,
        (baseMode, candMode, baseExtra, candExtra) => {
          const baseLf = makeRunnerDockerfile(baseMode, baseExtra, "\n");
          const candLf = makeRunnerDockerfile(candMode, candExtra, "\n");
          const baseCrlf = makeRunnerDockerfile(baseMode, baseExtra, "\r\n");
          const candCrlf = makeRunnerDockerfile(candMode, candExtra, "\r\n");

          const resLf = compareImagesMod.withCommonRuntimeOsUpgrades(
            baseLf,
            candLf,
          );
          const resCrlf = compareImagesMod.withCommonRuntimeOsUpgrades(
            baseCrlf,
            candCrlf,
          );

          // CRLF / LF invariance
          expect(resCrlf).toEqual(resLf);

          const shouldNormalize =
            baseMode === "pre" &&
            (candMode === "single-line" || candMode === "multi-line");
          expect(resLf.normalizedRuntimeOsUpgrade).toBe(shouldNormalize);

          // Idempotence
          const second = compareImagesMod.withCommonRuntimeOsUpgrades(
            resLf.source,
            candLf,
          );
          expect(second).toEqual({
            source: resLf.source,
            normalizedRuntimeOsUpgrade: false,
          });

          // Never leaks candidate-only extra packages into normalized baseline
          for (const pkg of candExtra) {
            if (!baseExtra.includes(pkg)) {
              expect(resLf.source).not.toContain(` ${pkg}`);
            }
          }

          // Base stage is never rewritten
          const [baseStage] = resLf.source.split("FROM node:22-alpine AS runner");
          expect(baseStage).not.toContain("apk upgrade");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("createParityAliasRewriter matches the naive longest-first escaped regex oracle, keeps short IDs exact-only, and never rescans replacements", () => {
    const oracleReplace = (
      entries: ReadonlyMap<string, string>,
      value: string,
    ): string => {
      const exact = entries.get(value);
      if (exact) return exact;
      const longIds = [...entries.keys()]
        .filter((id) => id.length >= 8)
        .sort((a, b) => b.length - a.length);
      if (longIds.length === 0) return value;
      const escaped = longIds.map((id) =>
        id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      );
      const pattern = new RegExp(escaped.join("|"), "g");
      return value.replace(pattern, (matched) => entries.get(matched) ?? matched);
    };

    const rawTokenUnit = fc.constantFrom(
      ..."abc123._-+*?^$()[]|".split(""),
    );
    const longIdArb = fc.string({
      unit: rawTokenUnit,
      minLength: 8,
      maxLength: 16,
    });
    const shortIdArb = fc.string({
      unit: rawTokenUnit,
      minLength: 1,
      maxLength: 7,
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(fc.oneof(longIdArb, shortIdArb), {
          minLength: 1,
          maxLength: 8,
        }),
        fc.array(fc.integer({ min: 0, max: 10 }), {
          minLength: 1,
          maxLength: 12,
        }),
        (ids, picks) => {
          const rewriter = createParityAliasRewriter();
          const oracleMap = new Map<string, string>();

          ids.forEach((rawId, idx) => {
            // Embed another raw ID inside an alias to prove no rescanning occurs.
            const nextId = ids[(idx + 1) % ids.length] ?? rawId;
            const alias = `@alias:${idx}:${nextId}`;
            rewriter.add(rawId, alias);
            oracleMap.set(rawId, alias);
          });

          // Exact match for every ID (including short IDs < 8 chars)
          for (const rawId of ids) {
            expect(rewriter.replace(rawId)).toBe(oracleMap.get(rawId));
          }

          // Short IDs must never match as substrings
          for (const rawId of ids.filter((id) => id.length < 8)) {
            const wrapped = `PREFIX_${rawId}_SUFFIX`;
            expect(rewriter.replace(wrapped)).toBe(
              oracleReplace(oracleMap, wrapped),
            );
          }

          // Composite string built from overlapping/adjacent IDs and literals
          const composite = picks
            .map((pick) => {
              const chosen = ids[pick % ids.length];
              return pick % 3 === 0 ? `lit_${pick}` : (chosen ?? "");
            })
            .join("");
          expect(rewriter.replace(composite)).toBe(
            oracleReplace(oracleMap, composite),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit overlapping-prefix longest-match check
    fc.assert(
      fc.property(
        safeIdArb(8, 12),
        safeIdArb(1, 6),
        (base, extension) => {
          const longer = `${base}${extension}`;
          const rewriter = createParityAliasRewriter();
          rewriter.add(base, "@alias:short");
          rewriter.add(longer, "@alias:long");
          expect(rewriter.replace(`x:${longer}:y`)).toBe("x:@alias:long:y");
          expect(rewriter.replace(`x:${base}:y`)).toBe("x:@alias:short:y");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("selectParityCaptureSchema gates native-original strictly to unpaired cold HTTP latency control", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("cold", "warm", "steady"),
        fc.constantFrom("latency", "throughput", "memory"),
        fc.constantFrom("http", "direct", "rpc"),
        fc.boolean(),
        (scenario, mode, transport, compareFlag) => {
          const ctx = { scenario, mode, transport, compare: compareFlag };

          expect(selectParityCaptureSchema(undefined, ctx)).toBe("shared");
          expect(selectParityCaptureSchema("shared", ctx)).toBe("shared");

          const allowedNative =
            scenario === "cold" &&
            mode === "latency" &&
            transport === "http" &&
            !compareFlag;
          if (allowedNative) {
            expect(selectParityCaptureSchema("native-original", ctx)).toBe(
              "native-original",
            );
          } else {
            expect(() =>
              selectParityCaptureSchema("native-original", ctx),
            ).toThrow();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc
          .string()
          .filter((value) => value !== "shared" && value !== "native-original"),
        (unknownSchema) => {
          expect(() =>
            selectParityCaptureSchema(unknownSchema, {
              scenario: "cold",
              mode: "latency",
              transport: "http",
              compare: false,
            }),
          ).toThrow("Unknown parity capture schema");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ---------------------------------------------------------------------------
// 11. Realtime auth-revoke filtering & school calendar accepted-version pruning
// ---------------------------------------------------------------------------
describe("11. Realtime auth-revoke filtering & school calendar accepted-version pruning", () => {
  const safeUserProfileFields = [
    "name",
    "preferredName",
    "legalFirstName",
    "legalLastName",
    "username",
    "email",
    "grade",
    "schoolClass",
    "locale",
    "profileVersion",
    "updatedAt",
  ] as const;

  const authRevokeFields = [
    "role",
    "tutorId",
    "tutorAccessRevoked",
    "tuteeMember",
    "crewStatus",
    "canTranslate",
    "sessionVersion",
    "suspendedAt",
    "mergedIntoId",
    "recoveryVoidedAt",
    "historyAccessRevision",
    "mustChangePassword",
  ] as const;

  it("never emits shbs_auth_revoke for user creates or non-auth profile updates, and always emits when an auth field is touched", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("update", "updateMany", "updateManyAndReturn"),
        fc.uniqueArray(fc.constantFrom(...safeUserProfileFields), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.option(fc.constantFrom(...authRevokeFields), { nil: undefined }),
        (action, profileKeys, maybeAuthKey) => {
          const data: Record<string, unknown> = {};
          for (const key of profileKeys) data[key] = "v";
          if (maybeAuthKey) data[maybeAuthKey] = "changed";

          const entries = notificationsForModelMutation("user", action, [
            { data },
          ]);
          const hasAuthRevoke = entries.some(
            (entry) => entry.channel === "shbs_auth_revoke",
          );
          expect(hasAuthRevoke).toBe(maybeAuthKey !== undefined);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("create", "createMany", "createManyAndReturn"),
        fc.constantFrom(...authRevokeFields),
        (action, authKey) => {
          const entries = notificationsForModelMutation("user", action, [
            { data: { [authKey]: "initial" } },
          ]);
          expect(
            entries.some((entry) => entry.channel === "shbs_auth_revoke"),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("pruneAcceptedCalendarVersions clears queued locks when requested and removes saved locks once live versions advance", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(isoDateKeyArb, { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        (dates, clearQueued) => {
          const initial = new Map<string, "saved" | "queued">();
          const days: { date: string; version: number }[] = [];
          for (let i = 0; i < dates.length; i += 1) {
            const date = dates[i]!;
            const baseVersion = (i % 4) + 1;
            const kind: "saved" | "queued" = i % 2 === 0 ? "saved" : "queued";
            initial.set(`${date}:${baseVersion}`, kind);
            // Advance version on half the dates; keep same version on the other half.
            const liveVersion = i % 3 === 0 ? baseVersion + 1 : baseVersion;
            days.push({ date, version: liveVersion });
          }

          const pruned = pruneAcceptedCalendarVersions(initial, days, clearQueued);
          for (let i = 0; i < dates.length; i += 1) {
            const date = dates[i]!;
            const baseVersion = (i % 4) + 1;
            const key = `${date}:${baseVersion}`;
            const kind = i % 2 === 0 ? "saved" : "queued";
            const advanced = i % 3 === 0;
            const shouldRemain =
              !advanced && !(clearQueued && kind === "queued");
            expect(pruned.has(key)).toBe(shouldRemain);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("parseServerNowMs round-trips finite Date, ISO string, and epoch ms values identically and rejects non-finite inputs (#1006)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 }),
        (ms) => {
          const date = new Date(ms);
          expect(parseServerNowMs(ms)).toBe(ms);
          expect(parseServerNowMs(date)).toBe(ms);
          expect(parseServerNowMs(date.toISOString())).toBe(ms);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    for (const invalid of [
      undefined,
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "",
      "not-a-timestamp",
      new Date(Number.NaN),
    ]) {
      expect(parseServerNowMs(invalid)).toBeUndefined();
    }
  });

  it("resolveSignedInCrewView prefers fresh authoritative decisions over temporary submission receipts and allows eligible expiry reapplication (#1481)", () => {
    const statusArb = fc.constantFrom<SignedInCrewApplicationStatus>(
      "PENDING",
      "ACCEPTED",
      "REJECTED",
    );
    const inviteArb = fc.constantFrom<SignedInCrewInvitationState | null>(
      "AVAILABLE",
      "USED",
      "EXPIRED",
      "UNAVAILABLE",
      null,
    );
    const idArb = fc.stringMatching(/^app-[0-9a-z]{1,8}$/);

    fc.assert(
      fc.property(
        idArb,
        fc.option(idArb, { nil: null }),
        statusArb,
        inviteArb,
        (submittedId, prevId, decidedStatus, inviteState) => {
          // 1. Before the query reflects the submitted application (still seeing null or the prior app),
          //    the temporary receipt keeps the UI in the pending state.
          if (prevId !== submittedId) {
            const staleApp = prevId
              ? { id: prevId, status: decidedStatus, invitationState: inviteState }
              : null;
            expect(
              resolveSignedInCrewView({
                application: staleApp,
                pendingReceipt: {
                  applicationId: submittedId,
                  previousApplicationId: prevId,
                },
              }),
            ).toEqual({ kind: "pending", temporaryReceipt: true });
          }

          // 2. Once the query returns the submitted application, authoritative status wins even if
          //    pendingReceipt has not been cleared yet.
          const freshView = resolveSignedInCrewView({
            application: {
              id: submittedId,
              status: decidedStatus,
              invitationState: inviteState,
            },
            pendingReceipt: {
              applicationId: submittedId,
              previousApplicationId: prevId,
            },
          });
          const noReceiptView = resolveSignedInCrewView({
            application: {
              id: submittedId,
              status: decidedStatus,
              invitationState: inviteState,
            },
            pendingReceipt: null,
          });
          expect(freshView).toEqual(noReceiptView);

          if (decidedStatus === "PENDING") {
            expect(freshView).toEqual({
              kind: "pending",
              temporaryReceipt: false,
            });
          } else if (decidedStatus === "REJECTED") {
            expect(freshView).toEqual({ kind: "form", priorOutcome: "REJECTED" });
          } else if (inviteState === "EXPIRED") {
            expect(freshView).toEqual({ kind: "form", priorOutcome: "EXPIRED" });
          } else {
            expect(freshView).toEqual({
              kind: "accepted",
              invitationState: inviteState ?? "UNAVAILABLE",
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("notification preference sparse drafts commute across concurrent tabs without undoing opt-outs (#1485)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            badgeEnabled: fc.boolean(),
            emailEnabled: fc.boolean(),
            badgeLocked: fc.boolean(),
            emailLocked: fc.boolean(),
          }),
          {
            minLength: notificationCategories.length,
            maxLength: notificationCategories.length,
          },
        ),
        fc.boolean(),
        fc.constantFrom<"en" | "zh">("en", "zh"),
        fc.integer({ min: 0, max: notificationCategories.length - 1 }),
        fc.boolean(),
        (initialRows, initialSecondary, initialLocale, targetIdx, editSecondary) => {
          const baseSnapshot: NotificationPreferencesServerSnapshot = {
            emailEnabled: true,
            emailSecondaryRecipients: initialSecondary,
            emailLocale: initialLocale,
            categories: notificationCategories.map((category, idx) => {
              const cfg = initialRows[idx]!;
              return {
                category,
                badgeEnabled: cfg.badgeLocked ? true : cfg.badgeEnabled,
                emailEnabled: cfg.emailLocked ? true : cfg.emailEnabled,
                badgeAvailable: category !== "reminders",
                emailEditable: !cfg.emailLocked,
                badgeLocked: cfg.badgeLocked,
                emailLocked: cfg.emailLocked,
                permitted: true,
              };
            }),
          };

          const targetRow = baseSnapshot.categories[targetIdx]!;
          const nextLocale = initialLocale === "en" ? "zh" : "en";

          // Tab A edits only emailLocale.
          const draftA = editEmailLocale(baseSnapshot, null, nextLocale);
          const payloadA = buildSetNotificationPreferencesPayload(
            baseSnapshot,
            draftA,
          );
          expect(payloadA.categories).toEqual([]);
          expect(payloadA.emailSecondaryRecipients).toBeUndefined();
          expect(payloadA.emailLocale).toBe(nextLocale);
          expect(payloadA.expectedEmailLocale).toBe(initialLocale);

          // Tab B edits a category channel and/or secondary delivery (never emailLocale).
          let draftB: NotificationPreferencePatchDraft | null = null;
          if (!targetRow.emailLocked) {
            draftB = editNotificationCategoryChannel(
              baseSnapshot,
              draftB,
              targetRow.category,
              "emailEnabled",
              !targetRow.emailEnabled,
            );
          }
          if (editSecondary) {
            draftB = editSecondaryRecipients(
              baseSnapshot,
              draftB,
              !initialSecondary,
            );
          }
          const payloadB = buildSetNotificationPreferencesPayload(
            baseSnapshot,
            draftB,
          );
          expect(payloadB.emailLocale).toBeUndefined();

          // Applying A then B or B then A yields identical final personal state.
          const apply = (
            state: {
              locale: string;
              secondary: boolean;
              emails: Record<string, boolean>;
            },
            payload: ReturnType<typeof buildSetNotificationPreferencesPayload>,
          ) => {
            const emails = { ...state.emails };
            for (const row of payload.categories) {
              if (row.emailEnabled !== undefined) {
                emails[row.category] = row.emailEnabled;
              }
            }
            return {
              locale: payload.emailLocale ?? state.locale,
              secondary: payload.emailSecondaryRecipients ?? state.secondary,
              emails,
            };
          };

          const startState = {
            locale: initialLocale,
            secondary: initialSecondary,
            emails: Object.fromEntries(
              baseSnapshot.categories.map((row) => [
                row.category,
                row.emailEnabled,
              ]),
            ),
          };
          const orderBA = apply(apply(startState, payloadB), payloadA);
          const orderAB = apply(apply(startState, payloadA), payloadB);
          expect(orderBA).toEqual(orderAB);
          expect(orderBA.locale).toBe(nextLocale);
          if (!targetRow.emailLocked) {
            expect(orderBA.emails[targetRow.category]).toBe(
              !targetRow.emailEnabled,
            );
          }
          if (editSecondary) {
            expect(orderBA.secondary).toBe(!initialSecondary);
          }

          // Mid-draft background refetch + toggling back never snaps back to the refetched value.
          if (!targetRow.emailLocked) {
            const toggled = editNotificationCategoryChannel(
              baseSnapshot,
              null,
              targetRow.category,
              "emailEnabled",
              !targetRow.emailEnabled,
            );
            const refetched: NotificationPreferencesServerSnapshot = {
              ...baseSnapshot,
              categories: baseSnapshot.categories.map((row) =>
                row.category === targetRow.category
                  ? { ...row, emailEnabled: !targetRow.emailEnabled }
                  : row,
              ),
            };
            const reEnabled = editNotificationCategoryChannel(
              refetched,
              toggled,
              targetRow.category,
              "emailEnabled",
              targetRow.emailEnabled,
            );
            const displayed = resolveDisplayedNotificationPreferences(
              refetched,
              reEnabled,
            );
            expect(
              displayed.categories.find(
                (row) => row.category === targetRow.category,
              )?.emailEnabled,
            ).toBe(targetRow.emailEnabled);
            const batchCleared = editNotificationCategoryBatch(
              refetched,
              reEnabled,
              refetched.categories.map(({ category, badgeEnabled, emailEnabled }) => ({
                category,
                badgeEnabled,
                emailEnabled,
              })),
            );
            expect(
              buildSetNotificationPreferencesPayload(refetched, batchCleared)
                .categories,
            ).toEqual([]);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

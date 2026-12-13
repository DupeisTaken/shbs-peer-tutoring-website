/**
 * Optional program modules Admin/Head can stage to fit a different program. Effective flags come
 * from the `ProgramFeature` table; a missing row uses the safe defaults below. Their changes
 * are *staged* (`pendingEnabled`) and applied at the next program
 * refresh — see `applyPendingFeatures`. Node runtime only (touches the DB).
 *
 * QUARTER_SYSTEM is a mode, not a disable: enabled = quarters (Q1–Q4), disabled = semesters
 * (S1/S2). AUTO_ASSIGN_ROOMS only skips automatic selection: room readers and reservation
 * validation remain active. Other disabled modules hide their portals and block procedures.
 */
import { TRPCError } from "@trpc/server";

import type { PrismaClient } from "../../../generated/prisma";
import { databaseScope, deferUntilCommit } from "../db-scope";

type Db = Pick<PrismaClient, "programFeature">;

const FEATURES_CACHE_TTL_MS = 30_000;
const FEATURES_CACHE_STATE_KEY = Symbol.for("shbs.server.featuresCacheState");

type FeaturesCacheState = {
  enabled: boolean;
  generation: number;
  cacheByDb: WeakMap<object, { value: Features; expiresAt: number }>;
};

function getFeaturesCacheState(): FeaturesCacheState {
  const g = globalThis as Record<symbol, FeaturesCacheState | undefined>;
  let state = g[FEATURES_CACHE_STATE_KEY];
  if (!state) {
    state = {
      enabled: !process.env.VITEST && process.env.NODE_ENV !== "test",
      generation: 0,
      cacheByDb: new WeakMap(),
    };
    g[FEATURES_CACHE_STATE_KEY] = state;
  }
  return state;
}

/** Clear cached effective features after a refresh applies staged changes. */
export function invalidateFeaturesCache(): void {
  const state = getFeaturesCacheState();
  state.generation += 1;
  state.cacheByDb = new WeakMap();
}

/** Test-only toggle so dedicated cache tests can exercise TTL and invalidation explicitly. */
export function setFeaturesCacheEnabledForTest(enabled: boolean): void {
  const state = getFeaturesCacheState();
  state.enabled = enabled;
  invalidateFeaturesCache();
}

export const FEATURE_KEYS = [
  "CREW",
  "DISCIPLINE",
  "MEETINGS",
  "INTERVIEWS",
  "SERVICE_HOURS",
  "QUARTER_SYSTEM",
  "VIEWER_SIGNUP",
  "EMAIL_2FA",
  "AUTO_ASSIGN_ROOMS",
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export type Features = Record<FeatureKey, boolean>;

/**
 * Defaults only apply to missing settings; saved On/Off choices remain authoritative.
 * Automatic rooms do not backfill bookings. Email 2FA retains individual sign-in opt-in.
 */
export const DEFAULT_FEATURES: Features = {
  CREW: true,
  DISCIPLINE: true,
  MEETINGS: true,
  INTERVIEWS: true,
  SERVICE_HOURS: true,
  QUARTER_SYSTEM: true,
  VIEWER_SIGNUP: true,
  EMAIL_2FA: true,
  AUTO_ASSIGN_ROOMS: true,
};

/** Effective on/off for every module (missing row = its safe default). */
export async function getFeatures(db: Db): Promise<Features> {
  const state = getFeaturesCacheState();
  // Only cache root PrismaClient reads outside an active transaction/scope.
  const cacheable =
    state.enabled && "$connect" in db && !databaseScope.getStore();
  const startedAt = Date.now();
  if (cacheable) {
    const cached = state.cacheByDb.get(db);
    if (cached) {
      if (cached.expiresAt > startedAt) {
        return { ...cached.value };
      }
      state.cacheByDb.delete(db);
    }
  }
  const generation = state.generation;
  const rows = await db.programFeature.findMany({
    select: { key: true, enabled: true },
  });
  const byKey = new Map(rows.map((r) => [r.key, r.enabled]));
  const features = Object.fromEntries(
    FEATURE_KEYS.map((k) => [k, byKey.get(k) ?? DEFAULT_FEATURES[k]]),
  ) as Features;
  const expiresAt = startedAt + FEATURES_CACHE_TTL_MS;
  if (
    cacheable &&
    state.enabled &&
    state.generation === generation &&
    !databaseScope.getStore() &&
    expiresAt > Date.now()
  ) {
    state.cacheByDb.set(db, {
      value: features,
      expiresAt,
    });
    return { ...features };
  }
  return features;
}

/**
 * Refuse a procedure when its optional module is disabled. Use at the top of a module's mutations
 * so an off module is blocked server-side, not merely hidden in the UI (the design rule: gate nav,
 * redirect portals, AND refuse procedures). Reads the effective (applied) flags.
 */
export async function assertFeatureEnabled(
  db: Db,
  key: FeatureKey,
): Promise<void> {
  const features = await getFeatures(db);
  if (!features[key]) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This module is currently turned off.",
    });
  }
}

/**
 * Apply any staged feature changes (pendingEnabled -> enabled) and clear them. Called from the
 * program refresh so toggles take effect at the period boundary. Returns the keys that changed.
 */
export async function applyPendingFeatures(
  db: Pick<PrismaClient, "programFeature">,
): Promise<FeatureKey[]> {
  const pending = await db.programFeature.findMany({
    where: { pendingEnabled: { not: null } },
    select: { key: true, pendingEnabled: true },
  });
  const changed: FeatureKey[] = [];
  for (const row of pending) {
    if (row.pendingEnabled == null) continue;
    await db.programFeature.update({
      where: { key: row.key },
      data: { enabled: row.pendingEnabled, pendingEnabled: null, revision: { increment: 1 } },
    });
    changed.push(row.key);
  }
  if (changed.length > 0) {
    const deferred = deferUntilCommit(async () => {
      invalidateFeaturesCache();
    });
    if (!deferred && "$connect" in db && !databaseScope.getStore()) {
      invalidateFeaturesCache();
    }
  }
  return changed;
}

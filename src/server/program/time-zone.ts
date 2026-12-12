import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import type { DomainDb } from "~/server/transactions";
import { getProgramTimeZone as readProgramTimeZone } from "./time-zone-reader";

const TIME_ZONE_CACHE_TTL_MS = 30_000;
const TIME_ZONE_CACHE_STATE_KEY = Symbol.for("shbs.server.timeZoneCacheState");

type TimeZoneCacheState = {
  enabled: boolean;
  generation: number;
  entry: { value: string; expiresAt: number } | null;
};

function getTimeZoneCacheState(): TimeZoneCacheState {
  const g = globalThis as Record<symbol, TimeZoneCacheState | undefined>;
  let state = g[TIME_ZONE_CACHE_STATE_KEY];
  if (!state) {
    state = {
      enabled: !process.env.VITEST && process.env.NODE_ENV !== "test",
      generation: 0,
      entry: null,
    };
    g[TIME_ZONE_CACHE_STATE_KEY] = state;
  }
  return state;
}

/** Clear cached program time zone immediately after a saved time-zone change. */
export function invalidateProgramTimeZoneCache(): void {
  const state = getTimeZoneCacheState();
  state.generation += 1;
  state.entry = null;
}

/** Test-only toggle so dedicated cache tests can exercise TTL and invalidation explicitly. */
export function setProgramTimeZoneCacheEnabledForTest(enabled: boolean): void {
  const state = getTimeZoneCacheState();
  state.enabled = enabled;
  invalidateProgramTimeZoneCache();
}

/** Web convenience wrapper; database-injected callers use time-zone-reader. */
export async function getProgramTimeZone(
  client: DomainDb = db,
): Promise<string> {
  const state = getTimeZoneCacheState();
  const cacheable =
    state.enabled && client === db && !databaseScope.getStore();
  const startedAt = Date.now();
  if (cacheable && state.entry) {
    if (state.entry.expiresAt > startedAt) {
      return state.entry.value;
    }
    state.entry = null;
  }
  const generation = state.generation;
  const value = await readProgramTimeZone(client);
  const expiresAt = startedAt + TIME_ZONE_CACHE_TTL_MS;
  if (
    cacheable &&
    state.enabled &&
    state.generation === generation &&
    !databaseScope.getStore() &&
    expiresAt > Date.now()
  ) {
    state.entry = { value, expiresAt };
  }
  return value;
}

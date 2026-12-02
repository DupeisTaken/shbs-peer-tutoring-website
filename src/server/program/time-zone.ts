import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import type { DomainDb } from "~/server/transactions";
import { getProgramTimeZone as readProgramTimeZone } from "./time-zone-reader";

const TIME_ZONE_CACHE_TTL_MS = 30_000;
let timeZoneCacheEnabled =
  !process.env.VITEST && process.env.NODE_ENV !== "test";
let cachedTimeZone: { value: string; expiresAt: number } | null = null;

/** Clear cached program time zone immediately after a saved time-zone change. */
export function invalidateProgramTimeZoneCache(): void {
  cachedTimeZone = null;
}

/** Test-only toggle so dedicated cache tests can exercise TTL and invalidation explicitly. */
export function setProgramTimeZoneCacheEnabledForTest(enabled: boolean): void {
  timeZoneCacheEnabled = enabled;
  cachedTimeZone = null;
}

/** Web convenience wrapper; database-injected callers use time-zone-reader. */
export async function getProgramTimeZone(
  client: DomainDb = db,
): Promise<string> {
  const cacheable =
    timeZoneCacheEnabled && client === db && !databaseScope.getStore();
  if (cacheable && cachedTimeZone && cachedTimeZone.expiresAt > Date.now()) {
    return cachedTimeZone.value;
  }
  const value = await readProgramTimeZone(client);
  if (cacheable) {
    cachedTimeZone = { value, expiresAt: Date.now() + TIME_ZONE_CACHE_TTL_MS };
  }
  return value;
}

import * as fc from "fast-check";

/**
 * Shared deterministic arbitraries and helpers for bug-fix property tests.
 * Uses fast-check v4 APIs only.
 */

export const PROP_RUNS = {
  standard: 60,
  fast: 40,
  heavy: 15,
} as const;

export const IANA_TIME_ZONES = [
  "UTC",
  "Asia/Shanghai",
  "America/New_York",
  "Europe/London",
  "Asia/Kolkata",
  "Pacific/Chatham",
  "America/Santiago",
  "America/Sao_Paulo",
] as const;

export const ianaTimeZoneArb: fc.Arbitrary<(typeof IANA_TIME_ZONES)[number]> =
  fc.constantFrom(...IANA_TIME_ZONES);

/** Prototype-pollution probe keys commonly missed by plain object lookups. */
export const PROTOTYPE_KEYS = [
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
] as const;

const PROTOTYPE_KEY_SET = new Set<string>(PROTOTYPE_KEYS);

export const safeIdArb = (minLength = 1, maxLength = 24): fc.Arbitrary<string> =>
  fc
    .string({
      unit: fc.constantFrom(
        ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-".split(
          "",
        ),
      ),
      minLength,
      maxLength,
    })
    .filter((s) => !PROTOTYPE_KEY_SET.has(s));

export const hexStringArb = (length: number): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.constantFrom(..."0123456789abcdef".split("")),
    minLength: length,
    maxLength: length,
  });

/** Generates a valid Gregorian calendar date string `YYYY-MM-DD` in 2020..2035. */
export const isoDateKeyArb: fc.Arbitrary<string> = fc
  .integer({ min: 0, max: 5843 })
  .map((days) => {
    const d = new Date(Date.UTC(2020, 0, 1 + days));
    const y = String(d.getUTCFullYear()).padStart(4, "0");
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  });

/** Generates a valid `YYYY-MM` month key in 2020..2035. */
export const yearMonthArb: fc.Arbitrary<string> = fc
  .tuple(fc.integer({ min: 2020, max: 2035 }), fc.integer({ min: 1, max: 12 }))
  .map(([y, m]) => `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`);

/** Generates a valid school year `"YY-YY"` such as `"25-26"` or `"99-00"`. */
export const schoolYearArb: fc.Arbitrary<string> = fc
  .integer({ min: 0, max: 99 })
  .map(
    (a) =>
      `${String(a).padStart(2, "0")}-${String((a + 1) % 100).padStart(2, "0")}`,
  );

/** Generates a valid Date within [2020-01-01, 2035-12-31] UTC. */
export const boundedDateArb: fc.Arbitrary<Date> = fc.date({
  min: new Date("2020-01-01T00:00:00.000Z"),
  max: new Date("2035-12-31T23:59:59.000Z"),
  noInvalidDate: true,
});

/** Generates a random permutation of an array using Fisher-Yates driven by random keys. */
export function permuteWithKeys<T>(
  items: readonly T[],
  keys: readonly number[],
): T[] {
  return items
    .map((item, idx) => ({ item, key: keys[idx] ?? idx, idx }))
    .sort((a, b) => a.key - b.key || a.idx - b.idx)
    .map((entry) => entry.item);
}

/** Recursively permutes object keys of a JSON value for key-order invariance properties. */
export function reverseObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(reverseObjectKeys);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).reverse();
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      Object.defineProperty(out, k, {
        value: reverseObjectKeys(v),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return value;
}

export const prototypeKeyArb: fc.Arbitrary<(typeof PROTOTYPE_KEYS)[number]> =
  fc.constantFrom(...PROTOTYPE_KEYS);

/** Minimal in-memory Web Storage mock for testing persistence helpers without jsdom. */
export function createMemoryStorage(options?: {
  throwOnSet?: boolean;
}): Storage & { rawMap: Map<string, string> } {
  const rawMap = new Map<string, string>();
  return {
    rawMap,
    get length() {
      return rawMap.size;
    },
    clear() {
      rawMap.clear();
    },
    getItem(key: string) {
      return rawMap.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(rawMap.keys())[index] ?? null;
    },
    removeItem(key: string) {
      rawMap.delete(key);
    },
    setItem(key: string, value: string) {
      if (options?.throwOnSet) {
        throw new Error("QuotaExceededError");
      }
      rawMap.set(key, value);
    },
  };
}

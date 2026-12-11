import { QueryClient, type QueryClientConfig } from "@tanstack/react-query";

/**
 * Creates a deterministic React Query client for jsdom tests:
 * - disables query/mutation retries (avoids production backoff timers),
 * - sets `gcTime: Infinity` (skips scheduling 5-minute background GC timers
 *   without prematurely evicting inactive cache entries during cache tests).
 */
export function createTestQueryClient(overrides?: QueryClientConfig) {
  return new QueryClient({
    ...overrides,
    defaultOptions: {
      ...overrides?.defaultOptions,
      queries: {
        retry: false,
        gcTime: Infinity,
        ...overrides?.defaultOptions?.queries,
      },
      mutations: {
        retry: false,
        gcTime: Infinity,
        ...overrides?.defaultOptions?.mutations,
      },
    },
  });
}

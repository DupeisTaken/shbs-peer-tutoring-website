import type { AnyTRPCProcedure } from "@trpc/server";
import { databaseScope } from "~/server/db-scope";

export type RegisteredAppRouter = {
  _def: {
    procedures: Record<string, AnyTRPCProcedure>;
  };
};

type RegisteredCallerFactory = (ctx: never) => unknown;

interface AppRouterDispatch {
  appRouter: RegisteredAppRouter;
  createCaller: RegisteredCallerFactory;
}

export class AppRouterDispatchNotRegisteredError extends Error {
  constructor() {
    super(
      "AppRouter dispatch is not registered. Import ~/server/api/root or call registerAppRouterDispatch() in isolated tests.",
    );
    this.name = "AppRouterDispatchNotRegisteredError";
  }
}

const APP_ROUTER_DISPATCH_BY_SCOPE_SYMBOL = Symbol.for(
  "shbs.appRouterDispatchByScope",
);
const APP_ROUTER_SCHEMA_REGISTRY_SYMBOL = Symbol.for(
  "shbs.appRouterSchemaRegistry",
);

type GlobalWithDispatch = typeof globalThis & {
  [APP_ROUTER_DISPATCH_BY_SCOPE_SYMBOL]?: WeakMap<object, AppRouterDispatch>;
  [APP_ROUTER_SCHEMA_REGISTRY_SYMBOL]?: RegisteredAppRouter | null;
};

function getDispatchRegistry(): WeakMap<object, AppRouterDispatch> {
  const globalStore = globalThis as GlobalWithDispatch;
  globalStore[APP_ROUTER_DISPATCH_BY_SCOPE_SYMBOL] ??= new WeakMap<
    object,
    AppRouterDispatch
  >();
  return globalStore[APP_ROUTER_DISPATCH_BY_SCOPE_SYMBOL];
}

function readSchemaRegistry(): RegisteredAppRouter | null {
  return (
    (globalThis as GlobalWithDispatch)[APP_ROUTER_SCHEMA_REGISTRY_SYMBOL] ?? null
  );
}

/**
 * Register the root tRPC router and caller factory at module load so domain
 * services can validate schemas and dispatch replays without importing `root.ts`.
 *
 * Caller dispatch is keyed by the originating bundle's `databaseScope` object so
 * separately bundled Next.js server chunks (which may each own distinct
 * `AsyncLocalStorage` instances in `db-scope.ts`) never overwrite or hijack one
 * another's transaction, approval, audit, or after-commit scopes.
 */
export function registerAppRouterDispatch(
  dispatch: AppRouterDispatch,
  scopeKey: object = databaseScope,
): void {
  getDispatchRegistry().set(scopeKey, dispatch);
  (globalThis as GlobalWithDispatch)[APP_ROUTER_SCHEMA_REGISTRY_SYMBOL] =
    dispatch.appRouter;
}

export function isAppRouterDispatchRegistered(
  scopeKey: object = databaseScope,
): boolean {
  return getDispatchRegistry().has(scopeKey);
}

/**
 * Read the registered router definition for static Zod input schema parsing.
 * Pure schema lookup does not access `AsyncLocalStorage`, so cross-bundle schema
 * lookup safely falls back to the latest registered router definition.
 */
export function getRegisteredAppRouter(
  scopeKey: object = databaseScope,
): RegisteredAppRouter {
  const appRouter =
    getDispatchRegistry().get(scopeKey)?.appRouter ?? readSchemaRegistry();
  if (!appRouter) {
    throw new AppRouterDispatchNotRegisteredError();
  }
  return appRouter;
}

/**
 * Create a server-side caller bound strictly to `scopeKey` (defaulting to the
 * caller's `databaseScope`). Never falls back to another bundle's caller, so
 * replayed mutations always share the active transaction, approval, audit, and
 * after-commit `AsyncLocalStorage` instances.
 */
export function createRegisteredCaller<
  TCtx,
  TCaller = Record<string, Record<string, (value: unknown) => Promise<unknown>>>,
>(ctx: TCtx, scopeKey: object = databaseScope): TCaller {
  const registeredDispatch = getDispatchRegistry().get(scopeKey);
  if (!registeredDispatch) {
    throw new AppRouterDispatchNotRegisteredError();
  }
  return registeredDispatch.createCaller(ctx as never) as TCaller;
}

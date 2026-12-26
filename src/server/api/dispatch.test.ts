import { describe, expect, it, vi } from "vitest";
import type * as DbScopeModule from "~/server/db-scope";
import type * as DispatchModule from "./dispatch";
import type { RegisteredAppRouter } from "./dispatch";
import type { TransactionDb } from "~/server/transactions";

async function loadIsolatedBundle(): Promise<{
  dbScope: typeof DbScopeModule;
  dispatch: typeof DispatchModule;
}> {
  vi.resetModules();
  const [dbScope, dispatch] = await Promise.all([
    import("~/server/db-scope"),
    import("./dispatch"),
  ]);
  return { dbScope, dispatch };
}

describe("appRouter dispatch scope isolation across Next.js server bundles", () => {
  it("preserves transaction, approval, audit, and after-commit scopes when a second bundle registers its own router", async () => {
    const bundleA = await loadIsolatedBundle();
    const bundleB = await loadIsolatedBundle();

    // Confirm Vitest loaded genuinely separate AsyncLocalStorage instances,
    // matching separate Next.js route and SSR server bundles in production.
    expect(bundleA.dbScope.databaseScope).not.toBe(
      bundleB.dbScope.databaseScope,
    );
    expect(bundleA.dbScope.approvalScope).not.toBe(
      bundleB.dbScope.approvalScope,
    );
    expect(bundleA.dbScope.auditActorScope).not.toBe(
      bundleB.dbScope.auditActorScope,
    );
    expect(bundleA.dbScope.afterCommitScope).not.toBe(
      bundleB.dbScope.afterCommitScope,
    );

    const observed: Array<{
      bundle: "A" | "B";
      tx: unknown;
      approvalId: string | undefined;
      auditActor: unknown;
      deferredScheduled: boolean;
    }> = [];

    const makeRouter = (tag: "A" | "B") =>
      ({
        _def: {
          procedures: {
            [`bundle.${tag}`]: { _def: { type: "mutation", inputs: [] } },
          },
        },
      }) as unknown as RegisteredAppRouter;

    const routerA = makeRouter("A");
    const routerB = makeRouter("B");

    bundleA.dispatch.registerAppRouterDispatch(
      {
        appRouter: routerA,
        createCaller: () => ({
          admin: {
            replay: async () => {
              const deferredScheduled = bundleA.dbScope.deferUntilCommit(
                async () => undefined,
              );
              observed.push({
                bundle: "A",
                tx: bundleA.dbScope.databaseScope.getStore(),
                approvalId: bundleA.dbScope.approvalScope.getStore(),
                auditActor: bundleA.dbScope.auditActorScope.getStore(),
                deferredScheduled,
              });
            },
          },
        }),
      },
      bundleA.dbScope.databaseScope,
    );

    // Register Bundle B AFTER Bundle A — this must NOT hijack Bundle A's caller.
    bundleB.dispatch.registerAppRouterDispatch(
      {
        appRouter: routerB,
        createCaller: () => ({
          admin: {
            replay: async () => {
              const deferredScheduled = bundleB.dbScope.deferUntilCommit(
                async () => undefined,
              );
              observed.push({
                bundle: "B",
                tx: bundleB.dbScope.databaseScope.getStore(),
                approvalId: bundleB.dbScope.approvalScope.getStore(),
                auditActor: bundleB.dbScope.auditActorScope.getStore(),
                deferredScheduled,
              });
            },
          },
        }),
      },
      bundleB.dbScope.databaseScope,
    );

    const txA = { tag: "tx-A" } as unknown as TransactionDb;
    const actorA = { id: "reviewer-a", name: "Reviewer A", role: "HEAD" };
    const afterCommitA = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: async () => undefined,
    };

    await bundleA.dbScope.databaseScope.run(txA, () =>
      bundleA.dbScope.approvalScope.run("approval-a", () =>
        bundleA.dbScope.auditActorScope.run(actorA, () =>
          bundleA.dbScope.afterCommitScope.run(afterCommitA, async () => {
            const callerA = bundleA.dispatch.createRegisteredCaller<
              Record<string, never>,
              { admin: { replay: () => Promise<void> } }
            >({}, bundleA.dbScope.databaseScope);
            await callerA.admin.replay();
          }),
        ),
      ),
    );

    expect(observed).toHaveLength(1);
    expect(observed[0]).toEqual({
      bundle: "A",
      tx: txA,
      approvalId: "approval-a",
      auditActor: actorA,
      deferredScheduled: true,
    });
    expect(afterCommitA.effects).toHaveLength(1);

    // Bundle B remains independently bound to its own scopes.
    const txB = { tag: "tx-B" } as unknown as TransactionDb;
    const actorB = { id: "reviewer-b", name: "Reviewer B", role: "ADMIN" };
    const afterCommitB = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: async () => undefined,
    };

    await bundleB.dbScope.databaseScope.run(txB, () =>
      bundleB.dbScope.approvalScope.run("approval-b", () =>
        bundleB.dbScope.auditActorScope.run(actorB, () =>
          bundleB.dbScope.afterCommitScope.run(afterCommitB, async () => {
            const callerB = bundleB.dispatch.createRegisteredCaller<
              Record<string, never>,
              { admin: { replay: () => Promise<void> } }
            >({}, bundleB.dbScope.databaseScope);
            await callerB.admin.replay();
          }),
        ),
      ),
    );

    expect(observed).toHaveLength(2);
    expect(observed[1]).toEqual({
      bundle: "B",
      tx: txB,
      approvalId: "approval-b",
      auditActor: actorB,
      deferredScheduled: true,
    });
    expect(afterCommitB.effects).toHaveLength(1);

    // An unregistered scope fails closed on createRegisteredCaller rather than
    // silently crossing into another bundle's AsyncLocalStorage, while static
    // schema lookup still resolves cleanly.
    const unregisteredScope = {};
    expect(() =>
      bundleA.dispatch.createRegisteredCaller({}, unregisteredScope),
    ).toThrow(bundleA.dispatch.AppRouterDispatchNotRegisteredError);
    expect(
      bundleA.dispatch.getRegisteredAppRouter(unregisteredScope),
    ).toBeDefined();
  });
});

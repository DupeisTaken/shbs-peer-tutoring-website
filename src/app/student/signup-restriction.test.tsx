/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createSnapshotRefreshOwners,
  StudentSignupAction,
  StudentSignupRestrictionFeedback,
  StudentSignupRestrictionProvider,
  useStudentSignupRestriction,
} from "./signup-restriction";
import { createTestQueryClient } from "~/test/query-client";

const mocks = vi.hoisted(() => ({ read: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("~/trpc/react", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    api: {
      studentWorkflow: {
        signupRestriction: {
          _def: () => ({ path: ["studentWorkflow", "signupRestriction"] }),
          useQuery(input: unknown, options: object) {
            return useQuery({
              queryKey: [
                ["studentWorkflow", "signupRestriction"],
                { input, type: "query" },
              ],
              queryFn: () =>
                mocks.read(input) as Promise<{
                  intakeTermId: string | null;
                  blocked: boolean;
                  canOpenWorkspace: boolean;
                }>,
              ...options,
            });
          },
        },
      },
    },
  };
});
let client: QueryClient;
const initial = (blocked = false, intakeTermId = "current") => ({
  blocked,
  intakeTermId,
  canOpenWorkspace: true,
});
const snapshot = "a0000000-0000-4000-8000-000000000001";
const nextSnapshot = "a0000000-0000-4000-8000-000000000002";
function Consumer() {
  const state = useStudentSignupRestriction()!;
  return (
    <>
      <input
        aria-label="Retained request draft"
        defaultValue="Retained reason"
      />
      <button onClick={() => void state.refreshAfterSourceRead()}>
        Refresh requests
      </button>
      {state.blocked ? (
        <p>Restricted period</p>
      ) : state.ready ? (
        <p>Eligible period</p>
      ) : null}
    </>
  );
}
const view = (blocked = false, key = snapshot, term = "current") => (
  <QueryClientProvider client={client}>
    <StudentSignupRestrictionProvider
      initialRestriction={initial(blocked, term)}
      snapshotKey={key}
    >
      <StudentSignupAction initiallyBlocked={blocked} departed={false} />
      <StudentSignupRestrictionFeedback />
      <Consumer />
    </StudentSignupRestrictionProvider>
  </QueryClientProvider>
);
beforeEach(() => {
  vi.clearAllMocks();
  client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  mocks.read.mockResolvedValue(initial());
});
afterEach(() => {
  cleanup();
  client.clear();
});

it("seeds one shared read without another initial fetch and refreshes both consumers", async () => {
  render(view());
  expect(mocks.read).not.toHaveBeenCalled();
  expect(screen.getByRole("link", { name: "requestTutor" })).toBeTruthy();
  mocks.read.mockResolvedValue(initial(true));
  fireEvent.click(screen.getByRole("button", { name: "Refresh requests" }));
  await screen.findByText("Restricted period");
  expect(screen.queryByRole("link", { name: "requestTutor" })).toBeNull();
  expect(mocks.read).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "keeps a newer server snapshot authoritative over the older %s cache",
  (oldBlocked) => {
    client.setQueryData(
      [
        ["studentWorkflow", "signupRestriction"],
        {
          input: { displayedTermId: "current", snapshotKey: snapshot },
          type: "query",
        },
      ],
      initial(oldBlocked),
    );
    const mounted = render(view(!oldBlocked, nextSnapshot));
    expect(!!screen.queryByRole("link", { name: "requestTutor" })).toBe(
      oldBlocked,
    );
    const draft = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Retained request draft",
    });
    fireEvent.change(draft, { target: { value: "Changed reason" } });
    mounted.rerender(view(oldBlocked, "a0000000-0000-4000-8000-000000000003"));
    expect(!!screen.queryByRole("link", { name: "requestTutor" })).toBe(
      !oldBlocked,
    );
    expect(screen.getByDisplayValue("Changed reason")).toBe(draft);
    expect(mocks.read).not.toHaveBeenCalled();
  },
);

it("follows an older in-flight read with a read after refreshed source rows", async () => {
  let finish!: (value: ReturnType<typeof initial>) => void;
  mocks.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(view());
  let older!: Promise<void>;
  act(() => {
    older = client.refetchQueries({
      queryKey: [["studentWorkflow", "signupRestriction"]],
    });
  });
  await waitFor(() => expect(mocks.read).toHaveBeenCalledOnce());
  mocks.read.mockResolvedValue(initial(true));
  fireEvent.click(screen.getByRole("button", { name: "Refresh requests" }));
  expect(screen.queryByRole("link", { name: "requestTutor" })).toBeNull();
  await act(async () => {
    finish(initial());
    await older;
  });
  await screen.findByText("Restricted period");
  expect(mocks.read).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("link", { name: "requestTutor" })).toBeNull();
});

it.each([false, true])(
  "retains mounted panels and the independently known SSR block (%s) on read error",
  async (blocked) => {
    render(view(blocked));
    const draft = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Retained request draft",
    });
    mocks.read.mockRejectedValueOnce(
      new Error("Synthetic restriction unavailable"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh requests" }));
    await screen.findByText("refreshFailed");
    expect(screen.queryByRole("link", { name: "requestTutor" })).toBeNull();
    expect(!!screen.queryByText("Restricted period")).toBe(blocked);
    expect(screen.getByDisplayValue("Retained reason")).toBe(draft);
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await screen.findByText("Eligible period");
    expect(screen.getByRole("link", { name: "requestTutor" })).toBeTruthy();
  },
);

it("holds signup entries during an actual rollover and refreshes the route only once", async () => {
  const mounted = render(view());
  mocks.read.mockResolvedValue(initial(false, "next"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh requests" }));
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
  expect(screen.queryByRole("link", { name: "requestTutor" })).toBeNull();
  mounted.rerender(view(false, nextSnapshot, "next"));
  expect(screen.getByRole("link", { name: "requestTutor" })).toBeTruthy();
  expect(mocks.refresh).toHaveBeenCalledOnce();
});

it("releases idle refresh owners across repeated same-term snapshots without retaining retired keys (#1498)", async () => {
  const inserted = new Set<string>();
  const deleted = new Set<string>();
  const origSet = Reflect.get(Map.prototype, "set") as (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ) => Map<unknown, unknown>;
  const origDelete = Reflect.get(Map.prototype, "delete") as (
    this: Map<unknown, unknown>,
    key: unknown,
  ) => boolean;
  const setSpy = vi
    .spyOn(Map.prototype, "set")
    .mockImplementation(function (this: Map<unknown, unknown>, k, v) {
      if (typeof k === "string" && k.startsWith("snap-repeat-")) {
        inserted.add(k);
      }
      return origSet.call(this, k, v);
    });
  const deleteSpy = vi
    .spyOn(Map.prototype, "delete")
    .mockImplementation(function (this: Map<unknown, unknown>, k) {
      if (typeof k === "string" && k.startsWith("snap-repeat-")) {
        deleted.add(k);
      }
      return origDelete.call(this, k);
    });

  try {
    const mounted = render(view(false, "snap-repeat-0"));
    for (let i = 0; i < 25; i += 1) {
      const key = `snap-repeat-${i}`;
      if (i > 0) mounted.rerender(view(false, key));
      fireEvent.click(screen.getByRole("button", { name: "Refresh requests" }));
      await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(i + 1));
      await waitFor(() =>
        expect(screen.getByRole("link", { name: "requestTutor" })).toBeTruthy(),
      );
    }
    expect(inserted.size).toBe(25);
    expect(deleted).toEqual(inserted);
  } finally {
    setSpy.mockRestore();
    deleteSpy.mockRestore();
  }
});

it("coalesces overlapping refreshes on the same snapshot, isolates mid-flight snapshot switches, and cleans up on unmount (#1498)", async () => {
  let resolveFirst!: (value: ReturnType<typeof initial>) => void;
  let resolveSecond!: (value: ReturnType<typeof initial>) => void;
  mocks.read
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
    );

  const mounted = render(view(false, snapshot));
  const refreshBtn = screen.getByRole("button", { name: "Refresh requests" });

  // Trigger two overlapping refreshes for the same snapshot -> coalesced into one in-flight + one follow-up.
  fireEvent.click(refreshBtn);
  fireEvent.click(refreshBtn);
  await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));

  await act(async () => {
    resolveFirst(initial(false));
  });
  await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));

  await act(async () => {
    resolveSecond(initial(true));
  });
  await screen.findByText("Restricted period");
  expect(mocks.read).toHaveBeenCalledTimes(2);

  // Switching snapshots while S1 has a queued follow-up retires S1 without
  // issuing S1's follow-up or clearing S2's active checking state.
  let resolveS1!: (value: ReturnType<typeof initial>) => void;
  let resolveS2!: (value: ReturnType<typeof initial>) => void;
  mocks.read
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveS1 = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveS2 = resolve;
        }),
    );
  fireEvent.click(refreshBtn);
  fireEvent.click(refreshBtn);
  await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(3));
  mounted.rerender(view(false, nextSnapshot));
  fireEvent.click(refreshBtn);
  await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(4));
  expect(screen.queryByRole("link", { name: "requestTutor" })).toBeNull();

  await act(async () => {
    resolveS1(initial(false));
  });
  // S1's settlement must neither run a queued follow-up for S1 nor prematurely clear S2's checking state.
  expect(mocks.read).toHaveBeenCalledTimes(4);
  expect(screen.queryByRole("link", { name: "requestTutor" })).toBeNull();

  await act(async () => {
    resolveS2(initial(false));
  });
  await waitFor(() =>
    expect(screen.getByRole("link", { name: "requestTutor" })).toBeTruthy(),
  );
  expect(mocks.read).toHaveBeenCalledTimes(4);

  // Unmount while another refresh is in-flight does not throw or trigger follow-up reads.
  let resolveOnUnmount!: (value: ReturnType<typeof initial>) => void;
  mocks.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOnUnmount = resolve;
      }),
  );
  fireEvent.click(refreshBtn);
  fireEvent.click(refreshBtn);
  await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(5));
  mounted.unmount();
  await act(async () => {
    resolveOnUnmount(initial(false));
  });
  expect(mocks.read).toHaveBeenCalledTimes(5);
});

it("guards createSnapshotRefreshOwners against obsolete completions, sync re-entrancy, and sync throws (#1498)", async () => {
  const owners = createSnapshotRefreshOwners();
  let finishObsolete!: () => void;
  let finishNewer!: () => void;
  const settledCalls: Array<{ tag: string; hasActive: boolean }> = [];

  // Start first owner for S1, then retire S1 (e.g. snapshot switch S1 -> S2) while in-flight.
  const obsoleteWork = owners.run(
    "snap-1",
    async () =>
      new Promise<void>((resolve) => {
        finishObsolete = resolve;
      }),
    (hasActive) => settledCalls.push({ tag: "obsolete", hasActive }),
  );
  expect(owners.size).toBe(1);
  expect(owners.hasActive("snap-1")).toBe(true);

  owners.retire("snap-1");
  expect(owners.size).toBe(0);
  expect(owners.hasActive("snap-1")).toBe(false);

  // Re-enter S1 and start a newer owner before the obsolete one finishes.
  const newerWork = owners.run(
    "snap-1",
    async () =>
      new Promise<void>((resolve) => {
        finishNewer = resolve;
      }),
    (hasActive) => settledCalls.push({ tag: "newer", hasActive }),
  );
  // Overlapping call coalesces onto the newer owner.
  const coalesced = owners.run("snap-1", async () => undefined);
  expect(coalesced).toBe(newerWork);
  expect(owners.size).toBe(1);

  // Obsolete completion settles first -> must NOT remove the newer owner or report inactive!
  finishObsolete();
  await obsoleteWork;
  expect(owners.size).toBe(1);
  expect(owners.hasActive("snap-1")).toBe(true);
  expect(settledCalls).toEqual([{ tag: "obsolete", hasActive: true }]);

  // Newer completion settles -> releases the entry and reports inactive.
  finishNewer();
  await newerWork;
  expect(owners.size).toBe(0);
  expect(owners.hasActive("snap-1")).toBe(false);
  expect(settledCalls).toEqual([
    { tag: "obsolete", hasActive: true },
    { tag: "newer", hasActive: false },
  ]);

  // Synchronous re-entrancy inside execute coalesces onto the active owner instead of overwriting it.
  let reenteredPromise: Promise<void> | undefined;
  let iterations = 0;
  const reentrantWork = owners.run("snap-reenter", async (owner) => {
    while (owner.queued) {
      owner.queued = false;
      iterations += 1;
      if (iterations === 1) {
        reenteredPromise = owners.run("snap-reenter", async () => undefined);
      }
      await Promise.resolve();
    }
  });
  expect(reenteredPromise).toBe(reentrantWork);
  await reentrantWork;
  expect(iterations).toBe(2);
  expect(owners.size).toBe(0);

  // Synchronous throw inside execute cleans up immediately with zero retained owner.
  await expect(
    owners.run("snap-sync-throw", () => {
      throw new Error("Sync boom");
    }),
  ).rejects.toThrow("Sync boom");
  expect(owners.size).toBe(0);
  expect(owners.hasActive("snap-sync-throw")).toBe(false);
});

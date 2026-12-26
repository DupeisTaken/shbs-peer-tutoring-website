/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppRouter } from "~/server/api/root";
import en from "../../../../../messages/en.json";

type Room = { id: string; name: string };
type Order = { roomIds: string[]; expectedRoomIds?: string[] };
const fixture: {
  role: "HEAD" | "ADMIN" | "COORDINATOR";
  crewRoster: {
    id: string;
    name: string;
    username: string | null;
    email: string | null;
    emailVerifiedAt: Date | null;
    role: string;
    status: "ACTIVE" | "INACTIVE";
    crewOnly: boolean;
    hasTutor: boolean;
    hasTutee: boolean;
    patrols: number;
    hours: number;
  }[];
  catalogue: Room[];
  serverOrder: Room[];
  readOrder: ReturnType<typeof vi.fn<() => Promise<Room[]>>>;
  writeOrder: ReturnType<typeof vi.fn<(input: Order) => Promise<{ ok: true }>>>;
  requests: { type: string; path: string; input: unknown }[];
} = vi.hoisted(() => ({
  role: "ADMIN" as const,
  crewRoster: [],
  catalogue: [],
  serverOrder: [],
  readOrder: vi.fn<() => Promise<Room[]>>(),
  writeOrder: vi.fn<(input: Order) => Promise<{ ok: true }>>(),
  requests: [],
}));
// Exercise the actual CrewPage order owner, tRPC utility forwarding and real
// TanStack lifecycles. Unrelated patrol-detail/receipt UI is outside this test.
vi.mock("~/app/_components/patrol-corrections", () => ({
  PatrolCorrections: () => null,
}));
vi.mock("~/app/_components/email-details", () => ({
  EmailDetails: () => null,
}));
vi.mock("~/trpc/react", async () => {
  const { createTRPCReact } = await import("@trpc/react-query");
  return { api: createTRPCReact<AppRouter>() };
});
import { api } from "~/trpc/react";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { SessionViewProvider } from "~/app/_components/session-view-state";
import { PatrolOrderSection } from "~/app/_components/patrol-order-section";
import CrewPage from "./page";
import { createTestQueryClient } from "~/test/query-client";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function applyOrder(input: Order) {
  fixture.serverOrder = input.roomIds.map((id) => {
    const room = fixture.catalogue.find((candidate) => candidate.id === id);
    if (!room) throw new Error("Unknown synthetic room");
    return { ...room };
  });
}
function transport(): TRPCLink<AppRouter> {
  const emptyReads = new Set([
    "admin.crewRoster",
    "admin.crewApplications",
    "admin.crewRequests",
    "admin.crewIssuedCodes",
  ]);
  return () =>
    ({ op }) =>
      observable((observer) => {
        let subscribed = true;
        fixture.requests.push({
          type: op.type,
          path: op.path,
          input: op.input,
        });
        void Promise.resolve()
          .then<unknown>(() => {
            if (op.type === "query" && op.path === "account.me")
              return { id: "admin-1", role: fixture.role };
            if (op.type === "query" && op.path === "admin.crewRoster")
              return fixture.crewRoster;
            if (op.type === "query" && op.path === "admin.patrolOrder")
              return fixture.readOrder();
            if (op.type === "query" && emptyReads.has(op.path)) return [];
            if (op.type === "mutation" && op.path === "admin.setPatrolOrder")
              return fixture.writeOrder(op.input as Order);
            throw new Error(`Unexpected test transport: ${op.type} ${op.path}`);
          })
          .then(
            (data) => {
              if (!subscribed) return;
              observer.next({ result: { data } });
              observer.complete();
            },
            (error: unknown) => {
              if (subscribed) {
                if (error instanceof TRPCClientError) {
                  observer.error(error as TRPCClientError<AppRouter>);
                  return;
                }
                const cause =
                  error instanceof Error
                    ? error
                    : new Error("Synthetic transport failure");
                observer.error(TRPCClientError.from<AppRouter>(cause));
              }
            },
          );
        return () => {
          subscribed = false;
        };
      });
}
let queryClient: QueryClient;
beforeEach(() => {
  fixture.role = "ADMIN";
  fixture.crewRoster = [];
  fixture.catalogue = [
    { id: "room-a", name: "Synthetic Room A" },
    { id: "room-b", name: "Synthetic Room B" },
    { id: "room-c", name: "Synthetic Room C" },
  ];
  fixture.serverOrder = fixture.catalogue.map((room) => ({ ...room }));
  fixture.requests = [];
  fixture.readOrder
    .mockReset()
    .mockImplementation(async () =>
      fixture.serverOrder.map((room) => ({ ...room })),
    );
  fixture.writeOrder.mockReset().mockImplementation(async (input) => {
    applyOrder(input);
    return { ok: true };
  });
  sessionStorage.clear();
  queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
        staleTime: Infinity,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false, gcTime: Infinity },
    },
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});
function key() {
  return getQueryKey(api.admin.patrolOrder, undefined, "query");
}
function show() {
  const client = api.createClient({ links: [transport()] });
  return render(
    <QueryClientProvider client={queryClient}>
      <api.Provider client={client} queryClient={queryClient}>
        <NextIntlClientProvider
          locale="en"
          timeZone="Asia/Shanghai"
          messages={en}
        >
          <SessionViewProvider
            identity="coverage-head"
            pathname="/admin/rooms"
            verified
          >
            <ReadOnlyProvider value={false}>
              <PatrolOrderSection />
            </ReadOnlyProvider>
          </SessionViewProvider>
        </NextIntlClientProvider>
      </api.Provider>
    </QueryClientProvider>,
  );
}
function showRoster() {
  const client = api.createClient({ links: [transport()] });
  return render(
    <QueryClientProvider client={queryClient}>
      <api.Provider client={client} queryClient={queryClient}>
        <NextIntlClientProvider
          locale="en"
          timeZone="Asia/Shanghai"
          messages={en}
        >
          <SessionViewProvider
            identity="coverage-head"
            pathname="/admin/crew"
            verified
          >
            <ReadOnlyProvider value={false}>
              <CrewPage />
            </ReadOnlyProvider>
          </SessionViewProvider>
        </NextIntlClientProvider>
      </api.Provider>
    </QueryClientProvider>,
  );
}
function section() {
  return screen
    .getByRole("heading", { name: en.admin.crew.orderHeading })
    .closest("section")!;
}
function displayedOrder() {
  return within(section())
    .getAllByRole("listitem")
    .map(
      (item) => within(item).getByText(/^Synthetic Room [ABC]$/).textContent,
    );
}
function saveButton() {
  return within(section()).getByRole<HTMLButtonElement>("button", {
    name: en.admin.crew.saveOrder,
  });
}
async function openOrder() {
  // PatrolOrderSection renders directly under Configuration -> Rooms.
}
async function ready() {
  show();
  await waitFor(() =>
    expect(queryClient.getQueryState(key())?.status).toBe("success"),
  );
  await openOrder();
  await waitFor(() => expect(displayedOrder()).toHaveLength(3));
}
function moveUpName(room: string) {
  return en.roomOrder.moveUpName.replace("{name}", room);
}
function moveDownName(room: string) {
  return en.roomOrder.moveDownName.replace("{name}", room);
}
function moveFirstDown() {
  fireEvent.click(
    within(section()).getByRole("button", {
      name: moveDownName("Synthetic Room A"),
    }),
  );
}
function expectOrderArrowsDisabled() {
  // Check both complete families, not only the naturally disabled edge arrows.
  for (const room of fixture.catalogue) {
    for (const name of [moveUpName(room.name), moveDownName(room.name)]) {
      const button = within(section()).getByRole<HTMLButtonElement>("button", {
        name,
      });
      expect(button.disabled).toBe(true);
    }
  }
}
function latestMutation() {
  return queryClient.getMutationCache().getAll().at(-1)?.state;
}
const original = ["Synthetic Room A", "Synthetic Room B", "Synthetic Room C"];
const staged = ["Synthetic Room B", "Synthetic Room A", "Synthetic Room C"];

it("retains a dirty order through a real background read and panel visits and admits one pending save", async () => {
  await ready();
  expect(displayedOrder()).toEqual(original);
  expect(saveButton().disabled).toBe(true);
  expect(
    within(section()).getByRole<HTMLButtonElement>("button", {
      name: moveUpName("Synthetic Room A"),
    }).disabled,
  ).toBe(true);
  act(moveFirstDown);
  expect(displayedOrder()).toEqual(staged);
  // Another legitimate manager's complete order is a new read, not setQueryData.
  fixture.serverOrder = [...fixture.catalogue].reverse();
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: key(), exact: true });
  });
  expect(fixture.readOrder).toHaveBeenCalledTimes(2);
  expect(queryClient.getQueryData(key())).toEqual(fixture.serverOrder);
  expect(displayedOrder()).toEqual(staged);
  const write = deferred<void>();
  const read = deferred<Room[]>();
  fixture.writeOrder.mockImplementationOnce(async (input) => {
    await write.promise;
    applyOrder(input);
    return { ok: true };
  });
  fixture.readOrder.mockImplementationOnce(() => read.promise);
  const save = saveButton();
  act(() => {
    fireEvent.click(save);
    fireEvent.click(save);
  });
  await waitFor(() =>
    expect(fixture.writeOrder).toHaveBeenCalledExactlyOnceWith({
      roomIds: ["room-b", "room-a", "room-c"],
      expectedRoomIds: ["room-a", "room-b", "room-c"],
    }),
  );
  expect(save.disabled).toBe(true);
  expectOrderArrowsDisabled();
  await act(async () => write.resolve());
  await waitFor(() => expect(fixture.readOrder).toHaveBeenCalledTimes(3));
  expect(latestMutation()?.status).toBe("pending");
  expect(save.disabled).toBe(true);
  expectOrderArrowsDisabled();
  await act(async () =>
    read.resolve(fixture.serverOrder.map((room) => ({ ...room }))),
  );
  await waitFor(() => expect(latestMutation()?.status).toBe("success"));
  expect(displayedOrder()).toEqual(staged);
  expect(save.disabled).toBe(true);
  fireEvent.click(save);
  expect(fixture.writeOrder).toHaveBeenCalledTimes(1);
});

it("keeps an accepted order successful on default-swallowed read failure and retries the actual query without another write", async () => {
  await ready();
  act(moveFirstDown);
  fixture.readOrder.mockRejectedValueOnce(
    new Error("Synthetic order read unavailable"),
  );
  const save = saveButton();
  fireEvent.click(save);
  await waitFor(() =>
    expect(queryClient.getQueryState(key())?.status).toBe("error"),
  );
  await waitFor(() => expect(latestMutation()?.status).toBe("success"));
  expect(latestMutation()?.error).toBeNull();
  expect(
    await within(section()).findByText(en.admin.crew.saved, { exact: true }),
  ).toBeTruthy();
  expect((await within(section()).findByRole("alert")).textContent).toContain(
    en.managementRecovery.refreshFailed.replace(
      "{section}",
      en.admin.crew.orderHeading,
    ),
  );
  expect(displayedOrder()).toEqual(staged);
  expect(save.disabled).toBe(true);
  expectOrderArrowsDisabled();
  // Try non-boundary moves separately so opposite actions cannot cancel out.
  for (const name of [moveUpName(staged[1]!), moveDownName(staged[1]!)]) {
    act(() => {
      fireEvent.click(
        within(section()).getByRole<HTMLButtonElement>("button", {
          name,
        }),
      );
    });
    expect(displayedOrder()).toEqual(staged);
    expect(fixture.writeOrder).toHaveBeenCalledTimes(1);
  }
  fireEvent.click(save);
  expect(fixture.writeOrder).toHaveBeenCalledTimes(1);
  const retry = within(section()).getByRole("button", {
    name: en.managementRecovery.retry.replace(
      "{section}",
      en.admin.crew.orderHeading,
    ),
  });
  fireEvent.click(retry);
  await waitFor(() =>
    expect(queryClient.getQueryState(key())?.status).toBe("success"),
  );
  await waitFor(() =>
    expect(within(section()).queryByRole("alert")).toBeNull(),
  );
  expect(displayedOrder()).toEqual(staged);
  expect(fixture.readOrder).toHaveBeenCalledTimes(3);
  expect(fixture.writeOrder).toHaveBeenCalledTimes(1);
  expect(save.disabled).toBe(true);
});

it("retains a rejected dirty order and allows its deliberate retry without an acceptance refetch", async () => {
  await ready();
  act(moveFirstDown);
  fixture.writeOrder.mockRejectedValueOnce(
    new Error("Synthetic order refused"),
  );
  fireEvent.click(saveButton());
  await waitFor(() => expect(latestMutation()?.status).toBe("error"));
  expect(screen.getByRole("alert").textContent).toContain(
    "Synthetic order refused",
  );
  expect(displayedOrder()).toEqual(staged);
  expect(saveButton().disabled).toBe(false);
  expect(fixture.readOrder).toHaveBeenCalledTimes(1);
  fireEvent.click(saveButton());
  await waitFor(() => expect(latestMutation()?.status).toBe("success"));
  expect(fixture.writeOrder.mock.calls.map(([input]) => input)).toEqual([
    {
      roomIds: ["room-b", "room-a", "room-c"],
      expectedRoomIds: ["room-a", "room-b", "room-c"],
    },
    {
      roomIds: ["room-b", "room-a", "room-c"],
      expectedRoomIds: ["room-a", "room-b", "room-c"],
    },
  ]);
  expect(displayedOrder()).toEqual(staged);
  expect(fixture.readOrder).toHaveBeenCalledTimes(2);
  expect(saveButton().disabled).toBe(true);
});

it("treats an initial order transport failure as unavailable and retries only the read", async () => {
  fixture.readOrder.mockRejectedValueOnce(
    new Error("Synthetic initial order unavailable"),
  );
  show();
  await openOrder();
  const retry = await within(section()).findByRole("button", {
    name: en.managementRecovery.retry.replace(
      "{section}",
      en.admin.crew.orderHeading,
    ),
  });
  expect(within(section()).queryByRole("listitem")).toBeNull();
  expect(
    within(section()).queryByRole("button", { name: en.admin.crew.saveOrder }),
  ).toBeNull();
  expect(fixture.writeOrder).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await waitFor(() => expect(displayedOrder()).toEqual(original));
  expect(fixture.readOrder).toHaveBeenCalledTimes(2);
  expect(fixture.writeOrder).not.toHaveBeenCalled();
});

it("gates crew member deletion to Admin/Head with destructive styling and hides it from Coordinators", async () => {
  fixture.crewRoster = [
    {
      id: "crew-1",
      name: "Crew Member One",
      username: "crew1",
      email: "crew1@example.test",
      emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
      role: "CREW",
      status: "ACTIVE",
      crewOnly: true,
      hasTutor: false,
      hasTutee: false,
      patrols: 0,
      hours: 0,
    },
  ];
  fixture.role = "COORDINATOR";
  showRoster();
  await screen.findByText("Crew Member One");
  expect(
    screen.queryByRole("button", { name: en.admin.crew.delete }),
  ).toBeNull();

  cleanup();
  queryClient = createTestQueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  fixture.role = "ADMIN";
  showRoster();
  const delBtn = await screen.findByRole("button", { name: en.admin.crew.delete });
  expect(delBtn.className).toContain("table-action-danger");
});

it("renders Coordinator ApprovalQueued on patrol order save as a neutral notice instead of a red alert", async () => {
  fixture.role = "COORDINATOR";
  await ready();
  act(moveFirstDown);
  fixture.writeOrder.mockRejectedValueOnce(
    TRPCClientError.from({
      error: {
        message: "ApprovalQueued:appr-crew-1",
        code: -32012,
        data: { code: "PRECONDITION_FAILED", approvalId: "appr-crew-1" },
      },
    }),
  );
  fireEvent.click(saveButton());
  await waitFor(() => expect(latestMutation()?.status).toBe("error"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status").textContent).toContain(
    en.approvals.queuedBody,
  );
  // Coordinator queued approval must revert displayed rooms to active live order.
  expect(displayedOrder()).toEqual(original);
  expect(saveButton().disabled).toBe(true);
});

it("offers Reload order to discard a dirty draft and adopt co-located room CRUD changes", async () => {
  await ready();
  act(moveFirstDown);
  expect(displayedOrder()).toEqual(staged);
  // Simulate co-located room deletion updating the server patrol order.
  fixture.serverOrder = fixture.catalogue.slice(0, 2).map((room) => ({ ...room }));
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: key(), exact: true });
  });
  expect(fixture.readOrder).toHaveBeenCalledTimes(2);
  expect(queryClient.getQueryData(key())).toHaveLength(2);
  await waitFor(() =>
    expect(
      within(section()).getByText(en.roomOrder.catalogChanged),
    ).toBeTruthy(),
  );
  const reloadBtn = within(section()).getByRole("button", {
    name: en.roomOrder.reload,
  });
  fireEvent.click(reloadBtn);
  expect(displayedOrder()).toEqual(["Synthetic Room A", "Synthetic Room B"]);
  expect(saveButton().disabled).toBe(true);
});

it("forwards legacy /admin/crew#application-* and #request-* links on hashchange", async () => {
  const replace = vi.fn();
  const originalLocation = window.location;
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...originalLocation, hash: "", replace },
  });
  try {
    showRoster();
    await waitFor(() => expect(fixture.requests.length).toBeGreaterThan(0));
    expect(replace).not.toHaveBeenCalled();
    (window.location as { hash: string }).hash = "#application-abc123";
    act(() => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(replace).toHaveBeenCalledWith(
      "/admin/crew-review#application-abc123",
    );
    (window.location as { hash: string }).hash = "#request-xyz_789";
    act(() => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(replace).toHaveBeenCalledWith("/admin/crew-review#request-xyz_789");
  } finally {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  }
});

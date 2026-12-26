// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  SignupAppealReview,
  SignupAssignmentRelease,
  StudentRequestBoard,
} from "./student-request-board";
const mocks = vi.hoisted(() => ({
  unassign: vi.fn(),
  appeal: vi.fn(),
  resolveReview: vi.fn(),
  resolveReset: vi.fn(),
  resolvePending: false,
  resolveOnSuccess: undefined as undefined | (() => Promise<void> | void),
  timedCancel: null as null | (() => void),
  refresh: vi.fn(),
  invalidateLegacyReviews: vi.fn(),
  invalidateNavQueueCounts: vi.fn(),
  invalidateActivitySummary: vi.fn(),
  invalidateWorkloads: vi.fn(),
  legacy: vi.fn(),
  adminRequestsData: [] as unknown[],
  adminRequestsError: null as null | {
    message: string;
    data?: { code?: string };
  },
  adminRequestsRefetch: vi.fn(),
  tutorsError: null as null | {
    message: string;
    data?: { code?: string };
  },
  ready: true,
  accountId: "head",
}));
import { useState, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "~/test/query-client";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { SessionViewProvider } from "~/app/_components/session-view-state";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
  useFormatter: () => ({ dateTime: () => "date" }),
}));
vi.mock("~/app/_components/timed-action-dialog", () => ({
  TimedActionDialog: ({
    action,
    target,
    title,
    children,
    busy,
    error,
    canConfirm = true,
    onConfirm,
    onCancel,
  }: {
    action: string;
    target: string;
    title: string;
    children?: ReactNode;
    busy?: boolean;
    error?: string;
    canConfirm?: boolean;
    onConfirm: (ticket: string) => unknown;
    onCancel: () => void;
  }) => {
    mocks.timedCancel = onCancel;
    return (
      <div
        role="dialog"
        aria-label={title}
        aria-busy={busy}
        data-action={action}
        data-target={target}
      >
        {children}
        {error && <p role="alert">{error}</p>}
        <button
          disabled={Boolean(busy) || !canConfirm}
          onClick={() =>
            void Promise.resolve(onConfirm("fresh-ticket")).catch(
              () => undefined,
            )
          }
        >
          Confirm
        </button>
        <button disabled={Boolean(busy)} onClick={onCancel}>
          Cancel
        </button>
      </div>
    );
  },
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      studentWorkflow: {
        adminRequests: { invalidate: mocks.refresh },
        legacyReviews: { invalidate: mocks.invalidateLegacyReviews },
      },
      admin: {
        tutees: { invalidate: mocks.refresh },
        pairings: { invalidate: mocks.refresh },
        assignmentWorkloads: { invalidate: mocks.invalidateWorkloads },
        navQueueCounts: { invalidate: mocks.invalidateNavQueueCounts },
        activitySummary: { invalidate: mocks.invalidateActivitySummary },
      },
      tutor: { workloadPreference: { invalidate: mocks.invalidateWorkloads } },
    }),
    account: {
      me: { useQuery: () => ({ data: { id: mocks.accountId, role: "HEAD" } }) },
    },
    studentWorkflow: {
      resolveReview: {
        useMutation: (opts?: {
          onSuccess?: () => Promise<void> | void;
          onError?: (error: unknown) => void;
        }) => {
          mocks.resolveOnSuccess = opts?.onSuccess;
          const [error, setError] = useState<Error | null>(null);
          const [pending, setPending] = useState(false);
          return {
            error,
            isPending: mocks.resolvePending || pending,
            reset: () => {
              mocks.resolveReset();
              setError(null);
            },
            mutateAsync: async (input: unknown): Promise<unknown> => {
              setPending(true);
              setError(null);
              try {
                const result: unknown = await mocks.resolveReview(input);
                setPending(false);
                await opts?.onSuccess?.();
                return result;
              } catch (failure) {
                const err =
                  failure instanceof Error
                    ? failure
                    : new Error(String(failure));
                setError(err);
                setPending(false);
                opts?.onError?.(failure);
                throw failure;
              }
            },
          };
        },
      },
      headUnassign: { useMutation: () => ({ mutateAsync: mocks.unassign }) },
      resolveSignupAppeal: {
        useMutation: () => ({ mutateAsync: mocks.appeal }),
      },
      resend: {
        useMutation: () => ({
          mutate: vi.fn(),
          isPending: false,
          isSuccess: false,
        }),
      },
      assign: {
        useMutation: () => ({
          mutateAsync: vi.fn(),
          isPending: false,
          reset: vi.fn(),
        }),
      },
      setRequestInvalidity: {
        useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
      },
      adminRequests: {
        useQuery: () => ({
          data: mocks.ready ? mocks.adminRequestsData : undefined,
          isLoading: !mocks.ready,
          error: mocks.adminRequestsError,
          refetch: mocks.adminRequestsRefetch,
        }),
      },
      legacyReviews: { useQuery: mocks.legacy },
    },
    admin: {
      tutors: { useQuery: () => ({ data: [], error: mocks.tutorsError }) },
      subjects: { useQuery: () => ({ data: [] }) },
      subjectEligibility: { useQuery: () => ({ data: [] }) },
      assignmentWorkloads: {
        useQuery: () => ({
          data: undefined,
          isLoading: false,
          isError: false,
          error: null,
        }),
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.unassign.mockResolvedValue({ ok: true, version: 3 });
  mocks.appeal.mockResolvedValue({ ok: true });
  mocks.resolveReview.mockResolvedValue({ ok: true });
  mocks.resolveReset.mockReset();
  mocks.resolvePending = false;
  mocks.resolveOnSuccess = undefined;
  mocks.timedCancel = null;
  mocks.refresh.mockResolvedValue(undefined);
  mocks.invalidateLegacyReviews.mockResolvedValue(undefined);
  mocks.invalidateNavQueueCounts.mockResolvedValue(undefined);
  mocks.invalidateActivitySummary.mockResolvedValue(undefined);
  mocks.invalidateWorkloads.mockResolvedValue(undefined);
  mocks.ready = true;
  mocks.adminRequestsData = [];
  mocks.adminRequestsError = null;
  mocks.adminRequestsRefetch.mockReset();
  mocks.tutorsError = null;
  mocks.accountId = "head";
  mocks.legacy.mockReturnValue({ data: [] });
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(cleanup);

const actionRow = {
  id: "survey",
  name: "Applicant",
  username: null,
  currentVersion: 2,
  invalidityVersion: 4,
  appeal: {
    id: "appeal-record",
    reason: "My request is genuine",
    state: "PENDING",
  },
  pairings: [{ id: "pairing", subject: "Mathematics" }],
} as unknown as Parameters<typeof SignupAppealReview>[0]["row"];
it("captures assignment version when review opens instead of adopting background rows", async () => {
  const mounted = render(
    <SignupAssignmentRelease
      row={actionRow}
      pairing={actionRow.pairings[0]!}
      proposal={false}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "unassign" }));
  const dialog = screen.getByRole("dialog");
  expect(screen.getByRole("dialog", { name: "unassign · Mathematics" })).toBe(
    dialog,
  );
  expect(dialog.getAttribute("data-target")).toBe("survey:pairing");
  mounted.rerender(
    <SignupAssignmentRelease
      row={{ ...actionRow, currentVersion: 9 }}
      pairing={{ ...actionRow.pairings[0]!, id: "replacement-pairing" }}
      proposal={false}
    />,
  );
  expect(screen.getByRole("dialog").getAttribute("data-target")).toBe(
    "survey:pairing",
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Schedule conflict cannot be resolved normally" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(mocks.unassign).toHaveBeenCalledOnce());
  expect(mocks.unassign.mock.calls[0]?.[0]).toMatchObject({
    id: "survey",
    pairingId: "pairing",
    expectedVersion: 2,
    signedTicket: "fresh-ticket",
    reason: "Schedule conflict cannot be resolved normally",
  });
});

it.each([
  { pairingId: "second-math", subject: "Mathematics", proposal: false },
  { pairingId: "removed-history", subject: "History", proposal: true },
])(
  "releases only the chosen $pairingId assignment among repeated and removed choices",
  async ({ pairingId, subject, proposal }) => {
    const pairings = [
      { id: "first-math", subject: "Mathematics" },
      { id: "second-math", subject: "Mathematics" },
      { id: "removed-history", subject: "History" },
    ] as typeof actionRow.pairings;
    const selected = pairings.find((pairing) => pairing.id === pairingId)!;
    render(
      <SignupAssignmentRelease
        row={{ ...actionRow, pairings }}
        pairing={selected}
        proposal={proposal}
      />,
    );
    const trigger = screen.getByRole("button", {
      name: proposal ? "proposeUnassign" : "unassign",
    });
    fireEvent.click(trigger);
    expect(
      screen.getByRole("dialog", {
        name: `${proposal ? "proposeUnassign" : "unassign"} · ${subject}`,
      }),
    ).toBeTruthy();
    expect(screen.getByRole("dialog").getAttribute("data-target")).toBe(
      `survey:${pairingId}`,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.unassign).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Verified release reason" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(mocks.unassign).toHaveBeenCalledOnce());
    expect(mocks.unassign.mock.calls[0]?.[0]).toMatchObject({
      id: "survey",
      pairingId,
      expectedVersion: 2,
      signedTicket: "fresh-ticket",
      reason: "Verified release reason",
    });
  },
);

it("recovers a saved assignment release with reads only after synchronization fails", async () => {
  mocks.refresh.mockRejectedValue(new Error("Offline"));
  render(
    <SignupAssignmentRelease
      row={actionRow}
      pairing={actionRow.pairings[0]!}
      proposal={false}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "unassign" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Release override reason" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await screen.findByText("savedRefresh");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.unassign).toHaveBeenCalledOnce();
  mocks.refresh.mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole("button", { name: "retryRefresh" }));
  await waitFor(() => expect(screen.queryByText("savedRefresh")).toBeNull());
  expect(mocks.unassign).toHaveBeenCalledOnce();
});

it("binds appeal consequences to appeal id and captured invalidity version; accepted refresh retries never repeat the decision", async () => {
  mocks.refresh.mockRejectedValue(new Error("Offline"));
  render(<SignupAppealReview row={actionRow} />);
  fireEvent.click(screen.getByRole("button", { name: "reject" }));
  expect(screen.getByRole("dialog").getAttribute("data-target")).toBe(
    "appeal-record:false",
  );
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await screen.findByText("savedRefresh");
  expect(mocks.appeal.mock.calls[0]?.[0]).toMatchObject({
    id: "appeal-record",
    approve: false,
    expectedInvalidityVersion: 4,
    signedTicket: "fresh-ticket",
  });
  mocks.refresh.mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole("button", { name: "retryRefresh" }));
  await waitFor(() => expect(screen.queryByText("savedRefresh")).toBeNull());
  expect(mocks.appeal).toHaveBeenCalledOnce();
});

it("keeps the newer hash arrival when the old pending target cancels in the same event", () => {
  const scroll = vi.fn();
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scroll,
  });
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({
    length: 1,
  } as DOMRectList);
  window.history.replaceState(null, "", "/admin/requests#request-signup-A");
  const page = (loading: boolean) => (
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard
        additionalLoading={loading}
        additionalEntries={[
          {
            id: "B",
            group: "assigned",
            submittedAt: new Date(),
            content: <article id="request-signup-B">Newer request</article>,
          },
        ]}
      />
    </SessionViewProvider>
  );
  const view = render(page(true));
  act(() => {
    window.history.replaceState(null, "", "/admin/requests#request-signup-B");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  view.rerender(page(false));
  expect(document.activeElement).toBe(screen.getByText("Newer request"));
  expect(scroll).toHaveBeenCalledOnce();
  view.unmount();
  vi.restoreAllMocks();
});

it("reveals and focuses the committed record when an animation frame runs before the requested panel commits", () => {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
  const scroll = vi.fn();
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({
    length: 1,
  } as DOMRectList);
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scroll,
  });
  window.history.replaceState(null, "", "/admin/requests");
  const page = render(
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard
        additionalEntries={[
          {
            id: "manual-source_123",
            sourceId: "source_123",
            group: "assigned",
            submittedAt: new Date(),
            content: (
              <article id="request-signup-source_123">Committed record</article>
            ),
          },
        ]}
      />
    </SessionViewProvider>,
  );
  expect(screen.queryByText("Committed record")).toBeNull();
  act(() => {
    window.history.replaceState(
      null,
      "",
      "/admin/requests#request-signup-source_123",
    );
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    // React can defer the filter commit beyond the first frame. That frame
    // must not permanently consume an arrival whose record is not mounted yet.
    for (const frame of frames.splice(0)) frame(0);
  });
  const target = screen.getByText("Committed record");
  expect(scroll).toHaveBeenCalled();
  expect(document.activeElement).toBe(target);
  scroll.mockClear();
  fireEvent.wheel(window);
  page.rerender(
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard additionalEntries={[]} />
    </SessionViewProvider>,
  );
  expect(scroll).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

it("moves focus with arrows and Home/End without changing the selected request panel", () => {
  render(<StudentRequestBoard />);
  const matching = screen.getByRole("tab", { name: "matching 0" });
  const assigned = screen.getByRole("tab", { name: "assigned 0" });
  act(() => matching.focus());
  fireEvent.keyDown(matching, { key: "ArrowRight" });
  expect(document.activeElement).toBe(assigned);
  expect(matching.getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(assigned, { key: "End" });
  expect(document.activeElement).toBe(
    screen.getByRole("tab", { name: "processed 0" }),
  );
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement).toBe(matching);
  fireEvent.click(assigned);
  expect(assigned.getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
    assigned.id,
  );
});

it("manual requests participate in tab counts and disappear when another tab is selected", () => {
  render(
    <StudentRequestBoard
      additionalEntries={[
        {
          id: "pending",
          group: "matching",
          submittedAt: new Date(),
          content: <p>Manual pending student</p>,
        },
        {
          id: "assigned",
          group: "assigned",
          submittedAt: new Date(),
          content: <p>Manual assigned student</p>,
        },
      ]}
    />,
  );
  expect(screen.getByRole("tab", { name: "matching 1" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "assigned 1" })).toBeTruthy();
  expect(screen.getByText("Manual pending student")).toBeTruthy();
  expect(screen.queryByText("emptySection")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "assigned 1" }));
  expect(screen.queryByText("Manual pending student")).toBeNull();
  expect(screen.getByText("Manual assigned student")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "processed 0" }));
  expect(screen.getByText("emptySection")).toBeTruthy();
});

it("does not report an empty queue while another intake source is still loading", () => {
  render(<StudentRequestBoard additionalLoading />);
  expect(screen.getByText("loading")).toBeTruthy();
  expect(screen.queryByText("emptySection")).toBeNull();
});
it("reveals a repeated notification fragment after selecting another request tab", async () => {
  window.history.replaceState(
    null,
    "",
    "/admin/requests#request-signup-source_123",
  );
  const entries = [
    {
      id: "manual-source_123",
      sourceId: "source_123",
      group: "assigned" as const,
      submittedAt: new Date(),
      content: <p>Repeated target</p>,
    },
  ];
  render(
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard additionalEntries={entries} />
    </SessionViewProvider>,
  );
  fireEvent.click(screen.getByRole("tab", { name: "processed 0" }));
  expect(screen.queryByText("Repeated target")).toBeNull();
  await act(() => window.dispatchEvent(new HashChangeEvent("hashchange")));
  expect(screen.getByText("Repeated target")).toBeTruthy();
  expect(
    screen
      .getByRole("tab", { name: "assigned 1" })
      .getAttribute("aria-selected"),
  ).toBe("true");
});
it("defers an explicit notice reveal until the delayed authorized legacy read completes", async () => {
  const identity = "notice-reviewer",
    pathname = "/admin/requests";
  writeViewState(
    window.sessionStorage,
    viewStateKey(identity, pathname, "requests.tab.v1", ""),
    "processed",
  );
  writeViewState(
    window.sessionStorage,
    viewStateKey(identity, pathname, "requests.filter.v1", ""),
    "open",
  );
  window.history.replaceState(
    null,
    "",
    `${pathname}#request-signup-source_123`,
  );
  mocks.legacy.mockReturnValue({ data: undefined });
  const entries = [
    {
      id: "manual-source_123",
      sourceId: "source_123",
      group: "assigned" as const,
      invalid: true,
      submittedAt: new Date(),
      content: <p>Targeted invalid request</p>,
    },
  ];
  const ui = () => (
    <SessionViewProvider identity={identity} pathname={pathname} verified>
      <StudentRequestBoard additionalEntries={entries} />
    </SessionViewProvider>
  );
  const view = render(ui());
  expect(screen.queryByText("Targeted invalid request")).toBeNull();
  mocks.legacy.mockReturnValue({ data: [] });
  view.rerender(ui());
  await waitFor(() =>
    expect(
      screen
        .getByRole("tab", { name: "processed 1" })
        .getAttribute("aria-selected"),
    ).toBe("true"),
  );
  expect(screen.getByText("Targeted invalid request")).toBeTruthy();
});

it("honors an early Assigned click through delayed queue reads and restores only the view", () => {
  mocks.ready = false;
  mocks.legacy.mockReturnValue({ data: undefined });
  const key = viewStateKey(
    "head-account",
    "/admin/requests",
    "requests.tab.v1",
    "term-1",
  );
  sessionStorage.setItem(key, JSON.stringify("processed"));
  const page = (ready: boolean, denied = false) => (
    <SessionViewProvider
      identity="head-account"
      pathname="/admin/requests"
      verified
    >
      <StudentRequestBoard
        viewScope="term-1"
        viewDenied={denied}
        additionalLoading={!ready}
        additionalEntries={
          ready
            ? [
                {
                  id: "assigned",
                  group: "assigned",
                  submittedAt: new Date(),
                  content: <p>Assigned intake content</p>,
                },
              ]
            : []
        }
      />
    </SessionViewProvider>
  );
  const view = render(page(false));
  expect(
    screen
      .getByRole("tab", { name: "processed 0" })
      .getAttribute("aria-selected"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("tab", { name: "assigned 0" }));
  expect(
    screen
      .getByRole("tab", { name: "assigned 0" })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.getByText("loading")).toBeTruthy();
  expect(sessionStorage.getItem(key)).toBe(JSON.stringify("assigned"));
  mocks.ready = true;
  mocks.adminRequestsData = [];
  mocks.adminRequestsError = null;
  mocks.adminRequestsRefetch.mockReset();
  mocks.tutorsError = null;
  mocks.accountId = "head";
  mocks.legacy.mockReturnValue({ data: [] });
  view.rerender(page(true));
  expect(
    screen
      .getByRole("tab", { name: "assigned 1" })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.getByText("Assigned intake content")).toBeTruthy();
  expect(Object.values(sessionStorage).join(" ")).not.toContain(
    "Assigned intake content",
  );
  view.rerender(page(true, true));
  expect(screen.queryByRole("tab")).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
  view.unmount();
  render(page(true));
  expect(
    screen
      .getByRole("tab", { name: "matching 0" })
      .getAttribute("aria-selected"),
  ).toBe("true");
});

it("does not carry a resolved notification view into another account or period scope", () => {
  window.history.replaceState(
    null,
    "",
    "/admin/requests#request-signup-source",
  );
  const entries = [
    {
      id: "source",
      group: "assigned" as const,
      invalid: true,
      submittedAt: new Date(),
      content: <p>Private notification target</p>,
    },
  ];
  const page = (scope: string) => (
    <SessionViewProvider
      identity={mocks.accountId}
      pathname="/admin/requests"
      verified
    >
      <StudentRequestBoard additionalEntries={entries} viewScope={scope} />
    </SessionViewProvider>
  );
  const view = render(page("term-1"));
  expect(screen.getByText("Private notification target")).toBeTruthy();
  view.rerender(page("term-2"));
  expect(screen.queryByText("Private notification target")).toBeNull();
  expect(
    screen
      .getByRole("tab", { name: "matching 0" })
      .getAttribute("aria-selected"),
  ).toBe("true");
  window.history.replaceState(null, "", "/admin/requests");
  mocks.accountId = "other-head";
  view.rerender(page("term-2"));
  expect(screen.queryByText("Private notification target")).toBeNull();
  expect(
    screen
      .getByRole("tab", { name: "matching 0" })
      .getAttribute("aria-selected"),
  ).toBe("true");
});

it("lets an explicit filter choice replace a notification view and persist the resolved tab", () => {
  window.history.replaceState(
    null,
    "",
    "/admin/requests#request-signup-source",
  );
  render(
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard
        additionalEntries={[
          {
            id: "source",
            group: "assigned",
            invalid: true,
            submittedAt: new Date(),
            content: <p>Invalid notification target</p>,
          },
        ]}
      />
    </SessionViewProvider>,
  );
  expect(screen.getByText("Invalid notification target")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "assigned 0" }));
  expect(screen.queryByText("Invalid notification target")).toBeNull();
  expect(
    sessionStorage.getItem(
      viewStateKey("head", "/admin/requests", "requests.tab.v1", ""),
    ),
  ).toBe(JSON.stringify("assigned"));
  expect(
    sessionStorage.getItem(
      viewStateKey("head", "/admin/requests", "requests.filter.v1", ""),
    ),
  ).toBe(JSON.stringify("all"));
});

it("restores a delayed notification's committed view on a bare return without a filter click", async () => {
  const identity = "head";
  const pathname = "/admin/requests";
  const scope = "term-1";
  const tabKey = viewStateKey(identity, pathname, "requests.tab.v1", scope);
  const filterKey = viewStateKey(
    identity,
    pathname,
    "requests.filter.v1",
    scope,
  );
  writeViewState(sessionStorage, tabKey, "processed");
  writeViewState(sessionStorage, filterKey, "open");
  window.history.replaceState(null, "", `${pathname}#request-signup-source`);
  mocks.legacy.mockReturnValue({ data: undefined });
  const page = () => (
    <SessionViewProvider identity={identity} pathname={pathname} verified>
      <StudentRequestBoard
        viewScope={scope}
        additionalEntries={[
          {
            id: "source",
            group: "assigned",
            invalid: true,
            submittedAt: new Date(),
            content: <p>Delayed notification record</p>,
          },
        ]}
      />
    </SessionViewProvider>
  );
  const view = render(page());
  expect(screen.queryByText("Delayed notification record")).toBeNull();
  expect(sessionStorage.getItem(tabKey)).toBe(JSON.stringify("processed"));
  mocks.legacy.mockReturnValue({ data: [] });
  view.rerender(page());
  await waitFor(() =>
    expect(screen.getByText("Delayed notification record")).toBeTruthy(),
  );
  expect(sessionStorage.getItem(tabKey)).toBe(JSON.stringify("processed"));
  expect(sessionStorage.getItem(filterKey)).toBe(JSON.stringify("all"));
  view.unmount();
  window.history.replaceState(null, "", pathname);
  render(page());
  expect(screen.getByText("Delayed notification record")).toBeTruthy();
  expect(
    screen
      .getByRole("tab", { name: "processed 1" })
      .getAttribute("aria-selected"),
  ).toBe("true");
});

it("does not replay a resolved notification's filters after a manual tab choice and background read", () => {
  window.history.replaceState(
    null,
    "",
    "/admin/requests#request-signup-source",
  );
  const page = () => (
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard
        additionalEntries={[
          {
            id: "source",
            group: "assigned",
            invalid: true,
            submittedAt: new Date(),
            content: <p>Resolved notification target</p>,
          },
        ]}
      />
    </SessionViewProvider>
  );
  const view = render(page());
  expect(screen.getByText("Resolved notification target")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "assigned 0" }));
  mocks.legacy.mockReturnValue({ data: [] });
  view.rerender(page());
  expect(screen.queryByText("Resolved notification target")).toBeNull();
  expect(
    screen
      .getByRole("tab", { name: "assigned 0" })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(
    sessionStorage.getItem(
      viewStateKey("head", "/admin/requests", "requests.tab.v1", ""),
    ),
  ).toBe(JSON.stringify("assigned"));
});

it("routes a legacy workflow review to its source anchor without duplicating assigned counts", () => {
  window.history.replaceState(
    null,
    "",
    "/admin/requests#request-signup-legacy-source",
  );
  const review = {
    id: "legacy-review",
    legacyTuteeId: "legacy-source",
    name: "Synthetic legacy",
    kind: "STUDENT_ABORT",
    state: "PENDING",
    reason: "Synthetic withdrawal",
  };
  mocks.legacy.mockReturnValue({ data: [review] });
  const page = () => (
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard
        additionalEntries={[
          {
            id: "manual-legacy-source",
            sourceId: "legacy-source",
            group: "assigned",
            submittedAt: new Date(),
            content: <p>Assigned legacy intake</p>,
          },
        ]}
      />
    </SessionViewProvider>
  );
  const view = render(page());
  expect(
    screen
      .getByRole("tab", { name: "reviews 1" })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.getByRole("tab", { name: "assigned 0" })).toBeTruthy();
  expect(document.getElementById("request-signup-legacy-source")).toBeTruthy();
  expect(screen.getByText("Synthetic withdrawal")).toBeTruthy();
  mocks.legacy.mockReturnValue({ data: [{ ...review, state: "DENIED" }] });
  view.rerender(page());
  expect(screen.getByRole("tab", { name: "reviews 0" })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "assigned 1" }));
  expect(screen.getByText("Assigned legacy intake")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "processed 1" }));
  expect(screen.getByText("reviewState.DENIED")).toBeTruthy();
});

it("excludes unverified and invalid entries from the default Open filter and persists filter choices", () => {
  mocks.legacy.mockReturnValue({
    data: [
      {
        id: "legacy-done",
        legacyTuteeId: "done-source",
        name: "Completed legacy review",
        kind: "STUDENT_ABORT",
        state: "DENIED",
        reason: "Resolved earlier",
      },
    ],
  });
  const entries = [
    {
      id: "verified-entry",
      group: "matching" as const,
      submittedAt: new Date("2026-10-01"),
      content: (order: number) => <p>#{order} Verified manual request</p>,
    },
    {
      id: "unverified-entry",
      group: "matching" as const,
      unverified: true,
      submittedAt: new Date("2026-09-30"),
      content: (order: number) => <p>#{order} Unverified request</p>,
    },
    {
      id: "invalid-unverified-entry",
      group: "matching" as const,
      invalid: true,
      unverified: true,
      submittedAt: new Date("2026-09-29"),
      content: (order: number) => <p>#{order} Invalid unverified request</p>,
    },
  ];
  const view = render(
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard viewScope="term-1" additionalEntries={entries} />
    </SessionViewProvider>,
  );
  expect(screen.getByRole("tab", { name: "matching 1" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "processed 1" })).toBeTruthy();
  expect(screen.getByText("#1 Verified manual request")).toBeTruthy();
  expect(screen.queryByText(/Unverified request/)).toBeNull();
  expect(screen.queryByText(/Invalid unverified request/)).toBeNull();

  fireEvent.click(
    screen.getByRole("button", { name: "requestFilter.unverified" }),
  );
  expect(screen.getByRole("tab", { name: "matching 1" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "processed 0" })).toBeTruthy();
  expect(screen.getByText("#1 Unverified request")).toBeTruthy();
  expect(screen.queryByText(/Verified manual request/)).toBeNull();
  expect(
    sessionStorage.getItem(
      viewStateKey("head", "/admin/requests", "requests.filter.v1", "term-1"),
    ),
  ).toBe(JSON.stringify("unverified"));

  fireEvent.click(
    screen.getByRole("button", { name: "requestFilter.invalid" }),
  );
  expect(screen.getByRole("tab", { name: "matching 0" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "processed 1" })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "processed 1" }));
  expect(screen.getByText("#1 Invalid unverified request")).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: "matching 0" }));
  fireEvent.click(screen.getByRole("button", { name: "requestFilter.all" }));
  expect(screen.getByRole("tab", { name: "matching 2" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "processed 2" })).toBeTruthy();
  expect(screen.getByText("#1 Unverified request")).toBeTruthy();
  expect(screen.getByText("#2 Verified manual request")).toBeTruthy();

  // Changing scope resets the filter to default Open.
  view.rerender(
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard viewScope="term-2" additionalEntries={entries} />
    </SessionViewProvider>,
  );
  expect(screen.getByText("#1 Verified manual request")).toBeTruthy();
  expect(screen.queryByText(/Unverified request/)).toBeNull();
});

it("reveals an unverified notification target and persists the reconciled request filter", () => {
  const key = viewStateKey(
    "head",
    "/admin/requests",
    "requests.filter.v1",
    "term-1",
  );
  window.history.replaceState(
    null,
    "",
    "/admin/requests#request-signup-unverified_target",
  );
  const page = () => (
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      <StudentRequestBoard
        viewScope="term-1"
        additionalEntries={[
          {
            id: "manual-unverified_target",
            sourceId: "unverified_target",
            group: "matching",
            unverified: true,
            submittedAt: new Date(),
            content: (
              <article id="request-signup-unverified_target">
                Unverified notification target
              </article>
            ),
          },
        ]}
      />
    </SessionViewProvider>
  );
  const view = render(page());
  expect(screen.getByText("Unverified notification target")).toBeTruthy();
  expect(sessionStorage.getItem(key)).toBe(JSON.stringify("all"));
  fireEvent.click(screen.getByRole("button", { name: "requestFilter.open" }));
  expect(screen.queryByText("Unverified notification target")).toBeNull();
  expect(sessionStorage.getItem(key)).toBe(JSON.stringify("open"));
  view.unmount();
});

it("hides ReviewCard Approve/Deny triggers for read-only accounts, disables them while pending, and invalidates nav/activity caches (#1116, #1117)", async () => {
  mocks.legacy.mockReturnValue({
    data: [
      {
        id: "rev-1",
        name: "Student Alpha",
        kind: "SCHEDULE_CONFLICT",
        state: "PENDING",
        reason: "Cannot meet Tuesdays",
        createdAt: new Date("2026-10-01T00:00:00Z"),
        assignment: null,
        subjectName: "Math",
      },
    ],
  });

  // 1. Read-only VIEWER sees the review card content but NO Approve/Deny triggers.
  const viewerView = render(
    <ReadOnlyProvider value={true}>
      <StudentRequestBoard />
    </ReadOnlyProvider>,
  );
  fireEvent.click(screen.getByRole("tab", { name: /^reviews / }));
  expect(screen.getByText("Cannot meet Tuesdays")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "approve" })).toBeNull();
  expect(screen.queryByRole("button", { name: "deny" })).toBeNull();
  viewerView.unmount();

  // 2. Staff sees Approve/Deny disabled while resolve.isPending is true.
  mocks.resolvePending = true;
  render(
    <ReadOnlyProvider value={false}>
      <StudentRequestBoard />
    </ReadOnlyProvider>,
  );
  fireEvent.click(screen.getByRole("tab", { name: /^reviews / }));
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "approve" }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "deny" }).disabled,
  ).toBe(true);

  // 3. Completing resolveReview invalidates navQueueCounts, activitySummary, legacyReviews, and workloads.
  await act(async () => {
    await mocks.resolveOnSuccess?.();
  });
  expect(mocks.invalidateLegacyReviews).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateNavQueueCounts).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateActivitySummary).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateWorkloads).toHaveBeenCalled();

  // 4. Refresh failure after resolveReview catches without rejecting and offers read-only Retry.
  mocks.resolvePending = false;
  mocks.invalidateNavQueueCounts.mockRejectedValueOnce(
    new Error("Transient badge error"),
  );
  await act(async () => {
    await mocks.resolveOnSuccess?.();
  });
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "approve" }).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(mocks.invalidateNavQueueCounts).toHaveBeenCalledTimes(3);
});

it("replaces Locked until with cooldown-ended copy on dropped subjects after server-anchored cooldown ends (#1006)", () => {
  vi.useFakeTimers();
  let monotonic = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const serverNow = new Date("2026-10-10T10:00:00.000Z");
  // Skew browser clock 30 days ahead of serverNow.
  vi.setSystemTime(new Date("2026-11-10T10:00:00.000Z"));
  mocks.adminRequestsData = [
    {
      id: "survey-dropped",
      serverNow,
      isInvalid: false,
      invalidityVersion: 0,
      canAppeal: false,
      appeal: null,
      email: "tutee@example.test",
      name: "Tutee Drop",
      username: "tdrop",
      contact: "WeChat: tdrop",
      tuteeId: "tutee-1",
      submittedAt: new Date("2026-09-01T10:00:00.000Z"),
      priorityAt: null,
      state: "OPEN",
      confirmedAt: new Date("2026-09-01T10:05:00.000Z"),
      editedAt: null,
      currentVersion: 1,
      firstAssignedAt: new Date("2026-09-02T10:00:00.000Z"),
      verificationDueAt: null,
      lastLinkSentAt: null,
      subjects: [
        { id: "subj-math", name: "Math" },
        { id: "subj-econ", name: "Econ" },
      ],
      droppedSubjects: [
        {
          reviewId: "drop-active-cooldown",
          subjectId: "subj-math",
          subjectName: "Math",
          droppedAt: new Date("2026-09-26T10:00:05.000Z"),
          reopenEligibleAt: new Date(serverNow.getTime() + 5_000),
        },
      ],
      slots: [],
      pairings: [
        {
          id: "pair-econ",
          subject: "Econ",
          tutor: { englishName: "Bob Tutor", user: { username: "bob" } },
        },
      ],
      reviews: [],
    },
  ];

  render(<StudentRequestBoard />);
  fireEvent.click(screen.getByRole("tab", { name: /^assigned / }));
  fireEvent.click(screen.getByRole("button", { name: "expand" }));
  // While still inside cooldown per serverNow, show locked copy (not cooldown-ended).
  expect(screen.getByText("subjectDropLockedUntil")).toBeTruthy();
  expect(screen.queryByText("subjectDropCooldownEnded")).toBeNull();

  // Advance monotonic clock past the 5 s server-anchored boundary -> flips to cooldown-ended.
  monotonic += 5_000;
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  expect(screen.getByText("subjectDropCooldownEnded")).toBeTruthy();
  expect(screen.queryByText("subjectDropLockedUntil")).toBeNull();

  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("displays phone alongside preferred contact on request cards and flags phone-only preferences without a phone", () => {
  mocks.adminRequestsData = [
    {
      id: "survey-with-phone",
      serverNow: new Date("2026-09-26T10:00:00.000Z"),
      isInvalid: false,
      invalidatedAt: null,
      invalidityVersion: 0,
      canAppeal: false,
      appeal: null,
      email: "withphone@example.test",
      name: "With Phone",
      username: "withphone",
      gradeLevel: "10",
      phone: "555-123-4567",
      contact: "text me",
      tuteeId: "tutee-1",
      submittedAt: new Date("2026-09-01T10:00:00.000Z"),
      priorityAt: null,
      state: "OPEN",
      confirmedAt: new Date("2026-09-01T10:05:00.000Z"),
      editedAt: null,
      currentVersion: 1,
      firstAssignedAt: null,
      verificationDueAt: null,
      lastLinkSentAt: null,
      subjects: [{ id: "subj-math", name: "Math" }],
      droppedSubjects: [],
      slots: [],
      pairings: [],
      reviews: [],
    },
    {
      id: "survey-missing-phone",
      serverNow: new Date("2026-09-26T10:00:00.000Z"),
      isInvalid: false,
      invalidatedAt: null,
      invalidityVersion: 0,
      canAppeal: false,
      appeal: null,
      email: "nophone@example.test",
      name: "Missing Phone",
      username: "nophone",
      gradeLevel: null,
      phone: null,
      contact: "text me",
      tuteeId: "tutee-2",
      submittedAt: new Date("2026-09-02T10:00:00.000Z"),
      priorityAt: null,
      state: "OPEN",
      confirmedAt: new Date("2026-09-02T10:05:00.000Z"),
      editedAt: null,
      currentVersion: 1,
      firstAssignedAt: null,
      verificationDueAt: null,
      lastLinkSentAt: null,
      subjects: [{ id: "subj-math", name: "Math" }],
      droppedSubjects: [],
      slots: [],
      pairings: [],
      reviews: [],
    },
  ];

  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <StudentRequestBoard />
    </QueryClientProvider>,
  );

  const withPhoneCard = document.getElementById(
    "request-survey-survey-with-phone",
  )!;
  expect(withPhoneCard.textContent).toContain("grade");
  expect(withPhoneCard.textContent).not.toContain("contactHeading");
  expect(withPhoneCard.textContent).not.toContain("phone");
  expect(withPhoneCard.textContent).not.toContain("reach");
  expect(withPhoneCard.textContent).not.toContain("missingPhoneHint");

  // Full contact & availability opens on demand in a dialog.
  fireEvent.click(
    within(withPhoneCard).getByRole("button", {
      name: "admin.requests.details",
    }),
  );
  const withPhoneDialog = screen.getByRole("dialog");
  expect(withPhoneDialog.textContent).toContain("contactHeading");
  expect(withPhoneDialog.textContent).toContain("phone");
  expect(withPhoneDialog.textContent).toContain("reach");
  expect(withPhoneDialog.textContent).not.toContain("missingPhoneHint");
  fireEvent.click(
    within(withPhoneDialog).getByRole("button", { name: "close" }),
  );

  const missingPhoneCard = document.getElementById(
    "request-survey-survey-missing-phone",
  )!;
  // Missing-phone warning stays visible on the card; full details live in the dialog.
  expect(missingPhoneCard.textContent).toContain("missingPhoneHint");
  expect(missingPhoneCard.textContent).not.toContain("contactHeading");
  expect(missingPhoneCard.textContent).not.toContain("phone");

  fireEvent.click(
    within(missingPhoneCard).getByRole("button", {
      name: "admin.requests.details",
    }),
  );
  const missingPhoneDialog = screen.getByRole("dialog");
  expect(missingPhoneDialog.textContent).toContain("contactHeading");
  expect(missingPhoneDialog.textContent).toContain("reach");
  expect(missingPhoneDialog.textContent).toContain("missingPhoneHint");
  expect(missingPhoneDialog.textContent).toContain("nophone@example.test");
  expect(within(missingPhoneDialog).queryByText("phone")).toBeNull();
});

it("keeps a failed ReviewCard error visible in the open dialog, clears it on cancel and decision switch, and blocks mid-flight cancel (#1318)", async () => {
  mocks.legacy.mockReturnValue({
    data: [
      {
        id: "rev-reset-1",
        name: "Student Alpha",
        kind: "SCHEDULE_CONFLICT",
        state: "PENDING",
        reason: "Cannot meet Tuesdays",
        createdAt: new Date("2026-10-01T00:00:00Z"),
        assignment: null,
        subjectName: "Math",
      },
    ],
  });
  let rejectPending!: (error: Error) => void;
  mocks.resolveReview.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectPending = reject;
      }),
  );

  render(
    <ReadOnlyProvider value={false}>
      <StudentRequestBoard />
    </ReadOnlyProvider>,
  );
  fireEvent.click(screen.getByRole("tab", { name: /^reviews / }));

  // Open Approve -> resets before opening.
  fireEvent.click(screen.getByRole("button", { name: "approve" }));
  expect(mocks.resolveReset).toHaveBeenCalledTimes(1);
  const approveDialog = screen.getByRole("dialog", { name: "approve" });
  expect(within(approveDialog).queryByRole("alert")).toBeNull();

  // Hold pending -> cancel is blocked and does not call reset mid-flight.
  fireEvent.click(within(approveDialog).getByRole("button", { name: "Confirm" }));
  await waitFor(() =>
    expect(approveDialog.getAttribute("aria-busy")).toBe("true"),
  );
  expect(
    within(approveDialog).getByRole<HTMLButtonElement>("button", {
      name: "Cancel",
    }).disabled,
  ).toBe(true);
  act(() => {
    mocks.timedCancel?.();
  });
  expect(screen.getByRole("dialog")).toBe(approveDialog);
  expect(mocks.resolveReset).toHaveBeenCalledTimes(1);

  // Reject -> dialog stays open with error banner.
  await act(async () => {
    rejectPending(new Error("Review conflict"));
  });
  await waitFor(() =>
    expect(within(approveDialog).getByRole("alert").textContent).toBe(
      "Review conflict",
    ),
  );

  // Cancel -> calls reset() and closes dialog.
  fireEvent.click(within(approveDialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.resolveReset).toHaveBeenCalledTimes(2);

  // Open Deny -> clean dialog with no leaked error banner.
  fireEvent.click(screen.getByRole("button", { name: "deny" }));
  expect(mocks.resolveReset).toHaveBeenCalledTimes(3);
  const denyDialog = screen.getByRole("dialog", { name: "deny" });
  expect(within(denyDialog).queryByRole("alert")).toBeNull();

  // Fail Deny, then switch directly to Approve -> resets and shows clean dialog.
  mocks.resolveReview.mockRejectedValueOnce(new Error("Deny failed"));
  fireEvent.click(within(denyDialog).getByRole("button", { name: "Confirm" }));
  await waitFor(() =>
    expect(within(denyDialog).getByRole("alert").textContent).toBe(
      "Deny failed",
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "approve" }));
  expect(mocks.resolveReset).toHaveBeenCalledTimes(4);
  const approveDialog2 = screen.getByRole("dialog", { name: "approve" });
  expect(within(approveDialog2).queryByRole("alert")).toBeNull();

  // Coordinator queued approval resets the mutation and closes the dialog cleanly.
  mocks.resolveReview.mockRejectedValueOnce({
    data: { approvalId: "review-proposal-1" },
  });
  fireEvent.click(
    within(approveDialog2).getByRole("button", { name: "Confirm" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.resolveReset).toHaveBeenCalledTimes(5);
});

it("honors explicit ?view=reviews over restored session state while letting manual tab clicks win", () => {
  const identity = "head-view";
  const pathname = "/admin/requests";
  writeViewState(
    window.sessionStorage,
    viewStateKey(identity, pathname, "requests.tab.v1", "term-1"),
    "processed",
  );
  window.history.replaceState(null, "", `${pathname}?view=reviews`);

  render(
    <SessionViewProvider identity={identity} pathname={pathname} verified>
      <StudentRequestBoard viewScope="term-1" />
    </SessionViewProvider>,
  );
  expect(
    screen.getByRole("tab", { name: "reviews 0" }).getAttribute("aria-selected"),
  ).toBe("true");

  // Subsequent manual tab change wins and stays active.
  fireEvent.click(screen.getByRole("tab", { name: "assigned 0" }));
  expect(
    screen
      .getByRole("tab", { name: "assigned 0" })
      .getAttribute("aria-selected"),
  ).toBe("true");
});

it("omits the empty state when a board query errors and offers Retry on access denial", () => {
  mocks.adminRequestsError = { message: "Temporary failure" };
  const { rerender } = render(<StudentRequestBoard />);
  expect(screen.getByRole("alert").textContent).toContain(
    "errorRecovery.generic",
  );
  expect(document.body.textContent).not.toContain("Temporary failure");
  expect(screen.queryByText("emptySection")).toBeNull();

  mocks.adminRequestsError = {
    message: "FORBIDDEN",
    data: { code: "FORBIDDEN" },
  };
  rerender(<StudentRequestBoard />);
  const retry = screen.getByRole("button", { name: "retry" });
  fireEvent.click(retry);
  expect(mocks.adminRequestsRefetch).toHaveBeenCalledOnce();
});

it.each([
  {
    source: "rows",
    code: "FORBIDDEN",
    expectedKey: "errorRecovery.forbidden",
    raw: "PrismaClientKnownRequestError: role check failed on table tutee_signup",
  },
  {
    source: "legacyReviews",
    code: "UNAUTHORIZED",
    expectedKey: "errorRecovery.unauthorized",
    raw: "JWT signature mismatch at internal/session.ts:91",
  },
  {
    source: "tutors",
    code: "FORBIDDEN",
    expectedKey: "errorRecovery.forbidden",
    raw: "Internal tutor roster ACL violation",
  },
] as const)(
  "conceals raw $source error messages in the denied panel",
  ({ source, code, expectedKey, raw }) => {
    const error = { message: raw, data: { code } };
    if (source === "rows") mocks.adminRequestsError = error;
    else if (source === "legacyReviews")
      mocks.legacy.mockReturnValue({ data: undefined, error });
    else mocks.tutorsError = error;

    render(<StudentRequestBoard />);

    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByText("managementRecovery.denied")).toBeTruthy();
    expect(screen.getByText(expectedKey)).toBeTruthy();
    expect(document.body.textContent).not.toContain(raw);
  },
);

it("maps background query errors to safe localized alerts without leaking raw error messages", () => {
  const rawRowsError =
    "SQLITE_ERROR: no such column: internal_debug_flag at line 42";
  const rawLegacyError =
    "Failed to fetch http://10.0.0.12:5432/internal-trpc-endpoint";
  mocks.adminRequestsError = {
    message: rawRowsError,
    data: { code: "INTERNAL_SERVER_ERROR" },
  };
  mocks.legacy.mockReturnValue({
    data: [],
    error: { message: rawLegacyError },
  });

  render(<StudentRequestBoard />);

  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(2);
  expect(screen.getByText("errorRecovery.internal")).toBeTruthy();
  expect(screen.getByText("errorRecovery.network")).toBeTruthy();
  expect(document.body.textContent).not.toContain(rawRowsError);
  expect(document.body.textContent).not.toContain(rawLegacyError);
});

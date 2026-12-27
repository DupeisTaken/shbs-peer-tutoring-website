/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { TRPCClientError } from "@trpc/client";
import messages from "../../messages/en.json";
import { IDENTITY_CHECK_INTERVAL_MS, TRPCReactProvider } from "./react";
import { retryQuery } from "./query-client";
import { sessionIdentity } from "~/lib/session-identity";
import {
  useSessionPageScroll,
  useSessionViewVerified,
} from "~/app/_components/session-view-state";
import { Modal } from "~/app/_components/ui/modal";
import { StatusToast } from "~/app/_components/ui/top-toast";
import {
  resetUnsavedChangesPromptSuppression,
  useUnsavedChangesGuard,
} from "~/app/_components/use-unsaved-changes-guard";
import {
  clearLocalSignOutInProgress,
  isLocalSignOutInProgress,
  markLocalSignOutInProgress,
} from "~/lib/client-server-action";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";

const route = vi.hoisted(() => ({ pathname: "/admin/approvals" }));
vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    usePathname: () =>
      useSyncExternalStore(
        (callback) => {
          window.addEventListener("test-route", callback);
          return () => window.removeEventListener("test-route", callback);
        },
        () => route.pathname,
      ),
  };
});
function navigate(pathname: string) {
  route.pathname = pathname;
  fireEvent(window, new Event("test-route"));
}
vi.mock("~/app/_components/approval-notice", () => ({
  ApprovalNotice: () => null,
}));
vi.mock("~/app/_components/save-notifications", () => ({
  NotificationViewport: ({ children }: { children: React.ReactNode }) =>
    children,
  SaveNotifications: () => null,
}));
beforeEach(() => {
  route.pathname = "/admin/approvals";
});
afterEach(() => {
  cleanup();
  resetUnsavedChangesPromptSuppression();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  document.documentElement.scrollTop = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Probe() {
  const client = useQueryClient();
  const data = useQuery({
    queryKey: ["private"],
    queryFn: () => "network",
    enabled: false,
  });
  return (
    <>
      <p>{data.data ?? "No previous data"}</p>
      <button
        onClick={() =>
          client.setQueryData(["private"], "Previous account private rows")
        }
      >
        Cache
      </button>
    </>
  );
}
function view(id: string, role: string) {
  return (
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider
        identity={sessionIdentity({ user: { id }, role, tutorId: null })}
      >
        <Probe />
      </TRPCReactProvider>
    </NextIntlClientProvider>
  );
}
it("replaces identity-dependent queries on account changes and same-account role changes", async () => {
  const rendered = render(view("head", "HEAD"));
  fireEvent.click(screen.getByRole("button", { name: "Cache" }));
  await screen.findByText("Previous account private rows");
  rendered.rerender(view("coordinator", "COORDINATOR"));
  expect(screen.getByText("No previous data")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cache" }));
  await screen.findByText("Previous account private rows");
  rendered.rerender(view("coordinator", "ADMIN"));
  expect(screen.getByText("No previous data")).toBeTruthy();
});

it("does not retry forbidden/unauthenticated calls, but permits bounded transient recovery", () => {
  for (const code of ["FORBIDDEN", "UNAUTHORIZED", "PRECONDITION_FAILED"]) {
    const error = TRPCClientError.from({
      error: { message: code, code: -32001, data: { code } },
    });
    expect(retryQuery(0, error)).toBe(false);
  }
  expect(retryQuery(0, new Error("Network disconnected"))).toBe(true);
  expect(retryQuery(2, new Error("Still disconnected"))).toBe(false);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const identity = "synthetic-head";
const response = (value = identity) =>
  ({ ok: true, json: async () => ({ identity: value }) }) as Response;
function backgroundView(
  queryFn: () => Promise<string>,
  capture: (client: QueryClient) => void,
  staleTime = 0,
) {
  function Background() {
    const client = useQueryClient();
    capture(client);
    const query = useQuery({
      queryKey: ["background"],
      queryFn,
      staleTime,
      initialData: "Cached rows",
      retryDelay: 1,
    });
    return (
      <>
        <p>{query.data}</p>
        <input aria-label="Draft" defaultValue="Initial draft" />
      </>
    );
  }
  return (
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider identity={identity}>
        <Background />
      </TRPCReactProvider>
    </NextIntlClientProvider>
  );
}
function contentWrapper() {
  const field = screen.getByLabelText("Draft");
  const wrapper = field.closest("[style]");
  if (!(wrapper instanceof HTMLElement)) {
    throw new Error("Expected identity wrapper element");
  }
  return wrapper;
}
function contentVisible() {
  const wrapper = contentWrapper();
  expect(wrapper.style.display).toBe("contents");
  const concealed =
    wrapper.style.visibility === "hidden" &&
    wrapper.getAttribute("aria-hidden") === "true" &&
    wrapper.hasAttribute("inert") &&
    wrapper.hasAttribute("data-identity-checking");
  const visible =
    wrapper.style.visibility === "" &&
    !wrapper.hasAttribute("aria-hidden") &&
    !wrapper.hasAttribute("inert") &&
    !wrapper.hasAttribute("data-identity-checking");
  expect(concealed || visible).toBe(true);
  return visible;
}
it("restores mounted edits as soon as identity is verified, while an unrelated query stays pending", async () => {
  const session = deferred<Response>();
  const slow = deferred<string>();
  const fetcher = vi.fn().mockReturnValue(session.promise);
  vi.stubGlobal("fetch", fetcher);
  const query = vi.fn().mockReturnValue(slow.promise);
  const ui = backgroundView(query, () => undefined);
  render(ui);
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Unsaved edit" },
  });
  navigate("/admin/policies");
  expect(contentVisible()).toBe(false);
  expect(screen.getByRole("status").textContent).toBe(messages.common.loading);
  await act(async () => session.resolve(response()));
  expect(contentVisible()).toBe(true);
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(
    "Unsaved edit",
  );
  expect(query).toHaveBeenCalledTimes(1);
  await act(async () => slow.resolve("Updated rows"));
  await screen.findByText("Updated rows");
});
it("shares checks across rapid routes, focus and visibility and never aborts the restoring request", async () => {
  const session = deferred<Response>();
  const fetcher = vi.fn().mockReturnValue(session.promise);
  vi.stubGlobal("fetch", fetcher);
  const ui = backgroundView(
    async () => "Fresh rows",
    () => undefined,
    Infinity,
  );
  render(ui);
  fireEvent(window, new Event("focus"));
  navigate("/admin/policies");
  navigate("/admin/activity");
  fireEvent(document, new Event("visibilitychange"));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect((fetcher.mock.calls[0]![1] as RequestInit).signal?.aborted).toBe(
    false,
  );
  await act(async () => session.resolve(response()));
  expect(contentVisible()).toBe(true);
});
it("does not refetch fresh data on navigation or focus", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response()));
  const query = vi.fn().mockResolvedValue("Refetched");
  const ui = backgroundView(query, () => undefined, Infinity);
  render(ui);
  await act(async () => {
    fireEvent(window, new Event("focus"));
  });
  expect(query).not.toHaveBeenCalled();
  expect(contentVisible()).toBe(true);
});
it.each(["precondition", "transient"])(
  "does not wait for %s query failures and applies the appropriate retry budget",
  async (kind) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response()));
    const failure =
      kind === "precondition"
        ? TRPCClientError.from({
            error: {
              message: "Missing publication",
              code: -32012,
              data: { code: "PRECONDITION_FAILED" },
            },
          })
        : new Error("Temporary network error");
    const pending = deferred<string>();
    const query = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValue(failure);
    render(backgroundView(query, () => undefined));
    await act(async () => {
      fireEvent(window, new Event("focus"));
    });
    expect(contentVisible()).toBe(true);
    await act(async () => pending.reject(failure));
    await waitFor(() =>
      expect(query).toHaveBeenCalledTimes(kind === "precondition" ? 1 : 3),
    );
    expect(contentVisible()).toBe(true);
  },
);
it.each([
  "other-account",
  "same-account-new-role",
  "anonymous",
  "failed",
  "malformed",
])(
  "discards private cache and keeps it hidden on %s verification",
  async (result) => {
    const pending = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(pending.promise));
    let client!: QueryClient;
    render(
      backgroundView(
        async () => "Private rows",
        (value) => {
          client = value;
        },
        Infinity,
      ),
    );
    fireEvent(window, new Event("focus"));
    await act(async () => {
      if (result === "failed") pending.reject(new Error("Session unavailable"));
      else if (result === "malformed")
        pending.resolve({
          ok: true,
          json: async () => ({ identity: 42 }),
        } as Response);
      else pending.resolve(response(result));
    });
    expect(client.getQueryData(["background"])).toBeUndefined();
    expect(contentVisible()).toBe(false);
  },
);
it("aborts unmounted identity checks and ignores late responses", async () => {
  const pending = deferred<Response>();
  const fetcher = vi.fn().mockReturnValue(pending.promise);
  vi.stubGlobal("fetch", fetcher);
  const view = render(
    backgroundView(
      async () => "Old rows",
      () => undefined,
    ),
  );
  fireEvent(window, new Event("focus"));
  view.unmount();
  expect((fetcher.mock.calls[0]![1] as RequestInit).signal?.aborted).toBe(true);
  render(
    backgroundView(
      async () => "New rows",
      () => undefined,
      Infinity,
    ),
  );
  await act(async () => pending.resolve(response("other-account")));
  expect(contentVisible()).toBe(true);
});

it("checks an idle visible tab quietly and retains its draft without refetching data", async () => {
  vi.useFakeTimers();
  const pending = deferred<Response>();
  const fetcher = vi.fn().mockReturnValue(pending.promise);
  vi.stubGlobal("fetch", fetcher);
  const query = vi.fn().mockResolvedValue("New rows");
  render(backgroundView(query, () => undefined, Infinity));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Unsaved edit" } });
  await act(async () => vi.advanceTimersByTimeAsync(IDENTITY_CHECK_INTERVAL_MS));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(contentVisible()).toBe(true);
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => pending.resolve(response()));
  expect(contentVisible()).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("Unsaved edit");
  expect(query).not.toHaveBeenCalled();
});

it("shares a quiet pending check with focus and detects a same-account access generation change", async () => {
  vi.useFakeTimers();
  const pending = deferred<Response>();
  const fetcher = vi.fn().mockReturnValue(pending.promise);
  vi.stubGlobal("fetch", fetcher);
  let client!: QueryClient;
  render(backgroundView(async () => "Rows", (value) => { client = value; }, Infinity));
  await act(async () => vi.advanceTimersByTimeAsync(IDENTITY_CHECK_INTERVAL_MS));
  fireEvent(window, new Event("focus"));
  expect(contentVisible()).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => pending.resolve(response("same-account-new-history-revision")));
  expect(client.getQueryData(["background"])).toBeUndefined();
  expect(contentVisible()).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(IDENTITY_CHECK_INTERVAL_MS * 2));
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("does not start identity polling while hidden, and resumes with a checked focus", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const fetcher = vi.fn().mockResolvedValue(response());
  vi.stubGlobal("fetch", fetcher);
  render(backgroundView(async () => "Rows", () => undefined, Infinity));
  await act(async () => vi.advanceTimersByTimeAsync(IDENTITY_CHECK_INTERVAL_MS * 3));
  expect(fetcher).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  await act(async () => fireEvent(document, new Event("visibilitychange")));
  expect(fetcher).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  await act(async () => vi.advanceTimersByTimeAsync(IDENTITY_CHECK_INTERVAL_MS * 3));
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("conceals the cache when a quiet identity check fails", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
  let client!: QueryClient;
  render(backgroundView(async () => "Rows", (value) => { client = value; }, Infinity));
  await act(async () => vi.advanceTimersByTimeAsync(IDENTITY_CHECK_INTERVAL_MS));
  expect(client.getQueryData(["background"])).toBeUndefined();
  expect(contentVisible()).toBe(false);
});

it.each(["query", "mutation"])(
  "conceals private data on an unauthorized %s and rejects a late identity success",
  async (kind) => {
    const pending = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(pending.promise));
    let client!: QueryClient;
    render(backgroundView(async () => "Rows", (value) => { client = value; }, Infinity));
    fireEvent(window, new Event("focus"));
    const error = TRPCClientError.from({
      error: { message: "Session expired", code: -32001, data: { code: "UNAUTHORIZED" } },
    });
    await act(async () => {
      if (kind === "query")
        await client.fetchQuery({
          queryKey: ["rejected"], queryFn: async () => { throw error; }, retry: false,
        }).catch(() => undefined);
      else
        await client.getMutationCache().build(client, {
          mutationFn: async () => { throw error; },
        }).execute(undefined).catch(() => undefined);
    });
    expect(client.getQueryData(["background"])).toBeUndefined();
    expect(contentVisible()).toBe(false);
    // A check started before the rejected request cannot restore stale data.
    await act(async () => pending.resolve(response()));
    expect(contentVisible()).toBe(false);
  },
);

it("conceals an unauthorized read while the tab stays focused on the same route", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  let client!: QueryClient;
  render(backgroundView(async () => "Rows", (value) => { client = value; }, Infinity));
  const error = TRPCClientError.from({
    error: { message: "Session expired", code: -32001, data: { code: "UNAUTHORIZED" } },
  });
  await act(async () => {
    await client.fetchQuery({
      queryKey: ["revoked"], queryFn: async () => { throw error; }, retry: false,
    }).catch(() => undefined);
  });
  expect(client.getQueryData(["background"])).toBeUndefined();
  expect(contentVisible()).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

it("conceals a quiet identity check that never responds", async () => {
  vi.useFakeTimers();
  const pending = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(pending.promise));
  render(backgroundView(async () => "Rows", () => undefined, Infinity));
  await act(async () => vi.advanceTimersByTimeAsync(IDENTITY_CHECK_INTERVAL_MS));
  expect(contentVisible()).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(contentVisible()).toBe(false);
  await act(async () => pending.resolve(response()));
  expect(contentVisible()).toBe(false);
});

it("replaces cached data after reauthentication to the same account with a new generation", async () => {
  const account = { user: { id: "same" }, role: "TUTOR", tutorId: "same-tutor" };
  const renderGeneration = (revision: number) => (
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider identity={sessionIdentity({
        ...account, sessionVersion: revision, historyAccessRevision: revision,
      })}><Probe /></TRPCReactProvider>
    </NextIntlClientProvider>
  );
  const ui = render(renderGeneration(1));
  fireEvent.click(screen.getByRole("button", { name: "Cache" }));
  await screen.findByText("Previous account private rows");
  ui.rerender(renderGeneration(2));
  expect(screen.getByText("No previous data")).toBeTruthy();
});

it("keeps layout and scroll state stable across same-route focus checks behind a fixed privacy curtain", async () => {
  window.history.replaceState(null, "", "/admin/approvals");
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const flushFrames = () =>
    act(() => {
      for (let pass = 0; pass < 2; pass++) {
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach((callback) => callback(0));
      }
    });
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 390,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: 600,
  });
  Object.defineProperty(document, "scrollingElement", {
    configurable: true,
    value: document.documentElement,
  });
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    value: 2400,
  });
  const key = viewStateKey(
    identity,
    "/admin/approvals",
    "scroll:focus-check",
    ":mobile",
  );
  // Seed a stale saved offset to verify same-route focus checks do not re-run
  // route-entry scroll restoration over the user's current position.
  writeViewState(window.sessionStorage, key, 120);
  document.documentElement.scrollTop = 940;

  const session = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(session.promise));

  const verifiedStates: boolean[] = [];
  function ScrollStateProbe() {
    const verified = useSessionViewVerified();
    verifiedStates.push(verified);
    useSessionPageScroll({ id: "focus-check", ready: true });
    return <input aria-label="Draft" defaultValue="Initial draft" />;
  }

  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider identity={identity}>
        <ScrollStateProbe />
      </TRPCReactProvider>
    </NextIntlClientProvider>,
  );
  // Simulate user gesture after initial mount so current scroll position owns the page.
  fireEvent.wheel(window);
  document.documentElement.scrollTop = 940;
  flushFrames();
  verifiedStates.length = 0;

  fireEvent(window, new Event("focus"));
  expect(contentVisible()).toBe(false);
  expect(contentWrapper().style.display).toBe("contents");
  const status = screen.getByRole("status");
  expect(status.parentElement?.className).toContain("fixed");
  expect(status.parentElement?.className).toContain("inset-0");
  // Same-route focus verification keeps the route verified while inert so
  // scroll and hash-arrival effects do not tear down or jump the viewport.
  expect(verifiedStates.every(Boolean)).toBe(true);
  flushFrames();
  expect(document.documentElement.scrollTop).toBe(940);

  await act(async () => session.resolve(response()));
  expect(contentVisible()).toBe(true);
  expect(screen.queryByRole("status")).toBeNull();
  expect(verifiedStates.every(Boolean)).toBe(true);
  flushFrames();
  expect(document.documentElement.scrollTop).toBe(940);
});

it("conceals portaled native dialogs behind the privacy curtain and prevents dismissal while checking", async () => {
  const session = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(session.promise));
  const onClose = vi.fn();

  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider identity={identity}>
        <input aria-label="Draft" defaultValue="Background draft" />
        <Modal
          title="Private details"
          onClose={onClose}
          footer={
            <button type="button" onClick={onClose}>
              Close
            </button>
          }
        >
          <p>Sensitive record body</p>
        </Modal>
      </TRPCReactProvider>
    </NextIntlClientProvider>,
  );

  const dialog = document.body.querySelector("dialog");
  if (!(dialog instanceof HTMLDialogElement)) {
    throw new Error("Expected portaled dialog element");
  }
  expect(dialog.hasAttribute("data-identity-checking")).toBe(false);
  expect(dialog.hasAttribute("inert")).toBe(false);
  expect(dialog.style.visibility).toBe("");

  fireEvent(window, new Event("focus"));
  expect(contentVisible()).toBe(false);
  expect(dialog.hasAttribute("data-identity-checking")).toBe(true);
  expect(dialog.hasAttribute("inert")).toBe(true);
  expect(dialog.getAttribute("aria-hidden")).toBe("true");
  expect(dialog.style.visibility).toBe("hidden");
  expect(dialog.getAttribute("closedby")).toBe("none");

  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(onClose).not.toHaveBeenCalled();

  await act(async () => session.resolve(response()));
  expect(contentVisible()).toBe(true);
  expect(dialog.hasAttribute("data-identity-checking")).toBe(false);
  expect(dialog.hasAttribute("inert")).toBe(false);
  expect(dialog.hasAttribute("aria-hidden")).toBe(false);
  expect(dialog.style.visibility).toBe("");
  expect(dialog.getAttribute("closedby")).toBe("closerequest");
});

it("marks session view unverified during route bounces and after identity discard", async () => {
  const session = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(session.promise));

  function VerifiedProbe() {
    const verified = useSessionViewVerified();
    return (
      <>
        <p data-testid="verified">{verified ? "yes" : "no"}</p>
        <input aria-label="Draft" defaultValue="Initial draft" />
      </>
    );
  }

  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider identity={identity}>
        <VerifiedProbe />
      </TRPCReactProvider>
    </NextIntlClientProvider>,
  );
  expect(screen.getByTestId("verified").textContent).toBe("yes");

  // Rapid bounce /admin/approvals -> /admin/policies -> /admin/approvals before
  // verification settles must stay unverified until the shared check resolves.
  navigate("/admin/policies");
  expect(screen.getByTestId("verified").textContent).toBe("no");
  navigate("/admin/approvals");
  expect(screen.getByTestId("verified").textContent).toBe("no");

  await act(async () => session.resolve(response()));
  expect(screen.getByTestId("verified").textContent).toBe("yes");

  // A mismatched focus check discards the session and immediately clears verified.
  const mismatch = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(mismatch.promise));
  fireEvent(window, new Event("focus"));
  expect(contentVisible()).toBe(false);
  await act(async () => mismatch.resolve(response("other-account")));
  expect(contentVisible()).toBe(false);
  expect(screen.getByTestId("verified").textContent).toBe("no");
});

it("checks anonymous pages quietly on focus and navigation while still discarding if another tab signs in", async () => {
  const quietCheck = deferred<Response>();
  const fetcher = vi.fn().mockReturnValueOnce(quietCheck.promise);
  vi.stubGlobal("fetch", fetcher);

  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider identity="anonymous">
        <input aria-label="Draft" defaultValue="Public signup draft" />
      </TRPCReactProvider>
    </NextIntlClientProvider>,
  );

  fireEvent(window, new Event("focus"));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(contentVisible()).toBe(true);
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => quietCheck.resolve(response("anonymous")));
  expect(contentVisible()).toBe(true);

  const navCheck = deferred<Response>();
  fetcher.mockReturnValueOnce(navCheck.promise);
  navigate("/signup");
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(contentVisible()).toBe(true);
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => navCheck.resolve(response("anonymous")));
  expect(contentVisible()).toBe(true);

  const signedIn = deferred<Response>();
  fetcher.mockReturnValueOnce(signedIn.promise);
  fireEvent(window, new Event("focus"));
  expect(contentVisible()).toBe(true);
  await act(async () => signedIn.resolve(response("signed-in-account")));
  expect(contentVisible()).toBe(false);
  expect(screen.getByRole("status").textContent).toBe(messages.common.loading);
});

it("restores input focus and selection range after same-identity privacy-curtain verification", async () => {
  const session = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(session.promise));

  render(backgroundView(async () => "Rows", () => undefined, Infinity));
  const input = screen.getByLabelText<HTMLInputElement>("Draft");
  input.focus();
  input.setSelectionRange(2, 7, "backward");
  expect(document.activeElement).toBe(input);

  fireEvent(window, new Event("focus"));
  expect(contentVisible()).toBe(false);

  // Simulate real browser blur caused by `inert` + `visibility: hidden`,
  // and verify overlapping focus/visibility events do not overwrite saved focus.
  input.blur();
  expect(document.activeElement).toBe(document.body);
  fireEvent(document, new Event("visibilitychange"));

  await act(async () => session.resolve(response()));
  expect(contentVisible()).toBe(true);
  expect(document.activeElement).toBe(input);
  expect(input.selectionStart).toBe(2);
  expect(input.selectionEnd).toBe(7);
  expect(input.selectionDirection).toBe("backward");
});

it("verifies live identity before discarding on session-identity-invalidated", async () => {
  const sameCheck = deferred<Response>();
  const mismatchCheck = deferred<Response>();
  const fetcher = vi
    .fn()
    .mockReturnValueOnce(sameCheck.promise)
    .mockReturnValueOnce(mismatchCheck.promise);
  vi.stubGlobal("fetch", fetcher);

  let client!: QueryClient;
  render(
    backgroundView(
      async () => "Private rows",
      (value) => {
        client = value;
      },
      Infinity,
    ),
  );

  // Wildcard auth-revoke for another user: verifies live and preserves mounted state.
  fireEvent(window, new Event("session-identity-invalidated"));
  expect(contentVisible()).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => sameCheck.resolve(response()));
  expect(contentVisible()).toBe(true);
  expect(client.getQueryData(["background"])).toBe("Cached rows");

  // Genuine revocation: verifies live, sees mismatch, discards cache and keeps curtain up.
  fireEvent(window, new Event("session-identity-invalidated"));
  expect(contentVisible()).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => mismatchCheck.resolve(response("anonymous")));
  expect(contentVisible()).toBe(false);
  expect(client.getQueryData(["background"])).toBeUndefined();
});

it("passes live checkingIdentity to NotificationViewport and suppresses unsaved-changes beforeunload prompts synchronously on discardIdentity (not same-identity verification)", async () => {
  const sameCheck = deferred<Response>();
  const mismatchCheck = deferred<Response>();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockReturnValueOnce(sameCheck.promise)
      .mockReturnValueOnce(mismatchCheck.promise),
  );

  function DirtyGuardedView() {
    useUnsavedChangesGuard(true);
    return (
      <>
        <input aria-label="Draft" defaultValue="Unsaved work" />
        <StatusToast tone="warning" autoDismiss={false}>
          Queued notice
        </StatusToast>
      </>
    );
  }

  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider identity={identity}>
        <DirtyGuardedView />
      </TRPCReactProvider>
    </NextIntlClientProvider>,
  );

  const viewport = document.querySelector<HTMLElement>("[data-toast-viewport]")!;
  expect(viewport).toBeTruthy();
  expect(viewport.hasAttribute("inert")).toBe(false);

  // Temporary same-identity focus check conceals NotificationViewport via live IdentityCurtainContext
  // without treating verification as permanent identity discard.
  fireEvent(window, new Event("focus"));
  expect(viewport.hasAttribute("data-identity-checking")).toBe(true);
  expect(viewport.hasAttribute("inert")).toBe(true);
  expect(viewport.getAttribute("aria-hidden")).toBe("true");
  expect(viewport.style.visibility).toBe("hidden");

  const duringCheckUnload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(duringCheckUnload);
  expect(duringCheckUnload.defaultPrevented).toBe(true);

  await act(async () => sameCheck.resolve(response()));
  expect(viewport.hasAttribute("inert")).toBe(false);
  expect(viewport.style.visibility).toBe("");

  const afterSameCheckUnload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(afterSameCheckUnload);
  expect(afterSameCheckUnload.defaultPrevented).toBe(true);

  // Authoritative identity mismatch triggers discardIdentity(): beforeunload must be suppressed synchronously!
  fireEvent(window, new Event("focus"));
  await act(async () => mismatchCheck.resolve(response("other-account")));
  expect(viewport.hasAttribute("inert")).toBe(true);
  const discardUnload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(discardUnload);
  expect(discardUnload.defaultPrevented).toBe(false);
});

it("handles transient 503 on /api/session-identity without reloading or wiping anonymous/signed-in drafts, and recovers on retry", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => {
        throw new SyntaxError("Unexpected token '<'");
      },
    })
    .mockResolvedValueOnce(response(identity));
  vi.stubGlobal("fetch", fetcher);

  const posted: unknown[] = [];
  class SpyChannel {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    postMessage(msg: unknown) {
      posted.push(msg);
    }
    close() {
      return undefined;
    }
  }
  vi.stubGlobal("BroadcastChannel", SpyChannel);

  render(backgroundView(async () => "Fresh rows", () => undefined, Infinity));
  const input = screen.getByLabelText<HTMLInputElement>("Draft");
  fireEvent.change(input, { target: { value: "Critical unsaved draft" } });

  // Focus check hits transient 503: privacy curtain stays up, Retry UI renders,
  // NO invalidated broadcast is sent, and the mounted DOM draft stays intact.
  await act(async () => {
    fireEvent(window, new Event("focus"));
  });
  expect(contentVisible()).toBe(false);
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(
    posted.some(
      (msg) => (msg as { type?: string })?.type === "invalidated",
    ),
  ).toBe(false);

  // Clicking Try again re-verifies identity, lifts curtain, and preserves draft.
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.uiPatterns.retry }),
    );
  });
  expect(contentVisible()).toBe(true);
  expect(input.value).toBe("Critical unsaved draft");
});

it("keeps anonymous pages visible and preserves drafts across transient 503 on /api/session-identity", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({}),
    }),
  );
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TRPCReactProvider identity="anonymous">
        <input aria-label="Draft" defaultValue="Public signup draft" />
      </TRPCReactProvider>
    </NextIntlClientProvider>,
  );
  const input = screen.getByLabelText<HTMLInputElement>("Draft");
  fireEvent.change(input, { target: { value: "Anonymous form progress" } });
  await act(async () => {
    fireEvent(window, new Event("focus"));
  });
  expect(contentVisible()).toBe(true);
  expect(input.value).toBe("Anonymous form progress");
});

it("invalidates signed-in tabs on wildcard BroadcastChannel sign-out signal", async () => {
  const channels: Array<{
    onmessage: ((event: MessageEvent<unknown>) => void) | null;
  }> = [];
  class SharedChannel {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    constructor() {
      channels.push(this);
    }
    postMessage() {
      return undefined;
    }
    close() {
      return undefined;
    }
  }
  vi.stubGlobal("BroadcastChannel", SharedChannel);

  let client!: QueryClient;
  render(
    backgroundView(
      async () => "Rows",
      (value) => {
        client = value;
      },
      Infinity,
    ),
  );
  expect(contentVisible()).toBe(true);
  await act(async () => {
    channels[0]?.onmessage?.(
      new MessageEvent("message", {
        data: { type: "invalidated", identity: "*" },
      }),
    );
  });
  expect(client.getQueryData(["background"])).toBeUndefined();
  expect(contentVisible()).toBe(false);
});

it("suppresses immediate reload during voluntary local sign-out, clears on unmount, and falls back if sign-out fails", async () => {
  const reloadSpy = vi.fn();
  const originalLocation = window.location;
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...originalLocation, reload: reloadSpy },
  });
  const channels: Array<{
    onmessage: ((event: MessageEvent<unknown>) => void) | null;
  }> = [];
  class SharedChannel {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    constructor() {
      channels.push(this);
    }
    postMessage() {
      return undefined;
    }
    close() {
      return undefined;
    }
  }
  vi.stubGlobal("BroadcastChannel", SharedChannel);

  try {
    // 1) Normal sign-out: clears cache without immediate reload, then unmount clears local sign-out flag.
    let client1!: QueryClient;
    const first = render(
      backgroundView(
        async () => "Rows",
        (value) => {
          client1 = value;
        },
        Infinity,
      ),
    );
    markLocalSignOutInProgress();
    await act(async () => {
      channels[0]?.onmessage?.(
        new MessageEvent("message", {
          data: { type: "invalidated", identity: "*" },
        }),
      );
    });
    expect(client1.getQueryData(["background"])).toBeUndefined();
    expect(reloadSpy).not.toHaveBeenCalled();
    first.unmount();
    expect(isLocalSignOutInProgress()).toBe(false);

    // 2) Failed sign-out while still mounted: executes deferred fallback reload instead of deadlocking.
    render(
      backgroundView(
        async () => "Rows",
        () => undefined,
        Infinity,
      ),
    );
    markLocalSignOutInProgress();
    await act(async () => {
      channels[1]?.onmessage?.(
        new MessageEvent("message", {
          data: { type: "invalidated", identity: "*" },
        }),
      );
    });
    expect(reloadSpy).not.toHaveBeenCalled();
    clearLocalSignOutInProgress("failed");
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  } finally {
    clearLocalSignOutInProgress("settled");
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  }
});

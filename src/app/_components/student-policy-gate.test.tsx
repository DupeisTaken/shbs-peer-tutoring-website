// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { StudentPolicyGate } from "./student-policy-gate";
const mocks = vi.hoisted(() => ({
  focusVersion: 0,
  status: vi.fn(),
  refetch: vi.fn(),
  accept: vi.fn(),
  prepare: vi.fn(),
  cancelTicket: vi.fn(),
  invalidate: vi.fn(),
  reset: vi.fn(),
  path: "/student",
  search: "",
  locale: "en",
  error: null as { message: string } | null,
  onSuccess: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => mocks.path,
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock("next-intl", () => ({
  useLocale: () => mocks.locale,
  useTranslations: () => (key: string) => key,
}));
vi.mock("~/trpc/react", () => ({
  useIdentityFocus: () => mocks.focusVersion,
  api: {
    useUtils: () => ({
      studentWorkflow: { policyStatus: { invalidate: mocks.invalidate } },
      student: { policy: { invalidate: mocks.invalidate } },
      account: { me: { invalidate: mocks.invalidate } },
    }),
    studentWorkflow: {
      policyStatus: { useQuery: mocks.status },
      acceptPolicy: {
        useMutation: (options: { onSuccess: () => Promise<void> }) => {
          mocks.onSuccess = options.onSuccess;
          return {
            mutate: mocks.accept,
            mutateAsync: mocks.accept,
            error: mocks.error,
            reset: mocks.reset,
            isPending: false,
          };
        },
      },
      cancelAction: { useMutation: () => ({ mutate: mocks.cancelTicket }) },
      prepareAction: {
        useMutation: () => ({
          mutateAsync: mocks.prepare,
          reset: vi.fn(),
        }),
      },
    },
  },
}));
const policy = (revision = "current") => ({
  state: "review",
  slug: "tutee-policy",
  revision,
  documents: [
    { locale: "en", title: "English rules", body: "Exact rules" },
    { locale: "zh", title: "中文守则", body: "准确原文" },
  ],
});
// jsdom has no layout. Model the policy viewport explicitly; observer callbacks
// let tests exercise real layout changes without timers or a browser process.
let viewportHeight = 400;
let documentHeight = 200;
let resizeCallbacks: (() => void)[] = [];
const disconnect = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  mocks.prepare.mockImplementation(async () => ({
    id: "ticket",
    serverNow: new Date(),
    readyAt: new Date(Date.now() + 5000),
    expiresAt: new Date(Date.now() + 30 * 60_000),
  }));
  mocks.focusVersion = 0;
  mocks.path = "/student";
  mocks.search = "";
  mocks.locale = "en";
  mocks.error = null;
  viewportHeight = 400;
  documentHeight = 200;
  resizeCallbacks = [];
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    () => viewportHeight,
  );
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    () => documentHeight,
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback);
      }
      observe = vi.fn();
      disconnect = disconnect;
    },
  );
  mocks.refetch.mockResolvedValue({ data: policy(), error: null });
  mocks.status.mockReturnValue({ data: policy(), refetch: mocks.refetch });
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["/about", "/privacy", "/unsubscribe", "/request-appeal"])(
  "leaves %s usable despite outstanding agreements or errors",
  async (path) => {
    mocks.path = path;
    const view = render(<StudentPolicyGate />);
    await act(async () => undefined);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.status).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ enabled: false }),
    );
    expect(mocks.refetch).not.toHaveBeenCalled();
    mocks.status.mockReturnValue({
      error: { message: "Offline" },
      refetch: mocks.refetch,
    });
    view.rerender(<StudentPolicyGate />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(mocks.accept).not.toHaveBeenCalled();
  },
);

it.each(["tutor-policy", "tutee-policy"])(
  "%s requires reaching the policy bottom and explicit agreement before acceptance",
  async (slug) => {
    documentHeight = 1200;
    mocks.status.mockReturnValue({
      data: { ...policy(), slug },
      refetch: mocks.refetch,
    });
    render(<StudentPolicyGate />);
    const region = screen.getByRole("region", { name: "English rules" });
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox");
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.checked).toBe(false);
    expect(screen.getByText("policyAgree").className).toContain(
      "text-slate-600",
    );
    expect(checkbox.getAttribute("aria-describedby")).toBe(
      screen.getByText("policyScrollHint").id,
    );
    expect(region.tabIndex).toBe(0);
    fireEvent.click(screen.getByText("policyAgree"));
    fireEvent.click(checkbox);
    fireEvent.keyDown(checkbox, { key: " " });
    expect(checkbox.checked).toBe(false);
    // Neither scrolling the surrounding dialog nor waiting out the timer unlocks consent.
    fireEvent.scroll(screen.getByRole("dialog"), {
      target: { scrollTop: 1200 },
    });
    await act(async () => undefined);
  await act(() => vi.advanceTimersByTime(5000));
    fireEvent.click(screen.getByRole("button", { name: "confirm" }));
    expect(mocks.accept).not.toHaveBeenCalled();
    fireEvent.scroll(region, { target: { scrollTop: 790 } });
    expect(checkbox.disabled).toBe(true);
    // Fractional measurements just above the end must not strand the reader.
    fireEvent.scroll(region, { target: { scrollTop: 797.5 } });
    expect(checkbox.disabled).toBe(false);
    expect(checkbox.checked).toBe(false);
    expect(screen.queryByText("policyScrollHint")).toBeNull();
    expect(screen.getByText("policyAgree").className).toContain(
      "text-slate-900",
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "confirm" })
        .disabled,
    ).toBe(true);
    fireEvent.scroll(region, { target: { scrollTop: 0 } });
    expect(checkbox.disabled).toBe(false);
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "confirm" }));
    expect(mocks.accept).toHaveBeenCalledExactlyOnceWith({
      slug,
      revision: "current",
      agreed: true,
      ticket: "ticket",
    });
  },
);

it("unlocks visible short policies and observes viewport/content resizing, with cleanup", () => {
  viewportHeight = 0;
  const view = render(<StudentPolicyGate />);
  expect(screen.getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
  viewportHeight = 100;
  act(() => resizeCallbacks.forEach((callback) => callback()));
  expect(screen.getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
  viewportHeight = 400;
  act(() => resizeCallbacks.forEach((callback) => callback()));
  expect(screen.getByRole<HTMLInputElement>("checkbox").disabled).toBe(false);
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  view.unmount();
  expect(disconnect).toHaveBeenCalled();
});

it.each(["slug", "revision", "locale", "body"])(
  "resets read and agreement state when %s changes",
  async (change) => {
    documentHeight = 1200;
    const view = render(<StudentPolicyGate />);
    await act(async () => undefined);
    fireEvent.scroll(screen.getByRole("region"), {
      target: { scrollTop: 800 },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    const replacement = policy();
    if (change === "slug") replacement.slug = "tutor-policy";
    if (change === "revision") replacement.revision = "newer";
    if (change === "locale") mocks.locale = "zh";
    if (change === "body")
      replacement.documents[0]!.body = "Replaced policy content";
    mocks.status.mockReturnValue({ data: replacement, refetch: mocks.refetch });
    view.rerender(<StudentPolicyGate />);
    await act(async () => undefined);
    expect(screen.getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
    expect(mocks.accept).not.toHaveBeenCalled();
  },
);

it("preserves a review on unchanged refetch, but resets read evidence and consent on footer Refresh or dismissal", async () => {
  documentHeight = 1200;
  const view = render(<StudentPolicyGate />);
  fireEvent.scroll(screen.getByRole("region"), { target: { scrollTop: 800 } });
  fireEvent.click(screen.getByRole("checkbox"));
  mocks.status.mockReturnValue({ data: policy(), refetch: mocks.refetch });
  view.rerender(<StudentPolicyGate />);
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(true);
  const refresh = screen.getByRole("button", { name: "policyRefresh" });
  expect(screen.queryByRole("contentinfo")).toBeNull();
  expect(refresh.closest("footer")).toBeNull();
  expect(refresh.parentElement).toBe(
    screen.getByRole("button", { name: "cancel" }).parentElement,
  );
  fireEvent.click(refresh);
  expect(screen.getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  fireEvent.scroll(screen.getByRole("region"), { target: { scrollTop: 800 } });
  expect(screen.getByRole<HTMLInputElement>("checkbox").disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "policyTitle" }));
  expect(screen.getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
  await act(async () => undefined);
  await act(() => vi.advanceTimersByTime(5000));
  fireEvent.click(screen.getByRole("button", { name: "confirm" }));
  expect(mocks.accept).not.toHaveBeenCalled();
});
it.each(["/", "/student", "/messages", "/my-account", "/settings"])(
  "prompts immediately on %s and permits cancellation without accepting",
  async (path) => {
    mocks.path = path;
    render(<StudentPolicyGate />);
    await act(async () => undefined);
    expect(screen.getByRole("dialog", { name: "policyTitle" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status")).toBeTruthy();
    expect(mocks.accept).not.toHaveBeenCalled();
  },
);
it("requires explicit agreement and the full wait, retries failures and refreshes successful consent", async () => {
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  await act(async () => undefined);
  await act(() => vi.advanceTimersByTime(5000));
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "confirm" }).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "confirm" }));
  expect(mocks.accept).toHaveBeenCalledWith({
    slug: "tutee-policy",
    revision: "current",
    agreed: true,
    ticket: "ticket",
  });
  mocks.error = { message: "Temporary failure" };
  view.rerender(<StudentPolicyGate />);
  expect(screen.getByRole("alert").textContent).toBe("Temporary failure");
  fireEvent.click(screen.getByRole("button", { name: "policyRefresh" }));
  expect(mocks.reset).toHaveBeenCalled();
  await act(async () => undefined);
  expect(mocks.prepare).toHaveBeenCalledTimes(2);
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  await act(async () => mocks.onSuccess?.());
  expect(mocks.invalidate).toHaveBeenCalledTimes(4);
  mocks.status.mockReturnValue({ data: null, refetch: mocks.refetch });
  view.rerender(<StudentPolicyGate />);
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("uses verified focus without duplicate requests and resets consent for a new revision", async () => {
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "cancel" }));
  await act(async () => {
    mocks.focusVersion++;
    view.rerender(<StudentPolicyGate />);
  });
  expect(mocks.refetch).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toBeTruthy();
  mocks.status.mockReturnValue({
    data: policy("new-publication"),
    refetch: mocks.refetch,
  });
  mocks.path = "/messages";
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(mocks.refetch).not.toHaveBeenCalled();
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  expect(mocks.prepare).toHaveBeenLastCalledWith({
    action: "POLICY",
    target: "new-publication",
  });
});
it("uses chosen policy locale, falls back to English and skips accepted/public pages", async () => {
  mocks.locale = "zh";
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(screen.getByText("准确原文")).toBeTruthy();
  mocks.locale = "fr";
  view.rerender(<StudentPolicyGate />);
  expect(screen.getByText("Exact rules")).toBeTruthy();
  mocks.status.mockReturnValue({ data: null, refetch: mocks.refetch });
  view.rerender(<StudentPolicyGate />);
  expect(screen.queryByRole("dialog")).toBeNull();
  mocks.path = "/signup";
  mocks.status.mockReturnValue({ data: policy(), refetch: mocks.refetch });
  view.rerender(<StudentPolicyGate />);
  expect(screen.queryByRole("dialog")).toBeNull();
});
it.each([
  "/privacy",
  "/register",
  "/register-account",
  "/tutee",
  "/tutee/account",
  "/tutee-signup",
  "/tutee-signup/account",
  "/tutor",
  "/tutor-signup",
  "/viewer",
  "/viewer-signup",
  "/crew",
  "/crew-signup",
  "/signup",
  "/signup/account",
  "/onboarding/email",
  "/forgot-password",
  "/reset-password",
])("keeps %s free of cached policy prompts and load errors", async (path) => {
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(screen.getByRole("dialog")).toBeTruthy();

  for (const status of [
    { data: policy(), error: null },
    { data: null, error: { message: "Offline" } },
  ]) {
    const priorRefetches = mocks.refetch.mock.calls.length;
    mocks.path = path;
    mocks.status.mockReturnValue({ ...status, refetch: mocks.refetch });
    view.rerender(<StudentPolicyGate />);
    await act(async () => undefined);
    expect(mocks.status).toHaveBeenLastCalledWith(
      { tuteeEntry: false },
      expect.objectContaining({ enabled: false }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(mocks.refetch).toHaveBeenCalledTimes(priorRefetches);

    // Revisiting an ordinary student route still resumes the policy gate.
    mocks.path = "/student";
    view.rerender(<StudentPolicyGate />);
    expect(mocks.status).toHaveBeenLastCalledWith(
      { tuteeEntry: true },
      expect.objectContaining({ enabled: true }),
    );
    if (status.error) expect(screen.getByRole("status")).toBeTruthy();
    else expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => undefined);
  }
});
it("policy-load errors leave personal screens accessible and offer a retry", async () => {
  mocks.status.mockReturnValue({
    error: { message: "Offline" },
    refetch: mocks.refetch,
  });
  render(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  expect(mocks.refetch).toHaveBeenCalledTimes(1);
});
it("does not carry dismissal across different policies with identical revision text", async () => {
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  fireEvent.click(screen.getByRole("button", { name: "cancel" }));
  mocks.status.mockReturnValue({
    data: { ...policy(), slug: "tutor-policy" },
    refetch: mocks.refetch,
  });
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(mocks.prepare).toHaveBeenLastCalledWith({
    action: "POLICY",
    target: "tutor-policy:current",
  });
});
it("refreshes query-only student tabs without interrupting personal navigation for a dismissed unchanged revision", async () => {
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  fireEvent.click(screen.getByRole("button", { name: "cancel" }));
  mocks.search = "view=messages";
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(mocks.refetch).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  mocks.status.mockReturnValue({
    data: policy("newer"),
    refetch: mocks.refetch,
  });
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(screen.getByRole("dialog")).toBeTruthy();
});

it.each([true, false])(
  "renders setup without retry or consent (manager: %s)",
  async (canManagePolicies) => {
    mocks.status.mockReturnValue({
      data: {
        state: "setup",
        missingSlugs: ["tutor-policy"],
        canManagePolicies,
      },
      refetch: mocks.refetch,
    });
    render(<StudentPolicyGate />);
    await act(async () => undefined);
    expect(screen.getByText("policySetupTitle")).toBeTruthy();
    expect(
      screen.getByText(
        canManagePolicies ? "policySetupManager" : "policySetupParticipant",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "retry" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    const link = screen.queryByRole("link", { name: "policySetupAction" });
    expect(link?.getAttribute("href") ?? null).toBe(
      canManagePolicies ? "/admin/policies" : null,
    );
    expect(mocks.accept).not.toHaveBeenCalled();
  },
);
it("keeps genuine failures retryable even with cached setup data", async () => {
  mocks.status.mockReturnValue({
    data: {
      state: "setup",
      missingSlugs: ["tutor-policy"],
      canManagePolicies: true,
    },
    error: new Error("offline"),
    refetch: mocks.refetch,
  });
  render(<StudentPolicyGate />);
  expect(screen.getByText("policyLoadError")).toBeTruthy();
  const previousRequests = mocks.refetch.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  expect(mocks.refetch).toHaveBeenCalledTimes(previousRequests + 1);
});

it.each(["/history", "/history/claim"])(
  "allows %s without requiring new participation consent",
  (path) => {
    mocks.path = path;
    mocks.status.mockReturnValue({ data: policy(), refetch: mocks.refetch });
    render(<StudentPolicyGate />);
    expect(mocks.status).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ enabled: false }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("policyTitle")).toBeNull();
  },
);


it("ends dismissal on a bypass-route visit without restoring it on return", async () => {
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  fireEvent.click(screen.getByRole("button", { name: "cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  mocks.path = "/privacy";
  view.rerender(<StudentPolicyGate />);
  expect(screen.queryByRole("status")).toBeNull();
  mocks.path = "/student";
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(screen.getByRole("dialog", { name: "policyTitle" })).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  expect(mocks.accept).not.toHaveBeenCalled();
});

it("preserves an active review across verified focus with unchanged policy", async () => {
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  fireEvent.click(screen.getByRole("checkbox"));
  mocks.focusVersion++;
  view.rerender(<StudentPolicyGate />);
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(true);
  expect(mocks.prepare).toHaveBeenCalledTimes(1);
});

it("handles empty documents safely and falls back to documents[0] when English is absent", () => {
  mocks.status.mockReturnValue({
    data: { ...policy(), documents: [] },
    refetch: mocks.refetch,
  });
  const view = render(<StudentPolicyGate />);
  expect(screen.getByRole("alert").textContent).toContain("policyLoadError");
  expect(screen.queryByRole("dialog")).toBeNull();

  mocks.status.mockReturnValue({
    data: {
      ...policy(),
      documents: [{ locale: "zh", title: "中文规则", body: "规则正文" }],
    },
    refetch: mocks.refetch,
  });
  view.rerender(<StudentPolicyGate />);
  expect(screen.getByRole("region", { name: "中文规则" })).toBeTruthy();
});

it("recovers post-accept refresh failure without replaying acceptPolicy and surfaces manual refresh errors", async () => {
  mocks.invalidate.mockRejectedValueOnce(new Error("Refresh offline"));
  render(<StudentPolicyGate />);
  await act(async () => undefined);
  fireEvent.click(screen.getByRole("button", { name: "policyRefresh" }));
  await act(async () => undefined);
  expect(screen.getByRole("alert").textContent).toContain("policyLoadError");

  mocks.invalidate.mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  await act(async () => undefined);
  expect(screen.queryByText("policyLoadError")).toBeNull();
  await act(async () => {
    vi.advanceTimersByTime(5000);
  });

  fireEvent.click(screen.getByRole("checkbox"));
  mocks.invalidate.mockRejectedValueOnce(new Error("Post-accept refresh down"));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "confirm" }));
  });
  await act(async () => {
    await mocks.onSuccess?.();
  });
  expect(mocks.accept).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").textContent).toContain("policyLoadError");

  mocks.invalidate.mockResolvedValue(undefined);
  await act(async () => {
    fireEvent.click(screen.getAllByRole("button", { name: "retry" })[0]!);
  });
  expect(mocks.accept).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("policyLoadError")).toBeNull();
});

it("gives the scrollable policy reader overscroll-contain and an inset focus-visible ring", () => {
  render(<StudentPolicyGate />);
  const region = screen.getByRole("region", { name: "English rules" });
  expect(region.className).toContain("overscroll-contain");
  expect(region.className).toContain("focus-visible:ring-focus-ring");
  expect(region.className).toContain("focus-visible:ring-inset");
  expect(region.className).toContain(
    "forced-colors:focus-visible:-outline-offset-2",
  );
});

it("suppresses search-only refetches for enumerated presentation params while preserving semantic tab/filter transitions", async () => {
  const view = render(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(mocks.refetch).not.toHaveBeenCalled();

  // Strictly enumerated presentation params do not trigger a gate refetch.
  mocks.search = "sort=name&dir=asc&page=2&search=alice";
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(mocks.refetch).not.toHaveBeenCalled();

  // Changing only pagination/search again still suppresses refetch.
  mocks.search = "sort=name&dir=desc&page=3&search=bob";
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(mocks.refetch).not.toHaveBeenCalled();

  // Semantic tab/panel/entity params still trigger a refresh (even alongside presentation params).
  mocks.search = "sort=name&dir=desc&page=3&search=bob&view=messages";
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(mocks.refetch).toHaveBeenCalledTimes(1);

  // Unknown query params fail closed and still trigger a refresh.
  mocks.search = "sort=name&dir=desc&page=3&search=bob&view=messages&panel=people";
  view.rerender(<StudentPolicyGate />);
  await act(async () => undefined);
  expect(mocks.refetch).toHaveBeenCalledTimes(2);
});

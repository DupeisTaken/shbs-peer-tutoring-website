/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import en from "../../../../../messages/en.json";
import fr from "../../../../../messages/fr.json";
import zh from "../../../../../messages/zh.json";
import LandingAdminPage from "./landing-editor";
import type * as SessionViewState from "~/app/_components/session-view-state";
import { SessionViewProvider } from "~/app/_components/session-view-state";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";
import { installSessionReadReceipts } from "~/lib/session-read-receipts";
import type { LandingEditorView } from "~/lib/landing-editor-view";
import { createTestQueryClient } from "~/test/query-client";

let queryClient: QueryClient;

const state = vi.hoisted(() => {
  const records: Record<string, unknown[]> = {};
  return {
  write: vi.fn<(name: string, input: unknown) => Promise<unknown>>(),
  read: vi.fn<(name: string) => Promise<{ data?: unknown[]; error?: unknown }>>(),
  records, news: undefined as unknown[] | undefined,
  mutationError: null as null | { procedure: "updatePage" | "updateSection"; message: string; data?: { code?: string; approvalId?: string } },
  resetMutation: vi.fn(),
  error: null as null | { message: string; data?: { code?: string } }, scroll: vi.fn(), mutate: vi.fn() };
});
vi.mock("~/app/_components/session-view-state", async (original) => ({
  ...await original<typeof SessionViewState>(), useSessionPageScroll: state.scroll,
}));
vi.mock("~/app/_components/ui/action-review", () => ({ useActionReview: () => ({ dialog: null, blocked: () => false, open: vi.fn(), revoke: vi.fn() }) }));
vi.mock("~/app/_components/read-only", () => ({ useReadOnly: () => false }));
vi.mock("~/trpc/react", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  const { translationFixtureKey } =
    await import("~/test/translation-query-bindings");
  const account = { id: "head", role: "HEAD", canTranslate: true };
  const accountProcedure = { _def: () => ({ path: ["account", "me"] }) };
  const home = new Proxy({}, { get: (_target, name) => ({
    _def: () => ({ path: ["home", String(name)] }),
    useQuery: () => ({ data: name === "news" ? state.news : name === "aboutMode" ? { useCustom: false, customPage: null } : name === "layout" ? { blocks: state.records.layout ?? [], updatedAt: null } : state.records[String(name)] ?? [], error: name === "news" ? state.error : null,
      isLoading: name === "news" && !state.news, isSuccess: name !== "news" || !!state.news && !state.error, isFetching: false, refetch: () => state.read(String(name)) }),
    useMutation: () => ({ mutate: state.mutate, mutateAsync: (input: unknown) => { state.mutate(input); return state.write(String(name), input); }, reset: state.resetMutation, isPending: false, error: name === state.mutationError?.procedure ? state.mutationError : null }), invalidate: vi.fn(),
  }) });
  return {
    api: {
      account: {
        me: {
          ...accountProcedure,
          useQuery: () =>
            useQuery({
              queryKey: translationFixtureKey("account.me"),
              queryFn: async () => account,
              initialData: account,
              staleTime: Infinity,
            }),
        },
      },
      translationIntent: {
        stop: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
      },
      home,
      useUtils: () => ({
        home,
        translationIntent: { get: { fetch: vi.fn() } },
        client: { translationIntent: { get: { query: vi.fn() } } },
      }),
      i18n: {
        languages: {
          useQuery: () => ({
            data: [{ code: "en", label: "English" }],
            isSuccess: true,
          }),
        },
      },
    },
  };
});
const catalogs = { en, zh, fr };
const tree = (
  locale: keyof typeof catalogs = "en",
  initialView?: LandingEditorView,
  verified = true,
) => (
  <QueryClientProvider client={queryClient}>
    <SessionViewProvider identity="head" pathname="/admin/landing" verified={verified}>
      <NextIntlClientProvider
        locale={locale}
        timeZone="UTC"
        messages={catalogs[locale]}
      >
        <LandingAdminPage initialView={initialView} />
      </NextIntlClientProvider>
    </SessionViewProvider>
  </QueryClientProvider>
);
beforeEach(() => {
  queryClient = createTestQueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  installSessionReadReceipts(queryClient);
  window.sessionStorage.clear();
  state.news = undefined;
  state.records = {};
  state.error = null;
  state.mutationError = null;
  state.scroll.mockClear();
  state.mutate.mockClear();
  state.resetMutation.mockClear();
  state.write.mockReset().mockResolvedValue({ ok: true });
  state.read.mockReset().mockImplementation(async (name) => ({ data: state.records[name] ?? [] }));
});
afterEach(() => {
  cleanup();
  queryClient.clear();
});
afterEach(() => vi.restoreAllMocks());

it.each(["en", "zh"] as const)(
  "reports effective %s page navigation while retaining its saved preference",
  (locale) => {
    const messages = locale === "zh" ? zh : en;
    const record = (published: boolean, showInNav: boolean) => ({
      id: "navigation-preference",
      slug: "navigation-preference",
      title: { en: "Synthetic navigation preference" },
      published,
      showInNav,
      navOrder: 0,
      createdByName: null,
      updatedAt: new Date("2026-01-01"),
    });
    state.records.pages = [record(false, true)];
    const page = render(tree(locale, "pages"));
    const preference = screen.getByRole<HTMLInputElement>("checkbox", {
      name: messages.admin.landing.pages.showInNav,
    });
    expect(
      screen.getByText(messages.admin.landing.sections.statusHidden),
    ).toBeTruthy();
    expect(screen.queryByText(messages.admin.landing.pages.inNav)).toBeNull();
    expect(preference.checked).toBe(true);

    state.records.pages = [record(true, true)];
    page.rerender(tree(locale, "pages"));
    expect(
      screen.getByText(messages.admin.landing.sections.statusVisible),
    ).toBeTruthy();
    expect(screen.getByText(messages.admin.landing.pages.inNav)).toBeTruthy();
    expect(preference.checked).toBe(true);

    state.records.pages = [record(true, false)];
    page.rerender(tree(locale, "pages"));
    expect(
      screen.getByText(messages.admin.landing.sections.statusVisible),
    ).toBeTruthy();
    expect(screen.queryByText(messages.admin.landing.pages.inNav)).toBeNull();
    expect(preference.checked).toBe(false);
    expect(state.mutate).not.toHaveBeenCalled();
  },
);

it.each([
  ["en", "pages"],
  ["en", "sections"],
  ["zh", "pages"],
  ["zh", "sections"],
] as const)(
  "returns to the %s %s owner over a remembered tab and retains its draft",
  (locale, view) => {
    const messages = locale === "zh" ? zh : en;
    const key = viewStateKey("head", "/admin/landing", "landing.tab.v1", "");
    writeViewState(window.sessionStorage, key, "news");
    state.news = [];
    const page = render(tree(locale, view));
    const ownerTab = screen.getByRole("tab", {
      name: messages.admin.landing.tabs[view],
    });
    expect(ownerTab.getAttribute("aria-selected")).toBe("true");
    const placeholder =
      view === "pages"
        ? messages.admin.landing.pages.new.placeholder
        : messages.admin.landing.sections.new.titlePlaceholder;
    const input = screen.getByPlaceholderText<HTMLInputElement>(placeholder);
    fireEvent.change(input, { target: { value: "Unsaved synthetic title" } });
    // Arrow navigation preserves manual activation; focus alone must not switch tabs.
    fireEvent.keyDown(ownerTab, { key: "Home" });
    const layoutTab = screen.getByRole("tab", {
      name: messages.admin.landing.tabs.layout,
    });
    expect(document.activeElement).toBe(layoutTab);
    expect(ownerTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(layoutTab);
    page.rerender(tree(locale, view));
    expect(layoutTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(ownerTab);
    expect(screen.getByPlaceholderText(placeholder)).toBe(input);
    expect(input.value).toBe("Unsaved synthetic title");
    expect(JSON.stringify(window.sessionStorage)).not.toContain(
      "Unsaved synthetic title",
    );
    expect(state.mutate).not.toHaveBeenCalled();
  },
);

it.each(["pages", "sections"] as const)(
  "selects an explicit %s return when browser storage is unavailable",
  (view) => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
    render(tree("en", view));
    expect(
      screen
        .getByRole("tab", { name: en.admin.landing.tabs[view] })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(state.mutate).not.toHaveBeenCalled();
  },
);

it("keeps an explicit arrival through identity verification and consumes a changed owner once", () => {
  writeViewState(
    window.sessionStorage,
    viewStateKey("head", "/admin/landing", "landing.tab.v1", ""),
    "news",
  );
  state.news = [];
  const page = render(tree("en", "pages", false));
  page.rerender(tree("en", "pages"));
  expect(
    screen
      .getByRole("tab", { name: en.admin.landing.tabs.pages })
      .getAttribute("aria-selected"),
  ).toBe("true");
  page.rerender(tree("en", "sections"));
  expect(
    screen
      .getByRole("tab", { name: en.admin.landing.tabs.sections })
      .getAttribute("aria-selected"),
  ).toBe("true");
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.pages }),
  );
  page.rerender(tree("en", "sections"));
  expect(
    screen
      .getByRole("tab", { name: en.admin.landing.tabs.pages })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(state.mutate).not.toHaveBeenCalled();
});

it.each([
  ["en", "pages"], ["en", "sections"],
  ["zh", "pages"], ["zh", "sections"],
] as const)("names each %s %s slug with a visible label and separate blur guidance", (locale, tab) => {
  const messages = locale === "zh" ? zh : en;
  state.records[tab] = ["first", "second"].map((id) => ({
    id, slug: id, title: { en: "Synthetic page" }, published: true,
    showInNav: false, navOrder: 0, sortOrder: 0, openByDefault: false,
    mode: "PAGE", translations: [], createdByName: null,
    createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  }));
  render(tree(locale));
  fireEvent.click(screen.getByRole("tab", { name: messages.admin.landing.tabs[tab] }));
  const inputs = screen.getAllByRole<HTMLInputElement>("textbox", {
    name: messages.admin.landing.pageAddress,
  });
  expect(inputs).toHaveLength(2);
  expect(new Set(inputs.map((input) => input.id)).size).toBe(2);
  for (const input of inputs) {
    const label = input.labels?.[0];
    expect(label?.textContent).toBe(messages.admin.landing.pageAddress);
    expect(label?.htmlFor).toBe(input.id);
    expect(label?.hidden).toBe(false);
    expect(label?.classList.contains("sr-only")).toBe(false);
    const helper = document.getElementById(input.getAttribute("aria-describedby")!);
    expect(helper?.textContent).toBe(messages.saveBoundary.blur);
    expect(label?.contains(helper)).toBe(false);
  }
  for (const link of screen.getAllByRole("link", { name: new RegExp(messages.admin.landing.sections.viewPage) })) {
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("href")).toMatch(/^\/p\/(first|second)$/);
  }
  expect(state.mutate).not.toHaveBeenCalled();
});

it("mounts a remembered lazy tab and waits for its own read instead of the image library", () => {
  writeViewState(window.sessionStorage, viewStateKey("head", "/admin/landing", "landing.tab.v1", ""), "news");
  const page = render(tree());
  expect(screen.getByRole("tab", { name: en.admin.landing.tabs.news }).getAttribute("aria-selected")).toBe("true");
  expect(state.scroll).toHaveBeenLastCalledWith(expect.objectContaining({ ready: false }));
  state.news = [];
  page.rerender(tree());
  expect(state.scroll).toHaveBeenLastCalledWith(expect.objectContaining({ ready: true, enabled: true }));
  expect(state.mutate).not.toHaveBeenCalled();
  fireEvent.change(screen.getByPlaceholderText(en.admin.landing.news.new.titlePlaceholder), { target: { value: "Unsaved private news title" } });
  expect(JSON.stringify(window.sessionStorage)).not.toContain("Unsaved private news title");
  state.error = { message: "Denied", data: { code: "FORBIDDEN" } };
  page.rerender(tree());
  expect(state.scroll).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  expect(screen.queryByPlaceholderText(en.admin.landing.news.new.titlePlaceholder)).toBeNull();
  state.error = { message: "Offline" };
  page.rerender(tree());
  expect(state.scroll).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
});

it.each(["pages", "sections"] as const)("preserves a dirty %s slug through refresh and commits only its normalized blur value", async (tab) => {
  const record = (id: string, slug: string) => ({
    id, slug, title: { en: "Synthetic page" }, published: true, showInNav: false,
    navOrder: 0, sortOrder: 0, openByDefault: false, mode: "PAGE", translations: [],
    createdByName: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  });
  state.records[tab] = [record("first", "original")];
  const page = render(tree());
  fireEvent.click(screen.getByRole("tab", { name: en.admin.landing.tabs[tab] }));
  const input = screen.getByDisplayValue<HTMLInputElement>("original");
  const helper = document.getElementById(input.getAttribute("aria-describedby")!);
  expect(helper?.textContent).toBe(en.saveBoundary.blur);
  fireEvent.change(input, { target: { value: "  My Draft URL! " } });
  expect(state.mutate).not.toHaveBeenCalled();
  state.records[tab] = [record("first", "background-change")];
  page.rerender(tree());
  expect(input.value).toBe("  My Draft URL! ");
  fireEvent.blur(input);
  expect(input.value).toBe("my-draft-url");
  expect(state.mutate).toHaveBeenCalledExactlyOnceWith({
    id: "first",
    slug: "my-draft-url",
    expectedUpdatedAt: new Date("2026-01-01"),
  });
  state.records[tab] = [record("first", "my-draft-url")];
  await act(async () => { await Promise.resolve(); });
  page.rerender(tree());
  state.records[tab] = [record("first", "later-server-value")];
  page.rerender(tree());
  expect(input.value).toBe("later-server-value");
  fireEvent.change(input, { target: { value: "Uncommitted old record" } });
  state.records[tab] = [record("second", "second-record")];
  page.rerender(tree());
  expect(screen.getByDisplayValue("second-record")).toBeTruthy();
  expect(screen.queryByDisplayValue("Uncommitted old record")).toBeNull();
  expect(state.mutate).toHaveBeenCalledTimes(1);
});


it.each([
  ["en", "pages"], ["en", "sections"],
  ["zh", "pages"], ["zh", "sections"],
  ["fr", "pages"], ["fr", "sections"],
] as const)("recovers the saved %s %s address through localized reads without replaying the write", async (locale, tab) => {
  const messages = catalogs[locale];
  const record = (slug: string) => ({
    id: "collision", slug, title: { en: "Synthetic collision page" }, published: true,
    showInNav: false, navOrder: 0, sortOrder: 0, openByDefault: false, mode: "PAGE",
    translations: [], createdByName: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  });
  state.records[tab] = [record("original")];
  state.read.mockRejectedValue(new Error("Fresh read failed"));
  const page = render(tree(locale));
  fireEvent.click(screen.getByRole("tab", { name: messages.admin.landing.tabs[tab] }));
  const input = screen.getByDisplayValue<HTMLInputElement>("original");
  fireEvent.change(input, { target: { value: "example" } });
  await act(async () => { fireEvent.blur(input); fireEvent.blur(input); });
  expect(state.mutate).toHaveBeenCalledExactlyOnceWith({
    id: "collision",
    slug: "example",
    expectedUpdatedAt: new Date("2026-01-01"),
  });
  expect(state.write).toHaveBeenCalledExactlyOnceWith(
    tab === "pages" ? "updatePage" : "updateSection",
    {
      id: "collision",
      slug: "example",
      expectedUpdatedAt: new Date("2026-01-01"),
    },
  );
  expect(state.read).toHaveBeenCalledExactlyOnceWith(tab);
  expect(input.value).toBe("example");
  expect(screen.getByRole("link", { name: new RegExp(messages.admin.landing.sections.viewPage) }).getAttribute("href")).toBe("/p/original");
  expect(screen.getByRole("alert").textContent).toContain(messages.admin.landing.addressRefreshFailed);
  expect(screen.queryByText(messages.uiPatterns.loadFailed)).toBeNull();
  expect(screen.getByRole("textbox", {
    name: messages.admin.landing.pageAddress,
    description: `${messages.saveBoundary.blur} ${messages.admin.landing.addressRefreshFailed}`,
  })).toBe(input);
  const refresh = screen.getByRole("button", { name: messages.admin.landing.refreshAddress });
  refresh.focus();
  expect(document.activeElement).toBe(refresh);
  // Failed recovery is another read, never another write or lost requested input.
  await act(async () => { fireEvent.click(refresh); });
  fireEvent.blur(input);
  expect(state.read).toHaveBeenCalledTimes(2);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  expect(input.value).toBe("example");
  // An arbitrary cache update is not acknowledgement, even when text matches.
  state.records[tab] = [record("example")];
  page.rerender(tree(locale));
  fireEvent.blur(input);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  state.read.mockResolvedValue({ data: [record("example-2")] });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: messages.admin.landing.refreshAddress })); });
  expect(state.read).toHaveBeenCalledTimes(3);
  // The canonical receipt arrives before the parent query prop catches up.
  expect(input.value).toBe("example-2");
  fireEvent.blur(input);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  state.records[tab] = [record("example-2")];
  page.rerender(tree(locale));
  expect(input.value).toBe("example-2");
  expect(screen.getByRole("link", { name: new RegExp(messages.admin.landing.sections.viewPage) }).getAttribute("href")).toBe("/p/example-2");
  fireEvent.blur(input);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(input.getAttribute("aria-describedby")?.split(" ")).toHaveLength(1);
});

it.each(["pages", "sections"] as const)("preserves a newer same-text %s edit while the earlier slug read completes", async (tab) => {
  const record = (slug: string) => ({
    id: "race", slug, title: { en: "Synthetic race page" }, published: true,
    showInNav: false, navOrder: 0, sortOrder: 0, openByDefault: false, mode: "PAGE",
    translations: [], createdByName: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  });
  let finishRead!: (result: { data: unknown[] }) => void;
  state.read.mockRejectedValueOnce(new Error("Fresh read failed"));
  state.read.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
  state.records[tab] = [record("original")];
  const page = render(tree());
  fireEvent.click(screen.getByRole("tab", { name: en.admin.landing.tabs[tab] }));
  const input = screen.getByDisplayValue<HTMLInputElement>("original");
  fireEvent.change(input, { target: { value: "example" } });
  await act(async () => { fireEvent.blur(input); });
  expect(screen.getByText(en.admin.landing.addressRefreshFailed)).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: en.admin.landing.refreshAddress })); });
  fireEvent.change(input, { target: { value: "newer" } });
  fireEvent.change(input, { target: { value: "example" } });
  fireEvent.blur(input);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  state.records[tab] = [record("example-2")];
  page.rerender(tree());
  await act(async () => { finishRead({ data: state.records[tab]! }); });
  expect(input.value).toBe("example");
  expect(state.mutate).toHaveBeenCalledTimes(1);
  state.records[tab] = [record("example-3")];
  await act(async () => { fireEvent.blur(input); });
  page.rerender(tree());
  expect(state.mutate).toHaveBeenCalledTimes(2);
  expect(input.value).toBe("example-3");
});


it.each(["pages", "sections"] as const)("retains a rejected %s slug write as an editable draft", async (tab) => {
  state.records[tab] = [{
    id: "rejected", slug: "original", title: { en: "Synthetic rejected page" }, published: true,
    showInNav: false, navOrder: 0, sortOrder: 0, openByDefault: false, mode: "PAGE",
    translations: [], createdByName: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  }];
  state.write.mockRejectedValue(new Error("Synthetic write rejection"));
  const page = render(tree());
  fireEvent.click(screen.getByRole("tab", { name: en.admin.landing.tabs[tab] }));
  const input = screen.getByDisplayValue<HTMLInputElement>("original");
  fireEvent.change(input, { target: { value: "Retry my draft" } });
  await act(async () => { fireEvent.blur(input); });
  state.mutationError = { procedure: tab === "pages" ? "updatePage" : "updateSection", message: "Synthetic write rejection" };
  page.rerender(tree());
  expect(input.value).toBe("retry-my-draft");
  expect(screen.getAllByText("Synthetic write rejection").length).toBeGreaterThan(0);
  expect(state.read).not.toHaveBeenCalled();
  expect(screen.queryByText(en.admin.landing.addressRefreshFailed)).toBeNull();
  expect(screen.queryByRole("button", { name: en.admin.landing.refreshAddress })).toBeNull();
  await act(async () => { fireEvent.blur(input); });
  expect(state.mutate).toHaveBeenCalledTimes(2);
});

it.each(["pages", "sections"] as const)("keeps a queued %s address proposal distinct from saved-address recovery", async (tab) => {
  state.records[tab] = [{
    id: "queued", slug: "original", title: { en: "Synthetic queued page" }, published: true,
    showInNav: false, navOrder: 0, sortOrder: 0, openByDefault: false, mode: "PAGE",
    translations: [], createdByName: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  }];
  state.write.mockRejectedValue(new Error("Synthetic queued proposal"));
  const page = render(tree());
  fireEvent.click(screen.getByRole("tab", { name: en.admin.landing.tabs[tab] }));
  const input = screen.getByDisplayValue<HTMLInputElement>("original");
  fireEvent.change(input, { target: { value: "Proposed address" } });
  await act(async () => { fireEvent.blur(input); });
  state.mutationError = { procedure: tab === "pages" ? "updatePage" : "updateSection", message: "Synthetic queued proposal", data: { approvalId: "synthetic-approval" } };
  page.rerender(tree());
  expect(input.value).toBe("proposed-address");
  expect(screen.getAllByRole("status").some((status) => status.textContent?.includes(en.approvals.queuedBody))).toBe(true);
  expect(screen.queryByText("Synthetic queued proposal")).toBeNull();
  expect(screen.queryByText(en.admin.landing.addressRefreshFailed)).toBeNull();
  expect(screen.queryByRole("button", { name: en.admin.landing.refreshAddress })).toBeNull();
  expect(state.read).not.toHaveBeenCalled();
  expect(state.mutate).toHaveBeenCalledExactlyOnceWith({
    id: "queued",
    slug: "proposed-address",
    expectedUpdatedAt: new Date("2026-01-01"),
  });
});

it.each(["pages", "sections"] as const)(
  "pins dirty %s slug expectedUpdatedAt across background refetch and CONFLICT until explicit Reload (#1280)",
  async (tab) => {
    const t1 = new Date("2026-01-01T00:00:00.000Z");
    const t2 = new Date("2026-01-02T00:00:00.000Z");
    const record = (slug: string, updatedAt: Date) => ({
      id: "pinned",
      slug,
      title: { en: "Pinned page" },
      published: true,
      showInNav: false,
      navOrder: 0,
      sortOrder: 0,
      openByDefault: false,
      mode: "PAGE",
      translations: [],
      createdByName: null,
      createdAt: t1,
      updatedAt,
    });
    state.records[tab] = [record("original", t1)];
    state.write.mockRejectedValue(new Error("This record changed. Reload before saving."));
    const page = render(tree());
    fireEvent.click(screen.getByRole("tab", { name: en.admin.landing.tabs[tab] }));
    const input = screen.getByDisplayValue<HTMLInputElement>("original");

    // First edit pins t1.
    fireEvent.change(input, { target: { value: "my-edit" } });
    // Background refetch updates server slug and updatedAt to t2 while draft is dirty.
    state.records[tab] = [record("concurrent-slug", t2)];
    page.rerender(tree());
    expect(input.value).toBe("my-edit");

    // Blur sends pinned t1 (NOT t2) and hits CONFLICT.
    await act(async () => {
      fireEvent.blur(input);
    });
    expect(state.mutate).toHaveBeenCalledWith({
      id: "pinned",
      slug: "my-edit",
      expectedUpdatedAt: t1,
    });
    state.mutationError = {
      procedure: tab === "pages" ? "updatePage" : "updateSection",
      message: "This record changed. Reload before saving.",
      data: { code: "CONFLICT" },
    };
    page.rerender(tree());

    // Re-blurring without Reload STILL sends pinned t1 (never silently adopts t2).
    await act(async () => {
      fireEvent.blur(input);
    });
    expect(state.mutate).toHaveBeenCalledTimes(2);
    expect(state.mutate).toHaveBeenLastCalledWith({
      id: "pinned",
      slug: "my-edit",
      expectedUpdatedAt: t1,
    });

    // Explicit Discard Draft and Reload: failed reload preserves draft & t1, successful reload adopts t2.
    const reloadBtn = screen.getByRole("button", { name: en.academics.reload });
    // Focusing input and blurring onto Reload button (or mousedown on WebKit) must NOT fire a third write.
    const mouseDownEvent = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    reloadBtn.dispatchEvent(mouseDownEvent);
    expect(mouseDownEvent.defaultPrevented).toBe(true);
    fireEvent.blur(input, { relatedTarget: reloadBtn });
    expect(state.mutate).toHaveBeenCalledTimes(2);

    state.read.mockRejectedValueOnce(new Error("Slug reload failed"));
    await act(async () => {
      fireEvent.click(reloadBtn);
    });
    expect(state.resetMutation).not.toHaveBeenCalled();
    expect(input.value).toBe("my-edit");
    const slugField = within(input.closest("span")!);
    expect(slugField.getByText("Slug reload failed")).toBeTruthy();
    expect(slugField.getAllByRole("alert")).toHaveLength(1);
    expect(slugField.getByRole("status").textContent).toContain(
      "This record changed. Reload before saving.",
    );

    await act(async () => {
      fireEvent.click(reloadBtn);
    });
    expect(state.read).toHaveBeenCalledWith(tab);
    expect(state.resetMutation).toHaveBeenCalledOnce();
    expect(state.mutate).toHaveBeenCalledTimes(2);
    expect(input.value).toBe("concurrent-slug");
  },
);

it.each(["pages", "sections"] as const)(
  "clears acknowledged %s slug draft when savedUpdatedAt advances past the saved timestamp (#1280)",
  async (tab) => {
    const t1 = new Date("2026-01-01T00:00:00.000Z");
    const t2 = new Date("2026-01-02T00:00:00.000Z");
    const t3 = new Date("2026-01-03T00:00:00.000Z");
    const record = (slug: string, updatedAt: Date) => ({
      id: "advance",
      slug,
      title: { en: "Advance page" },
      published: true,
      showInNav: false,
      navOrder: 0,
      sortOrder: 0,
      openByDefault: false,
      mode: "PAGE",
      translations: [],
      createdByName: null,
      createdAt: t1,
      updatedAt,
    });
    state.records[tab] = [record("original", t1)];
    state.read.mockResolvedValueOnce({ data: [record("saved-slug", t2)] });
    const page = render(tree());
    fireEvent.click(screen.getByRole("tab", { name: en.admin.landing.tabs[tab] }));
    const input = screen.getByDisplayValue<HTMLInputElement>("original");
    fireEvent.change(input, { target: { value: "saved-slug" } });
    await act(async () => {
      fireEvent.blur(input);
    });
    expect(input.value).toBe("saved-slug");

    // Another action on the same record advances updatedAt from t2 -> t3 before/when props catch up.
    state.records[tab] = [record("saved-slug", t3)];
    page.rerender(tree());

    // Next edit must capture t3 (NOT frozen t2)!
    state.read.mockResolvedValueOnce({ data: [record("next-slug", t3)] });
    fireEvent.change(input, { target: { value: "next-slug" } });
    await act(async () => {
      fireEvent.blur(input);
    });
    expect(state.mutate).toHaveBeenLastCalledWith({
      id: "advance",
      slug: "next-slug",
      expectedUpdatedAt: t3,
    });
  },
);

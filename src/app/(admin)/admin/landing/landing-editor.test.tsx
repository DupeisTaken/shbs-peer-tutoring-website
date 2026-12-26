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
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../messages/en.json";
import type { Block } from "~/lib/page-blocks";
import { installSessionReadReceipts } from "~/lib/session-read-receipts";
import LandingAdminPage, { LayoutEditor } from "./landing-editor";
import { createTestQueryClient } from "~/test/query-client";

let queryClient: QueryClient;
type LayoutPayload = {
  owner: string;
  blocks: Block[];
  expectedUpdatedAt: Date | null;
};
type LayoutCallbacks = { onSuccess: () => void; onSettled: () => void };
type MockMutationError = null | {
  message: string;
  data?: { code?: string; approvalId?: string };
};
type MockAboutMode =
  | {
      useCustom: boolean;
      customPage: null | {
        id: string;
        slug: string;
        title: Record<string, string>;
        published: boolean;
        updatedAt: Date;
      };
    }
  | undefined;
const state = vi.hoisted(() => ({
  blocks: [] as Block[],
    layoutUpdatedAt: null as Date | null,
    layoutFetch: vi.fn<() => Promise<{ blocks: Block[]; updatedAt: Date | null }>>(),
    layoutError: null as MockMutationError,
    layoutReset: vi.fn(),
    news: [] as Array<{
      id: string;
      status: "DRAFT" | "PUBLISHED" | "ARCHIVED";
      pinned: boolean;
      publishedAt: Date | null;
      createdByName: string | null;
      createdAt: Date;
      updatedAt: Date;
      translations: Array<{ locale: string; title: string; body: string }>;
    }>,
    newsFetch: vi.fn<() => Promise<unknown>>(),
    updateNewsError: null as MockMutationError,
    updateNewsReset: vi.fn(),
    sections: [] as Array<{
      id: string;
      sortOrder: number;
      published: boolean;
      openByDefault: boolean;
      mode: "INLINE" | "PAGE";
      slug: string | null;
      createdByName: string | null;
      createdAt: Date;
      updatedAt: Date;
      translations: Array<{ locale: string; title: string; body: string }>;
    }>,
    sectionsFetch: vi.fn<() => Promise<unknown>>(),
    updateSection: vi.fn(),
    updateSectionError: null as MockMutationError,
    updateSectionReset: vi.fn(),
    reorderSections: vi.fn(),
    reorderSectionsError: null as MockMutationError,
    reorderSectionsReset: vi.fn(),
    pages: [] as Array<{
      id: string;
      slug: string;
      title: Record<string, string>;
      published: boolean;
      showInNav: boolean;
      navOrder: number;
      createdByName: string | null;
      updatedAt: Date;
    }>,
    pagesFetch: vi.fn<() => Promise<unknown>>(),
    updatePage: vi.fn(),
    updatePageError: null as MockMutationError,
    updatePageReset: vi.fn(),
    reorderPages: vi.fn(),
    reorderPagesError: null as MockMutationError,
    reorderPagesReset: vi.fn(),
    mutate: vi.fn<(payload: LayoutPayload, callbacks: LayoutCallbacks) => void>(),
    updateNews: vi.fn(),
    aboutMode: undefined as MockAboutMode,
  aboutModeError: null as Error | null,
  aboutModeFetch: vi.fn<() => Promise<unknown>>(),
  setAboutMode: vi.fn(),
  setAboutModeError: null as MockMutationError,
  setAboutModeReset: vi.fn(),
  images: [] as Array<{
    id: string;
    url: string;
    alt: string | null;
    byteSize: number;
    createdByName: string | null;
  }>,
  imagesRefetch: vi.fn<() => Promise<{ data?: unknown; error?: unknown }>>(),
  setImageAlt: vi.fn(),
  setImageAltHookOnSuccess: undefined as undefined | (() => Promise<unknown>),
  aboutModeLoading: false,
  updateNewsOnSuccess: undefined as undefined | (() => Promise<unknown>),
}));
vi.mock("~/trpc/react", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  const { translationFixtureKey } =
    await import("~/test/translation-query-bindings");
  const account = { id: "head", role: "HEAD", canTranslate: true };
  return {
    api: {
      account: {
        me: {
          _def: () => ({ path: ["account", "me"] }),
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
      useUtils: () => ({
        home: {
          layout: {
            invalidate: vi.fn(),
            fetch: state.layoutFetch,
          },
          news: { invalidate: vi.fn(), fetch: state.newsFetch },
          sections: { invalidate: vi.fn(), fetch: state.sectionsFetch },
          pages: { invalidate: vi.fn(), fetch: state.pagesFetch },
          aboutMode: { invalidate: vi.fn(), fetch: state.aboutModeFetch },
          images: { invalidate: vi.fn() },
        },
        translationIntent: { get: { fetch: vi.fn() } },
        client: { translationIntent: { get: { query: vi.fn() } } },
      }),
      i18n: {
        languages: {
          useQuery: () => ({ data: [{ code: "en", label: "English" }] }),
        },
      },
      home: {
        layout: {
          useQuery: () => ({
            data: { blocks: state.blocks, updatedAt: state.layoutUpdatedAt },
            isLoading: false,
          }),
        },
        setLayout: {
          useMutation: () => ({
            mutate: state.mutate,
            reset: state.layoutReset,
            error: state.layoutError,
            isPending: false,
          }),
        },
        images: {
          _def: () => ({ path: ["home", "images"] }),
          useQuery: () => ({
            data: state.images,
            isLoading: false,
            isSuccess: true,
            refetch: state.imagesRefetch,
          }),
        },
        deleteImage: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        setImageAlt: {
          useMutation: (hookOpts?: {
            onSuccess?: () => Promise<unknown>;
            onSettled?: () => void;
          }) => {
            state.setImageAltHookOnSuccess = hookOpts?.onSuccess;
            return {
              mutate: (
                input: { id: string; alt: string; expectedAlt?: string | null },
                opts?: {
                  onSuccess?: () => void;
                  onError?: (err: unknown) => void;
                  onSettled?: () => void;
                },
              ) => {
                state.setImageAlt(input, opts);
              },
              isPending: false,
              error: null,
            };
          },
        },
        news: {
          useQuery: () => ({
            data: state.news,
            isLoading: false,
            refetch: state.newsFetch,
          }),
        },
        createNews: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
        updateNews: {
          useMutation: (opts?: {
            onSuccess?: () => Promise<unknown>;
            onSettled?: () => void;
          }) => {
            state.updateNewsOnSuccess = opts?.onSuccess;
            return {
              mutate: (input: unknown) => {
                state.updateNews(input);
                opts?.onSettled?.();
              },
              reset: state.updateNewsReset,
              error: state.updateNewsError,
              isPending: false,
            };
          },
        },
        deleteNews: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        setNewsTranslation: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
        removeNewsTranslation: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        sections: {
          useQuery: () => ({
            data: state.sections,
            isLoading: false,
            isSuccess: true,
            refetch: state.sectionsFetch,
          }),
        },
        createSection: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
        updateSection: {
          useMutation: (opts?: { onSettled?: () => void }) => ({
            mutate: (input: unknown) => {
              state.updateSection(input);
              opts?.onSettled?.();
            },
            mutateAsync: vi.fn(),
            reset: state.updateSectionReset,
            error: state.updateSectionError,
            isPending: false,
          }),
        },
        reorderSections: {
          useMutation: (opts?: { onSettled?: () => void }) => ({
            mutate: (input: unknown) => {
              state.reorderSections(input);
              opts?.onSettled?.();
            },
            reset: state.reorderSectionsReset,
            error: state.reorderSectionsError,
            isPending: false,
          }),
        },
        deleteSection: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        setSectionTranslation: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        removeSectionTranslation: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        pages: {
          useQuery: () => ({
            data: state.pages,
            isLoading: false,
            isSuccess: true,
            refetch: state.pagesFetch,
          }),
        },
        createPage: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
        updatePage: {
          useMutation: (opts?: { onSettled?: () => void }) => ({
            mutate: (input: unknown) => {
              state.updatePage(input);
              opts?.onSettled?.();
            },
            mutateAsync: vi.fn(),
            reset: state.updatePageReset,
            error: state.updatePageError,
            isPending: false,
          }),
        },
        reorderPages: {
          useMutation: (opts?: { onSettled?: () => void }) => ({
            mutate: (input: unknown) => {
              state.reorderPages(input);
              opts?.onSettled?.();
            },
            reset: state.reorderPagesReset,
            error: state.reorderPagesError,
            isPending: false,
          }),
        },
        deletePage: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        setPageTitle: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        aboutMode: {
          useQuery: () => ({
            data: state.aboutMode,
            error: state.aboutModeError,
            isLoading: state.aboutModeLoading,
            isSuccess:
              !state.aboutModeLoading &&
              !state.aboutModeError &&
              state.aboutMode !== undefined,
            refetch: state.aboutModeFetch,
          }),
        },
        setAboutMode: {
          useMutation: (opts?: { onSettled?: () => void }) => ({
            mutate: (input: unknown) => {
              state.setAboutMode(input);
              opts?.onSettled?.();
            },
            reset: state.setAboutModeReset,
            isPending: false,
            error: state.setAboutModeError,
          }),
        },
      },
    },
  };
});
beforeEach(() => {
  state.aboutMode = { useCustom: false, customPage: null };
  queryClient = createTestQueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  installSessionReadReceipts(queryClient);
  state.layoutFetch.mockResolvedValue({
    blocks: state.blocks,
    updatedAt: state.layoutUpdatedAt,
  });
  state.newsFetch.mockResolvedValue([]);
  state.sectionsFetch.mockResolvedValue([]);
  state.pagesFetch.mockResolvedValue([]);
  state.aboutModeFetch.mockResolvedValue({ useCustom: false, customPage: null });
  state.imagesRefetch.mockResolvedValue({ data: [] });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  state.mutate.mockReset();
  state.layoutFetch.mockReset();
  state.layoutReset.mockReset();
  state.layoutError = null;
  state.layoutUpdatedAt = null;
  state.updateNews.mockReset();
  state.updateNewsReset.mockReset();
  state.updateNewsError = null;
  state.newsFetch.mockReset();
  state.updateSection.mockReset();
  state.updateSectionReset.mockReset();
  state.updateSectionError = null;
  state.reorderSections.mockReset();
  state.reorderSectionsReset.mockReset();
  state.reorderSectionsError = null;
  state.sectionsFetch.mockReset();
  state.updatePage.mockReset();
  state.updatePageReset.mockReset();
  state.updatePageError = null;
  state.reorderPages.mockReset();
  state.reorderPagesReset.mockReset();
  state.reorderPagesError = null;
  state.pagesFetch.mockReset();
  state.setAboutMode.mockReset();
  state.setAboutModeReset.mockReset();
  state.setAboutModeError = null;
  state.aboutModeError = null;
  state.aboutModeLoading = false;
  state.aboutModeFetch.mockReset();
  state.imagesRefetch.mockReset();
  state.setImageAlt.mockReset();
  state.setImageAltHookOnSuccess = undefined;
  state.updateNewsOnSuccess = undefined;
  state.blocks = [];
  state.news = [];
  state.sections = [];
  state.pages = [];
  state.images = [];
  state.aboutMode = { useCustom: false, customPage: null };
});
it("shares admission and exact dirty snapshot between both layout save actions", async () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <LayoutEditor images={[]} readOnly={false} />
    </NextIntlClientProvider>,
  );
  const saves = () =>
    screen.getAllByRole<HTMLButtonElement>("button", {
      name: en.admin.landing.layout.save,
    });
  expect(saves().every((button) => button.disabled)).toBe(true);
  fireEvent.change(screen.getAllByRole("combobox")[1]!, {
    target: { value: "system:HERO" },
  });
  expect(saves().every((button) => !button.disabled)).toBe(true);
  fireEvent.click(saves()[0]!);
  fireEvent.click(saves()[1]!);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  const [payload, callbacks] = state.mutate.mock.calls[0]!;
  expect(payload.owner).toBe("landing");
  expect(payload.blocks).toHaveLength(1);
  expect(payload.expectedUpdatedAt).toBeNull();
  // Failed writes preserve the draft and release only the admission lock.
  act(() => callbacks.onSettled());
  fireEvent.click(saves()[1]!);
  expect(state.mutate).toHaveBeenCalledTimes(2);
  expect(state.mutate.mock.calls[1]![0]).toEqual(payload);
  await act(async () => {
    callbacks.onSuccess();
    callbacks.onSettled();
  });
  expect(saves().every((button) => button.disabled)).toBe(true);
});

it("follows untouched reads, preserves edited layout and resets ownership before late callbacks", () => {
  const tree = (owner = "landing") => (
    <NextIntlClientProvider locale="en" messages={en}>
      <LayoutEditor owner={owner} images={[]} readOnly={false} />
    </NextIntlClientProvider>
  );
  const page = render(tree());
  state.blocks = [{ id: "server-hero", type: "HERO" }];
  page.rerender(tree());
  expect(screen.getByText(en.admin.landing.layout.blockTypes.HERO)).toBeTruthy();
  fireEvent.change(screen.getAllByRole("combobox")[1]!, { target: { value: "system:NEWS" } });
  state.blocks = [];
  page.rerender(tree());
  fireEvent.click(screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!);
  const [payload, callbacks] = state.mutate.mock.calls[0]!;
  expect(payload.blocks.map((block) => block.type)).toEqual(["HERO", "NEWS"]);
  page.rerender(tree("page:new"));
  expect(screen.queryByText(en.admin.landing.layout.blockTypes.HERO, { selector: "span.badge-slate" })).toBeNull();
  fireEvent.change(screen.getAllByRole("combobox")[1]!, { target: { value: "system:FEATURES" } });
  act(() => { callbacks.onSuccess(); callbacks.onSettled(); });
  fireEvent.click(screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!);
  expect(state.mutate.mock.calls[1]![0].owner).toBe("page:new");
  expect(state.mutate.mock.calls[1]![0].blocks.map((block) => block.type)).toEqual(["FEATURES"]);
});

it.each([
  {
    timeZone: "Asia/Shanghai",
    publishedAt: new Date("2026-11-20T16:30:00.000Z"),
    expected: "2026-11-21",
  },
  {
    timeZone: "Pacific/Kiritimati",
    publishedAt: new Date("2026-11-20T10:30:00.000Z"),
    expected: "2026-11-21",
  },
  {
    timeZone: "America/Los_Angeles",
    publishedAt: new Date("2026-11-22T07:30:00.000Z"),
    expected: "2026-11-21",
  },
  {
    timeZone: "America/New_York",
    publishedAt: new Date("2026-11-22T04:30:00.000Z"),
    expected: "2026-11-21",
  },
])(
  "formats Program News publish date in the configured program time zone ($timeZone, #788)",
  ({ timeZone, publishedAt, expected }) => {
    state.news = [
      {
        id: "post-1",
        status: "PUBLISHED",
        pinned: false,
        publishedAt,
        createdByName: "Staff",
        createdAt: publishedAt,
        updatedAt: publishedAt,
        translations: [
          { locale: "en", title: "Fall Update", body: "Welcome back." },
        ],
      },
    ];
    render(
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider locale="en" timeZone={timeZone} messages={en}>
          <LandingAdminPage />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      screen.getByRole("tab", { name: en.admin.landing.tabs.news }),
    );
    const input = screen.getByLabelText<HTMLInputElement>(
      en.admin.landing.news.dateLabel,
    );
    expect(input.value).toBe(expected);
    fireEvent.change(input, { target: { value: "2026-11-25" } });
    expect(state.updateNews).toHaveBeenCalledWith({
      id: "post-1",
      publishedAt: "2026-11-25",
      expectedUpdatedAt: publishedAt,
    });
  },
);

it("toggles between the built-in About page and a custom editor alternative in the Pages tab", () => {
  render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <LandingAdminPage initialView="pages" />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  const toggle = screen.getByRole<HTMLInputElement>("checkbox", {
    name: en.admin.landing.pages.about.createAndToggleLabel,
  });
  expect(toggle.checked).toBe(false);
  expect(screen.getByText(en.admin.landing.pages.about.statusBuiltIn)).toBeTruthy();
  fireEvent.click(toggle);
  expect(state.setAboutMode).toHaveBeenCalledWith({
    useCustom: true,
    expectedUseCustom: false,
  });
});

it("keeps LocalizedBodyEditor Save enabled when title is cleared and validates inline (#1044)", () => {
  state.news = [
    {
      id: "post-1",
      status: "PUBLISHED",
      pinned: false,
      publishedAt: new Date("2026-11-22T07:30:00.000Z"),
      createdByName: "Staff",
      createdAt: new Date("2026-11-22T07:30:00.000Z"),
      updatedAt: new Date("2026-11-22T07:30:00.000Z"),
      translations: [{ locale: "en", title: "Fall Update", body: "Body." }],
    },
  ];
  render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <LandingAdminPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.news }),
  );
  const titleInput = screen.getByDisplayValue("Fall Update");
  fireEvent.change(titleInput, { target: { value: "  " } });
  const saveBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.common.save,
  });
  expect(saveBtn.disabled).toBe(false);
  fireEvent.click(saveBtn);
  expect(titleInput.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(titleInput);
  expect(screen.getByText(en.formValidation.titleRequired)).toBeTruthy();
});

it("gives News, Layout, and Pages controls persistent visible labels and uses >=4.5:1 empty-image contrast (#1041, #1042)", () => {
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <LandingAdminPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  // News tab creation controls have persistent visible labels outside FieldError.
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.news }),
  );
  const newsTitle = screen.getByLabelText(en.admin.landing.news.new.titleLabel);
  const newsBody = screen.getByLabelText(en.admin.landing.news.new.bodyLabel);
  expect(newsTitle.tagName).toBe("INPUT");
  expect(newsBody.tagName).toBe("TEXTAREA");
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.landing.news.new.create }),
  );
  expect(newsTitle.getAttribute("aria-invalid")).toBe("true");
  expect(
    document.getElementById("landing-news-title-error")?.closest("label"),
  ).toBeNull();

  // Pages tab creation title has a persistent visible label.
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.pages }),
  );
  expect(
    screen.getByLabelText(en.admin.landing.pages.new.titleLabel).tagName,
  ).toBe("INPUT");

  // Layout tab Add Block select & Image/Buttons block controls have persistent labels and text-slate-600 empty preview.
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.layout }),
  );
  const addBlock = screen.getByLabelText(en.admin.landing.layout.addBlockLabel);
  fireEvent.change(addBlock, { target: { value: "content:IMAGE" } });
  const emptyPreview = screen.getByText(en.admin.landing.content.heroImage.none);
  expect(emptyPreview.className).toContain("text-slate-600");
  expect(emptyPreview.className).not.toContain("text-slate-400");
  expect(
    screen.getByLabelText(en.admin.landing.layout.image.caption).tagName,
  ).toBe("INPUT");

  fireEvent.change(addBlock, { target: { value: "content:BUTTONS" } });
  expect(
    screen.getByLabelText(en.admin.landing.layout.buttons.label).tagName,
  ).toBe("INPUT");
  expect(
    screen.getByLabelText(en.admin.landing.layout.buttons.href).tagName,
  ).toBe("INPUT");
  expect(
    screen.getByLabelText(en.admin.landing.layout.buttons.style).tagName,
  ).toBe("SELECT");
  expect(container.querySelector(".text-slate-400")).toBeNull();
});

it("ImageAltField keeps savedAlt instead of snapping back to stale serverAlt on Backspace while refetch is pending (#1218)", () => {
  state.images = [
    {
      id: "img-1",
      url: "/api/home-images/img-1",
      alt: "Old alt",
      byteSize: 2048,
      createdByName: "Staff",
    },
  ];
  state.setImageAlt.mockReset();

  render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <LandingAdminPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.images }),
  );
  const altInputs = screen.getAllByLabelText<HTMLInputElement>(
    en.admin.landing.images.upload.altLabel,
    { exact: false },
  );
  const imageAltInput = altInputs[altInputs.length - 1]!;
  expect(imageAltInput.value).toBe("Old alt");

  // Edit to "New alt" and submit save; user types an extra char while save is in flight.
  fireEvent.change(imageAltInput, { target: { value: "New alt" } });
  fireEvent.submit(imageAltInput.closest("form")!);
  expect(state.setImageAlt).toHaveBeenCalledTimes(1);
  const [, callOpts] = state.setImageAlt.mock.calls[0]! as [
    { id: string; alt: string },
    { onSuccess?: () => void },
  ];
  fireEvent.change(imageAltInput, { target: { value: "New altx" } });

  // Save succeeds while image list refetch is still pending (img.alt is still "Old alt").
  act(() => {
    callOpts?.onSuccess?.();
  });
  expect(imageAltInput.value).toBe("New altx");

  // User presses Backspace back to "New alt" (= savedAlt): must NOT snap back to stale "Old alt"!
  fireEvent.change(imageAltInput, { target: { value: "New alt" } });
  expect(imageAltInput.value).toBe("New alt");

  state.images = [];
});

it("LayoutEditor pins expectedUpdatedAt across background refetch and CONFLICT, advances on save, and recovers failed refresh read-only (#1280)", async () => {
  const t1 = new Date("2026-05-01T10:00:00.000Z");
  const t2 = new Date("2026-05-01T11:00:00.000Z");
  const t3 = new Date("2026-05-01T12:00:00.000Z");
  state.blocks = [{ id: "h1", type: "HERO" }];
  state.layoutUpdatedAt = t1;
  const view = () => (
    <NextIntlClientProvider locale="en" messages={en}>
      <LayoutEditor images={[]} readOnly={false} />
    </NextIntlClientProvider>
  );
  const page = render(view());

  // First edit pins t1.
  fireEvent.change(screen.getAllByRole("combobox")[1]!, {
    target: { value: "system:NEWS" },
  });
  // Background refetch bumps layoutUpdatedAt to t2 while draft is dirty.
  state.blocks = [{ id: "h1", type: "HERO" }, { id: "f1", type: "FEATURES" }];
  state.layoutUpdatedAt = t2;
  page.rerender(view());

  // Save must send pinned t1 (NEVER silently adopting t2).
  fireEvent.click(
    screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!,
  );
  expect(state.mutate).toHaveBeenCalledTimes(1);
  expect(state.mutate.mock.calls[0]![0].expectedUpdatedAt).toEqual(t1);
  const [, firstCallbacks] = state.mutate.mock.calls[0]!;
  state.layoutError = {
    message: "The page layout changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  act(() => firstCallbacks.onSettled());
  page.rerender(view());

  // Retrying Save without Reload STILL sends pinned t1.
  fireEvent.click(
    screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!,
  );
  expect(state.mutate).toHaveBeenCalledTimes(2);
  expect(state.mutate.mock.calls[1]![0].expectedUpdatedAt).toEqual(t1);
  act(() => state.mutate.mock.calls[1]![1].onSettled());

  // Explicit Discard Draft and Reload fetches fresh t2 and clears conflict.
  state.layoutFetch.mockResolvedValueOnce({
    blocks: state.blocks,
    updatedAt: t2,
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(state.layoutFetch).toHaveBeenCalledOnce();
  expect(state.layoutReset).toHaveBeenCalledOnce();
  state.layoutError = null;
  page.rerender(view());

  // New edit now captures t2; save succeeds, but post-save refresh fails first.
  fireEvent.change(screen.getAllByRole("combobox")[1]!, {
    target: { value: "system:SECTIONS" },
  });
  state.layoutFetch.mockRejectedValueOnce(new Error("Refresh timeout"));
  fireEvent.click(
    screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!,
  );
  expect(state.mutate).toHaveBeenCalledTimes(3);
  const [thirdPayload, thirdCallbacks] = state.mutate.mock.calls[2]!;
  expect(thirdPayload.expectedUpdatedAt).toEqual(t2);
  await act(async () => {
    thirdCallbacks.onSuccess();
    thirdCallbacks.onSettled();
  });

  // Read-only Retry refresh recovers t3 without replaying setLayout.
  expect(screen.getByText(en.profileCompletion.refreshFailed)).toBeTruthy();
  state.blocks = thirdPayload.blocks;
  state.layoutUpdatedAt = t3;
  state.layoutFetch.mockResolvedValueOnce({
    blocks: thirdPayload.blocks,
    updatedAt: t3,
  });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.profileCompletion.retryRefresh }),
    );
  });
  expect(state.mutate).toHaveBeenCalledTimes(3);
  page.rerender(view());

  // Next edit + Save sends advanced t3 (no false self-CONFLICT).
  fireEvent.change(screen.getAllByRole("combobox")[1]!, {
    target: { value: "system:NEWS" },
  });
  fireEvent.click(
    screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!,
  );
  expect(state.mutate).toHaveBeenCalledTimes(4);
  expect(state.mutate.mock.calls[3]![0].expectedUpdatedAt).toEqual(t3);
});

it("forwards expectedAlt (including null), pins dirty alt across background refetch, and recovers from CONFLICT via Reload (#1280)", async () => {
  state.images = [
    {
      id: "img-null",
      url: "/api/images/img-null",
      alt: null,
      byteSize: 1024,
      createdByName: "Staff",
    },
  ];
  const view = () => (
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <LandingAdminPage />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const page = render(view());
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.images }),
  );
  const altInputs = screen.getAllByLabelText<HTMLInputElement>(
    en.admin.landing.images.upload.altLabel,
    { exact: false },
  );
  const cardInput = altInputs[altInputs.length - 1]!;
  fireEvent.change(cardInput, { target: { value: "My new caption" } });

  // Background refetch changes server alt while draft is dirty.
  state.images = [
    {
      id: "img-null",
      url: "/api/images/img-null",
      alt: "Concurrent caption",
      byteSize: 1024,
      createdByName: "Other",
    },
  ];
  page.rerender(view());
  expect(cardInput.value).toBe("My new caption");

  // Save must send pinned expectedAlt: null (NOT "" and NOT "Concurrent caption").
  fireEvent.submit(cardInput.closest("form")!);
  expect(state.setImageAlt).toHaveBeenCalledTimes(1);
  const [firstInput, firstOpts] = state.setImageAlt.mock.calls[0]! as [
    { id: string; alt: string; expectedAlt: string | null },
    { onError?: (err: unknown) => void },
  ];
  expect(firstInput).toEqual({
    id: "img-null",
    alt: "My new caption",
    expectedAlt: null,
  });

  // Simulate CONFLICT: draft and pinned null stay intact; Reload fetches fresh alt.
  act(() => {
    firstOpts.onError?.({
      message: "This changed since you loaded it — refresh and try again.",
      data: { code: "CONFLICT" },
    });
  });
  expect(cardInput.value).toBe("My new caption");
  expect(
    screen.getByText(
      "This changed since you loaded it — refresh and try again.",
    ),
  ).toBeTruthy();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(state.imagesRefetch).toHaveBeenCalledOnce();
  expect(cardInput.value).toBe("Concurrent caption");
});

it("wires expectedIds and expectedUpdatedAt across Sections, Pages, News, and About mode with CONFLICT Reload recovery (#1280)", async () => {
  const tSec1 = new Date("2026-06-01T00:00:00.000Z");
  const tSec2 = new Date("2026-06-02T00:00:00.000Z");
  const tPage1 = new Date("2026-06-03T00:00:00.000Z");
  const tPage2 = new Date("2026-06-04T00:00:00.000Z");
  const tNews = new Date("2026-06-05T00:00:00.000Z");

  state.sections = [
    {
      id: "sec-1",
      sortOrder: 0,
      published: false,
      openByDefault: false,
      mode: "INLINE",
      slug: null,
      createdByName: "Staff",
      createdAt: tSec1,
      updatedAt: tSec1,
      translations: [{ locale: "en", title: "Section One", body: "Body 1" }],
    },
    {
      id: "sec-2",
      sortOrder: 1,
      published: true,
      openByDefault: true,
      mode: "INLINE",
      slug: null,
      createdByName: "Staff",
      createdAt: tSec2,
      updatedAt: tSec2,
      translations: [{ locale: "en", title: "Section Two", body: "Body 2" }],
    },
  ];
  state.pages = [
    {
      id: "page-1",
      slug: "alpha",
      title: { en: "Alpha Page" },
      published: false,
      showInNav: false,
      navOrder: 0,
      createdByName: "Staff",
      updatedAt: tPage1,
    },
    {
      id: "page-2",
      slug: "beta",
      title: { en: "Beta Page" },
      published: true,
      showInNav: true,
      navOrder: 1,
      createdByName: "Staff",
      updatedAt: tPage2,
    },
  ];
  state.news = [
    {
      id: "news-1",
      status: "DRAFT",
      pinned: false,
      publishedAt: null,
      createdByName: "Staff",
      createdAt: tNews,
      updatedAt: tNews,
      translations: [{ locale: "en", title: "News One", body: "Body" }],
    },
  ];

  const view = (initialView?: "sections" | "pages") => (
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <LandingAdminPage initialView={initialView} />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );

  // 1) Sections: reorderSections -> expectedIds, updateSection -> expectedUpdatedAt, CONFLICT Reload.
  const secRender = render(view("sections"));
  const moveDownBtns = screen.getAllByRole("button", {
    name: en.admin.landing.sections.actions.moveDown,
  });
  fireEvent.click(moveDownBtns[0]!);
  expect(state.reorderSections).toHaveBeenCalledWith({
    ids: ["sec-2", "sec-1"],
    expectedIds: ["sec-1", "sec-2"],
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.landing.sections.actions.show }),
  );
  expect(state.updateSection).toHaveBeenCalledWith({
    id: "sec-1",
    published: true,
    expectedUpdatedAt: tSec1,
  });
  state.reorderSectionsError = {
    message: "Landing sections changed. Reload before reordering.",
    data: { code: "CONFLICT" },
  };
  secRender.rerender(view("sections"));
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.profileCompletion.reload }),
    );
  });
  expect(state.sectionsFetch).toHaveBeenCalledOnce();
  expect(state.reorderSectionsReset).toHaveBeenCalledOnce();
  cleanup();

  // 2) Pages: reorderPages -> expectedIds, updatePage -> expectedUpdatedAt, aboutMode error disables toggle.
  const pageRender = render(view("pages"));
  const pageMoveDown = screen.getAllByRole("button", {
    name: en.admin.landing.sections.actions.moveDown,
  });
  fireEvent.click(pageMoveDown[0]!);
  expect(state.reorderPages).toHaveBeenCalledWith({
    ids: ["page-2", "page-1"],
    expectedIds: ["page-1", "page-2"],
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.landing.sections.actions.show }),
  );
  expect(state.updatePage).toHaveBeenCalledWith({
    id: "page-1",
    published: true,
    expectedUpdatedAt: tPage1,
  });
  // About mode read failure disables checkbox instead of guessing expectedUseCustom: false.
  state.aboutMode = undefined;
  state.aboutModeError = new Error("About mode unavailable");
  pageRender.rerender(view("pages"));
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.admin.landing.pages.about.createAndToggleLabel,
    }).disabled,
  ).toBe(true);
  cleanup();

  // 3) News: Publish & Pin forward expectedUpdatedAt and CONFLICT offers Reload.
  const newsRender = render(view());
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.news }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.landing.news.actions.publish }),
  );
  expect(state.updateNews).toHaveBeenCalledWith({
    id: "news-1",
    status: "PUBLISHED",
    expectedUpdatedAt: tNews,
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.landing.news.actions.pin }),
  );
  expect(state.updateNews).toHaveBeenCalledWith({
    id: "news-1",
    pinned: true,
    expectedUpdatedAt: tNews,
  });
  state.updateNewsError = {
    message: "This news post changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  newsRender.rerender(view());
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.reload }),
  );
  await waitFor(() => expect(state.newsFetch).toHaveBeenCalledOnce());
  expect(state.updateNewsReset).toHaveBeenCalledOnce();
});

it("handles clean-revert layout refetch, failed Reload, and divergent post-save intervening edits in LayoutEditor (#1280)", async () => {
  const t1 = new Date("2026-08-01T10:00:00.000Z");
  const t2 = new Date("2026-08-01T11:00:00.000Z");
  const t3 = new Date("2026-08-01T12:00:00.000Z");
  state.blocks = [{ id: "h1", type: "HERO" }];
  state.layoutUpdatedAt = t1;
  const view = () => (
    <NextIntlClientProvider locale="en" messages={en}>
      <LayoutEditor images={[]} readOnly={false} />
    </NextIntlClientProvider>
  );
  const page = render(view());

  // Edit and then undo back to baseline while clean: background refetch must resume adopting t2!
  fireEvent.change(screen.getAllByRole("combobox")[1]!, {
    target: { value: "system:NEWS" },
  });
  const removeButtons = screen.getAllByRole("button", {
    name: en.admin.landing.layout.remove,
  });
  fireEvent.click(removeButtons[removeButtons.length - 1]!);
  state.blocks = [{ id: "h1", type: "HERO" }, { id: "f1", type: "FEATURES" }];
  state.layoutUpdatedAt = t2;
  page.rerender(view());
  expect(screen.getByText(en.admin.landing.layout.blockTypes.FEATURES)).toBeTruthy();

  // Edit again (captures t2), hit CONFLICT, and verify failed Reload preserves draft + t2.
  fireEvent.change(screen.getAllByRole("combobox")[1]!, {
    target: { value: "system:NEWS" },
  });
  fireEvent.click(
    screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!,
  );
  expect(state.mutate.mock.calls[0]![0].expectedUpdatedAt).toEqual(t2);
  state.layoutError = {
    message: "The page layout changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  act(() => state.mutate.mock.calls[0]![1].onSettled());
  page.rerender(view());

  state.layoutFetch.mockRejectedValueOnce(new Error("Reload failed"));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(state.layoutReset).not.toHaveBeenCalled();
  expect(screen.getByText("Reload failed")).toBeTruthy();

  // Intervening edit during post-save refresh where another admin concurrently changed blocks (fresh.blocks !== submitted)
  // must NOT silently adopt t3 onto the unreviewed draft.
  state.layoutError = null;
  page.rerender(view());
  fireEvent.click(
    screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!,
  );
  const [, secondCallbacks] = state.mutate.mock.calls[1]!;
  // User adds another block before post-save fetch resolves.
  fireEvent.change(screen.getAllByRole("combobox")[1]!, {
    target: { value: "system:SECTIONS" },
  });
  state.layoutFetch.mockResolvedValueOnce({
    blocks: [{ id: "other", type: "HERO" }],
    updatedAt: t3,
  });
  await act(async () => {
    secondCallbacks.onSuccess();
    secondCallbacks.onSettled();
  });
  fireEvent.click(
    screen.getAllByRole("button", { name: en.admin.landing.layout.save })[0]!,
  );
  // Still sends t2 (NOT t3) so server detects concurrent modification!
  expect(state.mutate.mock.calls[2]![0].expectedUpdatedAt).toEqual(t2);
});

it("handles ImageAltField retry-after-CONFLICT without Reload, failed Reload, A->B->A round-trip, and Retry refresh (#1280)", async () => {
  state.images = [
    {
      id: "img-a",
      url: "/api/images/img-a",
      alt: "Alpha",
      byteSize: 512,
      createdByName: "Staff",
    },
  ];
  const view = () => (
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <LandingAdminPage />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const page = render(view());
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.images }),
  );
  const altInputs = screen.getAllByLabelText<HTMLInputElement>(
    en.admin.landing.images.upload.altLabel,
    { exact: false },
  );
  const input = altInputs[altInputs.length - 1]!;
  fireEvent.change(input, { target: { value: "Beta" } });

  // Server concurrently changes to "Gamma".
  state.images = [
    {
      id: "img-a",
      url: "/api/images/img-a",
      alt: "Gamma",
      byteSize: 512,
      createdByName: "Other",
    },
  ];
  page.rerender(view());

  // First save hits CONFLICT with expectedAlt="Alpha".
  fireEvent.submit(input.closest("form")!);
  const [call1Input, call1Opts] = state.setImageAlt.mock.calls[0]! as [
    { id: string; alt: string; expectedAlt: string | null },
    { onError?: (err: unknown) => void; onSuccess?: () => void },
  ];
  expect(call1Input.expectedAlt).toBe("Alpha");
  act(() => {
    call1Opts.onError?.({
      message: "This changed since you loaded it — refresh and try again.",
      data: { code: "CONFLICT" },
    });
  });

  // Retrying Save without Reload STILL sends pinned "Alpha" (never silently adopting "Gamma").
  fireEvent.submit(input.closest("form")!);
  expect(state.setImageAlt).toHaveBeenCalledTimes(2);
  const [call2Input, call2Opts] = state.setImageAlt.mock.calls[1]! as [
    { id: string; alt: string; expectedAlt: string | null },
    { onError?: (err: unknown) => void },
  ];
  expect(call2Input.expectedAlt).toBe("Alpha");
  act(() => {
    call2Opts.onError?.({
      message: "This changed since you loaded it — refresh and try again.",
      data: { code: "CONFLICT" },
    });
  });

  // Failed Reload retains draft "Beta" and pinned "Alpha".
  state.imagesRefetch.mockRejectedValueOnce(new Error("Images reload failed"));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(input.value).toBe("Beta");
  expect(screen.getByText("Images reload failed")).toBeTruthy();

  // Succeed Reload -> adopts "Gamma"; save "Delta" -> post-save refresh fails -> Retry refresh recovers read-only and handles A->B->A.
  state.imagesRefetch.mockResolvedValueOnce({ data: state.images });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(input.value).toBe("Gamma");

  fireEvent.change(input, { target: { value: "Delta" } });
  fireEvent.submit(input.closest("form")!);
  const [, call3Opts] = state.setImageAlt.mock.calls[2]! as [
    unknown,
    { onSuccess?: () => void },
  ];
  state.imagesRefetch.mockRejectedValueOnce(new Error("Post-save refresh failed"));
  await act(async () => {
    call3Opts.onSuccess?.();
    await state.setImageAltHookOnSuccess?.();
  });
  expect(screen.getByText(en.profileCompletion.refreshFailed)).toBeTruthy();

  // Post-save refresh succeeds with server reverted back to "Gamma" (A -> B -> A round-trip):
  // savedAlt must clear so input shows live "Gamma" and Retry refresh does NOT replay setImageAlt.
  state.imagesRefetch.mockResolvedValueOnce({ data: state.images });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.profileCompletion.retryRefresh }),
    );
  });
  expect(state.setImageAlt).toHaveBeenCalledTimes(3);
  expect(input.value).toBe("Gamma");
});

it("handles setAboutMode CONFLICT + loading guard, post-save News refresh recovery, and readOnly LayoutEditor (#1280)", async () => {
  const t1 = new Date("2026-09-01T00:00:00.000Z");
  state.aboutMode = { useCustom: true, customPage: null };
  state.aboutModeLoading = true;
  const pagesView = () => (
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <LandingAdminPage initialView="pages" />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const pageRender = render(pagesView());
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.admin.landing.pages.about.createAndToggleLabel,
    }).disabled,
  ).toBe(true);

  state.aboutModeLoading = false;
  state.setAboutModeError = {
    message: "The About page mode changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  pageRender.rerender(pagesView());
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.profileCompletion.reload }),
    );
  });
  expect(state.aboutModeFetch).toHaveBeenCalledOnce();
  expect(state.pagesFetch).toHaveBeenCalledOnce();
  expect(state.setAboutModeReset).toHaveBeenCalledOnce();
  cleanup();

  // News post-save refresh failure -> Retry refresh recovers read-only without replaying updateNews.
  state.news = [
    {
      id: "news-sync",
      status: "DRAFT",
      pinned: false,
      publishedAt: null,
      createdByName: "Staff",
      createdAt: t1,
      updatedAt: t1,
      translations: [{ locale: "en", title: "Sync Test", body: "Body" }],
    },
  ];
  render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <LandingAdminPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.news }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.landing.news.actions.publish }),
  );
  expect(state.updateNews).toHaveBeenCalledTimes(1);
  state.newsFetch.mockRejectedValueOnce(new Error("News refresh failed"));
  await act(async () => {
    await state.updateNewsOnSuccess?.();
  });
  expect(screen.getByText(en.profileCompletion.refreshFailed)).toBeTruthy();
  state.newsFetch.mockResolvedValueOnce(state.news);
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.profileCompletion.retryRefresh }),
    );
  });
  expect(state.updateNews).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(en.profileCompletion.refreshFailed)).toBeNull();
  cleanup();

  // Read-only LayoutEditor conceals Save and conflict controls.
  state.layoutError = {
    message: "The page layout changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <LayoutEditor images={[]} readOnly />
    </NextIntlClientProvider>,
  );
  expect(
    screen.queryByRole("button", { name: en.admin.landing.layout.save }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: en.academics.reload })).toBeNull();
});

it("locks stateless action controls on CONFLICT across background refetches until Reload succeeds and avoids dual role=alert on failed Reload (#1280)", async () => {
  const t1 = new Date("2026-10-01T00:00:00.000Z");
  const t2 = new Date("2026-10-02T00:00:00.000Z");

  // 1) NewsPostCard locks Publish/Pin/Date during CONFLICT even after background refetch updates updatedAt -> t2,
  // and keeps only one role="alert" when Reload fails.
  state.news = [
    {
      id: "news-lock",
      status: "DRAFT",
      pinned: false,
      publishedAt: null,
      createdByName: "Staff",
      createdAt: t1,
      updatedAt: t1,
      translations: [{ locale: "en", title: "Locked News", body: "Body" }],
    },
  ];
  state.updateNewsError = {
    message: "This news post changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  const newsView = () => (
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <LandingAdminPage />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const newsRender = render(newsView());
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.landing.tabs.news }),
  );
  // Simulate background refetch advancing updatedAt to t2 while CONFLICT is unresolved.
  state.news = [{ ...state.news[0]!, updatedAt: t2 }];
  newsRender.rerender(newsView());
  const publishBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.admin.landing.news.actions.publish,
  });
  expect(publishBtn.disabled).toBe(true);
  fireEvent.click(publishBtn);
  expect(state.updateNews).not.toHaveBeenCalled();

  state.newsFetch.mockRejectedValueOnce(new Error("News reload failed"));
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.profileCompletion.reload }),
    );
  });
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toContain("News reload failed");
  cleanup();

  // 2) SectionsManager & SectionCard lock reorder + Show/Hide/Mode during CONFLICT across background refetch.
  state.sections = [
    {
      id: "sec-a",
      sortOrder: 0,
      published: false,
      openByDefault: false,
      mode: "INLINE",
      slug: null,
      createdByName: "Staff",
      createdAt: t1,
      updatedAt: t1,
      translations: [{ locale: "en", title: "Sec A", body: "A" }],
    },
    {
      id: "sec-b",
      sortOrder: 1,
      published: true,
      openByDefault: false,
      mode: "INLINE",
      slug: null,
      createdByName: "Staff",
      createdAt: t1,
      updatedAt: t1,
      translations: [{ locale: "en", title: "Sec B", body: "B" }],
    },
  ];
  state.reorderSectionsError = {
    message: "Landing sections changed. Reload before reordering.",
    data: { code: "CONFLICT" },
  };
  state.updateSectionError = {
    message: "This landing section changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  const secView = () => (
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <LandingAdminPage initialView="sections" />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const secRender = render(secView());
  state.sections = [
    { ...state.sections[0]!, updatedAt: t2 },
    { ...state.sections[1]!, updatedAt: t2 },
  ];
  secRender.rerender(secView());
  expect(
    screen.getAllByRole<HTMLButtonElement>("button", {
      name: en.admin.landing.sections.actions.moveDown,
    })[0]!.disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.landing.sections.actions.show,
    }).disabled,
  ).toBe(true);
  cleanup();

  // 3) PagesManager (reorderPages + setAboutMode) & PageCard (updatePage) lock during CONFLICT across background refetch.
  state.aboutMode = { useCustom: false, customPage: null };
  state.setAboutModeError = {
    message: "The About page mode changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  state.reorderPagesError = {
    message: "Custom pages changed. Reload before reordering.",
    data: { code: "CONFLICT" },
  };
  state.updatePageError = {
    message: "This custom page changed. Reload before saving.",
    data: { code: "CONFLICT" },
  };
  state.pages = [
    {
      id: "pg-a",
      slug: "a",
      title: { en: "Page A" },
      published: false,
      showInNav: false,
      navOrder: 0,
      createdByName: "Staff",
      updatedAt: t1,
    },
    {
      id: "pg-b",
      slug: "b",
      title: { en: "Page B" },
      published: true,
      showInNav: true,
      navOrder: 1,
      createdByName: "Staff",
      updatedAt: t1,
    },
  ];
  const pgView = () => (
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <LandingAdminPage initialView="pages" />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const pgRender = render(pgView());
  state.aboutMode = { useCustom: true, customPage: null };
  state.pages = [
    { ...state.pages[0]!, updatedAt: t2 },
    { ...state.pages[1]!, updatedAt: t2 },
  ];
  pgRender.rerender(pgView());
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.admin.landing.pages.about.createAndToggleLabel,
    }).disabled,
  ).toBe(true);
  expect(
    screen.getAllByRole<HTMLButtonElement>("button", {
      name: en.admin.landing.sections.actions.moveDown,
    })[0]!.disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.landing.sections.actions.show,
    }).disabled,
  ).toBe(true);
});

it("forwards structured upload error codes (DIMENSIONS_EXCEEDED / FRAMES_EXCEEDED) into localized guidance and accepts image/apng", async () => {
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({ code: "DIMENSIONS_EXCEEDED", error: "bad" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({ code: "FRAMES_EXCEEDED", error: "bad" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );

  try {
    render(
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
          <LandingAdminPage />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("tab", { name: en.admin.landing.tabs.images }),
    );
    const fileInput = screen.getByLabelText<HTMLInputElement>(
      en.admin.landing.images.upload.fileLabel,
    );
    expect(fileInput.accept).toContain("image/apng");

    const uploadBtn = screen.getByRole("button", {
      name: en.admin.landing.images.upload.button,
    });
    const fakeFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "photo.png", {
      type: "image/png",
    });
    Object.defineProperty(fileInput, "files", {
      configurable: true,
      value: [fakeFile],
    });

    fireEvent.click(uploadBtn);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/4096×4096.*resize/i);
    });

    fireEvent.click(uploadBtn);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/120.*frames/i);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  } finally {
    fetchSpy.mockRestore();
  }
});

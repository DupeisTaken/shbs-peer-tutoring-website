/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../../../messages/en.json";
import { NewsManager } from "./news-manager";
import { SectionsManager } from "./sections-manager";
import { PagesManager } from "./pages-manager";

type CreateCallbacks = {
  onSuccess?: () => Promise<void> | void;
  onError?: () => void;
  onSettled?: () => void;
};

const mocks = vi.hoisted(() => ({
  createNews: vi.fn(),
  createSection: vi.fn(),
  createPage: vi.fn(),
  fetchNews: vi.fn<() => Promise<unknown[]>>(),
  fetchSections: vi.fn<() => Promise<unknown[]>>(),
  fetchPages: vi.fn<() => Promise<unknown[]>>(),
  fetchAboutMode: vi.fn<() => Promise<unknown>>(),
  newsCallbacks: null as CreateCallbacks | null,
  sectionCallbacks: null as CreateCallbacks | null,
  pageCallbacks: null as CreateCallbacks | null,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      home: {
        news: { invalidate: vi.fn(), fetch: mocks.fetchNews },
        sections: { invalidate: vi.fn(), fetch: mocks.fetchSections },
        pages: { invalidate: vi.fn(), fetch: mocks.fetchPages },
        aboutMode: { invalidate: vi.fn(), fetch: mocks.fetchAboutMode },
      },
    }),
    home: {
      news: {
        useQuery: () => ({ data: [], isLoading: false, refetch: mocks.fetchNews }),
      },
      createNews: {
        useMutation: (opts?: CreateCallbacks) => ({
          isPending: false,
          error: null,
          mutate: (input: unknown) => {
            mocks.createNews(input);
            mocks.newsCallbacks = opts ?? null;
          },
        }),
      },
      sections: {
        useQuery: () => ({
          data: [],
          isLoading: false,
          isSuccess: true,
          refetch: mocks.fetchSections,
        }),
      },
      createSection: {
        useMutation: (opts?: CreateCallbacks) => ({
          isPending: false,
          error: null,
          mutate: (input: unknown) => {
            mocks.createSection(input);
            mocks.sectionCallbacks = opts ?? null;
          },
        }),
      },
      reorderSections: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }),
      },
      pages: {
        useQuery: () => ({
          data: [],
          isLoading: false,
          isSuccess: true,
          refetch: mocks.fetchPages,
        }),
      },
      aboutMode: {
        useQuery: () => ({
          data: { useCustom: false, customPage: null },
          isLoading: false,
          isSuccess: true,
          error: null,
          refetch: mocks.fetchAboutMode,
        }),
      },
      createPage: {
        useMutation: (opts?: CreateCallbacks) => ({
          isPending: false,
          error: null,
          mutate: (input: unknown) => {
            mocks.createPage(input);
            mocks.pageCallbacks = opts ?? null;
          },
        }),
      },
      setAboutMode: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }),
      },
      reorderPages: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }),
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.newsCallbacks = null;
  mocks.sectionCallbacks = null;
  mocks.pageCallbacks = null;
  mocks.fetchNews.mockResolvedValue([]);
  mocks.fetchSections.mockResolvedValue([]);
  mocks.fetchPages.mockResolvedValue([]);
  mocks.fetchAboutMode.mockResolvedValue({ useCustom: false, customPage: null });
});

afterEach(cleanup);

it.each([
  {
    name: "NewsManager",
    renderManager: () => <NewsManager images={[]} readOnly={false} />,
    titleLabel: en.admin.landing.news.new.titleLabel,
    buttonLabel: en.admin.landing.news.new.create,
    getSpy: () => mocks.createNews,
    getCallbacks: () => mocks.newsCallbacks,
    holdRefresh: () => {
      let resolve!: (rows: unknown[]) => void;
      mocks.fetchNews.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolve = res;
          }),
      );
      return () => resolve([]);
    },
  },
  {
    name: "SectionsManager",
    renderManager: () => <SectionsManager images={[]} readOnly={false} />,
    titleLabel: en.admin.landing.sections.new.titleLabel,
    buttonLabel: en.admin.landing.sections.new.create,
    getSpy: () => mocks.createSection,
    getCallbacks: () => mocks.sectionCallbacks,
    holdRefresh: () => {
      let resolve!: (rows: unknown[]) => void;
      mocks.fetchSections.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolve = res;
          }),
      );
      return () => resolve([]);
    },
  },
  {
    name: "PagesManager",
    renderManager: () => <PagesManager images={[]} readOnly={false} />,
    titleLabel: en.admin.landing.pages.new.titleLabel,
    buttonLabel: en.admin.landing.pages.new.create,
    getSpy: () => mocks.createPage,
    getCallbacks: () => mocks.pageCallbacks,
    holdRefresh: () => {
      let resolve!: (rows: unknown[]) => void;
      mocks.fetchPages.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolve = res;
          }),
      );
      return () => resolve([]);
    },
  },
])(
  "$name CreateItemForm blocks same-tick double-clicks until post-create refresh settles and never sticks on empty validation",
  async ({
    renderManager,
    titleLabel,
    buttonLabel,
    getSpy,
    getCallbacks,
    holdRefresh,
  }) => {
    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        {renderManager()}
      </NextIntlClientProvider>,
    );

    const titleInput = screen.getByLabelText<HTMLInputElement>(titleLabel);
    const createBtn = screen.getByRole("button", { name: buttonLabel });

    // Empty title validation failure must not stick the ref guard.
    fireEvent.click(createBtn);
    expect(getSpy()).not.toHaveBeenCalled();

    // Same-tick double-click fires at most one mutation.
    const releaseRefresh = holdRefresh();
    fireEvent.change(titleInput, { target: { value: "Spring Update" } });
    fireEvent.click(createBtn);
    fireEvent.click(createBtn);
    expect(getSpy()).toHaveBeenCalledTimes(1);

    // Keep ref locked while post-create refresh is still awaiting.
    let successWork: Promise<void> | void;
    act(() => {
      successWork = getCallbacks()?.onSuccess?.();
    });
    fireEvent.change(titleInput, { target: { value: "Summer Update" } });
    fireEvent.click(createBtn);
    expect(getSpy()).toHaveBeenCalledTimes(1);

    // Release refresh -> unlocks subsequent create.
    await act(async () => {
      releaseRefresh();
      await successWork;
      getCallbacks()?.onSettled?.();
    });
    fireEvent.click(createBtn);
    expect(getSpy()).toHaveBeenCalledTimes(2);

    // Error settlement also unlocks subsequent create.
    act(() => {
      getCallbacks()?.onError?.();
      getCallbacks()?.onSettled?.();
    });
    fireEvent.click(createBtn);
    expect(getSpy()).toHaveBeenCalledTimes(3);
  },
);

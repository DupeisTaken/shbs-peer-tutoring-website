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
import { buildHelpSearchText } from "~/lib/help/search-text";
import type { HelpArticle, HelpAudience, HelpLocale } from "~/lib/help/types";
import { HelpCatalogue } from "./catalogue";
import { helpCopy } from "./copy";
import { toHelpCatalogueEntry } from "./page";

const text = (en: string, zh = en) => ({ en, zh });
function article(
  slug: string,
  audience: HelpAudience,
  title: string,
): HelpArticle {
  return {
    slug,
    audience,
    title: text(title),
    summary: text("A short task summary"),
    route: "/signin",
    prerequisites: [text("Have access to your mailbox")],
    steps: [
      {
        title: text("Review the request"),
        body: text(
          audience === "tutor"
            ? "Confirm the delivery clock before proceeding"
            : "Complete the visible fields",
        ),
        focus: text("Named review controls"),
      },
    ],
    expected: text(
      audience === "tutor" ? "A review receipt is saved" : "You can continue",
    ),
    explanation: [text("Saved evidence remains unchanged")],
    troubleshooting: [
      {
        problem: text("The screen has not updated"),
        solution: text("Use read-only refresh"),
      },
    ],
    covers: ["confirmation workflow"],
    sources: ["synthetic-test.ts"],
  };
}
const articles = [
  article("join", "public", "Join the program"),
  article("password", "account", "Recover a password"),
  article("attendance", "tutor", "Record a session"),
];
const audienceTitles = {
  public: text("Get started", "开始使用"),
  account: text("Your account", "我的账号"),
  tutor: text("Tutor workspace", "辅导伙伴工作台"),
};
const projectArticles = (items: HelpArticle[], locale: HelpLocale) =>
  items.map((item) => toHelpCatalogueEntry(item, locale));
const projectTitles = (
  titles: Partial<Record<HelpAudience, { en: string; zh: string }>>,
  locale: HelpLocale,
) =>
  Object.fromEntries(
    Object.entries(titles).flatMap(([key, value]) =>
      value ? [[key, value[locale]]] : [],
    ),
  ) as Partial<Record<HelpAudience, string>>;

function makeIndexResponse(items: HelpArticle[], locale: HelpLocale) {
  const index = Object.fromEntries(
    items.map((item) => [item.slug, buildHelpSearchText(item, locale)]),
  );
  return {
    ok: true,
    status: 200,
    json: async () => ({ locale, index }),
  };
}

let fetchMock: ReturnType<
  typeof vi.fn<(input: string, init?: { signal?: AbortSignal }) => Promise<unknown>>
>;

beforeEach(() => {
  fetchMock = vi.fn(async (input: string) => {
    const url = new URL(input, "http://localhost");
    const locale = (url.searchParams.get("locale") ?? "en") as HelpLocale;
    return makeIndexResponse(articles, locale);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("loads the full-text search index once on focus/input and searches directions, expected results and troubleshooting with NFKC normalization", async () => {
  render(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  // Zero network fetch on initial render before searching.
  expect(fetchMock).not.toHaveBeenCalled();

  const search = screen.getByRole("searchbox", { name: "Search guides" });
  fireEvent.focus(search);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/help/search-index?locale=en",
    expect.objectContaining({
      cache: "no-store",
      credentials: "same-origin",
    }),
  );

  fireEvent.change(search, { target: { value: "ＤＥＬＩＶＥＲＹ clock" } });
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("1 of 3 guides found"),
  );
  expect(screen.getByRole("link", { name: "Record a session" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Recover a password" })).toBeNull();
  fireEvent.change(search, { target: { value: "review receipt" } });
  expect(screen.getByRole("status").textContent).toBe("1 of 3 guides found");
  fireEvent.change(search, { target: { value: "read-only refresh" } });
  expect(screen.getByRole("status").textContent).toBe("3 of 3 guides found");
  // Subsequent edits reuse the loaded index without refetching.
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("combines visible audience shortcuts with task filters immediately without fetching the search index", () => {
  render(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  const audiences = screen.getByRole("group", { name: "Guide audience" });
  fireEvent.click(
    within(audiences).getByRole("button", { name: "Tutor workspace" }),
  );
  expect(
    within(audiences)
      .getByRole("button", { name: "Tutor workspace" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(screen.getByRole("status").textContent).toBe("1 of 3 guides found");
  fireEvent.click(screen.getByRole("button", { name: "Join the Program" }));
  expect(
    screen.getByRole("heading", { name: "No guides match these filters" }),
  ).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("0 of 3 guides found");
  fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0]!);
  expect(screen.getByRole("status").textContent).toBe("3 of 3 guides found");
  expect(
    screen
      .getByRole("button", { name: "All tasks" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(
    screen.queryByRole("heading", { name: "No guides match these filters" }),
  ).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("keeps its count, categories and shortcuts scoped to the records supplied by the server", async () => {
  fetchMock.mockResolvedValue(makeIndexResponse(articles.slice(0, 1), "en"));
  render(
    <HelpCatalogue
      articles={projectArticles(articles.slice(0, 1), "en")}
      audienceTitles={projectTitles({ public: audienceTitles.public }, "en")}
      locale="en"
    />,
  );
  expect(screen.getByRole("status").textContent).toBe("1 of 1 guides found");
  expect(screen.queryByRole("button", { name: "Tutor workspace" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Tutoring & patrol" }),
  ).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "delivery clock" },
  });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("status").textContent).toBe("0 of 1 guides found");
});

it("labels search and both filter groups in the Chinese edition", () => {
  render(
    <HelpCatalogue
      articles={projectArticles(articles, "zh")}
      audienceTitles={projectTitles(audienceTitles, "zh")}
      locale="zh"
    />,
  );
  expect(screen.getByRole("searchbox", { name: "搜索指南" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "指南适用对象" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "辅导伙伴工作台" }));
  expect(screen.getByRole("status").textContent).toBe("1 / 3 篇指南符合条件");
});

it("finds a staff publishing task under Settings & publishing independently of its audience", async () => {
  const publishing: HelpArticle = {
    ...article("publish", "staff", "Publish an announcement"),
    category: "administration",
    steps: [
      {
        title: text("Review the publication"),
        body: text("Publish the scheduled school update after review"),
      },
    ],
  };
  const customList = [
    articles[0]!,
    publishing,
    article("daily-review", "staff", "Review a request"),
  ];
  fetchMock.mockResolvedValue(makeIndexResponse(customList, "en"));
  render(
    <HelpCatalogue
      articles={projectArticles(customList, "en")}
      audienceTitles={projectTitles(
        {
          public: audienceTitles.public,
          staff: text("Program staff", "项目工作人员"),
        },
        "en",
      )}
      locale="en"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Program staff" }));
  expect(screen.getByRole("status").textContent).toBe("2 of 3 guides found");
  fireEvent.click(
    screen.getByRole("button", { name: "Settings & Publishing" }),
  );
  expect(
    screen.getByRole("heading", { name: "Settings & Publishing" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Publish an announcement" }),
  ).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Review a request" })).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "scheduled school update" },
  });
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("1 of 3 guides found"),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "All available audiences" }),
  );
  expect(screen.getByRole("status").textContent).toBe("1 of 3 guides found");

  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  fireEvent.click(screen.getByRole("button", { name: "Daily Coordination" }));
  expect(screen.getByRole("link", { name: "Review a request" })).toBeTruthy();
  expect(
    screen.queryByRole("link", { name: "Publish an announcement" }),
  ).toBeNull();
});

it("preserves typed text across loading, error, and Retry while showing localized feedback", async () => {
  let rejectFirst!: (reason?: unknown) => void;
  fetchMock
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    )
    .mockResolvedValueOnce(makeIndexResponse(articles, "en"));

  render(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  const search = screen.getByRole<HTMLInputElement>("searchbox", {
    name: "Search guides",
  });
  fireEvent.change(search, { target: { value: "delivery clock" } });
  expect(search.value).toBe("delivery clock");
  expect(screen.getByText(helpCopy.en.searchIndexLoading)).toBeTruthy();

  await act(async () => {
    rejectFirst(new Error("Offline"));
  });
  expect(search.value).toBe("delivery clock");
  expect(screen.getByRole("alert").textContent).toContain(
    helpCopy.en.searchIndexError,
  );
  // Typing while in error state must not auto-hammer the endpoint.
  fireEvent.change(search, { target: { value: "delivery clock" } });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fireEvent.click(
    screen.getByRole("button", { name: helpCopy.en.searchIndexRetry }),
  );
  await waitFor(() =>
    expect(screen.getByRole("link", { name: "Record a session" })).toBeTruthy(),
  );
  expect(search.value).toBe("delivery clock");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("aborts and drops stale out-of-order responses on locale or auth/scope change", async () => {
  let resolveStale!: (value: unknown) => void;
  let capturedSignal: AbortSignal | undefined;
  fetchMock
    .mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) => {
      capturedSignal = init?.signal;
      return new Promise((resolve) => {
        resolveStale = resolve;
      });
    })
    .mockResolvedValueOnce(makeIndexResponse(articles.slice(0, 1), "zh"));

  const view = render(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  fireEvent.focus(screen.getByRole("searchbox"));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(capturedSignal?.aborted).toBe(false);

  // Locale + authorized article scope change before stale request finishes.
  view.rerender(
    <HelpCatalogue
      articles={projectArticles(articles.slice(0, 1), "zh")}
      audienceTitles={projectTitles({ public: audienceTitles.public }, "zh")}
      locale="zh"
    />,
  );
  expect(capturedSignal?.aborted).toBe(true);

  // Even if the stale response resolves afterwards, it must not poison the new scope.
  await act(async () => {
    resolveStale(makeIndexResponse(articles, "en"));
  });

  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "delivery clock" },
  });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(screen.getByText("0 / 1 篇指南符合条件")).toBeTruthy(),
  );

  // Session identity invalidation clears the loaded index so the next search re-queries live auth.
  await act(async () => {
    window.dispatchEvent(new Event("session-identity-invalidated"));
  });
  fireEvent.focus(screen.getByRole("searchbox"));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
});

it("resets stored index state across EN -> ZH -> EN round-trips (pending, ready, and error) and re-fetches for retained search text", async () => {
  // 1. Pending round-trip: EN pending -> ZH (no search) -> EN must NOT resurrect aborted loading state.
  let resolveFirstEn!: (value: unknown) => void;
  fetchMock
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstEn = resolve;
        }),
    )
    .mockResolvedValueOnce(makeIndexResponse(articles, "en"));

  const view = render(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  fireEvent.focus(screen.getByRole("searchbox"));
  expect(fetchMock).toHaveBeenCalledTimes(1);

  view.rerender(
    <HelpCatalogue
      articles={projectArticles(articles, "zh")}
      audienceTitles={projectTitles(audienceTitles, "zh")}
      locale="zh"
    />,
  );
  // Return to EN without searching in ZH.
  view.rerender(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  await act(async () => {
    resolveFirstEn(makeIndexResponse(articles, "en"));
  });
  // Focusing in EN must trigger a brand-new fetch rather than staying stuck in aborted loading.
  fireEvent.focus(screen.getByRole("searchbox"));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  // 2. Ready + retained search text round-trip: EN (ready, typed query) -> ZH -> EN re-queries cleanly.
  fetchMock
    .mockResolvedValueOnce(makeIndexResponse(articles, "zh"))
    .mockResolvedValueOnce(makeIndexResponse(articles, "en"));
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "delivery clock" },
  });
  expect(screen.getByRole("status").textContent).toBe("1 of 3 guides found");

  view.rerender(
    <HelpCatalogue
      articles={projectArticles(articles, "zh")}
      audienceTitles={projectTitles(audienceTitles, "zh")}
      locale="zh"
    />,
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

  view.rerender(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
  expect(screen.getByRole("status").textContent).toBe("1 of 3 guides found");

  // 3. Error round-trip: EN error -> ZH -> EN clears error state and allows fresh fetch.
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  await act(async () => {
    window.dispatchEvent(new Event("session-identity-invalidated"));
  });
  fetchMock
    .mockRejectedValueOnce(new Error("Temporary outage"))
    .mockResolvedValueOnce(makeIndexResponse(articles, "en"));
  fireEvent.focus(screen.getByRole("searchbox"));
  await screen.findByRole("alert");

  view.rerender(
    <HelpCatalogue
      articles={projectArticles(articles, "zh")}
      audienceTitles={projectTitles(audienceTitles, "zh")}
      locale="zh"
    />,
  );
  view.rerender(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.focus(screen.getByRole("searchbox"));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6));
});

it("removes revoked cards, audience shortcuts, categories, and counts after a confirmed server downgrade even when search is cleared", async () => {
  // Initial SSR delivered public + account + tutor articles, but live auth downgraded to public only.
  fetchMock.mockResolvedValueOnce(makeIndexResponse(articles.slice(0, 1), "en"));
  render(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  expect(screen.getByRole("status").textContent).toBe("3 of 3 guides found");
  expect(screen.getByRole("button", { name: "Tutor workspace" })).toBeTruthy();

  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "delivery clock" } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("status").textContent).toBe("0 of 1 guides found");

  // Clearing search / Reset must NOT restore the revoked tutor or account cards or audience buttons.
  fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0]!);
  expect(screen.getByRole("status").textContent).toBe("1 of 1 guides found");
  expect(screen.getByRole("link", { name: "Join the program" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Record a session" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Recover a password" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Tutor workspace" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Your account" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Tutoring & Patrol" }),
  ).toBeNull();

  // Audience filtering on remaining public audience stays accurate.
  fireEvent.click(screen.getByRole("button", { name: "Get started" }));
  expect(screen.getByRole("status").textContent).toBe("1 of 1 guides found");
});

it("retains confirmed downgrade restrictions across session-identity-invalidated, failed revalidation, and Clear filters", async () => {
  fetchMock
    .mockResolvedValueOnce(makeIndexResponse(articles.slice(0, 1), "en"))
    .mockRejectedValueOnce(new Error("Revalidation failed"));

  render(
    <HelpCatalogue
      articles={projectArticles(articles, "en")}
      audienceTitles={projectTitles(audienceTitles, "en")}
      locale="en"
    />,
  );
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "program" } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("status").textContent).toBe("1 of 1 guides found");
  expect(screen.queryByRole("link", { name: "Record a session" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Tutor workspace" })).toBeNull();

  // Auth invalidation fires -> must NOT restore revoked cards, shortcuts, or counts.
  await act(async () => {
    window.dispatchEvent(new Event("session-identity-invalidated"));
  });
  expect(screen.getByRole("status").textContent).toBe("1 of 1 guides found");
  expect(screen.queryByRole("link", { name: "Record a session" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Tutor workspace" })).toBeNull();

  // Failed revalidation must STILL preserve confirmed downgrade restrictions.
  fireEvent.focus(search);
  await screen.findByRole("alert");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("link", { name: "Record a session" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Tutor workspace" })).toBeNull();

  // Clicking Clear filters must STILL keep revoked cards and audience shortcuts hidden.
  fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0]!);
  expect(screen.getByRole("status").textContent).toBe("1 of 1 guides found");
  expect(screen.getByRole("link", { name: "Join the program" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Record a session" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Recover a password" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Tutor workspace" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Your account" })).toBeNull();
});
